import { Database } from "bun:sqlite";
import {
    closeSync,
    constants,
    existsSync,
    lstatSync,
    openSync,
    readdirSync,
    readFileSync,
    readSync,
} from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { GradeRefused } from "../grade/artefacts";
import { GradeLog, type GradeRecord } from "../grade/probes";
import { armBase, CONTROL_LABEL, requireOrder } from "../hosts/arms";
import { ARMS, TIERS, type Tier } from "../prereg/schema";
import type { ConverseBody } from "../proxy/classify";
import { REVIEWER_COMPONENTS, recordProblems } from "../proxy/records";
import {
    type PartLookup,
    RequestPartLog,
    type RequestRef,
    rebuildRequest,
} from "../proxy/requests";
import { CallLog, type HeldCall } from "../run/calllog";
import {
    type ArmObservation,
    type BackgroundWaitObservation,
    observeReviewer,
    type ReviewerObservation,
    type ReviewerStatusObservation,
    readBackgroundWaits,
    readDaemonStatus,
    readPiSearches,
    readStatements,
    type SearchFallbackBound,
} from "../run/capabilities";
import { type Entry, eachLine, readJournal, readJsonl } from "../run/journal";
import { scenarioHash } from "../scenario/compile";
import { admittedArms, loadPrereg, loadQualification } from "../scenario/inputs";

/** The scenario fields the evidence path reads. */
export interface EvidenceScenario {
    events: Array<{
        id: string;
        kind: string;
        session?: string;
        project?: string;
        path?: string;
        content?: string;
        text?: string;
        remove?: boolean;
        probe?: string;
    }>;
    probes: Array<{
        id: string;
        type: string;
        event?: string;
        session?: string;
        project?: string;
        fact?: string;
        text?: string;
        ground_truth?: {
            expect?: string;
            present?: string[][];
            absent?: string[];
            stale?: string[];
            sources?: string[];
        };
    }>;
    sessions: Array<{ id: string; project: string; forced_p90?: boolean }>;
    faults?: Array<{ id: string; type: string }>;
}

export interface ArmProfileView {
    plugin?: boolean;
    host_compaction?: boolean;
    eidnara_compaction?: boolean;
    search?: string;
    role?: string;
    /** Absent in manifests recorded before arms declared source capture. */
    source_capture?: boolean;
    /** Set on an arm that writes the memory reviewer switch. */
    memory_reviewer?: boolean;
}

export interface ToolRun {
    line: number;
    turn: string | null;
    command: string;
    exit: number | null;
    call?: string;
}

/** A tool result the host transcript recorded: what the tool returned to the host. */
export interface TranscriptResult {
    file: string;
    toolCallId: string;
    toolName: string;
    text: string;
    isError: boolean;
}

/** A memory object the final store holds, with its creation and retirement on the daemon clock. */
export interface StoreObject {
    store: "kernel" | "notes" | "user_memories";
    id: string;
    text: string;
    /** `project:<key>` for a kernel object, the note's project path, or null. */
    scope: string | null;
    created_ms: number | null;
    retired_ms: number | null;
    superseded_by: string | null;
}

/** A Kernel source descriptor (`srcdesc:*`) source capture published, by class and lifetime. */
export interface SourceDescriptor {
    id: string;
    /** `messages`, `raw_tool_spans`, or `repository_documents`. */
    class: string;
    created_ms: number;
    retired_ms: number | null;
}

export interface CaptureJob {
    session: string;
    project: string;
    created_ms: number;
    committed_ms: number | null;
    abandoned_ms: number | null;
}

export interface ArmData {
    arm: string;
    profile: ArmProfileView | null;
    tools: ToolRun[] | null;
    transcripts: Map<string, TranscriptResult> | null;
    pluginLog: string[] | null;
    objects: StoreObject[] | null;
    captures: CaptureJob[] | null;
    /** Null when the Kernel store is absent or unreadable. */
    descriptors: SourceDescriptor[] | null;
    answers: Map<string, string[]> | null;
    /**
     * A fused-route arm's `eidnara_search` results by route and the bound its run registered for
     * degraded answers, from the arm's capability record; null for an arm on another route or a
     * record without a search observation (a host whose transcripts the capability check leaves
     * unread).
     */
    search: FusedSearch | null;
    /**
     * The memory reviewer as the arm's artefacts show it; absent on arm data built without the
     * arm's directory.
     */
    reviewer?: ReviewerEvidence;
    /**
     * The arm's waits for the daemon's background work (`background-wait.jsonl`); absent on arm
     * data built without the arm's directory.
     */
    background?: BackgroundWaitObservation;
}

