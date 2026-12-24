# Run command

`scripts/run-tier.ts` runs one tier and seed against Pi or OpenCode through
the capture proxy, the clock, the scheduler, and the arm drivers
(`docs/hosts.md`). `src/run/run.ts` wires them together.

```sh
PATH=<opencode release>/node_modules/.bin:$PATH \
bun scripts/run-tier.ts --tier S --seed 101 --out runs/S-101-pi \
    [--host pi|opencode] [--arms host,eidnara] [--events N] \
    [--faults episodes.json] [--context-limit N] [--models a,b] \
    [--tapes tape.jsonl,...] [--qualification Q] [--wall-budget-ms N] \
    [--sim-upgrade <commit>]
```

The v1 harness closure resolves `opencode` through a shell, and that shell
sees the `PATH` the harness started with, so the run refuses to start
unless the pinned OpenCode release's `node_modules/.bin` is on `PATH` and is
the first entry there that holds an `opencode`.

`--arms` keeps the listed arms of the seed's pre-registered order, plus
any A/A control label such as `host~aa` (`docs/user-sim.md`), and
`--events N` runs the first N scenario events. `--faults` replaces the
scenario's fault schedule, `--context-limit` sets the model window the host
sees (200,000 by default), and `--models` lists the models `model_switch`
cycles through (`agent_model` by default). `--tapes` names earlier runs'
user-sim tapes to replay replies from (`docs/user-sim.md`), `--side-model`
sets Eidnara's side-call model for a model-factor run, and `--user-sim-model`
replaces the pre-registered user-sim model for a variant run. The manifest
records every one of these values, and a digest of each tape and the
pairing log beside it (`tape_sha256`).

`--wall-budget-ms N` replaces the tier's `liveness_bounds.tier_wall_budget_ms`
as this invocation's wall budget, so a run of the whole scenario, whose turns
outlast the budget a tier campaign's capped prefix is planned for, ends in one
invocation instead of stopping mid-turn and resuming. The manifest records it
as `wall_budget_ms` (null for the tier's budget); a resume without the flag
reads it from the manifest before its preflight and runs under it, and a
resume naming another value is refused. `scripts/tier.ts`
runs every campaign run under the registered budget, and the tier report's
SIM-L03 check reads the tier's.

`--sim-upgrade <commit>` lets a resume take up a run under a newer
eidnara-sim commit, for a change that is harness recovery only. The value must
name the commit this checkout runs. The resume is refused unless the run's
latest revision (the last entry of the manifest's `sim_revisions`, or
`sim_commit` when there is none) and this one are clean checkouts, this commit
descends from it, and no path in `MEASUREMENT_PATHS` (`src/run/run.ts`: the
pre-registration and its schema, the scenario compiler and corpus, the
user-sim, the seeded generator, the oracle note, the host driver, arm
profiles, workspace snapshots, and store checks, call classification, records,
and fault injection, the clock, its injection, and the interposer's patch
under `vendor/patches`, and the resource sampler)
differs between them; every link of a recorded `sim_revisions` chain is
checked again on each resume, since the field lies outside the execution
digest, and a checkout back at an earlier revision counts as a move; every
`Preflight` entry names the sim commit and working-tree digest its invocation
ran, and a resume refuses a manifest whose latest revision is not the one the
journal's last such entry names, except the state a kill leaves between the
two writes: the journal names the entry's `from_commit` and this checkout runs
the entry itself. The new `sim_revisions` entry is written only after the
journal checks pass, just before this invocation's `Preflight`; every other pinned input is compared as on any resume.
Once every check passes, the manifest gains a `sim_revisions` entry (`commit`,
`worktree`, `from_commit`, the arms without `EndArm`, `accepted_wall_ms`), and
each `Preflight` entry keeps binding the same execution digest, which leaves
`sim_revisions` out. `sim_commit` keeps naming the revision that started the
run. Without the flag, a changed revision is refused as before, with a hint
when the revision is the only changed input. Graders run after `EndRun` over
the recorded artefacts and each grade records its grader digest, so a grader
change is outside this check: `grade-run` grades every run of a campaign with
the grader it runs.

`--qualification Q` runs under the qualification registration
`prereg/Q.json` (`sim-qualification/v1`, `src/prereg/qualification.ts`)
instead of the tier's arm order. The registration binds one tier's
pre-registration by hash and lists its own seeds, hosts, arms with one order
per seed, descriptive contrasts between arms that differ in delivery mode or
search route,
and the control items it adds to the scenario (`docs/scenario.md`). It may
also carry these optional sections and fields:

- `aa_controls` (`seeds`, `pairs`): whole-scenario A/A controls. On each
  listed seed, each `[arm, arm]` pair runs `<arm>~aa` right after its arm,
  over the same events as the rest of the run, so `aa-report` reads it on
  its whole-scenario path, where realised user-sim rates must sit inside
  their bands.
- `holdout` (`seeds`, `arms`, `order_by_seed`, `pooled: false`):
  exploratory seeds outside `seeds`, which need not be tier seeds, run over
  `arms` in their own order. A hold-out
  run is reported on its own and never pooled into the registered
  contrasts or the ranking gate.
- `ranking_gate` (`order`, `items`): the qualification's delivery-mode gate.
  The pooled pass rates of `order` (oracle context, automatic delivery, no
  delivery) hold from first to last on the positive sourced probes only:
  P1, P3, P4 on its `in` side, P6 items that expect `resume`, P8, P12, and
  P13 (`RANKING_GATE_ITEMS`). Avoid, abstain, and should-not-apply items
  (P2, P5, P9, P10, P11, P8-twin, a P4 `out` item, a P6
  `clarify` item) are outside the gate: their right answer withholds or
  leaves out what a source says, and the oracle note quotes it, so the
  oracle arm sits below the host there by design. The apply graders stay
  strict: a clarifying question on an apply item fails it. P1 is the one
  apply probe with a deferred outcome: a P1 turn that its product reading
  fails, that changed no code file, and that replied is excluded as
  `deferred` and stays out of the gate's rates; a turn the reading passes
  stays a pass (`docs/grading.md`, Grading revision 15).

- `no_source_control`: the run arm that serves as the memory-free control.
  It must be a run arm whose delivery mode is `none`: it meets the same
  scripted conveyances, commits, and probes as every arm, in its own
  workspace, and receives no memory between sessions. An item's base rate is
  that arm's pass rate on the same scripted item.
- `corpus`: the corpus split its scenarios compile from, `diagnosed` (the
  default) or `held-out` (`corpus/repos.json`, `docs/corpus.md`). A
  held-out registration's seeds lie outside the tier's seeds, since the tier
  seeds compile from the diagnosed split.
- `fresh_seeds: true`: a diagnosed registration whose seeds all lie outside
  the tier's seeds. They compile from the diagnosed split at the tier's
  per-scenario item count (the tier's items divided over its own seeds and
  hosts), so a campaign can add seeds no diagnosis read without changing
  the tier's scenarios. A held-out registration cannot set it.
- `replicates` (`seeds`, `arms`): run-level A/A replicates. On each listed
  seed, each listed arm runs a second time as its own run directory (the
  same `run-tier` command with another `--out`), launched together with the
  first, so the pair measures run-to-run variance inside one time window
  (NOISE.md). The seeds must be registered seeds and the arms run arms.
- `builds` (`current`, `reference`, `contrasts`): the two audited Eidnara
  builds the registration compares, each named by its `label` and full
  `commit` in `AUDITED_BUILDS` (`docs/hosts.md`). Every run arm with a daemon
  runs on `current`. Each `contrasts` pair is `[treatment, reference]`: a
  run arm on `current` against a run arm on `reference`, which runs as its own
  run directory over the same seed, so both sides meet the same scenario
  under one registration hash. The builds differ, so a pair may name one
  arm twice (`["eidnara", "eidnara"]`); `contrasts` itself still pairs arms
  that differ in delivery mode, search route, or reviewer switch. A run under such a
  registration binds one of the two builds: `current` for any registered
  arm, or `reference` for the reference arms of `builds.contrasts` alone.
  `run-tier` refuses any other bound build, and a non-reference arm on the
  reference build, before it starts a daemon. A host-only run starts no
  daemon and binds no build. The manifest's `eidnara_build` says which
  side a run is.
- `analysis` (`unit`, `reference`, `harm_probes`, `budget_usd`,
  `cost_per_arm_seed_usd`): the analysis plan, fixed before any measured
  run. `unit` is `run` (one arm on one seed); `reference` names an earlier
  campaign compared at the `seed` level; `harm_probes` lists the probe types
  (P1 to P14, P8-twin) that must not regress; `budget_usd` holds the
  expected spend range, `low` at most `high`; `cost_per_arm_seed_usd` holds
  one expected cost per run arm.
- `prompt_caching`: `on` or `off`, the prompt-caching condition of every
  arm; a registration that names none runs `off`. Under `on` the run makes
  Pi place its Bedrock cache points for the measured model, stops an arm
  with a host caller's request that carries none (at the end of the
  session that shows it, and again before `EndArm`), records the cache gap
  of each call a host under test makes, and prices its calls at the `v2`
  table, or at the `v3` table with a registered side model that table
  lists (`docs/hosts.md`, Prompt
  caching; `docs/report.md`, Cost). A caching-on run names only models its
  table holds rates for, so it refuses a `--models` entry or a
  `--side-model` other than Claude Opus 5.5 or 5.6 through the global inference
  profile, the models of the default rates, or a registered side model with
  rates of its own in `v3`. The
  field is part of the registration's hash.
  Every registration through W2S2H names none, so its hash, its requests,
  and its prices are what they were.
