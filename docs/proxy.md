# Capture proxy

`src/proxy/gateway.ts` is the Bedrock Converse proxy every arm's model calls
pass through. It listens on 127.0.0.1 with an HTTP/1.1 server and a cleartext
HTTP/2 server (`Gateway.urls`), forwards `POST /model/<id>/converse` and
`POST /model/<id>/converse-stream` to an `Upstream`, records each call, and
injects scheduled provider faults at the response edge. `bedrockUpstream`
sends to Bedrock through the AWS SDK with the profile and region from
`sim.config.json`; blob fields (image and document bytes) pass through as the
base64 strings the wire format carries in both directions, and a failure
mid-stream reaches the host as an event stream message: a modeled exception
framed as `exception` under its wire member name (`modelStreamErrorException`)
with its own fields (for example `originalStatusCode`),
any other throw as an `error` with its code and message, so the host's SDK
raises the same failure, and an error before any answer carries the same
fields in its JSON body. String header values are cut to the format's
32,767-byte limit on a code point boundary. `Gateway.stop()` drains the
requests in flight as the end of this document describes; the run then calls
`RecordWriter.close()` to release the journal descriptor. A
throw from the `observe` callback lands in `Gateway.failures` and leaves the
answer untouched. Each call draws its backoff jitter from its own
generator seeded from the run's `rng` at receipt, so concurrent calls keep one
seed to one backoff sequence.

## Call records

`RecordWriter` appends one record per request to a JSONL file and keeps them
in memory unless `retain: false`, which a run-long writer passes since its
records live on disk and in the run's per-session call views. The journal opens with
`O_NOFOLLOW` on the normalized path after checking that its parent directory
resolves without a link, so a symlink in any component or anything other than
a regular file is refused. A fresh journal is created exclusively, so an
existing path is refused; `resume: true`, which the run's call log and the
grader's judge log pass, reopens an existing journal, drops a line a kill cut
mid-append, and continues the sequence after the last complete record; it
refuses a last complete line that is not a valid record. The run's call-log reader
(`readCallLog`) reads every complete line of a resumed call log and refuses one with a missing
field or a `seq` other than its position. A
record enters memory only after its line reached the file. A
failed append is truncated back to the bytes that reached the file, and when
that truncation fails too the writer refuses every later record, so the
journal never carries a partial line followed by a whole one.
Requests the gateway rejects (an unknown route, a method other than `POST`, an
`Expect` header other than `100-continue`, a body that is not a JSON object, a
body over 32 MiB, a malformed path, an upload the client abandoned, which is
recorded with status 0 and `the client left after <n> bytes of the body`) and requests whose handling throws, including a
throw from the scheduler's `scope()` or clock callback, still get a record. The gateway retains at most 32 MiB of a request body and counts the
rest. The writer refuses a record that lacks any field below.

