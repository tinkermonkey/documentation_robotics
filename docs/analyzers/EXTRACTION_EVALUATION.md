# Measuring an extraction experiment

This page says what "extraction improved" means for Documentation Robotics, and how an extraction
experiment is measured against the recorded baseline. It is for a maintainer who is about to run or
read an experiment and hasn't followed how the measures came about. The tooling lives in
[`cli/scripts/classify-eval`](../../cli/scripts/classify-eval/README.md), beside the CLI and never in
it: eval harnesses stay apart from the product until what they measure is proven.

The measures were decided by the maintainer on 2026-12-13
([#1898](https://github.com/tinkermonkey/documentation_robotics/issues/1898),
[#1899](https://github.com/tinkermonkey/documentation_robotics/issues/1899)), for the milestone
"Extraction evaluation framework". They are a first attempt, and the limits at the end of the page
are real. Expect them to change as experiments are run.

## Where the measures come from

Very little here is new. The per-card measures are the ones
[TIER1_CALIBRATION.md](TIER1_CALIBRATION.md) built up over twenty sections of measurement: accuracy
against Claude-labelled gold, Wilson intervals, exact McNemar tests on paired cards, and the ranking
target of section 20. The end-to-end measure builds on assess-eval's architecture review question
bank ([REVIEW_QUESTION_BANK.md](REVIEW_QUESTION_BANK.md), `cli/scripts/assess-eval/questions.json`):
questions an architect asks of a model in a review, which a complete model must be able to answer.

Two older ideas sit underneath, and this page tries to use them faithfully rather than claim them:

- **Competency questions.** Judging a model by whether it can answer the questions it exists to
  answer is how ontology engineering has evaluated ontologies since Grüninger and Fox (1995). A
  completeness question here plays that role for an architecture model.
- **An agent as judge.** Using a strong model to grade answers is common practice in evaluating
  language models (Zheng et al., "Judging LLM-as-a-Judge", 2023), with known biases: a judge can be
  lenient, can prefer longer answers, and varies from run to run. The question suite's `yes_when`
  criteria are there to keep the judge to what the code shows.

## What an experiment is

An experiment is a worktree or fork of the CLI with a different extraction capability: a new
Tier-0 rule, another decision model, a changed card, a different question set. classify-eval
imports the CLI's code by relative path, so an experiment's own checkout of classify-eval measures
that checkout's extraction. Setting one up and running it is the workstream "Run an extraction
experiment from a CLI checkout" ([#1900](https://github.com/tinkermonkey/documentation_robotics/issues/1900));
comparing it with the baseline and listing every experiment is "Compare an experiment with the
baseline and list every experiment" ([#1901](https://github.com/tinkermonkey/documentation_robotics/issues/1901)):
`bun compare-experiment.ts <id>` writes the comparison below into the experiment's registry entry and a report,
and `experiments/experiments.md` lists every experiment with its result.

**Baselines are keyed by configuration**, the decision backend plus its flags, and an experiment is
compared with the baseline of its own configuration
([#1902](https://github.com/tinkermonkey/documentation_robotics/issues/1902); decided 2026-12-13):

- **Tier 0 plus Clef** on Cloudflare Workers AI, today's production cascade. It is recorded as the
  registry entry `cascade-baseline-6fab409-25937e` (2026-12-13), per card on all eight corpora and end
  to end on the three held-out ones; what it shows is in "The baseline" below.
- **Tier 0 plus Claude Haiku**, the Claude arm of
  [#1593](https://github.com/tinkermonkey/documentation_robotics/issues/1593)
  (`claude-haiku --effort medium --kind-narrow --tier0`). It is recorded as the registry entry
  `haiku-with-suggestions-51bc0a4-2a5bcf` (2026-12-13). #1593's "without suggestions" arm,
  `haiku-without-suggestions-51bc0a4-2d49cc`, is an experiment against it; its comparison is in
  [TIER1_CALIBRATION.md](TIER1_CALIBRATION.md) section 21.

The corpora decide which cards are compared, not which baseline applies: a baseline run on all eight corpora
serves an experiment run on the three held out, compared on the corpora both have
([#1901](https://github.com/tinkermonkey/documentation_robotics/issues/1901); decided 2026-12-13). The question
set stays part of the configuration: a run on the checkout's default question set and one that names a question
set are different arms.

An experiment is measured three ways: end to end, per card, and by cost.

## The corpora

Eight open-source codebases have labelled cards in `cli/scripts/classify-eval/data/<corpus>/`. Each
plays one of three parts, recorded in its `meta.json` (`held_out`, `seen`) and read by the scripts
through `lib/corpora.ts`, so no script keeps its own list.

| Role      | Corpora                    | What the role means                                                                                                   |
| --------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| held out  | jaeger-ui, miniflux, umami | Never read while rules, question sets, criteria or thresholds were written. **These decide a verdict.**               |
| seen      | viewer, eshop              | Held out when first measured, then read. Reported beside the verdict, never part of it, and never trained on.         |
| in-sample | dr-cli, fastapi, petclinic | What the Tier-0 rules and the thresholds were fitted on. Reported for context: an improvement here alone says little. |

**Why viewer and eshop are no longer unseen.** On 2026-11-17 the maintainer ruled on how a declared
shape, a service's contract and a message are labelled, and the "declared-shape" gold revision was
drawn up by reading every corpus's cards, the viewer's and eshop's errors among them
(TIER1_CALIBRATION.md section 12, `data/gold-revision@declared-shape.json`). Their gold now carries
what was learned from reading them, so a score on them is no longer a fair test of something that
never saw them. jaeger-ui and miniflux shaped nothing, and umami was labelled only after the rules,
criteria and thresholds of that day were merged (section 13). No unread corpus is left beyond these
three; a fourth would need new cards, gold and a question suite.

**The whole repositories.** The end-to-end measure reads each held-out corpus's whole repository,
not its cards. `bun corpora.ts --fetch` (in `cli/scripts/classify-eval`) clones each one from
`source_repository` at `source_commit` into a folder shared by every session and checkout,
`~/workspace/eval-corpus/<corpus>` by default (`--dir` or `DR_EVAL_CORPUS_DIR` to change it). It is
idempotent and never deletes or changes a folder that is already there; `bun corpora.ts` lists each
corpus's role and clone. The older `eval-corpus/` folder at the repository root holds the in-sample
corpora the cards were built from and is unrelated.

## End to end: is the model an agent builds complete?

This is the measure the decision put first, because it is the real use: a developer points a coding
agent at a repository and asks it to model the system.

**The agent model.** Every agent run here, the builder and the judge alike, test runs included,
uses Opus (decided 2026-12-13). The agent model is part of an experiment's recorded configuration,
so a result is compared only with a baseline built and judged on the same agent model: a different
model is a different experiment, not a comparison.

1. **Build.** A Claude Code agent, run headless (`claude -p`) on the subscription, builds a model of
   the corpus's whole repository from the experiment's extraction. It reaches Claude Code through the
   CLI's integration (`cli/src/coding-agents/`) or assess-eval's runner (`step-a-claude.ts`,
   `step-a-runner.ts`). The agent interprets the extraction as DR's founding rule asks: the cards and
   their suggestions are a head start, and the agent reads the code and decides. A suggestion is never
   accepted as is just because it was made, so what is measured is how much the extraction helps an
   agent, not how many of its suggestions survive. Building is the workstream "Build each held-out
   corpus's model with an experiment" ([#2010](https://github.com/tinkermonkey/documentation_robotics/issues/2010)):
   `build-model.ts` runs the experiment checkout's own `dr` on a scratch copy of the repository and the agent
   with that `dr`'s MCP server, and records the model folder with the experiment (the classify-eval README's
   "Building a corpus's model").
2. **Judge.** A second agent, the judge, answers the corpus's completeness questions from the model,
   checking the model's answer against the code and the question's evidence pointers. An answer found
   only in the code is not a "yes". Judging is the workstream "Judge an extraction's model complete
   with an agent" ([#2002](https://github.com/tinkermonkey/documentation_robotics/issues/2002)):
   `bun judge.ts` runs one sealed Claude Code session per corpus, on the subscription, with read-only
   tools. Per question it answers yes or no with a confidence (high, medium or low), the model
   elements and code it rests on, and, for a no, what the model lacks. A question counts when it is
   answered yes at high or medium confidence. A count in `yes_when` is the population at the commit,
   accounted for by name or by a named group. The classify-eval README's "Judging completeness" has
   the verdict format and what is recorded.
3. **Score.** **Completeness is the share of questions answered "yes" with confidence**: the model
   accounts for everything the question's `yes_when` names. Anything less (partial, no, unsure)
   counts as not yes. It is reported per corpus, pooled over the held-out corpora, and per question
   `area` (api, data, deployment and so on), each with a Wilson 95% interval.

**The question suite.** Each held-out corpus gets one suite,
`cli/scripts/classify-eval/data/<corpus>/completeness/suite.json`, written by the workstream "Write
the completeness questions for the held-out corpora"
([#2003](https://github.com/tinkermonkey/documentation_robotics/issues/2003)). That workstream owns
the file format, and its work brings the suites, the format's definition (a "Completeness questions"
section of the classify-eval README) and a validator (`lib/completeness.ts`, `bun completeness.ts
--check`). This page doesn't restate the format.
What matters for the measure:

- A question is one a real user of an architecture model of that codebase needs answered, in the
  spirit of the review question bank (a question may name the bank question it instantiates). It
  names no DR type and says nothing about how a symbol should be classified.
- Each question has a `yes_when` (what a confident yes rests on) and evidence pointers into the clone.
  `yes_when` is written at the grain of an architecture model (the parts, how they connect, what each
  is for); the code-level particulars are in an optional `detail`, which the judge checks an answer
  against but which never turns a yes into a no. A bar at the grain of the code would leave every
  model at zero and tell experiments apart poorly.
- The suite has a `version` and a fingerprint; a result is only comparable with another made on the
  same version and fingerprint.
- **The suites are held out twice**: never read while writing extraction rules, question sets,
  criteria or thresholds, and never shown to the agent that builds the model. Only the judge reads a
  suite. A builder that saw the questions would be taught to the test.

## Per card: are the suggestions right, and is their confidence honest?

The held-out cards (300 a corpus, fewer once file cards leave the scored set) measure what the
extraction suggests for each symbol. These are the measures TIER1_CALIBRATION.md uses, with its
tools, unchanged:

- **Accuracy**: layer accuracy and end-to-end type accuracy against card gold, over every gold card,
  rule-decided or asked (`held-out.ts`, `report.ts`).
- **Calibration and ranking**: whether a band of suggestions Tier 1 is more sure of (accept,
  not-element) is right more often than the escalate band, by the ranking target of section 20
  (`RANKING_TARGETS`, `rankingMeets` in the CLI's `bands.ts`): at least 10 points above the escalate
  band at the lower bound of the Wilson interval, with at least 30 cards, and no corpus with 10 or
  more cards under the escalate band. The AUC is reported beside it, not as a target.
- **Paired change**: how many cards the experiment gets right that the baseline got wrong, and the
  reverse (`compare.ts`).

Gold labels come from Claude (Opus, with the design charter), so "accuracy" is agreement with a
strong model that saw more context, not ground truth. Spot-check the disagreements.

`held-out.ts` now defaults to the held-out corpora (`--corpus jaeger-ui,miniflux,umami`); name the
seen corpora with `--corpus` to report them, and they are never pooled into a verdict.

## Cost

Reported, never netted against quality: a cheaper experiment that is worse is still worse, and the
maintainer weighs the trade.

- **Clef dollars**: each prediction's `cost_usd` (Workers AI list price), summed per corpus and in
  all. The milestone's Clef spend is capped at $15 (raised from $5 on 2026-12-13), mostly for the baseline. A whole-repository build
  costs far more than the per-card run: Tier 1 is asked about every card Tier 0 leaves, about 1,600
  in miniflux, 2,300 in jaeger-ui and 4,100 in umami, so roughly $2, $2.50 and $5.40 (about $10 an
  experiment) on origin/main of 2026-12-13. A build's Clef spend is capped and recorded with it.
- **Claude Code**: for each agent run (build and judge apart), turns, input and output tokens, and
  wall-clock time, from the run's result record (`num_turns`, `usage` with its cache reads and
  writes, `duration_ms`). Runs are on
  the subscription; the dollar figure Claude Code reports is notional and is recorded but not
  compared.

## Judging a difference against the baseline

The verdict comes from the held-out corpora, pooled. The seen and in-sample corpora are shown
beside it.

- **Per card**: an exact two-sided McNemar (sign) test on the discordant cards, as `compare.ts`
  does, pooled over the held-out corpora. Clef is deterministic, so run-to-run variance is no
  yardstick; at a few hundred cards a difference of a few cards is sampling error (a standard error
  of about 2.3 points at 300 cards).
- **End to end**: the same test, paired by question. The baseline's and the experiment's models are
  judged on the same suite version; a question answered yes in one and not the other is discordant.
  Completeness per corpus and pooled is shown with its Wilson interval.
- **Too few to tell.** A two-sided sign test can't reach p < 0.05 on fewer than six discordant
  items (six all one way gives p = 0.031; five gives 0.063). With fewer, the report says "too few to
  tell" rather than better or worse, whatever the raw completeness shows. The same holds for a
  per-area figure, which will usually be too small to decide anything.
- **Agents vary.** Unlike Clef, a builder or judge run can come out differently the next time. One
  run per arm is a signal, not a settled result: a borderline difference is a reason to ask for a
  repeat run, which is a request like any other (below), not an automatic step.

So an experiment **improves extraction** when, on the held-out corpora, its models are more complete
than the baseline's by a paired test that can tell, and the per-card measures and the cost show no
loss the maintainer isn't willing to take. Each measure is reported in full whatever the verdict;
none is folded into a single score.

## The baseline

Today's extraction cascade, Tier 0 rules plus Clef (`cloudflare:clef --kind-narrow --tier0` with the
checkout's question set, agent model Opus), was recorded on 2026-12-13 as the baseline of its arm
([#1902](https://github.com/tinkermonkey/documentation_robotics/issues/1902)). The registry entry is
`cascade-baseline-6fab409-25937e`, run from `origin/main` at `6fab409`. It was measured per card on
all eight corpora and end to end on the three held-out ones. The Claude Haiku arm's baseline is
`haiku-with-suggestions-51bc0a4-2a5bcf` from #1593. It was measured per card only, and it is in
[TIER1_CALIBRATION.md](TIER1_CALIBRATION.md) section 21. `experiments/experiments.md` lists both
as "the baseline of its arm".

These are one run per arm. They describe where an experiment starts from, and they don't settle
anything about the cascade.

### Per card

1,657 gold cards: every card on all eight corpora answered, none failed, $1.66 of Clef. Accuracy is
agreement with the Opus-labelled gold (Wilson 95% intervals; report
`data/held-out@clef@cascade-baseline-6fab409-25937e@jaeger-ui+miniflux+umami+viewer+eshop.md`).

| Scope                                          | Cards | Layer accuracy    | Type accuracy, end to end |
| ---------------------------------------------- | ----- | ----------------- | ------------------------- |
| jaeger-ui (held out)                           | 223   | 82.5% (77.0–86.9) | 79.4% (73.6–84.2)         |
| miniflux (held out)                            | 295   | 83.4% (78.7–87.2) | 81.7% (76.9–85.7)         |
| umami (held out)                               | 202   | 84.2% (78.5–88.5) | 81.2% (75.2–86.0)         |
| **held out, pooled**                           | 720   | 83.3% (80.4–85.9) | 80.8% (77.8–83.5)         |
| viewer (seen)                                  | 215   | 82.8% (77.2–87.2) | 79.1% (73.1–84.0)         |
| eshop (seen)                                   | 233   | 83.3% (77.9–87.5) | 76.0% (70.1–81.0)         |
| in-sample, pooled (dr-cli, fastapi, petclinic) | 489   | 89.2% (86.1–91.6) | 83.4% (79.9–86.5)         |

A Tier 0 rule decided 120 of the 720 held-out cards. Clef answered the other 600.

**Ranking and calibration.** The suggestions are judged by how they rank, not by whether they could
act alone (the ranking target above). Held out, pooled:

- The not-element band (137 cards, 94.2% right) ranks 23.5 points above the escalate band (406
  cards, 70.7%). It meets the target.
- The accept band (57 cards, 89.5%) ranks 18.8 points above the escalate band, but its interval's
  lower bound (78.9%) is not 10 points clear. It misses the target, and in jaeger-ui and miniflux
  it has 9 and 2 cards.
- The AUC is 0.75.

Clef's probabilities rank its answers better than they state their odds. On the 600 held-out cards
it was asked, its mean probability for the layer it chose is 0.54, and 80.8% of those layers are
right (Brier 0.205, ECE 0.278 over ten bins). It is under-confident by about 27 points; the seen
and in-sample corpora show the same. The prediction's `confidence` field is lower still (mean
0.29), so read it as a ranking score, not a probability.

For scale only, since the two are different arms and never compared: #1593's Claude Haiku
"with suggestions" arm got 59.7% type accuracy on the same 720 held-out cards.

### End to end

An Opus builder agent, with Tier 1 Clef on, built each held-out repository's model from the
cascade's cards. Then an Opus judge answered the corpus's completeness questions (suite version 1)
against that model and the code.

| Corpus     | Cards to Tier 1 (of all) | Clef  | Model built                         | Build: turns, time | Completeness (Wilson 95%)     | Judge: turns, time |
| ---------- | ------------------------ | ----- | ----------------------------------- | ------------------ | ----------------------------- | ------------------ |
| jaeger-ui  | 2,340 (of 8,666)         | $2.32 | 353 elements, 625 relationships     | 106, 17 min        | 4/35 = 11.4% (4.5–26.0)       | 30, 3 min          |
| miniflux   | 1,602 (of 2,906)         | $2.08 | 465 elements, 928 relationships     | 98, 17 min         | 3/36 = 8.3% (2.9–21.8)        | 52, 4 min          |
| umami      | 4,133 (of 6,740)         | $5.23 | 1,308 elements, 2,368 relationships | 131, 26 min        | 4/36 = 11.1% (4.4–25.3)       | 39, 3 min          |
| **pooled** |                          | $9.63 |                                     | 335, 60 min        | **11/107 = 10.3% (5.8–17.5)** | 121, 10 min        |

The low completeness says more about the suite's bar than about empty models. The models are broad.
miniflux's has all 51 REST routes as operations, all 14 tables and all 31 views. Most "no" answers
name several details the question's `yes_when` asks for and the model lacks: the database's
enum types, `RUN_MIGRATIONS` at startup, several of the CLI's flags, the library
dependencies, a flow's ordered steps. The judge held each question to its bar, as it is asked to.
So the end-to-end measure has room to move in both directions, and it will separate experiments
only by the paired test on discordant questions. With 107 questions and a baseline near 10%, an
experiment needs at least six questions moved one way before the report can tell.

**The builders rejected every Route card in jaeger-ui and miniflux, and modelled the API by hand.**
In miniflux the Route cards are mostly outbound URLs. Integration clients and the Go client package
reach them through `HTTP_CALLS` and `CALLS` edges, while the server's own Go 1.22 `ServeMux` routes
(about 150 in `internal/api` and `internal/ui`) have no Route node. In jaeger-ui the agent read them as
test-fixture URLs and analytics categories. The test build of miniflux showed the same. It is an
extraction defect, recorded in [#2062](https://github.com/tinkermonkey/documentation_robotics/issues/2062).
An experiment that fixes it should show in the `api` questions.

### Re-recorded on codebase-memory 0.13.0

The baseline above was indexed with codebase-memory 0.12.1. After the upgrade to 0.13.0
([#2095](https://github.com/tinkermonkey/documentation_robotics/issues/2095)), the same commit,
`6fab409`, was run again on the three held-out corpora: `cascade-baseline-cbm013-6fab409-b6c55a`
(2026-12-21). Its builds' Tier-1 caps matched the route-reach experiment's. An experiment indexed on
0.13.0 is compared with it by `compare-experiment.ts <id> --baseline cascade-baseline-cbm013-6fab409-b6c55a`:
the registry doesn't yet record the CBM version, so the arm's baseline is still the 0.12.1 one
([#2410](https://github.com/tinkermonkey/documentation_robotics/issues/2410)).

- **Per card**, the two runs are identical, because the cards are committed.
- **End to end**, the 0.13.0 run scored 12/107 (11.2%): jaeger-ui 4/35, miniflux 4/36, umami 4/36.
  - Against the 0.12.1 run it lost 4 questions and gained 5 (p 1.0). That is the builder and judge's
    run-to-run variation on one commit: about 9 discordant questions of 107.
- **On 0.13.0 the miniflux builder modelled the served API without help:** 168 API elements, against 138
  on 0.12.1, because the `ServeMux` routes now have Route nodes.
- **Clef:** $11.19 ($0.67 per card, $10.52 for the fills).

The route-reach experiment (#2062, #2116) measured against it is "can't tell": 11.2% → 6.5%, with 8
questions lost and 3 gained (p 0.23). Its report is `experiments/comparisons/route-reach-54ffb6d-b6c55a.md`.

### Cost and time

- **Clef:** $1.66 per card plus $9.63 for the three builds' Tier 1 fills, $11.29 in all, within the
  milestone's $15. The fills came within 7% of the builder's estimates: miniflux $2.08 against
  $1.99, jaeger-ui $2.32 against $2.44, umami $5.23 against $5.60.
- **Claude Code**, on the subscription, nothing billed:
  - builds: 335 turns, about 432k output tokens and 51M cache-read tokens, 60 minutes of agent time;
  - judging: 121 turns, about 73k output tokens and 14.6M cache-read tokens, 10 minutes.
  - Claude Code's notional list price was about $28 for the builds and $7.80 for the judging.
- **Wall time:** indexing, Tier 0 and the Tier 1 fill took about 6 to 7 minutes before the agent started, and 13
  for umami, whose fill asked the most cards. umami's build and judging took about 43 minutes in all.

## Agent runs happen only when required

Agent runs cost time, and on the subscription they share capacity with everything else. So:

- A build or judge run happens **on request**, never as a side effect of another step.
- A run is **never repeated** for an experiment, corpus and suite version already run: results are
  kept, keyed by experiment (its configuration and agent model), corpus, suite `version` and the
  suite's fingerprint, and a request that matches one is answered from it. An edited suite has a new
  fingerprint and needs a new judge run.
- Per-card runs follow the same rule: `classify.ts` resumes and skips cards it has, and paid runs
  stop at `--max-usd`.

## Limits

- **Three corpora decide.** Three repositories (a React UI, a Go service, a Next.js app) are a small
  and particular sample. A verdict on them is a verdict on that mix.
- **The judge is a model.** Its reading of `yes_when` is a judgement. The evidence pointers narrow
  it but don't remove it.
- **The suites are new.** They are written once, by an agent, and checked against the code; they
  have not been through the rounds of review the review question bank has. Expect versions.
- **Completeness is not correctness.** A model can answer every question and still place an element
  wrongly; the per-card measures are what watch for that, and only on the sampled cards.
- **Gold is agreement, not truth**, as above.

## Where things are

| What                             | Where                                                                                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Corpus roles                     | `data/<corpus>/meta.json` (`held_out`, `seen`), `lib/corpora.ts`                                              |
| Whole-repository clones          | `bun corpora.ts --fetch`, `~/workspace/eval-corpus/<corpus>`                                                  |
| Question suites and their format | `data/<corpus>/completeness/suite.json`, the README's "Completeness questions"; `bun completeness.ts --check` |
| The judge and its verdicts       | `judge.ts`, `lib/judge.ts`, the README's "Judging completeness"; `experiments/judgments/`                     |
| Per-card measures                | `held-out.ts`, `compare.ts`, `report.ts`                                                                      |
| Building a corpus's model        | `build-model.ts`, `lib/corpus-build.ts`; the README's "Building a corpus's model"                             |
| Comparing with the baseline      | `compare-experiment.ts`, `lib/comparison.ts`; the README's "Comparing an experiment with its baseline"        |
| Every experiment and its result  | `experiments/experiments.md`, generated from the registry (`lib/experiment-list.ts`)                          |
| The measurements so far          | [TIER1_CALIBRATION.md](TIER1_CALIBRATION.md)                                                                  |
| The review question bank         | [REVIEW_QUESTION_BANK.md](REVIEW_QUESTION_BANK.md)                                                            |

All paths are under `cli/scripts/classify-eval/` unless they say otherwise.

## References

- Michael Grüninger and Mark S. Fox, "Methodology for the Design and Evaluation of Ontologies",
  IJCAI-95 Workshop on Basic Ontological Issues in Knowledge Sharing, 1995.
- Lianmin Zheng et al., "Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena", NeurIPS 2023
  Datasets and Benchmarks.
- Quinn McNemar, "Note on the sampling error of the difference between correlated proportions or
  percentages", Psychometrika 12, 1947.
- Edwin B. Wilson, "Probable inference, the law of succession, and statistical inference", Journal
  of the American Statistical Association 22, 1927.