- `side_models` (`memory_reviewer_stage1`): the models the registration's
  runs call beside the agent model and `--side-model`, by role. The one
  role is `memory_reviewer_stage1`, the model that decides stage 1 of the
  daemon's memory reviewer; its value is a bare Bedrock model id
  (`global.anthropic.claude-haiku-5-5`, without a provider prefix). The run
  records the section in its manifest (`side_models`, null without one; a
  resume compares it) and hands the stage-1 model to every arm's host stack
  (`reviewerStage1Model`, which an arm with the reviewer writes into its
  Eidnara configuration, `docs/hosts.md`). Under
  `prompt_caching: "on"` the model must have rates in the table the run
  records: `global.anthropic.claude-haiku-5-5` selects the `v3` table,
  which prices each call at its model's rates, and Claude Opus 5.5 or 5.6 through
  the global inference profile keeps `v2`; the validator refuses any other
  id, an unknown role, and an id that is empty or carries a provider
  prefix. Under `off` the `v1` table holds one set of rates for every
  model. The section is part of the registration's hash when present.
  W5S, W5SH, W5P, WM, WMH, WMP, and WMPH name
  `global.anthropic.claude-haiku-5-5`, the stage-1 model of their
  `eidnara-reviewer` arm. Every registration through W4P
  names none, so its hash, its model list, and its price table are what
  they were.
- `search_fallback` (`max_degraded_share`): the bound on a fused-route
  arm's degraded search answers, a canonical decimal in (0, 1), read from
  its digits. A legacy-scan
  answer whose fallback note names a transient reason (`snapshot_changed`,
  `no_lane`) counts as a degraded answer in the arm's `capabilities.json`;
  the arm is refused when the degraded share of its answered searches
  exceeds the bound, or when a fallback names any other reason
  (`docs/hosts.md`, arm capability check). The registration must run an arm that
  declares the fused route, on Pi alone, since the check counts the search
  results in Pi's transcripts, and the field is part of its hash. The share
  is compared with the bound in whole numbers, at the bound's registered
  digits. Every
  registration names none: each hash through W4P stands, each fused arm of
  those registrations is refused for any legacy-scan answer, as it ran, and
  W5S, W5SH, W5P, WM, WMH, WMP, and WMPH run arms of the legacy-scan route
  alone. The rate
  behind a bound of `0.1`: the fused arms of the W2S2, W3S, and W4S
  campaigns (15 runs with their held-out seeds) returned 536 answered
  `eidnara_search` results, 17 to 59 a run, 1 of them a transient fallback
  (`no_lane`, 1 of 43 answers in its run, 2.3%; 0.19% pooled, and 14 runs
  held none). The smallest of those runs holds 17 answers, where one
  fallback is 5.9%, so `0.1` admits one transient fallback in every run of
  that size and refuses a second one in a run of fewer than 20 answers.

Revision 2 registers whole-scenario A/A controls `host~aa` and `eidnara~aa`
on seed 102, hold-out seed 103 over `eidnara` then `host`, and the ranking
gate over `host-oracle`, `eidnara`, `host`. Revision 3 (`e8c1f508`) names
`host` as the no-source control, in place of the P1 control items of
generator `sim-scenario/v5`. Those asked the P1 task in the same workspace
before the rule was conveyed, and agent edits persist across sessions, so on
every arm the agent had done the P1 task before its P1 probe. Revision 4
re-pins the S digest after tier revision 8, which registers the deferred
outcome for P2, P5, and P11 (`docs/grading.md`, Rule revision 8). Revision 5
re-pins it after tier revision 9, which makes pushback inside a P14 window
reactive (`docs/user-sim.md`).

`--qualification C8` runs the c8 comparison's diagnosed registration
`prereg/C8.json` (revision 2): tier M, `fresh_seeds`, seeds 204, 206, 207,
208, and 209 on Pi (205, 210, and 211 refuse at placement: a probe turn
finds no session), arms `host`, `eidnara`, `eidnara-hybrid`, and
`eidnara-search` with one order per seed, contrasts `eidnara` vs `host`,
`eidnara-hybrid` vs `eidnara`, and `eidnara` vs `eidnara-search`, the
`wrong-project-lookup` control, `host` as the no-source control, replicates
of `host` and `eidnara` on 204 and 206, and the analysis plan (run unit, c7
at the seed level, harm probes P2, P5, P9, P10, P11, and P8-twin, budget
$94k to $204k, and c7's spend per arm-seed). `--qualification C8H`
(`prereg/C8H.json`, revision 2) runs the same arms, contrasts, controls,
and plan over H's held-out seeds 603, 604, and 605 with no replicates; its
runs report apart from C8's and are never pooled with them. Revision 2 of
both registrations fits the campaign to the budget before any measured run:
at c7's spend per arm-seed, revision 1's 44 runs (seeds 204 to 212 and 603
to 606) come to about $242k, over the $204k spend cap, so revision 2 drops
C8 seed 212 and C8H seed 606 and keeps 36 runs (about $198k). The choice
used no outcome data; no measured run existed when it was made.

`--qualification C8X` (`prereg/C8X.json`, revision 1) and
`--qualification C8XH` (`prereg/C8XH.json`, revision 1) rerun the c8
comparison's `eidnara-hybrid` arm alone, C8X over C8's fresh diagnosed seeds
204, 206, 207, 208, and 209 and C8XH over C8H's held-out seeds 603, 604, and
605, with C8's `wrong-project-lookup` control, so each scenario compiles to
the same items as C8's or C8H's (only the manifest's registration hash
differs). The c8 hybrid runs are invalid: Eidnara defect I3 withheld
automatic project memory on the production route for the life of each
store once a search-projection rebuild outlived its deadline. The rerun
builds from `eval/c8h` (Eidnara #1208 on `eval/c8`). The seeds, arm, and
analysis were decided before any rerun outcome existed. A one-arm
registration names its contrasts in `reference_runs`: C8X pairs
`eidnara-hybrid` with C8's `eidnara` runs and C8XH with C8H's, seed by
seed, and `analysis.reference` is c8 at the seed level. The validator
refuses a `reference_runs` whose registration differs in tier, split,
fresh-seed flag, seeds, or controls, or lacks the reference arm, so the
rerun's seeds are the reference registration's seeds and are never an
independent seed selection. C8XH reports apart from C8X and is never
pooled with it. The budget is the c8 campaign's remaining $46k (low bound
eight arm-seeds at c7's cheapest `eidnara` spend, $3,932), at c7's
$5,489 per `eidnara-hybrid` arm-seed.

`--qualification W2S` (`prereg/W2S.json`, revision 1) and
`--qualification W2SH` (`prereg/W2SH.json`, revision 1) run the focused
re-evaluation of the w2 Eidnara rework on whole tier S scenarios, Pi only:
W2S over the fresh diagnosed seeds 104 and 105, W2SH over the held-out seed
610 (chi and chi-twin), which reports apart and is never pooled with W2S.
No earlier campaign ran these seeds (`docs/scenario.md`). Both run `host`,
`eidnara`, and `eidnara-hybrid`, with contrasts `eidnara` vs `host`,
`eidnara-hybrid` vs `eidnara`, and `eidnara-hybrid` vs `host`, the
`wrong-project-lookup` control, and `host` as the no-source control. Their
`builds` section names `eval/w2` as the current build and `eval/c8`
(`8e6265d2c`) as the reference, with build contrasts `eidnara` on
`eval/w2` against `eidnara` on `eval/c8`, and `eidnara-hybrid` on `eval/w2`
against the same reference. Each seed is four runs launched together:
`host`, `eidnara`, and `eidnara-hybrid` under the current build's config,
and `eidnara` under the reference build's config (a campaign run's
`config`). The analysis plan is the run unit, c8 at the seed level, and the
harm probes P2, P5, P9, P10, P11, and P8-twin. The budget is $4k to $12k
for W2S's eight runs and $2k to $6k for W2SH's four, from c7's S spend per
event ($1.15 to $1.65) over 590, 677, and 751 events.

`--qualification W2S2` (`prereg/W2S2.json`, revision 1) and
`--qualification W2S2H` (`prereg/W2S2H.json`, revision 1) rerun that
re-evaluation on the `eval/w2b` build with the same arms, contrasts,
controls, reference build, and build contrasts. W2S2 runs W2S's seeds 104
and 105 again and adds the diagnosed seed 106; W2S2H runs W2SH's seed 610
again and adds the held-out seed 613, and reports apart from W2S2. No
campaign ran seeds 106 and 613 before (`docs/scenario.md`). Every arm of
the rerun, `host` and the reference arm included, runs again at the
rerun's sim revision, since the recorder and the probe rule guard changed
after the first run. Each seed is four runs launched together, as for W2S.
The budget is $7k to $16k for W2S2's twelve runs and $3k to $8k for
W2S2H's eight, from the first focused run's $1.09 to $1.30 per event over
590, 677, 747, 751, and 323 events.

`--qualification W3S` (`prereg/W3S.json`, revision 1) and
`--qualification W3SH` (`prereg/W3SH.json`, revision 1) retest the
`eval/w3-all` build against the `eval/w2b` build with
`prompt_caching: "on"`, tier S on Pi, with W2S2's arms, contrasts, control,
no-source control, and harm probes. The build contrasts are `eidnara` and
`eidnara-hybrid` on `eval/w3-all` against `eidnara` on `eval/w2b`. W3S runs
W2S2's diagnosed seeds 104 and 106 again and adds seed 107; W3SH runs
W2S2H's held-out seed 613 again and adds seed 614, and reports apart from
W3S. No campaign ran seeds 107 and 614 before (`docs/scenario.md`). Every
arm runs at the retest's sim revision under the caching condition and
grading revisions 10 to 14, `host` and the reference arm included. Each seed
is four runs launched together: `host`, `eidnara`, and `eidnara-hybrid` on
the current build and `eidnara` on the reference build through its own
`config`. The budget is $2k to $5k for W3S's twelve runs and $1.5k to $4k
for W3SH's eight at the `v2` table, from the uncached $1.17 per event of
the S rerun over 590, 747, 711, 323, and 1,182 events and the caching
pilot's recorded cost at 13% to 26% of its uncached cost.

`--qualification W3P` (`prereg/W3P.json`, revision 1) is the retest's
pilot: PCH's scenario (tier M, held-out seed 605, C8H's control) with the
retest's three arms, its build contrasts, and `prompt_caching: "on"`. It
checks capability and caching evidence on both builds over a prefix of the
scenario before the retest starts.

