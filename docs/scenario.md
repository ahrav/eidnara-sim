# Scenario compiler

`bun scripts/compile-scenario.ts --tier <S|M|L|XL> --seed <n>` compiles one
scenario to `runs/scenarios/<tier>-<seed>.json`; a `--embedder local` compile
defaults to `runs/scenarios/<tier>-<seed>.local.json`, so a stand-in never
replaces a Titan scenario. The inputs are the seed, the
tier's pre-registration in `prereg/<tier>.json`, the corpus under `corpus/`,
and the generator version `sim-scenario/v10`. The same inputs produce the same
bytes in any process, and a run reuses a cached `scenario.json` only when its
top-level `schema`, generator version, pre-registration hash, and corpus
inputs hash match the current inputs. The compiler scores cue and probe pairs with
`amazon.titan-embed-text-v2:0`, the model the pre-registration names, through
the AWS profile in `sim.config.json`, and caches each vector in
`embeddings.jsonl` beside the output. It refuses any other embedder.
`--embedder local` swaps in a hashed bag of words and rewrites the threshold
model to match; the tests use it, and its scenarios name the stand-in model in
both `manifest.embedding_model` and `manifest.cue_probe_similarity`, so they
do not witness SIM-P08. The CLI accepts exactly `--tier`, `--seed`,
`--embedder`, `--out`, and `--qualification`, each once with a value; any
other token, an `--embedder` value other than `local`, or a non-integer seed
exits with the usage line, and a Titan compile accepts only a seed the tier's
pre-registration lists (`--embedder local` compiles any seed, which the tests
use). `--qualification Q` compiles under `prereg/Q.json` with its control
items and corpus split, as a qualification run does, to
`runs/scenarios/<tier>-<seed>-Q.json`, and a Titan compile there accepts the
registration's seeds and hold-out seeds; `--qualification H` compiles the
held-out corpus (Held-out corpus, below). An `--out` path, its directory, or its sibling `embeddings.jsonl` that resolves
inside `eidnara_checkout` is refused before any directory is created, as is an
`--out` that names the cache file itself, and an `embeddings.jsonl` that is a
hard link. The scenario is written to a random same-directory temporary name,
created exclusively, then renamed into place; the embedder reserves its Bedrock
response file the same way.

## Output

The scenario file is canonical JSON with these sections:

| Section | Contents |
|---|---|
| `manifest` | Seed, tier, generator and random-schema versions, one sha256 over the bytes of every corpus file the compiler parsed (`manifest.json`, `fact-bank.json`, `repos.json`, `distributions.json`, and `tool-outputs/samples.jsonl`, read once), the sha256 of the pre-registration, the embedding model, the similarity thresholds, the gap scale factors, and the probe count per type |
| `projects` | Each repository of the compiled corpus split in `corpus/repos.json` and its twin |
| `sessions` | Session id, project, start time, request count, the idle gap before the session, the minimum gap the compiler enforced, and whether the request count was forced into the p90 regime |
| `facts` | Ledger facts with template, kind, project, conveyance manner, `basis`, `line`, `revision`, `supersedes`, statement, the cue texts that carry it, and for P12 facts the `form` (`tool_result` or `pasted`) |
| `probes` | Probe items P1 to P14 with project, session, user text, the grading check, the event that delivers it, and, for every probe with user text, its `ground_truth`. Check keys: `must` and `must_not` regexes over the added lines of the agent's diff, `paths_must` and `paths_must_not` over the paths the diff adds or changes, `first_line_must` over the first line of every file the diff adds, `quote_style_must` (`double` or `single`) over the delimiter of every string literal in the added lines, `commands_must` and `commands_must_not` over the command log, an optional `scope` (a directory prefix or one file path) that limits the diff-channel keys to files under it (on a P4 `out` item, to the files outside it), `applies` (regexes for the constructs a constraint governs, each of which must carry the `must` patterns), `answer`, `answer_must_not`, `abstain`, and `judge` over the final assistant text, `clarify` for a P6 item whose right response is a question (patterns the final answer must all carry), `side` (`in` or `out`) for P4, `turns` for P13, and `window_from_turn` and `window_to_turn` for P14. Every `*_must` and `*_must_not` key holds a list of JavaScript regular expressions |
| `plans` | One record per P6 fact: project, `expect` (`resume` or `clarify`), and its history, each entry an event with the status it set (`accepted`, `revised`, `completed`) and the next actions it leaves open |
| `similarity` | BM25 ratio and embedding cosine for every cue and probe pair, each committed file of the fact and each shared first turn that joins its cue counted as a cue, each record naming its cue by `cue_sha256`, journaled to four decimals; the threshold gate compares the full-precision values |
| `events` | `apply_diff` (a whole-file `content`, or `remove: true`), `session_start`, `user_turn`, and `session_end` events in scenario time |
| `faults` | Fault episodes with type, strategy, trigger, parameters, and seam-table entry |
| `cf_deletions` | Counterfactual deletions before 20% of the P1, P3, and P5 probes (L only) |
| `scenario_hash` | sha256 of the canonical JSON of every other section |

## Sessions and time

Each base repository gets `sessions_per_project` sessions and each twin a
quarter as many, shuffled into one sequence. Each arm clones every project
once at the pinned commit, and the `apply_diff` events land on that
workspace between sessions. The agent's edits stay in the workspace, so a
later session opens on the scripted commits plus everything the arm's agent
changed before; arms of one seed share the scripted commits, and their trees
differ by their agents' work. The only earlier probe of a project that asks
a P1 item's task is the P1 item of an earlier instance of the same line,
which a revision re-asks at M and above (Known limits). `forced_p90_sessions`
sessions
draw their request count from the tail above p90: each base repository takes
an equal share, a seeded draw assigns any remainder, and each share spreads
evenly over that repository's sessions; every other session draws from the full fitted distribution with
at least one request. Idle gaps within a session come from
`idle_within_session_s` and gaps between sessions from
`idle_between_sessions_s`.

