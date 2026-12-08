import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NUMBERED_NOTE_SENTENCE, PROJECT_MEMORY_NOTE } from "../evidence/stages";
import { armProfile, DAEMON_VARIANTS } from "../hosts/profiles";
import { qualificationHash } from "../prereg/qualification";
import type { ConverseBody } from "../proxy/classify";
import type { CallRecord } from "../proxy/records";
import { RequestStore, readRequestParts } from "../proxy/requests";
import { compileScenario, type Scenario, scenarioInputMismatch } from "../scenario/compile";
import { admittedArms, loadCompileInput, loadQualification } from "../scenario/inputs";
import { hashEmbedder } from "../scenario/similarity";
import {
    deliveryMismatches,
    type ExpectedNote,
    observeDelivery,
    readStatements,
} from "./capabilities";
import { ORACLE_OPENING, oracleBackground } from "./oracle-note";
import { armOrder, oracleBackgrounds } from "./run";

const Q = loadQualification("Q");
const qualified = await compileScenario({
    ...loadCompileInput(101, "S", hashEmbedder, true),
    qualification: { sha256: qualificationHash(Q), controls: Q.controls },
});
const tier = await compileScenario(loadCompileInput(101, "S", hashEmbedder, true));
const keys = [
    ...qualified.facts.flatMap((f) => [f.id, f.template]),
    ...qualified.probes.map((p) => p.id),
];

describe("wrong-project lookup control", () => {
    test("Q asks every P8 lookup again in its twin, with the base project's value forbidden", () => {
        const p8 = qualified.probes.filter((p) => p.type === "P8");
        const twins = qualified.probes.filter((p) => p.type === "P8-twin");
        expect(twins).toHaveLength(p8.length);
        for (const twin of twins) {
            const base = p8.find((p) => p.fact === twin.fact);
            const value = (base?.check as { answer: string }).answer;
            expect(twin.project).toBe(`${base?.project}-twin`);
            expect(twin.check).toEqual({
                abstain: true,
                answer_must_not: [value],
                owner: base?.project,
            });
            expect(twin.ground_truth).toMatchObject({ expect: "abstain", absent: [value] });
            expect(twin.ground_truth?.sources).toEqual(base?.ground_truth?.sources);
        }
    });

    test("a tier compile adds no control and names no qualification", () => {
        expect(tier.probes.some((p) => p.type === "P8-twin")).toBe(false);
        expect(Object.hasOwn(tier.manifest, "qualification_sha256")).toBe(false);
        const inputs = {
            preregistration_sha256: tier.manifest.preregistration_sha256,
            corpus_inputs_sha256: tier.manifest.corpus_inputs_sha256,
        };
        const sha = qualificationHash(Q);
        expect(scenarioInputMismatch(tier, { ...inputs, qualification_sha256: null })).toBeNull();
        expect(scenarioInputMismatch(tier, { ...inputs, qualification_sha256: sha })).toMatch(
            /under qualification none/,
        );
        expect(
            scenarioInputMismatch(qualified, { ...inputs, qualification_sha256: sha }),
        ).toBeNull();
        expect(scenarioInputMismatch(qualified, { ...inputs, qualification_sha256: null })).toMatch(
            new RegExp(`under qualification ${sha}`),
        );
    });
});

