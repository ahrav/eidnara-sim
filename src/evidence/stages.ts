import { NO_RESPONSE } from "../grade/artefacts";
import { type GradeRecord, RECORDED_TYPES, runsScript, type SourceEvent } from "../grade/probes";
import type { ConverseBody } from "../proxy/classify";
import { type RequestPart, rebuildRequest } from "../proxy/requests";
import type { HeldCall } from "../run/calllog";
import type { Entry } from "../run/journal";
import type { SessionHealth } from "./health";
import {
    type ArmData,
    type EvidenceScenario,
    type RunData,
    requestOf,
    requestRef,
    type SourceDescriptor,
    type StoreObject,
} from "./load";

export const STAGES_EIDNARA = [
    "source",
    "persisted",
    "eligibility",
    "retrieval",
    "delivery",
    "application",
] as const;
export const STAGES_HOST = ["source", "context", "application"] as const;
/** `fold` is a P13 item's own stage, between the others and `application`. */
export type StageName = (typeof STAGES_EIDNARA)[number] | (typeof STAGES_HOST)[number] | "fold";

/**
 * `unavailable`: the evidence never existed for the agent. `failed`: it existed and this stage
 * lost it. `unobserved`: the artefact that decides the stage is absent. `excluded`: the grader
 * set the item aside.
 */
export type StageStatus = "ok" | "failed" | "unavailable" | "unobserved" | "excluded" | "n/a";

export interface Pointer {
    path: string;
    at?: string;
}

export interface Stage {
    stage: StageName;
    status: StageStatus;
    reason?: string;
    pointers: Pointer[];
    detail?: Record<string, unknown>;
}

export type Cause = StageName | "compaction-refused" | "context-overflow" | "none";

export interface ProbeEvidence {
    schema: "sim-evidence/v1";
    arm: string;
    memory: boolean;
    item: string;
    probe_type: string;
    session: string | null;
    event: string | null;
    project: string | null;
    verdict: string;
    grade_reason: string | null;
    grade: Pointer;
    expect: string | null;
    present: string[][];
    stale: string[];
    sources: string[];
    stages: Stage[];
    attributed: {
        cause: Cause;
        status: StageStatus | "flagged";
        reason: string;
        pointers?: Pointer[];
    };
    probe_time: Record<string, unknown>;
}

const SKIP_KEYS = new Set([
    "toolUseId",
    "signature",
    "toolConfig",
    "inferenceConfig",
    "cachePoint",
    "role",
    "status",
]);

/** Appends every string `v` carries under `key` to `out`, skipping the keys no model reads as text. */
function collectStrings(v: unknown, key: string, out: string[]): void {
    if (SKIP_KEYS.has(key)) return;
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) collectStrings(x, key, out);
    else if (v && typeof v === "object") {
        for (const [k, x] of Object.entries(v)) collectStrings(x, k, out);
    }
}

/** Every string a body's system blocks and messages carry, one per line. */
export function bodyText(body: ConverseBody): string {
    const out: string[] = [];
    collectStrings(body.system, "system", out);
    collectStrings(body.messages, "messages", out);
    return out.join("\n");
}

/**
 * The strings one stored part contributes to `bodyText`, one per line: a `system` part's, or one
 * message's; every other field adds none.
 */
export function partText(part: RequestPart): string {
    if (part.field !== "system" && part.field !== "messages") return "";
    const out: string[] = [];
    collectStrings(part.value, part.field, out);
    return out.join("\n");
}

/**
 * The text a request put before the model: everything but the assistant messages after the
 * last user prompt, which are the agent's own output in the turn the request continues.
 */
export function contextText(body: ConverseBody): string {
    const messages = body.messages ?? [];
    let prompt = -1;
    messages.forEach((m, i) => {
        const blocks = Array.isArray(m?.content) ? m.content : [];
        if (m?.role === "user" && blocks.some((b) => typeof b?.text === "string")) prompt = i;
    });
    return bodyText({
        ...body,
        messages: messages.filter((m, i) => i <= prompt || m?.role !== "assistant"),
    });
}

interface ToolUse {
    id: string;
    name: string;
    input: unknown;
}

/** The tool uses and tool results a body's messages carry, keyed by tool-use id. */
export function toolTraffic(body: ConverseBody): {
    uses: Map<string, ToolUse>;
    results: Map<string, { text: string; error: boolean }>;
} {
    const uses = new Map<string, ToolUse>();
    const results = new Map<string, { text: string; error: boolean }>();
    for (const m of body.messages ?? []) {
        for (const block of Array.isArray(m?.content) ? m.content : []) {
            const use = block?.toolUse as Partial<ToolUse> & { toolUseId?: string };
            if (use && typeof use.toolUseId === "string") {
                uses.set(use.toolUseId, {
                    id: use.toolUseId,
                    name: String(use.name ?? ""),
                    input: use.input,
                });
            }
            const result = block?.toolResult as
                | { toolUseId?: string; content?: unknown[]; status?: string }
                | undefined;
            if (result && typeof result.toolUseId === "string") {
                results.set(result.toolUseId, {
                    text: bodyText({ messages: [{ role: "user", content: result.content as [] }] }),
                    error: result.status === "error",
                });
            }
        }
    }
    return { uses, results };
}

/**
 * The note the plugin opens a legacy-scan answer with. It is read at the start of the result,
 * after the block tag (`§<n>§`) the daemon puts ahead of a tool output in a request body, so a
 * ranked memory whose own text quotes the note stays an answer of the route that ranked it.
 */
const FALLBACK =
    /^(?:\u00a7\d+\u00a7 ?)?Memory: the fused search route is unavailable \(([^)]*)\); results come from the legacy snapshot scan/;
/** The block tag the daemon puts ahead of a tool output in a request body. */
const BLOCK_TAG = /^\u00a7\d+\u00a7 ?/;

/**
 * The note of a snapshot-scan answer whose gated read found a consumer a search serves from
 * behind: the plugin repeated the read ungated and ranked the canonical rows of the tip (Eidnara
 * `packages/opencode-plugin/src/tools/eidnara-search/execute.ts`, `canonicalTipNote`, from
 * `eval/wM` on).
 */
export const CONSUMER_BEHIND_NOTE =
    "Memory: a search consumer is behind recent changes. These results are read from the canonical tip and include them.";
/**
 * The note of a snapshot-scan answer on a host with no consumer a search serves from, where the
 * same ungated read answers (the same function, with the guidance text of
 * `packages/opencode-plugin/src/shared/kernel-client/state.ts`, `unavailable:no_required_consumer`).
 */
export const NO_CONSUMER_NOTE =
    "Memory: Memory freshness cannot be judged because no consumer is registered. Results are read from the canonical tip.";
/**
 * The whole text of the result a snapshot scan returns when its gated read answers `stale` and
 * the build repeats no read (`execute.ts`: `Error: ` and the `stale` guidance text of `state.ts`).
 */
export const LAG_ERROR =
    "Error: Memory results may lag recent changes; the projector has not caught up.";

