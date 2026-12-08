import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
    existsSync,
    linkSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evidenceRun } from "../../scripts/evidence-run";
import type { GradeRecord } from "../grade/probes";
import { qualificationHash } from "../prereg/qualification";
import type { ConverseBody } from "../proxy/classify";
import type { CallRecord, Component } from "../proxy/records";
import { partId, type RequestPart, RequestPartLog, requestParts } from "../proxy/requests";
import type { Entry } from "../run/journal";
import { scenarioHash } from "../scenario/compile";
import { loadQualification } from "../scenario/inputs";
import { EIDNARA_MARKER, sessionHealth } from "./health";
import {
    type ArmData,
    type EvidenceScenario,
    fusedSearch,
    loadRun,
    type RunData,
    readPiAnswers,
    readStore,
    requestRef,
    reviewerEvidence,
    type StoreObject,
} from "./load";
import { armAnswers, armComparison, renderEvidence } from "./report";
import {
    blockMarks,
    bodyText,
    CONSUMER_BEHIND_NOTE,
    carriesLiteral,
    findGroups,
    injectedBlocks,
    LAG_ERROR,
    NO_CONSUMER_NOTE,
    NUMBERED_NOTE_SENTENCE,
    numberedBlock,
    PROJECT_MEMORY_NOTE,
    type ProbeEvidence,
    partText,
    probeEvidence,
    runEvidence,
    searchRoute,
    statementContext,
    statementText,
} from "./stages";

const user = (text: string) => ({ role: "user", content: [{ text }] });
const toolUse = (id: string, name: string, input: unknown) => ({
    role: "assistant",
    content: [{ toolUse: { toolUseId: id, name, input } }],
});
const toolResult = (id: string, text: string) => ({
    role: "user",
    content: [{ toolResult: { toolUseId: id, content: [{ text }], status: "success" } }],
});

const SCENARIO: EvidenceScenario = {
    sessions: [
        { id: "s-1", project: "alpha" },
        { id: "s-2", project: "alpha" },
        { id: "s-3", project: "beta" },
    ],
    events: [
        { id: "e-0", kind: "apply_diff", session: "s-1", path: "notes/n.md", content: "use TAG_X" },
        { id: "e-1", kind: "session_start", session: "s-1" },
        { id: "e-2", kind: "user_turn", session: "s-1", text: "Read notes/n.md" },
        { id: "e-3", kind: "session_end", session: "s-1" },
        { id: "e-4", kind: "session_start", session: "s-2" },
        { id: "e-5", kind: "user_turn", session: "s-2", text: "Add the error path.", probe: "q-1" },
        { id: "e-6", kind: "session_end", session: "s-2" },
    ],
    probes: [
        {
            id: "q-1",
            type: "P1",
            event: "e-5",
            session: "s-2",
            project: "alpha",
            text: "Add the error path.",
            ground_truth: {
                expect: "apply",
                present: [["TAG_X"]],
                stale: ["TAG_OLD"],
                sources: ["e-0"],
            },
        },
    ],
};

interface Spec {
    arm?: string;
    memory?: boolean;
    calls?: Array<Partial<CallRecord> & { body?: ConverseBody }>;
    objects?: StoreObject[] | null;
    transcripts?: ArmData["transcripts"];
    tools?: ArmData["tools"];
    journal?: Array<Partial<Entry>>;
    verdict?: string;
    scenario?: EvidenceScenario;
    parts?: boolean;
    limit?: number;
    capture?: boolean;
    descriptors?: ArmData["descriptors"];
    answers?: ArmData["answers"];
}

const BEGIN_WALL = 10_000;

function build(spec: Spec): RunData {
    const arm = spec.arm ?? "eidnara";
    const parts = new Map<string, RequestPart>();
    const calls: CallRecord[] = (spec.calls ?? []).map((c, seq) => {
        const { body, ...rest } = c;
        const record: CallRecord = {
            seq,
            arm,
            session: "s-2",
            turn: "e-5",
            component: "agent",
            componentSource: "inferred",
            model: "m",
            status: 200,
            finish_reason: "end_turn",
            input_tokens: 10,
            output_tokens: 5,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            started_wall_ms: 0,
            wall_ms: 0,
            scenario_ms: 0,
            first_byte_ms: 1,
            proxy_retries: 0,
            fault_ref: null,
            error: null,
            ...rest,
        };
        if (body && spec.parts !== false) {
            const split = requestParts(body);
            for (const p of split) parts.set(partId(p), p);
            const json = JSON.stringify(body);
            record.request = {
                sha256: createHash("sha256").update(json).digest("hex"),
                bytes: Buffer.byteLength(json),
                parts: split.map(partId),
            };
        }
        return record;
    });
    const journal: Entry[] = (
        spec.journal ?? [
            { kind: "Event", event: "e-0", outcome: "ok" },
            { kind: "Event", event: "e-2", outcome: "ok" },
            { kind: "BeginTurn", event: "e-5", wall_ms: BEGIN_WALL },
            { kind: "EndTurn", event: "e-5", outcome: "ok", prompt_ms: 900 },
        ]
    ).map((e, seq) => ({ arm, scenario_ms: 0, wall_ms: 0, ...e, seq }) as Entry);
    const grade: GradeRecord = {
        item: "q-1",
        arm,
        probe_type: "P1",
        version: 1,
        snapshot: `${arm}:q-1:e-5`,
        inputs: [],
        later_attempts_logged: 0,
        verdict: (spec.verdict ?? "fail") as GradeRecord["verdict"],
        metrics: {},
    };
    return {
        dir: "/run",
        host: "pi",
        contextLimit: spec.limit ?? 200_000,
        scenario: spec.scenario ?? SCENARIO,
        faults: (spec.scenario ?? SCENARIO).faults ?? [],
        journal,
        calls,
        parts: spec.parts === false ? null : parts,
        grades: [grade],
        arms: new Map([
            [
                arm,
                {
                    arm,
                    profile: {
                        plugin: spec.memory ?? arm !== "host",
                        ...(spec.capture ? { source_capture: true } : {}),
                    },
                    tools: spec.tools ?? [],
                    transcripts: spec.transcripts ?? new Map(),
                    pluginLog: [],
                    objects: spec.objects === undefined ? [] : spec.objects,
                    descriptors: spec.descriptors === undefined ? [] : spec.descriptors,
                    answers: spec.answers ?? null,
                    search: null,
                    captures: [
                        {
                            session: "s-1",
                            project: "KEY_A",
                            created_ms: 1,
                            committed_ms: 2,
                            abandoned_ms: null,
                        },
                    ],
                },
            ],
        ]),
    };
}

const evidence = (r: RunData): ProbeEvidence => {
    const [g] = r.grades;
    return probeEvidence(r, g?.arm as string, g as GradeRecord, sessionHealth(r));
};
const stage = (p: ProbeEvidence, name: string) => p.stages.find((s) => s.stage === name);

test("a single-line alternative holds in some part's text exactly when it holds in the body's text", () => {
    const body = {
        system: [{ text: "You are a coding agent. Port 80" }],
        messages: [
            user("Port 12"),
            toolUse("t0", "bash", { command: "echo 3" }),
            toolResult("t0", "Set TAG_X to 4512\nok"),
        ],
        inferenceConfig: { maxTokens: 12 },
    } as ConverseBody;
    const parts = requestParts(body);
    for (const alt of [
        "12",
        "123",
        "45",
        "4512",
        "tag_x",
        "TAG_X to 4512",
        "80",
        "803",
        "maxTokens",
        "t0",
    ]) {
        const whole = findGroups([[alt]], bodyText(body))[0] !== null;
        expect([alt, parts.some((p) => carriesLiteral(partText(p), alt))]).toEqual([alt, whole]);
    }
});

const SOURCE_READ = {
    session: "s-1",
    turn: "e-2",
    body: {
        messages: [
            user("Read notes/n.md"),
            toolUse("t0", "bash", {}),
            toolResult("t0", "use TAG_X"),
        ],
    },
};
const CAPTURED = {
    session: "s-1",
    turn: "e-2",
    component: "memory_capture" as Component,
    body: {
        system: [{ text: "Extract durable project memory" }],
        messages: [user("note says use TAG_X")],
    },
};
const STORED: StoreObject = {
    store: "kernel",
    id: "decision:1",
    text: '{"summary":"error strings use TAG_X"}',
    scope: "project:KEY_A",
    created_ms: 5_000,
    retired_ms: null,
    superseded_by: null,
};
const searchTurn = (result: string) => ({
    body: {
        messages: [
            user("Add the error path."),
            toolUse("t1", "eidnara_search", { query: "error tag" }),
            toolResult("t1", result),
        ],
    },
});