/**
 * What an arm's artefacts show of the memory reviewer, read by one rule on every arm: its log
 * lines, settle steps, and gateway calls (`observeReviewer`), the activation states of the
 * daemon's status readings, and the final store's failed-command records and disputed objects.
 * The status is null without `resources.jsonl`, and the two store counts are null where the
 * store is absent or cannot be read. A log, a drain record, or a resource file that is a link or
 * has a second name is refused (`eachLine`).
 */
export interface ReviewerEvidence extends ReviewerObservation {
    /** Whether the arm's profile sets the reviewer switch; null for a profile the run records none of. */
    switch: boolean | null;
    status: ReviewerStatusObservation | null;
    failed_commands: { live: number; retired: number } | null;
    disputed: { live: number; retired: number } | null;
    /**
     * The arm's `eidnara_search` results in Pi's transcripts, by route, with the freshness notes
     * of the answered ones and the lag errors among the errored ones (`readPiSearches`, the
     * capability record's reader); null on a host whose transcripts hold no such record, and
     * absent on evidence written before it was read.
     */
    search?: NonNullable<ArmObservation["search"]> | null;
}

/**
 * The reviewer evidence of the arm directory `root`, with the arm's call counts by component;
 * `host` is the run's host, whose transcripts hold the arm's search results.
 */
export function reviewerEvidence(
    root: string,
    profile: ArmProfileView | null,
    components: Readonly<Record<string, number>>,
    host = "pi",
): ReviewerEvidence {
    const resources = join(root, "resources.jsonl");
    // An entry of any kind goes to the reader, which refuses a link and a non-regular file.
    const status = lstatSync(resources, { throwIfNoEntry: false })
        ? (readDaemonStatus(resources).memory_reviewer ?? null)
        : null;
    const statements = readStatements(join(root, "final-store", "kernel.sqlite"));
    return {
        switch: profile === null ? null : profile.memory_reviewer === true,
        ...observeReviewer(root, components),
        status,
        failed_commands: statements?.failed_commands ?? null,
        disputed: statements?.disputed ?? null,
        search: host === "pi" ? readPiSearches(root, "r/home/.pi/agent/sessions") : null,
    };
}

export interface FusedSearch {
    results: NonNullable<ArmObservation["search"]>;
    bound: SearchFallbackBound | null;
}

/** The capability record fields the evidence path reads. */
export interface CapabilityView {
    profile?: ArmProfileView;
    observed?: {
        arm?: unknown;
        search?: { legacy_scan?: unknown; fused?: unknown; errored?: unknown } | null;
    };
    search_fallback?: { max_degraded_share?: unknown };
}

/**
 * The search results of the fused arm `arm` as its capability record holds them, with the bound
 * `registered`, the one the run's registration names (null for none); null for a record of
 * another arm, an arm on another route, counts of another shape than the run writes, or a
 * record whose bound differs from the registered one.
 */
export function fusedSearch(
    arm: string,
    profile: ArmProfileView | null,
    record: CapabilityView | null,
    registered: SearchFallbackBound | null,
): FusedSearch | null {
    const s = record?.observed?.search;
    const reasons = s?.legacy_scan;
    const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
    const bound = record?.search_fallback?.max_degraded_share ?? null;
    if (
        profile?.search !== "fused" ||
        record?.observed?.arm !== arm ||
        bound !== (registered?.max_degraded_share ?? null) ||
        !Array.isArray(reasons) ||
        !reasons.every((r) => typeof r === "string") ||
        !count(s?.fused) ||
        !count(s.errored)
    ) {
        return null;
    }
    return {
        results: { legacy_scan: reasons, fused: s.fused, errored: s.errored },
        bound: registered,
    };
}