| Field | Contents |
|---|---|
| `seq` | Write order |
| `arm`, `session`, `turn` | The scheduler's scope at receipt |
| `component`, `componentSource` | The calling component and whether the caller `asserted` it or the proxy `inferred` it |
| `model`, `status`, `error` | Model id, the HTTP status the gateway sent (0 when it sent none, including when the client disconnected before the answer), and the error text or `null` |
| `finish_reason` | The stream's `messageStop.stopReason` or the response's `stopReason`; `stream_cut` when the answer carried no stop reason, including a stream that ended or failed before both `messageStop` and `metadata` arrived, and a stream the client left before it ended (relaying stops at the first event the client cannot receive, and the record holds the text delivered up to it; a non-streaming reply the client left before is recorded with `client disconnected before the response was delivered` and no text); `null` when the call had no answer |
| `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens` | Provider usage. The provider counts a prompt token once: `cache_read_tokens` are the tokens it read from its prompt cache, `cache_write_tokens` the tokens it wrote there, and `input_tokens` the rest of the prompt, so the prompt is the sum of the three |
| `cache_write_1h_tokens` | Of `cache_write_tokens`, the tokens written with the 1-hour lifetime, from the usage's `cacheDetails`; present only when above 0 |
| `started_wall_ms`, `wall_ms` | Receipt time, and write time clamped so it never decreases in `seq` order and never precedes the record's own receipt (SIM-P15) |
| `scenario_ms` | The scheduler's clock at receipt (SIM-P15) |
| `first_byte_ms` | Milliseconds from receipt to the first answer byte the transport accepted for the host, after any `slow_stream` delay and including an injected fault's answer; `null` for a rejected request and when the host left first |
| `proxy_retries` | Retries the proxy itself made upstream |
| `fault_ref` | The injected fault episode, or `null` |
| `stripped` | Request fields the proxy removed, keyed by path; present only when it removed one |
| `arrival` | The request's arrival ordinal within its proxy process, assigned at the first byte; a resume replays records by this ordinal, falling back to `started_wall_ms` then `seq` for records written before it existed |
| `request` | The forwarded body: `sha256` of the JSON handed upstream (after `stripped` removals), its UTF-8 `bytes`, and `parts`, the ids of its stored parts in body order (see Request bodies); present on every classified call of a run that stores bodies |
| `cache_points_placed` | Cache point blocks the proxy placed in the forwarded body before storing it, through `GatewayOptions.cachePoints`; present only when above 0. A caching-on run places cache points on a daemon-run call (`history_summarizer`, `memory_classifier`, `context_researcher`, `memory_reviewer_stage1`, `memory_reviewer_stage2`, `block_order_judging`) whose body carries none: Pi's two, or the system prompt's alone on a build whose `background_cache_points` is `system` (`docs/hosts.md`, Prompt caching) |
| `cache_gap` | On a run with prompt caching on (`docs/hosts.md`), for every call but the harness's own (`user-sim`, `judge`, and `rejected` records carry none): `ttl_ms`, the provider's default cache lifetime the gap is read against (300,000), and `session`, the scenario and wall time (`scenario_ms`, `wall_ms`) from the answer of the previous served call of the same arm, component, model, and session, whose conversation this call extends, to this call's answer; `null` for the first such call. A call's answer time is its receipt plus `first_byte_ms` on both clocks, so the backoff of the proxy's upstream retries falls on the call that waited; `first_byte_ms` also holds the delay of a `slow_stream` fault (2 s by default), which moves that call's answer time by as much; a call with no answer byte keeps its receipt. A call is served when the provider answered it with cache-read or cache-write tokens, the usage that shows it read or wrote the cache. The gap is read when the record is written, against the calls written before it, so when the later-answered of two overlapping calls of one key is written first, it measures from the call before both and the earlier-answered one records 0; an arm's agent calls run one at a time. A resume rebuilds the answer times from the call log. A session's first call reads only the tools and system prompt an earlier call wrote; which earlier call sent the same ones is read from the stored request parts, since Pi's system prompt names the session's workspace |
| `origin_turn` | On a `memory_capture`, `memory_classifier`, `history_summarizer`, `memory_reviewer_stage1`, `memory_reviewer_stage2`, or `block_order_judging` call: the session's preceding user turn, when the call was received outside a user turn (`turn` is null: between turns, or in a `session_end` event, where the driver's background waits and a reviewer arm's settle step run) or after the next turn began and before that turn's first agent answer was recorded; absent otherwise |

## Request bodies

`RequestStore` (`src/proxy/requests.ts`) keeps the bytes each classified call
forwarded upstream, in the run's `requests.jsonl`. A body splits into parts:
each element of `messages` on its own and every other top-level field whole.
A part's id is the first 128 bits of the SHA-256 of its canonical JSON, and
the log holds one `{id, part}` line per distinct id, written before the record
that names it, so a conversation that grows by one message per call adds one
line per call. `rebuildRequest(ref, parts)` reassembles a body from the
record's `request.parts`. A reopened log drops a line a kill cut and keeps the
ids already written. The store opens the file without following a link once
its directory resolves without one, and a line that is not a part, or whose
part does not hash to its id, refuses the log. A rebuilt body whose JSON
differs from the record's `sha256` or `bytes` reads as absent. An append that
fails part-way is truncated back to the last complete line, and the store
refuses later writes when that truncation fails. A body the store cannot write leaves the record without `request` and
adds a gateway failure, which fails the run at stop. An injected fault's
request is stored too; its record's `fault_ref` shows that no provider saw it.