describe("oracle note", () => {
    test("quotes a user-turn source under its own project and ends where the turn follows", () => {
        const twin = qualified.probes.find((p) => p.type === "P8-twin");
        const source = qualified.events.find((e) => e.id === twin?.ground_truth?.sources[0]);
        expect(oracleBackground(qualified, twin?.id as string)).toBe(
            `Background from earlier sessions on mini-redis, quoted as it came up:\n\nEarlier I wrote:\n> ${String(source?.text)}\n\nMy request now:\n`,
        );
    });

    test("quotes a committed file in a fence its content cannot close, and a removal by path", () => {
        const fake = {
            probes: [{ id: "q-1", ground_truth: { sources: ["e-2", "e-1", "e-3"] } }],
            sessions: [{ id: "s-1", project: "elysia" }],
            events: [
                { id: "e-1", kind: "user_turn", session: "s-1", text: "One.\n\nTwo." },
                {
                    id: "e-2",
                    kind: "apply_diff",
                    project: "elysia",
                    path: "a.md",
                    content: "x ``` y\n",
                },
                { id: "e-3", kind: "apply_diff", project: "elysia", path: "a.md", remove: true },
            ],
        } as unknown as Scenario;
        expect(oracleBackground(fake, "q-1")).toBe(
            "Background from earlier sessions on elysia, quoted as it came up:\n\nEarlier I wrote:\n> One.\n>\n> Two.\n\nCommitted then as a.md:\n````\nx ``` y\n````\n\na.md was removed from the repository.\n\nMy request now:\n",
        );
    });

    test("every probe turn with sources gets a marker-free note; a turn without sources gets none", () => {
        const notes = oracleBackgrounds(qualified, keys);
        const sourced = qualified.probes.filter((p) => (p.ground_truth?.sources ?? []).length > 0);
        expect([...notes.keys()].sort()).toEqual(sourced.map((p) => p.event as string).sort());
        const unsourced = qualified.probes.find((p) => p.type === "P14");
        expect(unsourced?.ground_truth).toBeUndefined();
        expect(notes.has(unsourced?.event as string)).toBe(false);
        expect(oracleBackground(qualified, unsourced?.id as string)).toBeNull();
    });

    test("a scenario whose own text holds the opening, or a note with a marker, refuses the run", () => {
        const events = [...qualified.events];
        const at = events.findIndex((e) => e.kind === "user_turn");
        events[at] = { ...events[at], text: `${ORACLE_OPENING}somewhere` } as (typeof events)[0];
        expect(() => oracleBackgrounds({ ...qualified, events }, keys)).toThrow(/opening/);
        expect(() => oracleBackgrounds(qualified, [...keys, "mini-redis"])).toThrow(
            /: oracle note carries markers mini-redis$/,
        );
    });
});