export interface RunData {
    dir: string;
    host: string;
    contextLimit: number;
    scenario: EvidenceScenario;
    journal: Entry[];
    calls: HeldCall[];
    /**
     * The call log the records came from, which reads a request's part ids back on demand;
     * absent when every record keeps its ids in memory.
     */
    callLog?: CallLog;
    /** The fault schedule the run used: the manifest's override, else the scenario's. */
    faults: Array<{ id: string; type: string }>;
    /**
     * The request part log, read on demand, or null for a run recorded before the proxy stored
     * bodies.
     */
    parts: PartLookup | null;
    grades: GradeRecord[];
    arms: Map<string, ArmData>;
}

function readJsonFile<T>(path: string): T | null {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    return JSON.parse(readFileSync(path, "utf8")) as T;
}

/** Pi's session transcripts under the arm's home: every tool result keyed by its call id. */
export function readPiTranscripts(
    sessionsDir: string,
    within = sessionsDir,
): Map<string, TranscriptResult> | null {
    const files = piSessionFiles(sessionsDir, within);
    if (!files) return null;
    const out = new Map<string, TranscriptResult>();
    for (const path of files) {
        for (const line of readFileSync(path, "utf8").split("\n")) {
            if (!line.includes('"toolResult"')) continue;
            let entry: { message?: Record<string, unknown> };
            try {
                entry = JSON.parse(line);
            } catch {
                continue;
            }
            const m = entry.message;
            if (m?.role !== "toolResult" || typeof m.toolCallId !== "string") continue;
            // Retrieval reads Eidnara's own tools only; other results stay unread.
            if (typeof m.toolName !== "string" || !m.toolName.startsWith("eidnara_")) continue;
            const text = (Array.isArray(m.content) ? m.content : [])
                .map((c: { text?: unknown }) => (typeof c?.text === "string" ? c.text : ""))
                .join("\n");
            out.set(m.toolCallId, {
                file: path,
                toolCallId: m.toolCallId,
                toolName: typeof m.toolName === "string" ? m.toolName : "",
                text,
                isError: m.isError === true,
            });
        }
    }
    return out;
}

/** The `.jsonl` files two levels under Pi's sessions directory, in walk order; null when it is absent. */
export function piSessionFiles(sessionsDir: string, within: string): string[] | null {
    // Every directory from `within` down is the run's own: a link on the way reads as absent.
    let dir = within;
    for (const part of relative(within, sessionsDir).split(sep).filter(Boolean)) {
        dir = join(dir, part);
        if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
    }
    const stat = lstatSync(sessionsDir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) return null;
    const files: string[] = [];
    const walk = (dir: string, depth: number) => {
        for (const name of readdirSync(dir).sort()) {
            const path = join(dir, name);
            const s = lstatSync(path, { throwIfNoEntry: false });
            if (s?.isDirectory() && depth > 0) walk(path, depth - 1);
            if (s?.isFile() && name.endsWith(".jsonl")) files.push(path);
        }
    };
    walk(sessionsDir, 2);
    return files;
}

export function readPiAnswers(
    sessionsDir: string,
    within = sessionsDir,
): Map<string, string[]> | null {
    const listed = piSessionFiles(sessionsDir, within);
    if (!listed) return null;
    const files = listed.flatMap((path) => {
        const name = basename(path);
        const session = /_sim-(.+)\.jsonl$/.exec(name)?.[1];
        return session ? [{ session, path, name }] : [];
    });
    const out = new Map<string, string[]>();
    // A session with a complete user or assistant record that does not parse has no readable
    // transcript.
    const broken = new Set<string>();
    for (const f of files.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const answers = out.get(f.session) ?? [];
        let open = false;
        let answer = "";
        const close = () => {
            if (open) answers.push(answer);
        };
        const visit = (line: Buffer, complete: boolean) => {
            if (!line.includes('"role":"user"') && !line.includes('"role":"assistant"')) return;
            let entry: { type?: unknown; message?: { role?: unknown; content?: unknown } };
            try {
                entry = JSON.parse(line.toString("utf8"));
            } catch {
                if (complete) broken.add(f.session);
                return;
            }
            const m = entry.message;
            if (entry.type !== "message" || !m) return;
            if (m.role === "user") {
                close();
                open = true;
                answer = "";
            } else if (m.role === "assistant") {
                const text = (Array.isArray(m.content) ? m.content : [])
                    .filter((c: { type?: unknown }) => c?.type === "text")
                    .map((c: { text?: unknown }) => (typeof c.text === "string" ? c.text : ""))
                    .join("");
                answer = text;
            }
        };
        // Pi's loader also reads a complete record that lacks its final newline.
        const scan = eachLine(f.path, (line) => visit(line, true));
        if (scan.tail > 0) {
            const fd = openSync(f.path, constants.O_RDONLY | constants.O_NOFOLLOW);
            try {
                const tail = Buffer.alloc(scan.tail);
                readSync(fd, tail, 0, scan.tail, scan.complete);
                visit(tail, false);
            } finally {
                closeSync(fd);
            }
        }
        close();
        out.set(f.session, answers);
    }
    for (const session of broken) out.delete(session);
    return out;
}