A cache point is a block of the body like any other, so a stored request
carries the host's cache points where the host put them. Pi puts one on
the last message of a request, so the message that ends one request is a
different part, without the point, in the next, and a caching-on run
stores those messages twice.

A gateway built with a `cachePoints` option hands it each classified body
and its component after `stripUnsupported`; the option places cache point
blocks in the body and returns their count, which the record carries, so
the stored body, the forwarded one, and `call_started`'s `cache_points`
all hold them. The run and the probe replay pass one under prompt caching
on.

A gateway built with a `transform` option hands it each classified body, with
the call's component and scope, after `stripUnsupported` and before the store
and the upstream see it, so the stored body is the forwarded one; a transform
that throws adds a gateway failure. Only the probe replay
(`docs/replay.md`) passes one.

## Component tags

A harness caller (the user simulator or the judge) asserts its component with
the `x-sim-component` header. The gateway trusts the header from any local
caller; the hosts under test send no such header, and the listener binds to
127.0.0.1 with no authentication, so any local process can spend the
configured AWS profile. Every other call is inferred from the request
body, with the v1 A/B harness rules: the title generator, Eidnara's memory
capture, memory classifier, context researcher, and history summarizer
prompts, a tool-free summarization prompt as native compaction, a request
offering the `bash` tool as the agent, and `other` for the rest. A request
the gateway refuses is `rejected`.

The two request kinds of Eidnara's memory reviewer are components of their
own. Each is a system text and one user message, with no tools:

| Component | System text | Last user message | Eidnara source |
|---|---|---|---|
| `memory_reviewer_stage1` | starts with `You screen one stored memory of a coding project.` | starts with `{"memory":`, the review state as one JSON object | `crates/daemon/src/memory_reviewer/stage_one.rs` (`system_text`, `state_json`) |
| `memory_reviewer_stage2` | contains `Answer with exactly one JSON object {"v":1,"step":{...}}` | starts with `[ref-1 `, the marker of the reviewed memory | `crates/daemon/src/memory_reviewer/coordinator.rs` (`STEP_INSTRUCTIONS`, `push_labeled`) |

A request is a reviewer's only when both its parts match. The rules run
after the agent rule and the rules for the other Eidnara prompts, and
before the summarizer and native-compaction rules: a reviewer request
quotes stored memories and conversation messages, so a quoted
`<new_messages>` or a system text that names a summary leaves it a
reviewer request. Stage 1 runs on the registered stage-1 model and stage 2
on the arm's side model, and the record's `model` names which
(`docs/report.md`, Cost). `tests/fixtures/reviewer/requests.json` holds
one request of each kind as the daemon's child Pi sends it.

A request of Eidnara's block-order judging is the component
`block_order_judging`: it lists no tool, and its system text starts with
`You sort statements that a user made to a coding agent`
(`crates/daemon/src/block_order.rs`, `SYSTEM_PROMPT`). Its user message
numbers the user statements it asks about, up to 40 in a batch's request
and 1 to 20 in the request of a part of a refused batch, and both carry
the same system text. The rule runs with the reviewer's rules, before the
summarizer and native-compaction rules, since a statement can quote
`<new_messages>` or name a summary. The model answers the call; it runs
on the arm's side model after the turn whose capture drained the queue, so
its record may name an origin turn.

`GatewayOptions.observe` receives a `call_started` event with the component
and the number of cache point blocks in the forwarded body (`cache_points`)
when the gateway classifies a call, before it forwards or faults the call, so
a call that upstream refuses is observed too. The run uses the
`history_summarizer` event to fire the mid-fold SIGKILL (OQ-8, observation
half) and every classified call's event to register a job that holds the
clock until the call's record is written.

## Sampling fields

Claude 5.5 models on Bedrock refuse two fields Eidnara's history summarizer
sends. In the first live runs every summarizer call to Opus 5.5 failed with
HTTP 400: ``temperature` may only be set to 1 when thinking is enabled`, and,
with the temperature removed, `"thinking.type.enabled" is not supported for
this model`. A direct `aws bedrock-runtime converse` call with
`temperature: 0` returned ``temperature` is deprecated for this model` from
both Haiku 5.5 and Opus 5.5, and on 24 December 2026 Opus 5.6 refused both
fields with the same two texts. For a request whose model id names a Claude 5.5
model or Claude Opus 5.6, the gateway removes `inferenceConfig.temperature` and an
`additionalModelRequestFields.thinking` of type `enabled` before forwarding
and records the removed values in `stripped`, so the model samples with its
defaults and each changed call is visible. Requests to every other model pass
unchanged. The v1 A/B gateway removed the same `thinking` field.

