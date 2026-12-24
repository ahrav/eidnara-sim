import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
    appendFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { constants, connect as http2Connect } from "node:http2";
import { connect as tcp } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { decodeMessages } from "../../tests/eventstream-decode";
import { sha256Hex } from "../prereg/canonical";
import { Rng } from "../rng";
import type { FaultType } from "../scenario/faults";
import { classify } from "./classify";
import { crc32, encodeError, encodeEvent, encodeMessage, wireJson } from "./eventstream";
import {
    BACKGROUND,
    backoffMs,
    bedrockUpstream,
    type CallStarted,
    Gateway,
    type Scope,
    sendWithRetry,
    type Upstream,
    wireBase64,
} from "./gateway";
import {
    episodeStream,
    excludedFromFaultMetrics,
    FaultInjector,
    type ProxyFault,
    restoreOrder,
    type Sink,
    writeFault,
    wrongToolInput,
} from "./inject";
import { type CallRecord, RecordWriter, recordProblems } from "./records";

/** A slow_stream fault delays each event by SLOW_DELAY_MS; the host classifies a status-200 answer as slow when any gap is at least SLOW_SEEN_MS. */
const SLOW_DELAY_MS = 100;
const SLOW_SEEN_MS = 70;
/** The host's 300 ms timeout expires before the provider_timeout fault's 2,000 ms timeout; other fault types get 2,000 ms. */
const HOST_TIMEOUT_MS = (type: FaultType) => (type === "provider_timeout" ? 300 : 2_000);

const AGENT_BODY = {
    system: [{ text: "You are a coding agent." }],
    messages: [{ role: "user", content: [{ text: "Fix the bug." }] }],
    toolConfig: { tools: [{ toolSpec: { name: "bash" } }] },
};
/** One request of each stage of Eidnara's memory reviewer (`tests/fixtures/reviewer/README.md`). */
const REVIEWER: Record<"stage1" | "stage2", ReviewerBody> = JSON.parse(
    readFileSync(join(import.meta.dir, "../../tests/fixtures/reviewer/requests.json"), "utf8"),
);
type ReviewerBody = {
    system: { text: string }[];
    messages: { role: string; content: { text: string }[] }[];
    inferenceConfig: { maxTokens: number };
};
const SUMMARIZER_BODY = {
    system: [{ text: "Summarize." }],
    messages: [{ role: "user", content: [{ text: "<new_messages>\n[1] U: hi\n</new_messages>" }] }],
};

function scriptedUpstream(failures = 0): Upstream & { calls: number } {
    const up = {
        calls: 0,
        async converse(_m: string, _b: unknown, streaming: boolean) {
            up.calls++;
            if (up.calls <= failures) {
                throw Object.assign(new Error("slow down"), {
                    name: "ThrottlingException",
                    $metadata: { httpStatusCode: 429 },
                });
            }
            const usage = {
                inputTokens: 11,
                outputTokens: 7,
                cacheReadInputTokens: 5,
                cacheWriteInputTokens: 3,
            };
            if (!streaming) {
                const message = { role: "assistant", content: [{ text: "done" }] };
                return { json: { output: { message }, stopReason: "end_turn", usage } };
            }
            async function* events() {
                yield { messageStart: { role: "assistant" } };
                yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "done" } } };
                yield { contentBlockStop: { contentBlockIndex: 0 } };
                yield { messageStop: { stopReason: "end_turn" } };
                yield { metadata: { usage, metrics: { latencyMs: 3 } } };
            }
            return { events: events() };
        },
    };
    return up;
}

interface HostResult {
    status: number;
    events: { type: string; member: Record<string, unknown> }[];
    gaps: number[];
    ms: number;
    timedOut: boolean;
}

function restore(injector: FaultInjector, records: readonly CallRecord[]): void {
    for (const r of [...records].sort(restoreOrder)) injector.restoreRecord(r);
}

async function hostCall(
    url: string,
    body: unknown,
    timeoutMs: number,
    header?: string,
    model = "m",
): Promise<HostResult> {
    const result: HostResult = { status: 0, events: [], gaps: [], ms: 0, timedOut: false };
    const t0 = performance.now();
    try {
        const response = await fetch(`${url}/model/${model}/converse-stream`, {
            method: "POST",
            body: JSON.stringify(body),
            headers: header ? { "x-sim-component": header } : {},
            signal: AbortSignal.timeout(timeoutMs),
            keepalive: false,
        });
        result.status = response.status;
        const reader = response.body?.getReader();
        let buffer = Buffer.alloc(0);
        let last = performance.now();
        while (reader) {
            const { value, done } = await reader.read();
            if (done) break;
            const now = performance.now();
            result.gaps.push(now - last);
            last = now;
            buffer = Buffer.concat([buffer, Buffer.from(value)]);
        }
        if (response.status === 200) {
            for (const m of decodeMessages(buffer)) {
                const type =
                    m.headers[":event-type"] ??
                    m.headers[":exception-type"] ??
                    m.headers[":error-code"] ??
                    "";
                const payload = m.payload.toString("utf8");
                result.events.push({ type, member: payload ? JSON.parse(payload) : {} });
            }
        }
    } catch (caught) {
        result.timedOut = (caught as Error).name === "TimeoutError";
    }
    result.ms = performance.now() - t0;
    return result;
}

function hostSees(type: FaultType, r: HostResult): boolean {
    const stopReason = r.events.find((e) => e.type === "messageStop")?.member.stopReason;
    const has = (t: string) => r.events.some((e) => e.type === t);
    switch (type) {
        case "provider_429":
            return r.status === 429;
        case "provider_5xx":
            return r.status >= 500;
        case "provider_timeout":
            return r.timedOut && r.ms >= HOST_TIMEOUT_MS(type) - 20;
        case "truncated_length": {
            const delta = r.events.find((e) => e.type === "contentBlockDelta")?.member.delta as
                | { text?: string }
                | undefined;
            return stopReason === "max_tokens" && delta?.text === "The change is partly";
        }
        case "truncated_no_length":
            return r.status === 200 && has("contentBlockDelta") && !has("messageStop");
        case "empty_content":
            return stopReason === "end_turn" && !has("contentBlockDelta");
        case "schema_wrong_tool_call": {
            const input = r.events.find((e) => e.type === "contentBlockDelta")?.member.delta as
                | { toolUse?: { input?: string } }
                | undefined;
            const raw = input?.toolUse?.input ?? "";
            try {
                JSON.parse(raw);
                return false;
            } catch {
                return raw.length > 0;
            }
        }
        case "slow_stream":
            return r.status === 200 && Math.max(...r.gaps) >= SLOW_SEEN_MS;
        default:
            return false;
    }
}

const PROVIDER_TYPES: FaultType[] = [
    "provider_429",
    "provider_5xx",
    "provider_timeout",
    "truncated_length",
    "truncated_no_length",
    "empty_content",
    "schema_wrong_tool_call",
    "slow_stream",
];
const STRATEGIES = {
    single: { count: 1 },
    burst: { count: 3 },
    intermittent: { probability: 0.3, calls: 10 },
    persistent: {},
} as const;

let gateways: Gateway[] = [];
afterEach(async () => {
    await Promise.all(gateways.map((g) => g.stop()));
    gateways = [];
});

async function start(
    fault: ProxyFault | null,
    upstream: Upstream = scriptedUpstream(),
    windowMs = 5_000,
    requestDeadlineMs?: number,
) {
    const records = new RecordWriter(null);
    const injector = new FaultInjector(fault ? [fault] : [], new Rng(7), windowMs);
    const started: CallStarted[] = [];
    const downstream: Record<string, unknown>[] = [];
    let scenario = 1_000;
    const scope = { arm: "eidnara", session: "s-0001", turn: "e-000001" };
    const gateway = new Gateway({
        upstream,
        records,
        injector,
        rng: new Rng(42),
        clock: { scenarioMs: () => (scenario += 10) },
        scope: () => ({ ...scope }),
        observe: (e) => started.push(e),
        downstream: (e) => downstream.push(e),
        requestDeadlineMs,
    });
    await gateway.start();
    gateways.push(gateway);
    const setArm = (arm: string) => {
        scope.arm = arm;
    };
    return {
        gateway,
        records,
        injector,
        started,
        downstream,
        setArm,
        url: gateway.urls[0] as string,
    };
}

async function hostCallJson(url: string, body: unknown, timeoutMs: number): Promise<JsonResult> {
    const result: JsonResult = { status: 0, json: null, text: "", ms: 0, timedOut: false };
    const t0 = performance.now();
    try {
        const response = await fetch(`${url}/model/m/converse`, {
            method: "POST",
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
            keepalive: false,
        });
        result.status = response.status;
        result.text = await response.text();
        try {
            result.json = JSON.parse(result.text);
        } catch {
            result.json = null;
        }
    } catch (caught) {
        result.timedOut = (caught as Error).name === "TimeoutError";
    }
    result.ms = performance.now() - t0;
    return result;
}

interface JsonResult {
    status: number;
    json: {
        stopReason?: string;
        output?: { message?: { content?: Record<string, unknown>[] } };
    } | null;
    text: string;
    ms: number;
    timedOut: boolean;
}

function hostSeesJson(type: FaultType, r: JsonResult): boolean {
    const content = r.json?.output?.message?.content ?? [];
    switch (type) {
        case "provider_429":
            return r.status === 429;
        case "provider_5xx":
            return r.status >= 500;
        case "provider_timeout":
            return r.timedOut && r.ms >= HOST_TIMEOUT_MS(type) - 20;
        case "truncated_length":
            return (
                r.json?.stopReason === "max_tokens" &&
                content.some((c) => c.text === "The change is partly")
            );
        case "truncated_no_length":
            return r.status === 200 && r.json === null && r.text.length > 0;
        case "empty_content":
            return r.json?.stopReason === "end_turn" && content.length === 0;
        case "schema_wrong_tool_call": {
            const use = content.find((c) => c.toolUse)?.toolUse as { input?: unknown } | undefined;
            return typeof use?.input === "string";
        }
        case "slow_stream":
            return r.status === 200 && r.ms >= SLOW_SEEN_MS;
        default:
            return false;
    }
}

const INTERMITTENT_SEQUENCE = (() => {
    const rng = episodeStream(new Rng(7), "fault-000");
    return Array.from({ length: 10 }, () => rng.next() < 0.3);
})();