`--qualification W4S` (`prereg/W4S.json`, revision 1) and
`--qualification W4SH` (`prereg/W4SH.json`, revision 1) retest the
`eval/w4` build against the `eval/w2b` build with `prompt_caching: "on"`,
tier S on Pi, with W3S's arms, contrasts, control, no-source control, harm
probes, and build contrasts (`eidnara` and `eidnara-hybrid` on `eval/w4`
against `eidnara` on `eval/w2b`). W4S runs W3S's diagnosed seeds 104 and
107 again and adds seed 108; W4SH runs W3SH's held-out seed 614 again and
adds seed 615, and reports apart from W4S. No campaign ran seeds 108 and
615 before (`docs/scenario.md`). Every arm runs at the retest's sim
revision under the caching condition and grading revisions 10 to 14, `host`
and the reference arm included, and each seed is four runs launched
together as for W3S. The budget is $2k to $5k for W4S's twelve runs and
$1.5k to $4k for W4SH's eight at the `v2` table, from the recorded $0.20 per
event of the W3 retest over 590, 711, 587, 1,182, and 414 events.

`--qualification W4P` (`prereg/W4P.json`, revision 1) is that retest's
pilot: W3P's scenario and arms with W4S's build contrasts.

`--qualification W5S` (`prereg/W5S.json`, revision 1) and
`--qualification W5SH` (`prereg/W5SH.json`, revision 1) run the `eval/w9`
build (`4c293f183`) against the main commit `main-ea12bff2a` with
`prompt_caching: "on"`, tier S on Pi, with W4S's control, no-source
control, and harm probes. The arms are `host`, `eidnara`, and
`eidnara-reviewer`, with contrasts `eidnara` vs `host`, `eidnara-reviewer`
vs `eidnara`, and `eidnara-reviewer` vs `host`, and the build contrast is
`eidnara` on `eval/w9` against `eidnara` on `main-ea12bff2a`. Both name
`global.anthropic.claude-haiku-5-5` as
`side_models.memory_reviewer_stage1`, the stage-1 model the reviewer arm
writes into its configuration. W5S runs W4S's diagnosed seeds 104 and 107
again and adds seed 109; W5SH runs W4SH's held-out seed 614 again and adds
seed 617, and reports apart from W5S. No campaign ran seeds 109 and 617
before (`docs/scenario.md`). Every arm runs at the campaign's sim revision
under the caching condition and grading revisions 10 to 15, `host` and the
reference arm included. Each seed is four runs launched together: `host`,
`eidnara`, and `eidnara-reviewer` on `eval/w9`, and `eidnara` on
`main-ea12bff2a` through its own `config`. The budget is $2k to $5k for
W5S's twelve runs and $1.5k to $4k for W5SH's eight at the `v3` table, from
the recorded $0.19 per event of the W4 retest over 590, 711, 572, 1,182,
and 557 events.

`--qualification W5P` (`prereg/W5P.json`, revision 1) is that campaign's
pilot: W4P's scenario (tier M, held-out seed 605, C8H's control) with
W5S's arms, contrasts, build contrast, and side model.

`--qualification WM` (`prereg/WM.json`, revision 1) and
`--qualification WMH` (`prereg/WMH.json`, revision 1) run the `eval/wM`
build (`26fa24760`) against the `eval/w2b` build (`ae1b673b7`) at tier M
on Pi with `prompt_caching: "on"`, with W5S's arms (`host`, `eidnara`,
`eidnara-reviewer`, all on the plain search route), its three contrasts,
its control, its no-source control, and its harm probes. The build
contrast is `eidnara` on `eval/wM` against `eidnara` on `eval/w2b`, the
base build of the W3 and W4 retests: a build without the lifetime classes,
the current-work element, the closing sentence, the named files, and the
reviewer, whose capture and daemon-run calls carry Pi's two cache points.
Both name `global.anthropic.claude-haiku-5-5` as
`side_models.memory_reviewer_stage1`. WM runs the fresh diagnosed seeds
213, 214, 215, and 216 and registers `replicates` of `eidnara` on 213 and
214: a second `eidnara` run on `eval/wM` for each of those seeds, in its
own run directory, launched with the seed's other runs. WMH runs the
held-out seeds 612 and 616 and reports apart from WM. No campaign ran any
of the six seeds before (`docs/scenario.md`). Every arm runs at the
campaign's sim revision under the caching condition and grading revisions
10 to 16, `host` and the reference arm included; each run's finalize steps
end with `grade-reviewer` (Campaign supervisor, below). A seed is four
runs launched together, or five on a replicate seed: `host`, `eidnara`,
and `eidnara-reviewer` on `eval/wM`, and `eidnara` on `eval/w2b` through
its own `config`. The budget is $12k to $45k for WM's eighteen runs, at
$700, $1,300, and $1,500 an arm and seed for `host`, `eidnara`, and
`eidnara-reviewer`, and $3k to $12k for WMH's eight, at $350, $650, and
$750, at the `v3` table.