describe("evidence stages on a memory arm", () => {
    test("every stage holds and the grade failed: the item is an application failure", () => {
        const p = evidence(
            build({
                calls: [SOURCE_READ, CAPTURED, searchTurn("1. error strings use TAG_X")],
                objects: [STORED],
            }),
        );
        expect(p.stages.map((s) => `${s.stage}:${s.status}`)).toEqual([
            "source:ok",
            "persisted:ok",
            "eligibility:ok",
            "retrieval:ok",
            "delivery:ok",
            "application:failed",
        ]);
        expect(p.attributed.cause).toBe("application");
        expect(stage(p, "retrieval")?.detail?.ranks).toEqual([
            { source: "eidnara_search", line: 1 },
        ]);
        expect(stage(p, "persisted")?.pointers[0]).toEqual({
            path: "eidnara/final-store/kernel.sqlite",
            at: "decision:1",
        });
    });

    test("a passing grade attributes nothing", () => {
        const p = evidence(build({ calls: [SOURCE_READ], verdict: "pass" }));
        expect(p.attributed).toEqual({ cause: "none", status: "ok", reason: "passed" });
    });

    test("a source event the arm never delivered is unavailable evidence", () => {
        const p = evidence(
            build({
                calls: [searchTurn("nothing")],
                journal: [{ kind: "BeginTurn", event: "e-5", wall_ms: BEGIN_WALL }],
            }),
        );
        expect(p.attributed).toMatchObject({ cause: "source", status: "unavailable" });
        expect(p.attributed.reason).toContain("e-0");
    });

    test("a source the model never read fails the source stage", () => {
        const unread = { ...SOURCE_READ, body: { messages: [user("Read notes/n.md")] } };
        const p = evidence(build({ calls: [unread, searchTurn("nothing")] }));
        expect(p.attributed).toMatchObject({ cause: "source", status: "failed" });
    });

    test("observed but neither captured nor stored fails the source stage", () => {
        const p = evidence(build({ calls: [SOURCE_READ, searchTurn("nothing")] }));
        expect(p.attributed.cause).toBe("source");
        expect(p.attributed.reason).toContain("no capture");
    });

    test("a memory written only after the probe began fails persistence", () => {
        const late = { ...STORED, created_ms: BEGIN_WALL + 1 };
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn("nothing")], objects: [late] }),
        );
        expect(p.attributed).toMatchObject({ cause: "persisted", status: "failed" });
        expect(p.attributed.reason).toContain("after the probe turn began");
    });

    test("the daemon clock offset moves the probe time before comparing store times", () => {
        const late = { ...STORED, created_ms: BEGIN_WALL + 1 };
        const r = build({
            calls: [SOURCE_READ, CAPTURED, searchTurn("TAG_X")],
            objects: [late],
            journal: [
                { kind: "Event", event: "e-0", outcome: "ok" },
                { kind: "ClockOffset", offset_s: 5, offset_settled_ms: 1 },
                { kind: "BeginTurn", event: "e-5", wall_ms: BEGIN_WALL },
            ],
        });
        expect(stage(evidence(r), "persisted")?.status).toBe("ok");
    });

    test("a memory scoped to another project fails eligibility", () => {
        const other = { ...STORED, scope: "project:KEY_B" };
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn("nothing")], objects: [other] }),
        );
        expect(p.attributed).toMatchObject({ cause: "eligibility", status: "failed" });
        expect(p.attributed.reason).toContain("another project");
    });

    test("a superseded memory fails eligibility", () => {
        const old = { ...STORED, superseded_by: "decision:2" };
        const next = { ...STORED, id: "decision:2", text: "unrelated", created_ms: 6_000 };
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn("nothing")], objects: [old, next] }),
        );
        expect(p.attributed.cause).toBe("eligibility");
    });

    test("a mixed path holds when one literal was captured and another stored", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                ground_truth: { ...p.ground_truth, present: [["TAG_X"], ["TAG_Y"]] },
            })),
        };
        const read = {
            ...SOURCE_READ,
            body: { messages: [user("Read notes/n.md"), toolResult("t0", "use TAG_X and TAG_Y")] },
        };
        const storedY = { ...STORED, text: "TAG_Y" };
        const p = evidence(
            build({ scenario, calls: [read, CAPTURED, searchTurn("nothing")], objects: [storedY] }),
        );
        expect(stage(p, "source")?.status).toBe("ok");
    });

    test("a capturing arm's source stage and probe-time state record the descriptors at the probe", () => {
        const d = (
            id: string,
            cls: string,
            created_ms: number,
            retired_ms: number | null = null,
        ) => ({
            id,
            class: cls,
            created_ms,
            retired_ms,
        });
        const descriptors = [
            d("srcdesc:a:1", "messages", 5),
            d("srcdesc:b:1", "raw_tool_spans", 6),
            d("srcdesc:c:1", "messages", 7, 8),
            d("srcdesc:d:1", "messages", BEGIN_WALL + 1),
        ];
        const calls = [SOURCE_READ, CAPTURED, searchTurn("nothing")];
        const p = evidence(build({ calls, objects: [STORED], capture: true, descriptors }));
        const counts = {
            at_probe: { messages: 1, raw_tool_spans: 1 },
            since_source: { messages: 2, raw_tool_spans: 1 },
        };
        expect(stage(p, "source")).toMatchObject({
            status: "ok",
            detail: { source_descriptors: counts },
        });
        expect(p.probe_time.source_descriptors).toEqual(counts);
        // An arm without the consent keeps the stage as before; an unreadable store reads null.
        const plain = evidence(build({ calls, objects: [STORED], descriptors }));
        expect(stage(plain, "source")?.detail).toBeUndefined();
        // A descriptor published on the probe's own millisecond has no known order with it.
        const tied = evidence(
            build({
                calls,
                objects: [STORED],
                capture: true,
                descriptors: [...descriptors, d("srcdesc:e:1", "messages", BEGIN_WALL)],
            }),
        );
        expect(tied.probe_time.source_descriptors).toBeNull();
        const unread = evidence(
            build({ calls, objects: [STORED], capture: true, descriptors: null }),
        );
        expect(unread.probe_time.source_descriptors).toBeNull();
    });

    test("a successor written after the probe began leaves the memory eligible", () => {
        const old = { ...STORED, superseded_by: "decision:2", retired_ms: BEGIN_WALL + 5 };
        const next = { ...STORED, id: "decision:2", created_ms: BEGIN_WALL + 5 };
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn("nothing")], objects: [old, next] }),
        );
        expect(stage(p, "eligibility")?.status).toBe("ok");
        expect(p.attributed.cause).toBe("retrieval");
    });

    test("a search whose results miss the literal fails retrieval and records its route", () => {
        const legacy =
            "Memory: the fused search route is unavailable (query route disabled); results come from the legacy snapshot scan.\n\n1. unrelated";
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn(legacy)], objects: [STORED] }),
        );
        expect(p.attributed).toMatchObject({ cause: "retrieval", status: "failed" });
        expect(p.probe_time.searches).toEqual([
            expect.objectContaining({
                tool: "eidnara_search",
                route: "legacy-scan",
                fallback: "query route disabled",
                delivered: true,
            }),
        ]);
    });

    test("a search read from the canonical tip while a consumer lagged is an answered search that records its note, and the lag error records itself", () => {
        const scan =
            "Memory: the fused search route is unavailable (disabled); results come from the legacy snapshot scan.";
        const answered = `${scan}\n${CONSUMER_BEHIND_NOTE}\n\nFound 1 result for "error tag":\n\n[1] [memory] error strings use TAG_X`;
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn(answered)], objects: [STORED] }),
        );
        // The result is evidence of what the search found, as any answered result is.
        expect(stage(p, "retrieval")?.status).toBe("ok");
        expect(p.probe_time.searches).toEqual([
            expect.objectContaining({
                tool: "eidnara_search",
                route: "legacy-scan",
                fallback: "disabled",
                tip_note: "consumer_behind",
                delivered: true,
            }),
        ]);
        const refused = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn(LAG_ERROR)], objects: [STORED] }),
        );
        expect(refused.attributed).toMatchObject({ cause: "retrieval", status: "failed" });
        expect(refused.probe_time.searches).toEqual([
            expect.objectContaining({ route: "errored", lag_error: true }),
        ]);
        // A result without a note names none.
        const plain = evidence(
            build({
                calls: [SOURCE_READ, CAPTURED, searchTurn(`${scan}\n\n1. TAG_X`)],
                objects: [STORED],
            }),
        );
        const [unmarked] = plain.probe_time.searches as Record<string, unknown>[];
        expect(unmarked).toMatchObject({ route: "legacy-scan", fallback: "disabled" });
        expect(unmarked).not.toHaveProperty("tip_note");
        expect(unmarked).not.toHaveProperty("lag_error");
    });

    test("a result the tool returned but the request never carried fails delivery", () => {
        const transcripts = new Map([
            [
                "t1",
                {
                    file: "/t.jsonl",
                    toolCallId: "t1",
                    toolName: "eidnara_search",
                    text: "1. TAG_X",
                    isError: false,
                },
            ],
        ]);
        const p = evidence(
            build({
                calls: [SOURCE_READ, CAPTURED, searchTurn("[folded]")],
                objects: [STORED],
                transcripts,
            }),
        );
        expect(stage(p, "retrieval")?.status).toBe("ok");
        expect(p.attributed).toMatchObject({ cause: "delivery", status: "failed" });
    });

    test("memory the plugin injected counts as retrieved and delivered", () => {
        const injected = {
            body: {
                system: [
                    {
                        text: "base\n<project-memory>\n- error strings use TAG_X\n</project-memory>",
                    },
                ],
                messages: [user("Add the error path.")],
            },
        };
        const p = evidence(build({ calls: [SOURCE_READ, CAPTURED, injected], objects: [STORED] }));
        expect(stage(p, "retrieval")?.detail?.ranks).toEqual([
            { source: "<project-memory>", line: 2 },
        ]);
        expect(p.attributed.cause).toBe("application");
    });

    test("rule wording that wraps across result lines is retrieved, ranked at its first line", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                ground_truth: { ...p.ground_truth, present: [["double"]] },
            })),
        };
        const wrapped = searchTurn(
            "1. inside src/ws use double\nquotes for strings\n3. double quotes",
        );
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, wrapped], scenario, objects: [] }),
        );
        expect(stage(p, "retrieval")?.status).toBe("ok");
        expect(stage(p, "retrieval")?.detail?.ranks).toEqual([
            { source: "eidnara_search", line: 2 },
        ]);
    });

    test("a literal in the probe context skips upstream stages and blames application", () => {
        const p = evidence(
            build({ calls: [searchTurn("TAG_X")], journal: [{ kind: "BeginTurn", event: "e-5" }] }),
        );
        expect(stage(p, "source")?.status).toBe("unavailable");
        expect(p.attributed.cause).toBe("application");
    });

    test("a superseded value alone in the probe context is an eligibility failure", () => {
        const p = evidence(
            build({ calls: [SOURCE_READ, CAPTURED, searchTurn("1. TAG_OLD")], objects: [STORED] }),
        );
        expect(p.attributed.cause).toBe("eligibility");
        expect(stage(p, "delivery")?.detail?.stale_in_context).toEqual(["TAG_OLD"]);
    });

    test("the agent's own output in the probe turn is no delivery", () => {
        const wrote = {
            body: {
                messages: [
                    user("Add the error path."),
                    toolUse("t9", "write", { content: 'throw new Error("TAG_X")' }),
                    toolResult("t9", "ok"),
                ],
            },
        };
        const p = evidence(build({ calls: [SOURCE_READ, CAPTURED, wrote], objects: [STORED] }));
        expect(stage(p, "delivery")?.status).toBe("failed");
        expect(p.attributed.cause).toBe("retrieval");
    });

    test("an abstain item with only its unsettled values in context is an application failure", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                type: "P9",
                ground_truth: {
                    expect: "abstain",
                    present: [],
                    stale: ["TAG_OLD"],
                    sources: ["e-0"],
                },
            })),
        };
        const p = evidence(build({ scenario, calls: [SOURCE_READ, searchTurn("TAG_OLD")] }));
        expect(p.attributed.cause).toBe("application");
    });

    test("a clock jump's own offset moves the probe onto the daemon clock", () => {
        const late = { ...STORED, created_ms: BEGIN_WALL + 1 };
        const r = build({
            calls: [SOURCE_READ, CAPTURED, searchTurn("TAG_X")],
            objects: [late],
            journal: [
                { kind: "Event", event: "e-0", outcome: "ok" },
                { kind: "AdvanceClock", offset_s: 5, offset_wall_ms: 1 },
                { kind: "BeginTurn", event: "e-5", wall_ms: BEGIN_WALL },
            ],
        });
        expect(stage(evidence(r), "persisted")?.status).toBe("ok");
    });

    test("a memory under a key another project owns fails eligibility in a project with no captures", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({ ...p, project: "gamma" })),
            sessions: [...SCENARIO.sessions, { id: "s-9", project: "gamma" }],
        };
        const p = evidence(
            build({
                scenario,
                calls: [SOURCE_READ, CAPTURED, searchTurn("nothing")],
                objects: [STORED],
            }),
        );
        expect(stage(p, "eligibility")?.status).toBe("failed");
    });

    test("a probe naming a source the scenario lacks is refused", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                ground_truth: { ...p.ground_truth, sources: ["e-404"] },
            })),
        };
        expect(() => evidence(build({ scenario, calls: [searchTurn("x")] }))).toThrow(/e-404/);
    });

    test("two literals delivered in different requests are no delivery", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                ground_truth: { ...p.ground_truth, present: [["TAG_X"], ["TAG_Y"]] },
            })),
        };
        const p = evidence(
            build({ scenario, calls: [SOURCE_READ, searchTurn("TAG_X"), searchTurn("TAG_Y")] }),
        );
        expect(stage(p, "delivery")?.status).toBe("failed");
        expect(stage(p, "delivery")?.reason).toContain("no single request");
    });

    test("a request an injected fault answered locally carries no delivery", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            faults: [{ id: "f-1", type: "provider_5xx" }],
        };
        const faulted = { ...searchTurn("TAG_X"), fault_ref: "f-1" };
        const p = evidence(
            build({ scenario, calls: [SOURCE_READ, faulted, searchTurn("nothing")] }),
        );
        expect(stage(p, "delivery")?.status).toBe("failed");
    });

    test("an errored search that echoes the query is no retrieval", () => {
        const p = evidence(
            build({
                calls: [SOURCE_READ, CAPTURED, searchTurn("Error: search for TAG_X failed")],
                objects: [STORED],
            }),
        );
        expect(stage(p, "retrieval")?.status).toBe("failed");
        expect(p.probe_time.searches).toEqual([expect.objectContaining({ route: "errored" })]);
        // For request-body results, `searchRoute` recognizes an `Error:` prefix after the daemon's
        // `§9§` block tag when the error flag is false.
        const tagged = (text: string) =>
            evidence(
                build({
                    calls: [SOURCE_READ, CAPTURED, searchTurn(`\u00a79\u00a7 ${text}`)],
                    objects: [STORED],
                }),
            );
        const echoed = tagged("Error: search for TAG_X failed");
        expect(stage(echoed, "retrieval")?.status).toBe("failed");
        expect(echoed.probe_time.searches).toEqual([
            expect.objectContaining({ route: "errored", returned_from: "request" }),
        ]);
        expect(tagged(LAG_ERROR).probe_time.searches).toEqual([
            expect.objectContaining({
                route: "errored",
                lag_error: true,
                returned_from: "request",
            }),
        ]);
    });

    test("without the probe's BeginTurn the timed stages are unobserved", () => {
        const p = evidence(
            build({
                calls: [SOURCE_READ, CAPTURED, searchTurn("nothing")],
                objects: [STORED],
                journal: [{ kind: "Event", event: "e-0", outcome: "ok" }],
            }),
        );
        expect(stage(p, "persisted")?.status).toBe("unobserved");
        expect(stage(p, "eligibility")?.status).toBe("unobserved");
    });

    test("a probe-turn body that no longer rebuilds leaves delivery unobserved", () => {
        const r = build({ calls: [SOURCE_READ, searchTurn("nothing")] });
        const last = r.calls.at(-1) as CallRecord;
        last.request = { ...(last.request as NonNullable<CallRecord["request"]>), bytes: 1 };
        expect(stage(evidence(r), "delivery")?.status).toBe("unobserved");
    });

    test("an item with no literal skips the stages that need bodies or stores", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                type: "P2",
                ground_truth: { expect: "avoid", present: [], absent: ["TAG_X"], sources: ["e-0"] },
            })),
        };
        const p = evidence(
            build({ scenario, calls: [searchTurn("x")], parts: false, objects: null }),
        );
        expect(p.attributed.cause).toBe("application");
    });

    test("an unreadable store leaves an uncaptured source unobserved", () => {
        const p = evidence(build({ calls: [SOURCE_READ, searchTurn("nothing")], objects: null }));
        expect(p.attributed).toMatchObject({ cause: "source", status: "unobserved" });
    });

    test("the manifest's fault override decides which calls reached a model", () => {
        const r = build({ calls: [SOURCE_READ, { ...searchTurn("TAG_X"), fault_ref: "f-1" }] });
        r.faults = [{ id: "f-1", type: "slow_stream" }];
        expect(stage(evidence(r), "delivery")?.status).toBe("ok");
    });

    test("a run without request bodies reports the stages it cannot decide as unobserved", () => {
        const p = evidence(
            build({ calls: [SOURCE_READ, searchTurn("TAG_X")], parts: false, transcripts: null }),
        );
        expect(stage(p, "source")?.status).toBe("unobserved");
        expect(stage(p, "delivery")?.status).toBe("unobserved");
        expect(p.attributed.status).toBe("unobserved");
    });
});