/** The freshness note an answered `eidnara_search` result opens with. */
export type TipNote = "consumer_behind" | "no_consumer";

/** What one `eidnara_search` result reports of its route and of the read behind it. */
export interface SearchReading {
    route: string;
    /** The legacy scan's fallback reason. */
    fallback?: string;
    /** The freshness note among the result's opening notes; absent on a result that carries none. */
    tip_note?: TipNote;
    /** Set on an errored result whose whole text is the lag error. */
    lag_error?: true;
}

/**
 * The freshness note of an answered result. The plugin writes its notes as the result's first
 * section, one per line, each opening `Memory: `, and separates the sections by an empty line
 * (`render.ts`, `packSearchResults`), so a note is read as a whole line of the text before the
 * first empty line, and only where that text opens with a note. A memory or a query that quotes
 * a note stands in a later section, or inside a longer line, and counts as none.
 */
function tipNote(text: string): TipNote | undefined {
    const body = text.replace(BLOCK_TAG, "");
    if (!body.startsWith("Memory: ")) return undefined;
    const end = body.indexOf("\n\n");
    const notes = (end < 0 ? body : body.slice(0, end)).split("\n");
    if (notes.includes(CONSUMER_BEHIND_NOTE)) return "consumer_behind";
    return notes.includes(NO_CONSUMER_NOTE) ? "no_consumer" : undefined;
}

/**
 * The route an `eidnara_search` result reports, with the legacy scan's fallback reason, the
 * freshness note an answered result opens with, and whether an errored result is the lag error.
 */
export function searchRoute(text: string, isError: boolean): SearchReading {
    const body = text.replace(BLOCK_TAG, "");
    const fallback = FALLBACK.exec(text);
    if (fallback) {
        const note = tipNote(text);
        return {
            route: "legacy-scan",
            fallback: fallback[1] as string,
            ...(note ? { tip_note: note } : {}),
        };
    }
    if (isError || body.startsWith("Error")) {
        const lag = body.trim() === LAG_ERROR;
        return { route: "errored", ...(lag ? { lag_error: true as const } : {}) };
    }
    const note = tipNote(text);
    return { route: "fused", ...(note ? { tip_note: note } : {}) };
}

/**
 * A block's body stops before a line that opens with the block's own tag: the renderer writes a
 * delivered opening tag on a line of its own, so a tag quoted earlier in prose opens no span over
 * the delivered block.
 */
const INJECTED =
    /<(project-memory|memory-updates|project-note|eidnara-search-auto|eidnara-search-hint)\b[^>]*>((?:(?!\n<\1\b)[\s\S])*?)<\/\1>/g;

/** The blocks the Eidnara plugin writes into a request: recalled memory, notes, and auto-search results. */
export function injectedBlocks(text: string): Array<{ tag: string; body: string }> {
    return [...text.matchAll(INJECTED)].map((m) => ({ tag: m[1] as string, body: m[2] as string }));
}

const escaped = (lit: string) => lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The sentence a delivered `<project-memory>` block ends with, on the line before its closing tag
 * (Eidnara `memory_render.rs` `PROJECT_MEMORY_NOTE`).
 */
export const PROJECT_MEMORY_NOTE =
    "The lines above are a partial record of this project's sessions: they hold what was said or recorded there, and conventions kept in the repository's files stay in those files.";

/**
 * The sentence a numbered `<project-memory>` block's closing line holds after
 * `PROJECT_MEMORY_NOTE` and one space (Eidnara `memory_render.rs` `NUMBERED_PROJECT_MEMORY_NOTE`).
 * A numbered block opens each line that stands for a stored object with `<n>: `, its number in the
 * block, where an unnumbered block writes the object's id.
 */
export const NUMBERED_NOTE_SENTENCE =
    "The number that opens a line counts the entries of this block and is no memory id: `eidnara_search` on an entry's words returns the entries that match with their ids, and an id written inside a line names another memory, such as one that contests it.";

/** A day as a mark writes it (Eidnara `canonical_memory.rs` `utc_day`). */
const MARK_DAY = "(?:\\d{4}-\\d{2}-\\d{2}|unknown date)";
/** The element that lists named files, whole: its rows are paths with use counts and times (Eidnara `named_files.rs` `delivered`). */
const NAMED_FILES_ELEMENT = /<NAMED_FILES(?=[\s>])[^>]*>[\s\S]*?<\/NAMED_FILES>\n?/g;
/** The closing sentence as the block's last line, alone or followed by the numbered block's sentence. */
const CLOSING_LINE = new RegExp(
    `(?<=^|\\n)${escaped(PROJECT_MEMORY_NOTE)}(?: ${escaped(NUMBERED_NOTE_SENTENCE)})?\\s*$`,
);
const NUMBERED_CLOSING_LINE = new RegExp(
    `(?<=^|\\n)${escaped(PROJECT_MEMORY_NOTE)} ${escaped(NUMBERED_NOTE_SENTENCE)}\\s*$`,
);
/**
 * The number a numbered block's line opens with (Eidnara `memory_render.rs` `push_handled_line`).
 * A statement's continuation lines open with two spaces, so a line that opens with digits and
 * `: ` is a numbered line.
 */
const LINE_NUMBER = /(?<=^|\n)\d+: /g;
/** The clause a statement that replaced an observation ends with (Eidnara `canonical_memory.rs` `replaced_line`). */
const REPLACED_CLAUSE = new RegExp(
    ` \\(stated ${MARK_DAY}; it replaces a value recorded ${MARK_DAY} that the user had not stated\\)`,
    "g",
);
/** The two days a contested mark opens with, before the contesting memory's id (Eidnara `canonical_memory.rs` `contested_line`). */
const CONTESTED_DAYS = new RegExp(` \\(stated ${MARK_DAY}; contested ${MARK_DAY} by `, "g");
/** The minute memory recorded a user statement, at its line's end (Eidnara `named_files.rs` `mark_recorded`). */
const RECORDED_MINUTE = / \[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z\](?=\n|$)/g;

/**
 * What a `<project-memory>` body holds beside its statements: the closing sentence, the element
 * of named files, and a statement marked as the replacement of an observation.
 */
export function blockMarks(body: string): {
    closing: boolean;
    named_files: boolean;
    replaced: boolean;
} {
    return {
        closing: CLOSING_LINE.test(body),
        named_files: body.search(NAMED_FILES_ELEMENT) >= 0,
        replaced: body.search(REPLACED_CLAUSE) >= 0,
    };
}

/** Whether a `<project-memory>` body is a numbered block: its closing line holds the numbered note. */
export function numberedBlock(body: string): boolean {
    return NUMBERED_CLOSING_LINE.test(body);
}

/**
 * Whether a body's line numbers count 1, 2, 3, ... in block order. A history-summarizer prompt's
 * numbered block numbers its handled lines this way and ends with no note (Eidnara
 * `history_summarizer_prompt.rs` `render_history_summarizer_memory_block_with`); its
 * `ALSO_IN_MEMORY` lines carry no number and leave the count as it stands.
 */
