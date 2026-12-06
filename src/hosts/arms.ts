import { type ChildProcess, spawn } from "node:child_process";
import {
    closeSync,
    constants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
    writeSync,
} from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join, relative } from "node:path";
import type { SimConfig } from "../config/config";
import { withDeadline } from "../run/deadline";
import { nodeInstall } from "../run/interception";
import { launch, plainPath, shellQuote } from "../run/launcher";
import { piCli } from "../run/preflight";
import { parentPid, processStart, stopOwnedTree } from "../run/procs";
import type { DaemonStatusReading, SearchProgress } from "../run/sampler";
import { FAKETIME_LIB, faketimeEnv } from "../run/timeinject";
import { sandboxPath, toolbinDir, toolchainEnv } from "../run/toolchain";
import {
    ARM_PROFILES,
    type ArmName,
    deliveryOf,
    type PromptCaching,
    reviewsMemory,
} from "./profiles";

export type { ArmName };

// biome-ignore lint/suspicious/noExplicitAny: v1 harness modules are imported by runtime path.
type Untyped = any;
async function v1(config: SimConfig, path: string): Promise<Untyped> {
    return import(join(config.eidnara_checkout, path));
}

/**
 * `base`, created if missing: its nearest existing ancestor must resolve to itself, so the
 * new directories remain beneath that verified ancestor.
 */
function realBase(base: string): string {
    let existing = base;
    while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
    if (realpathSync(existing) !== existing) {
        throw new Error(
            `${base} is reached through a symlink; control files need a real directory`,
        );
    }
    mkdirSync(base, { recursive: true });
    return base;
}

/**
 * `base/rel`, walked one component at a time: each existing component must be a real
 * directory, and each missing one is created only after its parent passed, so a symlink
 * anywhere in `rel` stops the walk before anything is created beyond it.
 */
function realDir(base: string, rel: string): string {
    let dir = realBase(base);
    for (const part of rel.split("/").filter((p) => p !== "")) {
        dir = join(dir, part);
        let stat: ReturnType<typeof lstatSync> | undefined;
        try {
            stat = lstatSync(dir);
        } catch {
            mkdirSync(dir);
            continue;
        }
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            throw new Error(
                `${dir} is a symlink or not a directory; control files need a real directory`,
            );
        }
    }
    return dir;
}

export const DUMMY_AWS = {
    AWS_ACCESS_KEY_ID: "AKIDSIMV2PLACEHOLDER",
    AWS_SECRET_ACCESS_KEY: "sim-v2/placeholder+secret",
    AWS_REGION: "us-west-2",
};

export interface HostContext {
    config: SimConfig;
    arm: ArmName;
    host: "pi" | "opencode";
    root: string;
    launcher: string;
    offsetFile: string;
    keep: string[];
    proxyHttp1: string;
    proxyHttp2: string;
    model: string;
    contextLimit: number;
    /** The model of Eidnara's own summarizer and researcher calls; the agent model by default. */
    sideModel?: string;
    /** The run's registered prompt-caching condition; `off` when absent. */
    promptCaching?: PromptCaching;
    /**
     * The model the run's registration names for stage 1 of the memory reviewer
     * (`side_models.memory_reviewer_stage1`), as a bare Bedrock model id; a reviewer arm's
     * configuration names it, and a reviewer arm of a run that registers none is refused.
     */
    reviewerStage1Model?: string;
    now?: () => number;
    /**
     * The host invokes `onTool` as it records a run; `drainTools` invokes it for the runs it
     * adds itself. A run with a `call` id may be reported at its start with a null exit and
     * again at its end, and the later report replaces the earlier one.
     */
    onTool?: (run: ToolRun) => void;
    /** Runs once the host process exists, before its readiness wait. */
    onSpawn?: () => void;
    /** Reads a process's start identity; the default reads `/proc`. */
    procStart?: (pid: number) => string | null;
}

export interface ToolRun {
    command: string;
    exit: number | null;
    scenario_ms: number;
    /** The host's id for the run, when it reports a start before the end; a later report with the same id replaces the earlier one. */
    call?: string;
    /** Set on a run reported after its turn, at recovery time; the recorder attributes it to no turn. */
    recovered?: true;
}

const TARGET_KEYS = ["path", "filePath", "pattern", "file_path"];

export function toolCommand(tool: string, args: Record<string, unknown> | undefined): string {
    if (typeof args?.command === "string") return args.command;
    const key = TARGET_KEYS.find((k) => typeof args?.[k] === "string");
    if (!key || !args) return `${tool} ${JSON.stringify(args ?? {})}`;
    const rest = Object.entries(args).filter(([k, v]) => k !== key && v !== undefined);
    const scalars = rest
        .filter(([, v]) => typeof v !== "string" && typeof v !== "object")
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .sort();
    const body = rest
        .filter(([, v]) => typeof v === "string" || typeof v === "object")
        .map(([, v]) => (typeof v === "string" ? v : JSON.stringify(v)));
    const head = [`${tool} ${args[key]}`, ...scalars].join(" ");
    return [head, ...body].join("\n");
}

export interface PromptResult {
    error?: string;
    /** The host never sent the text: the turn failed before its prompt. */
    undelivered?: true;
    /** The user aborted the turn through the host's abort path. */
    interrupted?: boolean;
}

export const eidnaraOn = (arm: ArmName) => ARM_PROFILES[arm].plugin;

/** An A/A control arm `host~aa` runs as `host` under its own label. */
export const armBase = (label: string) => label.split("~")[0] as ArmName;
/** A control label: a run arm, a tilde, and a tag; nothing a path could carry. */
export const CONTROL_LABEL = /^[a-z-]+~[a-z0-9]+$/;

/**
 * Admits a manifest order of pre-registered arms and A/A controls: a control's label matches
 * `CONTROL_LABEL`, its arm is in `pairs` and runs right before it, and each arm has at most one.
 */
export function requireOrder(
    order: readonly string[],
    arms: readonly string[],
    pairs: readonly (readonly string[])[],
): void {
    for (const arm of order) {
        const base = armBase(arm);
        const known =
            arms.includes(base) &&
            (arm === base ||
                (CONTROL_LABEL.test(arm) && pairs.some(([x, y]) => x === base && y === base)));
        if (!known) throw new Error(`manifest arm ${arm} is not a pre-registered arm`);
    }
    const controls = order.filter((arm) => arm !== armBase(arm));
    for (const control of controls) {
        const base = armBase(control);
        if (!order.includes(base)) throw new Error(`manifest arm ${control} runs without ${base}`);
        if (order.indexOf(control) !== order.indexOf(base) + 1) {
            throw new Error(`manifest arm ${control} runs apart from ${base}`);
        }
        if (controls.filter((c) => armBase(c) === base).length > 1) {
            throw new Error(`manifest order runs two A/A controls of ${base}`);
        }
    }
}

/**
 * `requireSeedOrder` requires at least one run arm, the run arms in `seedOrder`'s relative
 * order, and each A/A control right after its arm, once, for a registered `[arm, arm]` pair.
 */
export function requireSeedOrder(
    order: unknown,
    seedOrder: readonly string[],
    pairs: readonly (readonly string[])[],
): asserts order is string[] {
    const shown = JSON.stringify(order);
    if (!Array.isArray(order) || !order.every((a) => typeof a === "string")) {
        throw new Error(`manifest order ${shown} is not a list of arm labels`);
    }
    requireOrder(order, seedOrder, pairs);
    const runArms = order.filter((a) => a === armBase(a));
    const kept = seedOrder.filter((a) => runArms.includes(a));
    if (runArms.length === 0 || JSON.stringify(kept) !== JSON.stringify(runArms)) {
        throw new Error(
            `manifest order ${shown} does not keep the seed order ${JSON.stringify(seedOrder)}`,
        );
    }
}
const modelRef = (model: string) => `amazon-bedrock/${model}`;

/** The build clone's development payload manifest, whose embedding lane the fused fixture loads. */
export const payloadManifest = (checkout: string) =>
    join(checkout, "packages/host-linux-x64-gnu/payload-manifest.json");

/**
 * The models an arm's Pi lists in `models.json` and enables: the agent model and the side model
 * of Eidnara's own calls in that Pi, each once. The memory reviewer's stage-1 model is called by
 * the daemon's child Pi alone, which runs with a private home and Pi's built-in model list.
 */
export function piModels(ctx: Pick<HostContext, "model" | "sideModel">): string[] {
    return [...new Set([ctx.model, ...(ctx.sideModel ? [ctx.sideModel] : [])])];
}

