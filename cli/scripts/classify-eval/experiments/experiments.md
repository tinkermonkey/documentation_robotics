# Extraction experiments

Generated from the registry (`experiments/<id>.json`) whenever it is written, or by `bun experiment.ts list`; don't edit it by hand. Read it before running an experiment: the same commit and configuration is refused a second time, and a different one that changes the same thing is worth knowing about. Each experiment is compared with the baseline of its arm (same backend, effort, agent model and corpora, with the suggestions on; `bun compare-experiment.ts <id>`); a test run never is. How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.

| Experiment | Part | Status | Source | Configuration | Result |
|---|---|---|---|---|---|
| `haiku-with-suggestions-51bc0a4-2a5bcf` | baseline | complete | branch `origin/main` at `51bc0a4` | claude-haiku; effort medium; suggestions on; agent opus; dr-cli, eshop, fastapi, jaeger-ui, miniflux, petclinic, umami, viewer | the baseline of its arm |
| `haiku-without-suggestions-51bc0a4-2d49cc` | experiment against `haiku-with-suggestions-51bc0a4-2a5bcf` | partial | branch at `51bc0a4` | claude-haiku; effort medium; suggestions off; agent opus; dr-cli, eshop, fastapi, jaeger-ui, miniflux, petclinic, umami, viewer | **can't tell** against `haiku-with-suggestions-51bc0a4-2a5bcf` ([report](comparisons/haiku-without-suggestions-51bc0a4-2d49cc.md)) |
| `test-origin-main-07e884c-2c8e11` | test run | complete | branch `origin/main` at `07e884c` | cloudflare:clef; suggestions on; agent opus; miniflux | never compared (a test run) |
| `cascade-baseline-6fab409-25937e` | baseline | complete | branch `origin/main` at `6fab409` | cloudflare:clef; suggestions on; agent opus; codebase-memory 0.12.1; dr-cli, eshop, fastapi, jaeger-ui, miniflux, petclinic, umami, viewer | the baseline of its arm |
| `route-reach-54ffb6d-b6c55a` | experiment against `cascade-baseline-cbm013-6fab409-b6c55a` | complete | branch `origin/main` at `54ffb6d` | cloudflare:clef; suggestions on; agent opus; codebase-memory 0.13.0; jaeger-ui, miniflux, umami | **can't tell** against `cascade-baseline-cbm013-6fab409-b6c55a` ([report](comparisons/route-reach-54ffb6d-b6c55a.md)) |
| `cascade-baseline-cbm013-6fab409-b6c55a` | baseline | complete | branch at `6fab409` | cloudflare:clef; suggestions on; agent opus; codebase-memory 0.13.0; jaeger-ui, miniflux, umami | **can't tell** against `cascade-baseline-6fab409-25937e` ([report](comparisons/cascade-baseline-cbm013-6fab409-b6c55a.md)) |

## haiku-with-suggestions-51bc0a4-2a5bcf

- **Changes:** Claude Haiku baseline for Claude-backend experiments (#1593): claude-haiku at effort medium with the suggestions on (Tier 0 rules decide some cards, the kind rule's application types go to the model as a note), on origin/main at 51bc0a4
- **Created:** 2026-12-13T14:38:59.206Z
- **Outputs:** predictions on 8 corpora
- **Cost:** per card $1.47

## haiku-without-suggestions-51bc0a4-2d49cc

- **Changes:** Without suggestions (#1593): claude-haiku at effort medium with Tier 0 and the kind rule's note off, so the model is asked every card with no suggestion, compared with the haiku-with-suggestions baseline (same CLI commit 51bc0a4, same corpora)
- **Created:** 2026-12-13T14:56:36.205Z. Note: some cards failed or the spend cap was reached; --resume asks the rest
- **Outputs:** predictions on 8 corpora
- **Cost:** per card $1.55
- **Against the baseline:**
  - The experiment (partial) has no answer for 5 of 1657 gold cards (a failed call or a card not asked); they count as wrong.
  - End to end: not compared. jaeger-ui: no complete judgment of either on jaeger-ui on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts); miniflux: no complete judgment of either on miniflux on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts); umami: no complete judgment of either on umami on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts).
  - Per card, held out (jaeger-ui, miniflux, umami), type accuracy end to end: 59.7% -> 62.2% over 720 cards; the experiment lost 124 and gained 142 (p 0.297): no difference shown; layer accuracy: 63.2% -> 67.1% over 720 cards; the experiment lost 114 and gained 142 (p 0.091): no difference shown.