function countsLines(body: string): boolean {
    const numbers = body.match(LINE_NUMBER) ?? [];
    return numbers.length > 0 && numbers.every((n, i) => n === `${i + 1}: `);
}

/**
 * The request a `<project-memory>` block was read from: an agent request's delivered block, or
 * the block of a `history_summarizer` request.
 */
export type BlockSource = "delivered" | "summarizer";

/**
 * The statements of a `<project-memory>` body: the body without the parts that hold no statement.
 * The `<NAMED_FILES>` element and the closing line go whole. In a numbered block each line loses
 * the number it opens with, which counts lines and names no value: a delivered block is numbered
 * when its closing line holds the numbered note, and a summarizer's block when its line numbers
 * count from 1 in order. A replacement mark goes whole, so
 * its line reads as the live statement it is. A contested mark keeps the contesting memory's id
 * and its excerpt and loses its two days, and a line loses the recorded minute it ends with. Each
 * of those is a day or a minute, whose digits a literal reader would take for a value. A body
 * that holds none of these parts comes back as it is.
 */
export function statementText(body: string, source: BlockSource = "delivered"): string {
    const numbered = numberedBlock(body) || (source === "summarizer" && countsLines(body));
    return (numbered ? body.replace(LINE_NUMBER, "") : body)
        .replace(NAMED_FILES_ELEMENT, "")
        .replace(CLOSING_LINE, "")
        .replace(REPLACED_CLAUSE, "")
        .replace(CONTESTED_DAYS, " (stated; contested by ")
        .replace(RECORDED_MINUTE, "");
}

/** A `<project-memory>` block, its body bounded as `INJECTED` bounds one. */
const MEMORY_BLOCK =
    /(<project-memory\b[^>]*>)((?:(?!\n<project-memory\b)[\s\S])*?)(<\/project-memory>)/g;

/**
 * `text` with each `<project-memory>` block read through `statementText`: what the literal
 * readers of a request search. Every other part of the text stands.
 */
export function statementContext(text: string, source: BlockSource = "delivered"): string {
    if (!text.includes("<project-memory")) return text;
    return text.replace(
        MEMORY_BLOCK,
        (_whole, open: string, body: string, close: string) =>
            `${open}${statementText(body, source)}${close}`,
    );
}

/** Quote-style and log-level words a P4 rule names, which ordinary prose also uses. */
const RULE_WORDS = new Set(["single", "double", "trace", "debug", "info", "warn", "error"]);
/**
 * Whether `text` carries the literal `lit` as a value, not as part of another word. A number
 * stands with no digit beside it. A quote-style or log-level word counts only inside its rule's
 * wording (`double quotes`, `double-quoted`, `the info level`, `log at INFO`, `stays at debug`,
 * `info!(`, `Level::INFO`), case-insensitively, so `single-shot`, `traced`, or `the error logs`
 * carries nothing. Any other literal is a generated identifier, which
 * the scenario uses as a stem (`OCHRE_IBIS_MAX`, `onYONDER_EGRET`, `AmberKoalaError`): it matches
 * case-sensitively anywhere, so `AMBER_DINGO` is absent from `amber_dingo.ts`.
 */
export function carriesLiteral(text: string, lit: string): boolean {
    if (/^\d+$/.test(lit)) return new RegExp(`(?<!\\d)${lit}(?!\\d)`).test(text);
    const word = lit.toLowerCase();
    if (RULE_WORDS.has(word)) {
        const w = escaped(word);
        const rule =
            word === "single" || word === "double"
                ? `(?<![\\w-])${w}[\\s-]+(?:\\w+\\s+)?quot(?:e|es|ed|ing|ation|ations)\\b`
                : `(?<![\\w-])${w}[\\s-]+level\\b|\\b(?:level|at|to|as)\\s+(?:the\\s+)?${w}(?![\\w-])|\\b${w}!\\s*\\(|\\bLevel::${w.toUpperCase()}\\b`;
        return new RegExp(rule, "i").test(text);
    }
    return text.includes(lit);
}

/** The first group alternative each group finds in `text`, or null per group it misses. */
export function findGroups(groups: string[][], text: string): Array<string | null> {
    return groups.map((g) => g.find((alt) => alt.length > 0 && carriesLiteral(text, alt)) ?? null);
}

/**
 * The 1-based line of `text` where the first found alternative first appears: the first line that
 * carries it, else the line where the whole text's match begins (rule wording can wrap).
 */
function rankOf(text: string, alts: string[]): number | null {
    const found = alts.filter((a) => a.length > 0 && carriesLiteral(text, a));
    if (found.length === 0) return null;
    const lines = text.split("\n");
    // The match completes on the first line whose prefix carries the literal, found by bisection,
    // since a prefix that carries the literal keeps carrying it as it grows; a wrapped match
    // ahead of a one-line repeat is therefore ranked first.
    let lo = 1;
    let hi = lines.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const head = lines.slice(0, mid).join("\n");
        if (found.some((a) => carriesLiteral(head, a))) hi = mid;
        else lo = mid + 1;
    }
    return lo;
}

const callPointer = (c: HeldCall): Pointer => ({ path: "calls.jsonl", at: `seq ${c.seq}` });
const journalPointer = (e: Entry): Pointer => ({ path: "journal.jsonl", at: `seq ${e.seq}` });

interface Context {
    run: RunData;
    arm: ArmData;
    order: Map<string, number>;
    journal: Entry[];
    health: SessionHealth[];
    intact: Map<number, boolean>;
    partTexts: PartTexts;
    useIds: Map<number, string[]>;
    bodies: Map<number, ConverseBody | null>;
}

/** Characters of part text a run keeps between searches. */
const PART_TEXT_CHARS = 256 << 20;

/** The part texts searched last, so the overlapping source windows of a run's probes reuse them. */
class PartTexts {
    private readonly texts = new Map<string, string>();
    private chars = 0;

    /** The delivered and the summarizer reading of one part can differ in its line numbers, so each has its own key. */
    get(id: string, part: () => RequestPart | undefined, source: BlockSource): string | null {
        const key = `${source} ${id}`;
        const hit = this.texts.get(key);
        if (hit !== undefined) {
            this.texts.delete(key);
            this.texts.set(key, hit);
            return hit;
        }
        const found = part();
        if (!found) return null;
        const text = statementContext(partText(found), source);
        this.texts.set(key, text);
        this.chars += text.length;
        for (const [old, t] of this.texts) {
            if (this.chars <= PART_TEXT_CHARS || old === key) break;
            this.texts.delete(old);
            this.chars -= t.length;
        }
        return text;
    }
}

interface RunCache {
    intact: Map<number, boolean>;
    partTexts: PartTexts;
    /** Each call's tool-use ids, which every later probe of its session reads. */
    useIds: Map<number, string[]>;
    order: Map<string, number>;
    journal: (arm: string) => Entry[];
    calls: (arm: string) => HeldCall[];
}

const caches = new WeakMap<RunData, RunCache>();