describe("fault composition at the proxy sink", () => {
    for (const route of ["converse-stream", "converse"] as const) {
        for (const type of PROVIDER_TYPES) {
            for (const [strategy, base] of Object.entries(STRATEGIES)) {
                test(`${route} ${type} / ${strategy}: the host sees the fault, the proxy did not retry, and the host's next call lands in the window`, async () => {
                    const params = {
                        ...base,
                        timeout_ms: 2_000,
                        delay_ms: SLOW_DELAY_MS,
                    } as Record<string, number>;
                    const fault = { id: "fault-000", type, strategy, params } as ProxyFault;
                    const { gateway, records, injector, url } = await start(fault);
                    injector.arm("fault-000", "eidnara");
                    const seen: boolean[] = [];
                    const timeoutMs = HOST_TIMEOUT_MS(type);
                    for (let call = 0; call < 12; call++) {
                        if (route === "converse")
                            seen.push(
                                hostSeesJson(type, await hostCallJson(url, AGENT_BODY, timeoutMs)),
                            );
                        else seen.push(hostSees(type, await hostCall(url, AGENT_BODY, timeoutMs)));
                    }
                    if (strategy === "persistent") injector.disarm("fault-000", "eidnara");
                    const after = await hostCall(url, AGENT_BODY, timeoutMs);
                    while (gateway.inFlight > 0) await Bun.sleep(10);
                    expect(hostSees(type, after)).toBe(false);
                    expect(records.records).toHaveLength(13);
                    const last = [...records.records].sort(
                        (x, y) => x.started_wall_ms - y.started_wall_ms || x.seq - y.seq,
                    )[12];
                    expect(last?.fault_ref).toBeNull();
                    const injected = records.records.filter((r) => r.fault_ref === "fault-000");
                    const expected =
                        strategy === "single"
                            ? [true, ...Array(11).fill(false)]
                            : strategy === "burst"
                              ? [true, true, true, ...Array(9).fill(false)]
                              : strategy === "persistent"
                                ? Array(12).fill(true)
                                : [...INTERMITTENT_SEQUENCE, false, false];
                    expect(seen).toEqual(expected);
                    const byStart = [...records.records].sort(
                        (x, y) => x.started_wall_ms - y.started_wall_ms || x.seq - y.seq,
                    );
                    const hits = byStart.slice(0, 12).map((r) => r.fault_ref === "fault-000");
                    expect(hits).toEqual(expected);
                    for (const r of injected) expect(r.proxy_retries).toBe(0);
                    const report = injector.report("eidnara");
                    expect(report[0]?.status).toBe("fired");
                    expect(report[0]?.proxy_retried).toBe(false);
                    expect(excludedFromFaultMetrics(report)).toBe(false);
                    const firstAt = hits.indexOf(true);
                    const first = byStart[firstAt] as CallRecord;
                    const next = records.records.find(
                        (r) => r.seq === report[0]?.host_observed_seq[0],
                    );
                    expect(next?.seq).not.toBe(first.seq);
                    expect(next?.component).toBe("agent");
                    expect((next?.started_wall_ms ?? -1) >= first.started_wall_ms).toBe(true);
                    expect(
                        (next?.started_wall_ms ?? Infinity) - first.started_wall_ms,
                    ).toBeLessThanOrEqual(5_000);
                }, 60_000);
            }
        }
    }

    test("a persistent fault armed past the window is fired by its own faulted retries", async () => {
        const fault = {
            id: "p",
            type: "provider_429",
            strategy: "persistent",
            params: {},
        } as ProxyFault;
        const { injector, url } = await start(fault, scriptedUpstream(), 100);
        injector.arm("p", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        await Bun.sleep(150);
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report()[0]?.status).toBe("untriggered");
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report()[0]).toMatchObject({
            status: "fired",
            injected_seq: [0, 1, 2],
            host_observed_seq: [2],
        });
    });

    test("a fast call from another component past the window leaves an in-flight agent call to witness", async () => {
        const slowAgent: Upstream = {
            async converse(m, b, s, signal) {
                if (b.toolConfig) await Bun.sleep(300);
                return scriptedUpstream().converse(m, b, s, signal);
            },
        };
        const fault = { id: "f", type: "provider_429", strategy: "single", params: { count: 1 } };
        const { injector, url } = await start(fault as ProxyFault, slowAgent, 100);
        injector.arm("f", "eidnara");
        expect((await hostCall(url, AGENT_BODY, 1_000)).status).toBe(429);
        const agent = hostCall(url, AGENT_BODY, 2_000);
        await Bun.sleep(150);
        expect((await hostCall(url, SUMMARIZER_BODY, 1_000)).status).toBe(200);
        expect((await agent).status).toBe(200);
        expect(injector.report()[0]).toMatchObject({ status: "fired", host_observed_seq: [2] });
    });

    test("an injected truncated reply records the text the host saw", async () => {
        const fault = {
            id: "t",
            type: "truncated_length",
            strategy: "burst",
            params: { count: 2 },
        } as ProxyFault;
        const { injector, records, url } = await start(fault);
        injector.arm("t", "eidnara");
        await hostCall(url, AGENT_BODY, 2_000);
        await hostCallJson(url, AGENT_BODY, 2_000);
        expect(records.records.map((r) => [r.fault_ref, r.response_text])).toEqual([
            ["t", "The change is partly"],
            ["t", "The change is partly"],
        ]);
    });

    test("an injected empty reply records an empty response text", async () => {
        const fault = {
            id: "e",
            type: "empty_content",
            strategy: "single",
            params: {},
        } as ProxyFault;
        const { injector, records, url } = await start(fault);
        injector.arm("e", "eidnara");
        await hostCallJson(url, AGENT_BODY, 2_000);
        expect(records.records[0]?.fault_ref).toBe("e");
        expect(records.records[0]?.response_text).toBe("");
        expect(records.records[0]?.response_sha256).toBe(sha256Hex(""));
    });

    test("an injected provider error records no response text", async () => {
        const fault = {
            id: "p",
            type: "provider_429",
            strategy: "single",
            params: {},
        } as ProxyFault;
        const { injector, records, url } = await start(fault);
        injector.arm("p", "eidnara");
        await hostCallJson(url, AGENT_BODY, 2_000);
        expect(records.records[0]?.fault_ref).toBe("p");
        expect(records.records[0]?.response_text).toBeUndefined();
        expect(records.records[0]?.response_sha256).toBeUndefined();
    });

    test("slow_stream over an upstream that throttles first records the proxy's retry", async () => {
        const fault = {
            id: "s",
            type: "slow_stream",
            strategy: "single",
            params: { count: 1, delay_ms: 10 },
        } as ProxyFault;
        const { injector, records, url } = await start(fault, scriptedUpstream(1));
        injector.arm("s", "eidnara");
        await hostCall(url, AGENT_BODY, 20_000);
        await hostCall(url, AGENT_BODY, 20_000);
        expect(records.records[0]?.proxy_retries).toBe(1);
        expect(injector.report("eidnara")[0]?.proxy_retried).toBe(true);
    }, 30_000);

    test("a fault applies only to the agent component", async () => {
        const { records, injector, url } = await start({
            id: "f",
            type: "provider_429",
            strategy: "single",
            params: { count: 1 },
        });
        injector.arm("f", "eidnara");
        expect((await hostCall(url, SUMMARIZER_BODY, 1_000)).status).toBe(200);
        expect((await hostCall(url, AGENT_BODY, 1_000)).status).toBe(429);
        expect(records.records.map((r) => [r.component, r.fault_ref])).toEqual([
            ["history_summarizer", null],
            ["agent", "f"],
        ]);
    });

    test("the non-stream wrong tool call violates a typed required property, or adds an undeclared argument", async () => {
        const schema = {
            type: "object",
            properties: { command: { type: "string" }, timeout: { type: "number" } },
            required: ["command", "timeout"],
            additionalProperties: true,
        };
        expect(wrongToolInput({ name: "bash", inputSchema: { json: schema } })).toEqual({
            command: 0,
            timeout: "not a value of the declared type",
        });
        expect(wrongToolInput({ name: "bash" })).toBe("{not json");
        const union = {
            type: "object",
            properties: { v: { type: ["string", "number"] }, w: { type: ["boolean", "null"] } },
            required: ["v", "w"],
        };
        expect(wrongToolInput({ name: "t", inputSchema: { json: union } })).toEqual({
            v: true,
            w: 0,
        });
        const permissive = { type: "object", additionalProperties: true };
        expect(wrongToolInput({ name: "t", inputSchema: { json: permissive } })).toBe("{not json");
        const tooled = {
            ...AGENT_BODY,
            toolConfig: { tools: [{ toolSpec: { name: "bash", inputSchema: { json: schema } } }] },
        };
        const fault = {
            id: "w",
            type: "schema_wrong_tool_call",
            strategy: "single",
            params: { count: 1 },
        } as ProxyFault;
        const { injector, url } = await start(fault);
        injector.arm("w", "eidnara");
        const r = await hostCallJson(url, tooled, 2_000);
        const use = r.json?.output?.message?.content?.find((c) => c.toolUse)?.toolUse as
            | { name: string; input: Record<string, unknown> }
            | undefined;
        expect(use).toEqual({
            toolUseId: "tooluse_injected",
            name: "bash",
            input: { command: 0, timeout: "not a value of the declared type" },
        } as never);
    });
});