/**
 * The display name Pi's `models.json` gives model `id`. Pi's Bedrock client places its cache
 * points (one after the system prompt, one at the end of the last user message) when the id or
 * the name of a Claude model holds a family string it knows (`supportsPromptCaching` in pi-ai's
 * `bedrock-converse-stream.js`: `-4-` in 0.80.2, and `opus-5` from 0.87). Under `on` the name
 * carries `-4-`, so every Pi caller that reads the definition (the agent loop, Pi's compaction,
 * the plugin's `streamSimple` calls, and the child `pi` a subagent runs in) places them; the
 * request's `modelId` is the id either way. Under `off` the name is the id, as Pi defaults it.
 */
export const piModelName = (id: string, caching: PromptCaching): string =>
    caching === "on" ? `${id} (cache points as claude -4- models)` : id;

/**
 * The `memory_reviewer` object a reviewer arm writes in both user tiers, and nothing for every
 * other arm: the switch, `contest` mode, the arm's side model as the review model (stage 2), and
 * `stage1Model`, the model the run registers, as the stage-1 decider. A reviewer arm of a run
 * that registers none is refused.
 */
const reviewerSwitch = (model: string, arm: ArmName, stage1Model: string | undefined) => {
    if (!reviewsMemory(ARM_PROFILES[arm])) return {};
    if (stage1Model === undefined) {
        throw new Error(
            `arm ${arm} runs the memory reviewer, and the run registers no stage-1 model`,
        );
    }
    return {
        memory_reviewer: {
            enabled: true,
            apply: "contest",
            model: modelRef(model),
            stage1_model: modelRef(stage1Model),
        },
    };
};

/**
 * The user-tier `eidnara.jsonc` an Eidnara arm writes. `compaction.enabled` is the arm's
 * `eidnara_compaction`; with it false the plugin keeps its knowledge layer (memory, injection,
 * notes, search) and leaves the context window to the host. An arm that delivers through explicit
 * search alone turns the auto-search hint and the automatic memory injection off.
 */
export function eidnaraUserConfig(
    connectionFile: string,
    model: string,
    arm: ArmName,
    reviewerStage1Model: string | undefined,
): Record<string, unknown> {
    return {
        enabled: true,
        host: { connection_file: connectionFile },
        compaction: { enabled: ARM_PROFILES[arm].eidnara_compaction },
        execute_threshold_percentage: 65,
        protected_tags: 20,
        history_budget_percentage: 0.15,
        history_summarizer: { model: modelRef(model) },
        context_researcher: { model: modelRef(model) },
        memory: {
            enabled: true,
            auto_promote: true,
            auto_capture: true,
            auto_search: { enabled: deliveryOf(ARM_PROFILES[arm]) === "automatic" },
            auto_inject: { enabled: deliveryOf(ARM_PROFILES[arm]) === "automatic" },
            git_commit_indexing: { enabled: false },
        },
        source_capture: { enabled: ARM_PROFILES[arm].source_capture },
        ...reviewerSwitch(model, arm, reviewerStage1Model),
    };
}

/**
 * The daemon's own user tier, which the hermetic host stack hands `direct_host_fixture`.
 * `source_capture.enabled` and `memory.auto_inject.enabled` are user-only, so the daemon reads
 * them here; the plugin's user tier carries the same values, as one user-tier file would.
 */
export const fixtureDaemonConfig = (
    model: string,
    arm: ArmName,
    reviewerStage1Model: string | undefined,
): Record<string, unknown> => ({
    history_summarizer: { module_model: modelRef(model) },
    memory: { auto_inject: { enabled: deliveryOf(ARM_PROFILES[arm]) === "automatic" } },
    source_capture: { enabled: ARM_PROFILES[arm].source_capture },
    ...reviewerSwitch(model, arm, reviewerStage1Model),
});

/**
 * The fixture control's timeout of one `review-drain` request: one hour. The fixture answers the
 * requests of its control connection one at a time, in order, and its client ends on the reply
 * to a request it stopped waiting for (Eidnara `hermetic-host.ts`, `FixtureControlClient`), so
 * the request stays open until the drain answers. A drain ends at the first pass that settles
 * nothing, and each review run ends within the reviewer's own request deadlines. One hour is
 * twelve times the wait of a settle step (`REVIEW_DRAIN_MS` in `driver.ts`) and three times the
 * job deadline of tiers S and M (1,200,000 ms), within which an unbroken chain of background
 * calls stops the run.
 */
export const REVIEW_DRAIN_REQUEST_MS = 3_600_000;

/** How long one liveness request waits for the fixture's answer: the stack's own control timeout. */
export const LIVENESS_REQUEST_MS = 5_000;

/**
 * The fixture's answer to one liveness command, over a connection to its control socket `path`
 * that the call opens and closes. The fixture serves each control connection on its own task
 * (Eidnara `direct_host_fixture.rs`, `run_control_server`), and its client ends on the reply to
 * a request it stopped waiting for, so a request that passes `timeoutMs` closes this connection
 * alone and the fixture's late reply reaches no reader.
 */
function fixtureLive(
    path: string,
    command: "history-summarizer-live" | "block-order-judging-live",
    timeoutMs: number,
): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const socket = createConnection({ path });
        let incoming = "";
        const fail = (why: string) => {
            clearTimeout(timer);
            socket.destroy();
            reject(new Error(`fixture control ${command} ${why}`));
        };
        const timer = setTimeout(() => fail(`timed out after ${timeoutMs} ms`), timeoutMs);
        socket.once("connect", () => {
            socket.write(`${JSON.stringify({ id: 1, command: { name: command } })}\n`);
        });
        socket.on("error", (caught) => fail(`failed: ${caught.message}`));
        socket.on("close", () => fail("connection closed before an answer"));
        socket.on("data", (chunk) => {
            incoming += chunk.toString();
            const newline = incoming.indexOf("\n");
            if (newline < 0) return;
            const line = incoming.slice(0, newline);
            let live: unknown;
            try {
                const reply = JSON.parse(line);
                if (reply?.id === 1 && reply.ok === true) live = reply.result?.live;
            } catch {
                live = undefined;
            }
            if (typeof live !== "boolean") return fail(`answered ${line.slice(0, 200)}`);
            clearTimeout(timer);
            socket.destroy();
            resolve(live);
        });
    });
}

export interface DaemonContext {
    config: SimConfig;
    root: string;
    dataDir: string;
    logFile: string;
    offsetFile: string;
    proxyHttp1: string;
    proxyHttp2: string;
    model: string;
    /** The arm label the daemon serves; its base arm's profile sets the daemon config. */
    arm: string;
    /** The run's registered stage-1 model of the memory reviewer, which a reviewer arm's daemon config names. */
    reviewerStage1Model?: string;
}

export class DaemonStack {
    private stack: Untyped = null;
    connectionFile = "";

    constructor(private readonly ctx: DaemonContext) {}

    pid(stack: Untyped = this.stack): number | null {
        return stack?.child?.pid ?? null;
    }

    /** The harness runtime the daemon executes lives beside the arm, outside every path the host can write. */
    get runtimeDir(): string {
        return join(dirname(this.ctx.root), "runtime");
    }