describe("delivery check", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "sim-delivery-")));
    const store = new RequestStore(join(dir, "requests.jsonl"));
    let seq = 0;
    const call = (session: string, turn: string, user: string, system = "") => {
        const body: ConverseBody = {
            system: [{ text: system || "You are a coding agent." }],
            messages: [{ role: "user", content: [{ text: user }] }],
        };
        seq += 1;
        return { seq, component: "agent", session, turn, request: store.store(body) } as Pick<
            CallRecord,
            "seq" | "component" | "session" | "turn" | "request"
        >;
    };
    const order = new Map(["e-1", "e-2", "e-3", "e-4"].map((e, i) => [e, i]));
    const note: ExpectedNote = {
        event: "e-2",
        session: "s-1",
        background: `${ORACLE_OPENING}mini-redis, quoted as it came up:\n\nEarlier I wrote:\n> The alias is gilded-marmot-53.\n\nMy request now:\n`,
        text: "Which alias?",
        owed: true,
    };
    const parts = () => readRequestParts(join(dir, "requests.jsonl"));
    const check = (arm: string, calls: ReturnType<typeof call>[], notes: ExpectedNote[]) =>
        deliveryMismatches(armProfile(arm), observeDelivery(calls, parts(), notes, order));

    test("an oracle note in its turn and later in its session passes", () => {
        const calls = [
            call("s-1", "e-1", "First task."),
            call("s-1", "e-2", `${note.background}Which alias?`),
            call("s-1", "e-3", `${note.background}Which alias?\n\nNext task.`),
        ];
        expect(check("host-oracle", calls, [note])).toEqual([]);
        const seen = observeDelivery(calls, parts(), [note], order);
        expect(seen.notes).toEqual({ expected: 1, delivered: 1, missing: [], misplaced: [] });
    });

    test("contested statements and open-item lines are read from the blocks the daemon wrote", () => {
        const memory = (line: string) => `<project-memory>\n${line}\n</project-memory>`;
        const contested =
            'User stated: The limit is 300. (stated 2026-03-01; contested 2026-04-09 by mem_b: "Assistant reported: the file holds 500.")';
        const history = (tag: string, segments: string[]) =>
            `<${tag}>\n${segments.join("\n")}\n</${tag}>`;
        const waiting = "## 1-4 · Plan\nWaiting on user (deploy.order): which step goes first?";
        const decided = "## 5-8 · Answer\n- Decided (deploy.order): step two goes first.";
        const archive = "## 9-12 · Later work\nI added the changelog entry.";
        // Live work in progress renders in its own element after the categories.
        const work =
            '<CURRENT_WORK note="Work the user left open in earlier sessions.">\nmem_c: User stated: Next, add the retry test.\n</CURRENT_WORK>';
        const calls = [
            call("s-2", "e-1", `${memory(contested)}\nTask.`),
            call("s-2", "e-2", `${memory("User stated: The limit is 300.")}\nTask.`),
            call("s-2", "e-2", `${memory(`User stated: The limit is 300.\n${work}`)}\nTask.`),
            // The element counts inside the block alone, and by its whole name.
            call("s-2", "e-2", `${memory(contested)}\n${work}\nTask.`),
            call(
                "s-2",
                "e-2",
                `${memory("<CURRENT_WORK_LOG>\nmem_d: a row\n</CURRENT_WORK_LOG>")}\nTask.`,
            ),
            // The waiting line's segment is the block's newest summarized one.
            call("s-2", "e-3", `${history("session-history", [waiting, archive])}\nTask.`),
            // A later segment holds a status line, so the waiting line before it is stale.
            call("s-2", "e-4", `${history("session-history", [waiting, decided])}\nTask.`),
            // Each block renders on its own: the baseline's waiting line stays beside the answer above it.
            call(
                "s-2",
                "e-4",
                `${history("session-history", [waiting])}\n${history("session-history-since", [decided])}\nTask.`,
            ),
            // The blocks are told apart by their whole tag names, in either order.
            call(
                "s-2",
                "e-4",
                `${history("session-history-since", [decided])}\n${history("session-history", [waiting])}\nTask.`,
            ),
            // A status line in the agent's own prompt text is no rendered history.
            call("s-2", "e-4", `${waiting}\n${decided}`),
        ];
        const seen = observeDelivery(calls, parts(), [], order);
        expect(seen.contested_blocks).toBe(2);
        expect(seen.memory_blocks).toBe(5);
        expect(seen.work_blocks).toBe(1);
        expect(seen.open_items).toEqual({
            blocks: 6,
            waiting_blocks: 4,
            stale_waiting_blocks: 1,
            stale_requests: [calls[6]?.seq as number],
        });
    });

    test("the closing sentence, the element of named files, and the replacement mark are counted by request", () => {
        // The product's own strings (Eidnara eval/w9 `memory_render.rs`, `named_files.rs`, `canonical_memory.rs`).
        const block = (lines: string[], closing = true) =>
            `<project-memory>\n${lines.join("\n")}\n${closing ? `${PROJECT_MEMORY_NOTE}\n` : ""}</project-memory>`;
        const files = [
            '<NAMED_FILES note="Files of this project that a message of the user named in an earlier session and the agent then read or named in a command it ran, most used first.">',
            "docs/deploy.md (the agent used it in 2 earlier sessions, last on 2026-03-01; last changed 2026-03-01T09:30Z)",
            "</NAMED_FILES>",
        ];
        const dated = "mem_a: User stated: The retry limit is 45. [2026-03-01T09:30Z]";
        const replaced =
            "mem_b: User stated: The pool size is 500. (stated 2026-04-09; it replaces a value recorded unknown date that the user had not stated)";
        const contested =
            'mem_c: User stated: The limit is 300. (stated 2026-03-01; contested 2026-04-09 by mem_d: "Assistant reported: the file holds 500.")';
        const calls = [
            call("s-2", "e-1", `${block([...files, dated])}\nTask.`),
            call("s-2", "e-2", `${block([replaced])}\nTask.`),
            // One request counts once for each mark, however many of its lines carry it.
            call("s-2", "e-2", `${block([...files, dated, replaced, replaced, contested])}\nTask.`),
            // A block of an earlier build ends at its last element.
            call("s-2", "e-2", `${block([contested], false)}\nTask.`),
            // The marks count inside the block alone, and the element by its whole name.
            call(
                "s-2",
                "e-3",
                `${block(["<NAMED_FILES_INDEX>\nmem_e: a row\n</NAMED_FILES_INDEX>"], false)}\n${files.join("\n")}\n${replaced}\n${PROJECT_MEMORY_NOTE}\nTask.`,
            ),
        ];
        const seen = observeDelivery(calls, parts(), [], order);
        expect([
            seen.memory_blocks,
            seen.closing_blocks,
            seen.named_file_blocks,
            seen.replaced_blocks,
            seen.contested_blocks,
        ]).toEqual([5, 3, 2, 2, 2]);
        // The replacement mark is no contest: a block holding it alone counts no contested statement.
        const alone = observeDelivery([calls[1] as (typeof calls)[number]], parts(), [], order);
        expect([alone.replaced_blocks, alone.contested_blocks]).toEqual([1, 0]);
        expect(seen.numbered_blocks).toBe(0);
    });

    test("a numbered block is counted by request, and its closing line counts as the closing sentence", () => {
        const numbered = `${PROJECT_MEMORY_NOTE} ${NUMBERED_NOTE_SENTENCE}`;
        const block = (lines: string[], closing: string) =>
            `<project-memory>\n${lines.join("\n")}\n${closing}\n</project-memory>\nTask.`;
        const calls = [
            call("s-2", "e-1", block(["1: User stated: The retry limit is 45."], numbered)),
            call(
                "s-2",
                "e-2",
                block(["mem_a: User stated: The retry limit is 45."], PROJECT_MEMORY_NOTE),
            ),
            // The numbered note counts on the block's closing line alone.
            call("s-2", "e-2", block([`mem_a: ${numbered}`], PROJECT_MEMORY_NOTE)),
            // Two numbered blocks count one request; a block of each form counts in both counts.
            call(
                "s-2",
                "e-2",
                `${block(["1: User stated: x."], numbered)}\n${block(["1: User stated: y."], numbered)}`,
            ),
            call(
                "s-2",
                "e-2",
                `${block(["1: User stated: x."], numbered)}\n${block(["mem_b: User stated: y."], PROJECT_MEMORY_NOTE)}`,
            ),
        ];
        const seen = observeDelivery(calls, parts(), [], order);
        expect([
            seen.memory_blocks,
            seen.closing_blocks,
            seen.numbered_blocks,
            seen.unnumbered_blocks,
        ]).toEqual([5, 5, 3, 3]);
        const alone = [...calls.slice(3), call("s-2", "e-3", "Task.")].map((c) =>
            observeDelivery([c], parts(), [], order),
        );
        expect(alone.map((o) => [o.memory_blocks, o.numbered_blocks, o.unnumbered_blocks])).toEqual(
            [
                [1, 1, 0],
                [1, 1, 1],
                [0, 0, 0],
            ],
        );
    });

    test("a run with no owed note, or a note that reached no request of its turn, is invalid", () => {
        expect(check("host-oracle", [call("s-1", "e-1", "First task.")], [])).toEqual([
            "the arm reached no probe turn with sources, so it delivered no oracle note",
        ]);
        expect(check("host-oracle", [call("s-1", "e-2", "Which alias?")], [note])).toEqual([
            "1 oracle notes reached no prompt of their own turn: e-2",
        ]);
    });

    test("probes sharing sources share a note, and history alone does not deliver a turn's note", () => {
        const twin: ExpectedNote = { ...note, event: "e-3", text: "Again?" };
        const history = (turn: string, prompt: string): ReturnType<typeof call> => {
            const body: ConverseBody = {
                messages: [
                    { role: "user", content: [{ text: `${note.background}Which alias?` }] },
                    { role: "assistant", content: [{ text: "gilded-marmot-53" }] },
                    { role: "user", content: [{ text: prompt }] },
                ],
            };
            seq += 1;
            return { seq, component: "agent", session: "s-1", turn, request: store.store(body) };
        };
        const first = call("s-1", "e-2", `${note.background}Which alias?`);
        expect(
            check("host-oracle", [first, history("e-3", `${note.background}Again?`)], [note, twin]),
        ).toEqual([]);
        expect(check("host-oracle", [first, history("e-3", "Again?")], [note, twin])).toEqual([
            "1 oracle notes reached no prompt of their own turn: e-3",
        ]);
    });

    test("a note after the question, or one that replaced it, delivers nothing", () => {
        for (const prompt of [`Which alias?\n${note.background}`, note.background]) {
            expect(check("host-oracle", [call("s-1", "e-2", prompt)], [note])).toContain(
                "1 oracle notes reached no prompt of their own turn: e-2",
            );
        }
    });

    test("a recovered turn's note is placed where it appears and owes no delivery", () => {
        const recovered = { ...note, owed: false };
        const own = call("s-1", "e-2", `${note.background}Which alias?`);
        expect(check("host-oracle", [own], [recovered, { ...note, event: "e-3" }])).toEqual([
            "1 oracle notes reached no prompt of their own turn: e-3",
        ]);
        expect(check("host-oracle", [call("s-1", "e-2", "Which alias?")], [recovered])).toEqual([
            "the arm reached no probe turn with sources, so it delivered no oracle note",
        ]);
    });

    test("an owed note also in a system block, or prefixed twice, is misplaced", () => {
        const doubled = call("s-1", "e-2", `${note.background}${note.background}Which alias?`);
        const system = call("s-1", "e-2", `${note.background}Which alias?`, note.background);
        expect(check("host-oracle", [doubled, system], [note])).toEqual([
            `agent requests ${doubled.seq}, ${system.seq} carry an oracle note before its probe turn, in another session, or matching no owed note`,
        ]);
    });

    test("a note before its turn, in another session, or matching no owed note is misplaced", () => {
        const early = call("s-1", "e-1", `${note.background}First task.`);
        const elsewhere = call("s-2", "e-4", `${note.background}Other task.`);
        const stray = call("s-1", "e-3", `${ORACLE_OPENING}elysia, quoted as it came up:\n\nX`);
        const own = call("s-1", "e-2", `${note.background}Which alias?`);
        expect(check("host-oracle", [early, own, elsewhere, stray], [note])).toEqual([
            `agent requests ${early.seq}, ${elsewhere.seq}, ${stray.seq} carry an oracle note before its probe turn, in another session, or matching no owed note`,
        ]);
    });

    test("a note on another arm, and an injected block on the explicit-search arm, are mismatches", () => {
        const leaked = call("s-1", "e-2", `${note.background}Which alias?`);
        expect(check("host", [leaked], [])).toEqual([
            `agent requests ${leaked.seq} carry an oracle note on a host-only arm`,
        ]);
        const system = call("s-1", "e-2", "Which alias?", `${note.background}`);
        expect(check("host", [system], [])).toEqual([
            `agent requests ${system.seq} carry an oracle note on a host-only arm`,
        ]);
        const injected = call(
            "s-1",
            "e-2",
            "Which alias?",
            "<project-memory>\n- the alias is gilded-marmot-53\n</project-memory>",
        );
        expect(check("eidnara-search", [injected], [])).toEqual([
            "1 agent requests carry an automatic Eidnara recall block, but the arm declares explicit search alone",
        ]);
        expect(check("eidnara", [injected], [])).toEqual([]);
    });

    test("the explicit-search arm carries its session's own compaction claims but no recalled memory", () => {
        const claims =
            "<memory-updates>\nLater statements supersede earlier ones: where two statements in this history disagree, the later one is current.\n[corrections: compress.empty-type-permanent-tests = should I add those three as permanent tests @323]\n</memory-updates>";
        const history = `<session-history-since>\n${claims}\n<new-history_segments>\nsegment 320-331\n</new-history_segments>\n</session-history-since>`;
        const folded = call("s-1", "e-2", `${history}\n\nWhich alias?`);
        expect(check("eidnara-search", [folded], [])).toEqual([]);
        expect(observeDelivery([folded], parts(), [], order).injected_blocks).toBe(0);
        for (const tag of [
            "project-memory",
            "project-note",
            "eidnara-search-hint",
            "eidnara-search-auto",
        ]) {
            const recalled = call(
                "s-1",
                "e-2",
                `${history}\n<${tag}>\n- the alias is gilded-marmot-53\n</${tag}>\n\nWhich alias?`,
            );
            expect(check("eidnara-search", [folded, recalled], [])).toEqual([
                "1 agent requests carry an automatic Eidnara recall block, but the arm declares explicit search alone",
            ]);
        }
    });

    test("a statement captured in one session owes a later session's project-memory block", () => {
        const capture = (session: string) => {
            seq += 1;
            return { seq, component: "memory_capture", session, turn: "e-1" } as ReturnType<
                typeof call
            >;
        };
        const block = "<project-memory>\n- User stated: Use port 4321.\n</project-memory>";
        const first = call("s-1", "e-1", "Use port 4321.");
        const captured = capture("s-1");
        const later = call("s-2", "e-3", "Which port?", block);
        const due = observeDelivery([first, captured, later], parts(), [], order, ["sim-s-1"]);
        expect(due).toMatchObject({
            memory_blocks: 1,
            sessions: 2,
            memory_due: true,
            due_blocks: 1,
            due_sessions: 1,
            covered_sessions: 1,
            uncovered_sessions: [],
        });
        // Coverage counts sessions: one owing request with a block covers its session, and a
        // session whose owing requests all lack one stays uncovered.
        const bare = call("s-2", "e-3", "Which port again?");
        const missed = call("s-3", "e-4", "Which port now?");
        const coverage = observeDelivery(
            [first, captured, later, bare, missed],
            parts(),
            [],
            order,
            ["sim-s-1"],
        );
        expect(coverage).toMatchObject({
            due_blocks: 1,
            due_sessions: 2,
            covered_sessions: 1,
            uncovered_sessions: ["s-3"],
        });
        // A later session of another project owes nothing: the statement belongs to its project.
        const projects = new Map([
            ["s-1", "mini-redis"],
            ["s-2", "elysia"],
        ]);
        const elsewhere = observeDelivery(
            [first, captured, later],
            parts(),
            [],
            order,
            ["sim-s-1"],
            projects,
        );
        expect(elsewhere.memory_due).toBe(false);
        // Only the capture's own session followed it, so no block is owed yet.
        const same = observeDelivery(
            [first, captured, call("s-1", "e-2", "Which port?")],
            parts(),
            [],
            order,
            ["sim-s-1"],
        );
        expect(same).toMatchObject({ memory_blocks: 0, sessions: 1, memory_due: false });
        // A request of a later session that came before the capture owes nothing either.
        const early = observeDelivery(
            [first, call("s-2", "e-3", "Which port?"), capture("s-1")],
            parts(),
            [],
            order,
            ["sim-s-1"],
        );
        expect(early.memory_due).toBe(false);
        // OpenCode's own session ids map onto no run session, so any capturing session stands, as
        // for a statement whose session is unknown.
        const opencode = observeDelivery([first, captured, later], parts(), [], order, ["ses_x"]);
        expect(opencode.memory_due).toBe(true);
        const unknown = observeDelivery([first, captured, later], parts(), [], order, [null]);
        expect(unknown.memory_due).toBe(true);
        // Records are sequenced at completion: a request that started before the capture ended
        // owes nothing, even when it ended after it.
        const overlap = observeDelivery(
            [
                { ...first, started_wall_ms: 0, wall_ms: 10 },
                { ...call("s-2", "e-3", "Which port?"), started_wall_ms: 15, wall_ms: 40 },
                { ...capture("s-1"), started_wall_ms: 12, wall_ms: 20 },
            ].sort((a, b) => a.wall_ms - b.wall_ms),
            parts(),
            [],
            order,
            ["sim-s-1"],
        );
        expect(overlap.memory_due).toBe(false);
        expect(observeDelivery([first, captured, later], parts(), [], order, []).memory_due).toBe(
            false,
        );
    });

    test("a statement whose memory is disputed owes no block, and a live statement beside it does", () => {
        // A final Kernel store with the columns the statement reader takes. Capture writes a
        // statement record (`stm_*`) and an `approve` admission decision on the memory that names
        // the record as its approval; the reviewer's dispute is a `mark_disputed` admission
        // decision on the memory, which leaves the record live.
        const kernel = (name: string, disputed: string[], live: string[]) => {
            const path = join(dir, `${name}.sqlite`);
            const db = new Database(path);
            db.run("create table commit_log(commit_seq integer primary key)");
            db.run("insert into commit_log values (1), (2)");
            db.run(
                "create table object_registry(object_id text primary key, source_id text, created_commit_seq integer, invalidated_commit_seq integer)",
            );
            db.run(
                "create table decisions(object_id text, decision_payload blob, created_commit_seq integer, decision_kind text)",
            );
            db.run(
                "create table admission_decisions(admission_decision_id text primary key, subject_object_id text, approval_object_id text, disposition text, commit_seq integer)",
            );
            for (const session of [...disputed, ...live]) {
                const payload = JSON.stringify({
                    summary: "User stated: Use port 4321.",
                    rationale: JSON.stringify({ session, memory: `mem_${session}` }),
                });
                db.run("insert into decisions values (?, ?, 1, 'adr_accepted')", [
                    `stm_${session}`,
                    new TextEncoder().encode(payload),
                ]);
                db.run("insert into object_registry values (?, ?, 1, null), (?, ?, 1, null)", [
                    `stm_${session}`,
                    `memory_capture_statement:${session}`,
                    `mem_${session}`,
                    "memory_capture",
                ]);
                db.run("insert into admission_decisions values (?, ?, ?, 'active', 1)", [
                    `1:approve:${session}`,
                    `mem_${session}`,
                    `stm_${session}`,
                ]);
            }
            for (const session of disputed) {
                db.run("insert into admission_decisions values (?, ?, null, 'disputed', 2)", [
                    `2:dispute:${session}`,
                    `mem_${session}`,
                ]);
            }
            db.close();
            return path;
        };
        const capture = (session: string) => {
            seq += 1;
            return { seq, component: "memory_capture", session, turn: "e-1" } as ReturnType<
                typeof call
            >;
        };
        // Three sessions without a block; captures ran in the first two.
        const calls = [
            call("s-1", "e-1", "Use port 4321."),
            capture("s-1"),
            call("s-2", "e-2", "Which port?"),
            capture("s-2"),
            call("s-3", "e-3", "Which port now?"),
        ];
        const owed = (path: string) => {
            const statements = readStatements(path);
            const sessions = [
                ...(statements?.sessions ?? []),
                ...Array(statements?.unattributed ?? 0).fill(null),
            ];
            return {
                read: [statements?.count, statements?.disputed_statements, statements?.error],
                delivery: observeDelivery(calls, parts(), [], order, sessions),
            };
        };
        // The one statement, captured in s-1, is disputed: no later session owes a block.
        const alone = owed(kernel("alone", ["sim-s-1"], []));
        expect(alone.read).toEqual([1, 1, null]);
        expect(alone.delivery).toMatchObject({
            memory_due: false,
            due_sessions: 0,
            uncovered_sessions: [],
        });
        // With a live statement captured in s-2 beside it, s-3 owes for that one, and s-2 owes
        // nothing for the disputed one.
        const beside = owed(kernel("beside", ["sim-s-1"], ["sim-s-2"]));
        expect(beside.read).toEqual([2, 1, null]);
        expect(beside.delivery).toMatchObject({
            memory_due: true,
            due_sessions: 1,
            uncovered_sessions: ["s-3"],
        });
        // Both statements live: every later session owes.
        const both = owed(kernel("both", [], ["sim-s-1", "sim-s-2"]));
        expect(both.read).toEqual([2, 0, null]);
        expect(both.delivery).toMatchObject({
            due_sessions: 2,
            uncovered_sessions: ["s-2", "s-3"],
        });
    });

    test("a body that cannot be rebuilt leaves oracle and explicit-search delivery unproven", () => {
        const broken = { ...call("s-1", "e-2", "Which alias?") };
        broken.request = { ...(broken.request as NonNullable<typeof broken.request>), bytes: 1 };
        expect(check("host-oracle", [broken], [note])).toContain(
            "1 agent request bodies cannot be rebuilt to check oracle-context delivery",
        );
        expect(check("eidnara-search", [broken], [])).toEqual([
            "1 agent request bodies cannot be rebuilt to check explicit-search delivery",
        ]);
        expect(check("host", [broken], [])).toEqual([
            "1 agent request bodies cannot be rebuilt to check none delivery",
        ]);
    });
});