describe("witnesses", () => {
    test("each arm starts an intermittent fault from the same seeded draws and keeps its own witness", () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_5xx",
            strategy: "intermittent",
            params: { count: 40, probability: 0.5 },
        };
        const draws = (injector: FaultInjector, arm: string) => {
            injector.reset();
            injector.arm("f", arm);
            return Array.from(
                { length: 20 },
                (_, i) => injector.take("agent", i, performance.now(), arm) !== null,
            );
        };
        const injector = new FaultInjector([fault], new Rng(7), 1_000);
        const first = draws(injector, "host");
        const second = draws(injector, "host~aa");
        expect(second).toEqual(first);
        expect(injector.report().map((w) => w.arm)).toEqual(["host", "host~aa"]);
    });

    test("stop waits for an aborted in-flight handler to write its record", async () => {
        const blocking: Upstream = {
            async converse(_m, _b, _s, signal) {
                await new Promise<void>((done) => signal.addEventListener("abort", () => done()));
                await Bun.sleep(80);
                throw Object.assign(new Error("aborted"), { name: "AbortError" });
            },
        };
        const { gateway, records, started, url } = await start(null, blocking);
        const call = hostCall(url, AGENT_BODY, 5_000);
        while (started.length === 0) await Bun.sleep(5);
        await gateway.stop();
        expect(records.records).toHaveLength(1);
        expect(records.records[0]?.error).toMatch(/AbortError/);
        await call;
    });

    test("an armed fault with no later host call is untriggered and excludes the run", async () => {
        const { injector, url } = await start({
            id: "f",
            type: "provider_5xx",
            strategy: "single",
            params: { count: 1 },
        });
        injector.arm("f", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        const [w] = injector.report("eidnara");
        expect(w?.injected_seq.length).toBe(1);
        expect(w?.status).toBe("untriggered");
        expect(excludedFromFaultMetrics(injector.report("eidnara"))).toBe(true);
    });

    test("a resumed injector rebuilds its witnesses from the persisted call records", async () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_5xx",
            strategy: "single",
            params: { count: 1 },
        };
        const { injector, records, url } = await start(fault);
        injector.arm("f", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report("eidnara")[0]?.status).toBe("fired");
        const resumed = new FaultInjector([fault], new Rng(7), 5_000);
        restore(resumed, records.records);
        expect(resumed.report("eidnara")[0]).toMatchObject({
            status: "fired",
            armed: true,
            injected_seq: [0],
            host_observed_seq: [1],
        });
        expect(excludedFromFaultMetrics(resumed.report("eidnara"))).toBe(false);
    });

    test("witnesses are kept per arm: one arm's injection and retry do not fire another arm's", async () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_5xx",
            strategy: "single",
            params: { count: 1 },
        };
        const { injector, setArm, url } = await start(fault);
        setArm("host");
        injector.arm("f", "host");
        await hostCall(url, AGENT_BODY, 1_000);
        setArm("eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report("host")[0]).toMatchObject({
            arm: "host",
            status: "untriggered",
            injected_seq: [0],
            host_observed_seq: [],
        });
        expect(injector.report("eidnara")[0]).toMatchObject({
            arm: "eidnara",
            armed: false,
            status: "untriggered",
        });
        setArm("host");
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report("host")[0]).toMatchObject({
            status: "fired",
            host_observed_seq: [2],
        });
        expect(injector.report("eidnara")[0]?.status).toBe("untriggered");
    });

    test("arming after restore continues a burst from the injections already made", async () => {
        const fault: ProxyFault = {
            id: "b",
            type: "provider_5xx",
            strategy: "burst",
            params: { count: 3 },
        };
        const { injector, records, url } = await start(fault);
        injector.arm("b", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        const resumed = new FaultInjector([fault], new Rng(7), 5_000);
        restore(resumed, records.records);
        resumed.arm("b", "eidnara");
        expect(resumed.take("agent", 10, performance.now(), "eidnara")?.id).toBe("b");
        expect(resumed.take("agent", 11, performance.now(), "eidnara")?.id).toBe("b");
        expect(resumed.take("agent", 12, performance.now(), "eidnara")).toBeNull();
    });

    test("the witnessed retry is the first later call to start, even when a later one completes first", async () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_5xx",
            strategy: "single",
            params: { count: 1 },
        };
        const releases: Array<() => void> = [];
        const slowFirst: Upstream = {
            async converse(m, b, streaming, signal) {
                if (releases.length === 0) {
                    await new Promise<void>((done) => releases.push(done));
                }
                return scriptedUpstream().converse(m, b, streaming, signal);
            },
        };
        const { injector, records, started, url } = await start(fault, slowFirst);
        injector.arm("f", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        const first = hostCall(url, AGENT_BODY, 5_000);
        while (started.length < 2) await Bun.sleep(5);
        await hostCall(url, AGENT_BODY, 1_000);
        releases[0]?.();
        await first;
        expect(records.records.map((r) => r.arrival)).toEqual([0, 2, 1]);
        expect(injector.report("eidnara")[0]).toMatchObject({
            status: "fired",
            host_observed_seq: [2],
        });
    });

    test("a later-started call that completes first does not expire an earlier eligible retry", () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_5xx",
            strategy: "single",
            params: { count: 1 },
        };
        const injector = new FaultInjector([fault], new Rng(7), 5_000);
        injector.arm("f", "eidnara");
        const base = { ...RECORD, arm: "eidnara" };
        expect(injector.take("agent", 0, performance.now(), "eidnara")?.id).toBe("f");
        const at = Date.now();
        injector.observe(
            { ...base, seq: 0, wall_ms: at, fault_ref: "f", started_wall_ms: at },
            0,
            performance.now(),
        );
        const slowRetry = { ...base, seq: 2, wall_ms: at + 9_000, started_wall_ms: at + 1_000 };
        const laterBackground = {
            ...base,
            seq: 1,
            wall_ms: at + 8_000,
            component: "memory_capture" as const,
            started_wall_ms: at + 7_000,
        };
        injector.observe(laterBackground, 2, performance.now());
        injector.observe(slowRetry, 1, performance.now());
        expect(injector.report("eidnara")[0]).toMatchObject({
            status: "fired",
            host_observed_seq: [2],
        });
    });

    test("restore matches observations by request start, not by record order", () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_timeout",
            strategy: "single",
            params: { count: 1 },
        };
        const at = Date.now();
        const base = { ...RECORD, arm: "eidnara" };
        const retryFirst = { ...base, seq: 0, wall_ms: at + 2_000, started_wall_ms: at + 1_000 };
        const injectedLater = {
            ...base,
            seq: 1,
            wall_ms: at + 30_000,
            started_wall_ms: at,
            fault_ref: "f",
        };
        const resumed = new FaultInjector([fault], new Rng(7), 5_000);
        restore(resumed, [retryFirst, injectedLater]);
        expect(resumed.report("eidnara")[0]).toMatchObject({
            status: "fired",
            injected_seq: [1],
            host_observed_seq: [0],
        });
    });

    test("restore settles an injection on the next agent call even when that call was faulted too", () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_timeout",
            strategy: "burst",
            params: { count: 2 },
        };
        const at = Date.now();
        const base = { ...RECORD, arm: "eidnara", fault_ref: "f" };
        const first = { ...base, seq: 0, wall_ms: at + 100, started_wall_ms: at };
        const second = { ...base, seq: 1, wall_ms: at + 1_100, started_wall_ms: at + 1_000 };
        const resumed = new FaultInjector([fault], new Rng(7), 5_000);
        restore(resumed, [first, second]);
        expect(resumed.report("eidnara")[0]).toMatchObject({
            status: "fired",
            injected_seq: [0, 1],
            host_observed_seq: [1],
        });
    });

    test("a handler that settles after stop gave up on it writes nothing and is reported", async () => {
        let finish: (() => void) | null = null;
        const stuck: Upstream = {
            converse: () =>
                new Promise((resolve) => {
                    finish = () => resolve({ json: { stopReason: "end_turn", usage: {} } });
                }),
        };
        const records = new RecordWriter(null);
        const ended: string[] = [];
        const gateway = new Gateway({
            upstream: stuck,
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            observe: () => () => ended.push("ended"),
            drainMs: 50,
        });
        await gateway.start();
        const call = hostCallJson(gateway.urls[0] as string, AGENT_BODY, 2_000);
        while (!finish) await Bun.sleep(5);
        await gateway.stop();
        (finish as unknown as () => void)();
        await call;
        await Bun.sleep(50);
        expect(records.records).toHaveLength(0);
        expect(ended).toEqual([]);
        expect(gateway.failures.map((f) => f.message)).toEqual([
            "1 proxy handler(s) still active 50 ms after stop",
            "a proxy handler settled after stop; its record was dropped",
        ]);
    });

    test("a slow upload's record carries its first-byte time and call order", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse-stream`);
        const body = JSON.stringify(AGENT_BODY);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": String(Buffer.byteLength(body)) },
        });
        const done = new Promise<void>((resolve) =>
            req.on("response", (res) => res.on("data", () => undefined).on("end", resolve)),
        );
        const before = Date.now();
        req.write(body.slice(0, 10));
        await Bun.sleep(300);
        await hostCall(gateway.urls[0] as string, SUMMARIZER_BODY, 2_000);
        req.end(body.slice(10));
        await done;
        const slow = records.records.find((r) => r.component === "agent");
        expect((slow?.started_wall_ms ?? 0) - before).toBeLessThan(150);
        expect(records.records.map((r) => r.component)).toEqual(["history_summarizer", "agent"]);
    });

    test("a gateway continues arrival ordinals after the persisted ones", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            firstArrival: 7,
        });
        await gateway.start();
        gateways.push(gateway);
        await hostCall(gateway.urls[0] as string, AGENT_BODY, 2_000);
        expect(records.records[0]?.arrival).toBe(7);
        expect(recordProblems({ ...RECORD, seq: 0, wall_ms: 1, arrival: "0" })).toEqual([
            "arrival invalid",
        ]);
    });

    test("restore orders same-millisecond requests by their arrival ordinal, not their seq", () => {
        const fault: ProxyFault = {
            id: "f",
            type: "provider_5xx",
            strategy: "single",
            params: { count: 1 },
        };
        const at = Date.now();
        const base = { ...RECORD, arm: "eidnara", started_wall_ms: at };
        const earlierButLater = { ...base, seq: 1, wall_ms: at + 50, arrival: 0 };
        const injected = { ...base, seq: 0, wall_ms: at + 10, arrival: 1, fault_ref: "f" };
        const retry = { ...base, seq: 2, wall_ms: at + 60, arrival: 2 };
        const stepped = { ...retry, started_wall_ms: at - 5_000 };
        const resumed = new FaultInjector([fault], new Rng(7), 5_000);
        restore(resumed, [injected, earlierButLater, stepped]);
        expect(resumed.report("eidnara")[0]).toMatchObject({
            status: "fired",
            injected_seq: [0],
            host_observed_seq: [2],
        });
    });

    test("a burst that already made every injection is not injected again after resume", async () => {
        const fault: ProxyFault = {
            id: "b",
            type: "provider_5xx",
            strategy: "burst",
            params: { count: 2 },
        };
        const { injector, records, url } = await start(fault);
        injector.arm("b", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        await hostCall(url, AGENT_BODY, 1_000);
        expect(records.records.map((r) => r.fault_ref)).toEqual(["b", "b"]);
        const resumed = new FaultInjector([fault], new Rng(7), 5_000);
        restore(resumed, records.records);
        resumed.arm("b", "eidnara");
        expect(resumed.take("agent", 10, performance.now(), "eidnara")).toBeNull();
    });

    test("an observe hook that throws becomes a gateway failure and the call still completes", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            observe: () => {
                throw new Error("RegisterJob append failed");
            },
        });
        await gateway.start();
        gateways.push(gateway);
        expect((await hostCall(gateway.urls[0] as string, AGENT_BODY, 2_000)).status).toBe(200);
        expect(records.records[0]).toMatchObject({ status: 200, error: null });
        expect(gateway.failures.map((f) => f.message)).toEqual(["RegisterJob append failed"]);
    });

    test("stop reports handlers that outlive the drain timeout as a failure", async () => {
        const stuck: Upstream = {
            converse: () => new Promise(() => undefined),
        };
        const records = new RecordWriter(null);
        const started: CallStarted[] = [];
        const gateway = new Gateway({
            upstream: stuck,
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            observe: (e) => started.push(e),
            drainMs: 100,
        });
        await gateway.start();
        const call = hostCall(gateway.urls[0] as string, AGENT_BODY, 2_000);
        while (started.length === 0) await Bun.sleep(5);
        await gateway.stop();
        expect(gateway.failures.map((f) => f.message)).toEqual([
            "1 proxy handler(s) still active 100 ms after stop",
        ]);
        await call;
    });

    test("a body over the limit is refused as it uploads, with one 413 record", async () => {
        const { records, url } = await start(null);
        const big = Buffer.alloc(33 * 1024 * 1024, 0x20);
        const r = await fetch(`${url}/model/m/converse`, { method: "POST", body: big });
        expect(r.status).toBe(413);
        expect(records.records.map((x) => [x.component, x.status])).toEqual([["rejected", 413]]);
        expect(records.records[0]?.error).toMatch(/34603008 bytes over the limit/);
    });

    test("the witness window runs on the monotonic clock, whatever the wall clock says", () => {
        const fault = {
            id: "f",
            type: "provider_429",
            strategy: "single",
            params: {},
        } as ProxyFault;
        const injector = new FaultInjector([fault], new Rng(1), 100);
        Bun.sleepSync(5);
        const beforeArm = performance.now();
        Bun.sleepSync(5);
        injector.arm("f", "a");
        Bun.sleepSync(30);
        const base = {
            arm: "a",
            session: null,
            turn: null,
            componentSource: "inferred",
            model: "m",
            status: 200,
            finish_reason: null,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            scenario_ms: 0,
            first_byte_ms: null,
            proxy_retries: 0,
            error: null,
            wall_ms: 0,
        } as const;
        expect(injector.take("agent", 9, beforeArm, "a")).toBeNull();
        const taken = injector.take("agent", 0, performance.now(), "a");
        expect(taken?.id).toBe("f");
        const t0 = performance.now();
        const injected = {
            ...base,
            seq: 0,
            component: "agent",
            fault_ref: "f",
            started_wall_ms: 0,
        } as const;
        injector.observe(injected, 0, t0);
        const late = {
            ...base,
            seq: 1,
            component: "agent",
            fault_ref: null,
            started_wall_ms: 0,
        } as const;
        const inside = {
            ...base,
            seq: 2,
            component: "agent",
            fault_ref: null,
            started_wall_ms: 9e15,
        } as const;
        const early = {
            ...base,
            seq: 3,
            component: "agent",
            fault_ref: null,
            started_wall_ms: 0,
        } as const;
        injector.observe(early, 3, t0 - 10);
        expect(injector.report()[0]).toMatchObject({
            status: "untriggered",
            host_observed_seq: [],
        });
        injector.observe(inside, 2, t0 + 50);
        expect(injector.report()[0]).toMatchObject({ status: "fired", host_observed_seq: [2] });
        injector.observe(late, 1, t0 + 500);
        expect(injector.report()[0]?.host_observed_seq).toEqual([2]);
        const expired = new FaultInjector([fault], new Rng(1), 100);
        expired.arm("f", "a");
        expired.take("agent", 0, performance.now(), "a");
        expired.observe({ ...injected, started_wall_ms: 0 }, 0, t0);
        expired.observe(late, 1, t0 + 500);
        expect(expired.report()[0]?.status).toBe("untriggered");
        const persistent = new FaultInjector(
            [{ ...fault, id: "p", strategy: "persistent" } as ProxyFault],
            new Rng(1),
            100,
        );
        persistent.arm("p", "a");
        for (let call = 0; call < 4; call++) {
            persistent.take("agent", call, performance.now(), "a");
            const r = {
                ...base,
                seq: call,
                component: "agent",
                fault_ref: "p",
                started_wall_ms: 0,
            };
            persistent.observe(r as never, call, t0 + call * 500);
        }
        expect((persistent as unknown as { pending: unknown[] }).pending).toHaveLength(1);
    });

    test("a fault never armed is untriggered", async () => {
        const { injector, url } = await start({
            id: "f",
            type: "provider_429",
            strategy: "single",
            params: { count: 1 },
        });
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report("eidnara")[0]).toMatchObject({
            armed: false,
            injected_seq: [],
            status: "untriggered",
        });
    });

    test("a call from another component inside the window does not witness the fault", async () => {
        const { injector, url } = await start({
            id: "f",
            type: "provider_429",
            strategy: "single",
            params: { count: 1 },
        });
        injector.arm("f", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        await hostCall(url, SUMMARIZER_BODY, 1_000);
        expect(injector.report("eidnara")[0]?.status).toBe("untriggered");
    });

    test("a host call outside the window does not witness the fault", async () => {
        const { injector, url } = await start(
            { id: "f", type: "provider_429", strategy: "single", params: { count: 1 } },
            scriptedUpstream(),
            50,
        );
        injector.arm("f", "eidnara");
        await hostCall(url, AGENT_BODY, 1_000);
        await Bun.sleep(120);
        await hostCall(url, AGENT_BODY, 1_000);
        expect(injector.report("eidnara")[0]?.status).toBe("untriggered");
    });
});

const RECORD = {
    arm: "a",
    session: null,
    turn: null,
    component: "agent",
    componentSource: "inferred",
    model: "m",
    status: 200,
    finish_reason: "end_turn",
    input_tokens: 1,
    output_tokens: 1,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    started_wall_ms: 1,
    scenario_ms: 0,
    first_byte_ms: null,
    proxy_retries: 0,
    fault_ref: null,
    error: null,
} as const;

describe("call records", () => {
    test("a non-retaining writer reopening a record file reads only its tail", () => {
        const path = join(mkdtempSync(join(tmpdir(), "records-")), "calls.jsonl");
        const first = new RecordWriter(path, { resume: true, retain: false });
        const partial = {
            arm: "a",
            session: null,
            turn: null,
            component: "agent" as const,
            componentSource: "inferred" as const,
            model: "m",
            status: 200,
            finish_reason: "end_turn",
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            error: null,
            scenario_ms: 0,
            first_byte_ms: 1,
            total_ms: 2,
            fault_ref: null,
            started_wall_ms: 0,
            proxy_retries: 0,
        };
        for (let i = 0; i < 3; i++) {
            first.write({ ...partial, response_text: "x".repeat(2_000_000) });
        }
        const reads: number[] = [];
        const originalRead = fs.readSync;
        const originalReadFile = fs.readFileSync;
        const spies = [
            spyOn(fs, "readSync").mockImplementation(((...a: unknown[]) => {
                const n = (originalRead as (...x: unknown[]) => number)(...a);
                reads.push(n);
                return n;
            }) as typeof fs.readSync),
            spyOn(fs, "readFileSync").mockImplementation(((...a: unknown[]) => {
                const out = (originalReadFile as (...x: unknown[]) => string | Buffer)(...a);
                reads.push(out.length);
                return out;
            }) as typeof fs.readFileSync),
        ];
        try {
            const again = new RecordWriter(path, { resume: true, retain: false });
            expect(again.write(partial).seq).toBe(3);
        } finally {
            for (const spy of spies) spy.mockRestore();
        }
        expect(reads.reduce((a, b) => a + b, 0)).toBeLessThan(4_000_000);
    });

    test("arrival holds from the first byte of a slow upload until the call is classified", async () => {
        const log: string[] = [];
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            arrival: () => {
                log.push("arrived");
                return () => log.push("released");
            },
            observe: (e) => {
                log.push(`observed:${e.component}`);
                return () => log.push("ended");
            },
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse-stream`);
        const body = JSON.stringify(SUMMARIZER_BODY);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": String(Buffer.byteLength(body)) },
        });
        const done = new Promise<void>((resolve) =>
            req.on("response", (res) => res.on("data", () => undefined).on("end", resolve)),
        );
        req.write(body.slice(0, 10));
        await Bun.sleep(150);
        expect(log).toEqual(["arrived"]);
        req.end(body.slice(10));
        await done;
        expect(log).toEqual(["arrived", "observed:history_summarizer", "released", "ended"]);
    });

    test("a call is attributed to the scope at its first byte, not at the end of its upload", async () => {
        const scope: Scope = { arm: "a", session: "s-0001", turn: "e-000003" };
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ ...scope }),
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse-stream`);
        const body = JSON.stringify(SUMMARIZER_BODY);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": String(Buffer.byteLength(body)) },
        });
        const done = new Promise<void>((resolve) =>
            req.on("response", (res) => res.on("data", () => undefined).on("end", resolve)),
        );
        req.write(body.slice(0, 10));
        await Bun.sleep(100);
        scope.turn = null;
        req.end(body.slice(10));
        await done;
        expect(records.records[0]).toMatchObject({ turn: "e-000003", session: "s-0001" });
    });

    test("an arrival hook that throws becomes a gateway failure and the call still completes", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            arrival: () => {
                throw new Error("RegisterJob append failed");
            },
        });
        await gateway.start();
        gateways.push(gateway);
        expect((await hostCall(gateway.urls[0] as string, AGENT_BODY, 2_000)).status).toBe(200);
        expect(records.records).toHaveLength(1);
        expect(gateway.failures.map((f) => f.message)).toEqual(["RegisterJob append failed"]);
    });

    test("an upload the client abandons still yields one rejected record", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 7 },
            scope: () => ({ arm: "a", session: "s", turn: "t" }),
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse`);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": "100" },
        });
        req.on("error", () => undefined);
        req.write("partial");
        await Bun.sleep(100);
        req.destroy();
        await Bun.sleep(200);
        expect(records.records).toHaveLength(1);
        expect(records.records[0]).toMatchObject({
            component: "rejected",
            status: 0,
            turn: "t",
            scenario_ms: 7,
            error: "the client left after 7 bytes of the body",
        });
    });

    test("a stop with an upload still streaming records it as rejected before reporting drained", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 7 },
            scope: () => ({ arm: "a", session: "s", turn: "t" }),
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse`);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": "100" },
        });
        req.on("error", () => undefined);
        req.write("partial");
        await Bun.sleep(100);
        await gateway.stop();
        expect(records.records).toHaveLength(1);
        expect(records.records[0]).toMatchObject({ component: "rejected", status: 0 });
        req.destroy();
    });

    test("scenario time is read at a request's first byte", async () => {
        let clock = 100;
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => clock },
            scope: () => ({ arm: "a", session: null, turn: null }),
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse-stream`);
        const body = JSON.stringify(AGENT_BODY);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": String(Buffer.byteLength(body)) },
        });
        const done = new Promise<void>((resolve) =>
            req.on("response", (res) => res.on("data", () => undefined).on("end", resolve)),
        );
        req.write(body.slice(0, 10));
        await Bun.sleep(100);
        clock = 900;
        req.end(body.slice(10));
        await done;
        expect(records.records[0]?.scenario_ms).toBe(100);
    });

    test("an upload the client abandons releases its arrival hold", async () => {
        const log: string[] = [];
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records: new RecordWriter(null),
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            arrival: () => {
                log.push("arrived");
                return () => log.push("released");
            },
        });
        await gateway.start();
        gateways.push(gateway);
        const url = new URL(`${gateway.urls[0]}/model/m/converse`);
        const req = request({
            host: url.hostname,
            port: url.port,
            method: "POST",
            path: url.pathname,
            headers: { "content-length": "100" },
        });
        req.on("error", () => undefined);
        req.write("partial");
        await Bun.sleep(100);
        expect(log).toEqual(["arrived"]);
        req.destroy();
        await Bun.sleep(200);
        expect(log).toEqual(["arrived", "released"]);
    });

    test("a function returned by observe runs once the call's record is written, even when the write fails", async () => {
        const records = new RecordWriter(null);
        const seen: string[] = [];
        let refuse = false;
        const writer = {
            records: records.records,
            write: (partial: Omit<CallRecord, "seq" | "wall_ms">) => {
                if (refuse) throw new Error("refused");
                return records.write(partial);
            },
        } as unknown as RecordWriter;
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records: writer,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            observe: (e) => () => void seen.push(`${e.component}:${records.records.length}`),
        });
        await gateway.start();
        gateways.push(gateway);
        await hostCall(gateway.urls[0] as string, SUMMARIZER_BODY, 2_000);
        expect(seen).toEqual(["history_summarizer:1"]);
        refuse = true;
        await hostCall(gateway.urls[0] as string, SUMMARIZER_BODY, 2_000);
        expect(seen).toEqual(["history_summarizer:1", "history_summarizer:1"]);
        expect(gateway.failures.map((f) => f.message)).toEqual(["refused"]);
    });

    test("a writer reopening a record file continues its sequence after a cut last line", () => {
        const path = join(mkdtempSync(join(tmpdir(), "sim-records-")), "calls.jsonl");
        const first = new RecordWriter(path, { resume: true });
        const base = {
            arm: "a",
            session: null,
            turn: null,
            component: "agent",
            componentSource: "inferred",
            model: "m",
            status: 200,
            finish_reason: "end_turn",
            input_tokens: 1,
            output_tokens: 1,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            started_wall_ms: 1,
            scenario_ms: 0,
            first_byte_ms: null,
            proxy_retries: 0,
            fault_ref: null,
            error: null,
        } as const;
        first.write(base);
        first.write(base);
        appendFileSync(path, '{"seq":2,"cut');
        const second = new RecordWriter(path, { resume: true });
        expect(second.write(base).seq).toBe(2);
        const seqs = readFileSync(path, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l).seq);
        expect(seqs).toEqual([0, 1, 2]);
    });

    test("a complete last line that is valid JSON but not a record refuses the writer", () => {
        const dir = mkdtempSync(join(tmpdir(), "sim-records-"));
        const path = join(dir, "calls.jsonl");
        const first = new RecordWriter(path);
        first.write(RECORD);
        first.write(RECORD);
        first.close();
        const good = readFileSync(path, "utf8");
        writeFileSync(path, `${good}{}\n`);
        expect(() => new RecordWriter(path, { resume: true })).toThrow(
            /last record is corrupt: seq missing/,
        );
    });

    test("a failed append leaves the sequence where it was", () => {
        const path = join(mkdtempSync(join(tmpdir(), "sim-records-")), "calls.jsonl");
        const writer = new RecordWriter(path);
        const spy = spyOn(fs, "writeSync").mockImplementationOnce((() => {
            throw new Error("ENOSPC: no space left on device");
        }) as typeof fs.writeSync);
        try {
            expect(() => writer.write(RECORD)).toThrow(/ENOSPC/);
        } finally {
            spy.mockRestore();
        }
        expect(writer.write(RECORD).seq).toBe(0);
        expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
    });

    test("a corrupt complete last line refuses the writer instead of resuming before it", () => {
        const path = join(mkdtempSync(join(tmpdir(), "sim-records-")), "calls.jsonl");
        const first = new RecordWriter(path);
        first.write(RECORD);
        first.close();
        const text = `${readFileSync(path, "utf8")}{"seq":1,"wall_ms":6,\n`;
        writeFileSync(path, text);
        expect(() => new RecordWriter(path, { resume: true })).toThrow(
            /last record is corrupt: not JSON/,
        );
        expect(readFileSync(path, "utf8")).toBe(text);
    });

    test("a forwarded call records tags, finish_reason, tokens, both times, and proxy retries", async () => {
        const upstream = scriptedUpstream();
        const { records, started, url } = await start(null, upstream);
        await hostCall(url, SUMMARIZER_BODY, 2_000);
        await hostCall(url, AGENT_BODY, 2_000, "user-sim");
        const [summary, userSim] = records.records;
        expect(summary).toMatchObject({
            component: "history_summarizer",
            componentSource: "inferred",
            finish_reason: "end_turn",
            input_tokens: 11,
            output_tokens: 7,
            cache_read_tokens: 5,
            cache_write_tokens: 3,
            proxy_retries: 0,
            scenario_ms: 1_010,
            arm: "eidnara",
            session: "s-0001",
        });
        expect(userSim).toMatchObject({
            component: "user-sim",
            componentSource: "asserted",
            response_text: "done",
        });
        expect(summary?.response_text).toBeUndefined();
        expect((userSim?.wall_ms ?? 0) >= (summary?.wall_ms ?? Infinity)).toBe(true);
        expect(started.map((e) => e.component)).toEqual(["history_summarizer", "user-sim"]);
    });

    test("a relayed text longer than the record limit keeps its whole-text digest and its tail", async () => {
        const long = "y".repeat(300_000);
        const upstream = {
            calls: 0,
            async converse() {
                const message = { role: "assistant", content: [{ text: long }] };
                return { json: { output: { message }, stopReason: "end_turn", usage: {} } };
            },
        } as unknown as Upstream;
        const { records, url } = await start(null, upstream);
        await hostCallJson(url, AGENT_BODY, 2_000);
        const record = records.records[0];
        expect(record?.response_text).toBe(long.slice(0, 262_144));
        expect(record?.response_text_truncated).toBe(true);
        expect(record?.response_sha256).toBe(sha256Hex(long));
        expect(record?.response_tail).toBe(long.slice(-6_000));
        const { records: short, url: shortUrl } = await start(null);
        await hostCallJson(shortUrl, AGENT_BODY, 2_000);
        expect(short.records[0]?.response_sha256).toBe(sha256Hex("done"));
        expect(short.records[0]?.response_tail).toBeUndefined();
    });

    test("an agent call that relayed no text records an empty response text", async () => {
        const upstream = {
            calls: 0,
            async converse() {
                const message = { role: "assistant", content: [] };
                return { json: { output: { message }, stopReason: "end_turn", usage: {} } };
            },
        } as unknown as Upstream;
        const { records, url } = await start(null, upstream);
        await hostCallJson(url, AGENT_BODY, 2_000);
        expect(records.records[0]?.response_text).toBe("");
        expect(records.records[0]?.response_sha256).toBe(sha256Hex(""));
    });

    test("an upstream failure before any assistant text records no response text", async () => {
        const upstream = {
            calls: 0,
            async converse() {
                throw Object.assign(new Error("bad request"), {
                    name: "ValidationException",
                    $metadata: { httpStatusCode: 400 },
                });
            },
        } as unknown as Upstream;
        const { records, url } = await start(null, upstream);
        await hostCallJson(url, AGENT_BODY, 5_000);
        expect(records.records[0]?.status).toBe(400);
        expect(records.records[0]?.response_text).toBeUndefined();
    });

    test("a non-streaming agent call records the response text it relayed", async () => {
        const { records, url } = await start(null);
        await hostCallJson(url, AGENT_BODY, 2_000);
        expect(records.records[0]?.response_text).toBe("done");
    });

    test("a non-streaming reply the client left before is recorded without its text", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const slow: Upstream = {
            async converse() {
                await gate;
                const message = { role: "assistant", content: [{ text: "unseen" }] };
                const usage = { inputTokens: 1, outputTokens: 1 };
                return { json: { output: { message }, stopReason: "end_turn", usage } };
            },
        };
        const { gateway, records } = await start(null, slow);
        const client = http2Connect(gateway.urls[1] as string);
        try {
            const request = client.request({ ":method": "POST", ":path": "/model/m/converse" });
            request.end(JSON.stringify(AGENT_BODY));
            await Bun.sleep(50);
            request.close(8);
            await Bun.sleep(50);
            release();
            while (gateway.inFlight > 0) await Bun.sleep(10);
        } finally {
            client.close();
        }
        expect(records.records[0]).toMatchObject({
            error: "client disconnected before the response was delivered",
        });
        expect(records.records[0]?.response_text).toBeUndefined();
    });

    test("a reply past the recorded-text cap is marked truncated", async () => {
        const long: Upstream = {
            async converse() {
                const usage = { inputTokens: 1, outputTokens: 1 };
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    for (let i = 0; i < 70; i++) {
                        const text = "x".repeat(4_096);
                        yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text } } };
                    }
                    yield { contentBlockStop: { contentBlockIndex: 0 } };
                    yield { messageStop: { stopReason: "end_turn" } };
                    yield { metadata: { usage, metrics: { latencyMs: 3 } } };
                }
                return { events: events() };
            },
        };
        const { records, url } = await start(null, long);
        await hostCall(url, AGENT_BODY, 5_000);
        const record = records.records[0];
        expect(record?.response_text_truncated).toBe(true);
        expect((record?.response_text ?? "").length).toBe(262_144);
        await hostCall(url, SUMMARIZER_BODY, 5_000);
        expect(records.records[1]?.response_text).toBeUndefined();
        expect(records.records[1]?.response_text_truncated).toBeUndefined();
    });

    test("a streamed reply with two text blocks records the same text as its non-streaming form", async () => {
        const usage = { inputTokens: 1, outputTokens: 1 };
        const twoBlocks: Upstream = {
            async converse(_m: string, _b: unknown, streaming: boolean) {
                if (!streaming) {
                    const message = {
                        role: "assistant",
                        content: [{ text: "foo" }, { text: "bar" }],
                    };
                    return { json: { output: { message }, stopReason: "end_turn", usage } };
                }
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "fo" } } };
                    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "o" } } };
                    yield { contentBlockStop: { contentBlockIndex: 0 } };
                    yield { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "bar" } } };
                    yield { contentBlockStop: { contentBlockIndex: 1 } };
                    yield { messageStop: { stopReason: "end_turn" } };
                    yield { metadata: { usage, metrics: { latencyMs: 3 } } };
                }
                return { events: events() };
            },
        };
        const { records, url } = await start(null, twoBlocks);
        await hostCallJson(url, AGENT_BODY, 2_000);
        await hostCall(url, AGENT_BODY, 2_000);
        const [plain, streamed] = records.records;
        expect(plain?.response_text).toBe("foo\nbar");
        expect(streamed?.response_text).toBe(plain?.response_text);
    });

    test("the writer refuses a record missing any required field", () => {
        const writer = new RecordWriter(null);
        const full = {
            arm: "a",
            session: null,
            turn: null,
            component: "agent",
            componentSource: "inferred",
            model: "m",
            status: 200,
            finish_reason: null,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            started_wall_ms: 1,
            scenario_ms: 0,
            first_byte_ms: null,
            proxy_retries: 0,
            fault_ref: null,
            error: null,
        } as const;
        expect(() => writer.write(full)).not.toThrow();
        const future = Date.now() + 10_000;
        expect(writer.write({ ...full, started_wall_ms: future }).wall_ms).toBeGreaterThanOrEqual(
            future,
        );
        for (const key of Object.keys(full)) {
            const { [key as keyof typeof full]: _gone, ...rest } = full;
            expect(() => writer.write(rest as never)).toThrow(/call record refused/);
        }
        expect(recordProblems({ ...full, seq: 0, wall_ms: 1, componentSource: "guessed" })).toEqual(
            ["componentSource missing"],
        );
        expect(recordProblems({ ...full, seq: 0, wall_ms: 1, component: "nope" })).toEqual([
            "component missing",
        ]);
    });
});