    async start(): Promise<void> {
        const { config } = this.ctx;
        const hr = await v1(config, "packages/e2e-tests/src/bedrock-peer/harness-runtime.ts");
        const hh = await v1(config, "packages/e2e-tests/src/rust-runner/hermetic-host.ts");
        const sources = hr.detectHarnessRuntimeSources();
        if (!sources.ok) throw new Error(`harness runtime sources: ${sources.reason}`);
        // Each start regenerates the runtime, which lives beside the arm; the arm root and the
        // arm directory both have to be real directories before anything is removed.
        realBase(this.ctx.root);
        const armDir = realBase(dirname(this.ctx.root));
        rmSync(this.runtimeDir, { recursive: true, force: true });
        const runtimeDir = realDir(armDir, "runtime");
        // The store sits beside the arm root, so its walk starts at the arm directory both share.
        const store = relative(armDir, this.ctx.dataDir);
        if (store.startsWith("..") || isAbsolute(store)) {
            throw new Error(`daemon store ${this.ctx.dataDir} lies outside ${armDir}`);
        }
        realDir(armDir, store);
        const harnessRuntime = hr.writeHarnessRuntime({
            dir: runtimeDir,
            sources: sources.sources,
            piInstall: config.pi_install,
            opencodeBaseUrl: this.ctx.proxyHttp1,
            piBaseUrl: this.ctx.proxyHttp2,
            anthropicSentinelUrl: this.ctx.proxyHttp1,
            credentials: {
                accessKeyId: DUMMY_AWS.AWS_ACCESS_KEY_ID,
                secretAccessKey: DUMMY_AWS.AWS_SECRET_ACCESS_KEY,
                region: DUMMY_AWS.AWS_REGION,
            },
        });
        this.stack = await hh.HermeticHostStack.start({
            dataDir: this.ctx.dataDir,
            fixtureBin: config.daemon_binary,
            startTimeoutMs: 300_000,
            harnessRuntime,
            credentialSource: DUMMY_AWS,
            daemonConfig: fixtureDaemonConfig(
                this.ctx.model,
                armBase(this.ctx.arm),
                this.ctx.reviewerStage1Model,
            ),
            ...(ARM_PROFILES[armBase(this.ctx.arm)].daemon === "direct-host-fixture-fused"
                ? { productionSearchManifest: payloadManifest(config.eidnara_checkout) }
                : {}),
            daemonEnv: faketimeEnv(this.ctx.offsetFile),
        });
        this.connectionFile = this.stack.connectionFile;
        this.attach();
    }

    private logError: unknown;

    /**
     * Every chunk the daemon writes goes to `daemon.log` as it arrives, so a kill at any point
     * loses nothing already written. O_NOFOLLOW makes a symlink left at the log path fail the
     * append instead of redirecting it, O_NONBLOCK turns a FIFO with no reader into ENXIO instead
     * of a blocked open, and anything but a regular file is refused; the first failure surfaces
     * at stop.
     */
    private append(chunk: Buffer): void {
        const flags =
            constants.O_WRONLY |
            constants.O_APPEND |
            constants.O_CREAT |
            constants.O_NOFOLLOW |
            constants.O_NONBLOCK;
        try {
            const fd = openSync(this.ctx.logFile, flags, 0o600);
            try {
                if (!fstatSync(fd).isFile())
                    throw new Error(`${this.ctx.logFile} is not a regular file`);
                for (let at = 0; at < chunk.length; ) at += writeSync(fd, chunk, at);
            } finally {
                closeSync(fd);
            }
        } catch (caught) {
            this.logError ??= caught;
        }
    }

    /**
     * Follows the current daemon generation's output; a restart attaches to the next one. The
     * output the stack captured while the generation started is written first, so the log opens
     * with the startup lines the readiness wait consumed.
     */
    private attach(): void {
        const stack = this.stack;
        if (!stack) return;
        const captured = `${stack.stdout ?? ""}${stack.stderr ?? ""}`;
        if (captured.length > 0) this.append(Buffer.from(captured));
        const child = stack.child;
        const sink = (chunk: Buffer) => this.append(chunk);
        child?.stdout?.on("data", sink);
        child?.stderr?.on("data", sink);
    }

    /**
     * The `source_capture` counters the running daemon generation reports once every capture job
     * has settled, through the fixture's control socket. The counters are process-local, so they
     * cover the generation since its last start.
     */
    async sourceCapture(timeoutMs = 30_000): Promise<Record<string, number>> {
        const read = this.stack?.settledSourceCapture;
        if (typeof read !== "function") {
            throw new Error("the daemon's fixture control reports no source capture counters");
        }
        return await read.call(this.stack, timeoutMs);
    }

    /**
     * Runs the daemon's memory reviewer passes until one settles nothing, through the fixture's
     * `review-drain` control, and resolves to the number of review runs that settled once the
     * control answers. The control request's own timeout is `REVIEW_DRAIN_REQUEST_MS`. A build
     * whose fixture control has no such request throws.
     */
    async reviewDrain(): Promise<number> {
        const drain = this.stack?.reviewDrain;
        if (typeof drain !== "function") {
            throw new Error("the daemon's fixture control has no review drain");
        }
        return await drain.call(this.stack, REVIEW_DRAIN_REQUEST_MS);
    }

    /**
     * Whether the build's fixture control answers `history-summarizer-live` and
     * `block-order-judging-live`, which the hermetic host stack of a build with the block-order
     * judging exposes as `historySummarizerLive` and `blockOrderJudgingLive`, at the control
     * socket the stack names as `controlPath`.
     */
    get reportsLiveness(): boolean {
        return (
            typeof this.stack?.historySummarizerLive === "function" &&
            typeof this.stack?.blockOrderJudgingLive === "function" &&
            typeof this.stack?.controlPath === "string"
        );
    }

    /**
     * Whether a history summarizer firing and whether a block-order judging run is in progress
     * in the running daemon generation, one control request each. A judging run asks its batches
     * one after another, so between two of its calls the proxy holds no open call of the daemon
     * while the run is live. The second request starts only before the wall time `until`: a first
     * answer at or past `until` returns null.
     *
     * Each request travels on a connection of its own to the fixture's control socket
     * (`fixtureLive`), which a request that passes `requestMs` closes. The stack's own control
     * connection, which carries the capture counters and the review drains, takes no liveness
     * request, so a liveness reply that arrives after its timeout reaches a closed socket.
     */
    async backgroundLive(
        until = Number.POSITIVE_INFINITY,
        requestMs = LIVENESS_REQUEST_MS,
    ): Promise<{ summarizer: boolean; judging: boolean } | null> {
        const path: string = this.stack.controlPath;
        const summarizer = await fixtureLive(path, "history-summarizer-live", requestMs);
        if (Date.now() >= until) return null;
        const judging = await fixtureLive(path, "block-order-judging-live", requestMs);
        return { summarizer, judging };
    }

    /** The session the status route binds; the daemon excludes a `cli` binding from every background view. */
    private static readonly STATUS_SESSION = "sim-status";

    /** The connection and the Context route status reads use, open for one daemon generation. */
    private statusRoute: { client: Untyped; route: Untyped } | null = null;

    private async closeStatus(): Promise<void> {
        const open = this.statusRoute;
        this.statusRoute = null;
        await open?.client.closeAsync().catch(() => undefined);
    }

    /**
     * Reads the daemon's own status over an observational route (harness `cli`, Eidnara
     * `OBSERVATIONAL_HARNESS`): the `process_memory` block and the memory reviewer's activation
     * state and quota count of the Context module's `status` answer and, with `lifecycle`, the record state, admission, and `progress` block of
     * `search.lifecycle.status`. The route stays open between reads, so a read binds and tears
     * down no session. A failed read closes the connection, and the next read opens a new one.
     */
    async status(
        lifecycle: boolean,
        timeoutMs = 10_000,
    ): Promise<Pick<DaemonStatusReading, "process_memory" | "memory_reviewer" | "search">> {
        const identity = {
            project_root: this.ctx.root,
            harness: "cli",
            session: DaemonStack.STATUS_SESSION,
        };
        try {
            if (!this.statusRoute) {
                const { HostClient } = await v1(
                    this.ctx.config,
                    "packages/opencode-plugin/src/shared/host-client/index.ts",
                );
                const client = await HostClient.connect({
                    connectionFile: this.connectionFile,
                    identity,
                    targetKind: "tool_provider",
                    credentialSource: DUMMY_AWS,
                });
                this.statusRoute = { client, route: null };
                this.statusRoute.route = await client.routeOpen(
                    { kind: "tool_provider", module_id: "context" },
                    identity,
                );
            }
            const { client, route } = this.statusRoute;
            const ask = (body: Record<string, unknown>): Promise<Untyped> =>
                client.request(route, body, { timeoutMs });
            const status = await ask({ method: "status" });
            const memory = status?.process_memory;
            const answer = lifecycle
                ? await ask({
                      method: "search.lifecycle.status",
                      session_id: DaemonStack.STATUS_SESSION,
                      project_root: this.ctx.root,
                  })
                : null;
            return {
                process_memory: processMemoryBlock(memory),
                memory_reviewer: reviewerBlock(status?.memory_reviewer),
                search: answer?.kind === "status" ? lifecycleReading(answer) : null,
            };
        } catch (caught) {
            await this.closeStatus();
            throw caught;
        }
    }

    /** Set between `crash` and the `restart` that starts the replacement. */
    private crashed = false;

    /**
     * Kills the daemon by SIGKILL; the store stays as the kill left it until `restart` starts
     * the replacement. The dead generation's last bytes stream to the log while it dies.
     */
    async crash(): Promise<void> {
        await this.closeStatus();
        await this.stack.crashHost();
        this.crashed = true;
    }

