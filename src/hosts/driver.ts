import { spawn, spawnSync } from "node:child_process";
import {
    appendFileSync,
    chmodSync,
    closeSync,
    constants,
    copyFileSync,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { GitBound, git } from "../git";
import type { CallView, Command } from "../grade/artefacts";
import { captureCountersProblem } from "../run/capabilities";
import { withDeadline } from "../run/deadline";
import { processStart, running, stopOwnedTree } from "../run/procs";
import type { DaemonStatusReading } from "../run/sampler";
import {
    type ArmDriver,
    HarnessFailure,
    type ScenarioEvent,
    type TurnOutcome,
} from "../run/scheduler";
import { transcriptKind } from "../run/transcripts";
import type { FaultEpisode } from "../scenario/faults";
import {
    armBase,
    type DaemonContext,
    DaemonStack,
    eidnaraOn,
    type HostContext,
    makeHost,
    type PromptResult,
    REVIEW_DRAIN_REQUEST_MS,
    type SimHost,
    type ToolRun,
} from "./arms";
import { armProfile, reviewsMemory } from "./profiles";
import { type Change, entriesOf, SnapshotRecorder } from "./snapshot";
import {
    checkStore,
    type Deletion,
    type DeletionPlan,
    deleteFactNotes,
    kernelObjects,
    memoryNotes,
} from "./storecheck";

interface ArmState {
    model: number;
    /** True once a host_upgrade moved later sessions to the configured next host version. */
    upgraded?: boolean;
    /** The second host client a two_hosts_one_daemon fault attached, with its session, while it runs. */
    second?: { pid: number; start: string | null; session?: string } | null;
    /** A session owed a second client again, kept until that client is attached. */
    second_owed?: string | null;
    /** The transcript store's newest mtime when an upgraded host's first session opened. */
    transcript_mark?: number | null;
    /** The session whose second client exited before its end; the arm stays failed. */
    second_exited?: string | null;
    daemon: { pid: number; start: string | null } | null;
    host: { pid: number; start: string | null } | null;
    /** The store_full ballast while the fault is active: its length, the blocks it holds, and its fault. */
    ballast: { bytes: number; blocks: number; fault?: string } | null;
    /** True while a resume has removed the ballast and has yet to fill the store again. */
    refilling: boolean;
    /** The sandboxed git run of an apply_diff in flight, with the workspace it holds. */
    git: { pid: number; start: string | null; project: string } | null;
    /** The message of a `finish` that failed; a resume refuses the arm while it stands. */
    failed: string | null;
    /** The latest model switch: its fault and the index it left, so an unobserved one rolls back. */
    switched?: { fault: string; from: number } | null;
    /** Daemon restarts whose store check the journal may still lack, each with its plugin-log mark. */
    store_faults: Record<string, number>;
}

export interface DriverOptions extends Omit<HostContext, "root" | "model" | "arm"> {
    /** The arm's label; `armBase` gives the arm it runs as. */
    arm: string;
    armRoot: string;
    projects: Record<string, string>;
    models: string[];
    turnDeadlineMs: number;
    transcriptPaths: string[];
    loopStore: boolean;
    /** Wall time of scenario time 0, the same value the clock offset targets. */
    baseMs: number;
    callsFor?: (session: string) => CallView[];
    /**
     * Awaited after a probe turn and before its snapshot, so background calls the turn started
     * are on record; in each pass of a background wait (`settleBackground`) at a session's end
     * and at a finish inside a session; and in the settle step of an arm that runs the memory
     * reviewer, at a session's end and before a clock advance, before its reviewer drains.
     */
    settle?: () => Promise<void>;
    /** Entries a walk of a workspace `.git` visits at most; the default is `GIT_DIR_ENTRY_CAP`. */
    gitDirEntryCap?: number;
    hostFactory?: (ctx: HostContext) => SimHost;
    daemonFactory?: (ctx: DaemonContext) => DaemonStack;
    /** The host's pinned and `config.upgrade` versions, as the run's preflight recorded them. */
    hostVersions?: { from: string; to: string | null; upgradeTranscriptPaths?: string[] };
    onDaemonExit: (detail: Record<string, unknown>) => void;
    /**
     * Called when a daemon process is up (at reset, resume, and after a fault's restart) and
     * before a fault takes one down, so each daemon lifetime has a first and a last sample.
     */
    sampleDaemon?: () => void;
    /** How long a settle step waits for its review drain; `REVIEW_DRAIN_MS` when absent. */
    reviewDrainMs?: number;
    /**
     * Whether the arm's daemon variant runs the block-order judging on the bound build
     * (`DaemonCapabilities.block_order_judging`). Every `session_end` of such an arm owes the
     * background wait, so a resume reopens the session and delivers the event again
     * (`settlesSessionEnds`).
     */
    waitsOnBackground?: boolean;
    /** The budget of one background wait; `BACKGROUND_SETTLE_MS` when absent. */
    backgroundSettleMs?: number;
    /** The pause between two readings of a background wait; `BACKGROUND_POLL_MS` when absent. */
    backgroundPollMs?: number;
    /** How long one liveness request of a background wait waits for its answer; `LIVENESS_REQUEST_MS` by default. */
    backgroundReadMs?: number;
    /**
     * Sessions whose every user turn the driver snapshots before the prompt, so `lastTurnWork`
     * can give the user-sim the work of the turn before the one it is about to send.
     */
    watchTurns?: (session: string) => boolean;
}

const GIT_ENV = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "sim-user",
    GIT_AUTHOR_EMAIL: "sim-user@users.noreply.github.com",
    GIT_COMMITTER_NAME: "sim-user",
    GIT_COMMITTER_EMAIL: "sim-user@users.noreply.github.com",
    TZ: "UTC",
};

/** Clones from a harness-owned source into a fresh workspace run with the harness's own view. */

/** Values of a `metrics.source_capture` block that report the daemon's state at the read. */
const CAPTURE_GAUGES = new Set([
    "active",
    "draining",
    "retained_bytes",
    "publish_ms_last",
    "oldest_deferred_age_ms",
]);

export interface CaptureGeneration {
    daemon: { pid: number; start: string | null } | null;
    ended: string;
    counters: Record<string, number | null> | null;
    error: string | null;
}

/**
 * The arm's counters over every generation read: event counts summed, `publish_ms_max` the
 * largest, and the gauges from the last successful read alone. A finish whose read failed or never
 * returned supplies `error` whatever generation followed it, as does a final generation with a
 * read error; earlier successful reads still contribute to `counters`.
 */
export function combineCaptureGenerations(generations: readonly CaptureGeneration[]): {
    counters: Record<string, number | null> | null;
    error: string | null;
    unread_generations: number;
} {
    const read = generations.filter((g) => g.counters !== null && g.error === null);
    let counters: Record<string, number | null> | null = null;
    for (const g of read) {
        const next: Record<string, number | null> = {};
        for (const [key, value] of Object.entries(counters ?? {})) {
            if (!CAPTURE_GAUGES.has(key)) next[key] = value;
        }
        for (const [key, value] of Object.entries(g.counters ?? {})) {
            const prior = next[key];
            if (CAPTURE_GAUGES.has(key) || typeof prior !== "number" || typeof value !== "number")
                next[key] = value;
            else next[key] = key === "publish_ms_max" ? Math.max(prior, value) : prior + value;
        }
        counters = next;
    }
    const finish = [...generations].reverse().find((g) => g.ended === "finish" && g.error !== null);
    return {
        counters,
        error: finish?.error ?? generations.at(-1)?.error ?? null,
        unread_generations: generations.length - read.length,
    };
}

/**
 * How long a settle step waits for its review drain, and for an earlier step's drain the fixture
 * control has yet to answer.
 */
export const REVIEW_DRAIN_MS = 300_000;

/**
 * How long a stop waits, after the daemon stopped, for the failure of a review drain the control
 * had yet to answer to reach the record.
 */
const CONTROL_GRACE_MS = 5_000;

/**
 * The idle interval of the daemon's review worker (Eidnara
 * `crates/daemon/src/memory_reviewer/worker.rs`, `IDLE_INTERVAL`, 30 s of monotonic time): the
 * worker runs a pass at least this often while the daemon is up. Clock advances that sum to this
 * length or more skip idle time in which the worker would have run a pass, so the arm that runs
 * the memory reviewer settles before the advance that brings the sum there (`settlesAdvance`).
 */
export const REVIEWER_IDLE_INTERVAL_MS = 30_000;

/**
 * The drains a settle step sends before a clock advance. Each pass of the worker opens with its
 * claim catch-up, which acknowledges the commits up to the Kernel tip it captured and commits the
 * descriptors it publishes after that capture, so that commit waits for the next pass (Eidnara
 * `crates/daemon/src/claim_sources.rs`, `change_page`). A drain ends at its first pass that
 * settles no run. The second drain's pass consumes the first drain's publication commit and
 * publishes nothing for it, which leaves the `claim-sources` checkpoint at the tip, so the
 * advance ages no unconsumed commit: the two passes the worker would have run in 60 s of idle
 * time, the age at which a memory read turns `stale`.
 */
const ADVANCE_DRAINS = 2;

/** What a settle step ran before: the end of a session, or a clock advance. */
type SettleKind = "session_end" | "advance";

/**
 * One line of `<arm>/review-drain.jsonl`: a settle step on an arm that runs the memory reviewer,
 * or, with `late`, the answer of a drain whose step recorded it unanswered.
 */
export interface ReviewDrainRecord {
    /** The session that ended, or, on an `advance` line, the session of the event the clock advances onto. */
    session: string;
    /** The step's kind. A line that carries no `before` is a session end's, written before the member existed. */
    before?: SettleKind;
    /** On an `advance` line, the event the clock advances onto. */
    next_event?: string;
    /** On an `advance` line, the scenario time the advance skips. */
    skip_ms?: number;
    /**
     * On an `advance` line, the scenario time the arm's advances have skipped since its last
     * settle step of either kind or its daemon's last start, this advance included.
     */
    skipped_since_settle_ms?: number;
    /** Wall time at which the step began, before the open-jobs wait. */
    started_wall_ms: number;
    /** Wall time at which the step ended, or, on a `late` line, at which the drain answered. */
    wall_ms: number;
    /** The review runs the drain settled, or null when it returned none. */
    settled: number | null;
    /** Why the open jobs did not settle or the drain returned no count, or null. */
    error: string | null;
    /**
     * Set on the line a drain's answer appends after its step stopped waiting for it:
     * `wall_ms - started_wall_ms` is then how long the drain ran, counted from its step's start.
     */
    late?: true;
}

/**
 * Where a background wait runs: at a session end before the host session closes and after it
 * closed, and at the finish before the final store is read.
 */
type BackgroundWaitAt = "before_close" | "after_close" | "finish";

/**
 * One line of `<arm>/background-wait.jsonl`: one wait for the daemon's history summarizer and
 * block-order judging on a build whose fixture reports their liveness.
 */
export interface BackgroundWaitRecord {
    /** The session that ended, or the session open at the finish; null at a finish between sessions. */
    session: string | null;
    at: BackgroundWaitAt;
    /** Wall time at which the wait began, before its first open-jobs wait. */
    started_wall_ms: number;
    /** Wall time at which the wait ended. */
    wall_ms: number;
    /** The readings of the two liveness controls the wait took. */
    passes: number;
    /** The readings that found a history summarizer firing live. */
    summarizer_live: number;
    /**
     * The readings that found a judging run live. A `before_close` wait with 0 observed no
     * judging run after the session's capture: the drained queue held no row to judge, the run
     * ended before the first reading, or the plugin's last `memory.capture.next` reached the
     * daemon after the wait.
     */
    judging_live: number;
    /**
     * `settled`: an `after_close` or `finish` reading found both idle. `unconfirmed`: a
     * `before_close` reading found both idle while the host session was open; the harness reads
     * the daemon's two controls and holds no reading of the host's capture drain, so a
     * `memory.capture.next` the drain sends after the reading starts its judging run later, and
     * a drain the close ends before that request leaves its rows unjudged. `deadline`: the
     * wait's limit passed before a reading found both idle. `jobs_unsettled`: the open jobs did
     * not settle, which stops the run. `drain_unanswered`: a review drain held the fixture
     * control, so the wait took no further reading. `daemon_gone`: the daemon process had
     * exited. `read_failed`: a reading failed on a running daemon.
     */
    outcome:
        | "settled"
        | "unconfirmed"
        | "deadline"
        | "jobs_unsettled"
        | "drain_unanswered"
        | "daemon_gone"
        | "read_failed";
    /** Why the jobs did not settle or the reading failed, or null. */
    error: string | null;
    /** The daemon process the readings came from. */
    daemon: { pid: number; start: string | null } | null;
    /**
     * Set when a resume reopened the session: the readings come from the daemon the resume
     * started, and the judging of the daemon that served the session before the stop is unobserved.
     */
    resumed?: true;
}