## test-origin-main-07e884c-2c8e11

- **Changes:** test entry for a test build of miniflux: no per-card run, never a result or a baseline
- **Created:** 2026-12-13T15:06:16.452Z. Note: a test entry (testRun): made by build-model.ts --test, with no per-card run
- **Outputs:** 1 model; 1 build (miniflux complete, test)
- **Cost:** per card $0.00; builds: Clef $0.00, 112 turns, 21 min

## cascade-baseline-6fab409-25937e

- **Changes:** Baseline: today's extraction cascade (Tier 0 rules plus Clef, --kind-narrow --tier0, the current question set) at origin/main on 2026-12-13, recorded as the baseline for its configuration (#1902)
- **Created:** 2026-12-13T15:54:04.082Z
- **Outputs:** predictions on 8 corpora; 3 model; 3 verdicts; 3 builds (miniflux complete; jaeger-ui complete; umami complete); 3 judgments
- **Cost:** per card $1.66; builds: Clef $9.63, 335 turns, 60 min; judge: 121 turns, 10 min

## route-reach-54ffb6d-b6c55a

- **Changes:** Route cards carry how the graph reaches them (#2062) and the route-rule fix (#2116), on codebase-memory 0.13.0 (#2095)
- **Created:** 2026-12-21T18:43:15.507Z
- **Outputs:** predictions on 3 corpora; 3 model; 3 verdicts; 3 builds (jaeger-ui complete; miniflux complete; umami complete); 3 judgments
- **Cost:** per card $0.67; builds: Clef $10.52, 385 turns, 62 min; judge: 117 turns, 9 min
- **Against the baseline:**
  - End to end, held out (jaeger-ui, miniflux, umami): completeness 11.2% -> 6.5% over 107 questions; the experiment lost 8 and gained 3 (p 0.227): no difference shown.
  - Per card, held out (jaeger-ui, miniflux, umami), type accuracy end to end: 80.8% -> 80.8% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell; layer accuracy: 83.3% -> 83.3% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell.

## cascade-baseline-cbm013-6fab409-b6c55a

- **Changes:** Baseline on codebase-memory 0.13.0 (#2095): the cascade-baseline commit 6fab409 (Tier 0 rules plus Clef, --kind-narrow --tier0) re-recorded with its corpora indexed on CBM 0.13.0, so route-reach is compared on the same CBM version
- **Created:** 2026-12-21T20:57:41.240Z
- **Outputs:** predictions on 3 corpora; 3 model; 3 verdicts; 3 builds (jaeger-ui complete; miniflux complete; umami complete); 3 judgments
- **Cost:** per card $0.67; builds: Clef $10.52, 366 turns, 55 min; judge: 118 turns, 10 min
- **Against the baseline:**
  - The two were indexed on different codebase-memory versions (baseline 0.12.1, experiment 0.13.0): the difference includes the analyzer itself.
  - End to end, held out (jaeger-ui, miniflux, umami): completeness 10.3% -> 11.2% over 107 questions; the experiment lost 4 and gained 5 (p 1.000): no difference shown.
  - Per card, held out (jaeger-ui, miniflux, umami), type accuracy end to end: 80.8% -> 80.8% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell; layer accuracy: 83.3% -> 83.3% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell.