`--qualification WMP` (`prereg/WMP.json`, revision 1) and
`--qualification WMPH` (`prereg/WMPH.json`, revision 1) are that
campaign's pilots, each WM's arms, contrasts, build contrast, and side
model over one seed: WMP the diagnosed c8 seed 204 (`fresh_seeds`, C8's
events for the seed), and WMPH the held-out seed 605 (W5P's events).

`--qualification RMS` (`prereg/RMS.json`) and
`--qualification RMSH` (`prereg/RMSH.json`) run a candidate
build against the `eval/w15` build (`5820ee202`) at tier S on Pi with
`prompt_caching: "on"`, with the arms `host` and `eidnara` on the plain
search route, the contrast `eidnara` against `host`, W5S's control, its
no-source control, and its harm probes. They name no side model. Revision
1 names no build, since a campaign's candidate commit exists only when
the campaign starts. Under a revision that names no build, a run of these
six registrations with a daemon arm is refused (`buildRefusal` in
`src/prereg/qualification.ts`), while a `host` run and scenario
compilation are admitted. Before a campaign's first measured run, the next
revision of each registration it runs is frozen with a `builds` section
(Freezing a build revision, below): `current` is the candidate,
`reference` is `eval/w15`, and the one contrast is `eidnara` on the
candidate against `eidnara` on `eval/w15`. A seed is three runs launched
together: `host`, which binds no build, `eidnara` on `eval/w15`, and
`eidnara` on the candidate; each `eidnara` run binds the registered build
whose commit is the `HEAD` of the build clone that the run's own `config`
names (Campaign supervisor, below), the run's manifest records it, and a
run whose build clone is at any other commit is refused, a clone with the
same audited sources included. The `host` run takes the `config` of the `eval/w15` runs, so
its manifest records the `eval/w15` checkout and binaries. Each run holds
one arm, so `grade-run` skips its P7 items (`docs/grading.md`), and
`scripts/p7-pair.ts`, which requires the execution identities of its two
runs to match, can pair the `host` run with the `eidnara` run on
`eval/w15` alone. Every `eidnara` run on the candidate, the RMM
replicates and the pilots' runs among them, leaves P7 ungraded, and a
report leaves its P7 coverage open. The registrations' contrasts and harm
probes read no P7. RMS runs the fresh
diagnosed seeds 110, 111, and 112; RMSH runs the held-out seeds 618 and
620 and reports apart from RMS. `--qualification RMM`
(`prereg/RMM.json`) and `--qualification RMMH`
(`prereg/RMMH.json`) are the same registration at tier M. RMM
runs the fresh diagnosed seeds 218, 220, 221, and 222 and registers
`replicates` of `eidnara` on 218 and 220: a second `eidnara` run of each
build for each of those seeds, in its own run directory, launched with
the seed's other runs. RMMH runs the held-out seeds 619 and 621. No
campaign ran any of the eleven seeds before (`docs/scenario.md`). Every
run's finalize steps end with `grade-reviewer`; `scripts/p7-pair.ts`
runs by hand on two finished runs. The run counts and budgets hold one
`host` run per seed. The budget is $900 to
$2,600 for RMS's nine runs, $500 to $1,600 for RMSH's six, $11k to $32k
for RMM's sixteen, and $1.5k to $6k for RMMH's six, at the `v2` table.

`--qualification RMP` (`prereg/RMP.json`) and
`--qualification RMPH` (`prereg/RMPH.json`) are that
campaign's pilots at tier M, each with RMM's arms, contrast, and controls
over one fresh seed: RMP the diagnosed seed 223, and RMPH the held-out
seed 622.

Freezing a build revision. A registration's file holds one revision, and
git holds the earlier ones. For a campaign with the candidate commit `C`:

1. `C` enters `AUDITED_BUILDS` (`src/hosts/profiles.ts`) under its own
   label, with the variant table that `bun scripts/audit-eidnara.ts
   <build clone> C eval/w15` shows to hold at `C` (verdict `unchanged` or
   `reread`; `broken` asks for a table of its own).
2. `bun scripts/bind-builds.ts <candidate label> eval/w15 <registration>...`
   writes the next revision of each named registration: `revision` plus
   one and the `builds` section, every other value as registered
   (`bindBuilds` in `src/prereg/qualification.ts`). The script validates
   every revision before it writes the first file and prints each new
   digest; a build outside `AUDITED_BUILDS` is refused. A registration that
   names builds already is refused too. `--new-campaign` binds it again for
   a campaign with another candidate; its output line then names the
   revision and the build it replaces, and the registration's row in the
   revisions table carries that text, so the table shows that the earlier
   revision's runs measured the registration's seeds.
3. A scenario's manifest carries its registration's digest, so each
   scenario of the registration is compiled again and gets a new
   `scenario_hash`; the revisions table of `docs/scenario.md` records each
   revision's digest and hashes.
4. The commit that holds steps 1 to 3 is the sim revision every run of
   the campaign pins. A run binds the registration by digest, so a run
   started under an earlier revision is read from the commit that holds
   that revision.

The test `the rsw-mem1 registrations keep their registered content at
every revision` holds each registration to its revision 1 content apart
from `revision` and `builds`. One part of the freeze rests on the
campaign's procedure: a registration names seeds and arms, and the
campaign's plan file names the run directory of each run, so the plan is
the record of which runs of a seed a report reads.

`--qualification PCH` (`prereg/PCH.json`, revision 1) is the prompt-caching
pilot: tier M on Pi over C8H's held-out seed 605 with `host` and `eidnara`
(host first), the contrast `eidnara` vs `host`, C8H's
`wrong-project-lookup` control, `host` as the no-source control, and
`prompt_caching: "on"`. The scenario holds C8H's items for the seed
(`docs/scenario.md`). It names no `builds` section, so a run binds the
audited build its clone holds.

`--qualification H` runs the held-out registration `prereg/H.json`
(revision 2, which re-pins the M digest after tier revision 9). It binds tier M, selects the `held-out` corpus split, runs
`host` and `eidnara` on both hosts over seeds 601 to 609 and 611, with the
arm order alternating by seed, adds the `wrong-project-lookup` control, and
names `host` as the no-source control. Its runs report apart from the tier's
diagnosed seeds (`docs/scenario.md`, Held-out corpus).

The validator (`bun run prereg:validate`) refuses a stale tier digest, a seed
outside the tier's seeds for a diagnosed registration or inside them for a
held-out one, a host the tier does not run, an arm without a profile or with a capability
gap, an arm that runs the memory reviewer (`eidnara-reviewer`) in a
registration that names no `side_models.memory_reviewer_stage1`, an order
that is not a permutation of the run arms, and a contrast
between arms of one delivery mode, one search route, and one reviewer
switch; an A/A seed outside `seeds` or a pair
that is not one run arm twice; a fresh-seed registration with a tier seed,
or one over the held-out split; a replicate seed outside `seeds` or a
replicate arm outside the run arms; an analysis plan whose budget's `low`
exceeds its `high` or whose costs do not name each run arm once; a hold-out seed inside `seeds` (or, for a held-out registration, inside the tier's seeds), a hold-out arm
outside the run arms, or a hold-out order that does not permute
`holdout.arms`; and a ranking gate whose order is not one run arm per mode in
that order or whose items differ from `RANKING_GATE_ITEMS`; and a
no-source control that is not a run arm or delivers memory; and a `builds`
section whose `current` or `reference` is not an `AUDITED_BUILDS` entry under
its own label, whose two builds are one commit, or whose contrast names a
side outside the run arms, an arm without a daemon, or a reference arm
whose daemon variant the reference build does not provide; a run arm is
read against the registration's `current` build. The run refuses
a qualification over another tier, a seed or host it does not list, a build
clone bound outside its `builds` section, an arm
outside the seed's order, and an A/A control label the seed does not
register; the tier pre-registration still supplies the liveness bounds,
user-sim, and grading rules. The manifest records
`qualification` (`{id, sha256}`, or `null` for a tier run), the scenario
manifest records `qualification_sha256`. A resume compares both;
`grade-run`, `pairing-check`, and `oracle-run` require the scenario's digest
to equal the manifest's (none for a tier run), the registration to still
hash to it, the host and seed (registered or hold-out) to be ones it lists,
and the order to be a subsequence of the seed's registered order, each A/A
control right after its arm. `scripts/report.ts` refuses a
qualification run, since the tier report reads the tier's gates and the
qualification registers descriptive contrasts. Each tape must come from a finished
run (its journal holds `EndRun`) of the same seed, scenario,
pre-registration, fault override, and `turns_await_jobs` (a source
manifest from before that field counts as `true`) that ran every arm of this run over
at least its events, with a pairing record per arm and user turn and a tape
entry for each recorded reactive turn (`checkTapeSources`); a resume checks
the sources again against the manifest's event count, order, and override. An argument outside this list, an option without a value, an
empty model name, or an `--events` count above the compiled schedule is
refused. The run refuses a seed outside the pre-registration, an arm
outside the seed's order, an arm listed twice, an A/A control label whose
`[arm, arm]` pair the tier does not pre-register or whose arm is not run, a
non-positive count, a `--faults` file that is not
an array of complete episodes (known type and strategy, numeric params with
probabilities in [0, 1], positive integer counts, non-negative durations and
timeouts, a `single` strategy for scheduler-layer faults (`persistent` for
`store_full`), `count` for a `burst`, and `probability` and `calls` for an
`intermittent`, a seam, ids unique among the faults and distinct from every
scenario event id, and a `session_start` trigger for the
between-session faults `laptop_sleep`, `daemon_restart`, `plugin_reload`,
`model_switch`, `store_full`, `host_upgrade`, and `two_hosts_one_daemon`) valid against the compiled scenario
(`validateFault`); the compiled scenario's own faults pass the same checks
when `scenario.json` is loaded,
an `--out` directory that overlaps the Eidnara checkout in either direction
by resolved path (an output directory above the checkout would derive an arm
root inside it), a schedule with a fault type the host driver has no
mechanism for (`driverSupports`; every compiled type through XL has one),
a `--models` list that repeats an entry, and a
`model_switch` schedule with fewer than two models. A `daemon_sigkill_mid_fold` needs a
`first_summarizer_call` trigger, one session carries at most one mid-fold
kill and one laptop sleep, a laptop sleep needs an idle gap before its
session's first event (an `apply_diff` that opens the session shares the
start's time), a strategy accepts only its own limit parameters (`count`
for `burst`; `probability` and `calls` for `intermittent`), and `store_full`
supports `sessions: 1` only; a proxy `single` may carry the compiler's
`count: 1`; each mechanism accepts only the parameter it reads
(`timeout_ms` for `provider_timeout`, `delay_ms` for `slow_stream`,
`duration_ms` for `laptop_sleep`, `sessions` for `store_full`); durations stay within the timer limit (2^31 - 1 ms). `--out /`
is refused.
`--out` may not overlap the Pi install either. An `--out` inside this checkout must be
ignored by git (`runs/` is), and may not overlap a corpus checkout, since
both trees are part of the run identity. Before taking the lease, every artifact the run appends to or
replaces (`journal.jsonl`, `calls.jsonl`, `requests.jsonl`, the manifest, the scenario, the
fault and preflight files, `tape.jsonl`, `pairing.jsonl`, `downstream.jsonl`, this process's staging names for the lease, the
scenario, and the manifest, and each arm's `resources.jsonl`, clock offset,
`state.json`, `daemon.log`, `review-drain.jsonl`, `background-wait.jsonl`, `store.img`,
`transcripts.json`, and the snapshot
and store-check files (`snapshots.jsonl`, `tools.jsonl`, `commands.jsonl`,
`store-check.json`, `memory.json`), `capabilities.json`, plus this
process's staging names for the clock offset and `state.json`) must be absent
or a regular file with a single link; a `lease.<pid>.tmp` left by a dead
acquirer is removed first, so a crash between link and unlink stays resumable
(the arm,
clock, `r`, `s`, `interception`, `toolbin`, and `hostbin` directories must be
directories; `toolbin` is recreated from scratch before preflight on a resume, so only
the configured wrappers are on the sandbox `PATH`; the OpenCode wrapper and its staging name under `hostbin/<arm>`
are checked the same way); a symlink, a hard link, or another
file type there is refused. A run whose journal is still empty refuses an
output directory that already holds call, fault, preflight, tape, pairing, or
downstream evidence, a `toolbin`, `interception`, or `hostbin` directory, or
an arm's payload (`r`, `s`, `store.img`, `daemon.log`, `review-drain.jsonl`,
`background-wait.jsonl`, `transcripts.json`,
`resources.jsonl`, `state.json`, `opencode.launch`, `snapshot.git`,
`snapshot-state.json`, and the snapshot and store-check files), since a fresh run would extend or delete them; a
`journal.jsonl` with bytes but no complete entry is refused rather than
truncated. A fresh run writes `attempt.json` before its preflight, so the
scratch that preflight creates (`toolbin`, `interception`, `hostbin`) is
recognized as this harness's own and removed when a failed or killed first
preflight left it behind; without that marker those directories are refused
like the other artifacts. Every staged write (scenario, manifest, clock
offset, `state.json`, the sandbox launcher) creates its staging file
exclusively without following a link, then renames it into place, and the
toolchain wrappers are created exclusively after removing any planted name.

## Run sequence

1. Take the lease (`docs/run.md`). SIGINT and SIGTERM run the same teardown
   as a normal end, which runs once however many paths reach it, and exit
   with 130 or 143. After a signal, every driver call refuses with
   `HarnessFailure`, so the scheduler starts nothing the teardown has already
   passed; the teardown itself waits up to thirty seconds for every driver
   call in flight (scenario compilation and preflight, or a reset, resume,
   event, fault, or finish, including a mid-fold
   fault overlapping its turn) before it stops the arm, so a daemon or host
   whose start is still pending is stopped rather than orphaned. Later
   signals wait for the teardown. The tier's `tier_wall_budget_ms` (or the
   run's `--wall-budget-ms`) starts a timer at the same point; once it fires, every driver call refuses the
   same way, the scheduler's idle wait and next step fail at once, a
   call that was in flight when it fired fails on return, and a call still
   blocked thirty seconds after it fired is abandoned, so the run proceeds to
   teardown (which stops the drivers and their process trees) and fails
   before `EndArm`. A turn or job in flight is bounded by its own deadline
   (15 or 20 minutes), so the overrun past the budget is at most that long.
2. Open the journal, and compile the scenario into `scenario.json` on the
   first invocation (the shared embedding cache `runs/scenarios/embeddings.jsonl`,
   its staging file, and its directory must be plain entries resolving inside
   this tree's `runs/` and outside the Eidnara checkout). Every invocation recomputes the SHA-256 of the file's
   body and refuses a `scenario.json` whose `scenario_hash` differs, one
   compiled for another tier or seed, one whose project ids are not plain
   names, one with a repeated event id, an unknown event kind, a non-numeric
   or decreasing `scenario_ms`, a missing session, a turn without an index,
   or one whose events name an undeclared project. A directory whose
   journal already ends in `EndRun` is refused before the scenario is read or
   preflight runs, so a sealed run's artifacts stay untouched.
3. On a resume, read the manifest and compare every passive identity (the
   digests below) before running any probe, so a replaced executable is
   refused before it executes; then run `preflight` (`docs/time.md`). On the
   first invocation, run `preflight` first (it builds the interposer), then
   compute the digests and write
   `manifest.json` with the tier, seed, host, arm order, event count, context
   limit, models, fault override, scenario hash, pre-registration hash,
   eidnara commit and working-tree digest, eidnara-sim commit and
   working-tree digest (a digest covers tracked edits and untracked
   unignored files), the commit and working-tree digest of every corpus
   checkout the scenario's projects clone from, the configured toolchain
   (bin, keep, env, wall-clock tools) with each named tool's content digest
   (resolved through the toolchain bins, then the sandbox's system path), the
   Git executable the identity checks run (a Pi install symlink that escapes
   the install also hashes its target's content), the SHA-256 of the daemon,
   OpenCode, and Pi executables, the whole Pi install tree (every file and
   link under `pi_install`, since Node resolves the CLI's dependencies
   there), the Node runtime Pi runs on, the libfaketime interposer, the
   OpenCode SDK package directory the host stack imports and the e2e
   workspace's lock file (`absent` when not installed), the Pi and OpenCode
   plugin `dist` trees the hosts load (ignored build outputs, so the eidnara
   working-tree digest omits them; `absent` when not built), each ordered
   arm's profile with the user-tier `eidnara.jsonc` and daemon configuration
   it writes (`arms`, `docs/hosts.md`), the
   Bedrock region and profile name, base wall time, the prompt-caching
   condition the qualification registers (`prompt_caching`, `off` for a tier
   run), the side models it registers (`side_models`, null for none), the
   price table the condition and the side models select (the version
   and rates the report prices the run's calls at, with rates by model
   where the table holds them), and preflight result. The working-tree digest hashes an
   untracked symlink's target text.
   A later invocation refuses a manifest whose `schema` is not
   `sim-run-manifest/v3` or whose execution fields are out of range (an event
   count outside the compiled schedule, a non-positive context limit, an
   unnamed model, a non-integer seed, an unknown host, a price table without a
   version or with a negative or non-finite rate, side models that name a
   role outside the registered ones or no model for one), revalidates a saved
   fault override as on the first run, and refuses when any option it states differs from the manifest, when the manifest's arm order is not a non-empty subsequence
   of the seed's pre-registered arm order (with each A/A control right after
   its arm), when a resumed journal breaks the
   run's state machine (a `ResumeRun` or arm entry before `StartRun`, an arm
   entry before `StartArm` or after `EndArm`, an `EndTurn` or `EndJob` with
   no open item, an `Event` that is not the arm's next scheduled event, a
   user turn's `Event` without its `EndTurn` or interruption marker, or an
   `EndArm` with an item open or events of the prefix still unrun, an item
   opened twice or a turn reopened, a `UserTurn` outside its open turn or
   repeated, an arm's second `UserSimRates`, a `StartArm` out of the manifest's order,
   an `Event` recorded before its scheduled time, a `StartArm` while the
   previous arm is open, any entry after `EndRun`, or
   a row whose `seq` or `scenario_ms` is not a number), when any of those digests, a replay
   tape's digest (`tape_sha256`), or an arm's recorded configuration (`arms`) changed, when an
   interception result, probed path, or toolchain version
   changed, when a probed host version or install path (current or
   `config.upgrade`) changed, or when the selected host's version or transcript
   paths changed,
   and appends its preflight result to `preflight.jsonl` (dropping an
   unterminated final line first). The `Preflight` journal entry carries a
   digest of the manifest's execution fields (everything but the
   per-invocation preflight); a resume whose manifest no longer matches the
   digest every `Preflight` entry of the journal bound is refused, so inherited
   options cannot change under a run's journaled identity. On resume the
   mechanism checks (fault types, models) run against the manifest's saved
   values, so omitted options inherit. Every invocation
   then journals a `Preflight` entry with its interception results and host
   identities before `StartRun` or `ResumeRun` (SIM-P16).
4. Start the capture proxy; its records append to `calls.jsonl`, each
   forwarded body's parts to `requests.jsonl` (`docs/proxy.md`), and a
   reopened writer continues the sequence after the last complete record. A
   cut last line is dropped; a complete line that is not a record in
   sequence refuses the run. The writer advances its sequence only after an
   append succeeded, so a failed append leaves the file recoverable. The run's
   call-log reader (`readCallLog`) reads the existing records once, checking each line's fields and
   its `seq`, and projects the call views (the `proxy-call` fields of
   `docs/grading.md`, without request bodies) of each session a probe turn
   captures as it reads them and as the run appends each later record, so a
   snapshot capture copies its session's views from memory. A session's views
   are dropped once its `session_end` is delivered through the driver, or once
   the journal records that `Event` when the scheduler ends it without the
   driver, so memory holds the views of the open probe sessions. The fault injector restores its witnesses from their fault
   fields in arrival order, so a fault injected and observed before a hard kill keeps its
   witness in the resumed run. Witnesses are kept per arm: the scheduler arms
   each proxy fault for the arm it is running, and `faults.jsonl` lists one
   witness per arm and episode.
5. Run the scheduler over the arms. On resume, each started arm first reaps
   the processes its state file records, then resumes through its driver.
   An arm ends only after its busy set drains twice: after its last event,
   and again after the driver's shutdown, which can still register a job or
   trigger a mid-fold kill that the arm then awaits.
6. At the end, or after a failure or signal, stop each arm's sampler and
   driver, stop the proxy, append this invocation's proxy-fault witness
   report to `faults.jsonl` (a completed run stops the proxy, drains its
   handlers, appends the report, and rechecks the wall budget before `EndRun`, so
   a sealed journal always has its witness line; teardown appends it only
   when that did not happen; an unterminated final line left by an earlier
   kill is dropped first), close the journal, and release the lease. A
   request's arrival hook, completion hook, or release that fails to journal
   its job is recorded as a handler failure and fails the run at the next
   verification; the busy set still clears. A handler that settles after the
   proxy's drain gave up on it writes no record and ends no job; it is
   recorded as a failure instead. Each call's record carries the wall time,
   scenario time, and call order of its first byte, and the fault window
   opens at that instant; an upload the client abandons yields one `rejected`
   record with status 0. Each
   step runs even when an earlier one fails, and the first failure is
   rethrown after the last step, so the command exits nonzero. After a
   teardown with no failure the command exits 0 at once, so a launch whose
   exit the runtime never reported cannot keep the sealed run's process
   alive. Stopping the
   proxy aborts in-flight handlers and waits up to ten seconds for them to
   write their call records; a handler still active after that is recorded
   as a failure. The scheduler asks the run to verify before it writes
   `EndArm` and before `EndRun`: a handler failure (for example, a refused
   call record) or a sampler failure leaves the entry unwritten and fails
   the run, and the same check runs again at teardown. Before an arm
   finishes, a daemon that has exited outside a scheduled outage is reported
   through the scheduler and fails the run.

The scheduler's `onClock` hook writes each arm's offset file, so every
process the arm launches reads `base_wall_ms + scenario_ms`. Every request
registers a `request-<n>` job from its first byte, released once the call is
classified or the upload is abandoned, so an upload that outlives its turn or
straddles the settle period holds the clock until the classified call takes
over. The proxy's `observe` event for every classified call registers a job named
after its component, and the completion of that same call ends it, whether
its record was written or refused, so a call that outlives its turn (for
example, a provider timeout longer than the turn deadline) holds the clock
until its record is final. A `RegisterJob` append that fails leaves the busy
set untouched and is recorded as a handler failure. The resource sampler takes a baseline sample when an arm starts, one at the
end of every user turn and another two seconds later while a `settle-cpu`
job holds the clock, so daemon work that follows a turn is measured before
the clock may jump, and one per pre-registered interval, and
registers `daemon-cpu-<arm>` while the daemon's CPU fraction is above the
pre-registered threshold (the fraction is measured over monotonic time), with
one job id per busy period. The post-turn hold
timers are owned by the run: teardown cancels any still pending and ends
their holds before the journal closes. Both hold the
clock (SIM-P13, OQ-2). Job ids continue from the journal's count, so a
resumed run issues new ones. Once an arm's `StartArm` is journaled, or on a
resume once the driver's `resume` has started the replacement daemon, the
same two-second hold runs, so daemon work that follows startup is measured
before the first event or the arm's finish. A job that holds the clock longer than the
pre-registered `job_deadline_ms` (20 minutes at S) after its own
`RegisterJob`, measured on the monotonic clock, stops the run with the held
ids (SIM-L02). The sampler drops an unterminated final sample when it
reopens `resources.jsonl` on resume. Every host launch uses the launcher
this invocation's preflight wrote and probed. A periodic sample that fails
(for example, a full disk under `resources.jsonl`) stops the sampler and the
run the same way a signal does, so the teardown runs.

On an arm with a daemon, each sample of a live daemon also carries
`daemon_status`: the daemon status reading that returned since the previous
sample, or null with none. The driver reads the status over one
observational Context route per daemon generation (harness `cli`, session
`sim-status`, which Eidnara excludes from every background view): the
`process_memory` block of the module's `status` answer and the
`activation_state` of its `memory_reviewer` block (`open` while the review
worker found a project under the reviewer switch in its last passes) with,
where the daemon reports it, the block's `projects_at_metadata_quota`
(the projects whose review metadata is at the per-project quota, from
`eval/wM` on), and
on a fused-route arm the lifecycle record state, the admission state, and the `progress`
block of `search.lifecycle.status` (`tip`, `checkpoint`, `lag_commits`,
`rebuilds`, `blocked`). The route stays open between reads, so a read binds
and tears down no session. Each sample starts the next read when none is in
flight, so a reading is at most one sample interval old and carries its own
`wall_ms`. A read that fails or exceeds its 10-second deadline is a reading
with `error` set; the driver closes the connection and the next sample opens
a new one. A reading names the daemon process it was read from (`pid`,
`start`), and a read that returns after a crash, a restart, or a stop
replaced that process is dropped, so a sample carries only its own
process's status. At the arm's finish the run waits for the read in flight,
for at most 22 seconds (two requests of 10 seconds each), before the
sampler's final sample. A block counts only in the shape Eidnara writes it:
`process_memory` with its resident byte counts, thread count, and C-heap
release totals, and `progress` with `tip`, `checkpoint`, and `lag_commits`
each an integer or null, the three rebuild counts, and `blocked` a string or
null. A block of any other shape is recorded as null, as `process_memory`
is on a build without it. The run's arm check totals the readings
(`docs/hosts.md`, Capability evidence).

## Campaign supervisor

`scripts/campaign.ts <campaign.json> [--once]` runs a list of `run-tier`
jobs to the end and keeps their state where an operator sees it. The
campaign file:

```json
{
    "schema": "sim-campaign/v1",
    "out": "/abs/campaign/Q",
    "args": ["--tier", "S", "--qualification", "Q", "--host", "pi",
             "--wall-budget-ms", "345600000"],
    "runs": [
        { "name": "S-101-host", "args": ["--seed", "101", "--arms", "host"] },
        { "name": "S-102-eidnara", "args": ["--seed", "102", "--arms", "eidnara,eidnara~aa"] }
    ],
    "max_resumes": 6,
    "poll_ms": 60000,
    "stale_ms": 2700000,
    "inode_paths": ["/tmp"],
    "max_concurrent": 16,
    "spend_cap_usd": 204000
}
```

A run may name a `config`: the absolute path of the sim config file its
`run-tier` process and its finalize steps read, passed as `SIM_CONFIG`. A
run without one reads the supervisor's own `SIM_CONFIG`. One campaign can
therefore run arms on two Eidnara builds, each config naming its build
clone; every run binds the registered audited build its clone matches and
records it in its manifest as `eidnara_build` (`docs/hosts.md`). The `config`
is part of a run record's identity beside its command line: the supervisor
refuses to start when a run that has a journal names another `config` than
its saved record, and starts the record over for a run that has none. The
campaign's `out` must lie outside the Eidnara checkout and the Pi installs
of the supervisor's config and of every config a run names; the supervisor
checks them all before it creates any directory.

A run may name a `group` (a plain name); a run without one is its own
group, apart from any named group. With `max_concurrent` set, a run holds a
launch slot from its first launch until it reaches `EndRun` or is given up,
a stopped run waiting for its resume included, and while its process or its
run directory's lease is live whatever its record says. Each poll reads
every run's journal before it admits, so a run that reached `EndRun` since
the last poll frees its slot at once. The supervisor starts groups whole and
in campaign order: a group launches in one poll once the slots held plus
the group's runs fit in `max_concurrent`, and the first group that does not
fit holds back every later one. A group whose run began keeps all its runs
and reserves a slot for each one that has not launched, counted before any
fresh group is weighed, so its resumes and late members never wait behind
another group. A finalized or given-up run that no longer runs takes no
part in admission. A group larger than
`max_concurrent` is refused. Without `max_concurrent` every run launches at
once.

Each run is `bun scripts/run-tier.ts`, the shared `args`, the run's `args`,
and `--out <out>/<name>` (`run_command` replaces the first part, and
`finalize_commands`, with `{dir}` and `{evidence}` placeholders, the
finalize steps; both exist for tests). An optional `sim_upgrade` (a full
commit hash) moves the campaign's runs to a harness-recovery revision: every
resume (a launch into a run directory that holds a manifest) appends
`--sim-upgrade <sim_upgrade>`, a first launch does not, and the supervisor
refuses to start unless its own checkout is at that commit. The supervisor
owns `--out` and `--sim-upgrade`, so neither `args` list may name them. A
record's command line is the one without the flag, so adding or dropping the
field keeps every record. Every `poll_ms` the supervisor:

- reads each run's journal and manifest and treats a run as running while
  the child it launched lives or the run directory's lease is held, so a
  restarted supervisor picks up runs it did not launch;
- launches a run that has not started, and relaunches one that stopped
  before `EndRun` (a resume) until it has relaunched `max_resumes` times,
  or until three attempts in a row measured no event (an `Event` other than
  `failed(interrupted)`), the sign of a refusal or an outage every resume
  repeats; each such attempt quadruples the wait before the next launch,
  from `relaunch_backoff_ms` (60 s) up to 30 minutes; either limit ends the
  run as `gave-up`, logged with a banner on stderr and an `ALERT` line;
- on `EndRun`, runs `grade-run`, `evidence-run` (into the run directory), and
  `pairing-check` once, beside the poll loop, each bounded by
  `finalize_timeout_ms` (six hours), logging each exit code (a nonzero one, or
  a killed step, is an alert);
- writes `<out>/campaign-status.json` (`sim-campaign-status/v1`): per run,
  the state, group, launches, last `error:` line of its log, events done and
  total, failed and interrupted turns, daemon exits, journal resumes,
  unresolved fatal causes, the last entry's wall time, the latest `Event`,
  `StartRun`, or `ResumeRun` wall time (`last_progress_wall_ms`), the ETA at the event
  rate of the last six hours, and its spend; plus the current alerts, the
  campaign's total spend, `spend_cap_usd`, `max_concurrent`, and the slots
  held. A run's spend (`spend_usd`, `spend_calls`, `spend_by_component`) sums
  every complete record of its `calls.jsonl` at `prices` (USD per million
  input, output, cache-read, and cache-write tokens, and optionally
  `cache_write_1h` for 1-hour cache writes; c7's 5, 25, 0.5, and
  6.25 by default, charged to every component and model, so a campaign over
  a caching-on registration names the `v2` rates of `docs/report.md`). An
  optional `model_prices` object maps a model id to rates of the same
  shape (`{"<model id>": {input, output, cache_read, cache_write,
  cache_write_1h?}}`): a record whose `model` it lists is priced at those
  rates, and every other record at `prices`, so a campaign over a
  registration with a side model names that model's `v3` rates there. A
  campaign file without `model_prices` prices every record at `prices`. A complete line
  that is not a JSON object counts for nothing. The supervisor reads each
  file from where the last poll stopped, and from its start after a restart
  or when the file shrank or was replaced (another inode, or first bytes
  that differ). A linked run directory's records are not read, and a call
  log that exists but cannot be opened as a plain file is a current alert
  until a read succeeds;
- raises an alert for a run that gave up, a running run whose journal gained
  no entry for `stale_ms` (45 minutes by default, past the 20-minute job
  deadline), a running run whose journal gained entries but no `Event` (and
  no `StartRun` or `ResumeRun`) for `stale_ms`, since the background
  daemon-CPU and settle jobs keep journaling while a turn hangs, a failed finalize step, each `inode_paths` filesystem whose
  inode use passes 80%, and a total spend past `spend_cap_usd`. The spend
  alert only reports; the supervisor keeps every run going.

A campaign that grades the memory reviewer's written changes names four
finalize steps, the default three and the reviewer grades after them:

```json
"finalize_commands": [
    ["bun", "scripts/grade-run.ts", "{dir}"],
    ["bun", "scripts/evidence-run.ts", "{dir}"],
    ["bun", "scripts/pairing-check.ts", "{dir}"],
    ["bun", "scripts/grade-reviewer.ts", "{dir}"]
]
```

The supervisor runs the steps of a run one after another, once the run's
process has ended, each under the run's own `config`. `grade-run` and
`grade-reviewer` each take the run directory's lease and release it when
they end, so the lease is free when the next step starts. `grade-reviewer`
(`docs/grading.md`, Grading revision 16) reads the manifest, the scenario,
the journal, `calls.jsonl`, `requests.jsonl`, and each arm's final store
and transcripts, none of which a later step writes, and writes
`reviewer-grades.jsonl` and `reviewer-grade-summary.json`; it appends its
labels to `reviewer-judgments.jsonl` and its judge's calls to
`judge-calls.jsonl`, which `grade-run` wrote before it, through the
Bedrock profile and region of the run's config, as `grade-run`'s judge
does. It runs on every run of the campaign: a run whose arms hold no
change of the reviewer (a host arm, an Eidnara arm with the switch off,
the reference arm on an earlier build) gets an empty grade file and a
summary of zero counts, with exit 0 and no judge call. A change that ends
without a label makes the step exit 1, which the supervisor records as a
failed finalize step and raises as an alert; the grade file and the
summary are written first, and a later pass of the step judges only the
changes that still lack a label.

A run name may not be `logs`, `evidence`, `campaign.log`, or
`campaign-status.json`, start with `lease.`, or pass 200 characters. A restarted supervisor restores each run's record from
`campaign-status.json` (refusing a file of any other shape) only while the
run's command line is unchanged; a changed one starts the record over for a
run that has not started, and refuses the start for a run whose directory
holds a journal, since its manifest pins the options it started with. Before it writes anything, the supervisor loads the configuration and refuses
an `out` that overlaps the Eidnara checkout, a Pi install, or the corpus
checkouts, or that lies unignored inside this checkout, as `run-tier` does.
It takes the lease of `out` (`lease.<n>.json`, as a run directory's), so a
second supervisor on the same campaign, an overlapping `--once` pass
included, stops at once (exit 0 under `--once`, 2 otherwise). `out/logs` must
be a plain directory, and its logs are opened without following links and
must be plain single-link files. A step that fails for one run is logged as an
alert and leaves the other runs supervised; three such failures in a row for a
run that is not running give it up. A launch that cannot start counts as an
attempt that measured nothing. The last error is read from the last 64 KiB of
the attempt's log. A poll whose status write fails keeps the campaign open, so
the supervisor never reports a finished campaign it could not record. Each attempt logs to `<out>/logs/<name>.log`; the previous attempt's log moves
to `<name>.attempt<k>.log`. `<out>/campaign.log` keeps every decision. Runs
are launched detached, so stopping the supervisor leaves them running and
starting it again resumes supervision; `--once` makes one pass and exits,
for a cron entry, after waiting for any finalize steps that pass started
(each bounded by `finalize_timeout_ms`). A lease failure other than a live
holder exits 2 under `--once` too, and a `--once` pass exits 1 while any run
has given up or failed a finalize step. The supervisor exits 0 once every run is finalized with
clean finalize steps, and 1 when any run gave up or a step failed. It inherits
`PATH` and `SIM_CONFIG` from its environment:

```sh
PATH=<opencode release>/node_modules/.bin:$PATH SIM_CONFIG=<sim.config.json> \
    nohup bun scripts/campaign.ts campaign.json > campaign.out 2>&1 &
jq '.alerts, (.runs[] | {name, state, events_done, events_total, eta_at, last_error})' \
    <out>/campaign-status.json
```

## Journal check

`checkJournal(entries, schedule)` reads a journal against the scenario's
event times and reports, per arm:

| Field | Meaning |
|---|---|
| `decreasing_scenario_ms` | entries whose `scenario_ms` falls below the arm's previous entry (SIM-P11) |
| `advance_while_busy` | `AdvanceClock` entries while a turn or job is open, counting an interrupted turn and a job ended on resume as closed (SIM-P12) |
| `off_schedule_jumps` | jumps, event or sleep, that do not advance, cross an unrun event at or after their origin, or land anywhere but the earliest unrun scheduled time after it (SIM-P14, SIM-P18); a sleep is the jump onto its session's first event, so its size is the remaining gap, not the nominal `duration_ms` |
| `events_inside_sleep` | sleep jumps that pass an unrun scheduled event (SIM-P18) |
| `repeated_sleeps` | a second sleep jump for the same fault in one arm |
| `missing_events` | scheduled events an arm never journaled as `Event` although it reached `EndArm` |
| `out_of_order_events` | `Event` entries unknown to the schedule or not the next one it expects (a skip is reported at the row that skipped) |
| `jump_origin_mismatch` | `AdvanceClock` entries whose `from_ms` differs from the arm's preceding `scenario_ms`; crossing checks use the observed value |
| `jobs_held_after_turn` | jobs that held the clock while no turn was open, whether registered after the turn or registered inside it and outliving it, once per job at its `RegisterJob` seq (SIM-P13) |
| `next_event_jumps`, `sleep_jumps`, `sleep_jump_faults` | how many jumps of each kind the check covered, and each sleep jump's arm and fault id |

## Live witness

`tests/witness-faults.ts <dir> [scheduled,rogue,resume]` runs three live
runs of the S scenario for seed 101 on Pi with a 24,000-token context window,
so folds happen within six sessions, and writes `witness.json`:

- `scheduled` runs the `host` and `eidnara` arms over the first six
  sessions with one fault of each M4 infrastructure type, a two-minute laptop
  sleep at the fourth session's start (shorter than the idle gap before it),
  a mid-fold SIGKILL in five sessions, and two models;
- `rogue` runs the `eidnara` arm with an empty fault list while the script
  sends SIGKILL to the daemon during the second session's turn;
- `resume` runs the `eidnara` arm over four sessions with a model switch at
  the third and a full store at the fourth, sends SIGKILL to the harness once
  the third session's turn has made its first model call, runs the same
  command again, and compares each turn's call count before and after.

`--summarize` rebuilds `witness.json` from an existing directory. The
script exits nonzero when a run it started exits unexpectedly, never
reaches the awaited state within twenty minutes, or runs past the S wall
budget plus five minutes counted from its launch (it is then killed and
reported `timed_out`), or
when a check fails:
`scheduled` exits 0, `rogue` exits nonzero with the daemon-exit refusal,
`resume` is killed with 137 while `e-000007` has `BeginTurn` and no
`EndTurn`, then exits 0 with no turn rebilled and exactly one `ItemState
failed(interrupted)` and one `Event failed(interrupted)`, both for
`e-000007`, and every finished run ends
in `EndRun` with contiguous call `seq` values from 0 and no journal
invariant violation (including a repeated sleep jump). The summary parses
final journals and call records strictly; a corrupt or unterminated final line
or a call row that fails the `CallRecord` schema fails the witness, while
polling during a run tolerates an unterminated final line. Every case needs
its launch outcome recorded as an object in `outcome.json`, and each case's
exit, kill, and rebilling assertions run unconditionally on it; the `rogue`
outcome must record the SIGKILL the script sent to the daemon `state.json`
named (`rogue_killed`, with no `rogue_kill_error`); each cached
`scenario.json` must still hash to its `scenario_hash`, each `manifest.json`
must name that hash, carry the case's prescribed tier, seed, arms, event
count, context limit, models, and fault override, and match the digest its
journal's every `Preflight` entry bound; the rogue journal must record exactly
one unexpected daemon exit; each
session-start fault must have fired exactly once, at the session's scheduled
start time, right before its first event; each sleep jump must land on its session's first event; every
`StartRun` or `ResumeRun` must follow its own all-intercepted `Preflight`
entry; and the journal must pass the resume shape check with contiguous
`seq`. The rogue witness signals the daemon only while its recorded pid still
carries the recorded start time.
The scheduled and resume runs must also show their evidence per arm: every
deterministic fault of the set fired, every fault with a mechanism observed
(on `eidnara`, the restart with a new daemon pid and `restarted_by: harness`,
the full store with `avail_kb: 0`, and the model switch's boundary: sessions
before its trigger used the first model, sessions from it on the second,
where each agent call is placed by the session the scenario schedules for
its turn and a call whose recorded session differs from that fails the check),
exactly one jump tagged with each sleep episode's id per arm, agent calls on both configured models, and no duplicate `Event` entry
(the mid-fold kills fire only when a summarizer call happens, so they are not
required; `plugin_reload` has no startup record to inspect beyond the
driver's evidence and the turns that follow), every completed turn `ok` (so a
store filled by `store_full` still served the turns after it) and, on
`eidnara`, the daemon's log naming the full store; the scheduled run must hold the clock with at least one background or
daemon-cpu job while no turn is open (the synthetic `settle-cpu` and
`request` holds do not count) (SIM-P13), and every finished run's journal must open with a
`Preflight` entry, before `StartRun` or `ResumeRun`, whose probes are exactly
`pi`, `opencode`, and `daemon`, all intercepted (the same for every later
`Preflight` entry), the `host` arm's restart and full store recorded as
`skipped`, hold exactly one `EndArm` per arm the manifest names, and
include at least one ordinary event jump. All three case directories must be
present.
Every summarized directory's manifest identity (pre-registration, Eidnara
and harness commits and working trees, executables, corpus checkouts, Bedrock
routing) must match the identity recomputed from the current environment, so
a rerun of one case cannot certify stale evidence from another. These checks run on every
summarized directory, with or without a cached launch outcome.

Runs on 2026-10-16 against eidnara `bb866266c` (`witness-8`; `resume` ran
again after the store image grew to 2 GiB):

| Check | Result |
|---|---|
| Run outcomes | `scheduled` exit 0; `rogue` exit 1 with `daemon exited outside a scheduled outage window` after `e-000004`; `resume` killed with 137, then exit 0 |
| Faults | each arm fired the sleep and all five M4 scheduler faults; on `host`, the daemon and store faults recorded `skipped`; on `eidnara`, the restart recorded a new pid and `restarted_by: harness`, and the full store recorded `avail_kb: 0` |
| Full store | the Eidnara log holds `database or disk is full` 2 times in `scheduled` and 35 in `resume` (`full_store_enospc_log_lines`; the log line alone does not show what the transform returned) |
| Turns | 11 of 11 `ok` on each arm of `scheduled` |
| Models in agent calls | Opus 5.5, then Haiku 4.5 after the switch, on both arms |
| Journal invariants | 7 event jumps and 2 sleep jumps checked: no decreasing `scenario_ms`, no jump while busy, no off-schedule jump, no event inside a sleep |
| Jobs registered with nothing else open | 6 in `scheduled`: two native compactions on `host` and four memory captures on `eidnara` |
| Resume | the kill landed after `e-000007` made its first model call; that turn journaled `failed(interrupted)` once, the run continued at `e-000008`, reopened no completed turn, and ran `e-000010` and `e-000011` on the switched model with the store image mounted again and then filled; every turn recorded before the kill had the same call count after the resume, and call `seq` values stayed unique |

Those runs made no history-summarizer call, so no mid-fold SIGKILL fired.
An earlier run of the witness on 2026-10-16 (`witness-4`, Eidnara arm only,
before the read-only toolchain and the per-arm finish) fired it in the three
of five sessions that made a summarizer call; each restart recorded a new
daemon pid, and every later turn completed.

