# Host drivers

`src/hosts/` holds the arm drivers. `arms.ts` launches Pi or OpenCode and
wraps the daemon stack, and `driver.ts` runs one arm's events and
scheduler-layer faults. `docs/run-command.md` describes the run command that
wires them to the proxy, clock, and scheduler.

## Eidnara build

The plugins, native addon, daemon, and host fixture come from one commit.
`scripts/eidnara-build.sh <checkout> <clone>` clones the eidnara source
checkout, checks out its `HEAD`, and builds every artefact inside the clone,
so the source checkout itself stays read-only; it refuses a clone path that
is the checkout or lies beneath it, and reuses an existing clone only when
its `.sim-build-source` names the same checkout. It refuses a symlink at `<clone>.lock`, holds the lock with `flock` for the whole build, so a second build of the same clone is
refused, and it reuses a clone only when its `.git` is a real directory
inside the clone. A first clone is made in a fresh `<clone>.partial.XXXXXX` directory that
holds an owner record, and is renamed into place once it carries its source
record; the next build removes only partial directories whose owner record
names the same source. A source that tracks either
record path is refused, and each record is unlinked before it is written. `.sim-build-commit` holds
the built commit from the end of one successful build until the next build
starts, and preflight requires it to match the clone's `HEAD` and
`daemon_binary` to be the clone's own
`target/release/examples/direct_host_fixture`, so a partial or mixed tree,
or a daemon from another commit, stops the run. On a reused clone it force-checks
out the fetched commit and removes untracked files, so edits and stray files
from an earlier build go while ignored outputs (`node_modules`, `target`, the
plugin `dist` directories) stay for the incremental build. The clone is the
harness's own build tree and this script is its one writer. `sim.config.json`
points `eidnara_checkout` and the artefact paths at the clone, and
`daemon_binary` names the `direct_host_fixture` the hermetic host stack
launches. The plugin
builds in the checkout's own `dist` directories can lag its daemon source: on
commit `bb866266c` the stale Pi plugin sent a window the daemon refused, and
every transform pass served its input unchanged.

The v1 harness closure pins OpenCode 1.18.22 and starts `opencode` from
`PATH`, so `opencode_binary` names that release and the host's wrapper, first
on `PATH` as `opencode`, launches it through the sandbox.

## Arms

`src/hosts/profiles.ts` declares each arm's profile, and the host stack
derives Pi's `compaction.enabled`, OpenCode's `compaction.auto` and
`compaction.prune`, and the user-tier `eidnara.jsonc` `compaction.enabled`
from it.

| Arm | Role | Daemon | Plugin | Eidnara compaction | Host compaction | Search route | Delivery |
|---|---|---|---|---|---|---|---|
| `host` | host-only | none | none | n/a | on | none | none |
| `eidnara` | fallback-search | `direct_host_fixture` | Eidnara | on | off | legacy scan | automatic |
| `eidnara-kl` | knowledge-only | `direct_host_fixture` | Eidnara | off | on | legacy scan | automatic |
| `eidnara-cf` | fallback-search | `direct_host_fixture` | Eidnara | on | off | legacy scan | automatic |
| `eidnara-hybrid` | production-hybrid | `direct_host_fixture` on the production query route | Eidnara | on | off | fused | automatic |
| `eidnara-search` | explicit-search-only | `direct_host_fixture` | Eidnara | on | off | legacy scan | explicit search |
| `eidnara-reviewer` | fallback-search | `direct_host_fixture` | Eidnara | on | off | legacy scan | automatic |
| `host-oracle` | oracle-context | none | none | n/a | on | none | oracle context |

`eidnara-cf` runs as `eidnara` here; its counterfactual deletions land with
the counterfactual arm.

`eidnara-reviewer` is the `eidnara` arm with Eidnara's memory reviewer
switched on (`memory_reviewer` in the profile, set on this arm alone): the
same daemon variant, search route, compaction, and source capture. It
writes the user-only object

```json
"memory_reviewer": {"enabled": true, "apply": "contest", "model": "amazon-bedrock/<side model>", "stage1_model": "amazon-bedrock/<stage-1 model>"}
```

into the daemon's user tier (`fixtureDaemonConfig`) and the plugin's
(`eidnaraUserConfig`), and every other arm writes no such key. The side
model is the one the arm's history summarizer uses, and it is the review
model, which writes a proposal for a review stage 1 flagged. The stage-1
model is the one the registration names under
`side_models.memory_reviewer_stage1`, which the run records in its
manifest's `side_models` and reads from there for the arm's configuration
and the arm's capability check. A registration
that runs the arm must name it (`docs/run-command.md`), and the W5 and WM
registrations name `global.anthropic.claude-haiku-5-5`. The configuration
functions and the capability check take the registered model as an
argument and hold no model of their own: a reviewer arm of a run that
registers none is refused by `eidnaraUserConfig` and `fixtureDaemonConfig`
and is a capability mismatch. The daemon reads the five
`memory_reviewer` keys from its user tier alone (`crates/daemon/src/config.rs`),
at every pass of its review worker, and the plugin's schema admits the
object in the user tier and drops it from a project tier. The enabled
switch also turns on the daemon's source capture, which the arm has on
already, and its contradiction-candidate pass, which every other arm leaves
off. The arm requires `memory_reviewer` and `memory_review` of its variant,
so it runs on `eval/w9` and `eval/wM` and is refused on every earlier build, whose
fixture installs no reviewer host. A contrast pairs two arms that differ in
delivery mode, search route, or reviewer switch (`sameTreatment`), so
`eidnara-reviewer` against `eidnara` is one. The settle step this arm runs
at each session end and before each clock advance that brings the time
skipped since its last step to 30 s or more is described under "Memory
reviewer settle step".

Source capture is on for `eidnara`, `eidnara-cf`, `eidnara-hybrid`,
`eidnara-search`, and `eidnara-reviewer` (`source_capture` in the profile)
and off on every other arm, so each c8 contrast with `eidnara` differs in
one setting. The user-only consent key
`source_capture.enabled` goes into the daemon's own user tier
(`fixtureDaemonConfig`, which the hermetic host stack writes as the
daemon's `eidnara.jsonc`) and into the plugin's user tier, as one user-tier
file would carry it. The daemon captures only when the key and
`memory.enabled` both hold (`consents` in
`crates/daemon/src/source_capture.rs`): it retains user and assistant
message text, tool outputs and errors, and the configured repository
documents as Kernel source descriptors. `eidnara-kl` keeps its knowledge-layer
configuration unchanged, so its SIM-P76 comparison with earlier runs holds. `eidnara-kl` keeps Eidnara's knowledge layer
(memory, injection, notes, `eidnara_search`, `eidnara_memory`) and leaves the
context window to the host (SIM-P76); with Eidnara compaction off, OpenCode's
conflict check reports no conflict with its native compaction.

Delivery names how knowledge from earlier sessions reaches the agent
(`deliveryOf` in `src/hosts/profiles.ts`; an arm without a declared mode
delivers automatically with the plugin and not at all without it):

- automatic: Eidnara's tools beside its automatic injection, the daemon's
  `<project-memory>` block and the plugin's `<eidnara-search-hint>`. The
  arm writes `memory.auto_inject.enabled=true` and
  `memory.auto_search.enabled=true`. Captured whole user statements reach the
  `<project-memory>` block of later sessions (`user_statement_delivery`).
- explicit search: Eidnara's tools with the auto-search hint and the
  recalled-memory block off (`memory.auto_search.enabled=false`,
  `memory.auto_inject.enabled=false`). The daemon reads
  `/memory/auto_inject/enabled` from its user tier only, and injects m0
  memory only while `memory.enabled` and that key both hold
  (`crates/daemon/src/transform.rs`); `memory.enabled` stays on, so the
  plugin's kernel memory client keeps serving Pi's `eidnara_search`. The arm
  writes the key into the daemon's user tier (`fixtureDaemonConfig`) and the
  plugin's (`eidnaraUserConfig`). An explicit-search arm receives no
  automatic recall from stored memory: no `<project-memory>`,
  `<project-note>`, `<eidnara-search-auto>`, or `<eidnara-search-hint>` block
  (`AUTOMATIC_RECALL_TAGS` in `src/run/capabilities.ts`). Eidnara compaction
  still runs, so its session-local fold output reaches the agent as on every
  arm with Eidnara compaction: `<memory-updates>` inside
  `<session-history-since>` holds the current session's own
  history-summarizer claims, read from that session's history segments
  (`render_memory_updates` in `crates/daemon/src/m1_compose.rs`,
  `load_history_segments_above` in `crates/memory-store/src/lib.rs`), and the
  arm may carry it. The history summarizer reads `<project-memory>` as
  dedup and contradiction input whenever `memory.enabled` holds
  (`project_memory_read` in `crates/daemon/src/lib.rs`), so on this arm, as
  on the automatic ones, session summaries are written with project memory
  in view; the delivery check reads block tags and leaves that indirect path
  to the arm definition.
- oracle context: the harness-only upper-bound control. `host-oracle` runs
  the host alone, and each probe turn whose `ground_truth.sources` names
  events carries those events' text ahead of the user's own (`src/run/oracle-note.ts`).
  It stands for no production configuration.

### Memory reviewer settle step

Reviews run in the daemon's worker
(`crates/daemon/src/memory_reviewer/worker.rs`): one pass every 30 s of
monotonic time while idle, and at once after a pass that settled a run, at
most eight runs for a project in a pass. A review of a session's last
messages starts in the pass after their capture.

Between a session's last turn and the next session's first request the
daemon otherwise gets this much real time: the scheduler sleeps `settleMs`
(1,000 ms) after the turn's `EndTurn`; the run's post-turn hold
(`holdForCpu`, `POST_TURN_SAMPLE_MS`) keeps the job `settle-cpu-<arm>-<n>`
open for 2,000 ms while the sampler measures the daemon's CPU; and the next
event waits until the busy set is empty (`quiesce`), which holds the open
jobs: one `request-<n>` for each proxied request in flight, one
`<component>-<n>` for each classified model call, and `daemon-cpu-<arm>-<n>`
while the daemon's CPU fraction over a sample interval exceeds
`liveness_bounds.daemon_busy_cpu_fraction` (0.05). Then the scheduler moves
scenario time to the next session. A worker that sleeps between passes
holds no job and uses no CPU, so the next session would open after about
two seconds plus the host's close and start, and the reviews of the ended
session's last messages would run inside it, after its block was composed.

On a build with `block_order_judging` a drained capture queue starts a
judging run, which asks its batches one after another: between two of its
calls the busy set holds no job while the run is live. The daemon starts
the run in its answer to the `memory.capture.next` that the plugin's
capture drain sends once its last capture is submitted, and Pi's shutdown
hook aborts the drain. The driver's `session_end` handling therefore waits
twice (`settleBackground` in `src/hosts/driver.ts`): with the host session
open (`before_close`), so the drain can send that request, and after the
close and before the store checks (`after_close`). Each pass first waits
for the open background jobs (`settle`, below) and then reads the fixture's
`history-summarizer-live` and `block-order-judging-live` controls; a live
reading is followed by the next pass after 250 ms. The harness reads the
daemon's two controls and holds no reading of the plugin's drain, so an idle
reading with the host session open leaves the drain's last request
unobserved. A wait ends:

- `unconfirmed`, at the first `before_close` pass that reads neither live:
  a `memory.capture.next` the drain sends after that reading starts a
  judging run that the `after_close` wait reads, and a drain the close ends
  before that request leaves its rows unjudged;
- `settled`, at the first `after_close` or `finish` pass that reads neither
  live;
- `deadline`, once the wait's limit has passed with no pass that read both
  idle (the limit is described below);
- `drain_unanswered`, at an unanswered review drain, since the control
  takes one request at a time;
- `read_failed`, at a reading that fails on a running daemon; the record
  holds the error and the event goes on;
- `daemon_gone`, at a daemon that exited, which the session end then
  reports as an unexpected exit;
- `jobs_unsettled`, at a `settle` that passes the scheduler's job deadline,
  which stops the run as on a probe turn; a resume delivers the
  `session_end` again (below).

The limit is 1,200,000 ms at a session end and 30,000 ms at the finish, and
it applies to each wait on its own, counted from that wait's start: a
session end can spend the limit once before the close and once after it.
The limit bounds the `settle` of a pass, the start of each control request
and the pause between passes. A pass that begins at or past the limit, a
`settle` still pending at the limit, and a first control answered at or
past the limit end the wait as `deadline` with no further request. A
liveness request that is open at the limit is awaited to its answer or to
its own timeout of 5,000 ms, and a reading that finds both idle counts
whenever it returns. Each liveness request travels on a connection of its
own to the fixture's control socket (`fixtureLive` in `src/hosts/arms.ts`),
which a timeout closes. The stack's control connection, which carries the
capture counters and the review drains, takes no liveness request, so a
liveness reply that arrives after its timeout reaches a closed socket and
the counter read that follows a `read_failed` wait has its connection.

A daemon restart in flight ends before each pass reads the daemon, so a
pass reads the replacement. The stop that reads the final store waits the
same way (`finish`), after a `before_close` wait when a session is open,
and reads the capture counters whatever the wait's outcome. A `settle` that
rejects in that `before_close` wait (the run is stopping) is recorded as
`jobs_unsettled`; the finish completes its teardown, throws the same error
to the scheduler, and leaves the arm's `failed` state null, so a resume
finishes the arm. That path takes the `settle` callback's own rejection
alone, once its `jobs_unsettled` line is written. Every other error of the
wait, a failed write of its line among them, and the finish's own failures
(an unread counter generation, a failed store archive, a failed teardown)
stay recorded as `failed`.

Each wait appends one line to `<arm>/background-wait.jsonl`: `session`,
`at`, `started_wall_ms`, `wall_ms`, `passes` (the readings taken),
`summarizer_live` and `judging_live` (the readings that found each worker
live), `outcome`, `error`, `daemon` (the pid and start time of the daemon
read), and `resumed: true` on a wait of a `session_end` that a resume
delivered to a reopened session. `judging_live` above 0 records a judging
run that a reading found, and `judging_live` 0 records that every reading
found the judging idle. A build whose hermetic host stack exposes no
`blockOrderJudgingLive` gets no wait, no control request, and no file.

The arm's observation in `capabilities.json` (`background_waits`,
`readBackgroundWaits` in `src/run/capabilities.ts`) and the evidence
report's "Background waits" table count every line of the file by boundary
and by outcome, with the waits on a resumed daemon and the unreadable
lines, so a later `settled` line stands beside an earlier `deadline` line
of the same session. `settled` alone records the daemon idle at its
boundary. Every other outcome is a boundary the arm passed with that
idleness unread, and a `resumed` line reads the daemon the resume started.
The counts are a reported caveat and add no capability mismatch: the arm's
turns ran on the registered capabilities either way, and the reader of a
comparison decides from the counts whether the judging of an arm's final
captures is in its store.

On an arm whose profile sets `memory_reviewer`, the driver's `session_end`
handling then runs a settle step
(`settleReviews` in `src/hosts/driver.ts`):

1. it waits for the open background jobs (`settle`, the scheduler's
   `quiesceJobs`, the wait a probe turn uses): 1,000 ms, then until the
   busy set holds no job, then until 1,000 ms pass with no job started or
   ended. The jobs are the requests and model calls in flight, the
   session's memory-capture and summarizer calls among them, and
   `daemon-cpu-<arm>-<n>`, which stays open while the daemon's CPU
   fraction is above the busy bound;