/** Transcript pointers relative to the run directory, so a copied run keeps them valid. */
function relativeFiles(
    dir: string,
    results: Map<string, TranscriptResult> | null,
): Map<string, TranscriptResult> | null {
    if (!results) return null;
    for (const r of results.values()) r.file = relative(dir, r.file);
    return results;
}

const blobText = (v: unknown): string =>
    v instanceof Uint8Array ? Buffer.from(v).toString("utf8") : typeof v === "string" ? v : "";

class StoreUnreadable extends Error {}

export const isSqliteError = (e: unknown) =>
    e instanceof Error &&
    (e.name === "SQLiteError" || /^SQLITE_/.test(String((e as { code?: unknown }).code)));

function openStore(path: string): Database | null {
    try {
        return new Database(path, { readonly: true });
    } catch (caught) {
        if (isSqliteError(caught)) return null;
        throw caught;
    }
}

/**
 * The Kernel's source descriptors; null when the registry predates them or a creation commit is
 * missing from the log, so descriptor counts never stand for the store's memory objects.
 */
function readDescriptors(db: Database, commits: Map<number, number>): SourceDescriptor[] | null {
    try {
        const rows = db
            .query(
                `select object_id as id, source_kind as class, created_commit_seq as created,
                    invalidated_commit_seq as invalidated
                 from object_registry
                 where object_id glob 'srcdesc:*' and object_kind = 'observation'`,
            )
            .all() as { id: string; class: string; created: number; invalidated: number | null }[];
        const known = (seq: number | null) => seq !== null && commits.has(seq);
        if (
            rows.some((r) => !known(r.created) || (r.invalidated !== null && !known(r.invalidated)))
        ) {
            return null;
        }
        return rows.map((r) => ({
            id: r.id,
            class: r.class,
            created_ms: commits.get(r.created) as number,
            retired_ms: r.invalidated === null ? null : (commits.get(r.invalidated) as number),
        }));
    } catch (caught) {
        if (isSqliteError(caught)) return null;
        throw caught;
    }
}

