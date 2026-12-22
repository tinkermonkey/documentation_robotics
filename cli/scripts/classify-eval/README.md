# Classification eval harness

Experimental tooling for Phase 0 of [docs/EXTRACTION_STRATEGY.md](../../../docs/EXTRACTION_STRATEGY.md):
can a decision model (Cloudflare Clef, Jev) or a small Claude model classify code symbols
into Documentation Robotics layers and element types from a graph-derived "state card",
and how well calibrated are its probabilities?

It is a self-contained package (own `package.json`, run with `bun`) so it can track the
current Anthropic SDK without touching the CLI's dependencies. It imports the CLI's
`StdioClient` to talk to codebase-memory-mcp (CBM), and builds cards and facts with the CLI's
card module (`cli/src/analyzers/cards/`), the code `dr analyzer classify` runs: `cards.ts` only
chooses which symbols get a card, and source is read from the corpus by line range (`--root`).
The committed card sets were sampled under CBM 0.10 and rebuilt for the same symbols on CBM 0.12.1
(2026-11-05) with `rebuild-cards.ts`, which keeps each card's id so the gold labels stay valid;
the 0.10 cards, facts and edges are kept beside them as `*@cbm010.jsonl`. dr-cli's cards were
rebuilt from a checkout of `cli/` at the commit they were sampled from (`meta.json` says which).

The decision-model backends run the CLI's Tier-1 code (`cli/src/analyzers/classifier/`,
[TIER1_DESIGN.md](../../../docs/analyzers/TIER1_DESIGN.md)): the provider adapters from its registry,
the question builders (`--qset`, default the CLI's current question set) and two-stage `askCard`, the criteria (`criteria.ts`, from the CLI's
bundled spec) and the state (`state.ts`). `lib/spec.ts` and `lib/state.ts` re-export them, and
`backends/clef.ts` is a thin adapter, so what the harness measures is what the CLI sends.

## Measures and corpora

What "extraction improved" means, and how an extraction experiment is measured against the baseline
(end to end, per card, and cost), is in
[docs/analyzers/EXTRACTION_EVALUATION.md](../../../docs/analyzers/EXTRACTION_EVALUATION.md).

Each corpus's role is recorded in its `data/<corpus>/meta.json` and read through `lib/corpora.ts`:
**held out** (`held_out: true`: jaeger-ui, miniflux, umami) decide a verdict; **seen** (`seen: true`:
viewer, eshop, read while the declared-shape gold revision was drawn up) are reported beside it and
never trained on; the rest (dr-cli, fastapi, petclinic) are **in-sample**.

```bash
bun corpora.ts                     # each corpus, its role, and its whole-repository clone
bun corpora.ts --fetch             # clone each held-out corpus at source_commit (idempotent, never deletes)
bun corpora.ts --fetch --corpus viewer,eshop --dir /path   # other corpora, another folder
```

Clones go to `~/workspace/eval-corpus/<corpus>`, shared by every session and checkout
(`DR_EVAL_CORPUS_DIR` or `--dir` to change it). A folder already there is left alone.

## Pipeline

```
cards.ts     CBM graph  ->  data/<corpus>/cards.jsonl      symbol state cards
label.ts     Claude     ->  data/<corpus>/gold.jsonl       gold labels (full context, Batch API)
classify.ts  backend    ->  data/<corpus>/pred-<b>.jsonl   predictions from a state card
report.ts               ->  data/<corpus>/report.md        accuracy, calibration, thresholds, cost
```

Cards and gold labels are committed: they are the dataset. Corpora are cloned under
`eval-corpus/` at the repo root (gitignored).

## Setup

```bash
cd cli/scripts/classify-eval && bun install
```

Credentials come from the repo-root `.env` (gitignored):

- `ANTHROPIC_API_KEY` for `label.ts` and the `claude-*` backends
- `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` (Workers AI permission) for `cloudflare:clef` /
  `cloudflare:clef-flash` (aliases `clef` / `clef-flash`; their predictions keep the `pred-clef*.jsonl`
  names, and record `provider` and `qset`)