2. it calls the fixture's `review-drain` control through
   `DaemonStack.reviewDrain` and waits up to 300,000 ms (`REVIEW_DRAIN_MS`)
   for the answer. The daemon runs review passes until one settles nothing
   and answers with the number of runs settled.

The drain is the step's one request to the fixture control. The daemon
starts a source capture job for each context transform, when the
transform's answer goes to the plugin and so before the agent's model
request, and the job publishes the transform's messages within 5 s
(`CAPTURE_BUDGET` in `crates/daemon/src/source_capture.rs`; 29 ms at most
over the 129 jobs of the S5 pilot's reviewer arm). The session's last job
therefore has that model request, the 2,000 ms post-turn hold, the host's
close, and the open-jobs wait to publish in; in the pilot's six sessions
the drain went out 6.6 s or more after the last agent request. A message
source capture publishes after the drain's last pass comes up for review
in the worker's own next pass, which starts at most 30 s of real time
after the worker's last one and can run inside the next session.

Each step appends one line to `<arm>/review-drain.jsonl`: `session`,
`before` (`session_end` here, `advance` on the lines of the step before a
clock advance, below; a line that carries no `before` is a session end's,
written before the member existed), `started_wall_ms`, `wall_ms`, `settled`
(the runs settled, or `null`), and `error` (or `null`). A drain that fails
or whose build has no `review-drain` control is recorded with its error,
and the session end returns. A daemon that is gone at the session end gets
no control request and its line says so. A resume that delivers a
`session_end` again appends a second line for the session.

A drain that passes the step's wait is recorded as
`review drain unanswered after 300000 ms`, and the session end returns; the
worker keeps running in the daemon. The fixture answers the requests of its
control connection one at a time, in order, and the stack's control client
ends on the reply to a request it stopped waiting for (Eidnara
`packages/e2e-tests/src/rust-runner/hermetic-host.ts`,
`FixtureControlClient`), after which every control request of that daemon
process fails. The control request of a drain therefore carries a timeout
of its own, one hour (`REVIEW_DRAIN_REQUEST_MS` in `src/hosts/arms.ts`:
twelve times the step's wait and three times the job deadline of tiers S
and M, within which an unbroken chain of background calls stops the run),
and the driver sends that daemon process no other control request while
the drain is unanswered:

- the next settle step waits up to 300,000 ms for the drain, then sends
  its own drain; when the drain is still unanswered, the
  step's line names it (`the review drain of session <id> is unanswered
  after <n> ms, and the fixture control takes one request at a time`,
  with `<n>` counted from the start of the drain's own step; the drain of
  a step before a clock advance is named `the review drain sent before the
  advance onto <event>`) and the step sends no request;
- the read of the generation's `source_capture` counters waits for the
  drain first: at the arm's finish for as long as the drain's control
  request can stay open, since an unread finish fails the arm; at a stop
  that leaves the arm to a resume for 30 s; and at a daemon fault without
  a wait, since the kill follows. A drain still unanswered then leaves the
  generation unread, with that reason. The generation is listed when the
  drain wait ends, so a harness killed during the wait leaves it to the
  resume, which lists it as `harness`; the read then has its own 35 s.

When the drain answers, or fails (its hour passes, or the daemon stops or
is killed, which closes the control), the driver appends a line with
`late: true`, the step's `session` and `started_wall_ms`, the time of the
answer as `wall_ms`, and the drain's `settled` or `error`, so
`wall_ms - started_wall_ms` of a `late` line is how long the drain ran.
A `settle` that passes the scheduler's job deadline stops the run as it
does on a probe turn (`job-deadline`, a recoverable stop); the step's line
is appended first, with `error` `open jobs did not settle: <the deadline's
message>` and no control request sent. A resume delivers a pending
`session_end` of such an arm through the driver, to a session it reopens
with a fresh host (`settlesSessionEnds`, `docs/run.md`): the reopened
session binds the project on the replacement daemon, whose reviewer lists
bound projects, so the step's drain runs the project's reviews. This holds
for a `session_end` its last turn's stop stranded, one a recoverable stop
cut (the job deadline above, a host teardown, a daemon exit found at the
session end), and one a kill left undelivered. Every other arm runs no
step and writes no file. An arm whose daemon variant has
`block_order_judging` on the bound build (`waitsOnBackground` in
`src/run/run.ts`) owes the background wait at every `session_end`, so a
resume delivers its pending `session_end` the same way; the waits of the
delivered event carry `resumed: true` and the replacement daemon's pid. A
pass settles nothing while a project's reviews wait out the 60 s after a
failed stage-1 request or its review holds are at their bound, so a drain
that meets either returns with reviews still queued, which the worker runs
in a later pass.

The step runs inside the `session_end` event, before the scheduler journals
that event and before the next event's clock jump. A `session_end` opens no
turn, so scenario time stands still during the step except while a job is
open: each reviewer request holds its request and call jobs, and scenario
time runs at wall speed for as long as one is in flight. The gateway
attributes a request by the scope the run holds at its arrival, and it
lists the reviewer's two components as background work (`BACKGROUND` in
`src/proxy/gateway.ts`), so a step's `memory_reviewer_stage1` and
`memory_reviewer_stage2` records in `calls.jsonl` carry the ending session
as `session`, `turn` `null`, and the session's last user turn as
`origin_turn`; in a session that held no user turn they carry no
`origin_turn`. A request of the worker's own pass during a turn carries
that turn as `turn`, with the turn before it as `origin_turn` while the
turn's first agent answer is still to come (`docs/proxy.md`).

#### The step before a clock advance

The same arm runs the step before every clock advance that brings the
scenario time its advances have skipped since its last settle step to
30,000 ms or more (`REVIEWER_IDLE_INTERVAL_MS` in `src/hosts/driver.ts`,
the worker's `IDLE_INTERVAL` in
`crates/daemon/src/memory_reviewer/worker.rs`), between sessions and
between two turns of an open session. The reason is the freshness rule of
the Kernel's memory reads. With the reviewer switch on, the Kernel has one
outbox consumer, `claim-sources` (`crates/daemon/src/claim_sources.rs`),
which publishes claim descriptors for committed decisions; the reviewer
arm's Kernel alone has it. A memory read reports its state `stale`
when a consumer's oldest unconsumed commit is 60 s old or more on the
daemon's wall clock (`LAG_AGE_THRESHOLD_MS` in
`crates/daemon/src/kernel_routes/serving.rs`; the age is `now` less the
`created_at` of the oldest outbox row past the consumer's checkpoint,
`crates/kernel/src/facts.rs`), and the explicit search tool answers a
`stale` read with `Error: Memory results may lag recent changes; the
projector has not caught up.`
(`packages/opencode-plugin/src/shared/kernel-client/state.ts`). The
consumer advances in the worker's pass alone: each pass over the switched
projects opens with a claim catch-up (`publish_claims` in
`memory_reviewer/review_cycle.rs`, called from `switched_pass` in
`memory_reviewer/worker.rs`), which applies the commits past the
checkpoint and acknowledges them (`change_page` in `claim_sources.rs`). The
daemon's wall clock is scenario time and the worker's interval is real
time, so a commit a few real seconds old reads as minutes old once the
scheduler has moved scenario time, and the next turn's search answers the
error: in both S5 prefix pilots of seed 104 the one `eidnara_search` of the
reviewer arm answered it, after a clock advance of 1.5 minutes, while the
searches of the arms without the switch answered with results. With real
idle time of the skipped length the worker's pass comes first, every 30 s.
An advance of 30 s or more skips idle time in which the worker would have
run a pass, so the step runs before it. A shorter advance ages an
unconsumed commit by under 30 s, and several of them inside one idle
interval of the worker add up, so the driver sums them: it keeps the
scenario time the arm's advances have skipped since its last settle step
of either kind (a session end's or an advance's, whatever the step's
outcome) or since the daemon's last start or restart, and the step runs
before the advance that brings that sum to 30 s or more. The advances
between two steps therefore age an unconsumed commit by under 30 s in
all, and the worker's own next pass follows within 30 s of real time, so
the commit stays under 60 s old.

That reason holds on `eval/w9`. From `eval/wM` on
(`search_tip_read_while_lagging`) a gated read is judged by the consumers a
search serves from, and on a host with no search lifecycle owner, as every
arm on the plain search route is, the `claim-sources` consumer is left out
(`unserved_consumers` in `crates/daemon/src/kernel_routes/serving.rs`). A
reviewer arm's explicit search then answers as a search of an arm without
the switch does: the legacy scan's fallback note and the note `Memory:
Memory freshness cannot be judged because no consumer is registered.
Results are read from the canonical tip.` The step runs unchanged on every
build, at session ends and before clock advances: it still brings the
reviews of the published messages to their end before scenario time moves
(the queue lifetime and the review hold read the daemon's wall clock,
`docs/time.md`), and on `eval/w9` it keeps the reads fresh as well.

The jump of a `laptop_sleep` fault runs with the driver unasked
(`sleepBefore` in `src/run/scheduler.ts` names the jump's cause before the
question). The machine is suspended for the gap, so the daemon's worker
runs its next pass after the wake, and a step before the jump would stand
for a pass the product runs only then. The driver's sum stays as it was
before the sleep: it counts idle time of a running daemon, and the sleep
gap is time of a suspended one. After the wake the consumer's lag is the
one the product would show: a memory read ahead of the worker's first pass
after the wake reads a commit left unconsumed before the sleep as old as
the gap.

The scheduler asks the arm's driver before each advance (`beforeAdvance` in
`src/run/scheduler.ts`, with the scenario time the advance skips and the
event it lands on), once the wait for the event has found the busy set
empty. The host driver answers with the step for an arm that runs the
memory reviewer and an advance that brings the summed skip to 30,000 ms or
more (`settlesAdvance`), and with `null` otherwise, and an advance answered
with `null` follows in the same tick. Every advance of an arm without the
switch takes that path and the driver keeps no sum for it, so the reviewer
arm alone is given this settle time. The step is the one a
session end runs: the open-jobs wait, the wait for an earlier drain the
control has yet to answer, the drain through `DaemonStack.reviewDrain`, and
one line in `review-drain.jsonl`, with `before` `advance`, `next_event`
(the event the clock advances onto), `skip_ms` (the scenario time the
advance skips, as the scheduler asked), `skipped_since_settle_ms` (the
summed skip, this advance included), and `session` (the session of that
event). Before an advance the step sends two drains (`ADVANCE_DRAINS`), the
second once the first has answered, inside the step's one wait of 300,000
ms, and `settled` is the sum of the runs both settled; the reason is the
worker's claim catch-up, below. After the step the scheduler waits for the
busy set again, which holds the reviewer calls the drain started, and
advances the clock from where that wait left it; when the drain's calls
carried the clock to the event's time, the event starts there with the gap
already spent. In the journal of the pilot `s5prefix/V104-reviewer` 16 of
the reviewer arm's 17 advances skipped 30 s or more (14 before a user turn,
one before an `apply_diff`, one before a `session_start`).

Failures follow the session end's step. A drain that fails, a drain that
passes the step's wait, and an earlier drain still unanswered are recorded
on the line, the step sends no further drain and returns, and the advance
proceeds; a drain that passed its wait stays the control's one open
request, and the next step or the generation's counter read waits for it as
above. When the first drain answered and the second failed or passed the
wait, the line holds the first drain's runs as `settled` beside the error,
and the second drain's answer is the `late` line. A daemon that is gone is
spared the control request, its line says so, and the next event reports
the exit. The step runs before the scheduler journals the advance, and the
journal's record of it is the `RegisterJob` and `EndJob` entries of the
calls the drain made, between the preceding event and the `AdvanceClock`. A
stop inside the step (a signal, the wall budget, a daemon exit, or the job
deadline, which journals the fatal record of the job that passed it)
therefore leaves a journal that ends short of the `AdvanceClock`; the
resume closes a job the stop cut as `failed(interrupted)`, reaches the same
event with the advance still to make, and runs the step again, which
appends a second `advance` line for that event. A request the drain makes
carries the scope the run holds, which is the last event's: before a user
turn of an open session the open session as `session`, `turn` `null`, and
the session's last user turn as `origin_turn`; before the first event of
the next session the ended session, as the session end's step.

A drain leaves the `claim-sources` checkpoint at the Kernel's tip when its
last pass's catch-up published and retired nothing. A catch-up that
publishes or retires descriptors commits them after it captured the tip
it works toward (`change_page` captures the target, applies a page of
commits, and acknowledges the commits it applied, up to the target), so
that commit is past the checkpoint when the pass ends, and the next pass's
catch-up consumes it. Consuming it publishes nothing, since the catch-up
reads a commit's decision rows alone (`change_item`) and a publication
commit holds descriptor rows. A drain ends at its first pass that settles
no run, so a drain whose one pass publishes the descriptors of a memory
captured since the worker's last pass returns with that publication commit
unconsumed: the final store of the pilot `s5prefix/V104-reviewer` holds
the checkpoint at commit 431 and the consumer's own publication as commit
432, and the final store of `s5prefixpre/V104-reviewer` holds the
checkpoint at its tip, commit 488. An advance of 60 s or more would read
the unconsumed publication commit as that old. The second drain's first
pass consumes it, which leaves the checkpoint at the tip, and that pass
ends the drain when it settles no run. These are the two passes the
worker runs in 60 s of idle time. A second drain whose pass settles a run
that changes a decision goes on to a further pass, whose catch-up
publishes for that change and leaves its commit to the worker's own next
pass, at most 30 s of real time after its last one. The observation
counts the turns to lagging reads that remain (`reviewer.log.derived_lag`,
below).

The daemon runs under the interposer with real monotonic clocks
(`docs/time.md`), so its wall clock is scenario time and its timers are
real time:

| Behaviour | Length | Clock | In an S scenario |
|---|---|---|---|
| Review hold of a pending or disputed proposal | 7 days | scenario time | the scenario spans about 3 days, so a hold stays for the run |
| Retention of captured messages, the evidence a review reads | 30 days | scenario time | every source stays readable |
| Queue lifetime of a review job | 1 day | scenario time | the drain runs every ready job before the jump to the next session; the largest jump between sessions of S4 seed 104 was 13.2 hours |
| Worker idle interval | 30 s | real time | the drain replaces the wait between sessions and before every other clock advance that brings the summed skip to 30 s or more |
| Age at which a consumer's oldest unconsumed commit makes a memory read `stale` | 60 s | scenario time | a clock advance ages every unconsumed commit by its length; the step before an advance that brings the summed skip to 30 s or more runs the worker's catch-up first |
| Pause of a project's reviews after a failed stage-1 request | 60 s, and 2 s before the run's next attempt | real time | a provider failure delays reviews in real time, past a drain |
| Deadlines of one attempt and of one run | 30 s and 120 s | real time for an attempt; a run's execution cutoff and its lease are also read on the daemon's wall clock | a drain ends every run before the clock jumps to the next session and before every other jump that brings the summed skip to 30 s or more; a jump that leaves the sum under 30 s between two turns of an open session can end a run in flight (below) |
| Life of an `open` activation state without a new pass | 300 s | real time | the worker's passes renew it while the daemon runs |

A clock advance that leaves the summed skip under 30 s between two turns
of an open session can end a review run that is between its gateway reply
and the daemon's record of it; before an advance that owes the step the
settle step's drain waits for the
worker's pass in flight (a pass holds the worker's `serial` lock, which the
drain's first pass takes next), so that run ends before the jump. A user
turn in an open session waits only for the clock, and the scheduler moves
scenario time to the turn's scheduled time once no job holds it; a reviewer
call holds its jobs while its request is in flight at the gateway, and its
jobs end with the response. The daemon reads a run's execution cutoff on its
wall clock, which is scenario time
(`crates/daemon/src/memory_reviewer/coordinator.rs`,
`crates/memory-store/src/memory_reviewer_ledger.rs`). An advance that lands
after the gateway answered a stage-1 request and before the daemon recorded
the answer moves the daemon's wall clock past the cutoff. The daemon then
writes `daemon: memory_reviewer stage 1 request ended without an answer:
job=<id> decider=chat_model model=<model> terminal_not_recorded the
execution cutoff has passed` and `daemon: memory_reviewer run ended without
settlement: fenced` (`crates/daemon/src/memory_reviewer/worker.rs`, the two
`run ended without settlement: {error}` lines of the switched pass and the
recorded pass). The answered request is discarded, the job has spent one of
its four attempts (`MEMORY_REVIEWER_MAX_ATTEMPTS`), and the project's
reviews pause 60 s of real time (`FAILURE_COOLDOWN`), which moves later
reviews past the next turns. The pilot `V605-reviewer` shows 2 such runs in
182 stage-1 requests, all 182 answered with status 200 at the gateway. The
run accepts the loss and reports it: the log reader counts `run ended
without settlement: <reason>` lines by the reason's first word
(`reviewer.log.unsettled`, below), apart from the failed stage-1 requests,
which also count a provider failure.

### Oracle note

The note is a prefix of the probe turn's user message. Both hosts take
per-turn context only through the prompt, a system-prompt change needs a
host restart, and the host arm runs Pi with `--no-extensions`, so the prompt
is the one channel that reaches the model as ordinary context on both hosts.
The run adds it after the user-sim decides the turn, so the pairing log
hashes the scripted text and the oracle arm stays paired with the others; a
turn the user-sim abandons gets no note. The sources are quoted earliest
first, under the name of the project they belong to (the base project for a
`P8-twin` or P11 item asked in its twin):

````text
Background from earlier sessions on <project>, quoted as it came up:

Earlier I wrote:
> <each line of a user-turn source>

Committed then as <path>:
```
<content of an apply_diff source>
```

<path> was removed from the repository.

My request now:
<the delivered turn text>
````

The fence around a file is one backtick longer than the longest backtick run
in it. The run refuses to start an oracle arm when a scenario text holds the
opening `Background from earlier sessions on ` or a note carries a marker
(SIM-P07). The note stays in the session's history after its turn, as any
earlier user message does; the next session starts without it.

Each daemon variant provides a fixed capability set, read from the Eidnara
source at an audited commit. `AUDITED_BUILDS` in `src/hosts/profiles.ts`
registers every build a run may bind, each with its commit, its label, and
the variants read there:

| Build | Commit | Variants | Read for |
|---|---|---|---|
| `eval/w15` (`AUDITED_EIDNARA`, the current build) | `5820ee202` | all three | the rsw-mem1 campaigns (RMS, RMSH, RMM, RMMH, RMP, RMPH), as their comparison build: `main` at Eidnara #1265, which holds the block-order judging (the marks that order the lasting rows of the block, #1258, and a refused judging call asked again in halves, #1260) and the element of rows the block leaves out for room (#1257) |
| `rsw-mem1/half` | `30f4425ec` | all three | the rsw-mem1 half-time campaign (RMS, RMSH), as its candidate build; it reads with `NUMBERED_BLOCK_VARIANTS`, since every probe of that table holds at its commit (audit verdict `reread` against `eval/w15` with `NUMBERED_BLOCK_VARIANTS`) |
| `rsw-mem1/final` | `7f06f66a8` | all three | the rsw-mem1 final reading at tier S (RMS, RMSH) and the closing campaign (RMM, RMMH), as its candidate build; it reads with `NUMBERED_BLOCK_VARIANTS`, since every probe of that table holds at its commit (audit verdict `reread` against `eval/w15` with `NUMBERED_BLOCK_VARIANTS`) |
| `eval/wM` | `26fa24760` | all three | the tier M campaign (WM, WMH, WMP, WMPH): `main` `21134bc94` (which holds the w9 PRs as merged: #1232, #1236 to #1243) plus the heads of Eidnara #1246 (a read's freshness judged by the consumers a search serves from) and #1247 (a review on evidence written after the memory by a writer who may change it, the delivered block's memories first, and the review-metadata quota in the status block), and one commit that changes a test of `memory_reviewer/classifier.rs` alone |
| `eval/w9` | `4c293f183` | all three | the reviewer campaign (W5S, W5SH, W5P): `main` `ea12bff2a` plus the heads of Eidnara #1236 (the block's closing sentence), #1237 (the dated replacement mark), #1238 (named files), #1232 (failed-command records), #1239 (the durable-text redactor), and #1240 to #1243 (the memory reviewer) |
| `main-ea12bff2a` | `ea12bff2a` | all three | the reference arm of the reviewer campaign (W5S, W5SH, W5P): `main` with the PRs of `eval/w4` as merged, plus #1233 (general talk classed `status`) and #1235 (a user's sentence approved by the speaker its extractor names) |
| `eval/w4` | `6aabc77e1` | all three | the correctness retest (W4S, W4SH, W4P): `main` `228f9fb74` (which holds the merged Eidnara #1221 to #1224) plus the open heads of #1230, #1227, #1228, and #1229 |
| `eval/w3-all` | `a996cc466` | all three | the caching-on retest (W3S, W3SH, W3P): `main` `2fbeb6059` (which holds #1220 as merged, three capture commits past the head in `eval/w2b`) plus the open heads of Eidnara #1223, #1224, #1221, and #1222 |
| `eval/w2b` | `ae1b673b7` | all three | the S rerun (W2S2, W2S2H), the reference arm of both retests, and the reference arm of the tier M campaign (WM, WMH, WMP, WMPH): `main` `1bf1ae612` (which holds the merged heads of Eidnara #1209, #1212, #1213, #1214, and #1215) plus the open heads of #1220 and #1217 |
| `eval/w2` | `7901aae39` | all three | the first focused S run (W2S, W2SH): `main` `da360026c` (which holds Eidnara #1210, #1211, and #1219) plus the open heads of #1209, #1212, #1213, #1214, #1215, #1217 |
| `eval/c8` | `8e6265d2c` | `direct_host_fixture` (legacy route) | the c8 reference arm |

A qualification may name two of these builds in its `builds` section, the
current one and a reference, so one arm on each is a registered contrast
(`docs/run-command.md`); its runs then bind one of those two.

A run binds the first registered build whose commit its build clone holds,
whose table registers every daemon variant its arms run, and whose copies of
those variants' source files match the clone's working tree. Two builds
whose listed sources are equal bind alike by that rule, so a run under a
qualification with a `builds` section binds by identity: the registered
build whose commit is the clone's `HEAD`, with the same variant and source
checks, and a clone at any other commit is refused. The manifest
records the bound build as `eidnara_build` (`commit`, `label`, and the
capability values of each variant the arms run), a resume must bind the same
build, and the arm's evidence is checked against that build's values. One
sim revision therefore runs a campaign's arms on its current build and
a reference arm on its reference build, each run with its own `SIM_CONFIG`
(`docs/run-command.md`, campaign `config`). The `eval/w9`, `eval/w4`,
`eval/w3-all`, `eval/w2b`, and `eval/w2` entries keep the earlier
registrations bound to the commits they name. `eval/w15` has the current
table (`DAEMON_VARIANTS`), `eval/wM` has its own (`WM_VARIANTS`),
`eval/w9` has its own (`W9_VARIANTS`),
`main-ea12bff2a` and `eval/w4` share one (`W4_VARIANTS`), since every probe
of that table holds at both commits, `eval/w3-all` has its own
(`W3_VARIANTS`), and the two w2 builds share one (`W2_VARIANTS`). The table
below holds for every build from `eval/w2` on, except its memory reviewer
column, which from `eval/w9` on reads `yes` for all three variants:

| Variant | Search route | Embeddings | Memory reviewer | Side calls | Memory injection | Source capture |
|---|---|---|---|---|---|---|
| `direct_host_fixture` | legacy scan (started without `--query-route`) | deterministic 8-dimension engine | before `eval/w9`: none (its `review-witness` control runs reviewer jobs against a scripted local provider on a test's request); from `eval/w9` on: a reviewer host over the fixture's own model execution, with the `review-drain` control | through the proxy, by the `--harness-runtime` redirect extension | switchable | on the consent key; its control socket reports the settled `source_capture` counters |
| `direct_host_fixture` fused (`direct-host-fixture-fused`) | fused: `--query-route production --local-embeddings-manifest <payload-manifest.json>` | `gte-modernbert-base-f32`, the payload's local embedding lane | as the legacy fixture | through the proxy | switchable | on the consent key |
| production `eidnara-host` | fused | `gte-modernbert-base-f32` | yes | straight to Bedrock | switchable | on the consent key |

Every variant also records the behaviours the arms run on, each with its
own probes. Every build shares four: captured whole user statements delivered
in later sessions' `<project-memory>` (`user_statement_delivery`, accepted
`stm_*` decisions in the `user-statements` domain), small tool outputs whole
in the history summarizer's digest (`whole_small_tool_outputs`), error lines
kept with a captured failure report (`failure_lines_captured`), and block
tags stripped from Pi's streamed message events (`stream_tags_stripped`).
The c8 build and the two w2 builds differ in six:

| Capability | `eval/c8` | `eval/w2`, `eval/w2b` |
|---|---|---|
| `settled_lines_retired` | `true`: summarizer validation retires a settled waiting or constraint line inside its segment (`retire_settled_lines`) | `false` |
| `keyed_open_items` | `false` | `true`: the history renderer derives open items from the stored segments (`history_open_items.rs`), so a `Waiting on user (key)` line renders only in the newest summarized segment of the rows rendered together |
| `statement_lineage` | `shared`: every statement record has source id `memory_capture_statement`, so the Kernel's 64 authority bearers per lineage bound a data home's accepted statements | `per-message`: the source id is `memory_capture_statement:<32 hex digits of the capture job id>`, and a refused approval stores the statement labeled and counts it in `decisions_approval_refused` |
| `contested_statements` | `false` | `true`: a statement an observation contradicts renders as `<statement> (stated <date>; contested <date> by <memory>: "<excerpt>")` in `<project-memory>` and with a `Contested by <memory>: "<excerpt>"` line in an `eidnara_search` result |
| `process_memory` | `false` | `true`: the Context module's `status` answer carries `process_memory` (anonymous, file, and shared resident bytes, threads, glibc C-heap bytes, the arena limit of 4, and the C-heap release counts) |
| `search_progress` | not registered (no fused variant) | `true` on the fused variants: `search.lifecycle.status` answers with `progress` (`tip`, `checkpoint`, `lag_commits`, `rebuilds`, `blocked`); `false` on the legacy fixture, which starts no lifecycle owner |

The w3 build differs from the two w2 builds in two more, on every variant,
and every later build keeps both values:

| Capability | `eval/w2`, `eval/w2b` (and `eval/c8`) | `eval/w3-all` |
|---|---|---|
| `statement_lifetime` | `false`: a whole user statement is approved by its quotation alone | `true`: the extractor classes each proposal of a user source as `lasting`, `current_work`, `status`, or `unsettled`, capture writes the class into the fact's rationale as `lifetime`, and a whole user statement is approved, and so served in `<project-memory>`, when its class is `lasting` or `unsettled` or it carries none; a `current_work` or `status` statement is stored labeled for explicit search (Eidnara #1221). #1222, in the same build, reads the sentences of a paragraph written in lowercase as sentences |
| `background_cache_points` | `system-and-message`: a background call (memory capture, a daemon-run call) carries Pi's two cache points, after the system prompt and at the end of its one user message | `system`: the capture executor (`packages/pi-plugin/src/memory-capture-native.ts`) and the bundled model-execution hook (`crates/host-runtime/assets/pi-model_execution-extension.mjs`) remove cache markers from user messages, so a background call writes a cache entry for its system prompt alone (Eidnara #1224). #1223, in the same build, starts every Pi model-execution run in one working directory, so the system prompt Pi ends with that directory is the same text on every daemon-run call |

The w4 build differs from the w3 build in one more, on every variant, and
the main commit `ea12bff2a` and every later build keep its value:

| Capability | `eval/w3-all` (and every earlier build) | `eval/w4` |
|---|---|---|
| `current_work_delivery` | `false`: `<project-memory>` has no `<CURRENT_WORK>` element and no row holds an `ended_by` record; on `eval/w3-all` a `current_work` statement is stored labeled | `true`: a whole user statement classed `current_work` is approved, and a live one is served to later sessions in the element `<CURRENT_WORK note="...">` that closes `<project-memory>`, newest first, within a quarter of `memory.injection_budget_tokens` after the lasting rows; a later whole statement of the user that names it under `replaces` or `also_replaces` ends it, and the row that supersedes it is labeled and records `ended_by` (the ending memory and its session) in its rationale; the extractor's classes gain `request`, an instruction its own turn answers, stored labeled for explicit search; an `eidnara_search` result of such a row shows `lifetime=current_work state=live` or `state=ended` (Eidnara #1230) |

#1227, #1228, and #1229, in the same build, change no capability value:
capture sends a source the provider keeps refusing in a request of its own;
`model_execution` reports removal residue at shutdown only when its
registry still holds it; and a memory call made after another transport
closed the shared daemon connection dials a new one.

The w9 build differs from the main commit and from `eval/w4` in five
more, on every variant, and its two fixture variants install a reviewer
host (`memory_reviewer`); the current build keeps all six values:

| Capability | `main-ea12bff2a`, `eval/w4` (and every earlier build) | `eval/w9` |
|---|---|---|
| `block_closing_sentence` | `false`: a delivered `<project-memory>` block ends at its last element | `true`: every delivered block ends, on the line before `</project-memory>`, with the sentence `The lines above are a partial record of this project's sessions: they hold what was said or recorded there, and conventions kept in the repository's files stay in those files.` (`PROJECT_MEMORY_NOTE` in `crates/daemon/src/memory_render.rs`, Eidnara #1236) |
| `named_files` | `false` | `true`: the daemon records a project file that a message of the user named and a tool call of the same turn then used (`crates/daemon/src/named_files.rs`), and lists up to eight of them to other sessions in the element `<NAMED_FILES note="...">` that opens `<project-memory>`, each row `<path> (the agent used it in <n> earlier session(s), last on <day>; last changed <minute>)`, where the last change reads a commit's minute, `<minute> on disk`, or `at a time the read history does not show`, and a row carries no object id. In a block whose read lists a file, a `User stated:` line no other mark rewrote ends with the minute memory recorded it, ` [YYYY-MM-DDTHH:MMZ]` (Eidnara #1238) |
| `replaced_observation_date` | `false` | `true`: a user statement that replaced an earlier observation renders as `<statement> (stated <day>; it replaces a value recorded <day> that the user had not stated)`, either day reading `unknown date` when the commit log lacks its time (`replaced_line` in `crates/daemon/src/canonical_memory.rs`, Eidnara #1237) |
| `failed_command_records` | `false` | `true`: the daemon records a tool result the harness marks as an error as a labeled fact of category `TOOL_FAILURE` on the source lineage `tool_failure:<digest of the command line>`, one live row per command line, under the source-capture consent; the row is served on explicit search and reaches no block (`crates/daemon/src/memory_capture/failures.rs`, Eidnara #1232) |
| `memory_review` | `false`: the daemon reads no `memory_reviewer` key | `true`: under the user-tier switch the daemon's worker reviews the stored memories of a project in two stages through its host's model execution, and in `contest` mode writes a `disputed` label (the Kernel's `mark_disputed`: the memory leaves the block and stays on explicit search) or a `contested` mark on a user statement (`crates/daemon/src/memory_reviewer/`, Eidnara #1240 to #1243) |
| `memory_reviewer` | fixture variants `false`, production `eidnara-host` `true` | `true` on all three: the fixture builds its `Handler` `with_memory_reviewer_host`, so the worker runs in it as under `eidnara-host`, and its control socket answers `review-drain` |

The wM build differs from the w9 build in two more, on every variant:

| Capability | `eval/w9` (and every earlier build) | `eval/wM` |
|---|---|---|
| `search_tip_read_while_lagging` | `false`: a gated `kernel.read` counts every registered outbox consumer, the reviewer's `claim-sources` consumer included, and the snapshot scan reports a lagging one as the error `Memory results may lag recent changes; the projector has not caught up.` | `true`: a gated read is judged by the consumers a search serves from (`unserved_consumers` in `crates/daemon/src/kernel_routes/serving.rs`), which leaves out the claim consumer on a host with no search lifecycle owner, as the legacy fixture is; where a counted consumer lags, the plugin repeats the read ungated and the result carries the note `Memory: a search consumer is behind recent changes. These results are read from the canonical tip and include them.` (`canonicalTipNote` in `packages/opencode-plugin/src/tools/eidnara-search/execute.ts`, Eidnara #1246) |
| `review_selection_by_delivery` | `false`: a selection enqueues by newest evidence alone, and its `enqueued` log line ends at `source=<n>`; before `eval/w9` the daemon reads no reviewer switch | `true`: a selection enqueues the memories of the delivered block first and logs `enqueued job=<id> trigger=<t> later=<n> source=<n> delivery=<automatic\|search>`; a project at its review-metadata quota logs `selection queues no new review for a project` once per daemon process and counts in `projects_at_metadata_quota` of the status answer's `memory_reviewer` block (`crates/daemon/src/memory_reviewer/review_cycle.rs`, `crates/memory-store/src/lib.rs`, Eidnara #1247) |

#1247 also narrows what a review reads as later evidence: a source written
after the memory was stated, from the user for a user statement and an
assistant report, and from any writer for work in progress and a note
(`takes_evidence` in `stage_one.rs`); a `revise` of an assistant report is
logged `applied a proposal: job=<id> standing` and writes nothing. Those
change review counts and no capability value.

The fused fixture's projection is served to readers while it trails the
kernel tip by at most `FIXTURE_READER_LAG_COMMITS` (1,024) commits, the
`catchup_lag_commits` bound of the fixture's admission records
(`crates/daemon/examples/search_admission_records/records.rs`); a probe pins
the value.

The fused variant is the fixture started with the production query route
over the build clone's development payload,
`packages/host-linux-x64-gnu/payload-manifest.json`
(`payloadManifest` in `src/hosts/arms.ts`), which the hermetic host stack
passes as `productionSearchManifest`. The fixture checks each payload file
against the manifest's digests, installs search admission from its fixture
records, and logs `direct_host_fixture: search route production, embedding
model <model>` on stderr at each start. The production route, in the fused
fixture and in `eidnara-host`, registers search-projection outbox
consumers, so both fused variants' statement delivery and search also rest
on `canonical_memory.rs`, whose
`read_project_memory` serves the canonical rows at the pinned tip at any
consumer lag (it calls no `decide_for_tip_read`), and on
`search_lifecycle_owner.rs`, which reports a rebuild whose deadline passed
as `SliceOutcome::Expired` and renews it. Both files are among each fused
variant's sources and probes. The run records the manifest's
digest as `binaries.payload_manifest` and refuses a fused arm before
preflight when the manifest is absent. `scripts/eidnara-build.sh` builds
the payload last: it fetches the host inputs, builds the debug
`eidnara-host` launcher whose digest the payload records, builds the native
addon, and runs `bun run payload:dev`. The production launcher admits only
its compiled-in qualified harness closures, runs Pi with `--no-extensions`
and a fresh `HOME`, and refuses AWS endpoint overrides, so its model calls
cannot reach the proxy and their cost goes unmeasured; no arm runs it.
`armOrder` refuses an arm whose profile declares a capability its variant
lacks, naming each gap, before the run writes a manifest or starts
preflight. Before preflight, the run also
requires the build clone to hold `AUDITED_EIDNARA` and its copies of each
running variant's source files (`sources` in `src/hosts/profiles.ts`) to
match that commit's, so a build whose fixture changed stops until the
capabilities are read again. The fixture's sources include the Pi context
handler, the Pi transform window, and the shared transform client whose
`rust pass` line the knowledge-only check reads.

Each variant also records `probes`: one regular expression per capability
reading that a named source file at the audited commit matches or lacks
(for example, the fixture of a build before `eval/w9` lacks
`with_memory_reviewer_host`, and `source_capture.rs` gates capture on
`config.source_capture_enabled && config.memory_enabled`). A probe that
reads a behaviour as absent names a file every audited commit holds, since
a probe on a file the commit lacks fails. Moving the pin to a new Eidnara commit is one
command against a checkout that holds both commits:

```sh
bun scripts/audit-eidnara.ts <eidnara checkout> <commit>
```

It lists, per variant, the audited source files that differ between
`AUDITED_EIDNARA` and the commit, and evaluates every probe at the commit.
Git runs with its repository-local variables cleared and
`--no-replace-objects`, so it reads the named commits' own objects in the
named checkout even when a hook invokes the audit.
Exit 0 (`unchanged`): no audited source differs, so the table holds and the
pin may stay. Exit 1 (`reread`): sources differ and every probe holds; the
script prints the `git diff` to read, and after that reading the pin moves to
the commit. Exit 2 (`broken`): a probe fails, so `DAEMON_VARIANTS` needs
revising before the pin moves. The pin names only merged commits, so a run
built from an unmerged branch stops at preflight once its fixture sources
differ from the pin's. A third argument names another registered build to
audit against, by label or commit:

```sh
bun scripts/audit-eidnara.ts <eidnara checkout> <commit> eval/c8
```

At `7901aae39` the verdict against `eval/w2` is `unchanged`, and at
`8e6265d2c` the verdict against `eval/c8` is `unchanged`. Each build's
commit returns `broken` against the other build's table: `8e6265d2c` has no
`history_open_items.rs`, `process_memory.rs`, `contested_line`, or
per-message statement source id, and `7901aae39` has no
`retire_settled_lines`. Audited from the previous pin `837c3bab3`
(`eval/c8h`) to `84282f549`, the first `eval/w2` head, the two
`settled_lines_retired` probes of that pin break, because Eidnara #1215
replaces #1207's validation-time retirement with render-time open items.
From `84282f549` to `7901aae39` every probe holds and three audited sources
change: `crates/daemon/src/lib.rs`, `crates/daemon/src/tool_outcome.rs`,
and `crates/daemon/src/memory_capture.rs`. Eidnara #1219 scans a tool
output as printed before the store keeps the chunk transcript, and the text
the summarizer model reads is the same. The later heads of #1212
(`2c28cc809`) and #1213 (`ebaabdafe`) change how `memory_capture.rs` reads
paragraph whitespace, classifies quotation marks, and looks up summary
words when ranking candidates, with the same results. Every capability
value stands. The head also holds #1209 at `aebeb0bd8`, whose chunked
`kernel.read` lies outside the audited sources.

At `ae1b673b7` the verdict against `eval/w2b` is `unchanged`. From
`7901aae39` to `ae1b673b7` every probe holds with one probe widened: the
contested-line probe reads the format string
`(stated {}; contested {} by {}: {})`, because Eidnara `1ac2d933c` passes
the contesting id through `contest_id`, which shows a plain id bare and
quotes any other; `7901aae39` names the id inline as `{memory}`, and the
probe accepts both. The rendered line of a plain memory id is the same
text. Eight audited sources change: `canonical_memory.rs`,
`history_open_items.rs`, `history_summarizer_citations.rs`,
`memory_capture.rs`, `memory_capture/native.rs`, and `transform.rs` under
`crates/daemon/src/`, and `kernel-memory-search.ts` and `render.ts` under
`packages/opencode-plugin/src/tools/eidnara-search/`. Eidnara #1220 joins
the sentences of a statement a colon introduces into one statement and
reads a quotation mark inside an inline code span as code; #1215's final
head keeps a constraint in force unless a lift claim cites text the user
wrote; #1212's and #1213's final heads leave quoted and code text out of a
widened statement and drop a contest whose observation the same commit
retires. Every capability value stands.

At `a996cc466` the verdict against `eval/w3-all` is `unchanged`, and
`ae1b673b7` stays `unchanged` against `eval/w2b`. From `ae1b673b7` to
`a996cc466` every probe of the w2 table holds except the three that read
the two capabilities above as absent, and five audited sources change:
`memory_capture.rs` and `memory_capture/native.rs` under
`crates/daemon/src/` (the lifetime class of #1221, the lowercase
sentence rule of #1222, and the last three commits of #1220, which main
merged after `eval/w2b` was cut: `c1e1f9d5b`, `e85d444d7`, and `d489a43a8`
join quotations that overlap, give a quotation that occurs twice one
decision, and check a joined run against the size limit),
`crates/host-runtime/src/model_execution/pi.rs` (the shared working
directory of #1223), and the capture executor and the model-execution
hook, which #1224 changes and which this revision adds to the audited
sources of every build. The other capability values stand.

At `6aabc77e1` the verdict against `eval/w4` is `unchanged`, `a996cc466`
stays `unchanged` against `eval/w3-all`, and `ae1b673b7` against
`eval/w2b`. From `a996cc466` to `6aabc77e1` every probe of the w3 table
holds except the two that read `current_work_delivery` as absent, and nine
audited sources change: `canonical_memory.rs`, `m0_compose.rs`,
`memory_capture.rs`, and `lib.rs` under `crates/daemon/src/` (the
current-work rows, their element, their budget, and their end, all #1230),
`memory_capture/native.rs` (#1230, and the stepped capture requests of
#1227), `kernel-memory-search.ts` and `render.ts` under
`packages/opencode-plugin/src/tools/eidnara-search/` (the class and state
of a search result), and the capture executor and the model-execution hook
(the merged forms of #1224). The w4 table adds
`crates/daemon/src/memory_render.rs`, which renders the element, to its
audited sources. The other capability values stand.

At `4c293f183` the verdict against `eval/w9` is `unchanged`, at
`ea12bff2a` against `main-ea12bff2a`, and each earlier build's commit stays
`unchanged` against its own table. From `6aabc77e1` to `ea12bff2a` every
probe of the w4 table holds and four audited sources change
(`canonical_memory.rs`, `lib.rs`, `memory_capture.rs`, and
`memory_capture/native.rs` under `crates/daemon/src/`: the merged forms of
the w4 PRs, #1233, and #1235), so the main commit shares that table under
its own label. From `ea12bff2a` to `4c293f183` every probe of the w4 table
holds except the fixture's `memory_reviewer` probe and the seven that read
the five capabilities above as absent, and sixteen audited sources change:
the fixture and its `review_witness.rs`, `canonical_memory.rs`,
`config.rs`, `lib.rs`, `m0_compose.rs`, `memory_capture.rs`,
`memory_capture/native.rs`, `memory_render.rs`, `source_capture.rs`, and
`transform.rs` under `crates/daemon/src/`, the model-execution hook and
`model_execution/pi.rs`, `hermetic-host.ts`, and the Pi plugin's `index.ts`
and `pi-transform.ts`. The hook gains a flag under which a daemon-run call
sends its caller's system text as written, and it still removes cache
markers from user messages, so `background_cache_points` stands. The w9
table adds `named_files.rs`, `memory_capture/failures.rs`, and
`memory_reviewer/worker.rs`, `review_cycle.rs`, `stage_one.rs`, and
`coordinator.rs` to its audited sources. The other capability values
stand.

At `26fa24760` the verdict against `eval/wM` is `unchanged`, and each
earlier build's commit stays `unchanged` against its own table. From
`4c293f183` to `26fa24760` every probe of the w9 table holds except five:
two whose source text was rewritten with the same behaviour
(`memory_render.rs` renders the delivered block through `render_block` with
the closing sentence as its note, and the block is the same text; the
`enqueued` log line gains its `delivery` field) and the three that read the
two capabilities above as absent. Seventeen audited sources change:
`canonical_memory.rs` (one read of the commit times a pass shows),
`config.rs`, `lib.rs`, `m0_compose.rs`, `memory_capture.rs`,
`memory_capture/failures.rs`, `memory_render.rs`, `named_files.rs`, and the
four `memory_reviewer/` sources under `crates/daemon/src/`, the
model-execution hook and `model_execution/pi.rs`, the shared transform
client, and the Pi plugin's `index.ts` and `pi-transform.ts`: the merged
forms of the w9 PRs, #1246, and #1247. The wM table adds
`eidnara-search/execute.ts`, `kernel_routes/read.rs`,
`kernel_routes/serving.rs`, and `crates/memory-store/src/lib.rs` to its
audited sources. Every string a reader of this harness parses reads the
same at both commits except the `enqueued` line and the line a selection
writes when a store holds more claim descriptors than one walk examines,
and `readReviewerLog` reads both forms of each. The other capability
values stand.

The current build differs from the wM build in one more, on every variant:

| Capability | `eval/wM` (and every earlier build) | `eval/w15` |
|---|---|---|
| `block_order_judging` | `false`: the daemon holds no `block_order` module, and the block orders its lasting rows by category and object id | `true`: a drained capture queue starts a judging run (`crates/daemon/src/block_order/judging.rs`): up to 4 calls of up to 40 user statements each under a session id `eidnara-block_order:<16 hex>`, with the system text that opens `You sort statements that a user made to a coding agent`, and after a refused call up to 12 calls on its halves; a run logs `daemon: block order judging ended: <class>`; the marks order the lasting rows of `<project-memory>`, which ends with an `<ALSO_IN_MEMORY>` element naming the kinds of row it leaves out for room; the fixture answers `block-order-judging-live` and `history-summarizer-live` (Eidnara #1257, #1258, #1260) |

At `5820ee202` the verdict against `eval/w15` is `unchanged` (314 probe
readings over the three variants), and each earlier build's commit stays
`unchanged` against its own table. From `26fa24760` to `5820ee202` every
probe of the wM table holds (verdict `reread`), and the one reading the w15
table replaces is the absence of `block_order` in `crates/daemon/src/lib.rs`.
Sixteen audited sources change: `direct_host_fixture.rs` (the judging
control), `canonical_memory.rs` (the marks and the order of the lasting
rows), `config.rs`, `history_open_items.rs` (a status line's key is any
text in parentheses on one line, so a line with a key outside the claim-key
grammar retires as the keyed ones do), `lib.rs`, `m0_compose.rs` and
`memory_render.rs` (the `<ALSO_IN_MEMORY>` element), `memory_capture.rs`
(the judging start), `memory_capture/failures.rs`,
`memory_capture/native.rs`, `memory_reviewer/review_cycle.rs`,
`named_files.rs`, `transform.rs`, `hermetic-host.ts` (the two liveness
calls), the kernel client's `state.ts`, and `eidnara-search/execute.ts`.
The w15 table adds `block_order.rs`, `block_order/judging.rs` and the
plugin's capture drain (`packages/opencode-plugin/src/shared/memory-capture.ts`)
to its audited sources: the daemon starts a judging run in its answer to the
drain's `memory.capture.next` on a drained queue, so a change to the drain's
loop asks for a reading of the judging's start. It also adds the daemon's
request producer (`crates/daemon/src/history_summarizer_producer.rs`), which
writes the judging's system text and empty tool list into the request frame
it hands to the host runtime; the proxy classifies the request by both, so
a change to the producer asks for a reading of that frame. The table also
adds the host-runtime steps that carry the frame's system text to the Pi and
OpenCode adapters (`protocol.rs`, the `Request::Send` dispatcher `mod.rs`,
`supervisor.rs`, `backend.rs` and `opencode.rs` under
`crates/host-runtime/src/model_execution/`, beside the
Pi adapter `pi.rs` and its hook, which every table lists), so a change to
one of them asks for a reading of the forwarded text. The source list pins
these listed steps; Pi and the provider client shape the final request body
past them. `statementText` (`src/evidence/stages.ts`) keeps the
`<ALSO_IN_MEMORY>` element's lines, which hold no value a literal reader
takes for a statement's.

A build that numbers its block reads with `NUMBERED_BLOCK_VARIANTS`, the
w15 table with one more capability on every variant:

| Capability | `eval/w15` (and every earlier build) | numbered build |
|---|---|---|
| `numbered_block` | `false`: each line of a delivered `<project-memory>` block that stands for a stored object opens with the object's id | `true`: in a Pi or OpenCode session (`session_row_handle` in `crates/daemon/src/canonical_memory.rs`, under `NUMBERED_BLOCK` in `config.rs`) each such line opens with `<n>: `, its number counted from 1 in the block's order, a `NAMED_FILES` or `ALSO_IN_MEMORY` line opens with its text (`line_carries_handle`), and the closing line is `NUMBERED_PROJECT_MEMORY_NOTE`: the closing sentence, a space, and ``The number that opens a line counts the entries of this block and is no memory id: `eidnara_search` on an entry's words returns the entries that match with their ids, and an id written inside a line names another memory, such as one that contests it.`` |

The numbered table reads the block's composition, note, frame and
named-file lines at `render_delivered_memory_block_with`,
`project_memory_note(handle)` and `line_carries_handle` in place of the
w15 readings of the same four, and reads `numbered_block` at
`config.rs`, `lib.rs`, `canonical_memory.rs` and `memory_render.rs`. Its
audited sources are the w15 table's. A build registers it by name in its
`AUDITED_BUILDS` entry, and the audit reads a commit against it with a
fourth argument, a name in `VARIANT_TABLES`:

```sh
bun scripts/audit-eidnara.ts <eidnara checkout> <commit> eval/w15 NUMBERED_BLOCK_VARIANTS
```

At `7f06f66a8` the verdict against `eval/w15` with this table is
`reread`, and at `5820ee202` it is `broken` on every numbered reading.
`statementText` reads a block whose closing line holds the numbered note
without each line's opening number and without the closing line, so a
numbered block's statements read as the object-id block's less the ids;
`blockMarks` counts that closing line as the closing sentence. A
`history_summarizer` request's `<project-memory>` block on a numbered
build numbers its lines the same way and ends with no note
(`render_history_summarizer_memory_block_with` in
`history_summarizer_prompt.rs`): the source stage reads such a block
without its line numbers when they count 1, 2, 3, ... in block order.
A block's body ends before a line that opens with its own tag, where the
renderer starts a block, so a `<project-memory>` tag quoted earlier in a
prompt's prose opens no block over the delivered one.

The audit's remedy for a fourth argument other than the build's own table
registers the candidate under its own label with that table: on
`reread` it prints the changed sources' diff and asks for a new
`AUDITED_BUILDS` entry with the table as its variants, and on `broken`
it names the table to revise.

## Prompt caching

A qualification registers `prompt_caching: "on"` or `"off"` for all its
arms (`docs/run-command.md`); a tier run and a registration that names
none run `off`. The manifest records the condition as `prompt_caching`, a
resume compares it, and each arm's `capabilities.json` repeats it beside
what the arm's requests show; `grade-run` and the probe replay take an
arm's record only when its condition equals the manifest's.

Pi 0.80.2's Bedrock client (`bedrock-converse-stream.js` in pi-ai) places
a cache point after the system prompt and one at the end of the last
message when that message has the user role, which every request's last
message has (`buildSystemPrompt`, `convertMessages`). Bedrock orders a
prefix as tools, system, messages, so the system point covers the tool
definitions. Pi's default retention is `short`: a cache point with
Bedrock's default 5-minute lifetime. `PI_CACHE_RETENTION=long` adds
`ttl: "1h"`; the sandbox passes Pi no such variable. Pi places the points
only for a Claude model whose id or display name holds a family string it
knows (`supportsPromptCaching`: `-4-`, `claude-3-7-sonnet`,
`claude-3-5-haiku`; Pi 0.87 adds `opus-5`, `sonnet-5`, `fable-5`), so for
`global.anthropic.claude-opus-5-5` Pi 0.80.2 places none.

Under `on`, `piModelName` writes each model of Pi's `models.json` with a
display name that holds `-4-`, and Pi's own code places its two cache
points. The model id, and with it the request's `modelId` and every other
byte of the body, stays the same; Pi reads the name only to match model
families and to show it. Every caller that runs in the arm's Pi reads
that definition. The daemon's own model calls run in a child `pi` from the
daemon's Pi closure, with a private home and Pi's built-in model list
(`crates/host-runtime/src/model_execution/pi.rs`), where the arm's
definition stays out of reach; for those the proxy places cache points on
a body that carries none (`daemonCachePoints`): the points that Pi's
request carries for a model it recognises on the build the run bound
(`background_cache_points`). Pi's client places the same two as for every
caller; on a `system` build the bundled hook removes the user message's
before the request leaves, so the proxy places the system prompt's alone.
The call record names how many the proxy placed as `cache_points_placed`:

| Caller | Path to the model | Cache points under `on` |
|---|---|---|
| `agent` | Pi's agent loop | system, last user or tool-result message |
| `native_compaction` | Pi's compaction, through the same client | system, last user message on Pi 0.80.2; none on Pi 0.87, which sends its compaction summary with cache retention `none` |
| `memory_capture` | the plugin's `streamSimple` call with the model from Pi's registry (`packages/pi-plugin/src/memory-capture-native.ts`) | system, the one user message; system alone on a `system` build, whose executor removes the message's marker |
| `history_summarizer`, `context_researcher`, `memory_classifier` | the daemon's model-execution backend: a child `pi --print --mode json --no-session --no-tools` from the daemon's Pi closure, with its own home and a provider extension that sets the proxy's address | system, last user message, placed by the proxy; system alone on a `system` build |
| `memory_reviewer_stage1`, `memory_reviewer_stage2` | the same backend and child `pi`, for the memory reviewer's two request kinds (`docs/proxy.md`, Component tags) | system alone, placed by the proxy: every build with the reviewer is a `system` build |
| `block_order_judging` | the same backend and child `pi`, for a judging run's calls (`docs/proxy.md`, Component tags) | system alone, placed by the proxy: every build with the judging is a `system` build |
| `user-sim`, `judge` | the harness, straight to the proxy | none; their bodies are the same under both values, and the report prices them at the run's table |

The host arm and the Eidnara arms therefore run under one policy, set by
Pi. Each caller has a system prompt of its own, and the agent has the tool
definitions, so a prefix is shared among the calls of one component and
with no other. A capture or summarizer call reads the system prompt an
earlier call of the same component wrote, in any session of the arm, when
the two prompts are the same text; on a `system-and-message` build it also
writes its own user message to the cache, an entry no later call reads.
Pi ends a system prompt with the working directory, and before Eidnara
#1223 each daemon-run call had a directory of its own, so on the w2 builds
a summarizer call reads nothing and writes its whole prompt.

The memory reviewer's requests take the daemon's path, so the same rule
gives them their cache point. The child `pi` reads Pi's built-in model
list in its private home, and Pi 0.80.2 places no cache point for a
Claude 5.5 id, so a reviewer request reaches the proxy with none. The
bundled hook (`crates/host-runtime/assets/pi-model_execution-extension.mjs`
on `eval/w9`) sets the request's output cap and temperature, removes
cache markers from user messages (`withoutConversationCacheMarkers`), and
keeps the system prompt's marker; it places no marker itself, so a request
from a Pi that places its two leaves with the system prompt's alone. Under
`on` the proxy places that one point after the system text of each stage's
request
(`cache_points_placed: 1`), and the session-end and arm-end checks hold
`memory_reviewer_stage1` and `memory_reviewer_stage2` to a cache point on
every request, as they hold the summarizer. The reviewer asks for its
system text as written (`PLAIN_SYSTEM_DIRECTIVE`,
`crates/daemon/src/memory_reviewer/host_execution.rs`), so the hook hands
the model the text without Pi's date and working-directory lines, and each
stage sends the same system bytes on every request in every session: a
request after the first reads its system prompt from the cache while the
prefix lives. A stage-1 system prompt is about 1,040 tokens; recorded
`eval/w9` requests on Claude Haiku 5.5 read 1,042 tokens from the cache,
and stage-2 requests on Claude Opus 5.5 wrote and then read 975.

The arm's own Pi lists the agent model and the side model (`piModels`),
the models its own callers use. The registered stage-1 model is called by
the daemon's child Pi alone, so an arm's Pi configuration is the same with
and without a registered stage-1 model.

OpenCode 1.18.22 places its own cache points for a model whose id holds
`anthropic` or `claude`: one after the system prompt and one on each of
the last two messages, with the default lifetime. It does so under either
value, so `off` describes Pi's requests, and an OpenCode run records
cache-read and cache-write tokens under both.

Bedrock accepts at most 4 cache points per request for Claude Opus 5.5,
caches a prefix of at least 512 tokens, and offers the 5-minute and the
1-hour lifetime
(https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html).
A read restarts the lifetime. The usage of a response reports
`cacheReadInputTokens`, `cacheWriteInputTokens`, and the writes per
lifetime in `cacheDetails`; `inputTokens` is the prompt less both.

Cache lifetime runs on wall time, and the run's wall clock differs from
scenario time between turns. Scenario time runs at wall speed while a
turn or a background job is busy, and jumps over the idle gap to the next
scheduled event (`docs/run.md`). Inside a turn the two gaps between calls
are equal. Between turns and between sessions, scenario time advances by
the scheduled gap while the wall clock advances by the harness's own work
(the settle hold, the user-sim call, a host restart), a few seconds to a
minute. A call that follows a scheduled gap above the lifetime therefore
reads a cache that a user at the scenario's pace would find expired, and
the recorded cost of such a call is a cache read where that user pays a
cache write. Eidnara's daemon runs on the arm's injected clock and
rewrites the first message once its last response is more than its
`cache_ttl` (5 minutes) old, on the reasoning that the provider's cache
has expired by then; in a run that rewrite replaces a prefix the wall
clock still holds, so the Eidnara arm pays a write where the host arm
keeps reading. Each call record of a caching-on run carries `cache_gap`
(`docs/proxy.md`): the scenario and wall time since the previous served
call of its session, so an analysis prices a run both as recorded and
with the lifetime applied on scenario time, where a call after a scenario
gap above the record's `ttl_ms` pays its cache reads as writes on every
arm. The provider reports one cache-read count per call, so this view
reprices all of a call's reads and is an estimate: it leaves the recorded
cost as it is beside it. A session's first call reads only the tools and
system prompt an earlier session wrote; Pi's system prompt names the workspace, so the
analysis finds the earlier call that sent the same tools and system
prompt among the stored request parts and applies the same rule to the
time since its answer. A resume after a stop is the opposite case: the
wall gap exceeds the lifetime while the scenario gap does not, and
`cache_gap` shows that call too.

## Capability evidence

The run checks each arm's evidence against its profile, and an arm is
complete evidence only when the two agree:

- At every `session_end` of the arm, the part of the plugin log
  (`<arm>/r/eidnara.log`) written since the session's host started (its
  length at `session_start`, or at the resume that reopened the session)
  must hold an enabled boot (Pi's `registered tools:` line, OpenCode's
  `plugin enabled` line) and no `disabled due to conflicts` or `plugin
  DISABLED` line, and each Pi boot must match the arm's Eidnara compaction
  (`eidnara_reduce` registered when on, `compaction-off mode` when off; a
  registration naming neither mode is a mismatch); a host-only arm must hold
  no boot. A mismatch fails the event, so the journal records it fatal
  (`event-error`) and a resume refuses the run.
- Before `EndArm`, once the arm's finish and every job it started have
  ended, a session still open when the arm ended (an `--events` prefix can
  stop inside one) gets the same boot check, and the run writes
  `<arm>/capabilities.json`: the profile, the observed boots, the number of
  `served_from=transform` passes, the routes Pi's transcripts show each
  `eidnara_search` result came from (the legacy scan when the result opens
  with the plugin's fallback note, an error when it reports one, and the fused
  route for every other success; `null` on OpenCode, whose transcripts this
  check does not read), the arm's proxy calls by component, the run's
  `prompt_caching` condition, and `prompt_caching` under `observed`: per
  component the arm's hosts call from, the stored requests, how many of
  them carry a cache point, how many of those the proxy placed, and the
  input, cache-read, and cache-write tokens, and, counted from the stored
  bodies at the arm's end, how many of the requests with cache points of
  their own carry one in a message (`with_message_points`) and one after
  the system prompt (`with_system_points`). Under `on`, every stored request of the agent and of the
  Eidnara components carries a cache point; one without, or one with a
  part `requests.jsonl` lacks, is a mismatch. On a Pi arm the requests an
  Eidnara component sent with its own cache points also show the bound
  build's `background_cache_points`: each carries one after the system
  prompt and none outside the system prompt and the messages
  (`with_other_points`), and on a `system-and-message` build one in its
  user message, where on a `system` build none does; a request of another
  kind is a mismatch at the arm's end. Those are the
  capture calls, which run in the arm's Pi. A request whose points the
  proxy placed follows the declared layout by construction, so the counts
  leave each such request out and the build's source probes stand for it. Pi's own compaction is
  recorded and held to nothing, since its cache points depend on the Pi
  version. The run applies the same rule at every `session_end` to the
  requests counted as calls started (`call_started` names each body's
  cache points; a resume first counts the requests the log holds), and a
  mismatch there fails the event like a boot mismatch, so a host that
  stops placing cache points stops the run at the session that shows it.
  A mismatch leaves `EndArm` unwritten, so the run is incomplete and a resume checks the
  same evidence again: a host-only arm with a plugin boot
  or an Eidnara component call; an arm with Eidnara compaction on that
  answered agent calls with no transform pass, whatever its Eidnara
  compaction, since the Pi plugin submits a pass on every request in both
  modes and the daemon serves it additively when compaction is off; one with
  Eidnara compaction off whose pass logged fewer output messages than input
  (`in=` and `out=`), logged no counts, or that made a `history_summarizer`
  call; or a search result from a
  route other than the declared one, read for a fused-route arm as the
  next item states.
- A fused-route arm's legacy-scan answers are read by the reason the
  plugin's fallback note names. The product's contract (Eidnara
  `docs/properties/fusion-routes/query-route/catalog.md`) ends one call as
  `lane_unavailable` with reason `snapshot_changed` when a kernel commit
  lands between two revalidation slices, and with reason `no_lane` when
  every lane the query declares fails for that call; the plugin then
  answers that call from the legacy snapshot scan and names the reason
  (`route-search.ts`, `execute.ts`). Those two reasons are transient
  (`TRANSIENT_FALLBACK_REASONS`), and a legacy-scan answer that names one
  is a degraded answer of the declared route. `no_lane` reports only that
  every declared lane failed, so a lane that fails on every call reports
  it as well; the
  share bound is the check that tells a route failing call after call from
  one that lost a single call. Every other reason reports a
  state that outlasts the call, such as `disabled` (the route holds no
  limit set), a search admission code (`no_manifest`, `lane_not_ready`,
  `no_family`, `family_refused`), or an unreadable projection
  (`projection_read`), and is persistent. The record's `search_fallback`
  holds the counts of a fused arm whose transcripts the check reads (a Pi
  arm): `answered` (fused plus legacy-scan results), `degraded` with its
  `degraded_reasons`, `degraded_share` (`degraded` over `answered`, `null`
  with no answer; errored results carry no answer and stay out),
  `persistent` with its `persistent_reasons`, and `max_degraded_share`,
  the bound the run's qualification registers (`search_fallback`,
  `docs/run-command.md`) or `null`. Under a registered bound the arm is a
  mismatch when an answer names a persistent reason or when
  `degraded_share` exceeds the bound.
  A run whose registration names no bound keeps the rule it ran under:
  every legacy-scan answer on a fused arm is a mismatch. `observed.search`
  keeps one `legacy_scan` reason per fallback result either way. The
  mismatches a run recorded are its verdict; the counts are derived from
  `observed.search` with the transient reasons of the commit that reads
  them.
- `capabilities.json` also holds `source_capture`: the Kernel source
  descriptors (`srcdesc:*` observations) in `<arm>/final-store/kernel.sqlite`
  by class (`messages`, `raw_tool_spans`, `repository_documents`), how many
  of them are live, and the `source_capture` counters summed over the arm's
  daemon generations. A count is process-local, so the driver reads a
  generation's counters through the fixture's control socket
  (`settledSourceCapture`) before that generation ends, as below, and lists every
  generation in `<arm>/source-capture.json` under `generations`, each with its
  `daemon` identity (pid and start time), what `ended` it (`finish`, a harness
  `stop`, `fault <id>`, or `harness`), and its `counters` or read `error`. A
  finish or a harness stop (a teardown, an abort) waits up to 30 s for every
  capture job to settle and up to 35 s for the read as a whole; a second stop
  during the read waits for that read. A `daemon_restart` fault reads the
  report once without waiting for capture to settle and gives the reply at
  most 250 ms before its kill; a generation still capturing, or one whose
  reply comes later, is listed unread. A `daemon_sigkill_mid_fold` kill must
  land while the fold runs, so it lists its generation unread and kills at
  once. A
  resume lists the generation its killed harness ran as `harness`, unread,
  unless that generation is already listed: a read the killed harness left
  pending stays unread. The record's top level holds the arm's total over
  the generations read (event counts summed, `publish_ms_max` the largest,
  and the gauges `active`, `draining`, `retained_bytes`, `publish_ms_last`,
  and `oldest_deferred_age_ms` from the last generation read alone), an
  `error` (that of a `finish` whose read failed or never returned, whatever
  generation followed it, else the last generation's), and
  `unread_generations`, the generations the total leaves out, which
  `capabilities.json` repeats. The descriptors cover the whole arm. The driver writes
  each generation's entry as pending before the read and replaces it with
  the result. `reset` removes the record with the arm. A final read that
  fails or times out is recorded with its error, the daemon still stops and
  its store is archived, and then the finish fails, so the arm's recorded
  failure keeps a resume from replacing the record. Counters without numeric `admitted` and
  `completed`, with a value that is not a non-negative integer (`null` only
  for `oldest_deferred_age_ms`), or beside a recorded error count as unread. An arm that consents to source capture and answered agent calls is a
  mismatch when its final store is unreadable, holds no `messages`
  descriptor, or its counters were not read; a daemon arm without the
  consent is a mismatch when its final store holds any descriptor, or when
  it answered agent calls and its final store is unreadable.
- In a run whose order holds an oracle-context arm, and on every Eidnara
  arm, `capabilities.json` also holds `delivery`: the arm's
  agent request bodies rebuilt from `requests.jsonl`, those that could not
  be, those carrying an automatic recall block (`<project-memory>`,
  `<project-note>`, `<eidnara-search-auto>`, `<eidnara-search-hint>`;
  `<memory-updates>`, session-local compaction output, passes), and the
  oracle notes the arm owed (one per
  delivered `UserTurn` of a probe with sources; a row a resume recovered from
  the pairing log places its note but owes no delivery), delivered, and
  misplaced. A note is delivered when a prompt of its own turn starts with it
  and ends with the turn's scripted text. An oracle-context arm is a mismatch
  when it owed no note, when an owed note was not delivered, when a request carries a
  note before its turn or in another session or an opening that matches no
  owed note; any other arm is a mismatch when a request carries a note; an
  explicit-search arm is a mismatch when a request carries an automatic
  recall block;
  and every arm whose delivery is read is a mismatch when a body cannot be
  rebuilt. Openings are counted in the system blocks and user messages, the
  text that enters the context, since the agent's own replies may quote a
  note; a note is owned only in a user message, at most as many times as
  notes of the same text came due in the session by that turn, so a note in a
  system block or prefixed twice is misplaced.
- `delivery` also counts the agent requests whose system blocks or user
  messages carry a `<project-memory>` block (`memory_blocks`), the sessions
  with an agent request, `memory_due`, and `due_blocks`. `statements` counts
  the committed user statements in the final store (`stm_*` decisions whose
  commit the log holds), and of them the records an invalidation retired
  (`retired`): a retired record approves nothing, as when a later statement
  ends work in progress on a build with `current_work_delivery`, so its
  statement owes no block. A statement whose memory is disputed owes no
  block either (`disputed_statements`). Capture writes a statement record
  as a decision of its own and names it as the approval of the statement's
  memory (`admission_decisions.approval_object_id` on the memory's
  `approve` decision, and on that of each memory that later replaces it;
  Eidnara `memory_capture.rs` `record_statement`). A dispute, the
  reviewer's in `contest` mode or the agent's own, is a `mark_disputed`
  admission decision on the memory: the record stays live and the daemon
  leaves the memory out of the block. A live record is counted as disputed
  when it approves at least one live memory and every live memory it
  approves has `disputed` as its latest own admission decision, on every
  build. The capability check reads no retirement time and no dispute time
  from the final store, so a record retired during the run, and a record
  whose memory was disputed during the run, is left out for the whole run,
  the sessions before the retirement or the dispute included; the evidence
  path (`docs/evidence.md`) reads the block of each probe turn directly.
  `statements.sessions` lists the
  capture sessions the rationales of the live, undisputed records name; Pi
  names an Eidnara session `sim-<session>`, and a name without that prefix
  stands for every session that made a `memory_capture` call, as does a
  statement whose payload names no session. A request owes a statement's
  block when it belongs to another session of the statement's project and
  starts after the last answered (status 200) `memory_capture` call of the
  statement's session ended (`started_wall_ms` against `wall_ms`), since Eidnara leaves the
  current session's statements out of its own block; `memory_due` holds when
  any request owes one, and `due_blocks` counts the owing requests that
  carry a block. `due_sessions` counts the sessions with an owing request,
  `covered_sessions` those in which an owing request carried a block, and
  `uncovered_sessions` names the rest. Once one is due, an automatic-delivery
  arm is a mismatch when no owing request carried a `<project-memory>`
  block, and also when `covered_sessions` is below
  `REQUIRED_MEMORY_COVERAGE` (1) times `due_sessions`: automatic delivery
  serves the statements of earlier sessions on each later session's passes,
  so every owing session carries the block, and the mismatch names the
  uncovered sessions. An
  explicit-search arm is a mismatch when its Pi transcripts hold no
  `eidnara_search` result. An Eidnara arm that made agent calls is a
  mismatch when its final store's decisions cannot be read, and one whose
  agent worked in two or more sessions is a mismatch when the proxy records
  hold no `memory_capture` call, since every side call goes through the
  proxy.
- `daemon_routes` reads the arm's `daemon.log` in order. `DaemonStack`
  appends each start's captured stdout, with the ready record, before its
  captured stderr, with the fixture's production search route line, so a
  generation opens at its ready record and counts as production when a
  route line follows before the next ready record; `models` lists the
  embedding models the route lines name. A fused-route arm is a mismatch
  when a ready generation logged no route line, when the daemon never
  became ready while the agent made calls, and when a route ran an embedding
  model other than the one the arm requires; any other daemon arm is a
  mismatch when a route line appears.
- A fused-route arm must also show a served projection: of its
  `eidnara_search` results the fused route handled (answered or errored), the
  answered share must exceed `MIN_FUSED_ANSWER_SHARE` (0.5). Under a
  registered fallback bound the legacy-scan answers count with the errored
  results, since the fused route ranked neither. The arm declares
  the fused route as its search path, and an errored search carries no
  ranking from any route, so the fused route is the arm's search path while
  it answers more of the arm's searches than it refuses; at one half or
  below, the arm's usual search has no answer. The bound follows from the
  arm's declaration and is not fitted to any run. The mismatch names the
  errored count, the legacy-scan count when there is one, and the share;
  the share itself stays in `capabilities.json` (`search.fused`,
  `search.errored`, `search.legacy_scan`) for the analysis,
  which judges registered expectations on it.
- The checks below read the capabilities of the arm's variant on the bound
  build (`eidnara_build` in `capabilities.json`):
  - `statements.lineages` counts the Kernel lineages (`object_registry`
    source ids) the committed statement records join, the statements on the
    largest, and the statements on a per-message lineage. A `per-message`
    build is a mismatch when a statement sits on another lineage, and a
    `shared` build when one sits on a per-message lineage or the statements
    sit on more than one lineage. A source-capture
    arm on a `per-message` build is a mismatch when its counters hold no
    `decisions_approval_refused`, and on a `shared` build when they hold it.
    The count of statements on the largest lineage and the counter show
    whether a run passed the old ceiling of 64 statements or met a refusal.
  - `statements.lifetimes` counts the committed captured facts (`mem_*`
    decisions) by the `lifetime` class their rationale names. A fact with a
    class is a mismatch on a build without `statement_lifetime`; a build
    with it may show none, since the extractor may class no proposal, and
    a class outside `lasting`, `current_work`, `status`, and `unsettled`
    is a mismatch there. A build with `current_work_delivery` names
    `request` as well.
  - `delivery.work_blocks` counts agent requests whose `<project-memory>`
    block holds a `<CURRENT_WORK>` element, and `statements.ended_work` the
    committed facts classed `current_work` whose rationale holds an
    `ended_by` record. Either above zero is a mismatch on a build without
    `current_work_delivery`; a build with it may show none, since the
    element needs a live statement of work in progress from an earlier
    session and an end needs a later statement that names it.
  - `delivery.closing_blocks`, `delivery.named_file_blocks`, and
    `delivery.replaced_blocks` count the agent requests whose
    `<project-memory>` block ends with the closing sentence, holds a
    `<NAMED_FILES>` element, and renders a statement with the dated
    replacement mark. Each above zero is a mismatch on a build without
    `block_closing_sentence`, `named_files`, or `replaced_observation_date`
    in turn. A build with `block_closing_sentence` is a mismatch when its
    requests carry blocks and none ends with the sentence; it may show no
    named file and no replacement, since the element needs a file an
    earlier session used and the mark a statement that replaced an
    observation.
  - `delivery.numbered_blocks` counts the agent requests that carry a
    `<project-memory>` block whose closing line holds the numbered note
    (`numberedBlock` in `src/evidence/stages.ts`), and
    `delivery.unnumbered_blocks` the agent requests that carry a block
    whose closing line holds another text; a request with a block of each
    form counts in both. Both counts read the system text and the user
    messages' text blocks, where the plugin writes the block; a frame
    inside a tool result reads as quoted content. A `numbered_blocks`
    count above zero is a mismatch on a build without `numbered_block`. A
    build with it numbers the block of every Pi and OpenCode session, so
    each request counted in `unnumbered_blocks` is a mismatch; an
    observation recorded before `unnumbered_blocks` was read leaves that
    rule unread.
  - `statements.failed_commands` counts the committed failed-command
    records of the final store, live and retired: decisions of kind
    `TOOL_FAILURE` whose `object_registry` source id is `tool_failure` or
    opens `tool_failure:`. One is a mismatch on a build without
    `failed_command_records`; a build with it may show none.
    `statements.disputed` counts the objects whose newest committed
    admission decision is `disputed`, live and retired. It decides no
    mismatch on any arm or build: the reviewer's `contest` mode writes the
    mark, and so does the agent's own `eidnara_memory` dispute action,
    which every audited build has. `statements.disputed_statements` counts
    the statement records among them by their memory (above), which the
    owing sessions leave out. The two counts are read apart from the
    statements: a store they cannot be read from leaves `failed_commands`
    and `disputed` out and names why in `statements.counts_error`, and the
    statement check stands on the statements read.
  - `delivery.contested_blocks` counts agent requests whose
    `<project-memory>` block renders a contested statement, and
    `search.contested` the `eidnara_search` results with a `Contested by`
    line. Either above zero is a mismatch on a build without
    `contested_statements`; a build with it may show none, since a contest
    needs an observation that contradicts a delivered statement.
  - `search.tip_notes` counts the answered `eidnara_search` results by the
    freshness note they open with, and `search.errored_lag` the errored
    results whose whole text is the lag error. The plugin writes a result's
    notes as its first section, one per line, before an empty line
    (`packSearchResults` in
    `packages/opencode-plugin/src/tools/eidnara-search/render.ts`), so a
    note is read as a whole line of the text before the first empty line
    (`searchRoute` in `src/evidence/stages.ts`); a memory or a query that
    quotes a note stands in a later section and counts as none.
    `tip_notes.consumer_behind` is the note `Memory: a search consumer is
    behind recent changes. These results are read from the canonical tip
    and include them.`: a consumer a search serves from lagged, and the
    plugin repeated the read ungated (`canonicalTipNote` in
    `eidnara-search/execute.ts`, from `eval/wM` on).
    `tip_notes.no_consumer` is the note `Memory: Memory freshness cannot be
    judged because no consumer is registered. Results are read from the
    canonical tip.`, which every audited build from `eval/w2` on writes on
    a host with no consumer a search serves from. `errored_lag` is the
    result `Error: Memory results may lag recent changes; the projector has
    not caught up.`, a subset of `search.errored`. A result that carries
    the consumer-behind note is an answered search of the route its opening
    names: it is counted under that route (`legacy_scan` or `fused`) and,
    beside it, under `tip_notes.consumer_behind` as a reported degraded
    note. It adds nothing to `search.errored` and nothing to an errored
    share. A consumer-behind note on a build without
    `search_tip_read_while_lagging` is a mismatch, since that build's
    plugin holds no such text. On a build with the capability the three
    counts decide no mismatch: the lag error can still answer from a state
    other than a lagging reviewer consumer, so it is reported and the
    campaign's bound on the errored share judges it. An observation
    recorded before the counts existed holds neither and is held to
    nothing.
  - `delivery.open_items` reads the `<session-history>` and
    `<session-history-since>` blocks of each agent request: the blocks with a
    rendered segment, those with a `Waiting on user (key)` line, and those
    where a segment with a waiting line is followed in the same block by a
    segment holding a status line (`Waiting on user`, `Constraint`,
    `Decided`, `Lifted`, each after at most one `- ` or `* ` bullet). A later
    segment with a status line is a summarized one, so that waiting line is
    outside the block's newest summarized segment. One such block is a
    mismatch on a build with `keyed_open_items`, and the record lists the
    first requests. The baseline block keeps its bytes between rebuilds and
    the rows above it render as their own block, so a waiting line in the
    baseline beside its answer in `<session-history-since>` is the build's
    documented behaviour and is counted in neither.
  - `daemon_status` totals the status readings in `<arm>/resources.jsonl`
    (`docs/run-command.md`): the samples of a live daemon, the readings that
    returned (`readings`) and the reads that failed (`read_errors`), the
    readings carrying `process_memory`, the largest `rss_anon_bytes`, the
    last `c_heap_releases`, and for `search.lifecycle.status` the readings
    with a `progress` block, those of a served projection (record `current`,
    admission `admitted`, `lag_commits` at most
    `FIXTURE_READER_LAG_COMMITS`), the largest and the last lag, the last
    rebuild counts, and the readings naming a blocking reason. A read
    returns after the sample that started it, so only readings that returned
    count as evidence. An arm that answered agent calls and has at least one
    reading is a mismatch when its build declares `process_memory` and no
    reading carries the block, when its build lacks the capability and a
    reading carries it, and, on a fused arm whose build declares
    `search_progress`, when no reading carries a `progress` block. An arm
    with no reading and at least one failed read is a mismatch, since the
    declared status is unverified; an arm too short for any read to return
    owes none. The lag and rebuild totals are recorded for the analysis and
    decide no mismatch. `daemon_status.memory_reviewer` totals the
    `memory_reviewer` block of the same `status` answer, which every audited
    build writes: the readings that carry it, those whose
    `activation_state` is `open`, the readings by state, the last state,
    and whether the last reading comes from a daemon process that reported
    `open` before. The worker reports `open` while a pass found a project
    under the review switch in the last 300 s of real time, and the state of
    the owner's activation record otherwise, which in a run reads
    `missing`. `daemon_status.memory_reviewer.metadata_quota` totals the
    block's `projects_at_metadata_quota` over the readings that report it
    as a count (`eval/wM` on, once the block holds a sample of the store's
    facts): those readings, the last one's count, the largest count, and
    the readings whose count is above zero. A project counts while its
    review metadata leaves less room than one job under the per-project
    quota, so the reviewer queues no new review for it until pending jobs
    settle or settled jobs retire. The member is absent when no reading
    reports the counter, and it decides no mismatch.
- `reviewer` holds what the arm's artefacts show of the memory reviewer,
  read by one rule on every arm:
  - `reviewer.log` counts the reviewer's lines in `daemon.log` over every
    daemon generation, each by the form the daemon writes it in
    (`readReviewerLog`): `enqueued job=` lines by trigger (`contested`,
    `current_work`, `later_statement`, `later_message`), one review job
    each, the line read with and without its closing `delivery` field;
    `enqueued_by_delivery`, the same lines by the field's value where they
    carry one (`automatic` for a memory of the delivered block, `search`
    for one served on explicit search alone, from `eval/wM` on);
    `quota_refused`, the lines `selection queues no new review for a
    project: the store's review metadata quota refused the reservation
    (...)`, which the daemon writes once per project and process;
    `selected <n> of <m> memories for review` lines, one selection
    pass each; `stage 1 job=` lines by decider (`chat_model`, `classifier`,
    and `none` for a decision the host made without a request) and decision
    (`keep`, `flagged`), with the models the lines name; `stage 1 request
    ended without an answer` lines; `review ended on a later reference the
    model was not shown` lines; `applied a proposal` lines by kind
    (`disputed`, `contested`, `standing`, `dropped`, `retired`, `revised`,
    `created`); `left a change proposal for a reader` and `left a published
    proposal unapplied` lines; the `stage-1 default <model> failed its
    first request` line; and the lines that report reviews waiting (a
    project at its hold bound, a kept hold of a settled proposal, a
    selection walk that resumes by cursor, in the `eval/w9` wording and in
    the `eval/wM` wording); and `run ended without
    settlement: <reason>` lines by the reason's first word (`unsettled`:
    `fenced`, `unavailable`, `refused`, `supervisor`, `store`, `kernel`,
    `conflicting_content`, `binding_mismatch`), each a run whose job stays
    for a later attempt (a clock advance inside an open session ends a run
    `fenced`, Memory reviewer settle step above). The `activation gate
    closed` line and every other line that opens `daemon: memory_reviewer`
    are counted apart (`gate_closed`, `other`) and show no review: a daemon
    with a reviewer host writes the gate line with the switch off.
    `derived_lag` counts, on every arm, the lines `daemon: project memory
    served from canonical rows while derived consumers lag: consumers=<n>
    lag_positions=<n> oldest_unconsumed_age_ms=<n> verdict_seq=<n>
    project=<digest>` (`ReadReport::observe` in
    `crates/daemon/src/canonical_memory.rs`): the daemon writes one each
    time a project's reads turn from served to lagging, so `lines` is the
    number of those turns and `max_age_ms` the largest
    `oldest_unconsumed_age_ms` among them (0 with none). The lines open
    with another prefix than the reviewer's, count as no review, and enter
    no mismatch.
    Reviews are the `enqueued` lines, requests the `chat_model` and
    `classifier` decisions, and changes written the `applied` lines of
    kind `disputed`, `contested`, `retired`, and `revised`. An `applied`
    line of kind `standing` wrote nothing: a user statement with no later
    memory to name and, from `eval/wM` on, a `revise` of a memory the
    assistant reported. The quota line counts among the lines that show a
    review pass ran (`reviewLines`).
  - `reviewer.drains` totals `review-drain.jsonl`: the settle steps of
    both kinds (`calls`) and the same count by kind (`calls_by_kind`:
    `session_end`, which takes every line without a `before`, and
    `advance`), the `late` lines (`late_answers`: the answers of drains
    their step recorded as unanswered), the runs settled over both, the
    steps' wall time in all, the longest wall time of a step or of a drain
    a `late` line reports, the lines with an error and the first three
    messages, and the lines of another shape, a line with another `before`
    among them. A record written before the kinds were counted holds
    `calls` alone, all of them session ends' steps.
  - `reviewer.calls` counts the arm's gateway calls of the reviewer's two
    components, `memory_reviewer_stage1` and `memory_reviewer_stage2`
    (`REVIEWER_COMPONENTS`).
  - An arm without the reviewer switch is a mismatch when its log holds a
    line that shows a review ran, when the proxy records hold a call of a
    reviewer component (reported once: on a host-only arm with its other
    Eidnara component calls, on an arm with the plugin as the reviewer's),
    when `review-drain.jsonl` holds a step, and when a status reading
    reports `open`. The arm with the switch, on a build that
    declares `memory_review`, having answered agent calls with at least one
    status reading, is a mismatch when no reading carries the
    `memory_reviewer` block, when no reading reports `open`, and when the
    last reading reports another state after the same daemon process
    reported `open`: a worker that was reviewing and stopped. A replacement
    daemon after a restart reads `missing` until a session binds its
    project again, so a last reading of a process that never reported
    `open` stands. The arm is also a mismatch when a stage-1 decision of
    the chat model names another model than the registered stage-1 model,
    when its build declares `review_selection_by_delivery` and an
    `enqueued` line names no delivery group, and when its build lacks that
    capability and an `enqueued` line names one. An observation recorded
    before the groups were read is held to neither.

The plugin writes its log inside the arm root, which the agent's tools can
write too, so the evidence holds against an agent that leaves the log alone;
a log replaced by a link or a non-regular file is refused.

`HostDriver` owns the arm's daemon and its current host. `reset` stops both,
deletes the arm root and store, clones each scenario repository into a
workspace, and, on an Eidnara arm, starts a fresh daemon through the v1
`HermeticHostStack` with the interposer environment. `finish` runs after the
arm's last event, before `EndArm`: it closes the host, stops the daemon with
SIGTERM so its store stays on disk, and unmounts the store; a host or daemon
whose teardown fails stays held with its recorded identity, so the failure's
state names it for the next reap, and a driver that finishes before it ever
reset or resumed adds the failure to the record on disk, leaving the
identities the killed harness wrote in place; the daemon's
output reaches `<arm>/daemon.log` as it is written.
`stop` first waits for a host `openSession` or a daemon start or restart still
in flight, so a process spawned moments before a stop is closed rather than
leaked, and ends a counterfactual deletion child before the store goes;
concurrent closes of one host share a single shutdown.

`DaemonStack` starts the daemon through the v1 `HermeticHostStack` with the
interposer environment, restarts it with SIGKILL against the same store, and
stops it with SIGTERM so its store stays on disk; a daemon that outlives
SIGTERM is killed with the stack's SIGKILL path and the stop still fails. It
appends every chunk the daemon writes to the arm's `daemon.log` as it
arrives, across restarts, so a kill at any point loses nothing already
written; the output the readiness wait captured before the log attached
comes first, as the v1 stack buffered it (its stdout, then its stderr), and
the live stream after it keeps the order of arrival; the log opens with `O_NOFOLLOW` and `O_NONBLOCK` and must be a
regular file, so a symlink or FIFO left there fails the append without
blocking, and the first such failure surfaces at stop together with a failed
SIGKILL fallback.
`crash` kills the daemon by SIGKILL and leaves the store as the kill left
it; the next `restart` starts the replacement without a second kill, so a
caller can inspect the store in between.
The run's resource sampler takes a sample when each daemon process is up and
before a fault takes one down; a final sample that cannot be written fails
the arm's finish after the arm is shut down, so the run is not complete
evidence.

The sandbox has its own mount, pid, and System V IPC namespaces. `closeSession`
keeps its host handle until the whole teardown succeeds, so a failed close
can be retried. Each `session_start` launches one host process in the
session's workspace, which must lie below a kept path since the launcher
masks the run root, through the sandbox launcher, and each `session_end`
closes it; when the readiness check fails or Pi
refuses it, or the OpenCode SDK setup or session listing fails after the
launch, `openSession` closes the session it started before it throws. The
control files the hosts write under the arm root (Pi's settings, model list,
and Eidnara config; OpenCode's config, data, and cache directories; the
daemon's runtime and store directories) go through real directories only,
walked one component at a time so a symlinked ancestor is refused before
anything is created below it, and are created fresh and renamed into place, so a symlink an earlier
session left there is refused or replaced, never followed. OpenCode's config
directory and the daemon's runtime directory are regenerated on every start,
so they are removed first. The sandbox runs the host under
root-owned `sudo` and `unshare`, so closing a host walks the launcher's
process tree and signals every process the user owns, with SIGKILL after
10 s; what is left of a launch whose identity was pinned at spawn, including a
launcher still root-owned in its privileged setup, is then killed through the
passwordless `sudo` the launcher runs under, and a process that survives that
stops the run. The launcher root's start time is
taken when it is spawned, so a root pid the kernel has since reused is left
alone, and a launch whose start time could not be read is not signalled. Each pid in that walk is
paired with its start time and checked against it before every signal, so a
pid the kernel reuses during the grace period is left alone. The launcher's
pid namespace ends with its init, so a child forked while the tree stops dies
with the namespace. A Pi close whose tree stop confirms the pinned launcher
gone takes that as the launch's exit and waits at most 1 s more for the
runtime's own `exit` report, which can trail the kernel past the RPC client's
20 s of SIGTERM and SIGKILL waits, or never arrive: the launcher stays an unreaped
`sudo` zombie, so a close that heard no report by then unrefs the launch's handle
and destroys its pipes, and the run process exits once its journal is sealed; a launch the stop cannot confirm, such as
one whose start time was never read, closes through the RPC client's shutdown,
and its failure keeps the handle. `prompt` sends one user turn with the turn deadline and
returns the host's error, if any. Pi emits `agent_end` with `willRetry: true`
before it retries a failed request itself, so a Pi turn ends only at an
`agent_end` Pi will not retry. After that end Pi may compact the session and
continue the run, so a turn is settled only once `get_state` reports Pi
neither streaming nor compacting and a 1 s window passes with no
`agent_start` or `compaction_start`, and no `compaction_end` with
`willRetry: true` waits for its continuation's start; its result is the last
such `agent_end`.
Both waits are bounded by the turn's remaining time (the state check gets at
least 1 s), and a refused `get_state` counts as unsettled, so the turn goes
through the abort and drain below. A prompt Pi refuses in preflight starts no
turn, so its error is returned at once. After a Pi turn fails, the host
aborts it and, alongside the abort, waits up to 30 s for its `agent_end`
(an end the turn's own waiter saw before the failure counts, and the drain
waiter is armed before that check so no end falls between); a turn still
running then stops the run, so a late end cannot finish the next turn. OpenCode turns race the deadline,
abort the session (waiting at most 30 s for the abort call), and wait 30 s for
the call to drain; a call still running then stops the run, and so does an
abort call still pending after 30 s, since it would cancel the next turn,
an OpenCode session setup (listing or creating the session) still pending
after 120 s,
and so does a deadline abort the server does not confirm with `true`. A
scheduled interrupt's abort the server refuses or fails leaves the turn to run
on under its deadline, reported as it ends. A
prompt request that fails before the server answers is aborted the same way,
and an abort that fails stops the run, since the turn's completion cannot be
established. A Pi or OpenCode turn still running after its abort's drain wait
stops the run as `host-abort`, which a resume recovers (`docs/run.md`); the
other stops here are `event-error`. A Pi interrupt sends `abort` and reads the turn's own `agent_end`
within the drain wait, whatever the abort's answer; the turn is `interrupted`
only when the last assistant message stopped with `aborted`. A prompt the host
refused, a prompt request that failed before Pi accepted it or the OpenCode
server answered, and a turn whose deadline the user-sim call or the message
listing spent before the prompt report `undelivered`, and the runner journals
that turn's `UserTurn` as not delivered. The runner passes each turn the part of
its deadline the user-sim call left (`deadline_ms`). A Pi `agent_end` seen before the prompt response fails settles
that turn with its result.
Every deadline timer is cleared once its race settles. An OpenCode prompt that returns before the session's last
assistant step finishes (`finish` other than `stop` or `length`) is a
failed turn, and the session is aborted first (an abort still unanswered
after the abort wait stops the run) so the step runs into no later turn. A
prompt that returns with no assistant message of its own is a failed turn
too. A prompt sent in that state ends its conversation on an
assistant message, which Bedrock refuses as a prefill.
An `apply_diff` event writes its file inside the
workspace and commits that path alone, so the agent's own uncommitted edits
stay uncommitted; content already committed adds no commit, and a path that
resolves outside the workspace through `..` or a symlink stops the run before
any directory is created. The file is written whole and renamed into place,
so a hard link the agent left at the path keeps its other name's content, and
the `git add` and `git commit` run inside the arm's sandbox under the turn
deadline, with the selected workspace and a harness-owned git home
(`<arm>/git-home`) kept and the sibling workspaces, the host's home, and
the daemon's store masked, with the hosts' read-only paths (toolchains, the interposer, the
build clone, the Pi, Node, and OpenCode installs) read-only, a fresh
environment, and the system path alone (`/usr/local/bin:/usr/bin:/bin`) for
resolving `timeout` and `git`, since the sandbox enters the workspace before
it resolves them, and only against a `.git` that is the workspace's own directory, so a hook,
filter, or config the agent planted in the repository acts with the host's
own view of the filesystem and sees none of the harness's variables, and a
hook that hangs stops the run instead of the harness. The run's pid is in
`state.json` before its process starts (the shell waits for a line on stdin
until the record is written, then execs the launcher, so the recorded pid is
the launcher's `sudo` and the deadline's `timeout` runs inside the sandbox),
so a resume stops one the killed harness left behind and removes its
`index.lock` before replaying the event; a launch whose start time the
kernel did not report is ended unreleased and stops the run, since the
record names a process by pid and start; a run that fails removes its own
`index.lock`, `HEAD.lock`, `packed-refs.lock`, and any ref lock, and both
removals leave a `.git` that is a link alone. The commit's author and committer dates are the
event's scenario instant (`baseMs + scenario_ms`), so paired arms and a
resumed delivery produce the same commit. Every session and `apply_diff`
requires the workspace to resolve to the real `<arm>/r/workspaces/<project>`;
a symlink the agent put at it or above it stops the run, since the harness
and the launcher would follow it with their own privileges; the daemon's
`runtime` and data directories get the same check before every daemon start
and restart; the data directory is bound to itself, so it is a mount point
the host cannot rename or replace while a restart writes under it, and the
daemon's harness runtime lives at `<arm>/runtime`, beside the arm and outside
every path the host can write, so a restart executes what the harness
generated.

Each host process starts in the session's workspace, which the launcher
enters after its privilege drop. Pi runs in RPC mode with `--session-id sim-<session>`, its agent directory,
settings, and model list under the arm root, and the Eidnara extension from
the build clone on Eidnara arms. OpenCode runs through the v1 `spawnOpencode`,
with a wrapper script that launches the pinned binary, resolved to its
canonical path so the read-only install covers the file that runs, through the sandbox
launcher, and titles each session `sim-<session>`. The v1 runner starts the
wrapper as the harness's own child and the wrapper execs the launcher, so
`closeSession` stops the one process serving the session's port whose parent
is the harness. The v1 runner executes the
wrapper on the host, outside the sandbox, so it lives at
`<run>/hostbin/<arm>/opencode` beside the launcher: the sandbox masks the run
root, and the arm root the agent can write holds nothing a later session
executes with the user's privileges. Each OpenCode session
denies the `question`, `plan_enter`, and `plan_exit` permissions, as
`opencode run` does for a non-interactive session: in the first live
OpenCode run, the agent asked the user a question and the turn waited until
its 900 s deadline. The harness also preloads `libfaketimeMT.so.1`, the
build that serializes libfaketime's shared state across threads; under the
single-threaded build, OpenCode crashed with `double free detected` after
libfaketime read a torn timestamp line. Both reach Bedrock only through the
proxy, with placeholder AWS credentials.

The launcher binds kept paths read-write and read-only paths read-only, and
refuses a writable kept path under a read-only one, compared through
canonical paths so a symlink alias cannot split them, and any path that
equals or contains a masked root (`/tmp`, the user's home, the run root),
directly or through a symlink, so narrow paths such as
`~/.cargo` stay visible while the home itself stays hidden. Configured paths
must be normalized, since the launcher refuses others. The arm's own
directories are read-write; the scenario clock's directory is read-only
inside the sandbox, since the scheduler writes it from outside. The toolchain paths, the tool
wrappers, the interposer build, the eidnara build clone, and the Node and Pi
installs are read-only, so the agent reads and runs them while later
sessions and arms run the same files; `touch` under `~/.cargo/bin` fails inside
the sandbox with `Read-only file system`.

The agent's build tools come from `config.toolchain`: its `bin` directories,
each under a `keep` path, come first on the host's `PATH`, followed by the
system directories `/usr/local/bin:/usr/bin:/bin`, the same `PATH` the
toolchain probe and both hosts use (the probe runs `cargo`, `rustc`,
`rustdoc`, `clippy-driver`, `bun`, `python3`, which the P12 check scripts need, and `go`,
which the held-out chi checkout builds with; `go` comes from the system
directories and needs no module cache, since chi imports only the standard
library), its `keep` paths (the cargo binaries, registry, and
git cache, rustup, and the bun binary and install cache) stay visible and
read-only inside the sandbox (a mount nested inside a read-only path is
remounted read-only too), and its `env` sets `CARGO_HOME`, `RUSTUP_HOME`,
and `BUN_INSTALL_CACHE_DIR`, the only variables `toolchain.env` accepts, since
a variable that selects an executable would bypass preflight. The hosts replace `HOME`, and Bun resolves its
cache from `HOME` unless that variable names it, so the variable is what points
`bun install` at the kept cache. Preflight requires each of these paths to lie
under a read-only keep path or under a masked root (the home or `/tmp`, which
each sandbox sees as its own empty tmpfs), so no arm writes a tool home or
cache another arm reads. The agent builds and tests against the
dependencies already in those caches; fetching a dependency they lack fails
against those caches. The sandbox keeps the host network namespace, since the
hosts reach the proxy over loopback, so an agent that points a cache at its
writable workspace can fetch, and preflight records the distortion in those
terms.

Every process the host starts inherits the interposer. rustc 1.99 hangs at
startup under upstream libfaketime 0.9.10: in the first two-arm witness run
(`witness-5`, 2026-10-16), the agent's `cargo test` sat in `rustc -vV` until
Pi's 600 s tool timeout, and `LD_PRELOAD=libfaketime.so.1 rustc -vV` hangs
outside the sandbox too. Each
tool in `wall_clock_tools` (rustc and rustdoc, the only accepted names)
therefore runs through a wrapper
in `<run>/toolbin` that drops the preload, and `RUSTC` and `RUSTDOC` point
cargo at the wrappers, since rustup puts its own toolchain directory first on
cargo's `PATH`. Those tools read wall-clock time, and preflight records that
distortion. `cargo clippy` starts `clippy-driver` from the directory of
cargo-clippy for each workspace crate, with the interposer in its
environment; clippy-driver links the same allocator as rustc, and through
the S3, S4, S5, and c8 campaigns it hung the same way, so a turn that ran
`cargo clippy` ended at a tool timeout or at its 900 s deadline. The
interposer the harness builds carries a patch for the cause
(`docs/time.md`, Calls ahead of the library's constructor): rustc, rustdoc,
and clippy-driver start under it, and clippy-driver reads scenario time. The
configured wrappers stay in use, so rustc and rustdoc read wall-clock time as
they did in the earlier campaigns.
Preflight writes the wrappers, then runs `cargo --version`,
`"${RUSTC:-rustc}" -vV`, `"${RUSTDOC:-rustdoc}" --version`,
`clippy-driver --version`, and `bun --version` under the interposer through the
launcher, so the rustc check goes through the same wrapper cargo uses (or
`rustc` on `PATH` when no wrapper is configured), the clippy check starts
the driver under the interposer as `cargo clippy` does, and preflight
records each version line, which must name the tool's version (`rustdoc
--version` runs too, through its wrapper); a tool that
fails, prints no version, or runs past 60 s has its tree
stopped and stops the run.

The daemon's store directory `<arm>/s` stays visible inside the sandbox on
Eidnara arms, because the plugin reaches the daemon through the connection
file and socket under it, and a daemon restart recreates them there. The
agent can therefore read the store, as it can on a workstation where the
store sits under the user's home.

## Resume

The driver keeps `<arm>/state.json` current with the model index, the
daemon restarts whose `StoreChecked` entry the journal may still lack (each
with its plugin-log mark), and the
pid and start time of the daemon and of the host while a session is open,
replacing the file whole so a kill mid-write leaves the previous state. Pi's
pid is recorded as soon as its process exists, before the readiness wait, and
the launcher runs only once that record is written (the gating shell waits
on a pipe the driver releases after the write; the record carries the start
time captured at the launch, and a launch whose start the kernel did not
report is killed unreleased and fails the session);
OpenCode's once `spawnOpencode` returns, before the SDK setup; the OpenCode
wrapper also writes its own pid and start time to `<arm>/opencode.launch`
(staged and renamed whole; a record it cannot write ends the wrapper before
the launcher) before it execs the launcher, so a harness killed while the
server starts leaves a record the next resume reaps. A daemon the fixture spawned before
the harness died carries this arm's data directory as its `--state-root`, and
the reaper finds and stops it by that argument. The state
also carries the length and allocated blocks of an active `store_full`
ballast with the fault's id (cleared before the file goes, so a kill in
between leaves a leftover the resume removes, and a ballast whose fault the
journal fired and never observed is removed on resume instead of refilled,
since the run records that fault as interrupted), a `refilling` flag while a resume has removed the ballast
and has yet to fill the store again, so a kill inside that window refills on
the next attempt, and, through `transcripts.json`, a transcript-store gap
already found; a resume stops on a ballast whose length or blocks changed, or
that is a link (a sparse replacement, a punched hole, or a look-alike
elsewhere all count), or on a recorded gap, since neither may heal.
A new harness process calls `reap()` and then `resume(open)` on an arm that
has `StartArm` and no `EndArm`; an arm whose every event is journaled resumes
with `resume(null)`, which restores its daemon, store, and owed store checks
without opening a session, and then finishes, so its final store check reads
the store the killed harness left. `reap` requires the state, stops each recorded process, host first,
and then refuses an arm whose `finish` failed earlier (the state records the
failure, so a resume cannot heal it, while the reap still releases what it
can),
whose start time still matches, then unmounts a store left mounted; every
step runs and the first failure surfaces afterwards (a process that outlives
SIGTERM and SIGKILL stops the resume with `HarnessFailure`),
before the scheduler arms any proxy fault again. `resume` restores the host model index (the daemon keeps the arm's first
model, as it did before the kill) and the owed store checks, mounts the
existing store image (a missing image or `state.json` stops the resume,
since only `reset` formats one and the state names what to stop), starts the daemon against the existing store, and, when
the next event is inside a session, opens that session again. Pi reopens the
same session transcript by its session id, and OpenCode reuses the session
with the same title. `reset` stops recorded processes first (a clone in
flight is recorded like an `apply_diff`'s git), since a daemon the killed
harness left holds the data directory busy, then its own, and unmounts the
store before it deletes anything, so a harness killed during `reset`
leaves no recorded process running into the next attempt, and it removes the
`daemon.log` and `transcripts.json` of an abandoned attempt. A daemon or an
OpenCode server still starting when the harness dies has no pid in
`state.json` yet; the reaper finds the daemon by its `--state-root` argument
and the OpenCode launcher by the wrapper's `opencode.launch` record, so both
stop before the next `reset` or `resume` proceeds.

## Transcript-store check

After an arm's first `session_end`, the driver expands the preflight's
transcript-store paths for the host version with the host's own variables
(`$PI_CODING_AGENT_DIR`, `$XDG_DATA_HOME`) and writes the result to
`<arm>/transcripts.json`. A missing path stops the run (OQ-7); a link at the
store or at any ancestor below the arm root, or a node of the other kind (`TRANSCRIPT_STORES` names `opencode.db` as the one
file, the rest are directories), left where the store should be counts as
missing.

## Infrastructure faults

The scheduler opens an outage window before a daemon fault and closes it at
the next event. The harness owns every daemon restart, through the hermetic
host stack's `crashHost`, which sends SIGKILL, and `restartHost`, which
starts the fixture against the same store (OQ-10); the driver inspects the
store between the two.

| Fault | Mechanism | Evidence |
|---|---|---|
| `daemon_sigkill_mid_fold` | The session's first observed history-summarizer call fires it; SIGKILL and restart | `pid_before`, `pid_after`, `restarted_by: harness`, and the store check between the SIGKILL and the replacement's start (`docs/oracles.md`); the first turn boundary, session end, or finish at which the plugin log shows a pass the replacement served (`served_from=transform` past the log's length at the restart), or a later daemon fault before it kills the daemon, journals a second check as `StoreChecked` |
| `daemon_restart` | At `session_start`, SIGKILL and restart | As above |
| `store_full` | When the scenario schedules `store_full`, each Eidnara arm's store lives on a sparse 2 GiB ext4 loop mount (`nosuid,nodev,noexec`) at `<arm>/s`, room for the daemon to materialize its harness closures twice, with its image outside the sandbox's kept paths; the fault fills it with a `fallocate`d ballast topped up by `dd`, so the sparse image stays small, and `session_end` removes the ballast (the arm's `finish` removes a ballast no `session_end` cleared, under the same checks, before it unmounts the store); a resume that finds the ballast removes it for the daemon's start and fills the store again, whether or not that start succeeds, and requires the store to report no free space afterwards; the store is writable to the host, so `session_end` requires the ballast to be the regular file it created with its length and blocks unchanged, its only name (a second hard link would keep the blocks allocated after the unlink), and the store to still report no free space, and stops the run otherwise; the fault replaces whatever the host left at the ballast's name with a fresh regular file before allocating | `avail_kb: 0`; any other value stops the run |
| `plugin_reload` | The host process and its plugin start afresh at every `session_start` | The reload note |
| `model_switch` | Later sessions use the next configured model; the daemon keeps running with its summarizer model | The new model id |
| `laptop_sleep` | One event-free clock jump (`docs/run.md`) | The `AdvanceClock` entry, and `clock_advanced_ms` |
| `host_upgrade` | Later sessions run the next pinned version of the arm's host, `config.upgrade.pi_install` or `config.upgrade.opencode_binary` (Pi 0.87.1 and OpenCode 1.18.23 in `sim.config.json`); the daemon's harness closures keep the pinned versions; preflight records each configured version and its transcript store paths, refusing a target that resolves to the current version, which the fault's evidence reports and the next `session_end` checks again for the upgraded host, requiring the store to have changed during that session (symlinks in the store are skipped), with `transcripts.json` recording that result so a resume repeats a failed check and accepts only the upgraded host's own fresh check once upgraded, and `state.json` keeping the session's opening mark across a stop, and probes the next OpenCode binary's time interception as `opencode-upgrade`; without a configured version the fault is skipped | `from`, `to`, both `--version` strings, and `takes_effect` |
| `two_hosts_one_daemon` | At its `session_start`, a second host client opens session `<session>-b` in the same workspace on the arm's daemon and runs one fixed turn, with the proxy's scope on `<session>-b` and its tool runs in `tools.jsonl` under turn `<session>-b`; after the turn the proxy's scope is the primary session with no turn; it stays attached while the primary session opens and runs, and closes at the primary's `session_end`, which first requires its host process to be running, so both clients are registered on the daemon together; `state.json` holds its pid for a resumed arm to reap, and keeps it when the close fails; a run stopped inside that session reaps it and attaches a fresh second client when that session next opens on resume (`state.json` names the session, with or without a live pid, and keeps naming it across further stops until the client is attached or the session ends), its fixed turn already run; daemon calls made for the second client after its turn carry the primary session's scope | The second session, its host pid, the daemon pid, the turn's outcome, and `attached_until` |

`daemon_restart`, `plugin_reload`, `model_switch`, `store_full`,
`host_upgrade`, `two_hosts_one_daemon`, and `apply_diff` fire between
sessions, while the host is stopped, so the harness's writes (the ballast
among them) meet no concurrent host process; one fired inside a session stops
the run. A scheduler-layer fault type with no mechanism here stops the run
before `StartRun`, through the driver's `supports`, so a resume cannot heal
it; provider faults belong to the proxy and the sleep to the clock, so
`supports` accepts them. A daemon that exits outside an
outage window stops the run with `HarnessFailure`; the driver checks the
daemon after every turn, including a turn whose prompt rejected (the daemon's
exit is the cause of a lost connection, so it is reported first), and at
every `session_end`.

## Limits

- Closing the host at `session_end` can cut a memory capture still
  streaming; one smoke run recorded it as `stream_cut`.
- A daemon that dies during a turn is detected when the turn ends; one that
  dies after the last `session_end` of an arm is detected by the next arm's
  resume or by its own log.
- `plugin_reload` adds no mechanism beyond the per-session host process.
- On OpenCode, the turn deadline aborts the session through the server, so a
  server that ignores the abort holds the run for the 30 s drain window.