/** The final store's memory objects and capture jobs; null parts when a database is absent. */
export function readStore(dir: string): Pick<ArmData, "objects" | "captures" | "descriptors"> {
    const kernelPath = join(dir, "kernel.sqlite");
    const storePath = join(dir, "store.db");
    const objects: StoreObject[] = [];
    let captures: CaptureJob[] | null = null;
    let descriptors: SourceDescriptor[] | null = null;
    const commits = new Map<number, number>();
    let kernelRead = false;
    if (lstatSync(kernelPath, { throwIfNoEntry: false })?.isFile()) {
        const db = openStore(kernelPath);
        try {
            if (!db) throw new StoreUnreadable();
            for (const r of db.query("select commit_seq, recorded_at from commit_log").all() as {
                commit_seq: number;
                recorded_at: number;
            }[]) {
                commits.set(r.commit_seq, r.recorded_at);
            }
            const rows = db
                .query(
                    `select o.object_id as id, o.created_commit_seq as created,
                        o.invalidated_commit_seq as invalidated, o.superseded_by as superseded,
                        d.decision_payload as payload, d.scope_id as scope
                     from object_registry o join decisions d using (object_id)
                     union all
                     select o.object_id, o.created_commit_seq, o.invalidated_commit_seq,
                        o.superseded_by, p.value, p.scope_id
                     from object_registry o join propositions p using (object_id)`,
                )
                .all() as {
                id: string;
                created: number;
                invalidated: number | null;
                superseded: string | null;
                payload: unknown;
                scope: string | null;
            }[];
            for (const r of rows) {
                // A creation commit the log lacks leaves the store's timeline unknown.
                if (!commits.has(r.created)) throw new StoreUnreadable();
                objects.push({
                    store: "kernel",
                    id: r.id,
                    text: blobText(r.payload),
                    scope: r.scope,
                    created_ms: commits.get(r.created) as number,
                    // An invalidation whose commit row is missing retired the object at an
                    // unknown time, read as before any probe.
                    retired_ms: r.invalidated === null ? null : (commits.get(r.invalidated) ?? 0),
                    superseded_by: r.superseded,
                });
            }
            descriptors = readDescriptors(db, commits);
            kernelRead = true;
        } catch (caught) {
            // A store a crash or fault left half-written reads as unobserved.
            if (!(caught instanceof StoreUnreadable) && !isSqliteError(caught)) throw caught;
            objects.length = 0;
            descriptors = null;
        } finally {
            db?.close();
        }
    }
    let storeRead = false;
    if (lstatSync(storePath, { throwIfNoEntry: false })?.isFile()) {
        const db = openStore(storePath);
        const kept = objects.length;
        try {
            if (!db) throw new StoreUnreadable();
            const has = (t: string) =>
                db.query("select 1 from sqlite_master where type='table' and name=?").get(t) !==
                null;
            if (has("notes")) {
                for (const r of db
                    .query(
                        "select id, content, project_path, status, created_at_ms, dismissed_at from notes",
                    )
                    .all() as {
                    id: number;
                    content: string;
                    project_path: string;
                    status: string;
                    created_at_ms: number;
                    dismissed_at: number | null;
                }[]) {
                    objects.push({
                        store: "notes",
                        id: `note:${r.id}`,
                        text: r.content,
                        scope: r.project_path,
                        created_ms: r.created_at_ms || null,
                        retired_ms: r.status === "dismissed" ? (r.dismissed_at ?? 0) : null,
                        superseded_by: null,
                    });
                }
            }
            if (has("user_memories")) {
                for (const r of db
                    .query("select id, content, status, created_at, updated_at from user_memories")
                    .all() as {
                    id: number;
                    content: string;
                    status: string;
                    created_at: number;
                    updated_at: number;
                }[]) {
                    objects.push({
                        store: "user_memories",
                        id: `user_memory:${r.id}`,
                        text: r.content,
                        scope: null,
                        created_ms: r.created_at || null,
                        retired_ms: r.status === "active" ? null : r.updated_at,
                        superseded_by: null,
                    });
                }
            }
            if (has("memory_capture_jobs")) {
                captures = (
                    db
                        .query(
                            "select session_id, project, created_at_ms, commit_seq, abandoned_at_ms from memory_capture_jobs",
                        )
                        .all() as {
                        session_id: string;
                        project: string;
                        created_at_ms: number;
                        commit_seq: number | null;
                        abandoned_at_ms: number | null;
                    }[]
                ).map((r) => ({
                    session: r.session_id.replace(/^sim-/, ""),
                    project: r.project,
                    created_ms: r.created_at_ms,
                    committed_ms:
                        r.commit_seq === null ? null : (commits.get(r.commit_seq) ?? null),
                    abandoned_ms: r.abandoned_at_ms,
                }));
            }
            storeRead = true;
        } catch (caught) {
            if (!(caught instanceof StoreUnreadable) && !isSqliteError(caught)) throw caught;
            objects.length = kept;
            captures = null;
        } finally {
            db?.close();
        }
    }
    // A negative answer needs every store: one database alone leaves the stage unobserved.
    return { objects: kernelRead && storeRead ? objects : null, captures, descriptors };
}

/**
 * The latest grade of each item, arm, and opponent. For a legacy run, a log the current grader
 * refuses (an earlier grader schema) is read line by line for the fields the evidence path
 * uses, so the run can be attributed without being regraded.
 */
export function readGrades(path: string, legacy: boolean): GradeRecord[] {
    try {
        return new GradeLog(path).latest();
    } catch (caught) {
        // A current run's refused log is damaged or tampered, and its refusal stands.
        if (!legacy || !(caught instanceof GradeRefused)) throw caught;
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1) {
        throw new GradeRefused(`grade log ${path} is a link, not a regular file`);
    }
    const latest = new Map<string, GradeRecord>();
    for (const g of readJsonl<GradeRecord>(path)) {
        if (typeof g?.item !== "string" || typeof g.arm !== "string") continue;
        if (typeof g.verdict !== "string") continue;
        const key = `${g.item}/${g.arm}/${g.against ?? ""}`;
        const prior = latest.get(key);
        if (!prior || (g.version ?? 0) >= (prior.version ?? 0)) latest.set(key, g);
    }
    return [...latest.values()];
}