/** The longest a daemon fault waits for the dying generation's counters before its kill. */
const FAULT_READ_MS = 250;

/** A stop's bound on the read: the 30 s settle wait and one more control request. */
const STOP_READ_MS = 35_000;

/**
 * The budget of one wait for the daemon's history summarizer and block-order judging at a
 * session end: the job deadline of tiers S and M, which bounds each of their model calls.
 */
const BACKGROUND_SETTLE_MS = 1_200_000;
/** The pause between two readings of the daemon's liveness controls. */
const BACKGROUND_POLL_MS = 250;

/** How long a stop that leaves the arm to a resume waits for a review drain the control has yet to answer. */
const STOP_DRAIN_WAIT_MS = 30_000;

/** What a review drain returned: the runs it settled, or why it returned none. */
type DrainReply = Pick<ReviewDrainRecord, "settled" | "error">;

/** The members of a settle step's line that are known when the step begins. */
type DrainStep = Omit<ReviewDrainRecord, "wall_ms" | "settled" | "error" | "late">;

/** Sends the fixture's review drain to `daemon` and resolves, whenever the control answers, to what it returned. */
function drainReply(daemon: DaemonStack): Promise<DrainReply> {
    const failed = (caught: unknown): DrainReply => ({
        settled: null,
        error: `review drain failed: ${String(caught).slice(0, 500)}`,
    });
    return Promise.resolve()
        .then(() => daemon.reviewDrain())
        .then((count): DrainReply => {
            if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
                return failed(new Error(`the drain returned ${JSON.stringify(count)}`));
            }
            return { settled: count, error: null };
        }, failed);
}

const sameGeneration = (a: CaptureGeneration["daemon"], b: CaptureGeneration["daemon"]): boolean =>
    a !== null && b !== null && a.pid === b.pid && a.start === b.start;

/**
 * The rename publishes a complete file, so a kill mid-write leaves the previous one. The staged
 * file is created exclusively, so a link planted at its name is removed, never written through.
 */
function writeWhole(path: string, text: string): void {
    const staged = `${path}.${process.pid}`;
    rmSync(staged, { force: true });
    writeFileSync(staged, text, { flag: "wx" });
    renameSync(staged, path);
}

/**
 * Copies one final store file from `within/name` to `to`. The store tree is the evaluated
 * host's to write, so the source opens without following a link, and the opened file must be a
 * single-link regular file whose kernel path is `within/name`; the destination is created
 * exclusively without following a link. An absent source copies nothing.
 */