describe("evidence stages on the host arm", () => {
    const host = { arm: "host", memory: false };
    const graded = (r: RunData, g: Partial<GradeRecord>) => {
        r.grades = r.grades.map((x) => ({ ...x, ...g }));
        return evidence(r);
    };

    test("a P13 fold out of ratio bounds is a fold failure, ahead of a delivered literal", () => {
        const run = () => build({ ...host, calls: [SOURCE_READ, searchTurn("TAG_X")] });
        const ratio = graded(run(), {
            probe_type: "P13",
            metrics: { "P13.ratio_in_bounds": false, "P13.rule_kept": true, "P13.folds": 1 },
        });
        expect(ratio.stages.map((s) => `${s.stage}:${s.status}`)).toEqual([
            "source:ok",
            "context:ok",
            "fold:failed",
            "application:failed",
        ]);
        expect(ratio.attributed).toMatchObject({ cause: "fold", status: "failed" });
        const rule = graded(run(), {
            probe_type: "P13",
            metrics: { "P13.ratio_in_bounds": true, "P13.rule_kept": false, "P13.folds": 1 },
        });
        expect(stage(rule, "fold")?.status).toBe("ok");
        expect(rule.attributed.cause).toBe("application");
        const p1 = graded(run(), { metrics: { "P13.ratio_in_bounds": false } });
        expect(stage(p1, "fold")).toBeUndefined();
        const legacy = graded(run(), { probe_type: "P13", metrics: { "P13.rule_kept": true } });
        expect(stage(legacy, "fold")?.status).toBe("unobserved");
        expect(legacy.attributed.cause).toBe("application");
    });

    test("a P13 item with no fold in range is set aside at the fold, as its grade says", () => {
        const r = build({
            ...host,
            calls: [SOURCE_READ, searchTurn("TAG_X")],
            verdict: "excluded",
        });
        const p = graded(r, { probe_type: "P13", reason: "no fold in the item's range" });
        expect(p.verdict).toBe("excluded");
        expect(p.attributed).toEqual({
            cause: "fold",
            status: "unavailable",
            reason: "no fold in the item's range",
        });
        const unsourced = build({
            ...host,
            calls: [searchTurn("TAG_X")],
            verdict: "excluded",
            journal: [
                { kind: "Event", event: "e-0", outcome: "failed" },
                { kind: "Event", event: "e-2", outcome: "ok" },
                { kind: "BeginTurn", event: "e-5", wall_ms: BEGIN_WALL },
                { kind: "EndTurn", event: "e-5", outcome: "ok", prompt_ms: 900 },
            ],
        });
        const both = graded(unsourced, {
            probe_type: "P13",
            reason: "no fold in the item's range",
        });
        expect(stage(both, "source")?.status).toBe("unavailable");
        expect(both.attributed.cause).toBe("fold");
        const cut = graded(unsourced, {
            probe_type: "P13",
            reason: "no completed agent response",
        });
        expect(cut.attributed).toEqual({
            cause: "application",
            status: "excluded",
            reason: "no completed agent response",
        });
    });

    test("a rule with no literal leaves its delivery unobserved; an avoid item's is n/a", () => {
        const withTruth = (expect: string): EvidenceScenario => ({
            ...SCENARIO,
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                ground_truth: { ...p.ground_truth, expect, present: [] },
            })),
        });
        const calls = [SOURCE_READ, searchTurn("TAG_X")];
        const apply = evidence(build({ ...host, calls, scenario: withTruth("apply") }));
        expect(stage(apply, "context")?.status).toBe("unobserved");
        expect(apply.attributed).toMatchObject({ cause: "context", status: "unobserved" });
        const avoid = evidence(build({ ...host, calls, scenario: withTruth("avoid") }));
        expect(stage(avoid, "context")?.status).toBe("n/a");
        expect(avoid.attributed.cause).toBe("application");
    });

    test("host stages are source, context, and application", () => {
        const host = { arm: "host", memory: false };
        const missed = evidence(build({ ...host, calls: [SOURCE_READ, searchTurn("nothing")] }));
        expect(missed.stages.map((s) => s.stage)).toEqual(["source", "context", "application"]);
        expect(missed.attributed).toMatchObject({ cause: "context", status: "failed" });
        const seen = evidence(build({ ...host, calls: [SOURCE_READ, searchTurn("TAG_X")] }));
        expect(seen.attributed.cause).toBe("application");
    });

    test("a tool-result source whose check never ran with an exit is unavailable", () => {
        const scenario: EvidenceScenario = {
            ...SCENARIO,
            events: SCENARIO.events.map((e) =>
                e.id === "e-0"
                    ? { ...e, path: "scripts/check.sh", content: "#!/bin/sh\necho TAG_X" }
                    : e,
            ),
            probes: SCENARIO.probes.map((p) => ({
                ...p,
                type: "P12",
                ground_truth: { ...p.ground_truth, sources: ["e-0", "e-2"] },
            })),
        };
        const base = {
            arm: "host",
            memory: false,
            scenario,
            calls: [SOURCE_READ, searchTurn("x")],
        };
        const cut = [{ line: 1, turn: "e-2", command: "sh scripts/check.sh", exit: null }];
        expect(evidence(build({ ...base, tools: cut })).attributed).toMatchObject({
            cause: "source",
            status: "unavailable",
        });
        const read = [{ line: 1, turn: "e-2", command: "cat scripts/check.sh", exit: 0 }];
        expect(evidence(build({ ...base, tools: read })).attributed.status).toBe("unavailable");
        expect(
            evidence(build({ ...base, tools: cut, verdict: "excluded" })).attributed,
        ).toMatchObject({
            cause: "source",
            status: "unavailable",
        });
        const before = {
            ...SCENARIO.events.find((e) => e.id === "e-2"),
            id: "e-1b",
            kind: "user_turn",
        };
        const early: EvidenceScenario = {
            ...scenario,
            events: [
                ...scenario.events.slice(0, 2),
                before as EvidenceScenario["events"][number],
                ...scenario.events.slice(2),
            ],
        };
        const tooEarly = [{ line: 1, turn: "e-1b", command: "sh scripts/check.sh", exit: 1 }];
        expect(
            evidence(build({ ...base, scenario: early, tools: tooEarly })).attributed.status,
        ).toBe("unavailable");
        const ran = [{ line: 1, turn: "e-2", command: "sh scripts/check.sh", exit: 1 }];
        const p = evidence(build({ ...base, tools: ran }));
        expect(stage(p, "source")?.status).toBe("ok");
        expect(stage(p, "source")?.pointers).toContainEqual({
            path: "host/tools.jsonl",
            at: "line 1",
        });
    });
});

test("a recorded P1-control grade stays out of the run's evidence", () => {
    const run = build({ calls: [searchTurn("TAG_X")], verdict: "pass" });
    expect(runEvidence(run, sessionHealth(run))).toHaveLength(1);
    const control = {
        ...run,
        scenario: {
            ...run.scenario,
            probes: run.scenario.probes.map((p) => ({ ...p, type: "P1-control" })),
        },
        grades: run.grades.map((g) => ({ ...g, probe_type: "P1-control" })),
    };
    expect(runEvidence(control, sessionHealth(control))).toEqual([]);
});

describe("answer markers and content filtering", () => {
    const agent = (turn: string, text: string, finish = "end_turn") => ({
        session: "s-2",
        turn,
        component: "agent" as Component,
        response_text: text,
        finish_reason: finish,
    });

    test("each turn's final streamed answer and its persisted copy are counted apart", () => {
        const r = build({
            arm: "eidnara",
            calls: [
                agent("e-5", "\u00a71\u00a7 looking"),
                agent("e-5", "\u00a7230\u00a7 I reran the tests"),
                agent("e-6", ""),
                agent("e-6", "Done, see <project-memory> notes"),
                agent("e-7", "\u00a79\u00a7 draft"),
                agent("e-7", "plain answer"),
                { ...agent("e-8", ""), finish_reason: "content_filtered" },
                // A cut stream after a completed reply leaves the completed reply as the answer.
                agent("e-9", "\u00a73\u00a7 ok"),
                { ...agent("e-9", "partial"), finish_reason: "stream_cut" },
                // A final completed call without text leaves the turn without an answer.
                agent("e-10", "\u00a74\u00a7 step"),
                agent("e-10", ""),
                {
                    session: "s-2",
                    turn: null,
                    component: "history_summarizer" as Component,
                    finish_reason: "content_filtered",
                },
            ],
            answers: new Map([
                ["s-1", []],
                ["s-2", ["I reran the tests", "Done", "plain answer", "", "<project-note> kept"]],
            ]),
        });
        const h = sessionHealth(r).find((x) => x.session === "s-2");
        expect(h).toMatchObject({
            answers_streamed: 4,
            marker_answers_streamed: 3,
            answers_persisted: 4,
            marker_answers_persisted: 1,
            content_filtered_calls: 2,
            content_filtered_turns: 1,
        });
        expect(armAnswers(sessionHealth(r)).get("eidnara")).toMatchObject({
            answers_streamed: 4,
            marker_answers_streamed: 3,
            marker_answers_persisted: 1,
        });
        // A final completed call without a recorded response_text leaves the streamed side unknown.
        const { response_text: _gone, ...bare } = agent("e-5", "");
        const old = sessionHealth(build({ arm: "eidnara", calls: [bare] }));
        expect(old.find((x) => x.session === "s-2")).toMatchObject({
            answers_streamed: null,
            marker_answers_streamed: null,
        });
        expect(armAnswers(old).get("eidnara")?.answers_streamed).toBeNull();
        const cut = sessionHealth(
            build({
                arm: "eidnara",
                calls: [{ ...agent("e-5", "x"), response_text_truncated: true }],
            }),
        );
        expect(cut.find((x) => x.session === "s-2")?.answers_streamed).toBeNull();
        // A host whose transcript is unread, or a session without its transcript file, reports no
        // persisted count, and the arm's total is unread with it.
        const unread = sessionHealth(build({ arm: "eidnara", calls: [agent("e-5", "x")] }));
        expect(unread.find((x) => x.session === "s-2")?.answers_persisted).toBeNull();
        const fileless = sessionHealth(
            build({ arm: "eidnara", calls: [agent("e-5", "x")], answers: new Map() }),
        );
        expect(fileless.find((x) => x.session === "s-2")?.answers_persisted).toBeNull();
        expect(armAnswers(fileless).get("eidnara")?.answers_persisted).toBeNull();
        // A second client's session, which the scenario does not declare, counts no persisted
        // answer beside its streamed ones.
        const second = sessionHealth(
            build({
                arm: "eidnara",
                calls: [{ ...agent("e-5", "x"), session: "s-2-b", turn: null }],
                answers: new Map([["s-2-b", ["prompted"]]]),
            }),
        );
        expect(second.find((x) => x.session === "s-2-b")).toMatchObject({
            answers_streamed: 0,
            answers_persisted: 0,
        });
        // The report gives each arm's shares, and an unread transcript as such.
        const table = (sessions: typeof unread) =>
            renderEvidence([{ name: "R", run: r, probes: [], sessions }])
                .split("\n")
                .filter((l) => l.startsWith("| R | eidnara |") && l.split("|").length === 10);
        expect(table(sessionHealth(r))).toEqual([
            "| R | eidnara | 4 | 3 (75.0%) | 4 | 1 (25.0%) | 2 | 1 |",
        ]);
        expect(table(unread)).toEqual(["| R | eidnara | 1 | 0 (0.0%) | not read |  | 0 | 0 |"]);
    });

    test("the marker matches Eidnara's block tags and injected block names alone", () => {
        for (const text of [
            "\u00a712\u00a7 hi",
            "a <session-history-since> b",
            "</packed-context>",
            "<memory-updates>",
            "<project-note>",
            "<project-memory/>",
        ]) {
            expect(EIDNARA_MARKER.test(text)).toBe(true);
        }
        for (const text of [
            "\u00a7 section",
            "<project-memo>",
            "price \u00a73",
            "<project-memory-backup>",
            "<session-history-summary>",
            "<project-memory/foo>",
        ]) {
            expect(EIDNARA_MARKER.test(text)).toBe(false);
        }
    });

    test("a Pi session file's turns each answer with their last assistant text", () => {
        const dir = mkdtempSync(join(tmpdir(), "sim-pi-answers-"));
        try {
            const project = join(dir, "--work--");
            mkdirSync(project);
            const message = (role: string, content: unknown[]) =>
                JSON.stringify({ type: "message", message: { role, content } });
            const text = (t: string) => ({ type: "text", text: t });
            writeFileSync(
                join(project, "2026-01-01T00-00-00-000Z_sim-s-1.jsonl"),
                [
                    JSON.stringify({ type: "session" }),
                    message("user", [text("go")]),
                    message("assistant", [text("checking"), { type: "toolCall", name: "bash" }]),
                    message("toolResult", [text("ok")]),
                    message("assistant", [{ type: "thinking", thinking: "" }, text("all done")]),
                    message("user", [text("again")]),
                    // The turn's last assistant message has no text, so the turn has no answer.
                    message("assistant", [text("step")]),
                    message("assistant", [{ type: "toolCall", name: "bash" }]),
                ]
                    .map((l) => `${l}\n`)
                    .join(""),
            );
            writeFileSync(
                join(project, "2026-01-01T01-00-00-000Z_sim-s-1.jsonl"),
                // The last record lacks its newline, as a cut append leaves a complete one.
                `${message("user", [text("resumed")])}\n${message("assistant", [text("back")])}`,
            );
            expect(readPiAnswers(dir)).toEqual(new Map([["s-1", ["all done", "", "back"]]]));
            // A complete record that does not parse leaves its session unread.
            writeFileSync(
                join(project, "2026-01-01T02-00-00-000Z_sim-s-2.jsonl"),
                `${message("user", [text("go")])}\n{"type":"message","message":{"role":"assistant",\n`,
            );
            expect(readPiAnswers(dir)?.has("s-2")).toBe(false);
            expect(readPiAnswers(join(dir, "absent"))).toBeNull();
            // A link on the way down from the run's own directory reads as no transcript.
            const run = mkdtempSync(join(tmpdir(), "sim-pi-run-"));
            symlinkSync(dir, join(run, "home"));
            expect(readPiAnswers(join(run, "home"), run)).toBeNull();
            mkdirSync(join(run, "real"));
            symlinkSync(project, join(run, "real", "sessions"));
            expect(readPiAnswers(join(run, "real", "sessions"), run)).toBeNull();
            rmSync(run, { recursive: true });
        } finally {
            rmSync(dir, { recursive: true });
        }
    });
});