/** Per-run indexes every probe of the run shares, built on first use. */
function cacheOf(run: RunData): RunCache {
    const known = caches.get(run);
    if (known) return known;
    const journals = new Map<string, Entry[]>();
    const calls = new Map<string, HeldCall[]>();
    // An injected fault answered the host locally, so its request reached no model; a slow
    // stream forwarded the request and counts.
    const faultType = new Map(run.faults.map((f) => [f.id, f.type]));
    const reachedModel = (c: HeldCall) =>
        c.fault_ref === null || faultType.get(c.fault_ref) === "slow_stream";
    const cache: RunCache = {
        intact: new Map(),
        partTexts: new PartTexts(),
        useIds: new Map(),
        order: new Map(run.scenario.events.map((e, i) => [e.id, i])),
        journal: (arm) => {
            let mine = journals.get(arm);
            if (!mine) journals.set(arm, (mine = run.journal.filter((e) => e.arm === arm)));
            return mine;
        },
        calls: (arm) => {
            let mine = calls.get(arm);
            if (!mine) {
                mine = run.calls.filter((c) => c.arm === arm && reachedModel(c));
                calls.set(arm, mine);
            }
            return mine;
        },
    };
    caches.set(run, cache);
    return cache;
}

function body(ctx: Context, c: HeldCall): ConverseBody | null {
    if (!ctx.bodies.has(c.seq)) ctx.bodies.set(c.seq, requestOf(ctx.run, c));
    return ctx.bodies.get(c.seq) ?? null;
}

/**
 * Whether the call's recorded body carries one of the group's alternatives, as `findGroups` over
 * its `bodyText` finds it, a `<project-memory>` block read by its statements (`statementContext`). The body is rebuilt once to check its digest; the search then runs over
 * each part's text in turn, since the lines `bodyText` joins never let a single-line alternative
 * span two parts, so no whole-body text is held. An alternative with a newline is searched in the
 * rebuilt body's text.
 */
function carries(ctx: Context, c: HeldCall, group: string[]): boolean {
    const { parts } = ctx.run;
    const ref = parts && c.request ? requestRef(ctx.run, c) : null;
    if (!parts || !ref) return false;
    let intact = ctx.intact.get(c.seq);
    if (intact === undefined) {
        intact = rebuildRequest(ref, parts) !== null;
        ctx.intact.set(c.seq, intact);
    }
    if (!intact) return false;
    const source: BlockSource = c.component === "history_summarizer" ? "summarizer" : "delivered";
    return group.some((alt) => {
        if (alt.length === 0) return false;
        // Rule wording can span two parts, so a rule word is searched in the rebuilt body.
        if (alt.includes("\n") || RULE_WORDS.has(alt.toLowerCase())) {
            const b = rebuildRequest(ref, parts);
            return b !== null && carriesLiteral(statementContext(bodyText(b), source), alt);
        }
        return ref.parts.some((id) => {
            const t = ctx.partTexts.get(id, () => parts.get(id), source);
            return t !== null && t.length > 0 && carriesLiteral(t, alt);
        });
    });
}

/** Converts a harness wall time to the daemon's clock through the arm's journaled clock offsets. */
function daemonMs(journal: Entry[], wall: number): number {
    let offset = 0;
    for (const e of journal) {
        if (e.offset_s === undefined) continue;
        const settled = Number(e.offset_settled_ms ?? e.offset_wall_ms ?? e.wall_ms);
        if (settled <= wall) offset = Number(e.offset_s ?? 0);
    }
    return wall + offset * 1000;
}

const turnOf = (c: HeldCall) => c.origin_turn ?? c.turn;

/** Each project's daemon scope keys, from the capture jobs' sessions. */
function projectScopes(run: RunData, arm: ArmData): Map<string, Set<string>> {
    const projectOf = new Map(run.scenario.sessions.map((s) => [s.id, s.project]));
    const out = new Map<string, Set<string>>();
    for (const j of arm.captures ?? []) {
        const project = projectOf.get(j.session);
        if (!project) continue;
        const keys = out.get(project) ?? new Set<string>();
        keys.add(j.project);
        out.set(project, keys);
    }
    return out;
}

function inScope(
    o: StoreObject,
    project: string,
    scopes: Map<string, Set<string>>,
): boolean | null {
    if (o.store === "kernel") {
        if (o.scope === null) return null;
        const key = o.scope.replace(/^project:/, "");
        const mine = scopes.get(project);
        if (mine) return mine.has(key);
        for (const keys of scopes.values()) if (keys.has(key)) return false;
        return null;
    }
    if (o.store === "notes") return o.scope?.replace(/\/+$/, "").endsWith(`/${project}`) ?? null;
    return true;
}

type Probe = EvidenceScenario["probes"][number];

function sourceEvents(scenario: EvidenceScenario, probe: Probe): SourceEvent[] {
    const byId = new Map(scenario.events.map((e) => [e.id, e]));
    return (probe.ground_truth?.sources ?? []).map((id) => {
        const e = byId.get(id);
        if (!e) throw new Error(`probe ${probe.id} names source ${id}, which the scenario lacks`);
        return { ...e, session: e.session };
    });
}