    /** Starts the replacement daemon, killing the current one first unless `crash` already did. */
    async restart(): Promise<void> {
        await this.closeStatus();
        if (!this.crashed) await this.stack.crashHost();
        this.crashed = false;
        // A start that fails still captured the new generation's output; it reaches the log too.
        try {
            await this.stack.startHost();
        } finally {
            this.attach();
        }
    }

    async stop(): Promise<void> {
        await this.closeStatus();
        const stack = this.stack;
        if (!stack) return;
        const failures: unknown[] = [];
        let stopConfirmed = true;
        try {
            await stack.terminateHost();
        } catch (caught) {
            // terminateHost gives up after SIGTERM; the stack's SIGKILL path ends the daemon.
            failures.push(caught);
            await stack.crashHost().catch((killFailure: unknown) => {
                failures.push(killFailure);
                stopConfirmed = false;
            });
        }
        // A daemon whose forced stop is unconfirmed stays tracked, so a later stop can retry.
        if (failures.length === 0 || stopConfirmed) this.stack = null;
        if (this.logError !== undefined) failures.push(this.logError);
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1) {
            throw new Error(`daemon stop failed: ${failures.map(String).join("; ")}`);
        }
    }
}

/** A JSON object: the shape of a status block, which an array or a scalar in its place is not. */
const isRecord = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

const uint = (v: unknown): number | null =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

/** `value` when it is a non-negative integer or null, the wire's `i64 | null`; undefined for anything else, an absent key included. */
const nullableUint = (value: unknown): number | null | undefined =>
    value === null ? null : (uint(value) ?? undefined);

/**
 * The `progress` block `P` of `search.lifecycle.status` (Eidnara host wire protocol, Search
 * lifecycle operations) when `p` has that shape: `tip`, `checkpoint`, and `lag_commits` each an
 * integer or null, the three rebuild counts, and `blocked` a string or null. Any other value is
 * no progress block.
 */
export function progressBlock(p: unknown): SearchProgress | null {
    if (!isRecord(p) || !isRecord(p.rebuilds)) return null;
    const [tip, checkpoint, lag] = [p.tip, p.checkpoint, p.lag_commits].map(nullableUint);
    const [recorded, completed, renewed] = ["recorded", "completed", "renewed"].map((k) =>
        uint((p.rebuilds as Record<string, unknown>)[k]),
    );
    const blocked = p.blocked;
    if (tip === undefined || checkpoint === undefined || lag === undefined) return null;
    if (recorded == null || completed == null || renewed == null) return null;
    if (blocked !== null && typeof blocked !== "string") return null;
    return {
        tip,
        checkpoint,
        lag_commits: lag,
        rebuilds: { recorded, completed, renewed },
        blocked: blocked === null ? null : blocked.slice(0, 512),
    };
}

/**
 * The `process_memory` block of the Context module's `status` answer when `m` has the fields
 * Eidnara's `process_memory.rs` writes: the resident byte counts and the thread count each an
 * integer or null, and the two C-heap release totals. Any other value is no block.
 */
export function processMemoryBlock(m: unknown): Record<string, unknown> | null {
    if (!isRecord(m)) return null;
    const nullable = ["rss_anon_bytes", "rss_file_bytes", "rss_shmem_bytes", "threads"];
    const totals = ["c_heap_releases", "c_heap_release_resident_drop_bytes"];
    return nullable.every((k) => nullableUint(m[k]) !== undefined) &&
        totals.every((k) => uint(m[k]) !== null)
        ? m
        : null;
}

/**
 * The `memory_reviewer` block of the Context module's `status` answer as a sample records it: its
 * `activation_state`, a short name such as `open` or `missing` (Eidnara
 * `memory_reviewer/lifecycle.rs` `ActivationState`), and, when the daemon reports it as a
 * count, `projects_at_metadata_quota`: the projects whose review metadata leaves less room than
 * one job under the per-project quota (`crates/memory-store/src/lib.rs`, from `eval/wM` on, once
 * the block holds a sample of the store's facts). Any other value is no block.
 */
export function reviewerBlock(
    m: unknown,
): { activation_state: string; projects_at_metadata_quota?: number } | null {
    if (!isRecord(m)) return null;
    const state = m.activation_state;
    if (typeof state !== "string" || !/^[a-z_]{1,40}$/.test(state)) return null;
    const atQuota = uint(m.projects_at_metadata_quota);
    return atQuota === null
        ? { activation_state: state }
        : { activation_state: state, projects_at_metadata_quota: atQuota };
}

/** The `status` answer of `search.lifecycle.status` as a sample records it; a field of another shape reads as null. */
export function lifecycleReading(answer: Untyped): NonNullable<DaemonStatusReading["search"]> {
    const text = (v: unknown) => (typeof v === "string" ? v : null);
    return {
        state: text(answer?.record?.state),
        admission: text(answer?.admission?.state),
        progress: progressBlock(answer?.progress),
    };
}

/** How long a close whose launch is confirmed gone waits for the runtime to report the exit. */
export const PI_EXIT_EVENT_MS = 1_000;

/**
 * Lets the process exit past a launch the tree stop confirmed gone whose exit the runtime never
 * reported: the unreported handle and its pipes would otherwise hold the event loop open after
 * the run's journal is sealed.
 */
function releaseStopped(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.unref();
    for (const pipe of [child.stdout, child.stderr]) pipe?.destroy();
}

function exitEvent(child: ChildProcess, ms: number): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            child.off("exit", done);
            resolve();
        };
        const timer = setTimeout(done, ms);
        child.once("exit", done);
    });
}

/** Runs each step in order, whatever the earlier ones did, and returns their failures. */
async function settleAll(steps: Array<() => Promise<unknown>>): Promise<unknown[]> {
    const failures: unknown[] = [];
    for (const step of steps) {
        try {
            await step();
        } catch (caught) {
            failures.push(caught);
        }
    }
    return failures;
}

function turnResult(outcome: Untyped): PromptResult {
    const messages = (outcome.messages ?? []) as Array<Record<string, Untyped>>;
    const last = messages.filter((m) => m.role === "assistant").at(-1);
    return last?.stopReason === "error" ? { error: String(last.errorMessage ?? "error") } : {};
}

/** The canonical node preflight probes; `root` is the install tree the sandbox keeps read-only. */
export { nodeInstall };

export const hostNode = () => nodeInstall(Bun.which("node") ?? "node");

/** Paths every sandboxed process of an arm reads but must not change: toolchains, the interposer, Eidnara sources, the clock. */
export function readOnlyPaths(ctx: {
    config: SimConfig;
    launcher: string;
    offsetFile: string;
}): string[] {
    const { config, launcher } = ctx;
    const interposer = dirname(dirname(FAKETIME_LIB));
    return [
        ...config.toolchain.keep,
        toolbinDir(launcher),
        interposer,
        config.eidnara_checkout,
        // The scheduler writes the scenario clock from outside; hosts only read it.
        dirname(ctx.offsetFile),
    ];
}

export abstract class SimHost {
    readonly toolchain: { path: string; env: Record<string, string> };

    constructor(readonly ctx: HostContext) {
        this.toolchain = toolchainEnv(ctx.config, ctx.launcher);
    }

    get timeEnv(): Record<string, string> {
        return faketimeEnv(this.ctx.offsetFile);
    }

    /** Paths the host reads but must not change: toolchains, the interposer, eidnara sources. */
    get readOnly(): string[] {
        return readOnlyPaths(this.ctx);
    }

    /** The launcher masks the run root, so a workspace exists inside the sandbox only below a kept path. */
    protected requireKeptWorkspace(cwd: string): void {
        const real = realpathSync(cwd);
        const kept = this.ctx.keep.map((k) => realpathSync(k));
        if (!kept.some((k) => real === k || real.startsWith(`${k}/`))) {
            throw new Error(`workspace ${cwd} is not under a kept path`);
        }
    }

    protected controlDir(rel: string): string {
        return realDir(this.ctx.root, rel);
    }

    /** The file is created fresh and renamed into place, so a symlink left at `path` is replaced, never followed. */
    protected writeControlFile(path: string, content: string): void {
        const staged = `${path}.${process.pid}`;
        // A staged file left by an interrupted write is removed, never followed, before the fresh one.
        rmSync(staged, { force: true });
        writeFileSync(staged, content, { flag: "wx" });
        renameSync(staged, path);
    }