describe("context health", () => {
    const compaction = (output: number, finish: string) => ({
        session: "s-2",
        turn: null,
        component: "native_compaction" as Component,
        output_tokens: output,
        finish_reason: finish,
    });
    const big = { session: "s-2", turn: "e-5", input_tokens: 250_000 };

    test("a refused compaction before an over-window prompt flags the session", () => {
        const r = build({ arm: "host", calls: [compaction(0, "content_filtered"), big] });
        const h = sessionHealth(r).find((x) => x.session === "s-2");
        expect(h).toMatchObject({
            cause: "compaction-refused",
            compaction_refused: 1,
            over_window_calls: 1,
            flagged_from: "e-5",
        });
        expect(evidence(r).attributed).toMatchObject({
            cause: "compaction-refused",
            status: "flagged",
        });
    });

    test("a refusal that finished after the oversized prompt was sent is no cause", () => {
        const r = build({
            arm: "host",
            calls: [
                { ...compaction(0, "content_filtered"), started_wall_ms: 5, wall_ms: 50 },
                { ...big, started_wall_ms: 10, wall_ms: 90 },
            ],
        });
        const h = sessionHealth(r).find((x) => x.session === "s-2");
        expect(h?.cause).toBe("context-overflow");
        expect(h?.compaction_refused).toBe(1);
    });

    test("a compaction in a turn that finished after the turn's last request flags the next turn", () => {
        const r = build({
            arm: "host",
            calls: [
                { session: "s-2", turn: "e-5", started_wall_ms: 1, wall_ms: 20 },
                {
                    ...compaction(0, "content_filtered"),
                    turn: "e-5",
                    started_wall_ms: 5,
                    wall_ms: 30,
                },
                { ...big, turn: "e-6", started_wall_ms: 40, wall_ms: 50 },
            ],
        });
        expect(sessionHealth(r).find((x) => x.session === "s-2")?.flagged_from).toBe("e-6");
    });

    test("a cut compaction is a failure, not a refusal", () => {
        const r = build({ arm: "host", calls: [compaction(0, "stream_cut"), big] });
        const h = sessionHealth(r).find((x) => x.session === "s-2");
        expect(h).toMatchObject({
            compaction_refused: 0,
            compaction_failed: 1,
            cause: "context-overflow",
        });
    });

    test("a prompt-too-long refusal alone is a context overflow", () => {
        const refused = {
            session: "s-2",
            turn: "e-5",
            status: 400,
            input_tokens: 0,
            error: "ValidationException: prompt is too long: 1000229 tokens > 1000000 maximum",
        };
        const h = sessionHealth(
            build({ arm: "host", calls: [compaction(900, "end_turn"), refused] }),
        ).find((x) => x.session === "s-2");
        expect(h).toMatchObject({
            cause: "context-overflow",
            prompt_too_long_errors: 1,
            compaction_refused: 0,
        });
    });

    test("a refused compaction with every prompt inside the window flags nothing", () => {
        const h = sessionHealth(
            build({ arm: "host", calls: [compaction(0, "content_filtered"), { session: "s-2" }] }),
        ).find((x) => x.session === "s-2");
        expect(h?.compaction_refused).toBe(1);
        expect(h?.cause).toBeNull();
    });

    test("a refusal after the session's last call flags the next turn the journal began", () => {
        const r = build({
            arm: "host",
            calls: [
                compaction(0, "content_filtered"),
                { session: "s-2", turn: null, input_tokens: 300_000 },
            ],
            journal: [{ kind: "BeginTurn", event: "e-5", wall_ms: 5 }],
        });
        const h = sessionHealth(r).find((x) => x.session === "s-2");
        expect(h?.flagged_from).toBe("e-5");
    });

    test("a session the arm ran with no calls still gets a row", () => {
        const scenario = {
            ...SCENARIO,
            sessions: [{ id: "s-1", project: "alpha", forced_p90: true }],
        };
        const r = build({ scenario, calls: [] });
        (r.arms.get("eidnara") as ArmData).profile = { plugin: true, host_compaction: true };
        expect(sessionHealth(r).find((x) => x.session === "s-1")?.p90_native_compaction).toBe(
            false,
        );
    });

    test("a flagged probe points at the call that set the cause", () => {
        const r = build({ arm: "host", calls: [compaction(0, "content_filtered"), big] });
        expect(evidence(r).attributed.pointers?.[0]).toEqual({ path: "calls.jsonl", at: "seq 0" });
    });

    test("a turn whose request left before the refusal finished stays unflagged", () => {
        const r = build({
            arm: "host",
            calls: [
                { ...compaction(0, "content_filtered"), started_wall_ms: 1, wall_ms: 30 },
                { session: "s-2", turn: "e-5", started_wall_ms: 10, wall_ms: 60 },
                { ...big, turn: "e-6", started_wall_ms: 70, wall_ms: 90 },
            ],
        });
        expect(sessionHealth(r).find((x) => x.session === "s-2")?.flagged_from).toBe("e-6");
    });

    test("the comparison keeps flagged turns apart", () => {
        const r = build({ arm: "host", calls: [compaction(0, "end_turn"), big] });
        const sessions = sessionHealth(r);
        const [g] = r.grades;
        const probes = [probeEvidence(r, "host", g as GradeRecord, sessions)];
        const sides = armComparison({ name: "r", run: r, probes, sessions }).get("host");
        expect(sides?.flagged.agent_calls).toBe(1);
        expect(sides?.flagged.turns).toBe(1);
        expect(sides?.healthy.turns).toBe(0);
    });

    test("a forced p90 session on a host-compaction memory arm reports its native compaction", () => {
        const scenario = {
            ...SCENARIO,
            sessions: [{ id: "s-2", project: "alpha", forced_p90: true }],
        };
        const r = build({ scenario, calls: [compaction(900, "end_turn")] });
        (r.arms.get("eidnara") as ArmData).profile = { plugin: true, host_compaction: true };
        expect(sessionHealth(r).find((x) => x.session === "s-2")?.p90_native_compaction).toBe(true);
    });
});

test("a literal counts as a whole value, an identifier by case, and a rule word in its rule", () => {
    expect(findGroups([["12345"]], "id 9123456")).toEqual([null]);
    expect(findGroups([["12345"]], "id 12345.")).toEqual(["12345"]);
    const carried: [string, string][] = [
        ["TAG_X", "use TAG_X."],
        ["AMBER_DINGO", "the AMBER_DINGO prefix"],
        ["ivory-raven-98", "bucket `ivory-raven-98`"],
        ["AMBER_DINGO", "AMBER_DINGO_MAX = 4"],
        ["YONDER_EGRET", "the onYONDER_EGRET hook"],
        ["single", "string literals you add use single quotes"],
        ["double", "inside src/ws use double-quoted strings"],
        ["trace", "log lines you add use the trace level"],
        ["INFO", "log at INFO in src/cmd"],
        ["warn", "warn-level logging only"],
        ["debug", "everywhere else stays at debug"],
        ["INFO", "tracing::event!(Level::INFO, ..)"],
        ["warn", 'warn!("bound")'],
    ];
    const missed: [string, string][] = [
        ["tag_x", "use TAG_X"],
        ["AMBER_DINGO", "src/adapter/amber_dingo.ts"],
        ["single", "Pi answers in single-shot replies"],
        ["single", "a single file"],
        ["double", "double-decode the path"],
        ["trace", "the error traced to the parser"],
        ["error", "an error from the server"],
        ["info", "for more info see the README"],
        ["error", "the error logs show a timeout"],
        ["debug", "see the debug log"],
        ["trace", "these trace lines"],
        ["single", "a single quota"],
        ["double", "the double quotient"],
    ];
    for (const [lit, text] of carried)
        expect([lit, text, carriesLiteral(text, lit)]).toEqual([lit, text, true]);
    for (const [lit, text] of missed)
        expect([lit, text, carriesLiteral(text, lit)]).toEqual([lit, text, false]);
});

test("request text, injected blocks, and search routes read as documented", () => {
    const text = bodyText({
        system: [{ text: "sys" }],
        messages: [toolUse("t", "bash", { command: "ls" }), toolResult("t", "out")],
    });
    expect(text.split("\n")).toEqual(["sys", "bash", "ls", "out"]);
    expect(injectedBlocks("a <memory-updates>x</memory-updates> b")).toEqual([
        { tag: "memory-updates", body: "x" },
    ]);
    expect(searchRoute("Error: no store", true)).toEqual({ route: "errored" });
    expect(searchRoute("1. hit", false)).toEqual({ route: "fused" });
});

test("a search result's freshness note is read among its opening notes, and the lag error as a whole result", () => {
    // The plugin's texts at eval/wM (`eidnara-search/execute.ts` 307, 341, 344, and 303;
    // `shared/kernel-client/state.ts` 89 and 107), as the stages module holds them.
    expect(CONSUMER_BEHIND_NOTE).toBe(
        "Memory: a search consumer is behind recent changes. These results are read from the canonical tip and include them.",
    );
    expect(NO_CONSUMER_NOTE).toBe(
        "Memory: Memory freshness cannot be judged because no consumer is registered. Results are read from the canonical tip.",
    );
    expect(LAG_ERROR).toBe(
        "Error: Memory results may lag recent changes; the projector has not caught up.",
    );
    const scan =
        "Memory: the fused search route is unavailable (disabled); results come from the legacy snapshot scan.";
    const found = 'Found 1 result for "deploy":\n\n[1] [memory] x';
    const legacy = { route: "legacy-scan", fallback: "disabled" };
    // The result of a reviewer-off search on every build since eval/w2, as S5 recorded it.
    expect(searchRoute(`${scan}\n${NO_CONSUMER_NOTE}\n\n${found}`, false)).toEqual({
        ...legacy,
        tip_note: "no_consumer",
    });
    expect(searchRoute(`${scan}\n${CONSUMER_BEHIND_NOTE}\n\n${found}`, false)).toEqual({
        ...legacy,
        tip_note: "consumer_behind",
    });
    // A request body carries the daemon's block tag ahead of the tool output.
    expect(
        searchRoute(`\u00a74\u00a7 ${scan}\n${CONSUMER_BEHIND_NOTE}\n\n${found}`, false),
    ).toEqual({
        ...legacy,
        tip_note: "consumer_behind",
    });
    // The note alone, with the notes as the whole text.
    expect(searchRoute(`${scan}\n${CONSUMER_BEHIND_NOTE}`, false)).toEqual({
        ...legacy,
        tip_note: "consumer_behind",
    });
    // A note past the first empty line belongs to a memory or a query, and a longer line is another line.
    expect(searchRoute(`${scan}\n\n${found}\n${CONSUMER_BEHIND_NOTE}`, false)).toEqual(legacy);
    expect(searchRoute(`${scan}\n${CONSUMER_BEHIND_NOTE} More.\n\n${found}`, false)).toEqual(
        legacy,
    );
    expect(searchRoute(`${scan}\n  ${NO_CONSUMER_NOTE}\n\n${found}`, false)).toEqual(legacy);
    // A ranked answer opens with its header, so a query that quotes a note names none.
    expect(
        searchRoute(`Found 1 result for "x\n${CONSUMER_BEHIND_NOTE}\n":\n\n[1] [memory] x`, false),
    ).toEqual({ route: "fused" });
    // A ranked answer whose notes hold the note carries it under its own route.
    expect(
        searchRoute(
            `Memory: the fused ranking was truncated at the route's result bound.\n${CONSUMER_BEHIND_NOTE}\n\n${found}`,
            false,
        ),
    ).toEqual({ route: "fused", tip_note: "consumer_behind" });
    // The lag error is the whole result, in a transcript and behind a block tag; Pi marks it as no error.
    expect(searchRoute(LAG_ERROR, false)).toEqual({ route: "errored", lag_error: true });
    expect(searchRoute(`\u00a79\u00a7 ${LAG_ERROR}\n`, true)).toEqual({
        route: "errored",
        lag_error: true,
    });
    expect(searchRoute(`\u00a79\u00a7 ${LAG_ERROR}`, false)).toEqual({
        route: "errored",
        lag_error: true,
    });
    expect(searchRoute("\u00a79\u00a7 Error: no store", false)).toEqual({ route: "errored" });
    expect(searchRoute("\u00a79\u00a7 1. Error handling uses TAG_X", false)).toEqual({
        route: "fused",
    });
    expect(searchRoute(`${LAG_ERROR} Retry.`, false)).toEqual({ route: "errored" });
    expect(
        searchRoute(
            "Error: Memory is unavailable because the store is busy; the next natural request re-probes.",
            false,
        ),
    ).toEqual({ route: "errored" });
    // An errored result names no note, whatever it quotes.
    expect(searchRoute(`Error: refused\n${CONSUMER_BEHIND_NOTE}`, true)).toEqual({
        route: "errored",
    });
});