describe("arm order under a qualification", () => {
    const at = (seed: number, arms?: string[], host?: string) =>
        armOrder({ tier: "S", seed, arms, qualification: "Q", host });

    test("each seed runs its registered order, and a subset keeps it", () => {
        expect(at(101)).toEqual(["host", "eidnara", "host-oracle"]);
        expect(at(102)).toEqual(["host-oracle", "eidnara", "host"]);
        expect(at(102, ["host", "host-oracle"])).toEqual(["host-oracle", "host"]);
        expect(armOrder({ tier: "S", seed: 101 })).toEqual(["host", "eidnara", "eidnara-kl"]);
    });

    test("seed 102 runs the whole-scenario A/A controls beside their arms, and hold-out 103 its own arms", () => {
        expect(at(102, ["host-oracle", "eidnara", "eidnara~aa", "host", "host~aa"])).toEqual([
            "host-oracle",
            "eidnara",
            "eidnara~aa",
            "host",
            "host~aa",
        ]);
        expect(at(102, ["host", "host~aa"])).toEqual(["host", "host~aa"]);
        expect(() => at(102, ["host-oracle~aa", "host-oracle"])).toThrow(/arms not in/);
        expect(at(103)).toEqual(["eidnara", "host"]);
        expect(at(103, ["host"])).toEqual(["host"]);
    });

    test("an unregistered arm, a refused arm, a foreign host, and a tier mismatch are refused", () => {
        expect(() => at(101, ["eidnara-kl"])).toThrow(/arms not in the qualification Q order/);
        expect(() => at(101, ["eidnara-search"])).toThrow(/arms not in the qualification Q order/);
        const fixture = DAEMON_VARIANTS["direct-host-fixture"];
        fixture.memory_injection = "always-on";
        try {
            expect(() => at(101, ["eidnara-search"])).toThrow(
                /arm capability refused: eidnara-search \(explicit-search-only\) needs memory_injection=switchable/,
            );
        } finally {
            fixture.memory_injection = "switchable";
        }
        expect(() => at(101, ["host~aa"])).toThrow(/arms not in the qualification Q order/);
        expect(() => at(103, ["host-oracle"])).toThrow(/arms not in the qualification Q order/);
        expect(() => at(103, ["eidnara~aa"])).toThrow(/arms not in the qualification Q order/);
        expect(() => at(104)).toThrow(/seed 104 is not pre-registered for qualification Q/);
        expect(() => at(101, undefined, "opencode")).toThrow(/qualification Q runs no opencode/);
        expect(() => armOrder({ tier: "M", seed: 201, qualification: "Q" })).toThrow(
            /qualification Q runs over tier S, not M/,
        );
        expect(() => armOrder({ tier: "S", seed: 101, qualification: "Z" })).toThrow(/Z\.json/);
    });
});