- `OPENROUTER_API_KEY` for `openrouter:<model>@<upstream>` (OpenRouter's Decisions API, alpha)

`codebase-memory-mcp` must be on `PATH`.

## Usage

```bash
# 1. Build cards (indexes the repo with CBM if needed); rebuild-cards.ts redoes the same symbols
#    after a CBM upgrade: bun rebuild-cards.ts --corpus fastapi --out cards@rebuilt.jsonl
bun cards.ts --corpus dr-cli --root /abs/path/to/documentation_robotics/cli --include "src/**" --limit 300
bun cards.ts --corpus fastapi --root /abs/path/to/eval-corpus/full-stack-fastapi-template --limit 200

# 2. Gold labels (Opus, high effort, Batch API at half price)
bun label.ts --corpus dr-cli --submit
bun label.ts --corpus dr-cli --status
bun label.ts --corpus dr-cli --fetch
bun label.ts --corpus dr-cli --sync --limit 5     # direct calls, for testing prompts
bun label.ts --corpus viewer --estimate --charter  # cost before labelling (free token counts): Batch API
                                                  # best / expected / worst case, and --sync with a warm cache
bun label.ts --corpus viewer --sync --charter --max-usd 14   # direct calls, the first alone to write the
                                                  # cache; stops starting requests at --max-usd

# 3. Classify with each backend (only cards that have gold labels, resumable)
bun classify.ts --corpus dr-cli --backend cloudflare:clef-flash
bun classify.ts --corpus dr-cli --backend cloudflare:clef
bun classify.ts --corpus dr-cli --backend claude-haiku --effort low

# 4. Report
bun report.ts --corpus dr-cli

# Tier 0 (Phase 2): structural facts per card, the cbm analyzer's rules against gold, rules in the run
bun facts.ts --corpus fastapi                     # decorators, importers, methods, usage -> facts.jsonl
bun tier0-report.ts                               # free: each rule's agreement with gold -> data/tier0-report.md
bun classify.ts --corpus fastapi --backend clef --kind-narrow --tier0 --tag v2-kind-tier0
bun compare.ts --corpus fastapi --a clef@v2-kind-base --b clef@v2-kind-tier0 [--exclude-revised]   # paired test
bun classify.ts --corpus viewer --backend claude-haiku --effort medium --kind-narrow --tier0 --tag <tag> --max-usd 0.40
                                                  # a Claude baseline on Clef's terms: rules decide, narrowing is a note after the state
bun agreement-report.ts --a clef@<tag> --b claude-haiku@<tag> [--b2 claude-haiku@<second take>]
                                                  # free: B's accuracy beside A's, and "A and B agree" as a gate beside A's bands
                                                  #   -> data/agreement@<b>.md (TIER1_CALIBRATION.md section 11)
bun rerun-plan.ts                                 # free: cards today's Tier-0 rules route differently, criteria digest then and now, cost to re-ask
bun edges-cache.ts                                # CBM edges between cards -> data/<corpus>/edges.jsonl (reads the index read-only)
bun edges-report.ts --pred clef@v2-kind-tier0     # free: what the edge mapping produces -> data/edges-report.md
                                                  #   (--gate: with the call-edge evidence gate, as codebase_extract runs)
bun call-gate-report.ts                           # free: the call-edge evidence gate on hand-checked CALLS edges (data/call-edges-truth.jsonl)
bun clusters.ts --fetch --corpus fastapi          # get_architecture clusters per card -> data/<corpus>/clusters.jsonl (dr-cli: --root <checkout>)
bun clusters.ts                                   # free: cluster evidence against gold -> data/clusters-report.md
bun gold-revise.ts --corpus fastapi --dry-run     # labelling-policy revision of gold (keeps gold@pre-handlers.jsonl)
bun gold-revise.ts --corpus viewer --revision declared-shape --dry-run
                                                  # the 2026-11-17 rulings, from data/gold-revision@declared-shape.json
                                                  #   (keeps gold@pre-declared-shape.jsonl; TIER1_CALIBRATION.md section 12)
bun gold-revise.ts --corpus viewer --revision store --dry-run
                                                  # the 2026-11-18 store ruling, from data/gold-revision@store.json
                                                  #   (keeps gold@pre-store.jsonl; TIER1_CALIBRATION.md section 14)

# Infrastructure (inventory step 9): CBM Table/Resource/Image/Chart/Process nodes against hand-labelled
# data/<corpus>/infra-gold.json, through the CLI's extraction over the live index -> data/infra-report@<tag>.md
bun infra-report.ts                               # current spec/dist/analyzers/cbm.json, tag "after"
bun infra-report.ts --mapping /path/to/old/cbm.json --tag before
```

Compare configurations with `compare.ts`, not by eyeballing accuracy: Clef is deterministic, and at
a few hundred cards a difference of a few cards is sampling error (binomial standard error about 2.3
points at 300 cards). Rule-decided cards are not asked significance or concerns; `report.ts` counts
them separately and scores those columns on model-asked cards only.

Further `classify.ts` flags: `--tier0` applies the Tier-0 rules from `spec/dist/analyzers/cbm.json`
(engine: `cli/src/analyzers/tier0-rules.ts`), so a deciding rule answers without a model call and a
narrowing rule restricts the layer and type choices (a Claude backend, which has no option list, is
sent the narrowing and `--kind-narrow`'s types as a note after the state); `--max-usd n` stops
starting requests once the run has cost that much (rerun to resume); `--facts` adds the `facts.jsonl` facts and a
placement line to the state; `--criteria core` drops the "Use X instead when" sentences from the
element-type criteria (they remain in `x-dr-distinguish`). Facts live beside the cards, not in
them, so adding facts never resamples cards and the gold labels stay valid. These flags are
builder options of the CLI's question set; a decision-model prediction records the variant as
`qset` (`dr-qset-2` is `--kind-narrow`, full criteria, no facts, no charter; `dr-qset-2+core`, and
so on).

`--qset <id>` picks the question set; the default is the CLI's current one, `dr-qset-2` (the
line-free, sorted-neighbour state of TIER1_DESIGN.md section 3.3, current since 2026-11-14, see
[TIER1_CALIBRATION.md](../../../docs/analyzers/TIER1_CALIBRATION.md)). `dr-qset-1`, with the line
range and the card's neighbour order, is the configuration of the committed `*@cbm012-kind-tier0`
runs: rerun it with `--qset dr-qset-1`. The flag only changes what a decision model is sent: the
`claude-*` baselines always get the `dr-qset-1` state (line range, the card's neighbour order), so
their runs stay comparable with the committed ones, and they refuse `--qset`.
`dr-qset-3` is `dr-qset-2` with `message` added to the Class kind list (issue #1148); it is registered
for the harness but not current, and has no thresholds yet (suggest mode). Its paired run against
`dr-qset-2` is the next paid step: `--qset dr-qset-3 --tag <tag>`, then `compare.ts`. Free beforehand:
`bun kind-reach-report.ts` (which gold types each set's kind lists can offer; `DR_EVAL_FILE_CARDS=1` to
count file cards), see [TIER1_CALIBRATION.md](../../../docs/analyzers/TIER1_CALIBRATION.md) section 16.
Predictions made since record `spec_version`, the version of the spec the criteria came from.

`--spec-dist <dir>` builds criteria and Tier-0 rules from another compiled spec, to rerun a
committed configuration against the spec it was measured on (bf34d9b8's `spec/dist` is spec 0.10.0,
which every `cbm012` run used):

```bash
git archive bf34d9b8 spec/dist | tar -x -C /tmp/spec-bf34d9b8
bun classify.ts --corpus dr-cli --backend cloudflare:clef --kind-narrow --tier0 --qset dr-qset-1 \
  --spec-dist /tmp/spec-bf34d9b8/spec/dist --tag cbm012-kind-tier0-port
bun compare.ts --corpus dr-cli --a clef@cbm012-kind-tier0 --b clef@cbm012-kind-tier0-port

# dr-qset-2 against dr-qset-1, paired (the measurement behind the switch)
bun classify.ts --corpus dr-cli --backend cloudflare:clef --kind-narrow --tier0 --qset dr-qset-2 \
  --spec-dist /tmp/spec-bf34d9b8/spec/dist --tag cbm012-kind-tier0-qset2
bun compare.ts --corpus dr-cli --a clef@cbm012-kind-tier0 --b clef@cbm012-kind-tier0-qset2
```

## OpenRouter runs

`--backend openrouter:<model>@<upstream>` asks OpenRouter's Decisions API through the CLI's
`openrouter` adapter, pinned to one upstream: every request carries `provider.only: [<upstream>]`,
`allow_fallbacks: false` and `data_collection: "deny"`. A response from another upstream (`routing`),
a changed response shape (`api`), a refused key (`auth`) or no credits (`payment`) stops the run:
the rest of the pool is skipped and `classify.ts` exits 3 naming the reason (rerun to resume once
fixed); other failures are recorded per card as before, and what a failed call was billed counts in
`cost_usd` and the total. The upstream is an OpenRouter provider slug (the model's page on openrouter.ai lists them):
`cloudflare`, `primeintellect`, `deepinfra/fp8` for Clef, `typesafe` for Jev. Predictions go to
`pred-openrouter-<model>-<upstream>[@<tag>].jsonl` with `/` as `_`, and record `provider`
(`openrouter`), `upstream` (the pinned slug), `model`, and `served_by` (the upstream and model each
response named); `cost_usd` is OpenRouter's own `usage.cost`. `compare.ts`, `report.ts` and
`fit-thresholds.ts` print each run's serving and refuse a file that mixes providers or upstreams, so
runs from different adapters stay apart: compare them as two files.

```bash
# The design's OpenRouter runs (TIER1_DESIGN.md section 5), on the committed qset-2 configuration
# (spec 0.10.0 pinned as for the Workers AI run). Smoke-test with --limit 3 and --dry-run first.
bun classify.ts --corpus dr-cli --backend openrouter:cloudflare/clef@cloudflare --kind-narrow --tier0 --qset dr-qset-2 \
  --spec-dist /tmp/spec-bf34d9b8/spec/dist --tag cbm012-kind-tier0-qset2
bun compare.ts --corpus dr-cli --a clef@cbm012-kind-tier0-qset2 --b openrouter-cloudflare_clef-cloudflare@cbm012-kind-tier0-qset2
bun classify.ts --corpus dr-cli --backend openrouter:cloudflare/clef@deepinfra/fp8 ...   # fp8
bun classify.ts --corpus dr-cli --backend openrouter:typesafe/jev-1.14@typesafe ...       # Jev
bun report.ts --bands --run openrouter-typesafe_jev-1.14-typesafe@cbm012-kind-tier0-qset2
bun fit-thresholds.ts --run openrouter-typesafe_jev-1.14-typesafe@cbm012-kind-tier0-qset2 \
  --spec-version 0.10.0 --type-precision 0.88 --none-precision 0.9
```

## Bands and default thresholds

Tier 1 sorts each asked card into a band (accept, not-element, escalate) by thresholds per question
set and model; `DEFAULT_THRESHOLDS` in `cli/src/analyzers/classifier/bands.ts` holds DR's defaults
([TIER1_DESIGN.md](../../../docs/analyzers/TIER1_DESIGN.md) section 6; the measurements are in
[TIER1_CALIBRATION.md](../../../docs/analyzers/TIER1_CALIBRATION.md)). Both scripts read a run's
predictions across the corpora, model-asked cards only, and band them with the CLI's `bandOf`:

```bash
# Band report: precision and coverage curves over each band's threshold (accept: T_layer 0.5-0.8 by
# T_type 0-0.6; not-element: T_none 0.3-0.9), Wilson 95% intervals, and per 1,000 asked cards the
# cards removed, wrong elements staged and real elements hidden; pooled and per corpus, the default
# thresholds marked. --qset for runs made before predictions recorded it. -> data/bands@<run>.md
bun report.ts --bands --backend cloudflare:clef --tag cbm012-kind-tier0 --qset dr-qset-1

# Proposed defaults: the grid point meeting the precision targets with the most coverage, printed
# with its fit record (run, corpora and card counts, spec version, date, targets, fit "in-sample").
# --scope each-corpus (default: pooled and in every corpus) or pooled; --bound point (default) or
# wilson-lower; --spec-version for runs that don't record it. It never edits bands.ts.
bun fit-thresholds.ts --backend cloudflare:clef --tag cbm012-kind-tier0 --qset dr-qset-1 \
  --spec-version 0.10.0 --type-precision 0.88 --none-precision 0.9
```

Both also take `--run <backend@tag>` (a prediction file stem, as `compare.ts` does) instead of
`--backend` and `--tag`, and `--corpora a,b` to limit the corpora. A prediction whose model call
failed counts as asked and escalated (a resumed run's later answer replaces it). A run of a harness
variant (`+no-kind`, `+core`, `+facts`, `+charter-*`) is flagged in the report, and
`fit-thresholds.ts` refuses it unless `--force`: production never sends a variant.

The band statistics (`wilson`, the band points, `fit`) have unit tests in the CLI's suite,
`cli/tests/unit/scripts/classify-eval-bands.test.ts` (`npm run test:unit` in `cli/`, or
`bun test tests/unit/scripts/classify-eval-bands.test.ts`).

## The held-out corpus (B5)

`data/viewer` is the viewer codebase (tinkermonkey/documentation_robotics_viewer, `src/**`, at the
commit in its `meta.json`), the held-out corpus of TIER1_DESIGN.md section 6: labelled with
`label.ts` like the others, and **not read while writing Tier-0 rules, question sets, criteria or
thresholds**. Fit on the three in-sample corpora only (`report.ts` and `fit-thresholds.ts` default to
them); then score the defaults on the viewer. (Since 2026-12-13 the viewer is a seen corpus and
`held-out.ts` defaults to jaeger-ui, miniflux and umami: see "Measures and corpora". A seen corpus
named with `--corpus` gets rows of its own and never enters the pooled rows, the `heldOut` record or
a verdict, so `--corpus viewer` alone now reports the viewer's numbers with no verdict.)

```bash
bun classify.ts --corpus viewer --backend cloudflare:clef --kind-narrow --tier0 --qset dr-qset-2 --tag <tag>
bun held-out.ts --run clef@<tag> --corpus viewer       # -> data/held-out@clef@<tag>.md
bun held-out.ts --run clef@<tag> --corpus viewer --thresholds 0.6,0.4,0.6   # other thresholds, for comparison
bun report.ts --bands --run clef@<tag> --corpora viewer     # its curves -> data/bands@clef@<tag>@viewer.md
bun tier0-report.ts --corpus viewer --out data/tier0-report@viewer.md
```

`held-out.ts` reports layer and end-to-end type accuracy and both bands with Wilson intervals, beside
the in-sample corpora, then the ranking quality of each band against the escalate band (`RANKING_TARGETS`
and `rankingMeets`, `bands.ts`: the measure for suggestions, #1602), then the legacy verdict of the
CLI's `heldOutVerdict` (stage and hide modes, which predate the founding rule) under
`TIER1_TARGETS` and `HELD_OUT_RULE` (`lower-bound`, each band at least `HELD_OUT_MIN_CARDS`), and
under alternative targets and the `within-interval` alternative. It prints the `heldOut` record for
`DEFAULT_THRESHOLDS` (counts, serving, criteria digest; predictions record `criteria_digest` since
2026-11-16); marking a default `held-out` (stage mode) is a separate, deliberate edit of `bands.ts`.

`bun gap-analysis.ts --run clef@<tag>` (`--held-out viewer`, `--ui-corpora viewer`) breaks the bands
at the defaults down by symbol kind, predicted layer and code part (fastapi's `frontend/` and the
`--ui-corpora` as UI client code), re-weights in-sample precision to the held-out band's mix, measures
the fit's optimism in-sample (leave one corpus out, out-of-bag bootstrap), scores the held-out corpus
across the in-sample fit's bootstrap distribution, and compares the relabelled in-sample cards against
both golds -> `data/gap-analysis@<run>@<held-out>.md` (TIER1_CALIBRATION.md section 8). Analysis only.

More held-out corpora (TIER1_CALIBRATION.md section 9): `data/jaeger-ui`, `data/miniflux` and
`data/eshop`, labelled with today's prompt and scored with `bun held-out.ts --run clef@<tag> --corpus <c>`
(-> `data/held-out@<run>@<corpus>.md`), or together, `--corpus viewer,jaeger-ui,miniflux,eshop`: one
record over the corpora, verdicts per band under `HELD_OUT_POOLING` (`pooled-with-floor`) and the
alternatives, and the mode each gives (stage, hide or suggest). (That pooling is how the record was
made before 2026-12-13; today viewer and eshop are seen and report apart.) `data/umami` was a candidate (cards and facts
only) until 2026-11-17, when it was labelled and scored after the rules, criteria and thresholds of that day were
merged (TIER1_CALIBRATION.md section 13); the shipped record is over all five:
`--corpus viewer,jaeger-ui,miniflux,eshop,umami`. None is read while writing rules, question sets, criteria
or thresholds. `bun label.ts --corpus <c> --estimate --charter` costs labelling one.

The in-sample corpora's `gold.jsonl` is the 2026-11-16 relabel, made with today's prompt (the held-out
corpora's) and then given the "handlers" revision (`gold-revise.ts`); October's labels are
`gold@october.jsonl` (TIER1_CALIBRATION.md section 10). `report.ts --bands`, `fit-thresholds.ts`,
`fit-stability.ts`, `held-out.ts` and `gap-analysis.ts` take `--gold october` to score the in-sample
cards against them, which reproduces sections 1-8 (their output files get `@gold-october`; section 9's
files carry `@gold-relabel-full`, the relabel's name before it became `gold.jsonl`). `label.ts
--estimate` calibrates the Batch API cache-hit rate on `gold@october.jsonl`, the Batch-labelled sets.

Since 2026-11-17 every corpus's `gold.jsonl` also carries the "declared-shape" revision
(`gold-revise.ts --revision declared-shape`): the maintainer's rulings that a declared shape is an
object schema, a service's contract is the service, and a message is an `application.message`
(TIER1_CALIBRATION.md section 12). The labels before it are `gold@pre-declared-shape.jsonl` in the
five corpora it changed, and `data/gold-revision@declared-shape.json` lists each changed card with
the clause that moved it, and the interfaces it deliberately left as not-elements. The list was
drawn up by reading the held-out corpora's cards too: the viewer and eshop are no longer unseen.
umami's entries were added before Clef was run on it, and its figures are the same against its
unrevised labels. The current run is `clef@cbm012-kind-tier0-qset2-spec013-domain`: the same rules, gold and
thresholds on the definitions as reworded on 2026-11-18 (TIER1_CALIBRATION.md section 14).

Since 2026-11-18 the viewer's `gold.jsonl` also carries the "store" revision (`gold-revise.ts --revision
store`, list in `data/gold-revision@store.json`, previous labels `gold@pre-store.jsonl`): a state container
whose actions only manage its own state is an `application.dataobject`, and one whose actions call services
or do I/O stays an `application.applicationcomponent`. Ten viewer cards change; the list's `kept` entries
say which stores were left and why. No other corpus has a card it changes.

Since the same day file cards are out of the scored set (TIER1_CALIBRATION.md section 15). A file is where
an element was found, never a candidate element, so extraction builds no card for the code graph's `Module`
node and Tier 1 is never asked about one. The corpora's `cards.jsonl`, gold and predictions still hold their
file cards (449 of 2,106); every script that reads gold leaves them out (`withoutFileCards` in
`lib/bands.ts`), and `classify.ts` no longer sends them to a model. `DR_EVAL_FILE_CARDS=1` keeps them, to
reproduce sections 1 to 14.

Two more checks of a fit or a configuration: `bun fit-stability.ts --run clef@<tag> --type-precision
0.88 --none-precision 0.9` (each corpus's margin at the fit, the threshold range that gives the same
bands, leave-one-corpus-out fits and a bootstrap), and `bun compare.ts --corpus dr-cli,fastapi,petclinic
--a ... --b ...` (one paired test pooled over the corpora).

## Completeness questions (#2003)

An experiment's end-to-end measure: a Claude Code agent builds a model of a held-out corpus's whole
repository from the experiment's extraction, and a judge agent answers that corpus's **completeness
questions** against it. A question counts when the judge can answer it "yes" with confidence; completeness
is the share of a suite answered that way. The idea follows the architecture review question bank
(`cli/scripts/assess-eval/questions.json`, [REVIEW_QUESTION_BANK.md](../../../docs/analyzers/REVIEW_QUESTION_BANK.md)),
whose generic questions every repository gets, and adds what only one codebase can be asked: its own
features, endpoints, tables, jobs and deployment, named.

Each held-out corpus has one suite, `data/<corpus>/completeness/suite.json` (jaeger-ui, miniflux, umami;
the test fails if a corpus the registry holds out has none).
**The suites are held out**: never read while writing extraction rules, question sets, criteria or
thresholds, and never shown to the agent that builds the model (only the judge reads them), or the
measure would teach to the test. Their evidence paths are relative to the corpus clone, found as
`bun corpora.ts` finds it (`--dir`, else `DR_EVAL_CORPUS_DIR`, else `~/workspace/eval-corpus/<corpus>`)
and checked out at the suite's `source_commit` (`bun corpora.ts --fetch` puts it there).

```bash
bun completeness.ts --check [--corpus miniflux] [--dir <clones>]
# -> each suite's version, fingerprint and question count by area; exits 1 on a format error, a clone
#    that is missing or at another commit, or an evidence path that isn't in the clone
```

The format, `dr-completeness-suite/1` (types and validator: `lib/completeness.ts`; unknown keys are rejected):

| Field                                                    | Meaning                                                                                                                                                                                                                                                              |
| -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`, `corpus`, `source_repository`, `source_commit` | The format id, and the corpus and commit, which must match `data/<corpus>/meta.json`.                                                                                                                                                                                |
| `version`                                                | An integer, bumped on any edit that changes a question. The unit test records each suite's version and fingerprint, so an edit without a bump fails it.                                                                                                              |
| `held_out`, `note`                                       | Always `true`, and the held-out statement with how the suite was written.                                                                                                                                                                                            |
| `questions[].id`                                         | `<area>-<NN>`: unique, stable across versions, never reused.                                                                                                                                                                                                         |
| `questions[].area`                                       | `purpose`, `structure`, `features`, `user-flows`, `ui`, `api`, `data`, `async`, `request-path`, `deployment`, `dependencies`, `configuration`, `security`, `observability` or `testing`.                                                                             |
| `questions[].question`                                   | One question a real user of an architecture model of this codebase needs answered. It names no DR type and never says how a symbol should be classified.                                                                                                             |
| `questions[].yes_when`                                   | What a confident "yes" rests on in this codebase: the named things a complete answer accounts for.                                                                                                                                                                   |
| `questions[].detail`                                     | Optional: finer points the code shows, for the judge to check the model's answer is right. Missing one does not make the answer "no": only `yes_when` decides.                                                                                                       |
| `questions[].evidence`                                   | Pointers the judge checks the model against: `kind` (`file`, `dir`, `symbol` as `path#Name`, `route`, `table`, `service`, `env`, `config`), `ref`, optional `note`. File, dir and symbol paths must exist in the clone, and a symbol's name must appear in its file. |
| `questions[].bank`                                       | Optional: the generic bank question it instantiates (`Q1`..`Q14`).                                                                                                                                                                                                   |
| `questions[].layers`                                     | Optional: where in a DR model a reader would look first. A reading hint for the judge, not a modelling rule.                                                                                                                                                         |

Each question stands on its own. The judge answers from the model, and uses the code and the evidence
only to check that the model's answer is right and complete: an answer found only in the code is not a
"yes". `yes_when` sets the bar at the grain of an architecture model (the parts, how they connect, and
what each is for), not of the code: the code-level particulars are in `detail`, so a model that holds the
architecture but not every header name or keyboard shortcut can still answer "yes". A count in `yes_when`
is the population at `source_commit` ("the 12 queues"): the answer accounts for all of it, by name or by
the groups `yes_when` names. A judge result is cached per experiment, corpus, suite `version` and `suiteFingerprint` (a hash of
the corpus, commit and questions), so an edited suite never reuses an old answer.

The suites were drafted on 2026-12-13 by one Claude Code subagent per corpus (Sonnet) from a full read
of its repository. An Opus pass per corpus then checked every claim against the code at `source_commit`,
dropped overlap, added what no question reached, and split each criterion into the architecture-grain
`yes_when` and the code-grain `detail`. jaeger-ui has 35 questions, miniflux 36 and umami 36.

## Judging completeness (#2002)

The judge is a Claude Code agent that answers a held-out corpus's suite against the DR model an experiment ended
with, checking the model against the corpus's code. Completeness is the share of questions it answers "yes" with
confidence. It runs only when asked.

```bash
bun judge.ts run --experiment <id> --corpus miniflux --dry-run        # the command, the caps and the prompt; nothing runs
bun judge.ts run --experiment <id> --corpus miniflux                  # judge the experiment's model of miniflux
bun judge.ts run --experiment <id> --corpus miniflux --model <dir>    # a model folder the entry doesn't name yet
bun judge.ts run --experiment <id> --corpus miniflux --resume         # ask only what a capped session left unanswered
bun judge.ts run --experiment <id> --corpus miniflux --force          # judge anew (a new run number)
bun judge.ts run --experiment <id> --corpus miniflux --force --only data-01,api-01  # a new run asking only these (incomplete)
bun judge.ts score --experiment <id>                                  # completeness per corpus and pooled
```

**What it reads.** The model is `--model` (a `documentation-robotics/` folder, or the project folder holding one),
else the entry's latest `model` output for the corpus (`{ kind: "model", corpus, path }`, which the builder
records; a path outside this directory is kept absolute). When the builder's `endToEnd.builds` records the build
whose `modelDir` that is, the judgment names it (`buildId`), the build's `corpusCommit` must be the suite's
commit, and the dr server reads the model with the build's own `dr` unless `--dr` is given. The judge decides
nothing about baselines: a test build or a `testRun` entry is judged like any other, and the comparison report
leaves it out. The code is the corpus clone (`--dir`, else `DR_EVAL_CORPUS_DIR`,
else `~/workspace/eval-corpus`), which must be at the suite's `source_commit`. The agent model is `--agent-model`,
else the experiment's configured one, else `opus`.

**The session.** One `claude -p` session per run, through assess-eval's invoker (`step-a-claude.ts`), sealed:

- on the subscription: what sends Claude Code to paid access is left out of its environment (`ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `_VERTEX`, `_FOUNDRY`), and a session
  whose start reports any auth source but `none` (the subscription's login) is ended there, before it spends
  anything;
- with its MCP servers up: a session whose start reports the dr or codebase-memory server not `connected` is ended
  there too, so a judge that can't read the model never records a judgment of "no";
- no user, project or local settings (`--setting-sources ""`), so none of the maintainer's plugins, hooks or memory
  files reach it;
- the dr server (the model, read tools only: `model_*` reads and `spec_type`) and the codebase-memory server (the
  code graph) as its only MCP servers, Read, Grep and Glob as its only built-in tools, anything else refused
  (`--permission-mode dontAsk`);
- caps: `--max-turns` (default 400 Claude Code assistant messages) and `--timeout-min` (default 90). A session at a
  cap gets SIGTERM, then SIGKILL 10 s later if it hasn't closed.

The model must have no changeset active: dr reads would show the model with it applied, which the model's hash
doesn't cover, so the judge refuses until it is landed or deactivated.

**How it judges.** The prompt (`buildJudgePrompt` in `lib/judge.ts`) asks it to answer from the model and check
the answer against the code. An answer found only in the code is "no". `yes_when` is the bar, at the grain of an
architecture model. A count in `yes_when` is the whole population at the commit, accounted for by name or by a
named group that plainly covers it; the model need not state the number. Where the code shows a different
population, the judge goes by the code and says so in `suite_note`. `detail` checks that a yes is right, but a
missing detail never turns a yes into a no. A demanding `yes_when` (umami `configuration-01`, miniflux
`testing-01`) is held like any other, neither lowered nor raised.

**Verdicts.** The judge writes one JSON line per question as soon as it decides it, so a session cut off by a cap
keeps what it decided:

```json
{
  "question": "data-01",
  "answer": "no",
  "confidence": "high",
  "basis": "...",
  "elements": ["data-store.collection.feeds"],
  "code": ["internal/database/migrations.go"],
  "missing": ["10 of the 14 tables"],
  "suite_note": ""
}
```

`answer` is `yes` or `no`. `confidence` is `high` (it found the model's answer, or its absence, and checked it
against the code), `medium` (it checked most of it) or `low` (it couldn't settle it). **A question counts when
it is answered yes at high or medium confidence.** A low-confidence yes, a no and an unanswered question count
as not yes. The last line for a question wins. A line that breaks the contract is reported and not kept, and its
question stays unanswered. A verdict is read wherever it sits on its line (after a list marker, a number or a label,
inside backticks). That covers an id it wasn't asked, another answer or confidence, no basis, and a yes
that cites no model element. A placeholder in a list ("none", "n/a", "-") is dropped, so it never counts as a citation.

**What is recorded.** The verdicts file is
`experiments/judgments/<experiment>/<corpus>.v<version>.<fingerprint>.<agent model>[.r<n>].json` (format
`dr-completeness-verdicts/1`). It holds every suite question in suite order with its `area`, whether it counted,
and its verdict or `null`, so the comparison with a baseline can pair questions. The entry gets:

- `endToEnd.judgments`: per judgment, the key, run, status (`complete` or `incomplete`), the model folder and its
  hash, the build it came from, the clone and commit, the verdicts path, the counts and completeness, and each session;
- a `verdicts` output;
- `cost.judge`: every judgment's sessions summed.

Each session records its id (its transcript is under `~/.claude/projects`), how it stopped, the questions asked
and answered, unusable lines, the model and auth source Claude Code reported, turns, input, output and cache
tokens, Claude Code's duration and the wall time, the MCP servers' status at start, and the list-price cost Claude
Code reports (nothing is billed on the subscription). A session ended at a cap writes no result line: its tokens
are summed from its own messages and it has no list price. The judgment is written before the session starts, so a run that dies leaves an incomplete
judgment that `--resume` continues.

**Only when required.** A judgment is keyed by experiment, corpus, suite `version` and `suiteFingerprint`, and
agent model. A complete one is never judged again unless `--force`. An incomplete one continues only with
`--resume`, and only on the same model: the model's hash (its files, without `changesets/`) is recorded, and a
changed model needs `--force`.

**Scoring.** `score` reads the latest run of each key on one agent model. It reports completeness per corpus, with
per-area counts in the verdicts file, and pooled over the complete judgments, each with a Wilson 95% interval.
Incomplete judgments are listed but never pooled. A corpus is pooled once: its complete judgment on its latest
suite version. Two complete judgments on different fingerprints of that version pool neither, and say so.

**What it cost on a test run.** On a hand-built 21-element model of miniflux (a scratch copy, not an experiment's
model), Opus answered all 36 questions in one session: 5 turns, 54 s, about 451k cache-read and 119k
cache-written input tokens and 6.7k output tokens (list price $1.17, not billed on the subscription). Every answer
was no, each citing the nearest elements and the code it checked. With the CLI's flags added to the model, a
re-judge of `deployment-03` answered yes (high), checked flag by flag against `internal/cli/cli.go`. A larger model
will take more turns: the cost grows with what there is to read.

Tests: `cli/tests/unit/scripts/classify-eval-judge.test.ts`; the shared invoker's in `assess-step-a-runner.test.ts`.

## Running an extraction experiment

An experiment is a CLI worktree or fork with a different extraction capability: a commit of the CLI.
`experiment.ts` sets it up, runs **its own** `classify.ts` per card, and records it in a committed registry,
so no experiment runs twice (#1900). It is maintainer tooling beside the product and changes nothing in the CLI.

```bash
# an experiment: a worktree path (at its HEAD, which must be committed), a branch of this repository,
# or a fork (a git URL at --ref, default its HEAD). Compare against origin/main, not a stale local main.
bun experiment.ts run /path/to/cli-worktree --changes "Tier 0 reads Electron ipcMain handlers" --dry-run
bun experiment.ts run my-branch --changes "cluster evidence in the state" --max-usd 0.60
bun experiment.ts run https://github.com/someone/documentation_robotics.git --ref v0.20.0 \
  --changes "upstream release, for the record" --name upstream-0-20
bun experiment.ts run my-branch --changes "..." --seen          # also viewer and eshop (in-sample: "seen")
bun experiment.ts run my-branch --resume                         # continue a stopped or capped run (same flags as the first run)
bun experiment.ts run my-branch --changes "..." --force         # run the same commit and configuration again, as a new entry
bun experiment.ts run main --changes "Baseline on CBM 0.13.0" --record-baseline   # mark it as its arm's baseline (see below)
bun experiment.ts setup my-branch                                # only the checkout; prints it as JSON (the seam below)
bun experiment.ts show <id>                                      # a registry entry
```

**Set-up.** The commit is fetched into `<experiments folder>/checkouts/<commit12>-<data6>` (`--experiments-dir`, else
`$DR_EVAL_EXPERIMENTS_DIR`, else `~/.dr-eval/experiments`; outside the repository, shared by every session, one
checkout per commit and per `data/` directory it is linked to, so two worktrees running the same commit never share
a link), then `npm ci` and `npm run build` in its `cli/` and `bun install` in its
`cli/scripts/classify-eval`. Their output goes to `<experiments folder>/logs/<commit12>-<data6>.setup.log`. One set-up
of a checkout runs at a time (`<checkout>.lock`; remove it if a set-up died). A checkout already set up is reused. A commit with no `classify-eval` (it predates the harness), or whose `classify.ts` doesn't read `--tag`, `--max-usd`
or another flag the run passes (it would ignore the cap or the tag, and its spend would go unrecorded), is refused. Set-up runs that
commit's own install and build scripts, so set up only forks you trust.

**Per card.** `bun classify.ts` runs from the **checkout's** `classify-eval`, so it asks with that commit's Tier 0
rules, criteria, question sets and card builder. Its `data/` is replaced by a symlink to this repository's `data/`,
so it reads this repository's committed cards and gold and writes its predictions here as
`data/<corpus>/pred-<backend>@<id>.jsonl`. The runner fingerprints each corpus's cards, facts, gold and meta before
and after the run (and again when every corpus is done) and fails the experiment if they changed: an experiment can't
change what it is scored against. A resumed experiment is checked against the fingerprint recorded in its entry, so
predictions scored against two versions of the data are never reported as one run.
Corpora default to the held-out ones (today `jaeger-ui`, `miniflux`, `umami`); `--seen` adds the seen ones (`viewer`,
`eshop`); which is which is each corpus's `meta.json` (`lib/corpora.ts`). `--corpora a,b` names them. Other defaults live in
`lib/experiment-config.ts`. The configuration is the shipped cascade:
`cloudflare:clef` with `--kind-narrow --tier0` and the checkout's current question set (`--backend`, `--qset`,
`--no-kind-narrow`, `--no-tier0` change it). Any `classify.ts` backend works, Claude ones included
(`--backend claude-haiku --effort medium`; a Claude backend takes `--effort low|medium|high`, default `low`, and refuses
`--qset`, a decision-model backend the reverse), with or without the suggestions: `--no-kind-narrow --no-tier0` is the
"without" arm. `--agent-model` (default `opus`) is the model the later agent steps (the builder and judge, test runs
included) use; the per-card run doesn't, but it is part of the configuration so results are compared only on the
same agent model. A `claude-*` run spends the Anthropic key, and `--dry-run` shows what it would run without spending. Compare a run with another, paired, as usual: `bun compare.ts --corpus jaeger-ui,miniflux,umami --a <backend@tag> --b clef@<id>`
(`held-out.ts` needs the run on the in-sample corpora too, so it doesn't score a held-out-only run).

**Spend.** `--max-usd` (default $1) caps the whole experiment's per-card spend, counted from the predictions' billed
`cost_usd` across corpora; each corpus's `classify.ts` gets what is left (requests already in flight finish, so a run can pass the cap by up to `--concurrency` cards' cost), and a capped run is `partial` (`--resume` keeps the cap the run started with; give a higher
`--max-usd` to ask the rest). `--limit n` asks at most n cards per corpus (a smoke run: it is part of the
configuration, so it never blocks the full run), and `--dry-run` prints what would be run (the resolved commit, the
configuration, the cards per corpus) and does nothing else. The exit code is 0 for a complete run, 1 when a run is
refused or errors, 2 for a usage error, 3 for a failed run and 4 for a partial one (a cap reached, or cards that failed).

**The registry.** `experiments/<id>.json`, one committed file per experiment, id `<name>-<commit7>-<config6>`. Entry
(schema 1): `id`, `name`, `changes` (required: a sentence from whoever runs it), `source` (`kind` path|branch|url,
`location`, `ref`, `commit`), `configuration` (`backend`, `qset`, `kindNarrow`, `tier0`, `effort`, `agentModel`, `corpora`, `limit`) and `configKey`, `rerunOf`, `created`, `updated`, `status`
(`running`, `partial`, `complete`, `failed`) and `note`, `checkout` (the set-up checkout), `perCard` (the tag, the cap,
and per corpus: its prediction file, cards expected, answered, failed, cost, and the SHA-256 of the data it was scored
against), `outputs` (a list any step appends to: `{ kind, corpus, path }`), `cost` (`perCardUsd`, to which later steps add
their own keys), and `endToEnd` and `comparison`, both `null` until the steps that fill them in
(`updateEntry` in `lib/experiment-registry.ts`) — the agent-built model and judge's verdicts, and the comparison with the
baseline ("Comparing an experiment with its baseline" below) — so results are added, not reshaped. The entry is written as `running` before the checkout is set up, and
marked `failed` with the reason if anything stops the run. The same commit and configuration (`source.commit` and `configKey`) is
**refused** a second time unless `--force` (a new entry, id suffix `-r2`, `rerunOf` set) or, while unfinished, `--resume`.

**Every entry records the codebase-memory version** it was indexed with (`cbmVersion`, from `codebase-memory-mcp --version`; absent on entries made before it was recorded, which compare with any version). The arm's baseline is picked on the experiment's own version: a baseline known to be on another version is never chosen, one marked `recordedBaseline` (`--record-baseline`) comes before an unmarked run (so a baseline re-recorded on a newer CBM serves the experiments of that version though they were run first), and `--baseline <id>` across versions is allowed and says so in the report and verdict.

**Baselines are per configuration.** `configKey` covers the backend, flags, effort and agent model. `armKey` (in
`lib/experiment-registry.ts`) leaves out the suggestions (`kindNarrow`, `tier0`) and the corpora, so the "with" and
"without" arms of one backend, question set, effort and agent model share it and are compared only with each other;
`comparableTo` lists the registered experiments a configuration is compared with, those run on every corpus it is run
on. The corpora decide which cards are compared, not which baseline applies: a baseline recorded on all eight corpora
serves an experiment run on the three held out. The question set is strict: a run that leaves it to the checkout's
default (`qset: null`) is another arm than one that names `--qset dr-qset-2`, so run an experiment with no `--qset` to
compare it with a baseline recorded that way. Each corpus's run records the question sets its predictions asked
(`qsetAsked`), so a default is never hidden. A Clef baseline and a Claude Haiku baseline are two baselines, never one.

**Seam for a whole-corpus run.** `setUpCheckout` (`lib/experiment-checkout.ts`) returns the checkout of a commit,
set up and idempotent: `harnessDir` (its classify-eval), `cliDir`, and `dr`, the built entry point to run as
`node <dr> ...` against a corpus clone to index it and run that checkout's extraction. `experiment.ts setup` prints
the same as JSON, and a run records it in the entry's `checkout`. Nothing in the runner indexes or extracts a whole corpus.

Tests: `cli/tests/unit/scripts/classify-eval-experiment.test.ts`.

**Two runs of one backend, with and without the suggestions (#1593).** `bun arms-report.ts --a <with
backend@tag> --b <without backend@tag>` reads the two runs' committed predictions (no model calls) and
adds to `compare.ts` what it doesn't do: it splits the cards **the model answered** from the cards **a
Tier 0 rule decided with no model call** in run A (and, of the model's, the ones a narrowing rule sent
candidates for), reports paired accuracy on each pool (the same exact McNemar test), how each run uses
`none`, calibration of the self-reported confidences (Brier, expected calibration error, reliability
bins) and cost and latency over model calls only. Held-out is each corpus's `meta.json`; it writes
`data/arms@<b>-vs-<a>.md`. The measures are in `lib/arms.ts`, tested in
`cli/tests/unit/scripts/classify-eval-arms.test.ts`. TIER1_CALIBRATION.md section 21 is its first use.

## Building a corpus's model

The end-to-end measure (`docs/analyzers/EXTRACTION_EVALUATION.md`) reads the model a Claude Code agent builds of a
held-out corpus's **whole repository** from an experiment's extraction. `build-model.ts` builds it, for one experiment
and corpus at a time, only when asked (#2010). The judge (#2002) then reads the model.

```bash
bun corpora.ts --fetch                                                   # the whole-repository clones, once
bun build-model.ts <experiment-id> --corpus miniflux --dry-run           # free: the scratch copy, Tier 0 and the Clef estimate
bun build-model.ts <experiment-id> --corpus miniflux --clef-cap-usd 2.50 # Tier 0 plus Tier 1, refused if the estimate is over the cap
bun build-model.ts <experiment-id> --corpus miniflux --tier0-only "why"  # no Tier 1: recorded as a Tier-0 build (with the reason), a different build
bun build-model.ts --test origin/main --corpus miniflux --tier0-only     # a test build of a source with no per-card run
bun build-model.ts <experiment-id> --corpus miniflux --force             # build it again, as a new build (-r2)
```

**What a build does.** It copies the corpus's clone (`~/workspace/eval-corpus/<corpus>`, at its `source_commit`; the
clone is never changed) to `<builds folder>/<experiment id>/<build id>/repo` (`--builds-dir`, else
`$DR_EVAL_BUILDS_DIR`, else `~/.dr-eval/builds`). There it runs the experiment checkout's own `dr` (set up by
`setUpCheckout`, or the entry's `checkout`): `init`, `analyzer index`, and `analyzer classify --tier0-only`, which spends
nothing and counts the cards Tier 0 leaves for Tier 1. When the configuration's backend is one the CLI's Tier 1 serves
(`cloudflare:clef` is), it opts the scratch copy in to Tier 1 (`dr analyzer tier1 enable`, the monthly cap set to
`--clef-cap-usd`) and fills Tier 1's cache (`dr analyzer classify`). Then a Claude Code agent runs headless in the scratch
copy, on the configuration's agent model (`--agent-model` to differ, recorded), with the checkout's `dr mcp` and
codebase-memory attached (its read tools only, by name: not `delete_project`, `index_repository`, `ingest_traces` or
`manage_adr`) and only `Read`, `Grep` and `Glob` besides (`--tools`, with anything else denied: no `Bash`, which would
reach the installed `dr`, and no subagents, which would step around the turn cap); at most `--max-turns` (400) turns and
`--max-minutes` (150) minutes. Its prompt asks for a model of the whole repository through the dr extract flow,
interpreting every card as DR's founding rule asks (suggestions are a head start, never accepted as is), adding what no
card shows, and landing its changesets. It never names a completeness question: the suites are held out from the
builder. A changeset the agent leaves staged is landed after it, so the model folder holds all its work. The build's
folder keeps `build.log` (the `dr` commands), `transcript.jsonl` (the agent's stream) and `summary.md` (its last message).

Four things keep the agent's run the experiment's and nothing else's. `dr mcp` runs **in process**
(`DR_MCP_IN_PROCESS=1`): without it, it bridges to the user's central DR process, and that process's `dr`, not the
experiment's, would answer. Claude Code starts an MCP server without its own environment, so a Tier-1 build passes the
provider's credentials (from the repository's `.env`) in the server's config, a private temporary file; without them the
cards carry no Tier-1 hints. And the session loads no settings at all (an empty `--setting-sources`): not the user's
own plugins and hooks, and not the corpus's committed `.claude/` settings, whose hooks would run as shell commands with
no trust prompt; its only built-in tools are Read, Grep and Glob, and anything not allowed is refused
(`--permission-mode dontAsk`). And it runs **on the subscription**: the paid-access variables this process loads from
the repository's `.env` (`ANTHROPIC_API_KEY` among them) are left out of its environment, and a session whose start
reports another auth source, or a server not connected, is ended there, with the judge's own guard. The invoker is
assess-eval's (`step-a-claude.ts`); the CLI's
Claude Code client is a chat client and records no turns, tokens or cost.

**Before any spend.** A real build first runs `claude auth status --json` in the environment the agent will get (the
subscription's, without the paid-access variables) and refuses, recording nothing, when Claude Code isn't signed in,
or can't run: a session that can't sign in ends at its first turn, after the Tier-1 fill is paid. Sign in with
`claude auth login`, or for an unattended job make a token with `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN`.

**Running a failed build again.** A build recorded `failed` is run again in place, as the same build (the same id and
folder; its record is replaced, so its Clef is counted once), when its scratch copy is still there at the clone's
commit: the copy is not made again, `dr init` is skipped, `build.log` is appended to, and the Tier-1 cache the earlier
attempt filled is reused, so only the cards it hadn't asked are paid. Index and Tier 0 run again (they're free).
`--clef-cap-usd` is then the build's **total** Clef across its attempts: the refusal checks what the scratch copy's
ledger already holds plus the estimate for the cards still to ask, and the cap is also Tier 1's monthly cap there, which
counts the earlier spend. The record's turns, tokens and times are the last attempt's; its Clef is every attempt's.
What an earlier agent session left in the scratch copy (its model, staged changesets) stays for the rerun's agent.
A scratch copy at another commit is refused with what to do; `--force` builds a new one
instead, and so does removing the folder (the filled cache is lost with it). `--dry-run` says when a copy is reusable.

**Interrupts.** The Tier-1 fill runs as a child process that `build-model.ts` passes `SIGINT` and `SIGTERM` to, so
interrupting the build stops the spending; the build is recorded `failed` (interrupted), with the Clef spent so far, and
can be run again as above.

**Clef.** A Tier-1 build asks Clef about every card Tier 0 leaves undecided or narrowed, across the whole repository.
On origin/main (2026-12-13) that is 1,602 of miniflux's 2,906 cards (about $1.99 at its measured price a card),
2,340 of jaeger-ui's 8,666 (about $2.46) and 4,133 of umami's 6,740 (about $5.37): about $10 per experiment that uses
Clef. The price per card is the mean of the corpus's committed `pred-<model>@*.jsonl` predictions that cost something.
`--clef-cap-usd` is required for a Tier-1 build; a build whose estimate is over it is refused before anything is sent,
and the cap is also Tier 1's monthly cap in the scratch copy, so the fill can't spend past it.

**The record.** The build is appended to the entry's `endToEnd.builds` (written as `running` first, so a second start
refuses), with `id` (`<corpus>-<agentModel>`, `-tier0` without Tier 1, `-r<n>` when forced), `corpus`, `corpusCommit`,
`agent`, `agentModel`, `agentVersion`, `test`, `status` (`complete`; `max-turns` or `timeout` when a cap ended it, still
with the model it built; `error` when the session failed after building some of the model; `failed` when no model was built, the session failed
before building any, or the build was interrupted, in which case the agent's session is ended too), `note`, `modelDir` (the judge's input: the scratch
copy's `documentation-robotics/`), `scratchDir` (the code it describes), `dr`, `transcript`, the times, `caps`,
`extraction` (`tier1` or why it was off, Tier 0's card counts, the Clef estimate), `cost` (turns, input, output and
cache tokens, `durationMs`, Claude Code's notional dollars, and `clefUsd` from the scratch copy's spend ledger) and
`model` (elements, relationships, elements per layer, changesets the agent left staged). When the build ended with a
model, the entry's `outputs` gets `{ kind: "model", corpus, path: modelDir }`, replacing the corpus's earlier one (the
judge reads that one; a build that failed leaves an earlier good one in place), and its
`cost` gets `buildClefUsd`. A build of the same experiment, corpus,
agent model and Tier-1 use is **refused** unless `--force`; a failed one can be run again. The model folder lives
outside the repository: the registry records where.

**Test builds.** `--test <source>` builds from a source with no per-card run, in a test entry (`testRun: true`, id
`test-<name>-<commit7>-<config6>`). A test entry is never the same experiment as a real run of that commit and
configuration (`sameExperiment` skips it) nor a baseline (`comparableTo` skips it), and its builds carry `test: true`.

**Reading the record.** What the judge, the baseline and the comparison report rely on:

| Field                                         | What it holds                                                                             | Who reads it                                                                                                                        |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `outputs[]` `{ kind: "model", corpus, path }` | the corpus's latest model folder, absolute (one per corpus; a rebuild replaces it)        | the judge, to find the model                                                                                                        |
| `endToEnd.builds[]`                           | every build, by `id`; the one whose `modelDir` is that `path` is the judged build         | the judge (`buildId`, `corpusCommit` against the suite's commit, `dr` to read the model with)                                       |
| `endToEnd.builds[].extraction`                | `tier1` (the CLI Tier 1 used) or `tier1Off` (why not), Tier 0's counts, the Clef estimate | the comparison report, so a Tier-0 build is never compared with a Tier-1 one                                                        |
| `endToEnd.builds[].cost`, `.model`            | the agent's turns, tokens, time and notional dollars, the Clef spent, the model's size    | the comparison report                                                                                                               |
| `cost.buildClefUsd`                           | the Clef the entry's builds spent                                                         | the milestone's spend tally                                                                                                         |
| `testRun: true`, `builds[].test`              | a test entry or build: never the same experiment as a real run, never a baseline          | `sameExperiment` and `comparableTo` skip test entries; the judge judges them like any other and leaves excluding them to the report |

The builder writes only these keys. The judge's are `endToEnd.judgments`, `cost.judge` and a `{ kind: "verdicts" }`
output (the judge, #2002).

Tests: `cli/tests/unit/scripts/classify-eval-corpus-build.test.ts` (and the invoker's in
`cli/tests/unit/scripts/assess-step-a-runner.test.ts`).

## Comparing an experiment with its baseline

`compare-experiment.ts` sets an experiment beside the baseline of its arm, in one report, from what is recorded
(#1901). It calls no model and spends nothing. What "improved" means and how a difference is judged is
`docs/analyzers/EXTRACTION_EVALUATION.md`; this section says what the tool does.

```bash
bun compare-experiment.ts <id> --dry-run              # print the report, write nothing
bun compare-experiment.ts <id>                        # write it: the entry's comparison, experiments/comparisons/<id>.md, the list
bun compare-experiment.ts <id> --baseline <other-id>  # against another complete run of the same arm
bun experiment.ts list                                # regenerate the list of every experiment (every registry write does)
```

**The baseline.** Each arm (same backend, question set, effort and agent model: `armKey`) has one: the earliest complete
run with the suggestions on that covers the experiment's corpora (`baselineOf` in `lib/experiment-registry.ts`). The
pair is compared on the experiment's corpora, and the report names the baseline's others; a pair with no held-out
corpus in common is refused, and so is a corpus the two runs asked with different question sets. Baselines are recorded
first, so a later experiment of the arm with the suggestions on, a new Tier-0 rule say, never becomes the baseline by
being newer. `--baseline` names another, of the same arm and complete. Refused, with the reason: a test run (as the
experiment or the baseline), a run still `running` or `failed`, the arm's baseline compared with itself, an arm with no
baseline yet, a named baseline of another arm or that doesn't cover the experiment's corpora. A `partial` run is compared: its unanswered cards count as wrong, and
the verdict says how many.

**Per card.** Each corpus both runs predicted on (and scored against the same data), paired card by card against gold,
the baseline as A and the experiment as B, so "lost" is what the experiment got wrong that the baseline got right.
Layer and end-to-end type accuracy with the exact McNemar test, as `compare.ts`, on every gold card and split through
`lib/arms.ts`: the cards the model answered in both runs, and the cards a Tier 0 rule decided in the baseline and in
the experiment. Calibration of each run (Brier, expected calibration error) on the cards the model answered in both.
The held-out corpora pooled decide; seen and in-sample corpora are pooled apart, and each corpus is shown. The
held-out ranking verdict of each run (Tier 1's bands at their default thresholds, `rankingMeets`, as `held-out.ts`),
or why it has none: a Claude backend has no bands.

**End to end.** Per held-out corpus, the judge's verdicts of the two models paired by question: completeness with its
Wilson interval (`scoreJudgments`), lost and gained questions, the McNemar test, and the discordant questions by area;
then pooled over the corpora that paired. A corpus is paired only when both have a complete judgment on the same suite
version and fingerprint and agent model (the highest version both have), of builds recorded in `endToEnd.builds` that
are not test builds and that both used Tier 1 or both did not. Otherwise it is refused, and the report says why.

**Cost.** The per-card run's spend, per card, model calls and latency; each build's turns, tokens, time, notional
dollars, Clef and model size (test builds left out); the judge's sessions summed. Reported, never netted.

**The verdict.** `improved` when the held-out models, every held-out corpus judged for both and pooled, are more
complete by a paired test that can tell (six or more discordant questions, p < 0.05) and per card (held out, every
card, layer or type) is not worse by such a test. `worse` when end to end is worse by one, or per card is worse and
end to end is not better. More complete end to end but worse per card is a trade for the maintainer to weigh, and
an end-to-end gain on only some of the held-out corpora is not yet an improvement: both are `can't tell`, as is
everything else. Per card alone never makes an improvement. Each verdict lists the numbers behind it, and says when
a corpus's cards or gold changed since the runs (both are then scored against today's) or a partial run left cards
unanswered (they count as wrong; a corpus a spend cap stopped before has no answers at all).

**What is written.** The entry's `comparison` (`ExperimentComparison` in `lib/comparison.ts`): the baseline and how it
was picked, when, `entryDigest` of both entries, the report's path, the verdict and its reasons, and the per-card,
end-to-end and cost records. The report is `experiments/comparisons/<id>.md`. A comparison is not redone on its own:
when either entry changes (a judgment added, a run resumed) or the arm's baseline moves, the list marks it stale and
it is run again by hand.

**Writers share the registry.** The per-card runner, the model builder and the judge may run on one experiment at
once. Every registry write holds one lock file, `experiments/.registry.lock` (`withRegistryLock` in
`lib/experiment-registry.ts`), and `updateEntry` reads, changes and writes under it. The runner changes only what it
owns (`status`, `note`, `perCard`, `checkout`, its prediction outputs and `cost.perCardUsd`; `applyRunnerFields` in
`lib/experiment-run.ts`), so a build's or judgment's `endToEnd`, model outputs and cost keys survive its next write. A
lock whose process is gone, or that is over two minutes old, is broken with a warning; one a live process holds past 30
seconds stops the write with the lock's path and holder. If no run or build is going, delete that file and run again.

**The list of every experiment.** `experiments/experiments.md`, generated from the registry by `writeEntry` on every
write (`lib/experiment-list.ts`), and by `bun experiment.ts list`. One row per entry: its id, its part (the arm's
baseline, an experiment against it, a test run, or no baseline yet), status, source and commit, configuration and
result against the baseline; then each entry's changes, outputs and cost. A registry file that doesn't parse is
listed as unreadable. It is excluded from prettier and markdownlint, and a unit test checks it matches the committed
registry: after editing an entry by hand, regenerate it.

Tests: `cli/tests/unit/scripts/classify-eval-comparison.test.ts`.

## Training set (#1473 step 1)

`bun trainset.ts --repos-root /path --repos documentation_robotics,documentation_robotics_viewer,heimdall` builds
`data/trainset/` (train, validation, provenance, manifest) from changesets a person approved, never from
the held-out corpora: TIER1_CALIBRATION.md section 18. No model calls; tests in
`cli/tests/unit/scripts/classify-eval-trainset.test.ts`.

## What a card contains

Symbol kind, name, qualified name, file and lines, signature, docstring, flags (exported,
entry point, complexity), inheritance, callers and callees (from CALLS edges), the file's
imports, environment variables read, routes handled, HTTP calls made, and a source excerpt.
`renderState()` (the CLI's `src/analyzers/classifier/state.ts`, re-exported by `lib/state.ts`)
turns a card into the text every backend sees, capped at
`--source-lines` (40 for classifiers, the full stored excerpt for gold labeling).

## Questions asked

- **layer** (choice over the 13 layers plus `none`), criteria from the CLI's
  `src/analyzers/classifier/criteria.ts` (re-exported by `lib/spec.ts`)
- **element_type** (choice over the predicted layer's types plus `none`), criteria from the
  spec node-schema descriptions
- **significance** (score, 5 levels)
- six **concern** yes/no questions: authentication, authorization, data_persistence,
  external_integration, observability, user_interface

Layer criteria are the `description` of each layer in the CLI's bundled spec
(`cli/src/schemas/bundled/*.json`, copied from `spec/dist` by `npm run build` in `cli/`; the layer
definitions added to `spec/layers/*.layer.json` in October 2026); the harness refuses to run
against a placeholder description. Element-type criteria are the node-schema descriptions.

## Notes

- CBM 0.10.x returns text tables from `query_graph` unless `format: "json"` is passed, and
  its Cypher dialect ignores `LIMIT` and aggregations, so the harness pulls whole edge sets
  and joins in memory.
- Gold labels come from Claude, so "accuracy" measures agreement with a strong model that
  saw more context, not ground truth. Spot-check `report.md`'s disagreement table.
- `gold.jsonl` is the charter-labelled set (Opus 5.5 with `spec/DESIGN_CHARTER.md` in context,
  October 2026). The earlier set without the charter is kept as `gold@baseline.jsonl`;
  `gold-diff.md` per corpus compares them, and `report.ts --gold baseline` scores against it.