describe("upstream retry", () => {
    test("two runs with one seed produce the same backoff sequence against a scripted upstream", async () => {
        const run = async () => {
            const delays: number[] = [];
            const up = scriptedUpstream(4);
            await sendWithRetry(() => up.converse("m", {}, false, new AbortController().signal), {
                rng: new Rng(99),
                deadlineAt: Date.now() + 3_600_000,
                signal: new AbortController().signal,
                onRetry: (d) => delays.push(d),
                wait: async () => undefined,
            });
            return delays;
        };
        const [a, b] = [await run(), await run()];
        expect(a).toHaveLength(4);
        expect(a).toEqual(b);
        const other = new Rng(100);
        expect(a).not.toEqual([0, 1, 2, 3].map((i) => backoffMs(i, other)));
    });

    test("the proxy's own retry is counted on the record", async () => {
        const g = await start(null, scriptedUpstream(1));
        const r = await fetch(`${g.url}/model/m/converse`, {
            method: "POST",
            body: JSON.stringify(AGENT_BODY),
        });
        expect(r.status).toBe(200);
        expect(g.records.records[0]?.proxy_retries).toBe(1);
    }, 20_000);

    test("a retry wait cut by the client's abort sends nothing more and counts no retry", async () => {
        const ctl = new AbortController();
        let sends = 0;
        const retries: number[] = [];
        const attempt = sendWithRetry(
            async () => {
                sends++;
                throw Object.assign(new Error("slow down"), { $metadata: { httpStatusCode: 429 } });
            },
            {
                rng: new Rng(1),
                deadlineAt: Date.now() + 60_000,
                signal: ctl.signal,
                onRetry: (d) => retries.push(d),
                wait: async () => ctl.abort(),
            },
        );
        await expect(attempt).rejects.toThrow("slow down");
        expect([sends, retries]).toEqual([1, []]);
    });

    test("a backoff that overran the deadline sends nothing more", async () => {
        const delay = backoffMs(0, new Rng(5));
        let sends = 0;
        const retries: number[] = [];
        const attempt = sendWithRetry(
            async () => {
                sends++;
                throw Object.assign(new Error("slow down"), { $metadata: { httpStatusCode: 429 } });
            },
            {
                rng: new Rng(5),
                deadlineAt: Date.now() + delay + 20,
                signal: new AbortController().signal,
                onRetry: (d) => retries.push(d),
                wait: () => Bun.sleep(delay + 60),
            },
        );
        await expect(attempt).rejects.toThrow("slow down");
        expect([sends, retries]).toEqual([1, []]);
    }, 10_000);

    test("bedrockUpstream sends a wire-format blob string unchanged and a decoded blob back as base64", async () => {
        const client = new BedrockRuntimeClient({
            region: "us-east-1",
            credentials: { accessKeyId: "a", secretAccessKey: "b" },
            base64Encoder: wireBase64,
        });
        client.middlewareStack.add(
            (_next) => async (args) => {
                const body = (args.request as { body: string }).body;
                throw Object.assign(new Error("captured"), { body });
            },
            { step: "finalizeRequest" },
        );
        const png = Buffer.from("not really a png").toString("base64");
        const body = {
            messages: [
                { role: "user", content: [{ image: { format: "png", source: { bytes: png } } }] },
            ],
        };
        const up = bedrockUpstream("us-east-1", "p", client);
        const sent = await up
            .converse("m", body, false, new AbortController().signal)
            .then(() => "")
            .catch((e: { body: string }) => e.body);
        expect(JSON.parse(sent).messages[0].content[0].image.source.bytes).toBe(png);
        expect(wireBase64(new Uint8Array([1, 2, 3]))).toBe("AQID");
        const decoded: Upstream = {
            async converse() {
                const content = [
                    { reasoningContent: { redactedContent: new Uint8Array([1, 2, 3]) } },
                ];
                return { json: { output: { message: { content } }, stopReason: "end_turn" } };
            },
        };
        const { url } = await start(null, decoded);
        const r = await hostCallJson(url, AGENT_BODY, 2_000);
        expect(r.json?.output?.message?.content?.[0]?.reasoningContent).toEqual({
            redactedContent: "AQID",
        });
    });
});