    // A launch whose start time was never read cannot be told from a reused pid, so it is
    // left alone; its launcher had already exited, which ends the sandbox's namespace.
    // Returns whether the stop was confirmed through the launch's identity.
    protected async stopTree(
        pid: number | null | undefined,
        start: string | null,
    ): Promise<boolean> {
        if (pid == null || start === null) return false;
        if (!(await stopOwnedTree(pid, 10_000, start)))
            throw new Error(`host tree ${pid} survived SIGKILL`);
        return true;
    }

    abstract openSession(cwd: string, session: string, connection: string | null): Promise<void>;
    abstract prompt(text: string, timeoutMs: number, interruptMs?: number): Promise<PromptResult>;
    private closing: Promise<void> | null = null;

    /** Closes the session; concurrent callers share one in-progress close. */
    closeSession(): Promise<void> {
        this.closing ??= this.shutdownSession().finally(() => {
            this.closing = null;
        });
        return this.closing;
    }

    protected abstract shutdownSession(): Promise<void>;
    abstract transcriptEnv(): Record<string, string>;
    abstract hostPid(): number | null;

    private tools: ToolRun[] = [];

    protected logTool(
        tool: string,
        args: Record<string, unknown> | undefined,
        exit: number | null,
        scenario_ms = this.ctx.now?.() ?? 0,
        call?: string,
    ) {
        const run: ToolRun = { command: toolCommand(tool, args), exit, scenario_ms };
        if (call) run.call = call;
        this.tools.push(run);
        this.ctx.onTool?.(run);
    }

    protected unfinished(): ToolRun[] {
        return [];
    }

    drainTools(): ToolRun[] {
        const open = this.unfinished();
        for (const run of open) this.ctx.onTool?.(run);
        return [...this.tools.splice(0), ...open];
    }

    /** The launch identity the state records: the pid and the start captured when it was launched. */
    hostIdentity(): { pid: number; start: string | null } | null {
        const pid = this.hostPid();
        return pid === null ? null : { pid, start: (this.ctx.procStart ?? processStart)(pid) };
    }
}

export class PiSimHost extends SimHost {
    private rpc: Untyped = null;
    private launchStart: string | null = null;
    readonly agentDir = join(this.ctx.root, "home/.pi/agent");
    private readonly started = new Map<
        string,
        { tool: string; args: Record<string, unknown>; scenario_ms: number }
    >();

    protected override unfinished(): ToolRun[] {
        const open = [...this.started.entries()];
        this.started.clear();
        return open.map(([call, t]) => ({
            command: toolCommand(t.tool, t.args),
            exit: null,
            scenario_ms: t.scenario_ms,
            call,
        }));
    }

    /**
     * A tool run is timed from its start event, the moment the action began, and reported to
     * the recorder at that moment with a null exit, so a kill before the end event leaves the
     * run on record; the end event reports it again with its exit.
     */
    private toolEvent(e: Untyped): void {
        if (e.type === "tool_execution_start") {
            const scenario_ms = this.ctx.now?.() ?? 0;
            this.started.set(e.toolCallId, { tool: e.toolName, args: e.args, scenario_ms });
            const command = toolCommand(e.toolName, e.args);
            this.ctx.onTool?.({ command, exit: null, scenario_ms, call: e.toolCallId });
        }
        if (e.type !== "tool_execution_end") return;
        const run = this.started.get(e.toolCallId);
        this.started.delete(e.toolCallId);
        if (!run) return;
        const exit = e.isError === true ? 1 : 0;
        this.logTool(run.tool, run.args, exit, run.scenario_ms, e.toolCallId);
    }