function archiveStoreFile(within: string, name: string, to: string): void {
    const from = join(within, name);
    const { O_EXCL, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = constants;
    let source: number;
    try {
        source = openSync(from, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (caught) {
        const code = (caught as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return;
        if (code === "ELOOP") throw new HarnessFailure(`final store file ${from} is a symlink`);
        throw caught;
    }
    try {
        const st = fstatSync(source);
        if (!st.isFile() || st.nlink !== 1) {
            throw new HarnessFailure(`final store file ${from} is not a single-link regular file`);
        }
        const opened = readlinkSync(`/proc/self/fd/${source}`);
        if (opened !== from) {
            throw new HarnessFailure(`final store file ${from} resolves to ${opened}`);
        }
        const target = openSync(to, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644);
        try {
            const buf = Buffer.alloc(1 << 20);
            for (let at = 0; ; ) {
                const n = readSync(source, buf, 0, buf.length, at);
                if (n === 0) break;
                for (let done = 0; done < n; ) done += writeSync(target, buf, done, n - done);
                at += n;
            }
        } finally {
            closeSync(target);
        }
    } finally {
        closeSync(source);
    }
}

/** `path` resolves to `parent/name` through real directories only; a planted symlink stops the run. */
function realChild(parent: string, name: string, what: string): string {
    const path = join(parent, name);
    if (!existsSync(path)) return path;
    const real = realpathSync(path);
    if (real !== join(realpathSync(parent), name)) {
        throw new HarnessFailure(`${what} ${path} leaves ${parent}`);
    }
    return real;
}

function run(argv: string[]): string {
    const r = spawnSync(argv[0] as string, argv.slice(1), { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`${argv.join(" ")}: ${r.error ?? r.stderr}`);
    return r.stdout;
}

export function expandTemplate(template: string, env: Record<string, string>): string {
    return template.replace(/^\$([A-Z_]+)/, (_, name: string) => {
        const value = env[name];
        if (value === undefined) throw new Error(`transcript path ${template}: ${name} unset`);
        return value;
    });
}

const BETWEEN_SESSIONS = new Set([
    "daemon_restart",
    "plugin_reload",
    "model_switch",
    "store_full",
    "host_upgrade",
    "two_hosts_one_daemon",
]);
/** A transform pass the daemon answered, as the plugin logs it. */
const SERVED_PASS = /rust pass: .*served_from=transform/;
/** How much of the plugin log one pass check reads at a time. */
const LOG_CHUNK_BYTES = 64 * 1024;

const SUPPORTED = new Set([
    "daemon_sigkill_mid_fold",
    "daemon_restart",
    "store_full",
    "plugin_reload",
    "model_switch",
    "host_upgrade",
    "two_hosts_one_daemon",
]);

export function driverSupports(f: Pick<FaultEpisode, "seam" | "type">): boolean {
    if (f.seam.layer !== "scheduler") return true;
    return SUPPORTED.has(f.type);
}

/** Entries a walk of the workspace `.git` visits at most; a wider tree stops the run. */
export const GIT_DIR_ENTRY_CAP = 200_000;

const IDENTITY = {
    GIT_AUTHOR_NAME: "sim-user",
    GIT_AUTHOR_EMAIL: "sim-user@users.noreply.github.com",
    GIT_COMMITTER_NAME: "sim-user",
    GIT_COMMITTER_EMAIL: "sim-user@users.noreply.github.com",
};

const SECOND_CLIENT_PROMPT = "List the top-level files in this repository and stop.";

/**
 * Creates `path` as an empty regular file when absent and leaves an existing regular file as it
 * is. The path lies in the evaluated agent's writable tree, so a symlink there is refused rather
 * than followed, and nothing is created outside the run directory on the agent's behalf.
 */
export function createNoFollow(path: string): void {
    // Nonblocking, so a FIFO planted at the path returns at once and fails the check below.
    const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK;
    let fd: number;
    try {
        fd = openSync(path, flags, 0o644);
    } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ELOOP") {
            throw new Error(`${path} is a symlink; the plugin log must be a regular file`);
        }
        if (code === "ENXIO") {
            throw new Error(`${path} is a FIFO; the plugin log must be a regular file`);
        }
        throw err;
    }
    try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) {
            throw new Error(
                `${path} is not a single-link regular file; the plugin log must be one`,
            );
        }
    } finally {
        closeSync(fd);
    }
}

export class HostDriver implements ArmDriver {
    host: SimHost | null = null;
    daemon: DaemonStack | null = null;
    private model = 0;
    private storeMount: string | null = null;
    private ballastShape: ArmState["ballast"] = null;
    private refilling = false;
    private gitRun: ArmState["git"] = null;
    private failed: string | null = null;
    /** The identity the daemon's pid had when it started, so a later exit shows as one. */
    private daemonId: { pid: number; start: string | null } | null = null;
    private switched: { fault: string; from: number } | null = null;
    /** True once this process has reset or resumed the arm, so its in-memory state is the arm's. */
    private live = false;
    private sessionProject: string | null = null;
    /** The id of the session `openSession` opened; `stop` writes it into the `BackgroundWaitRecord` of a finish inside a session. */
    private sessionId: string | null = null;
    /** The session `resume` reopened; `settleBackground` marks that session's records `resumed`. */
    private resumedSession: string | null = null;
    /** Host-reported tool runs carry the active user turn id, or null between turns and for runs recovered from an earlier turn. */
    private turn: string | null = null;
    /** Each watched session's last turn this process ran: its workspace, start tree, and tool runs. */
    private readonly lastTurn = new Map<
        string,
        { dir: string; before: string; tools: Command[] }
    >();
    private transcriptsChecked = false;
    private readonly snapshots: SnapshotRecorder;
    private upgraded = false;
    private second: SimHost | null = null;
    /** The session the second client is attached to, kept in `state.json` for a resume. */
    private secondSession: string | null = null;
    /** A session a stopped run had a second client on, owed one again when it reopens. */
    private secondOwed: string | null = null;
    /** The session whose second client exited before the primary session's end. */
    private secondExited: string | null = null;
    /** The transcript store's newest mtime when an upgraded host's first session opened. */
    private storeMarkAtOpen: number | null = null;
    /** A host open or daemon start or restart in flight, which `stop` awaits before closing either. */
    private inflight: Promise<void> | null = null;
    private stopping = false;
    /** The deletion child a counterfactual fault runs, which `stop` ends before the store goes. */
    private deleting: ReturnType<typeof Bun.spawn> | null = null;
    /**
     * Daemon restarts owed a store check, each with the plugin log's length between the kill and
     * the replacement's start. The check runs at the end of the first turn whose log, past that
     * mark, shows a pass the daemon served (`served_from=transform`): the wire contract's first
     * pass after the crash.
     */
    private storeFaults = new Map<string, number>();
    /** Checks taken and returned, kept in the recorded state until the next event confirms the journal has them. */
    private settledFaults = new Map<string, number>();
    /** A daemon restart in progress; the turn it interrupts ends after it and fails with it. */
    private restarting: Promise<unknown> = Promise.resolve();
    /**
     * On the arm that runs the memory reviewer, the scenario time its clock advances have skipped
     * since its last settle step of either kind or its daemon's last start: idle time the worker
     * has yet to run a pass for. The scheduler asks about every jump except a laptop sleep's,
     * whose gap the daemon spends suspended, so that jump leaves the sum as it is. It stays 0
     * on every other arm.
     */
    private skippedSinceSettleMs = 0;

    constructor(private readonly o: DriverOptions) {
        this.snapshots = new SnapshotRecorder(
            dirname(o.armRoot),
            o.arm,
            o.callsFor ?? (() => []),
            o.turnDeadlineMs,
        );
    }

    get armDir(): string {
        return dirname(this.o.armRoot);
    }

    get storeRoot(): string {
        return join(this.armDir, "s");
    }

    get dataDir(): string {
        return join(this.storeRoot, "d");
    }

    private get image(): string {
        return join(this.armDir, "store.img");
    }

    private get stateFile(): string {
        return join(this.armDir, "state.json");
    }

    workspace(project: string): string {
        return join(this.o.armRoot, "workspaces", project);
    }

    daemonPid(): number | null {
        return this.daemon?.pid() ?? null;
    }

    private statusReading: DaemonStatusReading | null = null;
    private statusRead: Promise<void> | null = null;

    /** Whether `pid` and `start` still name the arm's live daemon process. */
    private isDaemon(pid: number, start: string | null): boolean {
        return this.daemonPid() === pid && this.procStart(pid) === start;
    }

    /**
     * Hands over the reading of the live daemon process that returned since the last call and,
     * with no read in flight, starts the next one. A reading names the process it was taken from,
     * and a read that returns after a crash, a restart, or a stop replaced that process is
     * dropped, so a sample never carries another generation's status. A read's failure is a
     * reading with `error` set, so a daemon that stops answering shows in the samples and leaves
     * the sampler running.
     */
    daemonStatus(): DaemonStatusReading | null {
        const held = this.statusReading;
        this.statusReading = null;
        const reading = held && this.isDaemon(held.pid, held.start) ? held : null;
        const daemon = this.daemon;
        const pid = this.daemonPid();
        if (daemon && pid !== null && this.statusRead === null && !this.stopping) {
            const start = this.procStart(pid);
            if (start === null) return reading;
            const fused = armProfile(this.o.arm).search === "fused";
            this.statusRead = daemon
                .status(fused)
                .then(
                    (read) => ({ ...read, error: null }),
                    (caught: unknown) => ({
                        process_memory: null,
                        memory_reviewer: null,
                        search: null,
                        error: String(caught).slice(0, 500),
                    }),
                )
                .then((read) => {
                    this.statusRead = null;
                    if (this.daemon === daemon && this.isDaemon(pid, start)) {
                        this.statusReading = { wall_ms: Date.now(), pid, start, ...read };
                    }
                });
        }
        return reading;
    }

    /**
     * Resolves once the status read in flight has returned, or after `ms`; at once with none. A
     * read makes up to two requests of 10 seconds each, which the default bound covers.
     */
    async statusSettled(ms = 22_000): Promise<void> {
        if (this.statusRead) await withDeadline(this.statusRead, ms);
    }

    /** The daemon lives while the pid its stack holds still names the process that started there. */
    private daemonAlive(): boolean {
        const pid = this.daemonPid();
        if (pid === null) return false;
        const start = this.procStart(pid);
        if (start === null) return false;
        return this.daemonId?.pid !== pid || this.daemonId.start === start;
    }

    /** Records the daemon a start or restart left running. Its worker's idle time starts at 0. */
    private noteDaemon(): void {
        const pid = this.daemonPid();
        this.daemonId = pid === null ? null : { pid, start: this.procStart(pid) };
        this.skippedSinceSettleMs = 0;
    }

    private procStart(pid: number): string | null {
        return (this.o.procStart ?? processStart)(pid);
    }

    private requireHost(): SimHost {
        if (!this.host)
            throw new HarnessFailure(`arm ${this.o.arm} has no host; reset or resume first`);
        return this.host;
    }

    private currentModel(): string {
        return this.o.models[this.model % this.o.models.length] as string;
    }

    /** The paths the sandbox keeps writable for this arm: the host's, plus the store on Eidnara arms. */
    private get keep(): string[] {
        return eidnaraOn(armBase(this.o.arm)) ? [...this.o.keep, this.storeRoot] : this.o.keep;
    }

    /**
     * The primary host reports its tool runs to the snapshot recorder; a second client's runs
     * stay out of the primary session's command log.
     */
    private newHost(primary = true): SimHost {
        const make = this.o.hostFactory ?? makeHost;
        const { keep } = this;
        // An upgrade moves only this host's binary to the configured next version.
        const field = this.o.host === "pi" ? "pi_install" : "opencode_binary";
        const next = this.upgraded ? this.o.config.upgrade?.[field] : undefined;
        const config = next ? { ...this.o.config, [field]: next } : this.o.config;
        const onSpawn = () => this.recordState();
        const onTool = (run: ToolRun) =>
            this.snapshots.addTools([run], run.recovered ? null : this.turn);
        return make({
            ...this.o,
            config,
            arm: armBase(this.o.arm),
            keep,
            root: this.o.armRoot,
            model: this.currentModel(),
            onSpawn,
            ...(primary ? { onTool } : {}),
        });
    }

    /** Clones a harness-owned source into a fresh workspace with the harness's own view. */
    private async gitClone(project: string, source: string, target: string): Promise<void> {
        const argv = ["git", "clone", "--quiet", "--no-hardlinks", source, target];
        // Ambient GIT_* variables (GIT_DIR, GIT_WORK_TREE, ...) would redirect the clone.
        const inherited = Object.entries(process.env).filter(
            ([key, value]) => !key.startsWith("GIT_") && value !== undefined,
        );
        const env = { ...Object.fromEntries(inherited), ...GIT_ENV } as Record<string, string>;
        const r = await this.recorded(project, argv, env, this.o.armRoot);
        this.releaseGit();
        if (r.status !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
    }

    /**
     * Runs a git command whose pid is in `state.json` before the command starts: the shell waits
     * for one line on stdin before it execs, so a harness that dies first closes stdin and the
     * shell exits, and a record that cannot be written ends the shell the same way.
     */
    private async recorded(
        project: string,
        argv: string[],
        env: Record<string, string>,
        cwd?: string,
    ): Promise<{ status: number; stderr: string }> {
        const gated = ["/bin/sh", "-c", 'read _ && exec "$@"', "sh", ...argv];
        const child = spawn(gated[0] as string, gated.slice(1), {
            cwd,
            env,
            stdio: ["pipe", "ignore", "pipe"],
        });
        const pid = child.pid as number;
        const start = this.procStart(pid);
        // The record names the process by pid and start; a start the kernel did not report
        // leaves nothing the next reap could match, so the gated shell ends unreleased.
        this.gitRun = start === null ? null : { pid, start, project };
        try {
            if (start === null) {
                throw new HarnessFailure(`git launch ${pid} for ${project} has no start identity`);
            }
            this.recordState();
        } catch (caught) {
            this.gitRun = null;
            child.stdin?.destroy();
            child.kill("SIGKILL");
            throw caught;
        }
        child.stdin?.end("\n");
        let stderr = "";
        child.stderr?.on("data", (chunk: Buffer) => {
            stderr = `${stderr}${chunk}`.slice(-20_000);
        });
        const status = await new Promise<number>((resolve) => {
            child.once("error", () => resolve(-1));
            child.once("exit", (code, signal) =>
                resolve(code ?? (signal === "SIGKILL" ? 137 : -1)),
            );
        });
        return { status, stderr };
    }

    /** The git run is over and cleaned up after; the record goes. */
    private releaseGit(): void {
        this.gitRun = null;
        this.recordState();
    }

    /** Provider faults belong to the proxy and the sleep to the clock; the rest need a mechanism here. */
    supports(f: FaultEpisode): boolean {
        return driverSupports(f);
    }

    /** The daemon's directories are host-writable, so every daemon start and restart rechecks them. */
    private checkDaemonDirs(): void {
        realChild(this.armDir, "runtime", "daemon runtime");
        realChild(this.storeRoot, "d", "daemon data");
    }

    /**
     * Bound to itself, the data directory is a mount point, which the host cannot rename or
     * replace while a restart writes under it.
     */
    private pinDataDir(): void {
        mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
        if (spawnSync("findmnt", ["-n", "-M", this.dataDir]).status === 0) return;
        run(["sudo", "-n", "mount", "--bind", this.dataDir, this.dataDir]);
    }

    private unmount(path: string): void {
        if (spawnSync("findmnt", ["-n", "-M", path]).status === 0) {
            run(["sudo", "-n", "umount", path]);
        }
    }

    /** The real workspace directory; a symlink the host planted at it or above it stops the run. */
    private workspaceDir(project: string): string {
        const workspaces = realChild(this.o.armRoot, "workspaces", "workspaces");
        return realChild(workspaces, project, `workspace ${project}`);
    }

    private recordState(): void {
        const proc = (pid: number | null) =>
            pid === null ? null : { pid, start: this.procStart(pid) };
        // The daemon's identity is the one captured at its start, so a pid reused after an exit
        // is never recorded as the daemon.
        const daemonPid = this.daemonPid();
        const daemon = this.daemonId?.pid === daemonPid ? this.daemonId : proc(daemonPid);
        // The host's identity is the one its launch captured; a launch the kernel reported no
        // start for is unrecordable, and the host ends it on this failure.
        const host = this.sessionProject === null ? null : (this.host?.hostIdentity() ?? null);
        if (host && host.start === null) {
            throw new HarnessFailure(`host launch ${host.pid} has no start identity`);
        }
        const identity = this.second?.hostIdentity() ?? null;
        const second =
            identity && this.secondSession
                ? { ...identity, session: this.secondSession }
                : identity;
        const state: ArmState = {
            model: this.model,
            upgraded: this.upgraded,
            second,
            second_owed: this.secondOwed ?? this.secondSession,
            transcript_mark: this.storeMarkAtOpen,
            second_exited: this.secondExited,
            daemon,
            switched: this.switched,
            host,
            ballast: this.ballastShape,
            refilling: this.refilling,
            git: this.gitRun,
            failed: this.failed,
            store_faults: Object.fromEntries([...this.settledFaults, ...this.storeFaults]),
        };
        mkdirSync(this.armDir, { recursive: true });
        writeWhole(this.stateFile, JSON.stringify(state));
    }

    private readState(): ArmState | null {
        if (!existsSync(this.stateFile)) return null;
        return this.readRecord<ArmState>(this.stateFile);
    }

    /** A harness-owned record that fails to parse names itself, since the arm cannot continue on it. */
    private readRecord<T>(path: string): T {
        try {
            return JSON.parse(readFileSync(path, "utf8")) as T;
        } catch (caught) {
            throw new HarnessFailure(`arm ${this.o.arm}: ${path} is unreadable: ${String(caught)}`);
        }
    }

    private get captureRecord(): string {
        return join(this.armDir, "source-capture.json");
    }

    private captureGenerations(): CaptureGeneration[] {
        if (!existsSync(this.captureRecord)) return [];
        const record = this.readRecord<{ generations?: unknown }>(this.captureRecord);
        if (!Array.isArray(record.generations)) {
            throw new HarnessFailure(
                `arm ${this.o.arm}: ${this.captureRecord} lists no generations`,
            );
        }
        return record.generations as CaptureGeneration[];
    }

    private writeCaptureGenerations(generations: CaptureGeneration[]): void {
        const total = combineCaptureGenerations(generations);
        writeWhole(this.captureRecord, `${JSON.stringify({ ...total, generations })}\n`);
    }

    /** Lists a generation unread, unless it is listed already. */
    private listUnread(id: CaptureGeneration["daemon"], ended: string, error: string): void {
        if (!armProfile(this.o.arm).source_capture) return;
        const generations = this.captureGenerations();
        if (generations.some((g) => sameGeneration(g.daemon, id))) return;
        this.writeCaptureGenerations([
            ...generations,
            { daemon: id, ended, counters: null, error },
        ]);
    }

    /**
     * recordGeneration persists each generation's `source_capture` counters before the daemon
     * ends, because the daemon process owns them. `drainWaitMs` bounds the wait for a review
     * drain the fixture control has yet to answer, which comes first; a drain still unanswered
     * then leaves the generation unread, with no request sent. `waitMs` bounds the wait for
     * capture to settle and `deadlineMs` the read as a whole. A generation already listed keeps
     * its entry, so a read a killed harness left pending stays unread. The pending entry is
     * written when the read is sent and stands until the read returns, so a harness killed during
     * the drain wait leaves the generation unlisted.
     */
    private recordGeneration(
        daemon: DaemonStack,
        ended: string,
        waitMs: number,
        deadlineMs: number,
        drainWaitMs: number,
    ): Promise<CaptureGeneration | null> {
        // A caller that arrives while the generation's read is in flight waits for that read.
        if (this.reading?.daemon === daemon) return this.reading.entry;
        const entry = this.readGeneration(daemon, ended, waitMs, deadlineMs, drainWaitMs);
        this.reading = { daemon, entry };
        return entry.finally(() => {
            if (this.reading?.entry === entry) this.reading = null;
        });
    }

    private reading: { daemon: DaemonStack; entry: Promise<CaptureGeneration | null> } | null =
        null;

    private async readGeneration(
        daemon: DaemonStack,
        ended: string,
        waitMs: number,
        deadlineMs: number,
        drainWaitMs: number,
    ): Promise<CaptureGeneration | null> {
        if (!armProfile(this.o.arm).source_capture) return null;
        const id = this.daemonId;
        const listed = this.captureGenerations().find((g) => sameGeneration(g.daemon, id));
        if (listed) return listed;
        const busy = await this.controlBusy(daemon, drainWaitMs);
        const generations = this.captureGenerations();
        const pending: CaptureGeneration = {
            daemon: id,
            ended,
            counters: null,
            error: busy !== null ? `Error: ${busy}` : "the counter read did not finish",
        };
        this.writeCaptureGenerations([...generations, pending]);
        if (busy !== null) return pending;
        const reading = Promise.resolve()
            .then(() => daemon.sourceCapture(waitMs))
            .then(
                (counters) => {
                    const problem = captureCountersProblem(counters);
                    return problem ? { counters: null, error: problem } : { counters, error: null };
                },
                (caught: unknown) => ({ counters: null, error: String(caught) }),
            );
        let timer: ReturnType<typeof setTimeout> | undefined;
        const expired = new Promise<{ counters: null; error: string }>((done) => {
            timer = setTimeout(
                () => done({ counters: null, error: `no counter reply in ${deadlineMs} ms` }),
                deadlineMs,
            );
        });
        const read = await Promise.race([reading, expired]).finally(() => clearTimeout(timer));
        const entry = { ...pending, ...read };
        this.writeCaptureGenerations([...generations, entry]);
        return entry;
    }

    /**
     * The review drain the fixture control has yet to answer, with the daemon process it was sent
     * to. The fixture answers the requests of its control connection one at a time, in order, and
     * its client ends on the reply to a request it stopped waiting for, so the driver sends the
     * control of a daemon process one request at a time: a later settle step and the generation's
     * counter read wait for this drain first. `step` is the settle step that sent it, and
     * `returned` resolves once the drain's answer or failure is on record.
     */
    private unanswered: {
        daemon: DaemonStack;
        pid: number | null;
        step: DrainStep;
        returned: Promise<void>;
    } | null = null;

    /**
     * Waits up to `ms` for the review drain the fixture control of `daemon` has yet to answer.
     * Returns null once the control holds none, and the reason to record when it still holds one,
     * with the time since the drain's step began.
     */
    private async controlBusy(daemon: DaemonStack, ms: number): Promise<string | null> {
        const open = () => {
            const drain = this.unanswered;
            return drain?.daemon === daemon && drain.pid === daemon.pid() ? drain : null;
        };
        const drain = open();
        if (drain === null) return null;
        await withDeadline(drain.returned, ms);
        const still = open();
        if (still === null) return null;
        const waited = Date.now() - still.step.started_wall_ms;
        const sent = still.step.next_event
            ? `sent before the advance onto ${still.step.next_event}`
            : `of session ${still.step.session}`;
        return `the review drain ${sent} is unanswered after ${waited} ms, and the fixture control takes one request at a time`;
    }

    /**
     * Holds `request`, a review drain its settle step stopped waiting for, as the control's
     * unanswered request, and appends its answer or its failure to `review-drain.jsonl` as a
     * `late` line when it returns.
     */
    private holdDrain(daemon: DaemonStack, step: DrainStep, request: Promise<DrainReply>): void {
        const drain = { daemon, pid: daemon.pid(), step, returned: Promise.resolve() };
        drain.returned = request.then((reply) => {
            if (this.unanswered === drain) this.unanswered = null;
            try {
                this.appendDrain({ ...step, wall_ms: Date.now(), ...reply, late: true });
            } catch (caught) {
                // The answer arrives outside any event, so a record that cannot be written is reported here.
                console.error(`arm ${this.o.arm}: review-drain.jsonl: ${String(caught)}`);
            }
        });
        this.unanswered = drain;
    }

    private appendDrain(record: ReviewDrainRecord): void {
        appendFileSync(join(this.armDir, "review-drain.jsonl"), `${JSON.stringify(record)}\n`);
    }

    private get ballast(): string | null {
        return this.storeMount ? join(this.storeMount, "ballast") : null;
    }

    /** Whatever the host left at the ballast's name goes: a directory tree, a link, or a file. */
    private removeBallast(): void {
        if (!this.ballast) return;
        rmSync(this.ballast, { recursive: true, force: true });
    }

    private async startArm(fresh: boolean, state: ArmState | null = null): Promise<void> {
        this.stopping = false;
        mkdirSync(this.storeRoot, { recursive: true, mode: 0o700 });
        if (this.o.loopStore && eidnaraOn(armBase(this.o.arm))) this.mountStore(fresh);
        const filled = state?.ballast != null;
        if (filled && !state?.refilling)
            this.requireBallast(state?.ballast ?? null, "before the kill");
        if (filled) {
            this.ballastShape = state?.ballast ?? null;
            this.refilling = true;
            this.recordState();
        }
        this.removeBallast();
        try {
            if (eidnaraOn(armBase(this.o.arm))) {
                this.checkDaemonDirs();
                this.pinDataDir();
                const make = this.o.daemonFactory ?? ((ctx: DaemonContext) => new DaemonStack(ctx));
                this.daemon = make({
                    ...this.o,
                    root: this.o.armRoot,
                    dataDir: this.dataDir,
                    logFile: join(this.armDir, "daemon.log"),
                    model: this.o.sideModel ?? (this.o.models[0] as string),
                });
                await this.track(this.daemon.start());
                this.noteDaemon();
                this.recordState();
                this.o.sampleDaemon?.();
                createNoFollow(join(this.o.armRoot, "eidnara.log"));
            }
        } finally {
            if (filled) {
                this.fill();
                this.recordState();
            }
        }
        if (filled) {
            this.requireFull();
            this.refilling = false;
            this.recordState();
        }
        // A stop that landed during the start owns the daemon it captured; the arm starts no
        // host behind it.
        if (this.stopping) return;
        this.host = this.newHost();
        this.recordState();
    }

    /** Runs a host open or daemon start or restart so that `stop` waits for it to settle. */
    private async track<T>(pending: Promise<T>): Promise<T> {
        this.inflight = pending.then(
            () => undefined,
            () => undefined,
        );
        try {
            return await pending;
        } finally {
            this.inflight = null;
        }
    }

    /** The ballast's length and allocated blocks both have to match; a sparse replacement or a punched hole fails. */
    private requireBallast(expected: ArmState["ballast"], when: string): void {
        const stat = lstatSync(this.ballast ?? "", { throwIfNoEntry: false });
        const shape = stat?.isFile() ? { bytes: stat.size, blocks: stat.blocks } : null;
        // A second name on the inode would keep the blocks allocated after the unlink.
        if (
            !expected ||
            !shape ||
            stat?.nlink !== 1 ||
            shape.bytes !== expected.bytes ||
            shape.blocks !== expected.blocks
        ) {
            throw new HarnessFailure(`store_full ballast ${this.ballast} changed ${when}`);
        }
    }

    /**
     * The work of the session's last watched turn: the change from its start tree to the
     * workspace now, as a turn diff artefact holds it, and the tool runs the host reported for it.
     * Null when this process ran no watched turn of the session since its start or resume, or
     * when git runs past its bound.
     */
    lastTurnWork(session: string): (Change & { commands: Command[] }) | null {
        const last = this.lastTurn.get(session);
        if (!last) return null;
        try {
            const now = this.snapshots.tree(last.dir);
            return {
                ...this.snapshots.changeBetween(last.dir, last.before, now),
                commands: last.tools,
            };
        } catch (caught) {
            if (caught instanceof GitBound) return null;
            throw caught;
        }
    }

    /** Recorded processes go first: a daemon the killed harness left holds the data directory busy. */
    async reset(): Promise<void> {
        await this.reapStale();
        await this.stop();
        this.live = true;
        this.model = 0;
        this.upgraded = false;
        this.snapshots.clear();
        this.transcriptsChecked = false;
        this.secondSession = null;
        this.secondOwed = null;
        this.secondExited = null;
        this.storeMarkAtOpen = null;
        this.ballastShape = null;
        this.refilling = false;
        this.gitRun = null;
        this.failed = null;
        this.switched = null;
        for (const dir of [this.o.armRoot, this.storeRoot])
            rmSync(dir, { recursive: true, force: true });
        rmSync(this.image, { force: true });
        for (const stale of [
            "daemon.log",
            "transcripts.json",
            "source-capture.json",
            "review-drain.jsonl",
            "background-wait.jsonl",
        ]) {
            rmSync(join(this.armDir, stale), { force: true });
        }
        mkdirSync(join(this.o.armRoot, "workspaces"), { recursive: true });
        for (const [project, source] of Object.entries(this.o.projects)) {
            const target = this.workspace(project);
            await this.gitClone(project, source, target);
            const baseline = join(this.armDir, `${project}.gitconfig`);
            rmSync(baseline, { force: true });
            copyFileSync(join(target, ".git", "config"), baseline, constants.COPYFILE_EXCL);
            this.trackRules(project, source);
        }
        await this.startArm(true);
    }

    private trackRules(project: string, source: string): void {
        const tracked = ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"];
        const forced = git(source, tracked).split("\0").filter(Boolean);
        this.snapshots.trackIgnored(project, forced);
        this.snapshots.trackIgnoreRules(project, this.workspace(project));
        this.snapshots.trackBaseTree(project, this.workspace(project));
    }

    async resume(open: ScenarioEvent | null, interrupted: readonly string[] = []): Promise<void> {
        const state = this.readState();
        if (!state) {
            throw new HarnessFailure(`resume of arm ${this.o.arm}: ${this.stateFile} is gone`);
        }
        // A switch the journal never observed ended with the killed harness; the model it left
        // goes back to the index it came from.
        const undone = state.switched && interrupted.includes(state.switched.fault);
        this.model = undone && state.switched ? state.switched.from : state.model;
        this.upgraded = state.upgraded ?? false;
        this.switched = undone ? null : (state.switched ?? null);
        this.live = true;
        this.storeFaults = new Map(Object.entries(state.store_faults ?? {}));
        // The daemon's counters ended with the killed harness; recovery preserves any persisted
        // counter-read result.
        if (state.daemon) {
            const error = "the generation ended with its harness before a counter read";
            this.listUnread(state.daemon, "harness", error);
        }
        const checked = join(this.armDir, "transcripts.json");
        if (existsSync(checked)) {
            const record = this.readRecord<{
                missing: string[];
                fresh?: boolean | null;
                templates?: string[];
            }>(checked);
            if (record.missing.length > 0) {
                throw new HarnessFailure(`transcript store missing: ${record.missing.join(", ")}`);
            }
            // An upgraded arm accepts only the record of the upgraded host's own fresh check, of
            // the store templates that host writes.
            this.transcriptsChecked =
                (this.upgraded ? record.fresh === true : record.fresh !== false) &&
                JSON.stringify(record.templates ?? this.o.transcriptPaths) ===
                    JSON.stringify(this.transcriptPaths());
        }
        this.secondOwed = state.second?.session ?? state.second_owed ?? null;
        this.storeMarkAtOpen = state.transcript_mark ?? null;
        this.secondExited = state.second_exited ?? null;
        await this.reapStale();
        if (this.secondExited !== null) {
            throw new HarnessFailure(
                `the second client exited before the primary session's session_end in ${this.secondExited}`,
            );
        }
        // A fault the journal never observed ended with the killed harness; its ballast goes with it.
        const lost =
            state.ballast?.fault !== undefined && interrupted.includes(state.ballast.fault);
        await this.startArm(false, lost ? { ...state, ballast: null, refilling: false } : state);
        this.resumedSession = open ? String(open.session) : null;
        if (open && !this.stopping) await this.event(open);
    }

    /**
     * Stops what the killed harness recorded; a missing record is a lost arm, and a recorded
     * finish failure is final, so either stops the resume.
     */
    async reap(): Promise<void> {
        const state = this.readState();
        if (!state) {
            throw new HarnessFailure(`resume of arm ${this.o.arm}: ${this.stateFile} is gone`);
        }
        await this.reapStale();
        if (state.failed !== null && state.failed !== undefined) {
            throw new HarnessFailure(`arm ${this.o.arm} failed to finish earlier: ${state.failed}`);
        }
    }

    private async stopRecorded(proc: { pid: number; start: string | null } | null | undefined) {
        if (!proc || !running(proc.pid) || processStart(proc.pid) !== proc.start) return;
        if (!(await stopOwnedTree(proc.pid, 5_000, proc.start ?? undefined))) {
            throw new HarnessFailure(`recorded process ${proc.pid} survived SIGKILL`);
        }
    }

    /**
     * Daemons the fixture started against this arm's store, found by their `--state-root`
     * argument; one spawned before the harness died has no record in `state.json` yet.
     */
    private daemonsOnStore(): Array<{ pid: number; start: string | null }> {
        const uid = process.getuid?.();
        const found: Array<{ pid: number; start: string | null }> = [];
        for (const entry of readdirSync("/proc")) {
            if (!/^\d+$/.test(entry)) continue;
            const pid = Number(entry);
            try {
                // The start time is read first, so a pid reused after the match is told apart.
                const start = processStart(pid);
                if (statSync(`/proc/${pid}`).uid !== uid) continue;
                const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
                const at = cmd.indexOf("--state-root");
                if (at >= 0 && cmd[at + 1] === this.dataDir) found.push({ pid, start });
            } catch {
                // The process went away between the listing and the read.
            }
        }
        return found;
    }

    /** The OpenCode wrapper's own record of its pid and start time, written before the server answers. */
    private launchRecord(): { pid: number; start: string | null } | null {
        const path = join(this.armDir, "opencode.launch");
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile() !== true) return null;
        const [pid, start] = readFileSync(path, "utf8").trim().split(" ");
        const parsed = Number(pid);
        if (!Number.isInteger(parsed) || parsed <= 0) return null;
        return { pid: parsed, start: start ?? null };
    }

    /** Removes a stale `index.lock` when `.git` is a real directory; a link there is left alone. */
    private unlockGit(dir: string): void {
        const gitDir = join(dir, ".git");
        if (!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) return;
        for (const lock of ["index.lock", "HEAD.lock", "packed-refs.lock"]) {
            rmSync(join(gitDir, lock), { force: true });
        }
        const refs = join(gitDir, "refs");
        if (!lstatSync(refs, { throwIfNoEntry: false })?.isDirectory()) return;
        const walk = (d: string) => {
            for (const entry of readdirSync(d, { withFileTypes: true })) {
                const path = join(d, entry.name);
                if (entry.isDirectory()) walk(path);
                else if (entry.isFile() && entry.name.endsWith(".lock"))
                    rmSync(path, { force: true });
            }
        };
        walk(refs);
    }

    /** A git run cut off mid-way leaves `index.lock` behind; the replayed `apply_diff` needs it gone. */
    private async reapGit(state: ArmState): Promise<void> {
        if (!state.git) return;
        await this.stopRecorded(state.git);
        this.unlockGit(this.workspaceDir(state.git.project));
        writeWhole(this.stateFile, JSON.stringify({ ...state, git: null }));
    }

    /** Every recorded teardown is attempted; the first failure surfaces once all have run. */
    private async reapStale(): Promise<void> {
        const state = this.readState();
        let failure: unknown = null;
        const steps: Array<() => Promise<void> | void> = [
            () => (state ? this.reapGit(state) : undefined),
            () => this.stopRecorded(state?.host),
            () => this.stopRecorded(state?.second),
            () => this.stopRecorded(this.launchRecord()),
            async () => {
                for (const daemon of this.daemonsOnStore()) await this.stopRecorded(daemon);
            },
            () => this.stopRecorded(state?.daemon),
            () => this.unmount(this.dataDir),
            () => this.unmount(this.storeRoot),
        ];
        for (const step of steps) {
            try {
                await step();
            } catch (caught) {
                failure ??= caught;
            }
        }
        if (failure) throw failure;
    }

    private async openSession(e: ScenarioEvent, host: SimHost): Promise<void> {
        // A second client the stopped run had on this session is attached again before the
        // primary reopens, so the session keeps both clients on the daemon; its fixed turn ran.
        if (this.secondOwed === e.session && this.daemon && !this.second)
            await this.attachSecond(e);
        this.secondOwed = null;
        this.sessionProject = this.project(e);
        this.sessionId = String(e.session);
        const connection = this.daemon?.connectionFile ?? null;
        const dir = this.workspaceDir(this.sessionProject);
        // The mark from a session a stop interrupted stays, so the reopened session's check
        // measures the whole session.
        if (this.upgraded && !this.transcriptsChecked && this.storeMarkAtOpen === null) {
            this.storeMarkAtOpen = this.storeMark(host);
        }
        await this.track(host.openSession(dir, e.session, connection));
        this.recordState();
        this.snapshots.sessionStart(e.session, this.sessionProject, dir);
        this.recordState();
    }

    async event(e: ScenarioEvent): Promise<TurnOutcome> {
        const host = this.requireHost();
        // The scheduler journals the previous event's store checks before it sends the next event,
        // so the recorded obligations drop them here, not when the checks are returned.
        this.settledFaults.clear();
        this.recordState();
        if (e.kind === "session_start") {
            try {
                await this.openSession(e, host);
            } catch (caught) {
                // A daemon gone between sessions is the cause of a host that cannot connect.
                this.checkDaemon(e);
                throw caught;
            }
            return {};
        }
        if (e.kind === "session_end") {
            this.requireSecondAttached();
            const project = this.project(e);
            host.drainTools();
            this.snapshots.sessionEnd(e.session, project, this.workspace(project));
            const session = String(e.session);
            // The plugin's capture drain runs in the open host session, and its last
            // `memory.capture.next` starts the judging, so the first wait ends before the close.
            await this.settleBackground("before_close", session, this.o.settle);
            await host.closeSession();
            await this.closeSecond();
            this.clearStoreFill();
            this.sessionProject = null;
            this.sessionId = null;
            this.recordState();
            const gone = this.checkDaemon(e);
            // The second wait covers the daemon work that the host's close starts.
            if (!gone) await this.settleBackground("after_close", session, this.o.settle);
            this.resumedSession = null;
            await this.settleReviews({ session, before: "session_end" }, gone);
            // A daemon that ended during the drain is reported at this session end too.
            if (!gone) this.checkDaemon(e);
            if (!this.transcriptsChecked) this.checkTranscripts(host);
            // The session's background passes have settled by now, so a check they earned runs
            // here, after the state write, so the recorded obligation outlives the journal append.
            const stores = this.owedStores();
            return stores ? { stores } : {};
        }
        if (e.kind === "apply_diff") {
            if (this.sessionProject !== null) {
                throw new HarnessFailure(
                    `apply_diff fires between sessions; ${e.id} fired inside one`,
                );
            }
            this.applyDiff(e);
            return {};
        }
        const entered = Date.now();
        const project = this.project(e);
        const dir = this.workspaceDir(project);
        let before: string | null = "";
        let beforeFailed = "";
        const session = String(e.session);
        const watched = this.o.watchTurns?.(session) === true;
        this.lastTurn.delete(session);
        if (e.probe || watched) {
            try {
                before = this.snapshots.tree(dir);
            } catch (caught) {
                if (!(caught instanceof GitBound)) throw caught;
                before = null;
                beforeFailed = caught.message;
            }
        }
        const interruptMs = typeof e.interrupt_ms === "number" ? e.interrupt_ms : undefined;
        // A pass served between turns earned its check before this turn's own passes.
        const owedBefore = this.owedStores();
        // One turn reports a gone daemon once, however many checks find it gone.
        let reported = false;
        const check = () => {
            if (reported) return;
            reported = this.checkDaemon(e);
        };
        // A turn that spent part of its deadline before the prompt passes the rest along; one
        // that spent all of it fails here, so the agent never runs past the deadline.
        const deadline =
            typeof e.deadline_ms === "number"
                ? Math.min(this.o.turnDeadlineMs, e.deadline_ms - (Date.now() - entered))
                : this.o.turnDeadlineMs;
        if (deadline <= 0) {
            const spent: TurnOutcome = {
                failed: `turn deadline ${this.o.turnDeadlineMs} ms spent before the prompt`,
                undelivered: true,
            };
            if (owedBefore) spent.stores = owedBefore;
            return spent;
        }
        let result: PromptResult;
        this.turn = e.id;
        const started = performance.now();
        try {
            result = await host.prompt(String(e.text), deadline, interruptMs);
        } catch (caught) {
            this.turn = null;
            // A daemon gone during the turn is the cause of a lost connection; it is reported first.
            check();
            throw caught;
        }
        // Wall time of the host's prompt call alone, the turn latency the report reads.
        const prompt_ms = Math.round(performance.now() - started);
        check();
        const tools = host.drainTools();
        this.turn = null;
        if (watched && before) this.lastTurn.set(session, { dir, before, tools });
        const outcome: TurnOutcome = {
            prompt_ms,
            ...(result.interrupted ? { user: { interrupted: true } } : {}),
        };
        if (result.undelivered) outcome.undelivered = true;
        if (owedBefore) outcome.stores = owedBefore;
        if (result.error) outcome.failed = result.error;
        if (e.probe && before === null) {
            const reason = `snapshot before the turn: ${beforeFailed}`;
            outcome.failed = outcome.failed ? `${outcome.failed} | ${reason}` : reason;
        } else if (e.probe && before !== null) {
            await this.o.settle?.();
            try {
                const nested = this.snapshots.embedded(dir);
                const after = this.snapshots.tree(dir, nested);
                if (nested.length > 0) {
                    const reason = `embedded repository at ${nested.join(", ")}`;
                    outcome.failed = outcome.failed ? `${outcome.failed} | ${reason}` : reason;
                }
                const probe = { probe: e.probe, session: e.session, id: e.id };
                outcome.snapshot = this.snapshots.capture(
                    probe,
                    project,
                    dir,
                    before,
                    tools,
                    !!outcome.failed,
                    after,
                );
            } catch (caught) {
                if (!(caught instanceof GitBound)) throw caught;
                const reason = `snapshot: ${caught.message}`;
                outcome.failed = outcome.failed ? `${outcome.failed} | ${reason}` : reason;
            }
            check();
        }
        // After the turn and, for a probe, its settled background jobs: the check this turn earned.
        await this.restarting;
        const owedAfter = this.owedStores();
        if (owedAfter) outcome.stores = [...(outcome.stores ?? []), ...owedAfter];
        return outcome;
    }

    /**
     * Waits, on a build whose fixture reports liveness (`DaemonStack.reportsLiveness`), until the
     * daemon runs no history summarizer firing and no block-order judging run, and appends one
     * `BackgroundWaitRecord` to `background-wait.jsonl`. A session end runs the wait twice: with
     * the host session open (`before_close`), while the plugin's capture drain can still send the
     * `memory.capture.next` that starts the judging, and after the close (`after_close`), before
     * the store checks and the next session. The finish runs it before the final store is read.
     *
     * Each pass awaits `settle` and then reads both controls; the wait ends at the first pass
     * that reads neither live, as `unconfirmed` with the host session open (`before_close`) and
     * as `settled` after the close and at the finish (`BackgroundWaitRecord.outcome`).
     *
     * The limit `budgetMs` applies to each wait on its own, counted from the wait's start. It
     * bounds the `settle` of a pass, the start of each control request and the pause between
     * passes: a pass that begins at or past the limit, a `settle` still pending at it, and a
     * first control answered at or past it end the wait as `deadline` with no further request.
     * A liveness request open at the limit is awaited to its answer or to its own timeout
     * (`LIVENESS_REQUEST_MS`). Liveness requests travel on connections of their own
     * (`DaemonStack.backgroundLive`), so the stack's control connection, which carries the
     * capture counters and the review drains, holds no request of the wait, and a liveness reply
     * that arrives after its timeout reaches a closed socket. A reading that finds both idle counts
     * whenever it returns.
     *
     * A fault's daemon restart in flight ends before each pass reads the daemon. A `settle` that
     * rejects (the scheduler's job deadline) is recorded and rethrown, which stops the run; the
     * resume reopens the session and delivers the `session_end` again (`settlesSessionEnds`).
     * The fixture control takes one request at a time, so the wait ends where a review drain is
     * unanswered. A reading that fails ends the wait: as `daemon_gone` where the process exited,
     * which the caller reports, and as `read_failed` on a running daemon, whose event goes on.
     */
    private async settleBackground(
        at: BackgroundWaitAt,
        session: string | null,
        settle: (() => Promise<void>) | undefined,
        budgetMs = this.o.backgroundSettleMs ?? BACKGROUND_SETTLE_MS,
    ): Promise<void> {
        const daemon = this.daemon;
        if (!daemon?.reportsLiveness) return;
        const started_wall_ms = Date.now();
        const until = started_wall_ms + budgetMs;
        let passes = 0;
        let summarizer_live = 0;
        let judging_live = 0;
        const end = (outcome: BackgroundWaitRecord["outcome"], error: string | null = null) => {
            const pid = this.daemonPid();
            this.appendBackground({
                session,
                at,
                started_wall_ms,
                wall_ms: Date.now(),
                passes,
                summarizer_live,
                judging_live,
                outcome,
                error,
                daemon: pid === null ? null : { pid, start: this.procStart(pid) },
                ...(session !== null && session === this.resumedSession ? { resumed: true } : {}),
            });
        };
        for (;;) {
            // A restart that began before this pass ends before the pass reads the daemon.
            await this.restarting.catch(() => undefined);
            if (!this.daemonAlive()) return end("daemon_gone");
            if (Date.now() >= until) return end("deadline");
            if (settle) {
                const settling = settle().then(() => true as const);
                let settled: true | null;
                try {
                    settled = await withDeadline(settling, until - Date.now());
                } catch (caught) {
                    end("jobs_unsettled", String(caught).slice(0, 500));
                    throw caught;
                }
                if (settled === null) {
                    // The settle stays pending past the wait. The scheduler's job timer stops the
                    // run for a job that stays open, and this handler takes the settle's rejection.
                    settling.catch(() => undefined);
                    return end("deadline");
                }
            }
            if (this.unanswered !== null) return end("drain_unanswered");
            if (Date.now() >= until) return end("deadline");
            let live: { summarizer: boolean; judging: boolean } | null;
            try {
                live = await daemon.backgroundLive(until, this.o.backgroundReadMs);
            } catch (caught) {
                // A restart that began during the reading decides which daemon the failure belongs to.
                await this.restarting.catch(() => undefined);
                if (!this.daemonAlive()) return end("daemon_gone");
                return end("read_failed", String(caught).slice(0, 500));
            }
            if (live === null) return end("deadline");
            passes++;
            if (live.summarizer) summarizer_live++;
            if (live.judging) judging_live++;
            if (!live.summarizer && !live.judging) {
                return end(at === "before_close" ? "unconfirmed" : "settled");
            }
            const pause = this.o.backgroundPollMs ?? BACKGROUND_POLL_MS;
            await Bun.sleep(Math.max(0, Math.min(pause, until - Date.now())));
        }
    }

    private appendBackground(record: BackgroundWaitRecord): void {
        appendFileSync(join(this.armDir, "background-wait.jsonl"), `${JSON.stringify(record)}\n`);
    }

    /**
     * The settle step of an arm that runs the memory reviewer, at each session end after the host
     * session closed and before each clock advance that brings the time skipped since the last
     * step to `REVIEWER_IDLE_INTERVAL_MS` or more (`beforeAdvance`): the open background jobs
     * end (`settle`), and the fixture drains the
     * reviewer's worker, which runs review passes until one settles nothing, so the reviews of
     * the published messages end, and the worker's claim catch-up runs, before the scheduler moves
     * scenario time. The step sends `drains` drains, each once the one before it answered (one at
     * a session end, `ADVANCE_DRAINS` before an advance); they are its requests to the fixture
     * control, they share the step's one wait of `REVIEW_DRAIN_MS`, and `settled` sums the runs
     * they settled. Each call appends one `ReviewDrainRecord` to `review-drain.jsonl`, whose
     * `before` names the kind. A drain that fails is recorded with its error and ends the step's
     * drains, and the step returns. A `settle` that rejects (the scheduler's job deadline) is
     * recorded and rethrown, which stops the run; the resume reopens the session and delivers
     * the `session_end` again (`settlesSessionEnds`), or reaches the same advance and runs its
     * step again. A drain that passes the step's wait is recorded as unanswered, the step
     * returns, and the drain stays the control's one open request (`holdDrain`) while the worker
     * keeps running in the daemon. A step that finds an earlier drain unanswered waits
     * `REVIEW_DRAIN_MS` for it and, when it stays unanswered, records that and sends no request.
     * Every other arm skips the step and writes no file.
     */
    private async settleReviews(
        at: Omit<DrainStep, "started_wall_ms">,
        daemonGone: boolean,
        drains = 1,
    ): Promise<void> {
        if (!reviewsMemory(armProfile(this.o.arm))) return;
        // The drain runs the worker's pass, so the skipped idle time counts from this step.
        this.skippedSinceSettleMs = 0;
        const step: DrainStep = { ...at, started_wall_ms: Date.now() };
        const errors: string[] = [];
        let settled: number | null = null;
        const daemon = this.daemon;
        const drainMs = this.o.reviewDrainMs ?? REVIEW_DRAIN_MS;
        if (!daemon || daemonGone) {
            errors.push("the daemon is not running");
        } else {
            try {
                await this.o.settle?.();
            } catch (caught) {
                // The scheduler's job deadline stops the run here; the step's line is on record first.
                const error = `open jobs did not settle: ${String(caught).slice(0, 500)}`;
                this.appendDrain({ ...step, wall_ms: Date.now(), settled: null, error });
                throw caught;
            }
            const busy = await this.controlBusy(daemon, drainMs);
            if (busy !== null) {
                errors.push(busy);
            } else {
                const until = Date.now() + drainMs;
                for (let sent = 0; sent < drains && errors.length === 0; sent++) {
                    const request = drainReply(daemon);
                    const reply = await withDeadline(request, Math.max(0, until - Date.now()));
                    if (reply === null) {
                        errors.push(`review drain unanswered after ${drainMs} ms`);
                        this.holdDrain(daemon, step, request);
                    } else if (reply.error !== null) {
                        errors.push(reply.error);
                    } else {
                        settled = (settled ?? 0) + (reply.settled ?? 0);
                    }
                }
            }
        }
        this.appendDrain({
            ...step,
            wall_ms: Date.now(),
            settled,
            error: errors.length > 0 ? errors.join("; ") : null,
        });
    }

    /**
     * Every `session_end` of an arm that runs the memory reviewer owes the settle step, and every
     * `session_end` of an arm whose build runs the judging owes the background wait.
     */
    settlesSessionEnds(): boolean {
        return reviewsMemory(armProfile(this.o.arm)) || this.o.waitsOnBackground === true;
    }

    /**
     * Whether a clock advance of `skipMs` owes the settle step: the arm runs the memory reviewer
     * and the scenario time its advances have skipped since its last settle step, this advance
     * included, reaches the worker's idle interval, the idle time in which the worker would have
     * run a pass. Several short advances therefore owe a step together, before they add up to
     * the age at which a memory read turns `stale`.
     */
    settlesAdvance(skipMs: number): boolean {
        return (
            reviewsMemory(armProfile(this.o.arm)) &&
            this.skippedSinceSettleMs + skipMs >= REVIEWER_IDLE_INTERVAL_MS
        );
    }

    /**
     * The settle step before the scheduler advances the arm's clock `skipMs` onto `next`, or
     * null when the advance owes none (`settlesAdvance`); the reviewer arm then adds `skipMs` to
     * the time skipped since its last step. The step sends `ADVANCE_DRAINS` drains, and its line
     * carries `before` `advance`, `next` as `next_event`, `skipMs` as `skip_ms`, and the time
     * skipped since the last step, `skipMs` included, as `skipped_since_settle_ms`. A daemon
     * that is gone gets no control request and the line says so; the next event reports the
     * exit.
     */
    beforeAdvance(skipMs: number, next: ScenarioEvent): Promise<void> | null {
        if (!reviewsMemory(armProfile(this.o.arm))) return null;
        const skipped = this.skippedSinceSettleMs + skipMs;
        if (!this.settlesAdvance(skipMs)) {
            this.skippedSinceSettleMs = skipped;
            return null;
        }
        return this.settleReviews(
            {
                session: String(next.session),
                before: "advance",
                next_event: next.id,
                skip_ms: skipMs,
                skipped_since_settle_ms: skipped,
            },
            !this.daemonAlive(),
            ADVANCE_DRAINS,
        );
    }

    /** Reports a daemon that is gone, and returns whether it did. */
    private checkDaemon(e: ScenarioEvent): boolean {
        if (!this.daemon || this.daemonAlive()) return false;
        this.o.onDaemonExit({ after: e.id });
        return true;
    }

    private project(e: ScenarioEvent): string {
        const project = e.project ?? this.sessionProject;
        if (typeof project !== "string") throw new HarnessFailure(`event ${e.id} names no project`);
        return project;
    }

    private applyDiff(e: ScenarioEvent): void {
        const workspace = this.workspace(this.project(e));
        const stat = lstatSync(workspace, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) {
            throw new HarnessFailure(`workspace ${workspace} is a symlink or lies behind one`);
        }
        if (!stat?.isDirectory()) {
            throw new HarnessFailure(`workspace ${workspace} is not a directory`);
        }
        const expected = join(realpathSync(this.armDir), relative(this.armDir, workspace));
        if (realpathSync(workspace) !== expected) {
            throw new HarnessFailure(`workspace ${workspace} is a symlink or lies behind one`);
        }
        const dir = realpathSync(workspace);
        const path = resolve(dir, String(e.path));
        const inside = path.startsWith(`${dir}/`);
        const present = (at: string) => lstatSync(at, { throwIfNoEntry: false }) !== undefined;
        let ancestor = dirname(path);
        while (inside && ancestor !== dir && !present(ancestor)) ancestor = dirname(ancestor);
        let parent = "";
        try {
            parent = inside ? realpathSync(ancestor) : "";
        } catch {
            parent = "";
        }
        const contained = parent === dir || parent.startsWith(`${dir}/`);
        const target = lstatSync(path, { throwIfNoEntry: false });
        if (!inside || !contained || target?.isSymbolicLink()) {
            throw new HarnessFailure(`apply_diff path ${String(e.path)} leaves ${dir}`);
        }
        if (target !== undefined && !target.isFile()) {
            throw new HarnessFailure(`apply_diff path ${String(e.path)} is not a regular file`);
        }
        const remove = e.remove === true;
        if (remove) {
            if (target !== undefined) rmSync(path);
        } else {
            mkdirSync(dirname(path), { recursive: true });
            // The file is written whole and renamed into place, so a hard link the agent left at
            // the path keeps its other name's content; the mode it had carries over.
            writeWhole(path, String(e.content));
            if (target !== undefined) chmodSync(path, target.mode & 0o7777);
        }
        this.withPristineRepo(dir, this.project(e), () => {
            const rel = relative(dir, path);
            let update = ["update-index", "--force-remove", "--", rel];
            if (!remove) {
                const blob = this.workspaceGit(dir, [
                    "hash-object",
                    "-w",
                    "--no-filters",
                    "--",
                    path,
                ]);
                const executable = (lstatSync(path).mode & 0o111) !== 0;
                const entry = `${executable ? "100755" : "100644"},${blob},${rel}`;
                update = ["update-index", "--add", "--cacheinfo", entry];
            }
            const head = this.workspaceGit(dir, ["rev-parse", "--verify", "HEAD"]);
            const scratch = { GIT_INDEX_FILE: join(this.armDir, "apply-diff.index") };
            rmSync(`${scratch.GIT_INDEX_FILE}.lock`, { force: true });
            this.workspaceGit(dir, ["read-tree", head], scratch);
            this.workspaceGit(dir, update, scratch);
            const tree = this.workspaceGit(dir, ["write-tree"], scratch);
            rmSync(scratch.GIT_INDEX_FILE, { force: true });
            try {
                this.workspaceGit(dir, update);
            } catch (caught) {
                if (caught instanceof GitBound)
                    rmSync(join(dir, ".git", "index.lock"), { force: true });
                throw caught;
            }
            if (tree === this.workspaceGit(dir, ["rev-parse", `${head}^{tree}`])) return;
            const message = `${remove ? "Remove" : "Add"} ${String(e.path)}`;
            // The commit carries the event's scenario instant, so paired arms and a resumed
            // delivery produce the same commit.
            const date = `@${Math.floor((this.o.baseMs + e.scenario_ms) / 1000)} +0000`;
            const commit = this.workspaceGit(
                dir,
                ["commit-tree", tree, "-p", head, "-m", message],
                { ...IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date, TZ: "UTC" },
            );
            this.workspaceGit(dir, ["update-ref", "HEAD", commit, head]);
        });
    }

    /** Workspace git operations override agent-controlled execution settings to constrain which programs git can invoke. */
    private workspaceGit(dir: string, args: string[], extra: Record<string, string> = {}): string {
        const gitDir = join(dir, ".git");
        const scope = {
            GIT_DIR: gitDir,
            GIT_WORK_TREE: dir,
            GIT_NO_REPLACE_OBJECTS: "1",
            GIT_NAMESPACE: "",
            ...extra,
        };
        const off = [
            `core.hooksPath=${join(this.armDir, "no-hooks")}`,
            "core.fsmonitor=false",
            "commit.gpgsign=false",
        ];
        const argv = [...off.flatMap((setting) => ["-c", setting]), ...args];
        return git(dir, argv, scope, this.o.turnDeadlineMs).trim();
    }

    /**
     * The agent can write the workspace repository's config, hooks, and object-store
     * pointers. While `fn` runs, the repository's config is the clone's baseline, so an
     * include, filter driver, or command the agent configured is out of git's view; the
     * agent's config returns afterwards. A symlink under `.git` or an `alternates` file
     * stops the run.
     */
    private withPristineRepo<T>(dir: string, project: string, fn: () => T): T {
        const gitDir = join(dir, ".git");
        if (!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory()) {
            throw new HarnessFailure(`${gitDir} is not a directory`);
        }
        const deadline = Date.now() + this.o.turnDeadlineMs;
        let seen = 0;
        const pending = [gitDir];
        for (let at = pending.shift(); at !== undefined; at = pending.shift()) {
            for (const entry of entriesOf(at)) {
                if (
                    ++seen > (this.o.gitDirEntryCap ?? GIT_DIR_ENTRY_CAP) ||
                    Date.now() > deadline
                ) {
                    throw new HarnessFailure(
                        `${relative(dir, gitDir)} walk: too many entries or timed out`,
                    );
                }
                const path = join(at, entry.name);
                if (entry.isDirectory()) {
                    pending.push(path);
                    continue;
                }
                if (entry.isFile()) continue;
                const kind = entry.isSymbolicLink()
                    ? "a symlink; git would write through it"
                    : "not a regular file";
                throw new HarnessFailure(`${relative(dir, path)} is ${kind}`);
            }
        }
        for (const redirect of ["objects/info/alternates", "commondir", "gitdir"]) {
            if (existsSync(join(gitDir, redirect))) {
                throw new HarnessFailure(`.git/${redirect} redirects git to another repository`);
            }
        }
        const config = join(gitDir, "config");
        const aside = join(gitDir, "config.sim-aside");
        if (existsSync(aside)) renameSync(aside, config);
        if (!lstatSync(config, { throwIfNoEntry: false })?.isFile()) {
            throw new HarnessFailure(`${relative(dir, config)} is not a file`);
        }
        renameSync(config, aside);
        try {
            copyFileSync(join(this.armDir, `${project}.gitconfig`), config);
            return fn();
        } finally {
            renameSync(aside, config);
        }
    }

    /** The transcript store templates of the host version now running. */
    private transcriptPaths(): string[] {
        const upgraded = this.o.hostVersions?.upgradeTranscriptPaths;
        return this.upgraded && upgraded ? upgraded : this.o.transcriptPaths;
    }

    /** The newest modification time under the store paths, so a new transcript shows as a change. */
    private storeMark(host: SimHost): number {
        const env = host.transcriptEnv();
        // Symlinks count as nothing: the host writes into this tree, and a link could lead out of it.
        const newest = (path: string): number => {
            const st = lstatSync(path, { throwIfNoEntry: false });
            if (!st || st.isSymbolicLink()) return 0;
            if (!st.isDirectory()) return st.mtimeMs;
            return Math.max(st.mtimeMs, ...readdirSync(path).map((f) => newest(join(path, f))));
        };
        return Math.max(0, ...this.transcriptPaths().map((t) => newest(expandTemplate(t, env))));
    }

    private checkTranscripts(host: SimHost): void {
        const env = host.transcriptEnv();
        const templates = this.transcriptPaths();
        const paths = templates.map((t) => expandTemplate(t, env));
        // A link anywhere below the arm root, or a node of the wrong kind where the store should
        // be, is the host's placeholder, so the store counts as missing.
        const root = realpathSync(this.o.armRoot);
        const present = (template: string, p: string) => {
            const rel = relative(root, resolve(p));
            if (rel.startsWith("..") || isAbsolute(rel)) return false;
            let at = root;
            for (const part of rel.split("/")) {
                at = join(at, part);
                if (lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink() !== false)
                    return false;
            }
            const stat = lstatSync(p, { throwIfNoEntry: false });
            if (stat === undefined) return false;
            return transcriptKind(template) === "file" ? stat.isFile() : stat.isDirectory();
        };
        const missing = paths.filter((p, i) => !present(templates[i] as string, p));
        const after = this.upgraded ? "first session_end after host_upgrade" : "first session_end";
        // An upgraded host shares its store path with the version before it, so the check also
        // requires the session that just ended to have changed the store.
        const fresh =
            this.storeMarkAtOpen === null ? null : this.storeMark(host) > this.storeMarkAtOpen;
        const record = { checked_after: after, templates, paths, missing, fresh };
        writeWhole(join(this.armDir, "transcripts.json"), JSON.stringify(record));
        if (missing.length > 0) throw new Error(`transcript store missing: ${missing.join(", ")}`);
        if (fresh === false) {
            throw new Error(`no new transcript in ${paths.join(", ")} after the upgraded session`);
        }
        this.storeMarkAtOpen = null;
        this.transcriptsChecked = true;
    }

    async fault(f: FaultEpisode, at?: ScenarioEvent): Promise<Record<string, unknown>> {
        if (!SUPPORTED.has(f.type))
            throw new HarnessFailure(`fault type ${f.type} has no mechanism`);
        if (BETWEEN_SESSIONS.has(f.type) && this.sessionProject !== null) {
            throw new HarnessFailure(`${f.type} fires between sessions; ${f.id} fired inside one`);
        }
        if (f.type === "daemon_sigkill_mid_fold" || f.type === "daemon_restart") {
            if (!this.daemon) return { skipped: "arm runs no daemon" };
            // The fault's kill is the evidence; a daemon already gone has none to give.
            if (!this.daemonAlive()) {
                throw new HarnessFailure(`${f.type} ${f.id}: daemon already gone before the fault`);
            }
            this.checkDaemonDirs();
            const restart = this.restartDaemon(this.daemon, f.id, f.type === "daemon_restart");
            restart.catch(() => undefined);
            this.restarting = restart;
            return restart;
        }
        if (f.type === "store_full") {
            const evidence = this.fillStore();
            if (this.ballastShape) this.ballastShape = { ...this.ballastShape, fault: f.id };
            this.recordState();
            return evidence;
        }
        if (f.type === "plugin_reload") {
            return { reload: "host process and plugin respawn at the next session_start" };
        }
        if (f.type === "host_upgrade") return this.upgradeHost();
        if (f.type === "two_hosts_one_daemon") return this.secondClient(at);
        this.switched = { fault: f.id, from: this.model };
        this.model++;
        this.host = this.newHost();
        this.recordState();
        return { model: this.currentModel() };
    }

    private upgradeHost(): Record<string, unknown> {
        const host = this.o.host;
        const field = host === "pi" ? "pi_install" : "opencode_binary";
        const next = this.o.config.upgrade?.[field];
        if (!next)
            return { skipped: `no next ${host} version is configured (config.upgrade.${field})` };
        const from_version = this.o.hostVersions?.from ?? null;
        const to_version = this.o.hostVersions?.to ?? null;
        this.upgraded = true;
        this.transcriptsChecked = false;
        this.host = this.newHost();
        this.recordState();
        return {
            host,
            from: this.o.config[field],
            to: next,
            from_version,
            to_version,
            takes_effect: "next session_start",
        };
    }

    private async closeSecond(record = true): Promise<void> {
        const second = this.second;
        if (!second) return;
        try {
            second.drainTools();
            await second.closeSession();
            this.second = null;
            this.secondSession = null;
        } finally {
            if (record) this.recordState();
        }
    }

    /** Opens the second client on the session's workspace and records it with its session. */
    private async attachSecond(at: ScenarioEvent): Promise<SimHost> {
        const second = this.newHost(false);
        this.second = second;
        this.secondSession = at.session;
        await this.track(
            second.openSession(
                this.workspaceDir(this.project(at)),
                `${at.session}-b`,
                this.daemon?.connectionFile ?? null,
            ),
        );
        // A stop in progress owns the second client's close; a client the arm no longer holds
        // is closed here.
        if (this.second !== second) await second.closeSession();
        if (this.stopping || this.second !== second) {
            throw new HarnessFailure("the arm stopped while the second client opened");
        }
        this.recordState();
        return second;
    }

    /** A second client's host process must still run at the primary session's `session_end`. */
    private requireSecondAttached(): void {
        if (!this.second) return;
        const pid = this.second.hostPid();
        if (pid === null || !running(pid)) {
            // The violation is recorded before the throw, so a resumed arm fails the same way.
            this.secondExited = this.secondSession;
            this.recordState();
            throw new HarnessFailure(
                `the second client exited before the primary session's session_end (pid ${pid})`,
            );
        }
    }

    private async secondClient(at?: ScenarioEvent): Promise<Record<string, unknown>> {
        if (!this.daemon) return { skipped: "arm runs no daemon" };
        if (at?.kind !== "session_start") {
            throw new HarnessFailure("two_hosts_one_daemon fires at a session_start");
        }
        const session = `${at.session}-b`;
        try {
            const second = await this.attachSecond(at);
            const result = await second.prompt(SECOND_CLIENT_PROMPT, this.o.turnDeadlineMs);
            return {
                second_session: session,
                second_host_pid: second.hostPid(),
                daemon_pid: this.daemonPid(),
                outcome: result.error ?? "ok",
                attached_until: "the primary session's session_end, or the run's stop",
            };
        } catch (caught) {
            // A stop in progress owns the second client's close.
            if (!this.stopping) await this.closeSecond().catch(() => undefined);
            throw caught;
        }
    }

    async deleteFact(
        statement: string,
        others: readonly string[] = [],
        plan: DeletionPlan = {},
    ): Promise<Deletion | { skipped: string }> {
        if (!this.daemon) return { skipped: "arm runs no daemon" };
        if (!existsSync(this.storeDb)) return { skipped: "no store yet" };
        try {
            const onSpawn = (child: ReturnType<typeof Bun.spawn>) => {
                this.deleting = child;
                void child.exited.finally(() => {
                    if (this.deleting === child) this.deleting = null;
                });
            };
            return await deleteFactNotes(
                this.storeDb,
                statement,
                others,
                onSpawn,
                this.dataDir,
                plan,
            );
        } catch (caught) {
            return { skipped: `deletion failed: ${String(caught).slice(0, 300)}` };
        }
    }

    get storeDb(): string {
        return join(this.dataDir, "eidnara", "context", "store.db");
    }

    private async restartDaemon(
        daemon: DaemonStack,
        fault: string,
        readFirst: boolean,
    ): Promise<Record<string, unknown>> {
        const before = this.daemonPid();
        // An earlier restart's check that a served pass has earned is taken from this daemon.
        const stores = this.owedStores();
        this.o.sampleDaemon?.();
        // A mid-fold kill lands while the fold runs, so its dying generation goes unread.
        // The kill follows at once, so a review drain the control has yet to answer leaves the generation unread.
        if (readFirst) await this.recordGeneration(daemon, `fault ${fault}`, 0, FAULT_READ_MS, 0);
        else {
            const error = "a mid-fold kill ends the generation unread";
            this.listUnread(this.daemonId, `fault ${fault}`, error);
        }
        await daemon.crash();
        const store = checkStore(this.storeDb);
        // Marked before the start, so a pass the replacement serves while its start settles counts.
        const mark = this.pluginLogLength();
        await daemon.restart();
        this.noteDaemon();
        this.storeFaults.set(fault, mark);
        this.recordState();
        this.o.sampleDaemon?.();
        return {
            signal: "SIGKILL",
            pid_before: before,
            pid_after: this.daemonPid(),
            restarted_by: "harness",
            store,
            ...(stores ? { stores } : {}),
        };
    }

    /** The store checks whose restart the plugin log now shows a served pass after, if any. */
    private owedStores(): TurnOutcome["stores"] {
        const passed = [...this.storeFaults].filter(([, mark]) => this.passedSince(mark));
        if (passed.length === 0 || !this.daemon) return undefined;
        const store = checkStore(this.storeDb);
        for (const [fault, mark] of passed) {
            this.storeFaults.delete(fault);
            this.settledFaults.set(fault, mark);
        }
        return passed.map(([fault]) => ({ fault, store }));
    }

    private get pluginLog(): string {
        return join(this.o.armRoot, "eidnara.log");
    }

    private pluginLogLength(): number {
        return existsSync(this.pluginLog) ? statSync(this.pluginLog).size : 0;
    }

    /**
     * Whether the plugin log, past `mark`, records a pass the daemon served. The suffix is read
     * in bounded chunks; the unfinished last line of one chunk heads the next, so a record split
     * across chunks is still read whole, and a line longer than a chunk is dropped unmatched.
     */
    private passedSince(mark: number): boolean {
        // The agent can write the arm root, so the log opens without following a link and is
        // read only up to the size of the single-link regular file the descriptor holds.
        let fd: number;
        try {
            fd = openSync(
                this.pluginLog,
                constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
            );
        } catch (caught) {
            const code = (caught as NodeJS.ErrnoException).code;
            if (code === "ENOENT") return false;
            if (code === "ELOOP") {
                throw new HarnessFailure(`plugin log ${this.pluginLog} is a symlink`);
            }
            throw caught;
        }
        try {
            const st = fstatSync(fd);
            if (!st.isFile() || st.nlink !== 1) {
                throw new HarnessFailure(
                    `plugin log ${this.pluginLog} is not a single-link regular file`,
                );
            }
            const chunk = Buffer.alloc(LOG_CHUNK_BYTES);
            let carry = "";
            let position = mark;
            for (;;) {
                const n =
                    position >= st.size
                        ? 0
                        : readSync(
                              fd,
                              chunk,
                              0,
                              Math.min(chunk.length, st.size - position),
                              position,
                          );
                if (n === 0) return SERVED_PASS.test(carry);
                position += n;
                const text = carry + chunk.subarray(0, n).toString("utf8");
                const cut = text.lastIndexOf("\n");
                if (cut < 0) {
                    carry = text.length > LOG_CHUNK_BYTES ? "" : text;
                    continue;
                }
                if (SERVED_PASS.test(text.slice(0, cut))) return true;
                carry = text.slice(cut + 1);
            }
        } finally {
            closeSync(fd);
        }
    }

    private mountStore(fresh: boolean): void {
        mkdirSync(this.storeRoot, { recursive: true, mode: 0o700 });
        if (!fresh && !existsSync(this.image)) {
            throw new HarnessFailure(
                `resume of arm ${this.o.arm}: store image ${this.image} is gone`,
            );
        }
        if (fresh) {
            run(["truncate", "-s", "2G", this.image]);
            run(["/usr/sbin/mkfs.ext4", "-q", "-F", "-m", "0", this.image]);
        }
        const options = "loop,nosuid,nodev,noexec";
        run(["sudo", "-n", "mount", "-o", options, this.image, this.storeRoot]);
        this.storeMount = this.storeRoot;
        run(["sudo", "-n", "chown", `${process.getuid?.()}:${process.getgid?.()}`, this.storeRoot]);
        run(["sudo", "-n", "chmod", "0700", this.storeRoot]);
    }

    /** An unwritten `fallocate` extent and a short `dd` tail fill the store while the sparse image stays small. */
    private fill(): void {
        if (!this.storeMount || !this.ballast) return;
        this.removeBallast();
        writeFileSync(this.ballast, "", { flag: "wx" });
        const free = run(["df", "-B1", "--output=avail", this.storeMount])
            .trim()
            .split("\n")
            .at(-1);
        spawnSync("fallocate", ["-l", String(free), this.ballast]);
        const tail = [
            "if=/dev/zero",
            `of=${this.ballast}`,
            "bs=1M",
            "oflag=append",
            "conv=notrunc",
        ];
        spawnSync("dd", tail);
        const stat = statSync(this.ballast);
        this.ballastShape = { bytes: stat.size, blocks: stat.blocks };
    }

    private fillStore(): Record<string, unknown> {
        if (!this.storeMount) return { skipped: "arm runs no loop-mounted store" };
        this.fill();
        return { mount: this.storeMount, avail_kb: this.requireFull() };
    }

    /** The fault holds only while the store reports no free space. */
    private requireFull(): number {
        const df = run(["df", "--output=avail", this.storeMount as string]);
        const avail = Number(df.trim().split("\n").at(-1));
        if (avail !== 0) throw new HarnessFailure(`store_full left ${avail} KiB free`);
        return avail;
    }

    /**
     * The ballast must still be whole at the episode's end, since the store is writable to the
     * host. The state records the fault's end before the file goes, so a kill in between leaves a
     * ballast the next resume removes as a leftover.
     */
    private clearStoreFill(): void {
        const ballast = this.ballast;
        if (!ballast) return;
        if (this.ballastShape !== null) {
            this.requireBallast(this.ballastShape, "during the episode");
            // Space freed beside the ballast would have let writes through, so the episode holds
            // only while the store still reports none.
            this.requireFull();
            this.ballastShape = null;
            this.recordState();
        }
        this.removeBallast();
    }

    /**
     * Settles the store checks the arm still owes, then stops everything it runs. A failed finish
     * is recorded, so a resume of an otherwise exhausted arm cannot heal it. A finish inside a
     * session whose `before_close` wait ends on a rejection of the scheduler's `settle` (the run
     * is stopping) completes its teardown and then throws that rejection with `failed` left
     * null, so a resume finishes the arm. Every other error of that wait is a failed finish.
     */
    async finish(): Promise<TurnOutcome> {
        let cut: { error: unknown };
        try {
            const stores = this.owedStores();
            const waited = await this.halt(true);
            if (!waited) return stores ? { stores } : {};
            cut = waited;
        } catch (caught) {
            this.failed = String(caught);
            try {
                // A driver that finishes before it ever reset or resumed holds none of the
                // recorded identities; the failure joins the record on disk rather than replacing it.
                const recorded = this.readState();
                if (recorded && !this.live) {
                    writeWhole(
                        this.stateFile,
                        JSON.stringify({ ...recorded, failed: this.failed }),
                    );
                } else {
                    this.recordState();
                }
            } catch {
                // The failure itself is what surfaces; a record that cannot be written changes nothing.
            }
            throw caught;
        }
        throw cut.error;
    }

    /**
     * A host or daemon whose teardown fails stays held, with its session and recorded identity, so
     * the failure's state names it and a later stop can try again.
     */
    async stop(checkFinalStore = false): Promise<void> {
        const cut = await this.halt(checkFinalStore);
        if (cut) throw cut.error;
    }

    /**
     * The stop's steps. Throws the first failure of the finish's waits, the teardown, the counter
     * read or the final store check. Returns the rejection of the scheduler's `settle` in a
     * finish's `before_close` wait, once the wait's `jobs_unsettled` line is written, which
     * `finish` keeps out of the arm's recorded `failed`.
     */
    private async halt(checkFinalStore: boolean): Promise<{ error: unknown } | null> {
        // A host open or daemon start in flight settles first, so the stop closes what it opened.
        this.stopping = true;
        await this.inflight;
        await this.restarting.catch(() => undefined);
        const deleting = this.deleting;
        if (deleting) {
            deleting.kill();
            await deleting.exited;
        }
        let failure: unknown = null;
        let cut: { error: unknown } | null = null;
        const finishMs = Math.min(
            STOP_DRAIN_WAIT_MS,
            this.o.backgroundSettleMs ?? STOP_DRAIN_WAIT_MS,
        );
        if (checkFinalStore && this.host && this.sessionProject !== null) {
            // A finish inside a session gives the plugin's capture drain the same wait as a
            // session end, while the host can still send the `memory.capture.next` that starts
            // the judging.
            const settle = this.o.settle;
            const rejections: unknown[] = [];
            const tracked =
                settle &&
                (() =>
                    settle().catch((caught: unknown) => {
                        rejections.push(caught);
                        throw caught;
                    }));
            try {
                await this.settleBackground("before_close", this.sessionId, tracked, finishMs);
            } catch (caught) {
                // The settle's own rejection arrives here once its `jobs_unsettled` line is
                // written; any other error, a failed write of the wait's line among them, is the
                // finish's failure.
                if (rejections.includes(caught)) cut = { error: caught };
                else failure = caught;
            }
        }
        try {
            await this.host?.closeSession();
            this.host = null;
            this.sessionProject = null;
        } catch (caught) {
            failure ??= caught;
        }
        try {
            await this.closeSecond(false);
        } catch (caught) {
            failure ??= caught;
        }
        try {
            const daemon = this.daemon;
            if (daemon) {
                let generation: CaptureGeneration | null = null;
                if (checkFinalStore) {
                    // The final store holds the marks of a judging run only once the run ended.
                    // The wait's failure is kept apart from the counter read below.
                    try {
                        await this.settleBackground("finish", this.sessionId, undefined, finishMs);
                    } catch (caught) {
                        failure ??= caught;
                    }
                }
                try {
                    // An unread finish fails the arm for good, so the finish waits for an
                    // unanswered review drain as long as its control request can stay open; a
                    // stop that leaves the arm to a resume waits as long as it does for capture.
                    const [ended, drainWaitMs] = checkFinalStore
                        ? ["finish", REVIEW_DRAIN_REQUEST_MS]
                        : ["stop", STOP_DRAIN_WAIT_MS];
                    generation = await this.recordGeneration(
                        daemon,
                        ended,
                        30_000,
                        STOP_READ_MS,
                        drainWaitMs,
                    );
                } catch (caught) {
                    // The record is evidence only; a failed write still lets the daemon stop.
                    failure ??= caught;
                }
                if (checkFinalStore && generation?.error) {
                    failure ??= new Error(`source capture counters unread: ${generation.error}`);
                }
            }
            await daemon?.stop();
            this.daemon = null;
            // The stopped daemon's control has closed, which fails a drain it had yet to answer;
            // that failure is on record before the arm's files are read or removed.
            if (this.unanswered) await withDeadline(this.unanswered.returned, CONTROL_GRACE_MS);
            this.unanswered = null;
            if (daemon && checkFinalStore) {
                // The final store check reads the store the stopped daemon left.
                const check = checkStore(this.storeDb);
                writeWhole(join(this.armDir, "store-check.json"), `${JSON.stringify(check)}\n`);
                const notes = memoryNotes(this.storeDb);
                writeWhole(join(this.armDir, "memory.json"), `${JSON.stringify(notes)}\n`);
                // Eidnara keeps its memories in the Kernel registry; the stopped daemon's stores
                // are kept beside the arm, since the loop-mounted store is unmounted next.
                // A fresh directory replaces any earlier archive, a planted link included, so
                // the copies land only inside the arm directory.
                const kept = join(this.armDir, "final-store");
                rmSync(kept, { recursive: true, force: true });
                mkdirSync(kept, { mode: 0o700 });
                if (existsSync(this.dataDir)) {
                    const context = join(realpathSync(this.dataDir), "eidnara", "context");
                    for (const [within, name] of [
                        [context, "store.db"],
                        [join(context, "kernel"), "kernel.sqlite"],
                    ] as const) {
                        for (const suffix of ["", "-wal", "-shm"]) {
                            archiveStoreFile(within, name + suffix, join(kept, name + suffix));
                        }
                    }
                }
                const objects = kernelObjects(join(kept, "kernel.sqlite"));
                writeWhole(
                    join(this.armDir, "kernel-objects.json"),
                    `${JSON.stringify(objects)}\n`,
                );
            }
        } catch (caught) {
            failure ??= caught;
        }
        try {
            this.unmount(this.dataDir);
        } catch (caught) {
            failure ??= caught;
        }
        // At the run's end a fill a session_end never cleared comes off, whole, before the mount
        // does; an aborting stop keeps the recorded ballast so a resume refills it.
        if (checkFinalStore) {
            try {
                this.clearStoreFill();
            } catch (caught) {
                failure ??= caught;
            }
        }
        if (this.storeMount) {
            try {
                this.unmount(this.storeMount);
                this.storeMount = null;
            } catch (caught) {
                failure ??= caught;
            }
        }
        if (failure) throw failure;
        return cut;
    }
}