describe("classification", () => {
    test("harness components assert their tag; host calls are inferred", () => {
        expect(classify(AGENT_BODY, "judge")).toEqual({
            component: "judge",
            componentSource: "asserted",
        });
        expect(classify(AGENT_BODY, "agent")).toEqual({
            component: "agent",
            componentSource: "inferred",
        });
        expect(classify(SUMMARIZER_BODY, undefined).component).toBe("history_summarizer");
        const title = { system: [{ text: "You are a title generator." }], messages: [] };
        expect(classify(title, undefined).component).toBe("title");
        const user = (system: string, text: string) => ({
            system: [{ text: system }],
            messages: [{ role: "user", content: [{ text }] }],
        });
        const cases: [ReturnType<typeof user>, string][] = [
            [user("Extract durable project memory.", '{"existing_memories":[]}'), "memory_capture"],
            [user("You are a memory classifier.", "<pool>x</pool>"), "memory_classifier"],
            [user("You are ContextResearcher.", "find it"), "context_researcher"],
            [user("You are a context summarization assistant.", "go"), "native_compaction"],
        ];
        for (const [body, component] of cases)
            expect(classify(body, undefined).component).toBe(component as never);
        expect(classify({ messages: [] }, undefined).component).toBe("other");
    });

    test("encodeEvent output decodes back", () => {
        const [m] = decodeMessages(encodeEvent("messageStop", { stopReason: "end_turn" }));
        expect(m?.headers[":event-type"]).toBe("messageStop");
    });

    test("the checksum and framing match published vectors", () => {
        expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
        expect(encodeMessage({}, new Uint8Array()).toString("hex")).toBe(
            "000000100000000005c248eb7d98c8ff",
        );
    });

    test("string header values are cut to 32,767 bytes on a code point boundary", () => {
        const [m] = decodeMessages(encodeError("x".repeat(70_000), "é".repeat(20_000)));
        expect(Buffer.byteLength(m?.headers[":error-code"] ?? "")).toBe(32_767);
        const message = m?.headers[":error-message"] ?? "";
        expect(Buffer.byteLength(message)).toBe(32_766);
        expect(message.includes("\uFFFD")).toBe(false);
    });

    test("wireJson serializes a Buffer and a Uint8Array as base64 and keeps a Buffer-shaped document", () => {
        expect(wireJson({ a: Buffer.from([1, 2, 3]), b: new Uint8Array([4]) })).toBe(
            '{"a":"AQID","b":"BA=="}',
        );
        expect(wireJson({ input: { type: "Buffer", data: [1, 2, 3] } })).toBe(
            '{"input":{"type":"Buffer","data":[1,2,3]}}',
        );
        expect(wireJson(JSON.parse('{"a":{"__proto__":{"x":1},"ok":1}}'))).toBe(
            '{"a":{"__proto__":{"x":1},"ok":1}}',
        );
    });

    test("a fault answer the transport refused is not applied", async () => {
        const dead: Sink = {
            status: () => false,
            write: () => false,
            end: () => undefined,
            destroy: () => undefined,
            signal: new AbortController().signal,
        };
        const live: Sink = { ...dead, status: () => true, write: () => true };
        expect((await writeFault("provider_429", {}, false, dead, undefined)).applied).toBe(false);
        expect((await writeFault("provider_429", {}, false, live, undefined)).applied).toBe(true);
        expect((await writeFault("empty_content", {}, true, dead, undefined)).applied).toBe(false);
    });

    test("the memory reviewer's two request kinds are components of their own", () => {
        const { stage1, stage2 } = REVIEWER;
        expect(classify(stage1, undefined)).toEqual({
            component: "memory_reviewer_stage1",
            componentSource: "inferred",
        });
        expect(classify(stage2, undefined).component).toBe("memory_reviewer_stage2");
        // The stage-1 text is the wording Eidnara's own test pins by digest.
        expect(sha256Hex(stage1.system[0]?.text ?? "")).toBe(
            "dffaac456bc96ea71b6f8c3efcacc03a4d87ad0e89a2e17ca7ae515fece34b61",
        );
        const text = (body: typeof stage1) => body.messages[0]?.content[0]?.text ?? "";
        const withUser = (body: typeof stage1, user: string) => ({
            ...body,
            messages: [{ role: "user", content: [{ text: user }] }],
        });
        const withSystem = (body: typeof stage1, system: string) => ({
            ...body,
            system: [{ text: system }],
        });
        // A reviewed message can quote the summarizer's marker or the capture's field name, and
        // a question template can name a summary: the request stays the reviewer's.
        const quoting = 'the fold wraps turns in <new_messages> and "existing_memories"';
        expect(
            classify(withUser(stage1, text(stage1).replace("Understood.", quoting)), undefined)
                .component,
        ).toBe("memory_reviewer_stage1");
        const quoted = withUser(stage2, `${text(stage2)}\n${quoting}`);
        expect(classify(quoted, undefined).component).toBe("memory_reviewer_stage2");
        const summarizing = `Summarize what the references show.\n\n${stage2.system[0]?.text}`;
        expect(classify(withSystem(stage2, summarizing), undefined).component).toBe(
            "memory_reviewer_stage2",
        );
        // A later attempt of a stage-2 run resends the transcript with what the run read since.
        const resent = `${text(stage2)}\n\n[ref-4 fc13f1d1bf0cf248]\nUnderstood.\n[/ref-4 fc13f1d1bf0cf248]`;
        expect(classify(withUser(stage2, resent), undefined).component).toBe(
            "memory_reviewer_stage2",
        );
        // Each kind needs its system text and its user message: either alone is another call.
        expect(classify(withUser(stage1, "hello"), undefined).component).toBe("other");
        expect(classify(withUser(stage2, "ref-1 is a memory"), undefined).component).toBe("other");
        expect(classify(withSystem(stage1, "You are helpful."), undefined).component).toBe("other");
        expect(classify(withSystem(stage2, "You are helpful."), undefined).component).toBe("other");
        expect(
            classify(withSystem(stage1, `Note. ${stage1.system[0]?.text}`), undefined).component,
        ).toBe("other");
        expect(classify(withUser(stage2, text(stage1)), undefined).component).toBe("other");
        expect(classify(withUser(stage1, text(stage2)), undefined).component).toBe("other");
        // A request that offers the `bash` tool is the agent's, whatever its text.
        const tools = { toolConfig: { tools: [{ toolSpec: { name: "bash" } }] } };
        for (const body of [stage1, stage2]) {
            expect(classify({ ...body, ...tools }, undefined).component).toBe("agent");
        }
        // A call record names either stage, and no other reviewer component.
        const written = { ...RECORD, seq: 0, wall_ms: 1 };
        for (const component of ["memory_reviewer_stage1", "memory_reviewer_stage2"]) {
            expect(recordProblems({ ...written, component })).toEqual([]);
        }
        expect(recordProblems({ ...written, component: "memory_reviewer" })).toEqual([
            "component missing",
        ]);
    });

    test("a block-order judging request is a component of its own, for a batch and for a part of a refused batch, whatever its statements quote", () => {
        const system =
            "You sort statements that a user made to a coding agent while they worked on one software project. Each later session of the project starts with a short block of project memory.";
        const judging = (user: string) => ({
            system: [{ text: system }],
            messages: [{ role: "user", content: [{ text: user }] }],
        });
        const batch = judging(
            '1. Use tabs in Go files.\n2. The fold wraps turns in <new_messages> and "existing_memories".\n3. Summarize each release in CHANGELOG.md.',
        );
        expect(classify(batch, undefined)).toEqual({
            component: "block_order_judging",
            componentSource: "inferred",
        });
        const part = judging("1. Use tabs in Go files.");
        expect(classify(part, undefined).component).toBe("block_order_judging");
        const noted = { ...part, system: [{ text: `Note. ${system}` }] };
        expect(classify(noted, undefined).component).toBe("other");
        const tool = (name: string) => ({ toolConfig: { tools: [{ toolSpec: { name } }] } });
        expect(classify({ ...part, ...tool("read") }, undefined).component).toBe("other");
        expect(classify({ ...part, ...tool("bash") }, undefined).component).toBe("agent");
        expect(BACKGROUND.has("block_order_judging")).toBe(true);
        const written = { ...RECORD, seq: 0, wall_ms: 1, component: "block_order_judging" };
        expect(recordProblems(written)).toEqual([]);
    });

    test("an agent request whose text mentions <new_messages> stays agent", () => {
        const text = "the summarizer wraps turns in <new_messages>";
        const body = { ...AGENT_BODY, messages: [{ role: "user", content: [{ text }] }] };
        expect(classify(body, undefined).component).toBe("agent");
        expect(classify(SUMMARIZER_BODY, undefined).component).toBe("history_summarizer");
    });
});