/**
 * Reads a run directory for the evidence path. Every read opens a file without writing it; a
 * missing artefact reads as null, and the stage that needs it reports `unobserved`.
 */
export function loadRun(dir: string): RunData {
    const manifest = readJsonFile<{
        scenario_hash?: string;
        fault_override?: Array<{ id: string; type: string }> | null;
        host?: string;
        context_limit?: number;
        order?: string[];
        tier?: unknown;
        seed?: number;
        qualification?: { id: string; sha256: string } | null;
        arms?: Record<string, { profile?: ArmProfileView }>;
    }>(join(dir, "manifest.json"));
    if (!manifest) throw new Error(`${dir}: no manifest.json`);
    const scenario = readJsonFile<EvidenceScenario>(join(dir, "scenario.json"));
    if (!scenario) throw new Error(`${dir}: no scenario.json`);
    const digest = scenarioHash(scenario as unknown as Record<string, unknown>);
    if (digest !== manifest.scenario_hash) {
        throw new Error(
            `${dir}: scenario_hash ${digest} differs from the manifest's ${manifest.scenario_hash}`,
        );
    }
    const requestsPath = join(dir, "requests.jsonl");
    // A scenario without ground truth predates the current generator and grader.
    const legacy = !scenario.probes.some((p) => p.ground_truth !== undefined);
    const grades = existsSync(join(dir, "grades.jsonl"))
        ? readGrades(join(dir, "grades.jsonl"), legacy)
        : [];
    const arms = new Map<string, ArmData>();
    const order = manifest.order ?? Object.keys(manifest.arms ?? {});
    for (const arm of order) {
        // An arm is one directory of this run; a name or link that leaves it is refused.
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(arm) && !CONTROL_LABEL.test(arm)) {
            throw new Error(`${dir}: arm ${JSON.stringify(arm)} is not a directory name`);
        }
    }
    // A qualification run is admitted as the runner admits it: its registration, seed, and order.
    // An A/A control label needs a pair the run's registration lists for its seed.
    let pairs: string[][] | null = null;
    // The bound on degraded search answers the run's registration names; a tier run names none.
    let fallback: SearchFallbackBound | null = null;
    if (manifest.qualification) {
        try {
            pairs = admittedArms(
                { ...manifest, tier: manifest.tier as Tier, order },
                scenario as { manifest?: Record<string, unknown> },
            ).pairs;
            // `admittedArms` held the registration on disk to the digest the manifest pins.
            fallback = loadQualification(manifest.qualification.id).search_fallback ?? null;
        } catch (caught) {
            throw new Error(`${dir}: ${(caught as Error).message}`);
        }
    }
    if (order.some((arm) => arm !== armBase(arm))) {
        const tier = manifest.tier;
        if (!TIERS.includes(tier as Tier)) {
            throw new Error(`${dir}: manifest names A/A controls without a known tier`);
        }
        try {
            requireOrder(order, ARMS, pairs ?? loadPrereg(tier as Tier).aa_controls?.pairs ?? []);
        } catch (caught) {
            throw new Error(`${dir}: ${(caught as Error).message}`);
        }
    }
    for (const arm of order) {
        const root = join(dir, arm);
        if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) {
            throw new Error(`${root} is a link; an arm directory must be the run's own`);
        }
        const toolsPath = join(root, "tools.jsonl");
        const tools = lstatSync(toolsPath, { throwIfNoEntry: false })?.isFile()
            ? readTools(toolsPath)
            : null;
        const logPath = join(root, "r", "eidnara.log");
        const pluginLog = lstatSync(logPath, { throwIfNoEntry: false })?.isFile()
            ? readFileSync(logPath, "utf8").split("\n")
            : null;
        const capabilities = readJsonFile<CapabilityView>(join(root, "capabilities.json"));
        const profile = manifest.arms?.[arm]?.profile ?? capabilities?.profile ?? null;
        arms.set(arm, {
            arm,
            profile,
            search: fusedSearch(arm, profile, capabilities, fallback),
            tools,
            transcripts:
                manifest.host === "pi"
                    ? relativeFiles(
                          dir,
                          readPiTranscripts(
                              join(root, "r", "home", ".pi", "agent", "sessions"),
                              root,
                          ),
                      )
                    : null,
            answers:
                manifest.host === "pi"
                    ? readPiAnswers(join(root, "r", "home", ".pi", "agent", "sessions"), root)
                    : null,
            pluginLog,
            ...readStore(join(root, "final-store")),
        });
    }
    const journal = readJournal(join(dir, "journal.jsonl"));
    const callLog = readCalls(join(dir, "calls.jsonl"));
    let parts: RequestPartLog | null;
    try {
        parts = lstatSync(requestsPath, { throwIfNoEntry: false })?.isFile()
            ? new RequestPartLog(requestsPath)
            : null;
    } catch (caught) {
        callLog.close();
        throw caught;
    }
    try {
        // The reviewer's gateway calls by arm, from one pass over the call log.
        const reviewerCalls = new Map<string, Record<string, number>>();
        for (const c of callLog.calls) {
            if (!(REVIEWER_COMPONENTS as readonly string[]).includes(c.component)) continue;
            const counts = reviewerCalls.get(c.arm) ?? {};
            counts[c.component] = (counts[c.component] ?? 0) + 1;
            reviewerCalls.set(c.arm, counts);
        }
        for (const [arm, data] of arms) {
            const counts = reviewerCalls.get(arm) ?? {};
            data.reviewer = reviewerEvidence(join(dir, arm), data.profile, counts, manifest.host);
            data.background = readBackgroundWaits(join(dir, arm, "background-wait.jsonl"));
        }
    } catch (caught) {
        // A reviewer artefact that is a link or has a second name is refused; the two open logs close first.
        callLog.close();
        parts?.close();
        throw caught;
    }
    return {
        dir,
        host: manifest.host ?? "pi",
        contextLimit: manifest.context_limit ?? 200_000,
        scenario,
        faults: manifest.fault_override ?? scenario.faults ?? [],
        journal,
        calls: callLog.calls,
        callLog,
        parts,
        grades,
        arms,
    };
}