    private writeConfigs(connectionFile: string | null): void {
        const agentDir = this.controlDir("home/.pi/agent");
        const settings = {
            packages: [],
            defaultProvider: "amazon-bedrock",
            defaultModel: this.ctx.model,
            enabledModels: piModels(this.ctx).map(modelRef),
            compaction: { enabled: ARM_PROFILES[this.ctx.arm].host_compaction },
            retry: { enabled: true },
            defaultThinkingLevel: "off",
            quietStartup: true,
            enableInstallTelemetry: false,
        };
        this.writeControlFile(join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
        const models = piModels(this.ctx).map((id) => ({
            id,
            name: piModelName(id, this.ctx.promptCaching ?? "off"),
            api: "bedrock-converse-stream",
            reasoning: false,
            input: ["text"],
            contextWindow: this.ctx.contextLimit,
            maxTokens: 8192,
            cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
        }));
        const providers = { "amazon-bedrock": { baseUrl: this.ctx.proxyHttp2, models } };
        this.writeControlFile(
            join(agentDir, "models.json"),
            JSON.stringify({ providers }, null, 2),
        );
        if (connectionFile) {
            const dir = this.controlDir("home/config/eidnara");
            const config = eidnaraUserConfig(
                connectionFile,
                this.ctx.sideModel ?? this.ctx.model,
                this.ctx.arm,
                this.ctx.reviewerStage1Model,
            );
            this.writeControlFile(join(dir, "eidnara.jsonc"), JSON.stringify(config, null, 2));
        }
    }

    async openSession(cwd: string, session: string, connection: string | null): Promise<void> {
        this.requireKeptWorkspace(cwd);
        const { config } = this.ctx;
        const rpcClient = await v1(config, "packages/e2e-tests/src/pi-runner/rpc-client.ts");
        this.writeConfigs(connection);
        const cli = piCli(config);
        const args = [cli, "--mode", "rpc", "--session-id", `sim-${session}`];
        args.push("--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes");
        if (connection)
            args.push("--extension", join(config.eidnara_checkout, "packages/pi-plugin"));
        args.push("--model", modelRef(this.ctx.model));
        const node = hostNode();
        const home = join(this.ctx.root, "home");
        const tools = this.toolchain;
        const env = {
            PATH: `${node.bin}:${sandboxPath(tools.path)}`,
            ...tools.env,
            ...DUMMY_AWS,
            HOME: home,
            PI_CODING_AGENT_DIR: this.agentDir,
            XDG_CONFIG_HOME: join(home, "config"),
            XDG_DATA_HOME: join(home, "data"),
            XDG_CACHE_HOME: join(home, "cache"),
            EIDNARA_LOG_PATH: join(this.ctx.root, "eidnara.log"),
            PI_OFFLINE: "1",
            PI_SKIP_VERSION_CHECK: "1",
        };
        const ro = [...this.readOnly, node.root, config.pi_install];
        const argv = launch(
            this.ctx.launcher,
            this.ctx.keep,
            this.timeEnv,
            [node.exe, ...args],
            ro,
            cwd,
        );
        // The shell waits for one line on fd 3 before it execs the launcher, so Pi starts only once
        // the driver has recorded the pid; stdin stays Pi's RPC channel. A harness that dies first
        // closes the pipe and the shell exits, and a record that fails ends the shell the same way.
        const gated = ["/bin/sh", "-c", 'read _ <&3 && exec 3<&- "$@"', "sh", ...argv];
        const child: ChildProcess = spawn(gated[0] as string, gated.slice(1), {
            cwd,
            env,
            stdio: ["pipe", "pipe", "pipe", "pipe"],
        });
        const read = this.ctx.procStart ?? processStart;
        this.launchStart = child.pid === undefined ? null : read(child.pid);
        const spawnError = new Promise<never>((_, reject) => child.once("error", reject));
        spawnError.catch(() => undefined);
        this.rpc = new rpcClient.PiRpcProcess(child, new rpcClient.PiRpcProtocol(), {
            stderrLimit: 20_000,
        });
        this.started.clear();
        this.rpc.onEvent((e: Untyped) => this.toolEvent(e));
        const gate = child.stdio[3] as import("node:stream").Writable | null;
        try {
            // The record names the launch by pid and start; a start the kernel did not report
            // leaves nothing the next reap could match, so the gated shell ends unreleased.
            if (this.launchStart === null) {
                throw new Error(`Pi launch ${child.pid} has no start identity`);
            }
            this.ctx.onSpawn?.();
        } catch (caught) {
            gate?.destroy();
            child.kill("SIGKILL");
            this.rpc = null;
            throw caught;
        }
        gate?.end("\n");
        const ready = this.rpc.sendCommand("get_state", {}, { timeoutMs: 120_000 });
        try {
            const state = await Promise.race([ready, spawnError]);
            if (state.success === false) {
                throw new Error(`Pi get_state refused: ${JSON.stringify(state).slice(0, 2000)}`);
            }
        } catch (caught) {
            await this.closeSession();
            throw caught;
        }
    }

    hostPid(): number | null {
        return this.rpc?.child?.pid ?? null;
    }

    override hostIdentity(): { pid: number; start: string | null } | null {
        const pid = this.hostPid();
        return pid === null ? null : { pid, start: this.launchStart };
    }

    // Pi emits `agent_end` with `willRetry: true` before it retries a failed request itself,
    // so the turn is over only at an end Pi will not retry.
    private agentEnd(timeoutMs: number, signal?: AbortSignal): Promise<Untyped> {
        const end = this.rpc.waitForEvent(
            (e: Untyped) => e.type === "agent_end" && e.willRetry !== true,
            { timeoutMs, label: "agent_end", signal },
        );
        end.catch(() => undefined);
        return end;
    }

    async prompt(text: string, timeoutMs: number, interruptMs?: number): Promise<PromptResult> {
        if (!this.rpc)
            return { error: "Pi process is gone; the prompt was never sent", undelivered: true };
        const deadline = Date.now() + timeoutMs;
        const watch = { activity: 0, last: undefined as Untyped, promised: 0 };
        const off = this.rpc.onEvent((e: Untyped) => {
            if (e.type === "agent_start" || e.type === "compaction_start") watch.activity++;
            // compaction_end with willRetry promises a fresh run, which settles only at its own end.
            if (e.type === "compaction_end" && e.willRetry === true) {
                watch.activity++;
                watch.promised++;
            }
            if (e.type === "agent_start" && watch.promised > 0) watch.promised--;
            if (e.type === "agent_end" && e.willRetry !== true) {
                watch.activity++;
                watch.last = e;
            }
        });
        const waiting = new AbortController();
        const end = this.agentEnd(timeoutMs, waiting.signal);
        let ended = false;
        end.then(
            () => {
                ended = true;
            },
            () => undefined,
        );
        let settling = false;
        let accepted = false;
        try {
            const response = await this.rpc.sendCommand("prompt", { message: text }, { timeoutMs });
            if (response.success === false) {
                waiting.abort();
                return { error: JSON.stringify(response).slice(0, 2000), undelivered: true };
            }
            accepted = true;
            const first =
                interruptMs === undefined ? await end : await withDeadline(end, interruptMs);
            if (first === null) {
                // The user's abort ends the turn through Pi's abort path. The turn's own waiter
                // reads the ending, whether the abort landed, failed, or stalls, within the drain
                // wait; an abort that reached Pi after the agent had finished leaves a stop
                // reason other than `aborted`, and the turn reports as it ended.
                this.rpc
                    .sendCommand("abort", {}, { timeoutMs: this.drainMs })
                    .catch(() => undefined);
                const ending = await withDeadline(end, this.drainMs).catch(() => null);
                if (ending === null) {
                    waiting.abort();
                    throw new Error(
                        `Pi turn still running ${this.drainMs} ms after the user's abort`,
                    );
                }
                const messages = (ending.messages ?? []) as Array<Record<string, Untyped>>;
                const last = messages.filter((m) => m.role === "assistant").at(-1);
                if (last?.stopReason === "aborted") return { interrupted: true };
                settling = true;
                return turnResult((await this.settle(watch, deadline)) ?? ending);
            }
            settling = true;
            return turnResult(await this.settle(watch, deadline));
        } catch (caught) {
            // An agent_end already seen settles the turn, whatever became of the prompt response.
            if (watch.last && !settling) {
                settling = true;
                try {
                    return turnResult(await this.settle(watch, deadline));
                } catch {
                    // A settle that fails here takes the abort-and-drain path below.
                }
            }
            // The drain waiter is armed before one event-loop tick passes, so no agent_end falls
            // between listeners. An end the turn's own waiter saw (a same-tick end included)
            // settles the drain at once unless a settle was tried, since a failed settle leaves
            // Pi possibly still running.
            const fresh = this.agentEnd(this.drainMs);
            await Bun.sleep(0);
            const drained = ended && !settling ? Promise.resolve() : fresh;
            // The abort runs alongside the drain, so an abort that never answers cannot delay it.
            this.rpc.sendCommand("abort", {}, { timeoutMs: this.drainMs }).catch(() => undefined);
            // A turn that outlives the abort would end during the next turn and be taken for it.
            await drained.catch((reason: unknown) => {
                throw new Error(
                    `Pi turn still running ${this.drainMs} ms after abort (${String(reason)})`,
                );
            });
            // A prompt the command never accepted was never received.
            const receipt = accepted ? {} : { undelivered: true as const };
            return { error: String(caught).slice(0, 2000), ...receipt };
        } finally {
            off();
        }
    }

    // After its last agent_end, Pi may compact and continue the run, emitting compaction_start
    // and a fresh agent_start. The turn is settled once Pi reports itself idle and a quiet window
    // passes with neither, and the turn's result is then the last agent_end Pi will not retry.
    protected settleMs = 1_000;
    protected drainMs = 30_000;

    private async settle(
        watch: { activity: number; last: Untyped; promised: number },
        deadline: number,
    ): Promise<Untyped> {
        for (;;) {
            const mark = watch.activity;
            // The quiet window always runs in full; a late continuation must have room to appear.
            await Bun.sleep(this.settleMs);
            // The state check gets the turn's remaining time, with at least 1 s to answer.
            const timeoutMs = Math.max(1_000, deadline - Date.now());
            const state = await this.rpc.sendCommand("get_state", {}, { timeoutMs });
            if (state.success === false) {
                throw new Error(`Pi get_state refused while settling: ${JSON.stringify(state)}`);
            }
            const busy = state.data?.isStreaming === true || state.data?.isCompacting === true;
            if (!busy && watch.promised === 0 && watch.activity === mark) return watch.last;
            if (Date.now() >= deadline) throw new Error("Pi turn still busy at its deadline");
        }
    }

    // The handle is cleared only after the whole teardown succeeds, so a failed close can be retried.
    // A stop that stopTree confirms is the proof of exit; the launcher's exit event can trail it.
    protected async shutdownSession(): Promise<void> {
        const rpc = this.rpc;
        if (!rpc) return;
        rpc.child.stdin?.end();
        let confirmed = false;
        const failures = await settleAll([
            async () => {
                confirmed = await this.stopTree(rpc.child.pid, this.launchStart);
            },
            () =>
                confirmed
                    ? exitEvent(rpc.child, PI_EXIT_EVENT_MS).then(() => releaseStopped(rpc.child))
                    : rpc.shutdown(10_000),
        ]);
        if (failures.length > 0) throw failures[0];
        this.rpc = null;
    }

    transcriptEnv(): Record<string, string> {
        return { PI_CODING_AGENT_DIR: this.agentDir };
    }
}

const NON_INTERACTIVE = ["question", "plan_enter", "plan_exit"].map((permission) => ({
    permission,
    action: "deny",
    pattern: "*",
}));

/** A tool part's exit by its OpenCode status; a pending or running part has none. */
const EXIT: Record<string, number> = { completed: 0, error: 1 };

/** An OpenCode tool part's stable id, which keys its run across the turn's listing and a resume. */
const callId = (part: Untyped): string | undefined => {
    const id = part.callID ?? part.id;
    return typeof id === "string" ? `oc:${id}` : undefined;
};

export class OpencodeSimHost extends SimHost {
    private oc: Untyped = null;
    private client: Untyped = null;
    private sid: string | null = null;
    private readonly home = join(this.ctx.root, "home");
    protected abortWaitMs = 30_000;
    protected setupMs = 120_000;
    private launched: { pid: number | null; start: string | null } | null = null;