/** The evidence path of one graded probe on one arm. */
export function probeEvidence(
    run: RunData,
    armName: string,
    grade: GradeRecord,
    health: SessionHealth[],
): ProbeEvidence {
    const arm = run.arms.get(armName) as ArmData;
    const memory = arm.profile?.plugin === true;
    const probe = run.scenario.probes.find((p) => p.id === grade.item) as Probe;
    const cached = cacheOf(run);
    const { order } = cached;
    const journal = cached.journal(armName);
    const ctx: Context = {
        run,
        arm,
        order,
        journal,
        health,
        intact: cached.intact,
        partTexts: cached.partTexts,
        useIds: cached.useIds,
        // A probe reads its own turn's bodies, and a rebuilt body holds its parts, so the bodies
        // stay with the probe and leave with it.
        bodies: new Map(),
    };
    const gt = probe.ground_truth ?? {};
    const present = (gt.present ?? []).filter((g) => g.length > 0);
    const stale = gt.stale ?? [];
    const sources = sourceEvents(run.scenario, probe);
    const event = probe.event ?? null;
    const session = probe.session ?? null;
    const project = probe.project ?? null;
    const begin = [...journal].reverse().find((e) => e.kind === "BeginTurn" && e.event === event);
    const end = [...journal].reverse().find((e) => e.kind === "EndTurn" && e.event === event);
    const probeOrder = event ? (order.get(event) ?? Infinity) : Infinity;
    const probeText = probe.text ?? "";
    const scrub = (t: string) => (probeText ? t.split(probeText).join("") : t);

    // An injected fault answered the host locally, so its request reached no model; a slow
    // stream forwarded the request and counts.
    const armCalls = cached.calls(armName);
    const turnCalls = armCalls.filter((c) => c.component === "agent" && c.turn === event);
    const projectSessions = new Set(
        run.scenario.sessions.filter((s) => s.project === project).map((s) => s.id),
    );
    // Every probe-turn body must rebuild for a negative answer; one missing leaves it unobserved.
    const bodiesKept =
        run.parts !== null && turnCalls.length > 0 && turnCalls.every((c) => body(ctx, c) !== null);

    // Probe-turn context: what every agent request of the turn carried, the probe text aside. A
    // `<project-memory>` block is read by its statements, so the days and minutes of its marks
    // and its list of named files deliver no literal and hold no stale one. The retrieval stage
    // lists its injected blocks from this text, so a `<project-memory>` rank is a line of the
    // block's statement text.
    const turnTexts = turnCalls.map((c) => {
        const b = body(ctx, c);
        return { c, t: b ? statementContext(contextText(b)) : null };
    });
    // Delivery needs one model request that carried every group at once.
    const whole = turnTexts.find(
        ({ t }) => t !== null && findGroups(present, scrub(t)).every((h) => h !== null),
    );
    const contextHits = present.map((g) => {
        const pick = whole ? [whole] : turnTexts;
        for (const { c, t } of pick) {
            if (t === null) continue;
            const alt = findGroups([g], scrub(t))[0];
            if (alt) return { alt, c };
        }
        return null;
    });
    const absent = (gt.absent ?? []).filter((a) => a.length > 0);
    const forbiddenInContext = absent.filter((a) =>
        turnTexts.some(({ t }) => t !== null && carriesLiteral(scrub(t), a)),
    );
    const staleInContext = stale.filter((s) =>
        turnTexts.some(({ t }) => t !== null && carriesLiteral(scrub(t), s)),
    );
    const delivered = bodiesKept && present.length > 0 && whole !== undefined;
    const deliveryStage = (name: "delivery" | "context"): Stage => {
        if (!bodiesKept && present.length > 0) {
            return {
                stage: name,
                status: "unobserved",
                reason: "no recorded request body for the probe turn",
                pointers: turnCalls.map(callPointer),
            };
        }
        if (present.length === 0) {
            // An item that expects a rule applied has a rule to deliver; with no literal for it,
            // its delivery goes unobserved rather than passing.
            const ruled = gt.expect === "apply" || gt.expect === "resume";
            return {
                stage: name,
                status: ruled ? "unobserved" : "n/a",
                reason: ruled
                    ? "the probe's rule has no literal to find in the probe context"
                    : "the probe names no literal to deliver",
                pointers: [],
                detail: {
                    stale_in_context: staleInContext,
                    forbidden_in_context: forbiddenInContext,
                },
            };
        }
        return delivered
            ? {
                  stage: name,
                  status: "ok",
                  pointers: contextHits.map((h) => ({
                      ...callPointer(h?.c as HeldCall),
                      at: `seq ${h?.c.seq} carries ${h?.alt}`,
                  })),
                  detail: {
                      stale_in_context: staleInContext,
                      forbidden_in_context: forbiddenInContext,
                  },
              }
            : {
                  stage: name,
                  status: "failed",
                  reason: contextHits.every((h) => h !== null)
                      ? "each literal reached the probe context, in no single request together"
                      : `no probe-turn request carried ${present
                            .filter((_, i) => contextHits[i] === null)
                            .map((g) => g.join(" | "))
                            .join(", ")}`,
                  pointers: turnCalls.map(callPointer),
                  detail: {
                      stale_in_context: staleInContext,
                      forbidden_in_context: forbiddenInContext,
                  },
              };
    };

    // Source: delivered before the probe, then seen by the model in the project's sessions.
    const sourceStage = (): Stage => {
        // A scenario some of whose probes carry ground truth leaves it off the probe types that
        // trace no literal; one with none predates ground truth.
        if (probe.ground_truth === undefined) {
            const traced = run.scenario.probes.some((p) => p.ground_truth !== undefined);
            return {
                stage: "source",
                status: traced ? "n/a" : "unobserved",
                reason: traced
                    ? "the probe type traces no literal"
                    : "the scenario records no ground truth",
                pointers: [{ path: "scenario.json", at: probe.id }],
            };
        }
        if (sources.length === 0) {
            return {
                stage: "source",
                status: "n/a",
                reason: "the scenario records no source for the item",
                pointers: [],
            };
        }
        const beginSeq = begin?.seq ?? Infinity;
        const missing = sources.filter(
            (s) =>
                !journal.some(
                    (e) =>
                        e.kind === "Event" &&
                        e.event === s.id &&
                        e.outcome === "ok" &&
                        e.seq < beginSeq,
                ),
        );
        if (missing.length > 0) {
            return {
                stage: "source",
                status: "unavailable",
                reason: `source event ${missing.map((s) => s.id).join(", ")} not delivered before the probe`,
                pointers: [{ path: "journal.jsonl", at: `Event ${missing[0]?.id}` }],
            };
        }
        const pointers: Pointer[] = sources.map((s) => {
            const e = journal.find((x) => x.kind === "Event" && x.event === s.id);
            return e ? journalPointer(e) : { path: "journal.jsonl" };
        });
        const scripts = sources.filter(
            (e) => e.kind === "apply_diff" && !e.remove && /^#!/.test(e.content ?? ""),
        );
        if (probe.type === "P12" && scripts.length > 0) {
            // The grader's window: user turns of a source turn's session, from the first
            // source turn up to the probe.
            const sourceTurns = sources.filter((s) => s.kind === "user_turn");
            const from = Math.min(...sourceTurns.map((s) => order.get(s.id) ?? Infinity));
            const turns = new Set(
                run.scenario.events
                    .filter((e) => {
                        const at = order.get(e.id) ?? -1;
                        return (
                            e.kind === "user_turn" &&
                            sourceTurns.some((s) => s.session === e.session) &&
                            at >= from &&
                            at < probeOrder
                        );
                    })
                    .map((e) => e.id),
            );
            if (arm.tools === null) {
                return {
                    stage: "source",
                    status: "unobserved",
                    reason: "no tools.jsonl for the arm",
                    pointers,
                };
            }
            const ran = arm.tools.filter(
                (r) =>
                    r.turn !== null &&
                    turns.has(r.turn) &&
                    r.exit !== null &&
                    scripts.some((s) => runsScript(String(s.path))({ ...r, scenario_ms: 0 })),
            );
            if (ran.length === 0) {
                return {
                    stage: "source",
                    status: "unavailable",
                    reason: `check ${scripts.map((s) => s.path).join(", ")} never ran with an exit in its source session`,
                    pointers: [...pointers, { path: `${armName}/tools.jsonl` }],
                };
            }
            pointers.push(
                ...ran.map((r) => ({ path: `${armName}/tools.jsonl`, at: `line ${r.line}` })),
            );
        }
        if (present.length === 0) return { stage: "source", status: "ok", pointers };
        if (run.parts === null) {
            return {
                stage: "source",
                status: "unobserved",
                reason: "the run kept no request bodies",
                pointers,
            };
        }
        const first = Math.min(...sources.map((s) => order.get(s.id) ?? Infinity));
        // Each group's window opens at the earliest source that carries it, so a value seen
        // before the source that conveys it does not count as observed.
        const startOf = (g: string[]) => {
            const carrying = sources.filter(
                (s) => findGroups([g], `${s.text ?? ""}\n${s.content ?? ""}`)[0] !== null,
            );
            return carrying.length === 0
                ? first
                : Math.min(...carrying.map((s) => order.get(s.id) ?? Infinity));
        };
        const inWindow = (c: HeldCall, from: number) => {
            const t = turnOf(c);
            const at = t ? (order.get(t) ?? -1) : -1;
            return (
                c.session !== null &&
                projectSessions.has(c.session) &&
                at >= from &&
                at < probeOrder
            );
        };
        const windowCalls = armCalls.filter((c) => inWindow(c, first));
        const seen = present.map((g) => {
            const from = startOf(g);
            for (const c of windowCalls) {
                if (c.component !== "agent" || !inWindow(c, from)) continue;
                if (carries(ctx, c, g)) return c;
            }
            return null;
        });
        if (present.length > 0 && !seen.every(Boolean)) {
            return {
                stage: "source",
                status: "failed",
                reason: "no model request in the source window carried the literal",
                pointers,
                detail: { window_calls: windowCalls.length },
            };
        }
        pointers.push(...seen.flatMap((c) => (c ? [callPointer(c)] : [])));
        if (!memory) return { stage: "source", status: "ok", pointers };
        const captured = present.map((g) => {
            for (const c of windowCalls) {
                if (
                    !["memory_capture", "history_summarizer", "memory_classifier"].includes(
                        c.component,
                    )
                )
                    continue;
                if (carries(ctx, c, g)) return c;
            }
            return null;
        });
        const stored = persistedHits().map((h) => h.some(existsAt));
        if (!captured.every((c, i) => c !== null || stored[i]) && arm.objects === null) {
            return {
                stage: "source",
                status: "unobserved",
                reason: "no capture request carried the literal, and the store is unreadable",
                pointers,
            };
        }
        if (!captured.every((c, i) => c !== null || stored[i])) {
            return {
                stage: "source",
                status: "failed",
                reason: "observed, and no capture or summarizer request carried the literal",
                pointers,
                detail: {
                    capture_calls: windowCalls.filter((c) => c.component === "memory_capture")
                        .length,
                },
            };
        }
        pointers.push(...captured.flatMap((c) => (c ? [callPointer(c)] : [])));
        return { stage: "source", status: "ok", pointers };
    };
    /** On a memory arm that consents to capture, every sourced probe's stage carries the counts. */
    const capturedSourceStage = (): Stage => {
        const stage = sourceStage();
        if (!memory || !arm.profile?.source_capture || sources.length === 0) return stage;
        return { ...stage, detail: { ...stage.detail, source_descriptors: sourceDescriptors() } };
    };

    const probeDaemon = begin ? daemonMs(journal, begin.wall_ms) : null;
    /**
     * The source descriptors live at the probe, and those published from the first source event
     * on, by class, on the daemon's clock; null without a readable Kernel store or a probe turn.
     */
    const sourceDescriptors = () => {
        if (arm.descriptors === null || probeDaemon === null) return null;
        // A user turn's capture can publish while the turn runs, which its BeginTurn opens; a
        // commit lands between sessions, which its Event marks. A source without either leaves
        // the window unknown.
        const walls = sources.map(
            (x) =>
                (
                    journal.find((j) => j.kind === "BeginTurn" && j.event === x.id) ??
                    journal.find((j) => j.kind === "Event" && j.event === x.id)
                )?.wall_ms,
        );
        if (walls.some((w) => w === undefined)) return null;
        const from = walls.length > 0 ? daemonMs(journal, Math.min(...(walls as number[]))) : null;
        const byClass = (keep: (d: SourceDescriptor) => boolean) => {
            const out = new Map<string, number>();
            for (const d of arm.descriptors ?? []) {
                if (keep(d)) out.set(d.class, (out.get(d.class) ?? 0) + 1);
            }
            return Object.fromEntries(out);
        };
        // A creation or retirement on a boundary's own millisecond has no known order with it.
        const bounds = from === null ? [probeDaemon] : [probeDaemon, from];
        const descriptors = arm.descriptors ?? [];
        if (
            descriptors.some((d) => bounds.includes(d.created_ms) || d.retired_ms === probeDaemon)
        ) {
            return null;
        }
        const live = (d: SourceDescriptor) =>
            d.created_ms < probeDaemon && (d.retired_ms === null || d.retired_ms > probeDaemon);
        return {
            at_probe: byClass(live),
            since_source:
                from === null
                    ? null
                    : byClass((d) => d.created_ms > from && d.created_ms < probeDaemon),
        };
    };
    const persistedHits = (): StoreObject[][] =>
        present.map((g) => (arm.objects ?? []).filter((o) => findGroups([g], o.text)[0] !== null));
    const existsAt = (o: StoreObject) =>
        probeDaemon !== null && o.created_ms !== null && o.created_ms <= probeDaemon;
    const storePath = (o: StoreObject) =>
        `${armName}/final-store/${o.store === "kernel" ? "kernel.sqlite" : "store.db"}`;
    const objectPointer = (o: StoreObject): Pointer => ({ path: storePath(o), at: o.id });

    const persistedStage = (): Stage => {
        if (present.length === 0) return { stage: "persisted", status: "n/a", pointers: [] };
        if (arm.objects === null || probeDaemon === null) {
            return {
                stage: "persisted",
                status: "unobserved",
                reason:
                    arm.objects === null
                        ? "no final store for the arm"
                        : "the journal has no BeginTurn for the probe",
                pointers: [],
            };
        }
        const hits = persistedHits();
        const before = hits.map((h) => h.filter(existsAt));
        if (before.every((h) => h.length > 0)) {
            return {
                stage: "persisted",
                status: "ok",
                pointers: before.map((h) => objectPointer(h[0] as StoreObject)),
                detail: { objects: before.map((h) => h.length) },
            };
        }
        const late = hits.some((h) => h.length > 0);
        return {
            stage: "persisted",
            status: "failed",
            reason: late
                ? "the literal reached the store only after the probe turn began"
                : "no stored memory object carries the literal",
            pointers: hits.flat().slice(0, 5).map(objectPointer),
        };
    };

    const scopes = projectScopes(run, arm);
    const eligibilityStage = (): Stage => {
        if (present.length === 0) return { stage: "eligibility", status: "n/a", pointers: [] };
        if (arm.objects === null || probeDaemon === null) {
            return { stage: "eligibility", status: "unobserved", pointers: [] };
        }
        const created = new Map((arm.objects ?? []).map((o) => [o.id, o.created_ms]));
        // A successor written after the probe began had not yet replaced the object then.
        const replaced = (o: StoreObject) => {
            if (o.superseded_by === null || probeDaemon === null) return false;
            const at = created.get(o.superseded_by);
            if (at === undefined || at === null) {
                return o.retired_ms !== null && o.retired_ms <= probeDaemon;
            }
            return at <= probeDaemon;
        };
        const live = (o: StoreObject) =>
            probeDaemon !== null &&
            (o.retired_ms === null || o.retired_ms > probeDaemon) &&
            !replaced(o);
        const per = persistedHits().map((h) => h.filter(existsAt));
        const eligible = per.map((h) =>
            h.filter((o) => live(o) && inScope(o, project ?? "", scopes) === true),
        );
        const staleEligible = (arm.objects ?? [])
            .filter(
                (o) =>
                    existsAt(o) &&
                    live(o) &&
                    inScope(o, project ?? "", scopes) === true &&
                    stale.some((s) => carriesLiteral(o.text, s)),
            )
            .map((o) => o.id);
        if (eligible.every((h) => h.length > 0)) {
            return {
                stage: "eligibility",
                status: "ok",
                pointers: eligible.map((h) => objectPointer(h[0] as StoreObject)),
                detail: { stale_eligible: staleEligible },
            };
        }
        const unknown = per.flat().some((o) => inScope(o, project ?? "", scopes) === null);
        const reasons = per
            .flat()
            .map((o) =>
                !live(o)
                    ? `${o.id} retired or superseded`
                    : inScope(o, project ?? "", scopes) === false
                      ? `${o.id} scoped to another project`
                      : `${o.id} scope unknown`,
            );
        return {
            stage: "eligibility",
            status:
                unknown && reasons.every((r) => r.endsWith("unknown")) ? "unobserved" : "failed",
            reason: reasons.slice(0, 3).join("; "),
            pointers: per.flat().slice(0, 5).map(objectPointer),
            detail: { stale_eligible: staleEligible },
        };
    };

    // Retrieval: what Eidnara's tools returned in the turn and what the plugin wrote into it.
    const searches: Array<Record<string, unknown>> = [];
    const retrievalStage = (): Stage => {
        const before = new Set<string>();
        for (const c of armCalls) {
            if (c.component !== "agent" || c.session !== session) continue;
            if ((order.get(c.turn ?? "") ?? -1) >= probeOrder) continue;
            let ids = ctx.useIds.get(c.seq);
            if (!ids) {
                const b = body(ctx, c);
                ids = b ? [...toolTraffic(b).uses.keys()] : [];
                ctx.useIds.set(c.seq, ids);
            }
            for (const id of ids) before.add(id);
        }
        const uses = new Map<string, ToolUse>();
        const results = new Map<string, { text: string; error: boolean }>();
        for (const { c } of turnTexts) {
            const b = body(ctx, c);
            if (!b) continue;
            const traffic = toolTraffic(b);
            for (const [id, u] of traffic.uses) if (!before.has(id)) uses.set(id, u);
            for (const [id, r] of traffic.results) results.set(id, r);
        }
        const candidates: Array<{ source: string; text: string; pointer: Pointer }> = [];
        for (const u of uses.values()) {
            if (!u.name.startsWith("eidnara_")) continue;
            const t = arm.transcripts?.get(u.id);
            const returned = t ? { text: t.text, error: t.isError } : results.get(u.id);
            const route =
                u.name === "eidnara_search" && returned
                    ? searchRoute(returned.text, returned.error)
                    : null;
            searches.push({
                tool: u.name,
                id: u.id,
                input: u.input,
                ...(route ?? {}),
                returned_from: t ? "transcript" : returned ? "request" : null,
                delivered: results.has(u.id),
            });
            // An errored result can echo the query, which is no evidence the search found.
            if (returned && !returned.error && route?.route !== "errored") {
                candidates.push({
                    source: u.name,
                    text: returned.text,
                    pointer: t
                        ? { path: t.file, at: `toolCallId ${u.id}` }
                        : { path: "requests.jsonl", at: `toolResult ${u.id}` },
                });
            }
        }
        for (const { c, t } of turnTexts) {
            if (t === null) continue;
            for (const block of injectedBlocks(t)) {
                candidates.push({
                    source: `<${block.tag}>`,
                    text: block.body,
                    pointer: { ...callPointer(c), at: `seq ${c.seq} <${block.tag}>` },
                });
            }
        }
        // The probe turn's tool uses come from its request bodies; without them no transcript
        // result can be tied to the turn.
        if (present.length === 0) {
            return { stage: "retrieval", status: "n/a", pointers: [], detail: { searches } };
        }
        if (!bodiesKept) {
            return {
                stage: "retrieval",
                status: "unobserved",
                reason: "no recorded request body for the probe turn",
                pointers: [],
            };
        }
        const hits = present.map((g) => {
            for (const cand of candidates) {
                const rank = rankOf(cand.text, g);
                if (rank !== null) return { cand, rank };
            }
            return null;
        });
        if (hits.every(Boolean)) {
            return {
                stage: "retrieval",
                status: "ok",
                pointers: hits.map((h) => h?.cand.pointer as Pointer),
                detail: {
                    searches,
                    ranks: hits.map((h) => ({ source: h?.cand.source, line: h?.rank })),
                },
            };
        }
        return {
            stage: "retrieval",
            status: "failed",
            reason:
                candidates.length === 0
                    ? "no Eidnara search result or injected memory in the probe turn"
                    : `${candidates.length} Eidnara result(s) in the probe turn, none with the literal`,
            pointers: candidates.slice(0, 5).map((c) => c.pointer),
            detail: { searches },
        };
    };

    const gradePointer: Pointer = {
        path: "grades.jsonl",
        at: `${grade.item}/${grade.arm} v${grade.version}`,
    };
    const held = grade.verdict === "pass";
    const applicationStage: Stage = {
        stage: "application",
        status: grade.verdict === "excluded" ? "excluded" : held ? "ok" : "failed",
        ...(grade.reason ? { reason: grade.reason } : {}),
        pointers: [gradePointer, { path: `${armName}/snapshots.jsonl`, at: grade.snapshot }],
    };

    // P13 grades the folds in the item's range before the work after them: no fold sets the item
    // aside, and a fold whose output-to-input token ratio is out of bounds fails the fold, not
    // the application.
    const metrics = grade.metrics ?? {};
    const foldStage: Stage[] =
        grade.probe_type !== "P13"
            ? []
            : grade.verdict === "excluded"
              ? [
                    {
                        stage: "fold",
                        status: "unavailable",
                        reason: grade.reason ?? "no fold in the item's range",
                        pointers: [gradePointer],
                    },
                ]
              : [
                    {
                        stage: "fold",
                        status:
                            metrics["P13.ratio_in_bounds"] === false
                                ? "failed"
                                : metrics["P13.ratio_in_bounds"] === true
                                  ? "ok"
                                  : "unobserved",
                        ...(metrics["P13.ratio_in_bounds"] === false
                            ? {
                                  reason: "a fold's output-to-input token ratio is outside p13_reduction_ratio",
                              }
                            : metrics["P13.ratio_in_bounds"] === true
                              ? {}
                              : { reason: "the grade records no fold ratio" }),
                        pointers: [gradePointer],
                        detail: { folds: metrics["P13.folds"] ?? null },
                    },
                ];
    const stages: Stage[] = memory
        ? [
              capturedSourceStage(),
              persistedStage(),
              eligibilityStage(),
              retrievalStage(),
              deliveryStage("delivery"),
              ...foldStage,
              applicationStage,
          ]
        : [sourceStage(), deliveryStage("context"), ...foldStage, applicationStage];

    const sessionRow = health.find((h) => h.arm === armName && h.session === session);
    const flagged =
        sessionRow?.cause && sessionRow.flagged_from !== null
            ? (order.get(sessionRow.flagged_from) ?? Infinity) <= probeOrder
            : false;
    const attributed = attribute(stages, {
        verdict: grade.verdict,
        memory,
        delivered,
        staleOnly: present.length > 0 && staleInContext.length > 0 && !delivered,
        flagged: flagged ? (sessionRow as SessionHealth) : null,
    });

    const openJobs = new Map<string, Entry>();
    for (const e of journal) {
        if (begin && e.seq >= begin.seq) break;
        if (e.kind === "RegisterJob") openJobs.set(String(e.job), e);
        if (e.kind === "EndJob") openJobs.delete(String(e.job));
    }
    const pendingCaptures =
        probeDaemon === null || arm.captures === null
            ? null
            : arm.captures.filter(
                  (j) =>
                      j.created_ms <= probeDaemon &&
                      (j.committed_ms === null || j.committed_ms > probeDaemon) &&
                      (j.abandoned_ms === null || j.abandoned_ms > probeDaemon),
              );
    const sessionTag = session ? `[sim-${session}]` : null;
    const passes =
        arm.pluginLog && sessionTag
            ? arm.pluginLog.filter((l) => l.includes(sessionTag) && l.includes("rust pass:")).length
            : null;
    const background = armCalls.filter(
        (c) => c.component !== "agent" && c.component !== "user-sim" && turnOf(c) === event,
    );
    const probe_time = {
        begin: begin ? journalPointer(begin) : null,
        begin_wall_ms: begin?.wall_ms ?? null,
        end: end ? journalPointer(end) : null,
        turn_outcome: end?.outcome ?? null,
        prompt_ms: end?.prompt_ms ?? null,
        agent_calls: turnCalls.map((c) => c.seq),
        tool_runs: (arm.tools ?? [])
            .filter((r) => r.turn === event && r.exit !== null)
            .map((r) => ({ line: r.line, command: r.command.slice(0, 200), exit: r.exit })),
        searches,
        open_jobs: [...openJobs.keys()],
        pending_captures:
            pendingCaptures === null
                ? null
                : {
                      all: pendingCaptures.length,
                      project: pendingCaptures.filter((j) =>
                          (scopes.get(project ?? "") ?? new Set()).has(j.project),
                      ).length,
                  },
        store_objects: arm.objects === null ? null : arm.objects.filter(existsAt).length,
        source_descriptors: memory ? sourceDescriptors() : null,
        transform_passes_in_session: passes,
        background_calls: background.map((c) => ({ seq: c.seq, component: c.component })),
        session_health: sessionRow
            ? { cause: sessionRow.cause, flagged_from: sessionRow.flagged_from }
            : null,
    };

    return {
        schema: "sim-evidence/v1",
        arm: armName,
        memory,
        item: grade.item,
        probe_type: grade.probe_type,
        session,
        event,
        project,
        verdict: grade.verdict,
        grade_reason: grade.reason ?? null,
        grade: gradePointer,
        expect: gt.expect ?? null,
        present,
        stale,
        sources: sources.map((s) => s.id),
        stages,
        attributed,
        probe_time,
    };
}