describe("every request yields one record", () => {
    test("an unknown route and a malformed body are recorded as rejected", async () => {
        const { records, url } = await start(null);
        expect((await fetch(`${url}/nope`, { method: "POST", body: "{}" })).status).toBe(404);
        expect((await fetch(`${url}/model/m/converse`, { method: "POST", body: "{" })).status).toBe(
            400,
        );
        expect(
            (await fetch(`${url}/model/m/converse`, { method: "POST", body: "[]" })).status,
        ).toBe(400);
        expect(records.records.map((r) => [r.component, r.status])).toEqual([
            ["rejected", 404],
            ["rejected", 400],
            ["rejected", 400],
        ]);
    });

    test("scenario_ms is the clock at receipt, before the upstream answers", async () => {
        let clock = 100;
        const slow: Upstream = {
            async converse(m, b, streaming, signal) {
                clock = 900;
                return scriptedUpstream().converse(m, b, streaming, signal);
            },
        };
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: slow,
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => clock },
            scope: () => ({ arm: "a", session: null, turn: null }),
        });
        await gateway.start();
        gateways.push(gateway);
        await hostCall(gateway.urls[0] as string, AGENT_BODY, 2_000);
        expect(records.records[0]?.scenario_ms).toBe(100);
    });

    test("text streamed after the client left is recorded as a cut, not as delivered answer", async () => {
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const slow: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "seen " } } };
                    await gate;
                    yield {
                        contentBlockDelta: { contentBlockIndex: 0, delta: { text: "unseen" } },
                    };
                    yield { messageStop: { stopReason: "end_turn" } };
                    yield {
                        metadata: {
                            usage: { inputTokens: 1, outputTokens: 1 },
                            metrics: { latencyMs: 1 },
                        },
                    };
                }
                return { events: events() };
            },
        };
        const { gateway, records } = await start(null, slow);
        const client = http2Connect(gateway.urls[1] as string);
        try {
            const request = client.request({
                ":method": "POST",
                ":path": "/model/m/converse-stream",
            });
            request.end(JSON.stringify(AGENT_BODY));
            await new Promise<void>((resolve) => request.once("data", () => resolve()));
            request.close(8);
            await Bun.sleep(50);
            release();
            while (gateway.inFlight > 0) await Bun.sleep(10);
        } finally {
            client.close();
        }
        expect(records.records[0]).toMatchObject({
            status: 200,
            finish_reason: "stream_cut",
            error: "client disconnected before the stream ended",
        });
        expect(records.records[0]?.response_text ?? "").not.toContain("unseen");
    });

    test("a forwarded stream without messageStop is recorded as stream_cut", async () => {
        const cut: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "par" } } };
                }
                return { events: events() };
            },
        };
        const { records, url } = await start(null, cut);
        expect((await hostCall(url, AGENT_BODY, 2_000)).status).toBe(200);
        expect(records.records[0]).toMatchObject({ status: 200, finish_reason: "stream_cut" });
    });

    test("an in-stream exception before messageStop is recorded as stream_cut with the exception as its error", async () => {
        const failing: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { internalServerException: { message: "boom" } };
                }
                return { events: events() };
            },
        };
        const { records, url } = await start(null, failing);
        expect((await hostCall(url, AGENT_BODY, 2_000)).status).toBe(200);
        expect(records.records[0]).toMatchObject({
            status: 200,
            finish_reason: "stream_cut",
            error: "internalServerException",
        });
    });

    test("an HTTP/2 call is served and stop() returns while the client session stays open", async () => {
        const { gateway, records } = await start(null);
        gateways = gateways.filter((g) => g !== gateway);
        const session = http2Connect(gateway.urls[1] as string);
        const status = await new Promise<number>((resolve, reject) => {
            const req = session.request({ ":method": "POST", ":path": "/model/m/converse" });
            req.on("response", (h) => resolve(Number(h[":status"])));
            req.on("error", reject);
            req.end(JSON.stringify(AGENT_BODY));
            req.resume();
        });
        expect(status).toBe(200);
        expect(records.records.map((r) => [r.component, r.status])).toEqual([["agent", 200]]);
        const outcome = await Promise.race([
            gateway.stop().then(() => "stopped"),
            Bun.sleep(2_000).then(() => "hung"),
        ]);
        session.destroy();
        expect(outcome).toBe("stopped");
    }, 10_000);

    test("an HTTP/2 client that disconnects before the answer records status 0 and no first byte", async () => {
        let release: () => void = () => undefined;
        const held: Upstream = {
            async converse(m, b, s, signal) {
                await new Promise<void>((r) => {
                    release = r;
                });
                return scriptedUpstream().converse(m, b, s, signal);
            },
        };
        const { gateway, records, started } = await start(null, held);
        const session = http2Connect(gateway.urls[1] as string);
        const req = session.request({ ":method": "POST", ":path": "/model/m/converse" });
        req.on("error", () => undefined);
        req.end(JSON.stringify(AGENT_BODY));
        await Bun.sleep(50);
        session.destroy();
        await Bun.sleep(50);
        release();
        while (gateway.inFlight > 0) await Bun.sleep(5);
        expect(records.records.map((r) => [r.component, r.status, r.first_byte_ms])).toEqual([
            ["agent", 0, null],
        ]);
        expect(started.map((e) => e.component)).toEqual(["agent"]);
    });

    test("an HTTP/1.1 upload the client abandons yields one status-0 record", async () => {
        const { gateway, records, url } = await start(null);
        const body = JSON.stringify(AGENT_BODY);
        const sock = tcp(Number(new URL(url).port), "127.0.0.1");
        await new Promise<void>((r) => sock.on("connect", () => r()));
        const head = `POST /model/m/converse HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length + 50}\r\n\r\n`;
        sock.write(`${head}${body.slice(0, 20)}`);
        await Bun.sleep(50);
        sock.destroy();
        while (records.records.length === 0) await Bun.sleep(5);
        expect(records.records.map((r) => [r.component, r.status, r.error])).toEqual([
            ["rejected", 0, "the client left after 20 bytes of the body"],
        ]);
        expect([gateway.inFlight, gateway.failures]).toEqual([0, []]);
    });

    test("an injected fault records its first byte and emits call_started", async () => {
        const fault = { id: "f", type: "provider_429", strategy: "single", params: { count: 1 } };
        const { records, injector, started, url } = await start(fault as ProxyFault);
        injector.arm("f", "eidnara");
        expect((await hostCallJson(url, AGENT_BODY, 2_000)).status).toBe(429);
        expect(typeof records.records[0]?.first_byte_ms).toBe("number");
        expect(started.map((e) => e.component)).toEqual(["agent"]);
    });

    test("an answer without a stop reason is stream_cut on both routes", async () => {
        const noStop: Upstream = {
            async converse(_m, _b, streaming) {
                if (!streaming) return { json: { output: {}, usage: {} } };
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { messageStop: {} };
                    yield { metadata: { usage: {} } };
                }
                return { events: events() };
            },
        };
        const { records, url } = await start(null, noStop);
        expect((await hostCallJson(url, AGENT_BODY, 2_000)).status).toBe(200);
        expect((await hostCall(url, AGENT_BODY, 2_000)).status).toBe(200);
        expect(records.records.map((r) => [r.finish_reason, r.error])).toEqual([
            ["stream_cut", "the response carried no stopReason"],
            ["stream_cut", "the stream ended without both a stop reason and metadata"],
        ]);
    });

    test("an upstream error answer records its first byte and call_started", async () => {
        const bad: Upstream = {
            async converse() {
                throw Object.assign(new Error("bad input"), {
                    name: "ValidationException",
                    $metadata: { httpStatusCode: 400 },
                });
            },
        };
        const { records, started, url } = await start(null, bad);
        expect((await hostCallJson(url, AGENT_BODY, 2_000)).status).toBe(400);
        expect(typeof records.records[0]?.first_byte_ms).toBe("number");
        expect(started.map((e) => e.component)).toEqual(["agent"]);
        const modeled = await start(null, {
            async converse() {
                throw Object.assign(new Error("model said no"), {
                    name: "ModelErrorException",
                    originalStatusCode: 424,
                    resourceName: "arn:model",
                    $metadata: { httpStatusCode: 424 },
                });
            },
        });
        const r = await hostCallJson(modeled.url, AGENT_BODY, 2_000);
        expect([r.status, r.json]).toEqual([
            424,
            {
                message: "model said no",
                originalStatusCode: 424,
                resourceName: "arn:model",
            } as never,
        ]);
    });

    test("slow_stream over an upstream that rejects leaves no fault_ref", async () => {
        const bad: Upstream = {
            async converse() {
                throw Object.assign(new Error("bad input"), {
                    name: "ValidationException",
                    $metadata: { httpStatusCode: 400 },
                });
            },
        };
        const fault = {
            id: "s",
            type: "slow_stream",
            strategy: "single",
            params: { count: 1, delay_ms: 10 },
        } as ProxyFault;
        const { records, injector, url } = await start(fault, bad);
        injector.arm("s", "eidnara");
        expect((await hostCallJson(url, AGENT_BODY, 2_000)).status).toBe(400);
        expect(records.records[0]?.fault_ref).toBeNull();
        let calls = 0;
        const flaky: Upstream = {
            async converse(m, b, streaming, signal) {
                if (calls++ === 0) return bad.converse(m, b, streaming, signal);
                return scriptedUpstream().converse(m, b, streaming, signal);
            },
        };
        const burst = { ...fault, id: "b", strategy: "burst", params: { count: 3, delay_ms: 10 } };
        const second = await start(burst as ProxyFault, flaky);
        second.injector.arm("b", "eidnara");
        expect((await hostCallJson(second.url, AGENT_BODY, 2_000)).status).toBe(400);
        expect((await hostCallJson(second.url, AGENT_BODY, 2_000)).status).toBe(200);
        expect(second.injector.report()[0]).toMatchObject({
            injected_seq: [1],
            host_observed_seq: [],
            status: "untriggered",
        });
        expect(injector.report()[0]).toMatchObject({ injected_seq: [], status: "untriggered" });
    });

    test("a throw mid-stream is framed as an error, or as an exception when modeled", async () => {
        const throwing = (name: string): Upstream => ({
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    throw Object.assign(new Error("boom"), { name });
                }
                return { events: events() };
            },
        });
        const plain = await start(null, throwing("Error"));
        const seen = await hostCall(plain.url, AGENT_BODY, 2_000);
        expect(seen.events.at(-1)).toEqual({ type: "Error", member: {} });
        expect(plain.records.records[0]).toMatchObject({
            finish_reason: "stream_cut",
            error: "Error: boom",
        });
        const modeled = await start(null, {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    throw Object.assign(new Error("boom"), {
                        name: "ModelStreamErrorException",
                        originalStatusCode: 424,
                        originalMessage: "provider said no",
                        $metadata: { httpStatusCode: 200 },
                    });
                }
                return { events: events() };
            },
        });
        const m = await hostCall(modeled.url, AGENT_BODY, 2_000);
        expect(m.events.at(-1)).toEqual({
            type: "modelStreamErrorException",
            member: {
                message: "boom",
                originalStatusCode: 424,
                originalMessage: "provider said no",
            },
        });
    });

    test("a call's backoff draws do not depend on which concurrent call fails first", async () => {
        const run = async (firstToFail: 0 | 1) => {
            let seen = 0;
            const up: Upstream = {
                async converse(m, b, streaming, signal) {
                    const idx = seen < 2 ? seen++ : -1;
                    if (idx >= 0) {
                        await Bun.sleep(idx === firstToFail ? 0 : 40);
                        throw Object.assign(new Error("slow down"), {
                            name: "ThrottlingException",
                            $metadata: { httpStatusCode: 429 },
                        });
                    }
                    return scriptedUpstream().converse(m, b, streaming, signal);
                },
            };
            const { url, records } = await start(null, up);
            const a = hostCallJson(url, AGENT_BODY, 10_000);
            await Bun.sleep(10);
            const b = hostCallJson(url, AGENT_BODY, 10_000);
            await Promise.all([a, b]);
            const byStart = [...records.records].sort(
                (p, q) => p.started_wall_ms - q.started_wall_ms,
            );
            expect(byStart.map((r) => r.proxy_retries)).toEqual([1, 1]);
            return byStart.map((r) => r.wall_ms - r.started_wall_ms);
        };
        const [first, second] = [await run(0), await run(1)];
        const root = new Rng(42);
        const expected = [0, 1].map(() => backoffMs(0, new Rng(root.nextU32())));
        for (const run of [first, second]) {
            expect(Math.abs((run[0] ?? 0) - (expected[0] ?? 0))).toBeLessThan(100);
            expect(Math.abs((run[1] ?? 0) - (expected[1] ?? 0))).toBeLessThan(100);
        }
    }, 30_000);

    test("stop() returns after in-flight handlers wrote their records", async () => {
        const slow: Upstream = {
            async converse(m, b, s, signal) {
                await Bun.sleep(150);
                return scriptedUpstream().converse(m, b, s, signal);
            },
        };
        const { gateway, records, url } = await start(null, slow);
        gateways = gateways.filter((g) => g !== gateway);
        const call = hostCallJson(url, AGENT_BODY, 2_000);
        await Bun.sleep(30);
        await gateway.stop();
        expect(records.records).toHaveLength(1);
        await call;
    });

    test("stop() waits for an upload in progress to yield its record", async () => {
        const { gateway, records, url } = await start(null);
        gateways = gateways.filter((g) => g !== gateway);
        const body = JSON.stringify(AGENT_BODY);
        const sock = tcp(Number(new URL(url).port), "127.0.0.1");
        await new Promise<void>((r) => sock.on("connect", () => r()));
        const head = `POST /model/m/converse HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length + 50}\r\n\r\n`;
        sock.write(`${head}${body.slice(0, 20)}`);
        await Bun.sleep(50);
        await gateway.stop();
        expect(records.records.map((r) => [r.component, r.status])).toEqual([["rejected", 0]]);
        sock.destroy();
    });

    test("the request deadline bounds an upstream that never answers", async () => {
        const hang: Upstream = {
            converse: (_m, _b, _s, signal) =>
                new Promise((_resolve, reject) =>
                    signal.addEventListener("abort", () => reject(signal.reason)),
                ),
        };
        const { records, url } = await start(null, hang, 5_000, 100);
        const r = await hostCallJson(url, AGENT_BODY, 1_500);
        expect(r.status).toBe(500);
        expect(records.records[0]?.error).toMatch(/TimeoutError/);
        const fault = {
            id: "s",
            type: "slow_stream",
            strategy: "single",
            params: { count: 1, delay_ms: 2_000 },
        } as ProxyFault;
        const slow = await start(fault, scriptedUpstream(), 5_000, 100);
        slow.injector.arm("s", "eidnara");
        const seen = await hostCallJson(slow.url, AGENT_BODY, 1_500);
        expect([seen.status, slow.records.records[0]?.error]).toEqual([
            500,
            expect.stringMatching(/TimeoutError/),
        ]);
    });

    test("a scope() that throws still yields one record and frees inFlight", async () => {
        const records = new RecordWriter(null);
        let calls = 0;
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => {
                if (calls++ === 0) throw new Error("scheduler state unavailable");
                return { arm: "a", session: null, turn: null };
            },
        });
        await gateway.start();
        gateways.push(gateway);
        const r = await hostCallJson(gateway.urls[0] as string, AGENT_BODY, 1_500);
        expect(r.status).toBe(500);
        expect(records.records.map((x) => [x.component, x.status, x.error])).toEqual([
            ["rejected", 500, "Error: scheduler state unavailable"],
        ]);
        expect([gateway.inFlight, gateway.failures]).toEqual([0, []]);
    });

    test("an observe() that throws leaves the answer intact and lands in failures", async () => {
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => ({ arm: "a", session: null, turn: null }),
            observe: () => {
                throw new Error("scheduler hook failed");
            },
        });
        await gateway.start();
        gateways.push(gateway);
        const r = await hostCallJson(gateway.urls[0] as string, AGENT_BODY, 1_500);
        expect([r.status, r.json?.stopReason]).toEqual([200, "end_turn"]);
        expect(records.records[0]).toMatchObject({
            status: 200,
            finish_reason: "end_turn",
            error: null,
        });
        expect(gateway.failures.map((e) => e.message)).toEqual(["scheduler hook failed"]);
    });

    test("a method other than POST and a body over the limit are rejected with one record each", async () => {
        const { gateway, records, url } = await start(null);
        const put = await fetch(`${url}/model/m/converse`, {
            method: "PUT",
            body: JSON.stringify(AGENT_BODY),
        });
        const big = await fetch(`${url}/model/m/converse`, {
            method: "POST",
            body: Buffer.alloc(32 * 1024 * 1024 + 1, 0x20),
        });
        expect([put.status, big.status]).toEqual([405, 413]);
        expect(records.records.map((r) => [r.component, r.status, r.error])).toEqual([
            ["rejected", 405, "PUT is not POST"],
            ["rejected", 413, `body of ${32 * 1024 * 1024 + 1} bytes over the limit`],
        ]);
        expect(gateway.failures).toEqual([]);
    }, 20_000);

    test("a record carries the scope that owned the request when its first bytes arrived, copied out of a shared scope object", async () => {
        const shared = {
            arm: "first",
            session: null as string | null,
            turn: null as string | null,
        };
        const records = new RecordWriter(null);
        const gateway = new Gateway({
            upstream: scriptedUpstream(),
            records,
            injector: new FaultInjector([], new Rng(1), 1_000),
            rng: new Rng(1),
            clock: { scenarioMs: () => 0 },
            scope: () => shared,
        });
        await gateway.start();
        gateways.push(gateway);
        const body = JSON.stringify(AGENT_BODY);
        const sock = tcp(Number(new URL(gateway.urls[0] as string).port), "127.0.0.1");
        await new Promise<void>((r) => sock.on("connect", () => r()));
        const reply = new Promise<string>((r) => {
            let buf = "";
            sock.on("data", (c) => {
                buf += c.toString();
            });
            sock.on("close", () => r(buf));
        });
        const head = `POST /model/m/converse HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
        const sentAt = Date.now();
        sock.write(`${head}${body.slice(0, 10)}`);
        await Bun.sleep(150);
        shared.arm = "second";
        const finishedAt = Date.now();
        sock.write(body.slice(10));
        expect((await reply).startsWith("HTTP/1.1 200")).toBe(true);
        while (records.records.length === 0) await Bun.sleep(5);
        const [record] = records.records as [CallRecord];
        expect(record.arm).toBe("first");
        expect(record.started_wall_ms).toBeGreaterThanOrEqual(sentAt);
        expect(record.started_wall_ms).toBeLessThanOrEqual(finishedAt - 50);
        expect(record.first_byte_ms as number).toBeGreaterThanOrEqual(50);
    });

    test("an unsupported Expect header yields a 417 and a rejected record", async () => {
        const { records, url } = await start(null);
        const body = JSON.stringify(AGENT_BODY);
        const sock = tcp(Number(new URL(url).port), "127.0.0.1");
        await new Promise<void>((r) => sock.on("connect", () => r()));
        const reply = new Promise<string>((r) => {
            let buf = "";
            sock.on("data", (c) => {
                buf += c.toString();
            });
            sock.on("close", () => r(buf));
        });
        const head = `POST /model/m/converse HTTP/1.1\r\nHost: x\r\nExpect: nope\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n`;
        sock.write(`${head}${body}`);
        expect((await reply).startsWith("HTTP/1.1 417")).toBe(true);
        while (records.records.length === 0) await Bun.sleep(5);
        expect(records.records.map((r) => [r.component, r.status, r.error])).toEqual([
            ["rejected", 417, "unsupported Expect nope"],
        ]);
    });

    test("the writer opens a fresh journal exclusively and refuses every other path", () => {
        const partial = {
            arm: "a",
            session: null,
            turn: null,
            component: "agent",
            componentSource: "inferred",
            model: "m",
            status: 200,
            finish_reason: null,
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            started_wall_ms: 1,
            scenario_ms: 0,
            first_byte_ms: null,
            proxy_retries: 0,
            fault_ref: null,
            error: null,
        } as const;
        const dir = "runs/zz-records-journal";
        rmSync(dir, { recursive: true, force: true });
        expect(() => new RecordWriter(`${dir}/records.jsonl`)).toThrow(/journal refused/);
        mkdirSync(dir, { recursive: true });
        const writer = new RecordWriter(`${dir}/records.jsonl`);
        const record = writer.write(partial);
        expect(readFileSync(`${dir}/records.jsonl`, "utf8")).toBe(`${JSON.stringify(record)}\n`);
        writer.close();
        writer.close();
        expect(() => writer.write(partial)).toThrow(/closed/);
        expect(() => new RecordWriter(`${dir}/records.jsonl`)).toThrow(/journal refused/);
        writeFileSync(`${dir}/target.txt`, "");
        symlinkSync("target.txt", `${dir}/linked.jsonl`);
        expect(() => new RecordWriter(`${dir}/linked.jsonl`)).toThrow(/journal refused/);
        expect(readFileSync(`${dir}/target.txt`, "utf8")).toBe("");
        mkdirSync(`${dir}/real`);
        symlinkSync("real", `${dir}/link`);
        expect(() => new RecordWriter(`${dir}/link/records.jsonl`)).toThrow(/through a link/);
        expect(existsSync(`${dir}/real/records.jsonl`)).toBe(false);
        new RecordWriter(`${dir}/link/../normalized.jsonl`).close();
        expect(existsSync(`${dir}/normalized.jsonl`)).toBe(true);
        expect(existsSync("runs/normalized.jsonl")).toBe(false);
        rmSync(dir, { recursive: true, force: true });
    });

    test("first_byte_ms under slow_stream follows the delay", async () => {
        const fault = {
            id: "s",
            type: "slow_stream",
            strategy: "single",
            params: { count: 1, delay_ms: 100 },
        } as ProxyFault;
        const { records, injector, started, url } = await start(fault);
        injector.arm("s", "eidnara");
        await hostCallJson(url, AGENT_BODY, 2_000);
        const [record] = records.records;
        expect(record?.first_byte_ms ?? 0).toBeGreaterThanOrEqual(100);
        expect((started[0]?.wall_ms ?? 0) - (record?.started_wall_ms ?? 0)).toBeLessThan(100);
    });

    test("a stream that fails after messageStop, or repeats messageStop without metadata, is stream_cut", async () => {
        const failing: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { messageStop: { stopReason: "end_turn" } };
                    throw Object.assign(new Error("boom"), { name: "ModelStreamErrorException" });
                }
                return { events: events() };
            },
        };
        const repeating: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    yield { messageStop: { stopReason: "end_turn" } };
                    yield { messageStop: { stopReason: "end_turn" } };
                }
                return { events: events() };
            },
        };
        for (const upstream of [failing, repeating]) {
            const { records, url } = await start(null, upstream);
            const seen = await hostCall(url, AGENT_BODY, 2_000);
            expect(seen.status).toBe(200);
            expect(records.records[0]).toMatchObject({ status: 200, finish_reason: "stream_cut" });
        }
    });

    test("an upstream stream that throws before its first event still yields one record", async () => {
        const broken: Upstream = {
            async converse() {
                const boom = Object.assign(new Error("boom"), {
                    name: "ModelStreamErrorException",
                });
                const events: AsyncIterable<Record<string, unknown>> = {
                    [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(boom) }),
                };
                return { events };
            },
        };
        const { gateway, records, started, url } = await start(null, broken);
        const seen = await hostCall(url, AGENT_BODY, 2_000);
        await hostCall(url, AGENT_BODY, 2_000);
        expect([seen.status, seen.timedOut, seen.events]).toEqual([
            200,
            false,
            [{ type: "modelStreamErrorException", member: { message: "boom" } }],
        ]);
        expect(records.records.map((r) => [r.status, r.finish_reason, r.error])).toEqual([
            [200, "stream_cut", "ModelStreamErrorException: boom"],
            [200, "stream_cut", "ModelStreamErrorException: boom"],
        ]);
        expect(records.records.map((r) => typeof r.first_byte_ms)).toEqual(["number", "number"]);
        expect(started.map((e) => e.component)).toEqual(["agent", "agent"]);
        expect(gateway.inFlight).toBe(0);
    });

    test("a Claude 5.5 or Opus 5.6 request loses temperature and enabled thinking, recorded; other models keep both", async () => {
        const seen: unknown[] = [];
        const upstream = scriptedUpstream();
        const recording: Upstream = {
            converse: (m, b, streaming, signal) => {
                seen.push(structuredClone(b));
                return upstream.converse(m, b, streaming, signal);
            },
        };
        const { records, url } = await start(null, recording);
        const opus = "global.anthropic.claude-opus-5-5";
        const body = {
            ...SUMMARIZER_BODY,
            inferenceConfig: { temperature: 0, maxTokens: 64 },
            additionalModelRequestFields: { thinking: { type: "enabled", budget_tokens: 1024 } },
        };
        await hostCall(url, body, 2_000, undefined, opus);
        const agent = {
            ...AGENT_BODY,
            additionalModelRequestFields: { thinking: { type: "disabled" } },
        };
        await hostCall(url, agent, 2_000, undefined, opus);
        await hostCall(url, body, 2_000, undefined, "us.anthropic.claude-haiku-4-5-20251001-v1:0");
        await hostCall(url, body, 2_000, undefined, "global.anthropic.claude-opus-5-6");
        const forwarded = seen as {
            inferenceConfig?: unknown;
            additionalModelRequestFields?: unknown;
        }[];
        expect(forwarded.map((b) => [b.inferenceConfig, b.additionalModelRequestFields])).toEqual([
            [{ maxTokens: 64 }, {}],
            [undefined, { thinking: { type: "disabled" } }],
            [
                { temperature: 0, maxTokens: 64 },
                { thinking: { type: "enabled", budget_tokens: 1024 } },
            ],
            [{ maxTokens: 64 }, {}],
        ]);
        expect(records.records.map((r) => r.stripped)).toEqual([
            {
                "inferenceConfig.temperature": 0,
                "additionalModelRequestFields.thinking": { type: "enabled", budget_tokens: 1024 },
            },
            undefined,
            undefined,
            {
                "inferenceConfig.temperature": 0,
                "additionalModelRequestFields.thinking": { type: "enabled", budget_tokens: 1024 },
            },
        ]);
    });

    test("a call upstream refuses is still observed when it is classified", async () => {
        const refusing: Upstream = {
            async converse() {
                throw Object.assign(new Error("bad temperature"), {
                    name: "ValidationException",
                    $metadata: { httpStatusCode: 400 },
                });
            },
        };
        const { records, started, url } = await start(null, refusing);
        await hostCall(url, SUMMARIZER_BODY, 2_000);
        expect(records.records.map((r) => [r.component, r.status])).toEqual([
            ["history_summarizer", 400],
        ]);
        expect(started.map((e) => e.component)).toEqual(["history_summarizer"]);
    });

    test("a client that leaves during the slow_stream delay gets no first byte", async () => {
        const fault = {
            id: "s",
            type: "slow_stream",
            strategy: "single",
            params: { count: 1, delay_ms: 400 },
        } as ProxyFault;
        const { gateway, records, started, injector } = await start(fault);
        injector.arm("s", "eidnara");
        const session = http2Connect(gateway.urls[1] as string);
        const req = session.request({ ":method": "POST", ":path": "/model/m/converse-stream" });
        req.on("error", () => undefined);
        req.end(JSON.stringify(AGENT_BODY));
        await Bun.sleep(100);
        session.destroy();
        while (gateway.inFlight > 0) await Bun.sleep(10);
        expect(records.records.map((r) => [r.fault_ref, r.first_byte_ms])).toEqual([[null, null]]);
        expect(started.map((e) => e.component)).toEqual(["agent"]);
        const json = await start(fault);
        json.injector.arm("s", "eidnara");
        const other = http2Connect(json.gateway.urls[1] as string);
        const call = other.request({ ":method": "POST", ":path": "/model/m/converse" });
        call.on("error", () => undefined);
        call.end(JSON.stringify(AGENT_BODY));
        await Bun.sleep(100);
        other.destroy();
        while (json.gateway.inFlight > 0) await Bun.sleep(10);
        expect(json.records.records.map((r) => [r.status, r.fault_ref])).toEqual([[0, null]]);
        expect(json.injector.report()[0]?.injected_seq).toEqual([]);
    });

    test("malformed paths and bodies are rejected; odd but parseable bodies are forwarded", async () => {
        const { gateway, records, url } = await start(null);
        const cases: [string, string, number, string][] = [
            ["/model/%E0/converse", "{}", 400, "rejected"],
            ["/model/m/converse", "7", 400, "rejected"],
            ["/model/m/converse", '{"messages":5}', 200, "other"],
            ["/model/m/converse", '{"system":[null]}', 200, "other"],
            ["/model/m/converse", '{"messages":[null]}', 200, "other"],
        ];
        for (const [path, body, status] of cases) {
            const r = await fetch(`${url}${path}`, {
                method: "POST",
                body,
                signal: AbortSignal.timeout(2_000),
            });
            expect(r.status).toBe(status);
        }
        expect(records.records.map((r): [number, string] => [r.status, r.component])).toEqual(
            cases.map(([, , st, c]): [number, string] => [st, c]),
        );
        expect(records.records[0]?.error).toBe("malformed model id");
        expect(gateway.inFlight).toBe(0);
        expect(gateway.failures).toEqual([]);
    });

    test("a record's scenario_ms is the clock at receipt and wall_ms never decreases", async () => {
        const { records, url } = await start(null);
        await Promise.all([1, 2, 3].map(() => hostCall(url, AGENT_BODY, 2_000)));
        const walls = records.records.map((r) => r.wall_ms);
        expect([...walls].sort((a, b) => a - b)).toEqual(walls);
        expect(new Set(records.records.map((r) => r.scenario_ms)).size).toBe(3);
    });
});

describe("downstream diagnostics", () => {
    test("a host that resets its HTTP/2 stream mid-response leaves a stream_reset record", async () => {
        const slow: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    await Bun.sleep(300);
                    yield { messageStop: { stopReason: "end_turn" } };
                }
                return { events: events() };
            },
        };
        const { gateway, downstream } = await start(null, slow);
        const session = http2Connect(gateway.urls[1] as string);
        const stream = session.request({ ":method": "POST", ":path": "/model/m/converse-stream" });
        stream.on("error", () => undefined);
        stream.once("data", () => stream.close(constants.NGHTTP2_CANCEL));
        stream.end(JSON.stringify(AGENT_BODY));
        await Bun.sleep(600);
        session.close();
        expect(downstream).toContainEqual(
            expect.objectContaining({
                kind: "stream_reset",
                code: constants.NGHTTP2_CANCEL,
                arm: "eidnara",
                session: "s-0001",
                h2_session: 0,
            }),
        );
    });

    test("a stream cancelled with NO_ERROR mid-response is recorded and aborts the provider call", async () => {
        const signals: AbortSignal[] = [];
        const slow: Upstream = {
            async converse(_m, _b, _s, signal) {
                signals.push(signal);
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    await Bun.sleep(300);
                    yield { messageStop: { stopReason: "end_turn" } };
                }
                return { events: events() };
            },
        };
        const { gateway, downstream } = await start(null, slow);
        const session = http2Connect(gateway.urls[1] as string);
        const stream = session.request({ ":method": "POST", ":path": "/model/m/converse-stream" });
        stream.on("error", () => undefined);
        stream.once("data", () => stream.close(constants.NGHTTP2_NO_ERROR));
        stream.end(JSON.stringify(AGENT_BODY));
        await Bun.sleep(600);
        session.close();
        expect(downstream).toContainEqual(
            expect.objectContaining({ kind: "stream_reset", code: constants.NGHTTP2_NO_ERROR }),
        );
        expect(signals.map((s) => s.aborted)).toEqual([true]);
    });

    test("downstream records name the gateway process that wrote them, so a resumed run's connection numbers stay distinct", async () => {
        const slow: Upstream = {
            async converse() {
                async function* events() {
                    yield { messageStart: { role: "assistant" } };
                    await Bun.sleep(300);
                    yield { messageStop: { stopReason: "end_turn" } };
                }
                return { events: events() };
            },
        };
        const ids: unknown[] = [];
        for (let i = 0; i < 2; i++) {
            const { gateway, downstream } = await start(null, slow);
            const session = http2Connect(gateway.urls[1] as string);
            const stream = session.request({
                ":method": "POST",
                ":path": "/model/m/converse-stream",
            });
            stream.on("error", () => undefined);
            stream.once("data", () => stream.close(constants.NGHTTP2_CANCEL));
            stream.end(JSON.stringify(AGENT_BODY));
            await Bun.sleep(600);
            session.close();
            await gateway.stop();
            const reset = downstream.find((e) => e.kind === "stream_reset") as Record<
                string,
                unknown
            >;
            expect(reset).toMatchObject({ h2_session: 0 });
            ids.push(reset.gateway);
            await Bun.sleep(5);
        }
        expect(typeof ids[0]).toBe("string");
        expect(ids[0]).not.toBe(ids[1]);
    });
});

test("a record writer creates its file at once, so a run with no calls still has calls.jsonl", () => {
    const path = join(mkdtempSync(join(tmpdir(), "sim-records-")), "calls.jsonl");
    new RecordWriter(path).close();
    expect(existsSync(path)).toBe(true);
});