    async openSession(cwd: string, session: string, connection: string | null): Promise<void> {
        this.requireKeptWorkspace(cwd);
        const { config } = this.ctx;
        const spawnMod = await v1(config, "packages/e2e-tests/src/opencode-runner/spawn.ts");
        const extra: Record<string, unknown> = {
            model: modelRef(this.ctx.model),
            small_model: modelRef(this.ctx.model),
            share: "disabled",
        };
        if (ARM_PROFILES[this.ctx.arm].host_compaction) {
            extra.compaction = { auto: true, prune: true };
        }
        if (!connection) extra.plugin = [];
        const { binary, root } = opencodeInstall(config);
        const ro = [...this.readOnly, root];
        const launcher = plainPath(this.ctx.launcher);
        const hostbin = dirname(
            this.writeWrapper(launch(launcher, this.ctx.keep, this.timeEnv, [binary], ro, cwd)),
        );
        // The v1 runner rewrites the configuration on each spawn, so an earlier session's files go first.
        rmSync(join(this.controlDir("home"), "config"), { recursive: true, force: true });
        const env = {
            configDir: this.controlDir("home/config"),
            dataDir: this.controlDir("home/data"),
            cacheDir: this.controlDir("home/cache"),
            workdir: cwd,
        };
        const eidnara = connection
            ? {
                  eidnaraConfig: eidnaraUserConfig(
                      connection,
                      this.ctx.sideModel ?? this.ctx.model,
                      this.ctx.arm,
                      this.ctx.reviewerStage1Model,
                  ),
                  userHostConnectionFile: connection,
              }
            : {};
        this.oc = await spawnMod.spawnOpencode({
            mockProviderURL: this.ctx.proxyHttp1,
            existingEnv: env,
            provisionHost: false,
            modelContextLimit: this.ctx.contextLimit,
            modelOutputLimit: 8192,
            modelId: this.ctx.model,
            bedrock: {
                baseURL: this.ctx.proxyHttp1,
                region: DUMMY_AWS.AWS_REGION,
                model: this.ctx.model,
                anthropicSentinelURL: this.ctx.proxyHttp1,
            },
            openCodeConfigExtra: extra,
            ...eidnara,
            extraEnv: {
                ...this.toolchain.env,
                ...DUMMY_AWS,
                HOME: this.home,
                XDG_STATE_HOME: join(this.home, "state"),
                EIDNARA_LOG_PATH: join(this.ctx.root, "eidnara.log"),
                PATH: `${hostbin}:${sandboxPath(this.toolchain.path)}`,
            },
        });
        const launchedPid = this.hostPid();
        this.launched = {
            pid: launchedPid,
            start: launchedPid === null ? null : processStart(launchedPid),
        };
        this.ctx.onSpawn?.();
        const sdkPath = "packages/e2e-tests/node_modules/@opencode-ai/sdk/dist/index.js";
        try {
            const sdk = await import(join(config.eidnara_checkout, sdkPath));
            this.client = sdk.createOpencodeClient({ baseUrl: this.oc.url });
            const found = await withDeadline(this.findOrCreateSession(cwd, session), this.setupMs);
            if (found === null)
                throw new Error(`OpenCode session setup still pending after ${this.setupMs} ms`);
            this.sid = found.id;
            if (found.existing) await this.recoverTools(this.setupMs);
        } catch (caught) {
            await this.closeSession();
            throw caught;
        }
    }

    /** The session titled for `session`, reattached when the killed harness left it, else created. */
    private async findOrCreateSession(
        cwd: string,
        session: string,
    ): Promise<{ id: string; existing: boolean }> {
        const listed = await this.client.session.list({ query: { directory: cwd } });
        if (listed.error) throw new Error(`session.list failed: ${JSON.stringify(listed.error)}`);
        const latest = ((listed.data ?? []) as Array<Record<string, Untyped>>)
            .filter((s) => s.title === `sim-${session}`)
            .at(0);
        if (latest) return { id: String(latest.id), existing: true };
        const created = await this.client.session.create({
            query: { directory: cwd },
            body: { title: `sim-${session}`, permission: NON_INTERACTIVE },
        });
        if (!created.data)
            throw new Error(`session.create failed: ${JSON.stringify(created.error)}`);
        return { id: created.data.id, existing: false };
    }

    /**
     * The wrapper records its own pid and start time beside the arm before it execs the launcher,
     * so a harness killed during the server's startup leaves a record the next resume can reap.
     * It then execs only while the harness that spawned it is still that process, so a wrapper the
     * kernel scheduled after the harness died ends before the launcher instead of running a server
     * no record reached recovery in time to name.
     */
    private writeWrapper(
        argv: string[],
        harness: { pid: number; start: string | null } = {
            pid: process.pid,
            start: processStart(process.pid),
        },
    ): string {
        const dir = join(dirname(this.ctx.launcher), "hostbin", this.ctx.arm);
        mkdirSync(dir, { recursive: true });
        const path = join(dir, "opencode");
        const staged = `${path}.${process.pid}`;
        const record = shellQuote(join(dirname(this.ctx.root), "opencode.launch"));
        // The record is staged and renamed whole, and a record that cannot be written ends the
        // wrapper before the launcher, so the server never runs unrecorded.
        const script = [
            "#!/bin/sh",
            `r=${record}`,
            `s=$(awk '{print $22}' /proc/$$/stat) && [ -n "$s" ] || exit 70`,
            `printf '%s %s\\n' "$$" "$s" > "$r.$$" || exit 70`,
            `mv -f "$r.$$" "$r" || exit 70`,
            `[ "${harness.pid} $(awk '{print $22}' /proc/${harness.pid}/stat 2>/dev/null)" = ${shellQuote(`${harness.pid} ${harness.start ?? ""}`)} ] || exit 70`,
            `exec ${argv.map(shellQuote).join(" ")} "$@"`,
            "",
        ].join("\n");
        writeFileSync(staged, script, { mode: 0o755 });
        renameSync(staged, path);
        return path;
    }

    hostPid(): number | null {
        if (!this.oc) return null;
        const port = String(this.oc.port);
        const serves = (pid: string) => {
            try {
                const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
                return cmd.includes("serve") && cmd.includes(port);
            } catch {
                return false;
            }
        };
        // The v1 runner spawns the wrapper as this process's child, and the wrapper execs the
        // launcher, so the launcher root is the one serving process whose parent is this process.
        const pids = readdirSync("/proc")
            .filter((e) => /^\d+$/.test(e) && serves(e))
            .map(Number)
            .filter((pid) => parentPid(pid) === process.pid);
        return pids.length === 1 ? (pids[0] as number) : null;
    }

    /** Lists the session's messages within `deadlineMs`; a listing that stalls past it throws. */
    private async messages(
        deadlineMs: number,
    ): Promise<Array<{ info: Untyped; parts: Untyped[] }>> {
        const controller = new AbortController();
        const call = this.client.session.messages({
            path: { id: this.sid },
            signal: controller.signal,
        });
        call.catch(() => undefined);
        const listed: Untyped = await withDeadline(call as Promise<Untyped>, deadlineMs);
        if (listed === null) {
            controller.abort();
            throw new Error(`session.messages timed out after ${deadlineMs} ms`);
        }
        if (listed.error || !listed.data) {
            throw new Error(`session.messages failed: ${JSON.stringify(listed.error ?? null)}`);
        }
        return listed.data as Array<{ info: Untyped; parts: Untyped[] }>;
    }

    /** Logs the tools of the turn's own messages, listed within `deadlineMs`, and returns those messages. */
    private async logTurnTools(
        seen: Set<string>,
        startScenario: number,
        deadlineMs: number,
    ): Promise<Array<{ info: Untyped; parts: Untyped[] }>> {
        const listed = await this.messages(deadlineMs);
        const fresh = listed.filter((m) => !seen.has(String(m.info?.id)));
        const origin = Math.min(...fresh.map((m) => Number(m.info?.time?.created ?? Infinity)));
        for (const m of fresh) {
            for (const part of m.parts.filter((p) => p.type === "tool")) {
                const at = Number(part.state?.time?.start ?? origin);
                const ms = startScenario + (Number.isFinite(origin) ? Math.max(0, at - origin) : 0);
                const exit = EXIT[part.state?.status] ?? null;
                this.logTool(part.tool, part.state?.input, exit, ms, callId(part));
            }
        }
        return fresh;
    }

    /**
     * On reattaching to a session the killed harness left open, reports every tool part the
     * session's messages hold, keyed by the part's id, so a run the interrupted turn executed
     * reaches the recorder; a run it already holds keeps its recorded start time.
     */
    async recoverTools(deadlineMs: number): Promise<void> {
        this.recoverParts(await this.messages(deadlineMs));
    }

    /**
     * The message ids the last turn saw before its post-turn listing failed; the next turn's
     * pre-turn listing reports the tool parts of every message beyond them.
     */
    private unlogged: Set<string> | null = null;

    private recoverParts(messages: Array<{ info: Untyped; parts: Untyped[] }>): void {
        const now = this.ctx.now?.() ?? 0;
        for (const m of messages) {
            for (const part of m.parts.filter((p) => p.type === "tool")) {
                const command = toolCommand(part.tool, part.state?.input);
                const exit = EXIT[part.state?.status] ?? null;
                this.ctx.onTool?.({
                    command,
                    exit,
                    scenario_ms: now,
                    call: callId(part),
                    recovered: true,
                });
            }
        }
    }