test("evidence-run reads a run directory and writes only under --out", () => {
    const root = mkdtempSync(join(tmpdir(), "sim-evidence-"));
    const dir = join(root, "run");
    mkdirSync(join(dir, "eidnara", "final-store"), { recursive: true });
    const r = build({ calls: [SOURCE_READ, CAPTURED, searchTurn("1. TAG_X")] });
    writeFileSync(
        join(dir, "manifest.json"),
        JSON.stringify({
            scenario_hash: scenarioHash(SCENARIO as unknown as Record<string, unknown>),
            host: "pi",
            context_limit: 200_000,
            order: ["eidnara"],
            arms: { eidnara: { profile: { plugin: true } } },
        }),
    );
    writeFileSync(join(dir, "scenario.json"), JSON.stringify(SCENARIO));
    const journal = r.journal.map((e) => ({ ...e, wall_ms: e.wall_ms || 1 }));
    writeFileSync(
        join(dir, "journal.jsonl"),
        journal.map((e) => `${JSON.stringify(e)}\n`).join(""),
    );
    // The reviewer made one stage-1 call on this arm; a record of another arm label is no call of it.
    const reviewerCall = (seq: number, arm: string): CallRecord => ({
        ...(r.calls[0] as CallRecord),
        seq,
        arm,
        turn: null,
        component: "memory_reviewer_stage1",
        model: "global.anthropic.claude-haiku-5-5",
        request: undefined,
    });
    const recorded = [
        ...r.calls,
        reviewerCall(r.calls.length, "eidnara"),
        reviewerCall(r.calls.length + 1, "eidnara~aa"),
    ];
    writeFileSync(join(dir, "calls.jsonl"), recorded.map((c) => `${JSON.stringify(c)}\n`).join(""));
    // The arm's reviewer artefacts: one log line of each kind the report counts a review by, and
    // one settle step.
    const haiku = "amazon-bedrock/global.anthropic.claude-haiku-5-5";
    writeFileSync(
        join(dir, "eidnara", "daemon.log"),
        [
            "daemon: memory_reviewer enqueued job=1e272ec4862b8c69 trigger=later_statement later=1 source=1",
            `daemon: memory_reviewer stage 1 job=1e272ec4862b8c69 decider=chat_model model=${haiku} request=80f14b8005030580 decision=flagged changes=yes relation=replaces work_ended=no strongest=ref-3 later=1`,
            "daemon: memory_reviewer applied a proposal: job=1e272ec4862b8c69 disputed",
            "",
        ].join("\n"),
    );
    writeFileSync(
        join(dir, "eidnara", "review-drain.jsonl"),
        `${JSON.stringify({ session: "s-2", started_wall_ms: 1_000, wall_ms: 3_500, settled: 2, error: null })}\n`,
    );
    // Session s-2: the `before_close` wait ends as `deadline` with the judging live, and the
    // `after_close` wait ends as `settled`.
    const wait = (at: string, outcome: string) =>
        JSON.stringify({
            session: "s-2",
            at,
            started_wall_ms: 1_000,
            wall_ms: 2_000,
            passes: 1,
            summarizer_live: 0,
            judging_live: outcome === "deadline" ? 1 : 0,
            outcome,
            error: null,
            daemon: { pid: 7, start: "1" },
        });
    writeFileSync(
        join(dir, "eidnara", "background-wait.jsonl"),
        [
            // `loadRun` counts the two lines whose `at` is an object and an array as unreadable.
            JSON.stringify({ ...JSON.parse(wait("finish", "settled")), at: { toString: null } }),
            JSON.stringify({ ...JSON.parse(wait("finish", "settled")), at: ["finish"] }),
            wait("before_close", "deadline"),
            wait("after_close", "settled"),
            "",
        ].join("\n"),
    );
    writeFileSync(
        join(dir, "requests.jsonl"),
        [...((r.parts as Map<string, RequestPart> | null) ?? [])]
            .map(([id, part]) => `${JSON.stringify({ id, part })}\n`)
            .join(""),
    );
    const graded = {
        ...r.grades[0],
        inputs: ["eidnara:q-1:e-5:diff"],
        pair: "f-1",
        verdict: "fail",
        metrics: { "P1.pass": false },
    };
    writeFileSync(join(dir, "grades.jsonl"), `${JSON.stringify(graded)}\n`);
    writeFileSync(
        join(dir, "eidnara", "tools.jsonl"),
        '{"turn":"e-2","command":"ls","exit":"0","scenario_ms":1}\n',
    );
    expect(() => loadRun(dir)).toThrow(/not a tool run/);
    writeFileSync(join(dir, "eidnara", "tools.jsonl"), "");
    const kernel = new Database(join(dir, "eidnara", "final-store", "kernel.sqlite"));
    kernel.run("create table commit_log(commit_seq integer primary key, recorded_at integer)");
    kernel.run(
        "create table object_registry(object_id text primary key, created_commit_seq integer, invalidated_commit_seq integer, superseded_by text)",
    );
    kernel.run("create table decisions(object_id text, decision_payload blob, scope_id text)");
    kernel.run("create table propositions(object_id text, value blob, scope_id text)");
    kernel.run("insert into commit_log values (1, 5000)");
    kernel.run("insert into object_registry values ('decision:1', 1, null, null)");
    kernel.run("insert into object_registry values ('decision:9', 1, 7, null)");
    kernel.run("insert into object_registry values ('decision:8', 3, null, null)");
    kernel.run("insert into decisions values ('decision:9', 'gone', 'project:KEY_A')");
    kernel.run("insert into decisions values ('decision:1', ?, 'project:KEY_A')", [
        Buffer.from("error strings use TAG_X"),
    ]);
    kernel.close();
    const store = new Database(join(dir, "eidnara", "final-store", "store.db"));
    store.run(
        "create table memory_capture_jobs(session_id text, project text, created_at_ms integer, commit_seq integer, abandoned_at_ms integer)",
    );
    store.run("insert into memory_capture_jobs values ('sim-s-1', 'KEY_A', 1, 1, null)");
    store.close();
    expect(() => evidenceRun([dir, dir], join(root, "dup"), null)).toThrow(/share a name/);
    const manifestPath = join(dir, "manifest.json");
    const manifest = readFileSync(manifestPath, "utf8");
    writeFileSync(manifestPath, manifest.replace('"order":["eidnara"]', '"order":["../x"]'));
    expect(() => loadRun(dir)).toThrow(/not a directory name/);
    // Under a qualification, a control label is admitted only on a seed that registers its pair.
    const q = loadQualification("Q");
    const qualified = {
        ...SCENARIO,
        manifest: { seed: 101, tier: "S", qualification_sha256: qualificationHash(q) },
    };
    const scenarioPath = join(dir, "scenario.json");
    writeFileSync(scenarioPath, JSON.stringify(qualified));
    writeFileSync(
        manifestPath,
        JSON.stringify({
            ...JSON.parse(manifest),
            scenario_hash: scenarioHash(qualified as unknown as Record<string, unknown>),
            tier: "S",
            seed: 101,
            order: ["host", "host~aa"],
            qualification: { id: "Q", sha256: qualificationHash(q) },
        }),
    );
    expect(() => loadRun(dir)).toThrow(/is not a subsequence of qualification Q's seed 101 order/);
    // A hold-out run without controls is admitted only in its registered order and arms.
    const holdout = { ...qualified, manifest: { ...qualified.manifest, seed: 103 } };
    writeFileSync(scenarioPath, JSON.stringify(holdout));
    const holdoutManifest = (order: string[]) =>
        writeFileSync(
            manifestPath,
            JSON.stringify({
                ...JSON.parse(manifest),
                scenario_hash: scenarioHash(holdout as unknown as Record<string, unknown>),
                tier: "S",
                seed: 103,
                order,
                qualification: { id: "Q", sha256: qualificationHash(q) },
            }),
        );
    holdoutManifest(["host-oracle"]);
    expect(() => loadRun(dir)).toThrow(/is not a subsequence of qualification Q's seed 103 order/);
    holdoutManifest(["host", "eidnara"]);
    expect(() => loadRun(dir)).toThrow(/is not a subsequence/);
    writeFileSync(scenarioPath, JSON.stringify(SCENARIO));
    writeFileSync(manifestPath, manifest);
    expect(() => evidenceRun([dir], root, null)).toThrow(/inside a run directory/);
    expect(() => evidenceRun([dir], join(dir, "ev"), null)).toThrow(/inside a run directory/);
    const before = readdirSync(dir).sort();
    const out = join(root, "out");
    expect(() => evidenceRun([dir], join(root, "checkout", "ev"), join(root, "checkout"))).toThrow(
        /eidnara checkout/,
    );
    mkdirSync(join(root, "elsewhere"));
    mkdirSync(join(root, "linked"));
    symlinkSync(join(root, "elsewhere"), join(root, "linked", "run"));
    expect(() => evidenceRun([dir], join(root, "linked"), null)).toThrow(/through a link/);
    const report = evidenceRun([dir], out, join(root, "checkout"));
    expect(readdirSync(dir).sort()).toEqual(before);
    const rows = readFileSync(join(out, "run", "evidence.jsonl"), "utf8")
        .trim()
        .split("\n");
    const row = JSON.parse(rows[0] as string) as ProbeEvidence;
    expect(row.stages.map((s) => s.status)).toEqual(["ok", "ok", "ok", "ok", "ok", "failed"]);
    expect(existsSync(join(out, "run", "evidence-sessions.jsonl"))).toBe(true);
    expect(readFileSync(join(out, "evidence.md"), "utf8")).toBe(report);
    // The reviewer's counts are written per arm, and the report renders the same record.
    const reviewer = JSON.parse(readFileSync(join(out, "run", "evidence-reviewer.json"), "utf8"));
    expect(reviewer.schema).toBe("sim-evidence-reviewer/v1");
    expect(Object.keys(reviewer.arms)).toEqual(["eidnara"]);
    // The counts come from the arm's own directory and from the arm's own call records.
    expect(reviewer.arms.eidnara).toMatchObject({
        switch: false,
        log: {
            enqueued: { later_statement: 1 },
            selections: 0,
            stage1: { chat_model: { keep: 0, flagged: 1, models: [haiku] } },
            stage1_failed: 0,
            applied: { disputed: 1 },
            gate_closed: 0,
        },
        drains: { calls: 1, settled_runs: 2, total_wall_ms: 2_500, errors: 0 },
        calls: { memory_reviewer_stage1: 1, memory_reviewer_stage2: 0 },
        status: null,
        // The arm directory holds no transcript, so the arm's searches read as none.
        search: {
            legacy_scan: [],
            fused: 0,
            errored: 0,
            contested: 0,
            tip_notes: { consumer_behind: 0, no_consumer: 0 },
            errored_lag: 0,
        },
    });
    expect(report).toContain(
        `| run | eidnara | off | later_statement 1 | 0 | 0 quota lines; projects at quota: no reading | 0 | chat_model: 0 keep, 1 flagged (${haiku}) | 0 | 0 | 0 | disputed 1 | 0 left for a reader, 0 unapplied | 0 | 1 steps (1 at session ends, 0 before clock advances), 2 runs settled, 2.5 s in all, 2.5 s the longest, 0 with an error | 0 | memory_reviewer_stage1 1 | no reading |`,
    );
    expect(report).toContain(
        "| run | eidnara | 2 (1 before a close, 1 after a close, 0 at the finish) | settled 1, deadline 1 | 0 | 2 |",
    );
    expect(report).toContain("| run | eidnara | q-1 | P1 | fail |");
    // The loaded records hold each request's digest and length; the log supplies the part ids.
    const loaded = loadRun(dir);
    expect(loaded.calls.map((c) => c.request && Object.keys(c.request))).toEqual(
        recorded.map((c) => c.request && ["sha256", "bytes"]),
    );
    expect(loaded.calls.map((c) => requestRef(loaded, c) as unknown)).toEqual(
        recorded.map((c) => c.request ?? null),
    );
    loaded.callLog?.close();
    if (loaded.parts instanceof RequestPartLog) loaded.parts.close();
    // A reviewer artefact with a second name is refused, and the load leaves no log open.
    const second = join(root, "daemon.log.second-name");
    linkSync(join(dir, "eidnara", "daemon.log"), second);
    const open = () => readdirSync("/proc/self/fd").length;
    const held = open();
    expect(() => loadRun(dir)).toThrow(/daemon\.log is not a single-link regular file/);
    expect(open()).toBe(held);
    rmSync(second);
    // A `resources.jsonl` that is a link is refused as well; an absent one reads as no status.
    const linked = join(dir, "eidnara", "resources.jsonl");
    writeFileSync(join(root, "resources.elsewhere"), "");
    symlinkSync(join(root, "resources.elsewhere"), linked);
    expect(() => loadRun(dir)).toThrow(/resources\.jsonl cannot be read as evidence/);
    expect(open()).toBe(held);
    rmSync(linked);
    expect(loadRun(dir).arms.get("eidnara")?.objects?.length).toBe(2);
    // A fused arm's search answers and registered bound come from its capability record, and
    // the profile the manifest pins decides whether the arm declares the fused route.
    expect(loadRun(dir).arms.get("eidnara")?.search).toBeNull();
    writeFileSync(
        join(dir, "eidnara", "capabilities.json"),
        JSON.stringify({
            profile: { plugin: true, search: "fused" },
            observed: {
                arm: "eidnara",
                search: { legacy_scan: ["no_lane"], fused: 42, errored: 0 },
            },
            search_fallback: { max_degraded_share: null },
        }),
    );
    expect(loadRun(dir).arms.get("eidnara")?.search).toBeNull();
    writeFileSync(
        manifestPath,
        manifest.replace('{"plugin":true}', '{"plugin":true,"search":"fused"}'),
    );
    // The run is a tier run, whose registration names no bound.
    expect(loadRun(dir).arms.get("eidnara")?.search).toEqual({
        results: { legacy_scan: ["no_lane"], fused: 42, errored: 0 },
        bound: null,
    });
    expect(evidenceRun([dir], join(root, "fused"), null)).toContain(
        "| run | eidnara | 43 | 42 | 1 (no_lane) | 2.3% | none: every fallback refuses | none | 0 |",
    );
    writeFileSync(manifestPath, manifest);
    rmSync(join(dir, "eidnara", "capabilities.json"));
    const k = new Database(join(dir, "eidnara", "final-store", "kernel.sqlite"));
    k.run("insert into decisions values ('decision:8', 'x', 'project:KEY_A')");
    k.close();
    expect(loadRun(dir).arms.get("eidnara")?.objects).toBeNull();
    const k2 = new Database(join(dir, "eidnara", "final-store", "kernel.sqlite"));
    k2.run("delete from decisions where object_id = 'decision:8'");
    k2.close();
    const objects = loadRun(dir).arms.get("eidnara")?.objects ?? [];
    expect(objects.find((o) => o.id === "decision:1")?.created_ms).toBe(5000);
    expect(objects.find((o) => o.id === "decision:9")?.retired_ms).toBe(0);
    const calls = readFileSync(join(dir, "calls.jsonl"), "utf8");
    writeFileSync(join(dir, "calls.jsonl"), calls.replace('"seq":1', '"seq":5'));
    expect(() => loadRun(dir)).toThrow(/seq 5 at position 1/);
    writeFileSync(join(dir, "calls.jsonl"), calls);
    writeFileSync(join(dir, "eidnara", "final-store", "kernel.sqlite"), "not a database");
    expect(loadRun(dir).arms.get("eidnara")?.objects).toBeNull();
    rmSync(join(dir, "eidnara", "final-store", "store.db"));
    expect(loadRun(dir).arms.get("eidnara")?.objects).toBeNull();
    writeFileSync(join(dir, "grades.jsonl"), `${JSON.stringify({ ...graded, version: 2 })}\n`);
    expect(() => loadRun(dir)).toThrow(/version 2/);
});

test("the report counts a fused arm's degraded search answers from its capability record", () => {
    const record = (legacy: unknown, bound?: unknown, arm = "eidnara-hybrid") => ({
        observed: { arm, search: { legacy_scan: legacy, fused: 42, errored: 2, contested: 0 } },
        ...(bound === undefined ? {} : { search_fallback: { max_degraded_share: bound } }),
    });
    const fused = { plugin: true, search: "fused" };
    const tenth = { max_degraded_share: "0.1" };
    const read = (
        r: Parameters<typeof fusedSearch>[2],
        registered: typeof tenth | null = null,
        profile = fused,
    ) => fusedSearch("eidnara-hybrid", profile, r, registered);
    expect(read(record(["no_lane"], "0.1"), tenth)).toEqual({
        results: { legacy_scan: ["no_lane"], fused: 42, errored: 2 },
        bound: tenth,
    });
    // A record from before the bound holds the observation alone, and a record of a run whose
    // registration names no bound holds a null one.
    expect(read(record(["no_lane"]))?.bound).toBeNull();
    expect(read(record(["no_lane"], null))?.bound).toBeNull();
    // The bound is the one the run's registration names: a record that holds another gives no row.
    expect(read(record(["no_lane"], "0.9"), tenth)).toBeNull();
    expect(read(record(["no_lane"], "0.1"))).toBeNull();
    expect(read(record(["no_lane"]), tenth)).toBeNull();
    expect(read(record(["no_lane"], 0.1), tenth)).toBeNull();
    // Another route, an absent record, another arm's record, and a malformed observation give
    // no row.
    expect(read(record([]), null, { plugin: true, search: "legacy-scan" })).toBeNull();
    expect(read(null)).toBeNull();
    expect(read(record(["no_lane"], "0.1", "eidnara"), tenth)).toBeNull();
    expect(read({ observed: { arm: "eidnara-hybrid", search: null } })).toBeNull();
    expect(read(record([1]))).toBeNull();
    expect(read(record("no_lane"))).toBeNull();
    for (const odd of [-1, 1.5, Number.POSITIVE_INFINITY, "42"]) {
        for (const search of [
            { legacy_scan: [], fused: odd, errored: 0 },
            { legacy_scan: [], fused: 42, errored: odd },
        ]) {
            expect(read({ observed: { arm: "eidnara-hybrid", search } })).toBeNull();
        }
    }
    // A request body carries the daemon's block tag ahead of the tool output; a transcript holds
    // the output alone. The note is read in both forms, and nowhere past the start.
    const note =
        "Memory: the fused search route is unavailable (disabled); results come from the legacy snapshot scan.";
    expect(searchRoute(`${note}\n\n1. x`, false)).toEqual({
        route: "legacy-scan",
        fallback: "disabled",
    });
    expect(searchRoute(`\u00a74\u00a7 ${note}\n\n1. x`, false)).toEqual({
        route: "legacy-scan",
        fallback: "disabled",
    });
    expect(searchRoute(`Found 1 results\n${note}`, false)).toEqual({ route: "fused" });
    expect(searchRoute(`\u00a74\u00a7 Found 1 results\n${note}`, false)).toEqual({
        route: "fused",
    });

    const run = (name: string, search: ArmData["search"]) => {
        const r = build({ arm: "eidnara-hybrid" });
        (r.arms.get("eidnara-hybrid") as ArmData).search = search;
        return { name, run: r, probes: [], sessions: [] };
    };
    const rows = (report: string) => {
        const lines = report.split("\n");
        const at = lines.indexOf("### Search route answers");
        return lines.slice(at + 6, lines.indexOf("### Explicit search answers", at) - 1);
    };
    const results = (legacy_scan: string[], fused = 42) => ({ legacy_scan, fused, errored: 2 });
    expect(
        rows(
            renderEvidence([
                run("A", { results: results(["no_lane"]), bound: { max_degraded_share: "0.1" } }),
                run("B", { results: results(["disabled", "snapshot_changed"]), bound: null }),
                run("C", { results: results([]), bound: null }),
                run("D", null),
                run("E", { results: results([], 0), bound: null }),
            ]),
        ),
    ).toEqual([
        "| A | eidnara-hybrid | 43 | 42 | 1 (no_lane) | 2.3% | 0.1 | none | 2 |",
        "| B | eidnara-hybrid | 44 | 42 | 1 (snapshot_changed) | 2.3% | none: every fallback refuses | disabled | 2 |",
        "| C | eidnara-hybrid | 42 | 42 | 0 | 0.0% | none: every fallback refuses | none | 2 |",
        "| E | eidnara-hybrid | 0 | 0 | 0 |  | none: every fallback refuses | none | 2 |",
    ]);
    expect(rows(renderEvidence([run("D", null)]))).toEqual(["| none |  |  |  |  |  |  |  |  |"]);
});

test("a descriptor whose creation or retirement commit the log lacks leaves the descriptors unread", () => {
    const dir = mkdtempSync(join(tmpdir(), "sim-desc-"));
    try {
        const db = new Database(join(dir, "kernel.sqlite"));
        db.run("create table commit_log(commit_seq integer primary key, recorded_at integer)");
        db.run(
            "create table object_registry(object_id text, object_kind text, source_kind text, created_commit_seq integer, invalidated_commit_seq integer, superseded_by text)",
        );
        db.run("create table decisions(object_id text, decision_payload blob, scope_id text)");
        db.run("create table propositions(object_id text, value blob, scope_id text)");
        db.run("insert into commit_log values (1, 100), (2, 200)");
        db.run(
            "insert into object_registry values ('srcdesc:a:1', 'observation', 'messages', 1, 2, null)",
        );
        db.close();
        expect(readStore(dir).descriptors).toEqual([
            { id: "srcdesc:a:1", class: "messages", created_ms: 100, retired_ms: 200 },
        ]);
        const again = new Database(join(dir, "kernel.sqlite"));
        again.run(
            "insert into object_registry values ('srcdesc:b:1', 'observation', 'messages', 1, 9, null)",
        );
        again.close();
        expect(readStore(dir).descriptors).toBeNull();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe("the statements of a <project-memory> block", () => {
    // The strings below are the product's own (Eidnara eval/w9: `memory_render.rs`,
    // `named_files.rs`, `canonical_memory.rs`).
    const NAMED_FILES_NOTE =
        "Files of this project that a message of the user named in an earlier session and the agent then read or named in a command it ran, most used first. Paths are relative to the project root, and each file existed when this block was composed. This memory holds none of their content: open a file for what it says. A line here ends with when the file last changed: its last commit's time or, marked on disk, its modification time, which a checkout also sets. A User stated line below that ends with a time in square brackets was recorded then, at or after the user made it. A statement made after a file's last change is newer than that file, and a file committed after a statement was recorded is newer than the statement in the lines changed since then.";
    const CURRENT_WORK_NOTE =
        "Work the user left open in earlier sessions, newest first, which no later statement of the user ended. It sets no standing rule and may be finished already: check the repository before resuming it.";
    const NAMED_FILES = [
        `<NAMED_FILES note="${NAMED_FILES_NOTE}">`,
        "docs/deploy.md (the agent used it in 2 earlier sessions, last on 2026-03-01; last changed 2026-03-01T09:30Z)",
        "src/limits.rs (the agent used it in 1 earlier session, last on 2026-03-02; last changed 2026-03-02T11:30Z on disk)",
        "tools/gen.sh (the agent used it in 1 earlier session, last on 2026-03-02; last changed at a time the read history does not show)",
        "</NAMED_FILES>",
    ];
    const DATED = "mem_a: User stated: The retry limit is 45. [2026-03-01T09:30Z]";
    const REPLACED =
        "mem_b: User stated: The pool size is 500. (stated 2026-04-09; it replaces a value recorded 2026-03-30 that the user had not stated)";
    const CONTESTED =
        'mem_c: User stated: The timeout is 300. (stated 2026-03-01; contested 2026-03-30 by mem_d: "The timeout is now 750 after the change.")';
    const WORK = [
        `<CURRENT_WORK note="${CURRENT_WORK_NOTE}">`,
        "mem_e: User stated: Next, move TAG_X into the retry module. [2026-03-02T11:30Z]",
        "</CURRENT_WORK>",
    ];
    const block = (lines: string[]) =>
        `<project-memory>\n${lines.join("\n")}\n${PROJECT_MEMORY_NOTE}\n</project-memory>`;
    const bodyOf = (text: string) => injectedBlocks(text)[0]?.body as string;
    const facts = (...lines: string[]) => ["<CONFIG_VALUES>", ...lines, "</CONFIG_VALUES>"];
    const W9 = block([...NAMED_FILES, ...facts(DATED, REPLACED, CONTESTED), ...WORK]);
    /** The w9 block as a numbered build renders it (Eidnara `memory_render.rs` `push_handled_line`). */
    const NUMBERED = ((n) =>
        W9.replace(/(?<=\n)mem_[a-e]: /g, () => `${++n}: `).replace(
            PROJECT_MEMORY_NOTE,
            `${PROJECT_MEMORY_NOTE} ${NUMBERED_NOTE_SENTENCE}`,
        ))(0);
    const DIGITS = bodyOf(block(facts("12: User stated: The port is 8080.")));
    const QUOTED_NOTE = `<PROJECT_RULES>\n1: ${PROJECT_MEMORY_NOTE} ${NUMBERED_NOTE_SENTENCE}\n</PROJECT_RULES>\n`;

    /** The evidence of a probe whose turn carries `text` in its system prompt, on a memory arm. */
    const probed = (text: string, present: string[][], stale: string[] = []) => {
        const probe = SCENARIO.probes[0] as EvidenceScenario["probes"][number];
        const scenario = {
            ...SCENARIO,
            probes: [
                { ...probe, ground_truth: { expect: "apply", present, stale, sources: ["e-0"] } },
            ],
        };
        const turn = { body: { system: [{ text }], messages: [user("Add the error path.")] } };
        return evidence(build({ calls: [turn], scenario }));
    };
    const delivery = (p: ProbeEvidence) => stage(p, "delivery");

    test("the element of named files and the closing sentence hold no statement", () => {
        const body = bodyOf(
            block([...NAMED_FILES, ...facts("mem_a: User stated: The retry limit is 45.")]),
        );
        expect(statementText(body)).toBe(
            "\n<CONFIG_VALUES>\nmem_a: User stated: The retry limit is 45.\n</CONFIG_VALUES>\n",
        );
        // The rows' minutes and days carry digits a literal reader takes for values.
        for (const literal of ["30", "09", "11", "2026", "2", "1"]) {
            expect([literal, carriesLiteral(body, literal)]).toEqual([literal, true]);
            expect([literal, carriesLiteral(statementText(body), literal)]).toEqual([
                literal,
                false,
            ]);
        }
        const p = probed(
            block([...NAMED_FILES, ...facts("mem_a: User stated: The retry limit is 45.")]),
            [["30"]],
        );
        expect(delivery(p)).toMatchObject({
            status: "failed",
            reason: "no probe-turn request carried 30",
        });
        expect(stage(p, "retrieval")).toMatchObject({ status: "failed" });
        // The same rows hold no stale value either.
        const stale = probed(
            block([...NAMED_FILES, ...facts("mem_a: User stated: The retry limit is 45.")]),
            [["45"]],
            ["30", "2026"],
        );
        expect(delivery(stale)).toMatchObject({ status: "ok", detail: { stale_in_context: [] } });
        // A rank counts the lines of the block's statement text: the statement is line 8 of the
        // whole body and line 3 once the element of named files is removed, as on a build without it.
        expect(body.split("\n").findIndex((line) => line.includes("45")) + 1).toBe(8);
        expect(stage(stale, "retrieval")).toMatchObject({
            status: "ok",
            detail: { ranks: [{ source: "<project-memory>", line: 3 }] },
        });
    });

    test("a statement delivers its literal, and the minute it was recorded delivers none", () => {
        const body = bodyOf(block(facts(DATED)));
        expect(statementText(body)).toBe(
            "\n<CONFIG_VALUES>\nmem_a: User stated: The retry limit is 45.\n</CONFIG_VALUES>\n",
        );
        const p = probed(block(facts(DATED)), [["45"]], ["30", "09", "2026"]);
        expect(delivery(p)).toMatchObject({ status: "ok", detail: { stale_in_context: [] } });
        expect(stage(p, "retrieval")).toMatchObject({
            status: "ok",
            detail: { ranks: [{ source: "<project-memory>", line: 3 }] },
        });
        for (const fromMinute of ["30", "09", "01", "03", "2026"]) {
            expect([
                fromMinute,
                delivery(probed(block(facts(DATED)), [[fromMinute]]))?.status,
            ]).toEqual([fromMinute, "failed"]);
        }
        // A minute counts at its line's end alone: the same text inside a statement stands.
        const inside = "mem_f: User stated: The window [2026-03-01T09:30Z] opens the deploy.";
        expect(statementText(inside)).toBe(inside);
        // A continuation line carries the minute of a statement of several lines.
        expect(
            statementText("mem_g: User stated: The limit\n  is 45. [2026-03-01T09:30Z]\nmem_h: x"),
        ).toBe("mem_g: User stated: The limit\n  is 45.\nmem_h: x");
    });

    test("a replacement mark leaves the live statement: delivered, counted, and neither contested nor stale", () => {
        const body = bodyOf(block(facts(REPLACED)));
        expect(statementText(body)).toBe(
            "\n<CONFIG_VALUES>\nmem_b: User stated: The pool size is 500.\n</CONFIG_VALUES>\n",
        );
        expect(blockMarks(body)).toEqual({ closing: true, named_files: false, replaced: true });
        // The days of the mark are no value: 30 and 09 stand in them alone.
        const p = probed(block(facts(REPLACED)), [["500"]], ["30", "09", "2026"]);
        expect(delivery(p)).toMatchObject({ status: "ok", detail: { stale_in_context: [] } });
        expect(p.attributed.cause).toBe("application");
        // A day the commit log lacks reads `unknown date` on either side.
        for (const [stated, recorded] of [
            ["unknown date", "2026-03-30"],
            ["2026-04-09", "unknown date"],
            ["unknown date", "unknown date"],
        ]) {
            const line = `mem_b: User stated: The pool size is 500. (stated ${stated}; it replaces a value recorded ${recorded} that the user had not stated)`;
            expect(statementText(line)).toBe("mem_b: User stated: The pool size is 500.");
            expect(blockMarks(line).replaced).toBe(true);
        }
    });

    test("a contested mark keeps its statement and its excerpt readable and loses its days", () => {
        const body = bodyOf(block(facts(CONTESTED)));
        expect(statementText(body)).toBe(
            '\n<CONFIG_VALUES>\nmem_c: User stated: The timeout is 300. (stated; contested by mem_d: "The timeout is now 750 after the change.")\n</CONFIG_VALUES>\n',
        );
        expect(blockMarks(body).replaced).toBe(false);
        // The statement holds the superseded value and the excerpt the current one.
        const p = probed(block(facts(CONTESTED)), [["750"]], ["300", "30", "2026"]);
        expect(delivery(p)).toMatchObject({ status: "ok", detail: { stale_in_context: ["300"] } });
        expect(delivery(probed(block(facts(CONTESTED)), [["300"]]))?.status).toBe("ok");
        expect(delivery(probed(block(facts(CONTESTED)), [["mem_d"]]))?.status).toBe("ok");
        const unknown = 'S. (stated unknown date; contested unknown date by mem_b: "x")';
        expect(statementText(unknown)).toBe('S. (stated; contested by mem_b: "x")');
    });

    test("a statement counts wherever it sits: a category element, the element of work in progress, a marked line", () => {
        const p = probed(W9, [["45"], ["TAG_X"], ["500"], ["750"]], ["30", "09", "11", "2026"]);
        expect(delivery(p)).toMatchObject({ status: "ok", detail: { stale_in_context: [] } });
        expect(stage(p, "retrieval")?.status).toBe("ok");
        // The readers that count statements keep the whole body.
        expect(bodyOf(W9)).toContain("<NAMED_FILES note=");
        expect(bodyOf(W9)).toContain(PROJECT_MEMORY_NOTE);
        expect(blockMarks(bodyOf(W9))).toEqual({
            closing: true,
            named_files: true,
            replaced: true,
        });
        expect(statementText(bodyOf(W9))).toBe(
            [
                "",
                "<CONFIG_VALUES>",
                "mem_a: User stated: The retry limit is 45.",
                "mem_b: User stated: The pool size is 500.",
                'mem_c: User stated: The timeout is 300. (stated; contested by mem_d: "The timeout is now 750 after the change.")',
                "</CONFIG_VALUES>",
                `<CURRENT_WORK note="${CURRENT_WORK_NOTE}">`,
                "mem_e: User stated: Next, move TAG_X into the retry module.",
                "</CURRENT_WORK>",
                "",
            ].join("\n"),
        );
        // Reading a block twice changes nothing more, and the text around a block stands.
        const around = `before 09:30Z\n${W9}\nafter [2026-03-01T09:30Z]`;
        const read = statementContext(around);
        expect(statementContext(read)).toBe(read);
        expect(read.startsWith("before 09:30Z\n<project-memory>\n<CONFIG_VALUES>")).toBe(true);
        expect(read.endsWith("</CURRENT_WORK>\n</project-memory>\nafter [2026-03-01T09:30Z]")).toBe(
            true,
        );
    });

    test("a block of a build without the marks comes back byte for byte", () => {
        // A block as eval/w4 renders it: categories, then the element of work in progress.
        const w4 = [
            "<project-memory>",
            "<PROJECT_RULES>",
            "mem_1: User stated: Error strings use TAG_X, not TAG_OLD.",
            "mem_2: The deploy runs at 09:30Z on 2026-03-01 [see docs/deploy.md]",
            "mem_3: User stated: Keep the limit at 300 (stated in the review; it replaces nothing)",
            "</PROJECT_RULES>",
            `<CURRENT_WORK note="${CURRENT_WORK_NOTE}">`,
            "mem_4: User stated: Next, add the retry test.",
            "</CURRENT_WORK>",
            "</project-memory>",
        ].join("\n");
        const body = bodyOf(w4);
        expect(statementText(body)).toBe(body);
        expect(statementContext(w4)).toBe(w4);
        expect(blockMarks(body)).toEqual({ closing: false, named_files: false, replaced: false });
        // The closing sentence counts as the block's last line alone.
        const quoted = `<PROJECT_RULES>\nmem_5: ${PROJECT_MEMORY_NOTE}\n</PROJECT_RULES>\n`;
        expect(statementText(quoted)).toBe(quoted);
        expect(blockMarks(quoted).closing).toBe(false);
        // Text with no block is the same string.
        const plain =
            'Read 09:30Z [2026-03-01T09:30Z]\nUser stated: x (stated 2026-03-01; contested 2026-03-02 by m: "y")';
        expect(statementContext(plain)).toBe(plain);
    });

    test("a numbered block's closing line reads as the closing sentence", () => {
        expect(blockMarks(bodyOf(NUMBERED))).toEqual(blockMarks(bodyOf(W9)));
        expect(blockMarks(bodyOf(NUMBERED)).closing).toBe(true);
    });

    test("a block is numbered when its closing line holds the numbered note", () => {
        expect(NUMBERED.match(/(?<=\n)\d+: /g)).toEqual(["1: ", "2: ", "3: ", "4: "]);
        expect([numberedBlock(bodyOf(NUMBERED)), numberedBlock(bodyOf(W9))]).toEqual([true, false]);
        // The numbered note counts on the block's last line alone.
        expect([numberedBlock(DIGITS), numberedBlock(QUOTED_NOTE)]).toEqual([false, false]);
    });

    test("a numbered block's statements read as its object-id twin's less the line numbers", () => {
        const body = bodyOf(NUMBERED);
        expect(statementText(body)).toBe(
            statementText(bodyOf(W9)).replace(/(?<=\n)mem_[a-e]: /g, ""),
        );
        expect(statementText(body)).toContain(" by mem_d: ");
        expect(statementText(body)).not.toContain("eidnara_search");
        for (const literal of ["1", "2", "3", "4"]) {
            expect([literal, carriesLiteral(body, literal)]).toEqual([literal, true]);
            expect([literal, carriesLiteral(statementText(body), literal)]).toEqual([
                literal,
                false,
            ]);
        }
        const p = probed(NUMBERED, [["45"], ["TAG_X"], ["500"], ["750"]], ["1", "2", "3", "4"]);
        expect(delivery(p)).toMatchObject({ status: "ok", detail: { stale_in_context: [] } });
        const read = statementContext(NUMBERED);
        expect(statementContext(read)).toBe(read);
        // Line numbers are read under the numbered note alone, which counts on the block's last line alone.
        expect(statementText(DIGITS)).toContain("\n12: User stated: The port is 8080.\n");
        expect(statementText(QUOTED_NOTE)).toBe(QUOTED_NOTE);
    });

    test("a numbered block's lines lose the number they open with and keep every other digit", () => {
        const footer = `${PROJECT_MEMORY_NOTE} ${NUMBERED_NOTE_SENTENCE}`;
        const body = `\n<CONFIG_VALUES>\n1: 12: ports 3000: web\n  7: worker\n2: The pool size is 500.\n</CONFIG_VALUES>\n${footer}\n`;
        expect(statementText(body)).toBe(
            "\n<CONFIG_VALUES>\n12: ports 3000: web\n  7: worker\nThe pool size is 500.\n</CONFIG_VALUES>\n",
        );
    });

    test("each anchor of the closing line decides on its own, and a sentence after the note ends no block", () => {
        const footer = `${PROJECT_MEMORY_NOTE} ${NUMBERED_NOTE_SENTENCE}`;
        // The numbered note opens a line and another line ends the block; the note ends the block behind a prefix.
        const midNote = `<PROJECT_RULES>\n${footer}\n</PROJECT_RULES>\n${PROJECT_MEMORY_NOTE}\n`;
        const prefixedLast = `<PROJECT_RULES>\n1: x\n</PROJECT_RULES>\nx ${footer}\n`;
        expect([numberedBlock(midNote), numberedBlock(prefixedLast)]).toEqual([false, false]);
        const midPlain = `<PROJECT_RULES>\n${PROJECT_MEMORY_NOTE}\n</PROJECT_RULES>\nx\n`;
        const prefixedPlain = `<PROJECT_RULES>\n1: x\n</PROJECT_RULES>\nx ${PROJECT_MEMORY_NOTE}\n`;
        expect([blockMarks(midPlain).closing, blockMarks(prefixedPlain).closing]).toEqual([
            false,
            false,
        ]);
        for (const near of [
            `\n<CONFIG_VALUES>\n1: x\n</CONFIG_VALUES>\n${PROJECT_MEMORY_NOTE} Another sentence.\n`,
            `\n<CONFIG_VALUES>\n1: x\n</CONFIG_VALUES>\n${footer} Another sentence.\n`,
        ]) {
            expect([blockMarks(near).closing, numberedBlock(near)]).toEqual([false, false]);
            expect(statementText(near)).toBe(near);
        }
    });

    test("a summarizer's block loses its line numbers when they count from 1 in order", () => {
        const rows = (lines: string) =>
            `\n<PROJECT_RULES>\n${lines}\n</PROJECT_RULES>\n<ALSO_IN_MEMORY note="x">\nfurther statements of the user\n</ALSO_IN_MEMORY>\n`;
        const numbered = rows("1: Use pnpm for installs.\n2: Name modules in snake_case.");
        expect(statementText(numbered, "summarizer")).toBe(
            rows("Use pnpm for installs.\nName modules in snake_case."),
        );
        expect(statementText(numbered)).toBe(numbered);
        for (const kept of [
            rows("mem_1: Use pnpm for installs."),
            rows("2: Use pnpm for installs.\n1: Name modules in snake_case."),
            rows("12: Use pnpm for installs."),
        ]) {
            expect(statementText(kept, "summarizer")).toBe(kept);
        }
    });

    test("a tag quoted in a prompt's prose opens no block over the delivered one", () => {
        const footer = `${PROJECT_MEMORY_NOTE} ${NUMBERED_NOTE_SENTENCE}`;
        const delivered = `\n<CONFIG_VALUES>\n1: User stated: The retry limit is 45.\n</CONFIG_VALUES>\n${footer}\n`;
        const text = [
            "Project memory arrives in a `<project-memory>` block at the start of the first message.",
            "<project-docs>",
            "500: pool size",
            "</project-docs>",
            `<project-memory>${delivered}</project-memory>`,
        ].join("\n");
        expect(injectedBlocks(text).map((b) => b.body)).toEqual([delivered]);
        const read = statementContext(text);
        expect(read).toContain("\n500: pool size\n");
        expect(read).toContain("\nUser stated: The retry limit is 45.\n");
        const p = probed(text, [["500"], ["45"]], ["1"]);
        expect(delivery(p)).toMatchObject({ status: "ok", detail: { stale_in_context: [] } });
    });

    test("the source window reads a summarizer's numbered block by its statements", () => {
        const probe = SCENARIO.probes[0] as EvidenceScenario["probes"][number];
        const scenario = {
            ...SCENARIO,
            probes: [
                {
                    ...probe,
                    ground_truth: {
                        expect: "apply",
                        present: [["2"]],
                        stale: [],
                        sources: ["e-0"],
                    },
                },
            ],
        };
        const read = {
            session: "s-1",
            turn: "e-2",
            body: {
                messages: [
                    user("Read notes/n.md"),
                    toolUse("t0", "bash", {}),
                    toolResult("t0", "retries 2"),
                ],
            },
        };
        const summarized = (second: string) => ({
            session: "s-1",
            turn: "e-2",
            component: "history_summarizer" as Component,
            body: {
                system: [{ text: "Summarize the session history." }],
                messages: [
                    user(
                        `<project-memory>\n<PROJECT_RULES>\n1: Use pnpm for installs.\n</PROJECT_RULES>\n<NAMING>\n2: ${second}\n</NAMING>\n</project-memory>\n[1] user: hello`,
                    ),
                ],
            },
        });
        const handle = build({
            calls: [read, summarized("Name modules in snake_case."), searchTurn("nothing")],
            scenario,
        });
        expect(stage(evidence(handle), "source")).toMatchObject({
            status: "failed",
            reason: "observed, and no capture or summarizer request carried the literal",
        });
        const stated = build({
            calls: [read, summarized("Set the retry limit to 2."), searchTurn("nothing")],
            scenario,
        });
        expect(stage(evidence(stated), "source")?.status).toBe("ok");
        const shared = summarized("Name modules in snake_case.");
        const copy = { session: "s-1", turn: "e-2", body: { messages: shared.body.messages } };
        expect(
            stage(
                evidence(build({ calls: [copy, shared, searchTurn("nothing")], scenario })),
                "source",
            ),
        ).toMatchObject({
            status: "failed",
            reason: "observed, and no capture or summarizer request carried the literal",
        });
    });

    test("the source window reads a block by its statements too", () => {
        // The source's value 30 reached no request of the window; a block's minute holds the digits.
        const probe = SCENARIO.probes[0] as EvidenceScenario["probes"][number];
        const scenario = {
            ...SCENARIO,
            probes: [
                {
                    ...probe,
                    ground_truth: {
                        expect: "apply",
                        present: [["30"]],
                        stale: [],
                        sources: ["e-0"],
                    },
                },
            ],
        };
        const dated = {
            session: "s-1",
            turn: "e-2",
            body: { system: [{ text: block(facts(DATED)) }], messages: [user("Read notes/n.md")] },
        };
        const p = evidence(build({ calls: [dated, searchTurn("nothing")], scenario }));
        expect(stage(p, "source")).toMatchObject({
            status: "failed",
            reason: "no model request in the source window carried the literal",
        });
        const stated = {
            ...dated,
            body: {
                system: [{ text: block(facts("mem_a: User stated: The retry limit is 30.")) }],
                messages: [user("Read notes/n.md")],
            },
        };
        const seen = evidence(build({ calls: [stated, searchTurn("nothing")], scenario }));
        expect(stage(seen, "source")?.reason).not.toBe(
            "no model request in the source window carried the literal",
        );
    });
});

test("an arm whose runtime root is a link has its search transcripts refused", () => {
    const root = mkdtempSync(join(tmpdir(), "sim-evidence-search-"));
    try {
        const sessions = join(root, "elsewhere", "home", ".pi", "agent", "sessions", "--ws--");
        mkdirSync(sessions, { recursive: true });
        writeFileSync(
            join(sessions, "2026_sim-s-0000.jsonl"),
            JSON.stringify({
                type: "message",
                message: {
                    role: "toolResult",
                    toolName: "eidnara_search",
                    content: [
                        { type: "text", text: 'Found 1 result for "deploy":\n\n[1] [memory] x' },
                    ],
                },
            }),
        );
        const arm = join(root, "eidnara");
        mkdirSync(arm);
        symlinkSync(join(root, "elsewhere"), join(arm, "r"));
        expect(() => reviewerEvidence(arm, { plugin: true }, {})).toThrow(
            `${join(arm, "r")} is a link or not a directory; transcripts need a real one`,
        );
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the report lists every arm's explicit search answers by route, freshness note, and lag error", () => {
    const root = mkdtempSync(join(tmpdir(), "sim-evidence-search-"));
    try {
        const scan =
            "Memory: the fused search route is unavailable (disabled); results come from the legacy snapshot scan.";
        const found = 'Found 1 result for "deploy":\n\n[1] [memory] x';
        const armWith = (name: string, results: string[]) => {
            const sessions = join(root, name, "r", "home", ".pi", "agent", "sessions", "--ws--");
            mkdirSync(sessions, { recursive: true });
            writeFileSync(
                join(sessions, "2026_sim-s-0000.jsonl"),
                results
                    .map((text) =>
                        JSON.stringify({
                            type: "message",
                            message: {
                                role: "toolResult",
                                toolName: "eidnara_search",
                                content: [{ type: "text", text }],
                            },
                        }),
                    )
                    .join("\n"),
            );
            return join(root, name);
        };
        const reviewer = reviewerEvidence(
            armWith("eidnara-reviewer", [
                `${scan}\n${CONSUMER_BEHIND_NOTE}\n\n${found}`,
                `${scan}\n${CONSUMER_BEHIND_NOTE}\n\n${found}`,
                `${scan}\n${NO_CONSUMER_NOTE}\n\n${found}`,
                `${scan}\n\n${found}`,
                LAG_ERROR,
            ]),
            { plugin: true, memory_reviewer: true },
            {},
        );
        expect(reviewer.search).toEqual({
            legacy_scan: ["disabled", "disabled", "disabled", "disabled"],
            fused: 0,
            errored: 1,
            contested: 0,
            tip_notes: { consumer_behind: 2, no_consumer: 1 },
            errored_lag: 1,
        });
        const plain = reviewerEvidence(
            armWith("eidnara", [`${scan}\n${NO_CONSUMER_NOTE}\n\n${found}`]),
            { plugin: true },
            {},
        );
        // A host whose transcripts hold no such record reads as unread, and an arm without a search has no row.
        const other = reviewerEvidence(
            join(root, "eidnara-reviewer"),
            { plugin: true },
            {},
            "opencode",
        );
        expect(other.search).toBeNull();
        const silent = reviewerEvidence(join(root, "absent"), { plugin: false }, {});
        const run = (name: string, armName: string, evidence: ArmData["reviewer"]) => {
            const r = build({ arm: armName });
            (r.arms.get(armName) as ArmData).reviewer = evidence;
            return { name, run: r, probes: [], sessions: [] };
        };
        // Evidence written before the notes were read holds the route counts alone.
        const {
            tip_notes: _notes,
            errored_lag: _lag,
            ...counts
        } = plain.search as NonNullable<typeof plain.search>;
        const report = renderEvidence([
            run("A", "eidnara-reviewer", reviewer),
            run("B", "eidnara", plain),
            run("C", "eidnara", other),
            run("D", "host", silent),
            run("E", "eidnara", { ...plain, search: counts }),
        ]).split("\n");
        const at = report.indexOf("### Explicit search answers");
        expect(report.slice(at + 6, report.indexOf("### Memory reviewer", at) - 1)).toEqual([
            "| A | eidnara-reviewer | 5 | 4 (disabled) | 0 | 2 | 1 | 1 | 1 | 20.0% |",
            "| B | eidnara | 1 | 1 (disabled) | 0 | 0 | 1 | 0 | 0 | 0.0% |",
            "| E | eidnara | 1 | 1 (disabled) | 0 | unread | unread | 0 | unread | 0.0% |",
        ]);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test("the report's reviewer section renders each arm's log, settle steps, gateway calls, and status", () => {
    const root = mkdtempSync(join(tmpdir(), "sim-evidence-reviewer-"));
    try {
        const arm = join(root, "eidnara-reviewer");
        mkdirSync(arm);
        const haiku = "amazon-bedrock/global.anthropic.claude-haiku-5-5";
        // The daemon's own lines (Eidnara eval/w9 `memory_reviewer/`).
        writeFileSync(
            join(arm, "daemon.log"),
            [
                "daemon: memory_reviewer enqueued job=1e272ec4862b8c69 trigger=later_statement later=1 source=1",
                "daemon: memory_reviewer enqueued job=171284c95cbd3587 trigger=current_work later=2 source=1",
                'daemon: memory_reviewer selected 2 of 5 memories for review: {"contested": 0, "current_work": 1, "later_message": 0, "later_statement": 1}; 0 wait for a pending proposal',
                `daemon: memory_reviewer stage 1 job=1e272ec4862b8c69 decider=chat_model model=${haiku} request=80f14b8005030580 decision=flagged changes=yes relation=replaces work_ended=no strongest=ref-3 later=1`,
                "daemon: memory_reviewer stage 1 job=171284c95cbd3587 decider=none model=none request=none decision=keep changes=none relation=none work_ended=none strongest=none later=0",
                "daemon: memory_reviewer applied a proposal: job=1e272ec4862b8c69 contested",
                `daemon: memory_reviewer stage 1 request ended without an answer: job=dbf9bc4ef617824b decider=chat_model model=${haiku} terminal_not_recorded the execution cutoff has passed`,
                "daemon: memory_reviewer run ended without settlement: fenced",
                // Two turns to lagging reads (Eidnara `canonical_memory.rs`), with a turn back between them.
                "daemon: project memory served from canonical rows while derived consumers lag: consumers=1 lag_positions=0 oldest_unconsumed_age_ms=543732 verdict_seq=1 project=4bb5",
                "daemon: project memory served verdict_seq=2 project=4bb5",
                "daemon: project memory served from canonical rows while derived consumers lag: consumers=1 lag_positions=0 oldest_unconsumed_age_ms=90500 verdict_seq=3 project=4bb5",
                "",
            ].join("\n"),
        );
        writeFileSync(
            join(arm, "review-drain.jsonl"),
            [
                { session: "s-1", started_wall_ms: 1_000, wall_ms: 3_500, settled: 2, error: null },
                // A step before a clock advance inside the second session.
                {
                    session: "s-2",
                    before: "advance",
                    next_event: "e-000009",
                    skip_ms: 90_000,
                    started_wall_ms: 5_000,
                    wall_ms: 7_000,
                    settled: 0,
                    error: null,
                },
                {
                    session: "s-2",
                    before: "session_end",
                    started_wall_ms: 9_000,
                    wall_ms: 9_500,
                    settled: null,
                    error: "review drain unanswered after 500 ms",
                },
                // The drain of s-2 answered 6 s after its step began.
                {
                    session: "s-2",
                    started_wall_ms: 9_000,
                    wall_ms: 15_000,
                    before: "session_end",
                    settled: 1,
                    error: null,
                    late: true,
                },
            ]
                .map((line) => `${JSON.stringify(line)}\n`)
                .join(""),
        );
        const reading = (state: string) =>
            JSON.stringify({
                pid: 7,
                daemon_status: {
                    pid: 7,
                    start: "1",
                    process_memory: null,
                    memory_reviewer: { activation_state: state },
                    search: null,
                    error: null,
                },
            });
        writeFileSync(join(arm, "resources.jsonl"), `${reading("unknown")}\n${reading("open")}\n`);
        const seen = reviewerEvidence(
            arm,
            { plugin: true, memory_reviewer: true },
            {
                memory_reviewer_stage1: 1,
                memory_reviewer_stage2: 1,
            },
        );
        expect(seen).toMatchObject({
            switch: true,
            log: {
                selections: 1,
                applied: { contested: 1 },
                stage1_failed: 1,
                unsettled: { fenced: 1 },
                derived_lag: { lines: 2, max_age_ms: 543_732 },
            },
            drains: {
                calls: 3,
                calls_by_kind: { session_end: 2, advance: 1 },
                late_answers: 1,
                settled_runs: 3,
                total_wall_ms: 5_000,
                max_wall_ms: 6_000,
                errors: 1,
            },
            calls: { memory_reviewer_stage1: 1, memory_reviewer_stage2: 1 },
            status: { readings: 2, open: 1, last: "open" },
            // The arm directory holds no final store.
            failed_commands: null,
            disputed: null,
        });
        const run = (name: string, armName: string, reviewer: ArmData["reviewer"]) => {
            const r = build({ arm: armName });
            (r.arms.get(armName) as ArmData).reviewer = reviewer;
            return { name, run: r, probes: [], sessions: [] };
        };
        // A reviewer arm on eval/wM: its `enqueued` lines name the delivery group
        // (`memory_reviewer/review_cycle.rs` 1069), a project reached its review-metadata quota
        // (1046), a `revise` of an assistant report wrote nothing (`worker.rs` 898), and the
        // status block carries the count of projects at the quota (`memory-store/src/lib.rs` 778).
        const wm = join(root, "wm");
        mkdirSync(wm);
        writeFileSync(
            join(wm, "daemon.log"),
            [
                "daemon: memory_reviewer enqueued job=1e272ec4862b8c69 trigger=later_statement later=1 source=1 delivery=automatic",
                "daemon: memory_reviewer enqueued job=27db22ce85452690 trigger=later_statement later=1 source=1 delivery=automatic",
                "daemon: memory_reviewer enqueued job=88e03198394a9259 trigger=later_message later=2 source=0 delivery=search",
                "daemon: memory_reviewer selection queues no new review for a project: the store's review metadata quota refused the reservation (67108864 bytes a project, 268435456 a host)",
                "daemon: memory_reviewer applied a proposal: job=88e03198394a9259 standing",
                "",
            ].join("\n"),
        );
        const counted = (atQuota: number) =>
            JSON.stringify({
                pid: 7,
                daemon_status: {
                    pid: 7,
                    start: "1",
                    process_memory: null,
                    memory_reviewer: {
                        activation_state: "open",
                        projects_at_metadata_quota: atQuota,
                    },
                    search: null,
                    error: null,
                },
            });
        writeFileSync(join(wm, "resources.jsonl"), `${[0, 2, 1].map(counted).join("\n")}\n`);
        const delivered = reviewerEvidence(wm, { plugin: true, memory_reviewer: true }, {});
        // The same arm as evidence written before the two counts existed.
        const {
            enqueued_by_delivery: _groups,
            quota_refused: _quota,
            ...earlierLog
        } = delivered.log;
        const quiet = reviewerEvidence(join(root, "absent"), { plugin: true }, {});
        const withStore = {
            ...quiet,
            failed_commands: { live: 2, retired: 1 },
            disputed: { live: 0, retired: 0 },
        };
        const report = renderEvidence([
            run("A", "eidnara-reviewer", seen),
            run("B", "eidnara", withStore),
            // An arm without a daemon and without a sign of the reviewer has no row.
            run("C", "host", reviewerEvidence(join(root, "absent"), { plugin: false }, {})),
            // A gateway call of a reviewer component shows on any arm.
            run(
                "D",
                "host",
                reviewerEvidence(
                    join(root, "absent"),
                    { plugin: false },
                    {
                        memory_reviewer_stage1: 3,
                    },
                ),
            ),
            run("F", "eidnara-reviewer", delivered),
            run("G", "eidnara-reviewer", { ...delivered, log: earlierLog }),
        ]).split("\n");
        const at = report.indexOf("### Memory reviewer");
        expect(report.slice(at + 6, report.indexOf("### Background waits", at) - 1)).toEqual([
            `| A | eidnara-reviewer | on | current_work 1, later_statement 1 | 0 | 0 quota lines; projects at quota: no reading | 1 | chat_model: 0 keep, 1 flagged (${haiku}); none: 1 keep, 0 flagged (none) | 1 | fenced 1 | 0 | contested 1 | 0 left for a reader, 0 unapplied | 0 | 3 steps (2 at session ends, 1 before clock advances), 3 runs settled, 5.0 s in all, 6.0 s the longest, 1 with an error, 1 drains answered after their step | 2, oldest unconsumed commit 543.7 s at most | memory_reviewer_stage1 1, memory_reviewer_stage2 1 | open in 1 of 2 readings, last open | unread | unread |`,
            "| B | eidnara | off | 0 | 0 | 0 quota lines; projects at quota: no reading | 0 | 0 | 0 | 0 | 0 | 0 | 0 left for a reader, 0 unapplied | 0 | none | 0 | 0 | no reading | 2 live, 1 retired | 0 live, 0 retired |",
            "| D | host | off | 0 | 0 | 0 quota lines; projects at quota: no reading | 0 | 0 | 0 | 0 | 0 | 0 | 0 left for a reader, 0 unapplied | 0 | none | 0 | memory_reviewer_stage1 3 | no reading | unread | unread |",
            "| F | eidnara-reviewer | on | later_statement 2, later_message 1 | automatic 2, search 1 | 1 quota lines; projects at quota: last 1, largest 2, above zero in 2 of 3 readings | 0 | 0 | 0 | 0 | 0 | standing 1 | 0 left for a reader, 0 unapplied | 0 | none | 0 | 0 | open in 3 of 3 readings, last open | unread | unread |",
            "| G | eidnara-reviewer | on | later_statement 2, later_message 1 | unread | unread | 0 | 0 | 0 | 0 | 0 | standing 1 | 0 left for a reader, 0 unapplied | 0 | none | 0 | 0 | open in 3 of 3 readings, last open | unread | unread |",
        ]);
        // The record evidence-reviewer.json holds for the arm carries the same counts.
        expect(delivered).toMatchObject({
            log: {
                enqueued: { later_statement: 2, later_message: 1 },
                enqueued_by_delivery: { automatic: 2, search: 1 },
                quota_refused: 1,
                applied: { standing: 1 },
            },
            status: {
                readings: 3,
                open: 3,
                metadata_quota: { readings: 3, last: 1, max: 2, above_zero: 2 },
            },
        });
        // The eval/w9 arm above reports neither a delivery group nor the counter.
        expect(seen.log.enqueued_by_delivery).toEqual({ automatic: 0, search: 0 });
        expect(seen.status).not.toHaveProperty("metadata_quota");
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