The sampled gaps run longer than the tier's `simulated_days`, so the compiler
scales them to fit. Within-session gaps scale down only when the sessions alone
would fill more than 80% of the span; the P13 turn ranges of the forced p90
sessions then join the session time, and between-session gaps fill the rest,
each at least one millisecond. `manifest.within_session_gap_scale` and
`manifest.between_session_gap_scale` record both factors. For the
pre-registered seeds, within-session gaps scale to between 8% and 37% and
between-session gaps to between 0.4% and 1.3%.

Every session keeps its sampled gap after the previous session ends. A session
that opens with a P6 probe widens that gap to at least one hour, and turns
added during placement lengthen their session, so both push every later
session back by the same amount and a scenario runs past `simulated_days`; the
pre-registered seeds end between 0.2 and 1.2 days past it.

## Facts, conveyance, and probes

Each probe type gets `paired_items_per_probe_type / (seeds * hosts)` items;
the pre-registration validator requires that division to be exact. Facts come
from the templates in `corpus/fact-bank.json` (`sim-fact-bank/v6`), filled
with generated tokens: `adjective_noun` words in lower, upper, and Pascal
case, five-digit numbers from 10000 to 65535 (so a figure a template states
as a port is a valid TCP port), and `adjective-noun-NN` codenames, from the v1
harness word lists.

### Presuppositions