## Upstream retry

`sendWithRetry` retries a 429 or 5xx from upstream with backoff
`min(60 s, 2 s * 2^min(attempt, 5)) * (0.5 + jitter)`, while the delay ends
before the request deadline (`requestDeadlineMs`, default 15 minutes). The
same deadline aborts the upstream call and stream in progress, so a provider
that accepts a connection and answers nothing still yields a record. The
jitter draws from the `rng` the run passes in, so one seed gives one backoff
sequence.

## Host connections

Pi reaches the proxy over HTTP/2 and OpenCode over HTTP/1.1. The HTTP/2
server reports each session error, frame error, GOAWAY, and stream reset
on the host side through the `downstream` option, and the run appends
them to `downstream.jsonl` (opened once at run start without following
symlinks) with `h2_session`, the connection's number in
the gateway process, `gateway`, which names that process so a resumed
run's connection numbers stay distinct, and the arm, session, and turn in
scope when the stream opened or the connection event fired. A
host turn that ends with a socket error while its call record shows a
complete upstream stream reads its connection's events there. The run also
appends one `user_sim_retry` record per failed attempt of a user-sim model
call, with the arm, session, and turn in scope, the attempt number, and the
error (`docs/run.md`, Undelivered turns).

## Fault injection

`FaultInjector` holds the scenario's proxy-sink episodes. The scheduler calls
`reset()` at each arm's start, which clears armed and pending episodes, keeps
the witnesses, which are per arm, returns each episode's own generator (seeded from the injector's generator and
the episode id) to its seed so every arm draws the same intermittent masks, and ignores calls whose first bytes arrived before the reset, both when they
ask for a fault and when their records are observed; a call received before
a fault was armed takes nothing from that fault, and a call received before
an injection is never that injection's host observation; a record carries the
arm, session, turn, scenario time, wall time, and retry seed of the request's
receipt (the seed is drawn from the root stream at receipt, so the draw order
is the receipt order whatever the uploads' completion order)
(the scope read at receipt is kept even when the clock read fails, so the
failure record names its owner),
and its first-byte latency runs from that receipt; among requests received in
one epoch, fault selection follows classification, which needs the body, so
it runs in body-completion order; `arm(id, arm)` when an episode's trigger event occurs; and
`disarm(id, arm)` at the end of an episode's session. While armed, an episode replaces agent
calls' answers by strategy:

| Strategy | Calls faulted |
|---|---|
| single | The next agent call |
| burst | The next 3 agent calls |
| intermittent | Each of the next 10 agent calls with probability 0.3, drawn from the injector's `rng` |
| persistent | Every agent call until `disarm` |

Each fault type answers as follows. For every type except `slow_stream` the
injected answer goes to the host without an upstream call, so the host's SDK,
not the proxy's retry, handles it, and the record's `proxy_retries` is 0.
`slow_stream` forwards the real upstream answer, so the proxy's own retry can
run first and the record counts it. A record carries `fault_ref` only when the
transport accepted the answer's status; a timeout's silence counts. A
`slow_stream` delay that runs past the request deadline ends the call with the
timeout instead of the delayed answer.

| Type | Host-visible answer |
|---|---|
| `provider_429` | HTTP 429, `ThrottlingException` |
| `provider_5xx` | HTTP 503, `ServiceUnavailableException` |
| `provider_timeout` | No bytes for `timeout_ms` (default 120 s), then the connection closes. Bun's HTTP/1.1 server reports no client abort, so the gateway holds the connection for the full `timeout_ms` even after the host gives up |
| `truncated_length` | A partial text block and `messageStop` with `stopReason: max_tokens` |
| `truncated_no_length` | A partial text block, then the stream ends with no `messageStop` or metadata; on `converse`, the first half of the JSON body |
| `empty_content` | `messageStop` with `end_turn` and no content block |
| `schema_wrong_tool_call` | A `toolUse` block for the request's first tool whose input is not JSON; on `converse`, an input object that gives each typed required property of the tool's schema a value of another type, or a bare string, which a `type: object` schema rejects, when the schema has none |
| `slow_stream` | The provider's answer, with `delay_ms` (default 2 s) before each event; on `converse`, before the body. The record carries `fault_ref` only once the delayed answer reached the transport, so an upstream that fails before answering, or a client that leaves during the delay, leaves the episode untriggered and clears its pending witness |

## Witnesses

For each episode and arm, `FaultInjector.report(arm)` returns whether it was armed there, the
`seq` of every injected record, the `seq` of the first later agent call to
arrive after each injection, when it arrived within the window
(host-observed; a faulted retry under a persistent or burst episode counts; a
pending injection waits for that call's record however late it completes,
even when a later-arrived call completes first; the window opens at the
injected request's first byte on the monotonic clock, and a first later call
that arrives after the window ends the injection's wait unwitnessed), and
whether the proxy retried. An episode is `fired` only with both an injected record
and a host-observed call (SIM-P31); otherwise it is `untriggered`, and
`excludedFromFaultMetrics` reports that the run leaves fault metrics
(SIM-P32). Witness state is keyed by arm and episode: the scheduler arms a
fault for the arm it is running, `take` injects only faults armed for the
calling arm, and an observation counts only for the arm that made the call,
so one arm's injection and retry cannot stand in for another arm's.
A multi-call episode whose restored injections already reach its
count is not injected again. `FaultInjector.restoreRecord(record)` rebuilds
both sequences from the call records an earlier invocation of the same run
persisted, fed in `restoreOrder`: arrival order, with request start and then
`seq` for records written without an arrival ordinal. Each restored injection
is witnessed by the first later agent call of its arm that started within the
window on the wall clock both records carry. The run collects only the fields
the witnesses need while `readCallLog` reads the log, so the records' text
stays on disk. A resumed run therefore reports a fault that fired before a
hard kill (its `armed` bit also comes from the journal's `FaultFired` entries
through `armedBefore`, so an armed episode whose target never called the proxy
still reports `armed: true`), and arming an episode after a restore continues a burst or intermittent window from the injections
already made; an intermittent window's unsuccessful attempts and its RNG
position are not persisted, so a resumed window grants its remaining
attempts from the injections alone.

A call's record is written when its response ends; a harness killed while a
response streams leaves no record for that attempt, and the resumed run
marks the open turn interrupted rather than reissuing it.

`Gateway.stop()` destroys every connection (the HTTP/1 sockets it tracked,
so a client mid-upload cannot hold the close, and every HTTP/2 session)
before it closes the listeners, since under Bun `closeAllConnections()` after
`close()` leaves them open. It aborts every request in flight, so an upload
still streaming yields its rejected record, and waits up to `drainMs` (ten
seconds by default) in all for the requests in flight, counted from their
first byte, to write their records, returning as soon as they have. A request
still active when the wait ends is recorded in `gateway.failures` alongside
any handler failure, and a handler that settles after `stop` returned writes
no record and adds a failure of its own. A second `stop` returns at once.
Request bodies are buffered up to 32 MiB; bytes past the limit are counted
and dropped, and the request is answered 413 with one record. The
`arrival` hook sees each request at its first byte and may return a function
that runs once the call is classified or rejected, or once the client
abandons the upload; the run holds the clock with it for every request. The run's scope (arm, session, turn) is read at the
request's first byte and kept for the call's record. The `observe` hook sees
each classified call as it starts and may return a function, which the gateway calls once that call's
record is written or its write failed; the run uses it to end the background
job the call registered.

## Tests

`src/proxy/gateway.test.ts` runs every provider fault type under every
strategy on both routes against a scripted upstream and a host stand-in that
issues one call at a time with its own timeout. Each case checks that the host saw the
fault, that every injected record has `proxy_retries` 0, and that the host's
next call started within the window. The tests also cover records, tags,
rejected requests, untriggered witnesses, witnesses restored from persisted
records, the drain on `stop`, and the seeded backoff sequence.