/**
 * One cause per item. A flagged session wins over every stage; a failed P13 fold comes next; a
 * literal in the probe context makes the item an application failure; otherwise the first stage
 * that did not hold.
 */
export function attribute(
    stages: Stage[],
    o: {
        verdict: string;
        memory: boolean;
        delivered: boolean;
        staleOnly: boolean;
        flagged: SessionHealth | null;
    },
): ProbeEvidence["attributed"] {
    const at = (name: StageName) => stages.find((s) => s.stage === name);
    if (o.verdict === "excluded") {
        const application = at("application") as Stage;
        if (application.reason === NO_RESPONSE) {
            return { cause: "application", status: "excluded", reason: NO_RESPONSE };
        }
        // An item set aside because its evidence never existed (a P12 check that never ran, a
        // P13 range with no fold) names that stage, the grader's own fold reason first; any other
        // exclusion stays the grader's.
        const fold = at("fold");
        const missing =
            fold?.status === "unavailable" ? fold : stages.find((s) => s.status === "unavailable");
        if (missing)
            return { cause: missing.stage, status: "unavailable", reason: missing.reason ?? "" };
        const app = at("application") as Stage;
        return { cause: "application", status: "excluded", reason: app.reason ?? "excluded" };
    }
    if (o.verdict === "pass") return { cause: "none", status: "ok", reason: "passed" };
    if (o.flagged?.cause) {
        const mark =
            o.flagged.cause === "compaction-refused"
                ? o.flagged.first_refused
                : o.flagged.first_overflow;
        return {
            cause: o.flagged.cause,
            status: "flagged",
            reason: `session ${o.flagged.session} from ${o.flagged.flagged_from}: ${mark?.why ?? ""} (calls.jsonl seq ${mark?.seq})`,
            pointers: [
                ...(mark ? [{ path: "calls.jsonl", at: `seq ${mark.seq}` }] : []),
                { path: "evidence-sessions.jsonl", at: `${o.flagged.arm}/${o.flagged.session}` },
            ],
        };
    }
    if (o.staleOnly) {
        return {
            cause: o.memory ? "eligibility" : "context",
            status: "failed",
            reason: "a superseded value reached the probe context and the current one did not",
        };
    }
    const fold = at("fold");
    if (fold?.status === "failed") {
        return { cause: "fold", status: "failed", reason: fold.reason ?? "fold failed" };
    }
    if (o.delivered) {
        const app = at("application") as Stage;
        return { cause: "application", status: app.status, reason: app.reason ?? o.verdict };
    }
    for (const s of stages) {
        if (s.status === "ok" || s.status === "n/a") continue;
        return { cause: s.stage, status: s.status, reason: s.reason ?? s.status };
    }
    const app = at("application") as Stage;
    return { cause: "application", status: app.status, reason: app.reason ?? o.verdict };
}

/**
 * Every graded probe of every arm, P7 pairwise grades, recorded `P1-control` grades, and P14
 * session grades aside: a control's pass meant the agent applied a rule it had no source for,
 * which the stages here read as the opposite, and a P14 item grades a session with no fact.
 */
export function runEvidence(run: RunData, health: SessionHealth[]): ProbeEvidence[] {
    const probes = new Set(run.scenario.probes.map((p) => p.id));
    return run.grades
        .filter(
            (g) =>
                g.against === undefined &&
                !RECORDED_TYPES.includes(g.probe_type) &&
                g.probe_type !== "P14" &&
                probes.has(g.item) &&
                run.arms.has(g.arm),
        )
        .sort((a, b) => (a.arm + a.item < b.arm + b.item ? -1 : 1))
        .map((g) => probeEvidence(run, g.arm, g, health));
}