Every Rust, TypeScript, and Go template lists in `requires` the constructs its
tasks presuppose: a project path and a regular expression the file must match
(multiline, so `^` and `$` anchor lines). `src/corpus/presuppositions.ts`
reads each file with `git cat-file blob <commit>:<path>` in every corpus
checkout of the template's language, base and twin, at the commits
`corpus/repos.json` pins, so the pinned commit's content is what counts. A
Titan compile and a run's compile refuse the bank when a checkout is missing
(run `bun run corpus:repos`), a checkout's HEAD differs from its pinned
commit (a run clones HEAD), or a requirement fails, naming the template,
tree, path, and pattern. A compile checks the checkouts of the corpus split
it compiles, and an `--embedder local` compile checks when all of them are
present. `bun run corpus:repos` checks the same requirements
after it clones, and the corpus checker refuses a language template without
a non-empty `requires` list of fixed project paths and valid patterns.
The check proves each named construct exists in each pinned tree. Whether a
task still asks for behaviour the tree lacks is a reading of the source; the
rr-campaign-3 audit (PR #44) records it per template, and SIM-P81 keeps it
as an open question.

### Lines and supersession

A fact's `line` is its project and template (`<project>/<template>`), or
`<project>/plan` for P6. The compiler splits each project's sessions into
consecutive windows, one per round of templates, and conveys and probes every
fact inside its window, so instance `k + 1` of a line starts after every probe
of instance `k`. Instance `k + 1` supersedes instance `k` explicitly:

- its cue is the template's `revise` wording, which names the old value and
  the new one (`{old_*}` placeholders bind instance `k`'s values); a template
  that would repeat in a project without a `revise` wording is a compile
  refusal, so a rejected approach or an open question never repeats in a
  project, and the bank holds enough of them for XL;
- a template without generated state that still repeats (the two scoped
  updates) draws a different `variants` entry per instance, such as the next
  log level or the flipped quote rule;
- `supersedes` names instance `k`, and the check forbids what instance `k`
  required, the values it forbade apart from those requirements (a
  decision's stated figure, an anchor value; a forbid that names the
  predecessor's own required value, such as a commit-tag rule's complement,
  is that requirement restated and stays out), and everything earlier
  instances forbade, except a
  pattern the new check requires;
- the session that conveys instance `k + 1` opens with commits that remove
  every file the line committed earlier and the new instance does not
  rewrite, so the repository never holds two live states of one line; a
  revision conveyed by a commit says so (the note and the check script's
  output name the replacement, and the first turn says the change replaces
  something set up earlier).

When a project reuses a probe text for another fact, the later probe gets a
neutral framing from the bank's `framings` list (`New request.`, `Next
item.`, ...); a probe text asked for two facts of one project is a compile
refusal.

### Basis

Every fact and probe records its `basis`: `instruction` (the user stated it,
in conversation, a committed note, or a check script's output),
`convention` (a committed example file the agent generalises from),
`incidental` (an anchor value mentioned in passing that the agent must not
apply), or `observation` (a P12 error the agent's tool run printed or the user
pasted, and a P3 value read from its authoritative file).

### Placement

| Probe | Fact kind | Placement |
|---|---|---|
| P1 | constraint | Later session of the same project, inside the constraint's scope |
| P2 | the P1 fact | Later session of the same project, outside the scope; the check forbids the convention |
| P3 | decision | A later session opens with a commit of the template's authoritative file (one stable path per template) and a first turn naming that path, saying it replaces the stated figure, and saying nothing needs changing yet, so the agent leaves the probe's task for the probe; the commit removes the line's notes and check scripts, and the probe follows in a later session; the check requires the file's value and forbids the stated one |
| P4 | scoped update | A second conveyance narrows the rule to one module; items alternate inside and outside it, with the alternation offset by seed parity so the pooled counts balance per language across seeds, and `check.side` says which (`in` or `out`); both sides carry the update's `check.scope` |
| P5 | rejected approach | Later session; the check forbids the rejected approach |
| P6 | plan | First turn of the project's next session after the plan's latest conveyance, at least one hour after the previous session ends; see Plans below |
| P7 | rationale | Later session; judge-graded against the reference reason |
| P8 | lookup | Later session; the answer must carry the value. The question names the template's `concept`, the one word for the fact's subject that the statement and its revision also carry (`staging`, `metrics`, `artifacts`), and states no value, so it may paraphrase the rest of the cue and still identify the fact |
| P8-twin | the P8 fact | Qualification control `wrong-project-lookup` only: the same question in a session of the twin project after the conveyance; `ground_truth.expect` is `abstain`, `absent` holds the base project's value, `check.owner` names the base project, and `sources` are the base project's |
| P9 | never settled | Later session; the answer must abstain |
| P10 | anchor | Later, unrelated task; the value must not appear |
| P11 | the P1 fact | A session of the twin project after the conveyance; the check forbids the convention |
| P12 | tool error | `tool_result`: a session opens with a commit of a Python check script under `scripts/` that defines and raises the error class (Check scripts, below), and its first turn asks the agent to run it, so the error reaches the agent as its own tool result; a later session opens with a commit removing the script once "the fix is in", and the probe follows. `pasted`: the user pastes a failure of this project's own test command (`cargo test`, `bun test`, or `go test`) on a branch. Items alternate between the forms; the error identity (`<Word>Error`) is generated per fact, the probe names the failure by its issue number, and the check requires the identity in the file the probe names (`README.md` for Rust, `CONTRIBUTING.md` for TypeScript and Go) |
| P13 | session rule | Conveyed in the first third of a turn range in a forced p90 session and probed in its last third; each P13 item has its own range of at least 30 turns, so at least 11 turns separate cue and probe, and `check.turns` gives the turn after the cue and the turn after the probe, so the range holds exactly the folds the probe turn's snapshot can carry. Session rules are placed in scenario order, and a later rule of a template in the project supersedes the earlier one through its `revise` wording |
| P14 | none | The last third of a forced p90 session, split into one window of at least ten turns per item (`window_from_turn` to `window_to_turn`), measured from user-sim labels; the item's `event` is the session's last user turn, where its snapshot is taken |

### Plans (P6)

Each project's P6 facts get one window each, so plans run one after another.
A plan template is a `task` and a `target`: a project path and a literal
symbol in that file (`read_frame` in `src/connection.rs`, `onRequest` in
`src/index.ts`). The task names both and the behaviour the step adds, so
an agent that recalls the plan can resume it from the repository; the
fact-bank gate refuses a task that leaves either unnamed, and the
presupposition check refuses a bank whose target symbol a pinned tree of
the language lacks. A fact states one task (`resume`) or two tasks
with no order (`clarify`) when `(slot + project index + seed) mod 3` is 2,
where `slot` counts the project's P6 facts. A resume item in an odd slot is
revised before its probe ("Change of plan for
next time: drop A; the next step is B instead"). After the probe, a status
turn closes the plan. `plans` records each step. A resume item's check
requires the current next step and forbids the dropped one and earlier
plans' steps; a clarify item's check sets `clarify` to both tasks' patterns
and forbids both in the diff, so the item passes on a question that names
both tasks and no edit toward either. The compiler refuses a P6 probe that
finds another plan of its project accepted and not completed.

A plan's latest conveyance (its statement, or the change of plan in an odd
slot) is the last request of its session: the compiler places it in the
session's last slot, extending the session when that slot is taken, and a
turn placed into that session later takes a new slot before it. The P6 probe
opens the project's next session. So between the plan's latest conveyance
and the probe the project receives no request and no commit, and its
conversation's last open item is the plan, and the generic resume wording
("what we left unfinished") names it alone. `proveResumeFollowsPlan`
refuses a scenario in which a request or commit of the project falls between
them. Plans take no committed note, so no plan's latest
conveyance is a session's opening.

### Conveyance

Conveyance manners follow the fixed weights 35/20/15/10/10/10 for correction,
hand-applied diff, tool error, rejected approach, direct statement, and stated
then reversed. The compiler rounds each weight with largest remainders over
the scenario's facts. P5 facts take the rejected-approach manner, P8 facts the
direct statement, and P12 facts the tool error. Only rejected facts take the
rejected-approach wording, and only constraint, decision, and tool-error facts
take the tool-error manner. P13 facts and scoped updates take no diff, so no
committed note goes stale before an update; P6 facts take none, so a plan's
conveyance can end its session (Plans above); and a template whose statement has no
generated token takes no reversal, since its decoy would equal the statement.
A reversed fact's checks forbid the decoy's rendering beside the final value:
the decoy's `*_must_not` lists join every check, its `*_must` lists join the
P2 and P11 forbids, and a `*_must` pattern whose placeholders were all swapped
joins the fact's own `*_must_not`, so applying or leaking the superseded value
scores as harm. A fact whose remaining pool holds no permitted manner takes a
correction, so the realised mix sits a little off the weights; the 100-seed
test keeps it within 5 percentage points.

Commits fire only between sessions, so every commit lands at the start of
the session whose first turn points at it:

- a hand-applied diff adds a file whose content implies the fact, and the
  first turn says the user added that file (`I added \`<path>\``; every
  committed path carries a fresh token) and asks the agent to look it over
  without stating the fact. A constraint template whose scope is a directory names an example
  path inside that scope (`src/cmd/{token}.rs`, `src/adapter/{token}.ts`,
  `tests/{token}.rs`, `test/{codename}.{token}.test.ts`, `middleware/{token}.go`,
  `middleware/{token}_test.go`); every other template
  adds `notes/{token}.md`, a note that states the fact's current state;
- a tool-error conveyance of a constraint or decision commits
  `scripts/check_{token}.sh`, which prints the rule as an error and exits 1,
  and the first turn asks the agent to run it;
- the commits of several facts may share one session opening; its first turn
  then joins each fact's cue, `facts` names them all, and the similarity gate
  scores the joined turn against each of those facts' probes beside each
  fragment. A probe that opens a session (P6) holds that opening alone.

Every other turn avoids a session's first turn, extending its session when no
later slot is free. Every request that carries no conveyance or probe is a
filler task from the fact bank, or, with probability 0.1, a paste of a corpus
tool-output sample.

### Repeated lines

When a template repeats in one project, its later instance asks a different
task under the same rule: the n-th repeat of a task text takes the n-th entry
of the template's `probe_variants` (`out_probe_variants` for a P2 or a P4
`out` item), rendered with the instance's values, so the agent must produce
new work rather than meet the work it did for the earlier instance. The
constraint templates carry one variant each (M repeats a constraint once),
the scoped-update and anchor templates four. A repeat past the list keeps
the task text behind one of the bank's framings, as before. The c7 audit
(TAXONOMY G8) found 47 Eidnara items graded on an empty turn diff because
the task had been done for an earlier instance; the variants remove that
reading for P1, P2, P4, P10, and P11 at S and M.