    /**
     * Runs one turn under `timeoutMs` and then logs the tool parts of the messages it added, on
     * every outcome: the next turn treats those messages as seen, so a turn that errored or hit
     * its deadline logs its tools here or never. The deadline is absolute and bounds the message
     * listings before and after the turn together with the turn itself: the turn gets what the
     * pre-turn listing left minus a reserve for the post-turn listing (a quarter of the deadline,
     * at most one second); a listing that stalls before the turn fails the turn, and one that
     * stalls after it fails the turn as a capture gap, since its tool runs are then unknown. A
     * failed turn whose listing also fails keeps its own error and names the gap. A scheduled
     * `interruptMs` aborts the turn through OpenCode's abort path once it elapses, and the turn
     * reports `interrupted`. A turn that returns while its last assistant step has not finished
     * fails, so the next turn never sends a conversation that ends on that step.
     */
    async prompt(text: string, timeoutMs: number, interruptMs?: number): Promise<PromptResult> {
        const deadline = Date.now() + timeoutMs;
        const remaining = () => Math.max(0, deadline - Date.now());
        /** Kept back from the turn so the post-turn tool listing fits inside the same deadline. */
        const reserve = Math.min(1_000, Math.floor(timeoutMs / 4));
        if (timeoutMs <= 0) {
            return {
                error: `turn deadline ${timeoutMs} ms spent before the prompt`,
                undelivered: true,
            };
        }
        let seen: Set<string>;
        try {
            const listed = await this.messages(timeoutMs);
            if (this.unlogged)
                this.recoverParts(listed.filter((m) => !this.unlogged?.has(String(m.info?.id))));
            this.unlogged = null;
            seen = new Set(listed.map((m) => String(m.info?.id)));
        } catch (caught) {
            return { error: `tool capture: ${String(caught)}`.slice(0, 2000), undelivered: true };
        }
        const startScenario = this.ctx.now?.() ?? 0;
        if (remaining() <= reserve) {
            return {
                error: `turn deadline of ${timeoutMs} ms passed during the message listing`,
                undelivered: true,
            };
        }
        const outcome = await this.turn(text, remaining() - reserve, interruptMs, timeoutMs);
        let listed: Array<{ info: Untyped; parts: Untyped[] }>;
        try {
            if (remaining() === 0) throw new Error("turn deadline passed before the tool listing");
            listed = await this.logTurnTools(seen, startScenario, remaining());
        } catch (caught) {
            this.unlogged = seen;
            const gap = `tool capture: ${String(caught)}`;
            return {
                ...outcome,
                error: (outcome.error ? `${outcome.error} | ${gap}` : gap).slice(0, 2000),
            };
        }
        if (outcome.error || outcome.interrupted) return outcome;
        const last = listed.filter((m) => m.info?.role === "assistant").at(-1);
        if (last?.info?.error) return { error: JSON.stringify(last.info.error).slice(0, 2000) };
        if (!last) return { error: "the turn returned without an assistant message of its own" };
        const finish = last.info?.finish;
        if (finish === "stop" || finish === "length") return outcome;
        // The step is still running; aborting it keeps it out of the next turn's transcript. An
        // abort still unanswered after `abortWaitMs` stops the run, since it would cancel the
        // next turn instead.
        const aborted = await withDeadline(
            this.client.session.abort({ path: { id: this.sid } }).then(
                () => true,
                () => true,
            ),
            this.abortWaitMs,
        );
        if (aborted === null) {
            throw new Error(
                `OpenCode abort still pending ${this.abortWaitMs} ms after an unfinished step`,
            );
        }
        return { error: `the turn returned before its last assistant step finished (${finish})` };
    }

    /**
     * Sends the prompt and waits for it under `timeoutMs`. A scheduled interrupt asks OpenCode to
     * abort: an abort answered true is the interrupt; an abort answered false or with an error
     * leaves the turn to run on under its deadline and report as it ends; an abort still
     * unanswered after `abortWaitMs` stops the run, since an abort in flight when the next turn
     * starts would cancel that turn instead. `wholeMs` is the turn's whole deadline, named in a
     * deadline error.
     */
    private async turn(
        text: string,
        timeoutMs: number,
        interruptMs?: number,
        wholeMs = timeoutMs,
    ): Promise<PromptResult> {
        const model = { providerID: "amazon-bedrock", modelID: this.ctx.model };
        const call = this.client.session.prompt({
            path: { id: this.sid },
            body: { model, parts: [{ type: "text", text }] },
        });
        const settled: Promise<{ result: Untyped } | { caught: unknown }> = call.then(
            (result: Untyped) => ({ result }),
            (caught: unknown) => ({ caught }),
        );
        const turnEnd = Date.now() + timeoutMs;
        const wait = Math.min(timeoutMs, interruptMs ?? timeoutMs);
        const abort = async (): Promise<boolean> => {
            const answered = await withDeadline<boolean>(
                this.client.session.abort({ path: { id: this.sid } }).then(
                    (r: Untyped) => r?.data === true && !r?.error,
                    () => false,
                ),
                this.abortWaitMs,
            );
            if (answered === null) {
                throw new Error(
                    `OpenCode abort still pending ${this.abortWaitMs} ms after the deadline`,
                );
            }
            return answered;
        };
        let first = await withDeadline(settled, wait);
        if (first === null && wait < timeoutMs) {
            if (await abort()) {
                const drained = await withDeadline(settled, 30_000);
                if (drained === null)
                    throw new Error("OpenCode turn still running 30 s after abort");
                return { interrupted: true };
            }
            first = await withDeadline(settled, Math.max(0, turnEnd - Date.now()));
        }
        if (first === null) {
            if (!(await abort())) throw new Error("OpenCode turn not aborted after its deadline");
            const drained = await withDeadline(settled, 30_000);
            if (drained === null) throw new Error("OpenCode turn still running 30 s after abort");
            return { error: `turn deadline ${wholeMs} ms` };
        }
        if ("caught" in first) {
            // The request failed with the server's answer unknown, so the turn is aborted before the next one.
            const tail = String(this.oc?.stderr?.() ?? "").slice(-600);
            const cause = String(first.caught);
            const error = (tail ? `${cause} | serve stderr: ${tail}` : cause).slice(0, 2000);
            if (!(await abort())) {
                throw new Error(`OpenCode turn not aborted after a rejected prompt (${error})`);
            }
            // A rejected prompt call never got an acknowledgement, so the text's receipt is
            // unknown and the turn counts as undelivered.
            return { error, undelivered: true };
        }
        const { result } = first;
        if (result.error) return { error: JSON.stringify(result.error).slice(0, 2000) };
        const info = result.data?.info;
        return info?.error ? { error: JSON.stringify(info.error).slice(0, 2000) } : {};
    }

    // The handles are cleared only after the whole teardown succeeds, so a failed close can be retried.
    // The launcher's exit, confirmed through its launch identity, settles the close; the kill
    // step's own report counts only while that confirmation is missing.
    protected async shutdownSession(): Promise<void> {
        const oc = this.oc;
        if (!oc) return;
        const launched = this.launched ?? { pid: this.hostPid(), start: null };
        let confirmed = false;
        const failures = await settleAll([
            async () => {
                confirmed = await this.stopTree(launched.pid, launched.start);
            },
            () =>
                oc.kill().catch((caught: unknown) => {
                    if (!confirmed) throw caught;
                }),
        ]);
        if (failures.length > 0) throw failures[0];
        this.oc = null;
        this.client = null;
        this.launched = null;
    }

    transcriptEnv(): Record<string, string> {
        return { XDG_DATA_HOME: join(this.home, "data") };
    }
}

export function opencodeInstall(config: SimConfig): { binary: string; root: string } {
    const binary = plainPath(realpathSync(config.opencode_binary));
    // An npm install keeps its package tree read-only; a standalone binary keeps its own directory.
    const npm = /\/node_modules\/opencode-ai\/bin\/[^/]+$/.test(binary);
    return { binary, root: npm ? dirname(dirname(dirname(binary))) : dirname(binary) };
}

export function makeHost(ctx: HostContext): SimHost {
    return ctx.host === "pi" ? new PiSimHost(ctx) : new OpencodeSimHost(ctx);
}