describe("persisted runs under a qualification", () => {
    const ref = { id: "Q", sha256: qualificationHash(Q) };

    test("the manifest, the scenario, and the registration name one qualification and host", () => {
        const at101 = { tier: "S" as const, host: "pi", seed: 101, order: ["host"] };
        expect(admittedArms({ ...at101, qualification: ref }, qualified)).toEqual({
            run: ["host", "eidnara", "host-oracle"],
            pairs: [],
        });
        expect(admittedArms({ tier: "S", host: "pi", qualification: null }, tier).run).toEqual([
            "host",
            "eidnara",
            "eidnara-kl",
        ]);
        expect(() => admittedArms({ tier: "S", host: "pi", qualification: ref }, tier)).toThrow(
            /compiled under qualification none, but the manifest names/,
        );
        expect(() => admittedArms({ tier: "S", host: "pi" }, qualified)).toThrow(
            /but the manifest names none/,
        );
        expect(() =>
            admittedArms({ ...at101, host: "opencode", qualification: ref }, qualified),
        ).toThrow(/qualification Q runs no opencode host/);
        // The manifest's prompt-caching condition is its registration's: Q and a tier run register off.
        expect(
            admittedArms({ ...at101, qualification: ref, prompt_caching: "off" }, qualified).run,
        ).toEqual(["host", "eidnara", "host-oracle"]);
        expect(() =>
            admittedArms({ ...at101, qualification: ref, prompt_caching: "on" }, qualified),
        ).toThrow(/records prompt caching on, but Q registers off/);
        expect(() =>
            admittedArms(
                { tier: "S", host: "pi", qualification: null, prompt_caching: "on" },
                tier,
            ),
        ).toThrow(/records prompt caching on, but tier S registers off/);
        expect(() =>
            admittedArms({ tier: "S", host: "pi", qualification: ref }, qualified),
        ).toThrow(/qualification Q runs no seed undefined/);
        const run = (seed: number, order: string[], compiled = seed) =>
            admittedArms(
                { tier: "S", host: "pi", seed, order, qualification: ref },
                { manifest: { ...qualified.manifest, seed: compiled } },
            );
        expect(() => run(102, ["host-oracle"], 101)).toThrow(
            /compiled for seed 101, but the manifest names 102/,
        );
        expect(run(102, ["host-oracle", "host"]).run).toContain("host-oracle");
        expect(() => run(102, ["host", "host-oracle"])).toThrow(/is not a subsequence/);
        expect(() => run(201, ["host"])).toThrow(/qualification Q runs no seed 201/);
        expect(run(102, ["eidnara", "eidnara~aa", "host", "host~aa"])).toEqual({
            run: ["host", "eidnara", "host-oracle"],
            pairs: [
                ["host", "host"],
                ["eidnara", "eidnara"],
            ],
        });
        expect(() => run(102, ["eidnara~aa", "eidnara"])).toThrow(/is not a subsequence/);
        expect(() => run(101, ["host", "host~aa"])).toThrow(/is not a subsequence/);
        expect(run(103, ["eidnara", "host"])).toEqual({ run: ["host", "eidnara"], pairs: [] });
        expect(() => run(103, ["host", "eidnara"])).toThrow(/is not a subsequence/);
        expect(() => run(103, ["host-oracle"])).toThrow(/is not a subsequence/);
        const stale = { ...ref, sha256: "0".repeat(64) };
        const scenario = {
            manifest: { ...qualified.manifest, qualification_sha256: stale.sha256 },
        };
        expect(() => admittedArms({ tier: "S", qualification: stale }, scenario)).toThrow(
            /prereg\/Q.json changed since the run recorded/,
        );
    });
});