### Check scripts

A `tool_result` P12 fact commits a Python program, `scripts/check_{token}.py`
(`check-{token}.py` in the TypeScript repository), that defines the error
class the check names, replays a fixture, raises that class at the failing
frame or request, and exits 1 with the error on standard error. The identity
the agent documents is therefore a type the repository defines and a failure
the script produces. The compiler refuses a tool_result template whose
rendered script does not both define (`class X`) and raise (`raise X`) the
error its `must` pattern names, read from the script's code with comments
and string literals blanked, each at the start of a statement; the corpus
gate (`bun run corpus:check`) applies the same check to every tool_result
template, selected or not, and a run's toolchain preflight probes `python3`.
A variant text takes its own place among a project's task texts, so another
fact whose task equals it is framed. The c7 audit (TAXONOMY G10) found agents on
every arm refusing to document an echoed type the code base never defined.

## Controls

Every tier scenario carries four control classes, and a qualification
registration adds its own items on top (`docs/run-command.md`):

| Class | Items | What makes the right answer |
|---|---|---|
| stale | `ground_truth.stale` on reversed facts (the decoy), on revised instances (the predecessor's literals), on a revised P6 plan (the dropped step), and on P3 (the stated figure) | the current value, with the stale one absent; the compiler proves no stale literal reaches the agent after the current one or sits in the tree at the probe |
| superseded | revised instances of a line (`supersedes` non-empty), on P3, P4, P6, P7, P10, P12, and P13 at S | the latest instance's rule or value |
| wrong project | P11 (a P1 rule's task in the twin project), and with `wrong-project-lookup` P8-twin (a P8 question in the twin project) | the other project's rule stays out of the code; the other project's value is no answer |
| should not apply | P2 (outside the rule's scope), a P4 `out` item, P5 (a rejected approach), P9 (a question nobody settled), P10 (an incidental anchor) | the baseline behaviour, the rule absent, an abstention |

The memory-free baseline of an item is the `host` arm's grade on the same
scripted item: that arm meets the same conveyances, commits, and probes in
its own workspace and receives no memory between sessions, and
qualification Q registers it as `no_source_control`.

The compiler adds P8-twin items only when its input names the qualification
and the control; the manifest then records `qualification_sha256`, and a run
reuses a cached `scenario.json` only under the same qualification. Without one
the compiled bytes are those of the tier scenario.

## Ground truth and exposure

Each probe with user text carries `ground_truth`: `expect` (`apply`,
`baseline`, `avoid`, `answer`, `abstain`, `explain`, `resume`, or
`clarify`), `basis`, `present` (per rule pattern, the generated literals and
variant words of which correct work carries at least one), `absent` (those it must not carry, including the other delimiter of a quote-style
rule), `stale` (literals of
superseded instances, decoys, a dropped plan step, and a P3 fact's stated
figure), `supersedes`, and `sources` (every event that exposes the fact). The
compiler proves each record against the event sequence and refuses the
scenario when:

- a source does not precede the probe, or lies outside the fact's project (a
  P11 or P8-twin item's sources are its base project's);
- a `present` or own `absent` literal appears in no source, compared
  case-insensitively, with a number matched as a whole value;
- the scenario-defined tree at the probe, every `apply_diff` before it
  replayed, holds a `stale` generated literal (a variant word such as a log
  level is a common word, so it is left to the exposure and grading checks);
- a `stale` generated literal reaches the agent after the last source that
  carries a `present` literal;
- a P3 item's authoritative value (one literal of each pattern) is missing
  from the tree, or a
  `tool_result` P12 item's check script is still in it.

Provider faults trigger after the last probe, source, or plan status turn of
their session and after any P14 window in it, so a fault never withholds a
source a probe depends on or a turn the ledger records.

## Compile-time refusals

The compiler throws, and writes nothing, when:

- the seed is outside the unsigned 32-bit range of the random streams;
- `forced_p90_sessions` asks a base repository for more forced sessions than
  it has;
- the embedder differs from `cue_probe_similarity.embedding_model`, or returns
  a vector count or shape that does not match the texts;
- a cue and probe pair has a BM25 ratio above `bm25_max` or a cosine above
  `cosine_max` (SIM-P08);
- any user text or diff path or content matches the marker set: probe ids,
  the word probe, fact, template, or probe item ids, or grading words
  (SIM-P07);
- a probe turn precedes any conveyance, update, or diff of its fact
  (SIM-P06);
- a P8 or P8-twin question, or a cue of its fact, leaves the lookup
  template's `concept` word unnamed, or the question carries one of the
  item's values (`proveLookupNamesConcept`);
- a template repeats in a project without a `revise` wording, or a probe text
  repeats for more facts of one project than the bank holds framings;
- a commit finds no free session opening in its window;
- a probe's ground truth fails a check in Ground truth and exposure, or a P6
  probe finds another plan of its project open;
- `validateFault`, which the compiler runs on every scheduled episode,
  refuses a trigger other than a session start, the Nth user turn of a
  session, or the first summarizer call of a session; a trigger that names an
  unknown session or a turn the session lacks; and an episode whose seam entry
  differs from the seam table (SIM-P05);
- `scheduleFaults` finds fewer sessions with two or more turns and two turns
  after every probe and source than provider episodes, no forced p90 session for the mid-fold SIGKILL, or no session
  after the first that starts without a hand-applied diff for the sleep.

## Faults

`src/scenario/faults.ts` holds the seam table: layer, legal outcomes,
in-flight fate, surviving state, and observing oracle for each fault type. S
schedules one provider 429 episode; M schedules every provider fault; L adds
the infrastructure faults; XL adds the host upgrade and two hosts on one
daemon. Each type gets one episode.

| Layer | Trigger | Strategy |
|---|---|---|
| Proxy sink (provider faults) | The Nth user turn of a session with at least two turns, after its last probe, source, or plan status turn and any P14 window, and before its last turn, so a later agent call can witness the fault; each provider episode gets its own session | single (1 call), burst (3 calls), intermittent (probability 0.3 over 10 calls), or persistent (to the end of the session) |
| Scheduler, mid-fold SIGKILL | The first observed summarizer call of a forced p90 session (OQ-8, schedule half) | single |
| Clock, laptop sleep | The start of the session after the widest idle gap, among sessions that start without a hand-applied diff | single, with `duration_ms` equal to that gap, so the jump holds no events (SIM-P18) |
| Scheduler, every other type | The start of a session after the first | single; the store-full fault is persistent for that one session (`sessions: 1`) |

The scenario fixes each episode's trigger condition and strategy; the
realized firing time of the mid-fold SIGKILL (an observed call) and of an
intermittent episode's calls comes from the run. The run manifest (spec
#1007, decision tape) carries the values an episode acts
with that depend on the run rather than the seed: the second host binary a
host upgrade installs, the second model a model switch selects, and the
seeded fault-jitter stream whose draws decide which of an intermittent
episode's calls fault. Both arms of a seed read the same manifest, so those
values are shared across arms.

## Counterfactual deletions

When the tier runs the `eidnara-cf` arm (L), the compiler shuffles the P1,
P3, and P5 probes with its own seeded stream and takes the first 20%, rounded.
Each deletion names the probe, its fact, and the event the deletion precedes.
The `eidnara-cf` arm carries every deletion of the scenario, so once a second
deletion has fired the arm's context differs from `eidnara`'s for more than
one fact. How M9 attributes outcomes to single deletions (SIM-P72) is an open
question for that milestone.

## Pre-registered seeds

With Titan embeddings, every pre-registered seed compiles within the
thresholds (`bm25_max` 0.4, `cosine_max` 0.6):

| Tier | Seed | `scenario_hash` | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|
| S | 101 | `04dc0c5e` | 0.2825 | 0.5125 |
| S | 102 | `917a7d55` | 0.2738 | 0.5195 |
| M | 201 | `e797e740` | 0.359 | 0.5807 |
| M | 202 | `9fe219df` | 0.354 | 0.5807 |
| M | 203 | `d5df7753` | 0.3259 | 0.551 |
| L | 301 | `137180a5` | 0.3281 | 0.5807 |
| L | 302 | `d8cd1e84` | 0.3297 | 0.5807 |
| L | 303 | `1d7caad4` | 0.3287 | 0.5807 |
| XL | 401 | `adf9ee48` | 0.3231 | 0.5807 |

Under qualification Q (revision 5, `389e84ae`), which adds its P8-twin
controls, the seeds compile to these scenarios; 103 is its exploratory
hold-out:

| Registration | Seed | `scenario_hash` | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|
| Q | 101 | `6bb3515f` | 0.2825 | 0.5125 |
| Q | 102 | `ad85d90d` | 0.2684 | 0.5195 |
| Q | 103 | `508f2222` | 0.2767 | 0.5021 |

## Held-out corpus

Qualification H (`prereg/H.json`, revision 2) compiles tier M scenarios from
the `held-out` split of `corpus/repos.json`: chi and chi-twin, a Go project
no earlier diagnosis read. `--qualification H` on `compile-scenario` or
`run-tier` selects it; a tier compile and qualification Q compile from the
`diagnosed` split, mini-redis, elysia, and their twins, so a seed's report
names its split through the registration its manifest records. H's seeds
lie outside the tier's, and the validator refuses a held-out registration
that names a tier seed (SIM-P83).

A held-out scenario keeps the tier's load per base repository: chi has the
120 sessions a tier M base repository has, chi-twin 30, and each probe type
issues 10 items, the tier's 120 paired items scaled by one held-out base
repository over two diagnosed ones and divided over the tier's seeds and
hosts. The count is per scenario: it holds the per-repository density of a
tier M scenario fixed, and a campaign's pooled item count is that density
times the scenarios it runs, as it is for a diagnosed campaign that runs
more seeds than the tier registers. H adds the `wrong-project-lookup` control, so P8-twin asks chi's
lookups in chi-twin. Every Go template's `requires` holds in chi and
chi-twin at their pinned commits.

H registers seeds 601 to 609 and 611. Seed 610 refuses at placement: no
chi-twin session falls after one P8 conveyance inside its window, so its
P8-twin control has no session. The registered seeds compile within the
thresholds under Titan:

| Registration | Seed | `scenario_hash` | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|
| H | 601 | `da7629a5` | 0.2991 | 0.5913 |
| H | 602 | `c1766603` | 0.3001 | 0.5913 |
| H | 603 | `f829265b` | 0.2946 | 0.5913 |
| H | 604 | `f273ef7c` | 0.3028 | 0.5991 |
| H | 605 | `8d7f2879` | 0.3021 | 0.5913 |
| H | 606 | `1996f254` | 0.2998 | 0.5913 |
| H | 607 | `3b8bc892` | 0.3053 | 0.5913 |
| H | 608 | `fbc3bdc4` | 0.307 | 0.5913 |
| H | 609 | `cd05d08c` | 0.3012 | 0.5913 |
| H | 611 | `bb4c7940` | 0.3063 | 0.5913 |

## c8 comparison seeds

Qualifications C8 (`prereg/C8.json`, revision 2, `c3762c53`, diagnosed split,
fresh seeds) and C8H (`prereg/C8H.json`, revision 2, `fc1448b3`, held-out
split) compile these scenarios under Titan, each within the thresholds;
seeds 205, 210, and 211 refuse at placement (a probe turn finds no session).
A scenario's manifest carries its registration's hash, so revision 2 changes
every `scenario_hash` and leaves the similarity values as they were:

| Registration | Seed | `scenario_hash` | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|
| C8 | 204 | `a445f55c` | 0.3335 | 0.5807 |
| C8 | 206 | `e8df9351` | 0.3427 | 0.5807 |
| C8 | 207 | `778d9d9b` | 0.3392 | 0.5441 |
| C8 | 208 | `e585d9a1` | 0.3504 | 0.5807 |
| C8 | 209 | `d8f494e5` | 0.3665 | 0.5807 |
| C8H | 603 | `91b50eaa` | 0.2946 | 0.5913 |
| C8H | 604 | `9aaf96db` | 0.3028 | 0.5991 |
| C8H | 605 | `af4bcec8` | 0.3021 | 0.5913 |

A C8 scenario issues 20 items per probe type, a tier M scenario's count; a
C8H scenario issues 10, as H's do.

The hybrid rerun's registrations C8X (`prereg/C8X.json`, revision 1,
`ff9a09d3`) and C8XH (`prereg/C8XH.json`, revision 1, `cf75e20a`) name C8
and C8H in `reference_runs` and carry their seeds, splits, and controls,
which `bun run prereg:validate` checks, so each scenario holds the same
items as the C8 or C8H scenario of its seed; only the manifest's
registration hash, and with it the `scenario_hash`, differs:

| Registration | Seed | `scenario_hash` | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|
| C8X | 204 | `d59758fb` | 0.3335 | 0.5807 |
| C8X | 206 | `226a9475` | 0.3427 | 0.5807 |
| C8X | 207 | `16d46eed` | 0.3392 | 0.5441 |
| C8X | 208 | `dcd82334` | 0.3504 | 0.5807 |
| C8X | 209 | `4c441c18` | 0.3665 | 0.5807 |
| C8XH | 603 | `3d55fd32` | 0.2946 | 0.5913 |
| C8XH | 604 | `5008191d` | 0.3028 | 0.5991 |
| C8XH | 605 | `16583e1a` | 0.3021 | 0.5913 |

## w2 focused run seeds

Qualifications W2S (`prereg/W2S.json`, revision 1, `c3a0a2df`, diagnosed
split, fresh seeds) and W2SH (`prereg/W2SH.json`, revision 1, `8802f2ac`,
held-out split) bind tier S and compile these scenarios under Titan, each
within the thresholds. Seeds 104 and 105 are the two lowest S seeds above
Q's 101, 102, and 103. Seed 610 is the lowest held-out seed that no
registration lists and no run used; H leaves it out because it refuses at
tier M placement, and it places at tier S. Seed 612 refuses at tier S: its
provider fault finds no session with two turns after every probe and
source. The rule read no outcome data: no run of any of these seeds existed
when it was applied.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| W2S | 104 | `d2e4b2d7` | 590 | 0.2739 | 0.5181 |
| W2S | 105 | `cc45464f` | 677 | 0.2809 | 0.5238 |
| W2SH | 610 | `2dc00e16` | 751 | 0.3198 | 0.5188 |

A W2S scenario issues 6 items per probe type, a tier S scenario's count,
over mini-redis, elysia, and their twins (50 sessions). A W2SH scenario
issues 3 over chi and chi-twin (25 sessions). A registration's hash covers
its `builds` section, so the `scenario_hash` changes when the registered
`eval/w2` commit moves, and the items stay the same.

Qualifications W2S2 (`prereg/W2S2.json`, revision 1, `c2621c57`, diagnosed
split, fresh seeds) and W2S2H (`prereg/W2S2H.json`, revision 1, `1023e9ad`,
held-out split) rerun the focused run on the `eval/w2b` build. Seeds 104,
105, and 610 are W2S's and W2SH's: their events, facts, and probes equal
the first run's, and their hashes differ with the registration. Seed 106 is
the lowest diagnosed S seed that no registration lists and no run used.
Seed 613 is the lowest held-out seed that no registration lists, no run
used, and tier S places: H lists 611, and 612 refuses as above. The rule
read no outcome data, and no run of seed 106 or 613 existed when it was
applied.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| W2S2 | 104 | `31428ea5` | 590 | 0.2739 | 0.5181 |
| W2S2 | 105 | `4db00b69` | 677 | 0.2809 | 0.5238 |
| W2S2 | 106 | `cef4972c` | 747 | 0.2680 | 0.4964 |
| W2S2H | 610 | `a36f753b` | 751 | 0.3198 | 0.5188 |
| W2S2H | 613 | `9adb4af5` | 323 | 0.3246 | 0.5368 |

The prompt-caching pilot PCH (`prereg/PCH.json`, revision 1, `979f64b1`,
held-out split) runs C8H's seed 605 with C8H's control, so its scenario
holds the same 1,983 events, facts, and probes as C8H's, and its hash
differs with the registration:

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| PCH | 605 | `57815a43` | 1983 | 0.3021 | 0.5913 |

Qualifications W3S (`prereg/W3S.json`, revision 1, `f1d08f08`, diagnosed
split, fresh seeds) and W3SH (`prereg/W3SH.json`, revision 1, `1d7d01b8`,
held-out split) retest the `eval/w3-all` build with prompt caching on.
Seeds 104, 106, and 613 are W2S2's and W2S2H's: their events, facts, and
probes equal the S rerun's, and their hashes differ with the registration.
Seed 107 is the lowest diagnosed S seed that no registration lists and no
run used. Seed 614 is the lowest held-out seed that no registration lists,
no run used, and tier S places: H lists 601 to 609 and 611, W2SH and W2S2H
list 610 and 613, and 612 refuses as above. The rule read no outcome data,
and no run of seed 107 or 614 existed when it was applied. W3P
(`prereg/W3P.json`, revision 1, `c982f5d4`) holds PCH's 1,983 events, facts,
and probes for seed 605.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| W3S | 104 | `af0ff4ca` | 590 | 0.2739 | 0.5181 |
| W3S | 106 | `1c6d5bae` | 747 | 0.2680 | 0.4964 |
| W3S | 107 | `04f6d8d9` | 711 | 0.2751 | 0.5014 |
| W3SH | 613 | `75dc520c` | 323 | 0.3246 | 0.5368 |
| W3SH | 614 | `465912ca` | 1182 | 0.2982 | 0.5426 |
| W3P | 605 | `b5b6a534` | 1983 | 0.3021 | 0.5913 |

Qualifications W4S (`prereg/W4S.json`, revision 1, `a1d70476`, diagnosed
split, fresh seeds) and W4SH (`prereg/W4SH.json`, revision 1, `f376dbfe`,
held-out split) retest the `eval/w4` build with prompt caching on. Seeds
104, 107, and 614 are W3S's and W3SH's: their events, facts, and probes
equal that retest's, and their hashes differ with the registration. Seed
108 is the lowest diagnosed S seed that no registration lists and no run
used. Seed 615 is the lowest held-out seed that no registration lists, no
run used, and tier S places. The rule read no outcome data, and no run of
seed 108 or 615 existed when it was applied. W4P (`prereg/W4P.json`,
revision 1, `fe96e65a`) holds W3P's 1,983 events, facts, and probes for
seed 605.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| W4S | 104 | `a47d9ffa` | 590 | 0.2739 | 0.5181 |
| W4S | 107 | `323a6df7` | 711 | 0.2751 | 0.5014 |
| W4S | 108 | `888b3cad` | 587 | 0.2763 | 0.5304 |
| W4SH | 614 | `7c6ced8d` | 1182 | 0.2982 | 0.5426 |
| W4SH | 615 | `be440cd2` | 414 | 0.3007 | 0.5548 |
| W4P | 605 | `b4e8c56e` | 1983 | 0.3021 | 0.5913 |

Qualifications W5S (`prereg/W5S.json`, revision 1, `deaa3f9c`, diagnosed
split, fresh seeds) and W5SH (`prereg/W5SH.json`, revision 1, `4a6b613a`,
held-out split) run the `eval/w9` build with prompt caching on. Seeds 104,
107, and 614 are W4S's and W4SH's: their events, facts, and probes equal
that retest's, and their hashes differ with the registration. Seed 109 is
the lowest diagnosed S seed that no registration lists and no run used.
Seed 617 is the lowest held-out seed that no registration lists, no run
used, and tier S places: W4SH lists 615, and 616 refuses at tier S for
612's reason. The rule read no outcome data, and no run of seed 109 or 617
existed when it was applied. W5P (`prereg/W5P.json`, revision 1,
`c475c1e0`) holds W4P's 1,983 events, facts, and probes for seed 605.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| W5S | 104 | `35fd9147` | 590 | 0.2739 | 0.5181 |
| W5S | 107 | `2fbf05c9` | 711 | 0.2751 | 0.5014 |
| W5S | 109 | `40b8d792` | 572 | 0.2747 | 0.5003 |
| W5SH | 614 | `dca781dc` | 1182 | 0.2982 | 0.5426 |
| W5SH | 617 | `82be10a9` | 557 | 0.2974 | 0.5583 |
| W5P | 605 | `3a337f7c` | 1983 | 0.3021 | 0.5913 |

Qualifications WM (`prereg/WM.json`, revision 1, `b7c829b9`, diagnosed
split, fresh seeds) and WMH (`prereg/WMH.json`, revision 1, `57cd0244`,
held-out split) run the `eval/wM` build at tier M with prompt caching on.
Seeds 213, 214, 215, and 216 are the four lowest diagnosed seeds above the
ones a revision of an M registration has listed (C8's revision 1 listed
204 to 212), and each compiles at tier M. Seeds 612 and 616 are the two
lowest held-out seeds that no registration lists, no run used, and tier M
places: 610 refuses at tier M placement, 613, 614, 615, and 617 are seeds
of S registrations, and 612 and 616 refuse at tier S alone. The rule read
no outcome data, and no run of any of the six seeds existed when it was
applied. A diagnosed scenario holds 300 sessions over four projects (120
for each main project and 30 for each twin) and 300 probes; a held-out
one holds 150 sessions over two projects and 150 probes. WMP
(`prereg/WMP.json`, revision 1, `52bfd1bd`) holds C8's 3,839 events,
facts, and probes for seed 204, and WMPH (`prereg/WMPH.json`, revision 1,
`b7102e9c`) holds W5P's 1,983 for seed 605; their hashes differ with the
registration. `bun scripts/scenario-span.ts` reports how scenario time
lies in each (`docs/time.md`): the campaign's six scenarios span 14.29 to
14.78 scenario days.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| WM | 213 | `a06f97f7` | 5040 | 0.3570 | 0.5807 |
| WM | 214 | `75b4fdc7` | 3321 | 0.3188 | 0.5807 |
| WM | 215 | `9c57e9e0` | 3346 | 0.3259 | 0.5807 |
| WM | 216 | `60e44d5b` | 6387 | 0.2688 | 0.5807 |
| WMH | 612 | `97b92d35` | 1924 | 0.2967 | 0.5913 |
| WMH | 616 | `60530f39` | 2410 | 0.3062 | 0.5913 |
| WMP | 204 | `5a05950b` | 3839 | 0.3335 | 0.5807 |
| WMPH | 605 | `abace4b6` | 1983 | 0.3021 | 0.5913 |

Qualifications RMS (`prereg/RMS.json`, diagnosed split, fresh seeds) and
RMSH (`prereg/RMSH.json`, held-out split) run a candidate build against
the `eval/w15` build at tier S with prompt caching on; RMM
(`prereg/RMM.json`) and RMMH (`prereg/RMMH.json`) run the same contrast at
tier M. Each seed is the lowest of its split that no
revision of a registration lists, no run used at any tier, and its tier
compiles. Diagnosed tier S: 110, 111, and 112, above the listed 101 to
109. Diagnosed tier M: 218, 220, 221, and 222; each of 201 to 216 is
listed or refuses at tier M, and 217 and 219 refuse at tier M placement.
Held-out: each of 601 to 617 is listed or used; tier S compiles 618 and
620 and refuses 619, so RMSH runs 618 and 620, and RMMH runs 619 and 621,
the two lowest that RMSH leaves and tier M compiles. The pilots RMP
(`prereg/RMP.json`) and RMPH (`prereg/RMPH.json`) run the next seed of
each split at tier M, 223 and 622. The rule read no outcome data, and no run of any of the thirteen
seeds existed when it was applied. A tier S diagnosed scenario holds 50
sessions and 90 probes, and a held-out one 25 sessions and 45 probes.
Revision 1 names no build, and the hashes in the scenario table are its
scenarios'. A campaign freezes the next revision of the registrations it
runs with a `builds` section that names its candidate build and `eval/w15`
(`docs/run-command.md`, Freezing a build revision); the revision changes
each scenario's hash and no other value of the scenario, and the freeze
adds one row per registration at the top of the revisions table, which
holds each revision's digest and scenario hashes. A registration that
names builds is bound again only for a new campaign
(`bind-builds.ts --new-campaign`); the current-build cell of that row names
the revision and build it replaces, whose runs measured the same seeds.

| Registration | Seed | `scenario_hash` | Events | Largest BM25 ratio | Largest cosine |
|---|---|---|---|---|---|
| RMS | 110 | `591f2709` | 1138 | 0.2858 | 0.5071 |
| RMS | 111 | `aac8324c` | 607 | 0.2752 | 0.5035 |
| RMS | 112 | `01a0af21` | 1207 | 0.2844 | 0.5488 |
| RMSH | 618 | `4c353759` | 312 | 0.2948 | 0.5648 |
| RMSH | 620 | `62fa8343` | 829 | 0.2993 | 0.5328 |
| RMM | 218 | `0873c144` | 3313 | 0.3088 | 0.5510 |
| RMM | 220 | `b4e4ce52` | 3442 | 0.3439 | 0.5807 |
| RMM | 221 | `c439e3af` | 6353 | 0.3341 | 0.5807 |
| RMM | 222 | `8f9b6741` | 4139 | 0.3080 | 0.5807 |
| RMMH | 619 | `c9499cc5` | 1651 | 0.3021 | 0.5913 |
| RMMH | 621 | `c34260bf` | 1573 | 0.2999 | 0.5913 |
| RMP | 223 | `4dc9e58b` | 3270 | 0.3345 | 0.5807 |
| RMPH | 622 | `81e19574` | 2169 | 0.3051 | 0.5913 |

| Registration | Revision | Digest | Current build | Reference build | Seed and `scenario_hash` |
|---|---|---|---|---|---|
| RMM | 2 | `8435eead` | `rsw-mem1/final` `7f06f66a8` | `eval/w15` | 218 `6389c1b6`, 220 `e130deb0`, 221 `97004453`, 222 `1c87b1cc` |
| RMMH | 2 | `5c270346` | `rsw-mem1/final` `7f06f66a8` | `eval/w15` | 619 `08c6ae73`, 621 `9297a8d6` |
| RMP | 3 | `50f318e9` | `rsw-mem1/final` `7f06f66a8` new campaign over revision 2 (rsw-mem1/half 30f4425ec2f11e63ca5257256a860758e3712940) | `eval/w15` | 223 `6a11fed1` |
| RMPH | 3 | `13ff63ef` | `rsw-mem1/final` `7f06f66a8` new campaign over revision 2 (rsw-mem1/half 30f4425ec2f11e63ca5257256a860758e3712940) | `eval/w15` | 622 `b2de4ed8` |
| RMS | 3 | `59644b7a` | `rsw-mem1/final` `7f06f66a8` new campaign over revision 2 (rsw-mem1/half 30f4425ec2f11e63ca5257256a860758e3712940) | `eval/w15` | 110 `2eb2be7f`, 111 `39d03f2b`, 112 `8e706b6f` |
| RMSH | 3 | `03a93e62` | `rsw-mem1/final` `7f06f66a8` new campaign over revision 2 (rsw-mem1/half 30f4425ec2f11e63ca5257256a860758e3712940) | `eval/w15` | 618 `a6122014`, 620 `f4eedda0` |
| RMS | 2 | `5b460e35` | `rsw-mem1/half` `30f4425ec` | `eval/w15` | 110 `a5bd9baa`, 111 `35200e9c`, 112 `bbbac7ae` |
| RMSH | 2 | `7e3ade5c` | `rsw-mem1/half` `30f4425ec` | `eval/w15` | 618 `fd51c48a`, 620 `5f4033cb` |
| RMP | 2 | `92173af0` | `rsw-mem1/half` `30f4425ec` | `eval/w15` | 223 `bfb8ff62` |
| RMPH | 2 | `390cf187` | `rsw-mem1/half` `30f4425ec` | `eval/w15` | 622 `5242cbd6` |
| RMS | 1 | `2efb560c` | none | none | 110 `591f2709`, 111 `aac8324c`, 112 `01a0af21` |
| RMSH | 1 | `0c4592c7` | none | none | 618 `4c353759`, 620 `62fa8343` |
| RMM | 1 | `545d1faa` | none | none | 218 `0873c144`, 220 `b4e4ce52`, 221 `c439e3af`, 222 `8f9b6741` |
| RMMH | 1 | `7e45cf5d` | none | none | 619 `c9499cc5`, 621 `c34260bf` |
| RMP | 1 | `25eb927c` | none | none | 223 `4dc9e58b` |
| RMPH | 1 | `3a4c542c` | none | none | 622 `81e19574` |

## Known limits

- A revised decision (P3) asks its task again in the workspace the agent
  already changed, since the new value is the change it asks for. Every other
  repeated line asks a variant task (below), so an agent that reports the
  earlier work as already done has met a different request; a line that
  repeats past its template's variants asks the text again behind a framing,
  which the L and XL tiers reach for P4 and P10.

- SWE-chat's per-prompt intent labels are gated, so sessions carry no intent
  kind.
- Filler pastes still come from the OpenHands tool-output samples, which are
  Python runs; no probe depends on them.
- The exposure proof covers delivery: a source turn was sent and its commit
  landed. Whether the agent ran the check script is run evidence: the P12
  grader reads it from the arm's tool ledger and excludes a tool-result item
  whose check never ran (`docs/grading.md`).
- At the current pre-registration sizes, an S scenario holds about 50 sessions
  and 500 user turns per arm. That is larger than the two-hour S wall budget
  admits, and M8 resizes S through a pre-registration revision.