/** The tool ledger, each row checked as the grader checks it: an integer or null exit. */
export function readTools(path: string): ToolRun[] {
    return readJsonl<Record<string, unknown>>(path).map((r, i) => {
        const { turn, command, exit, scenario_ms, call } = r;
        if (
            (turn !== null && typeof turn !== "string") ||
            typeof command !== "string" ||
            !(exit === null || Number.isInteger(exit)) ||
            typeof scenario_ms !== "number" ||
            !Number.isFinite(scenario_ms) ||
            (call !== undefined && typeof call !== "string")
        ) {
            throw new Error(`${path} line ${i + 1} is not a tool run`);
        }
        return {
            line: i + 1,
            turn,
            command,
            exit: exit as number | null,
            ...(call === undefined ? {} : { call }),
        };
    });
}

/** The call log, each record checked for its fields and its position. */
export function readCalls(path: string): CallLog {
    return new CallLog(path, (c, i) => {
        const problems = recordProblems(c);
        if (problems.length > 0) {
            throw new Error(`${path} line ${i + 1}: ${problems.join(", ")}`);
        }
        if (c.seq !== i) throw new Error(`${path} line ${i + 1}: seq ${c.seq} at position ${i}`);
    });
}

/** The call's request reference with its part ids, from the record or read back from the log. */
export function requestRef(run: RunData, call: HeldCall): RequestRef | null {
    const held = call.request;
    if (!held) return null;
    if (held.parts) return { sha256: held.sha256, bytes: held.bytes, parts: held.parts };
    if (!run.callLog)
        throw new Error(`call ${call.seq} keeps no part ids and the run has no call log`);
    return run.callLog.request(call.seq);
}

/** A recorded request body, or null when the run kept none for that call. */
export function requestOf(run: RunData, call: HeldCall): ConverseBody | null {
    if (!run.parts || !call.request) return null;
    const ref = requestRef(run, call);
    return ref && rebuildRequest(ref, run.parts);
}
