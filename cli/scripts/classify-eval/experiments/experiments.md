# Extraction experiments

Generated from the registry (`experiments/<id>.json`) whenever it is written, or by `bun experiment.ts list`; don't edit it by hand. Read it before running an experiment: the same commit and configuration is refused a second time, and a different one that changes the same thing is worth knowing about. Each experiment is compared with the baseline of its arm (same backend, effort, agent model and corpora, with the suggestions on; `bun compare-experiment.ts <id>`); a test run never is. How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.

| Experiment | Part | Status | Source | Configuration | Result |
|---|---|---|---|---|---|
| `haiku-with-suggestions-51bc0a4-2a5bcf` | baseline | complete | branch `origin/main` at `51bc0a4` | claude-haiku; effort medium; suggestions on; agent opus; dr-cli, eshop, fastapi, jaeger-ui, miniflux, petclinic, umami, viewer | the baseline of its arm |
| `haiku-without-suggestions-51bc0a4-2d49cc` | experiment against `haiku-with-suggestions-51bc0a4-2a5bcf` | partial | branch at `51bc0a4` | claude-haiku; effort medium; suggestions off; agent opus; dr-cli, eshop, fastapi, jaeger-ui, miniflux, petclinic, umami, viewer | not compared yet |
| `test-origin-main-07e884c-2c8e11` | test run | complete | branch `origin/main` at `07e884c` | cloudflare:clef; suggestions on; agent opus; miniflux | never compared (a test run) |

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

## test-origin-main-07e884c-2c8e11

- **Changes:** test entry for a test build of miniflux: no per-card run, never a result or a baseline
- **Created:** 2026-12-13T15:06:16.452Z. Note: a test entry (testRun): made by build-model.ts --test, with no per-card run
- **Outputs:** 1 model; 1 build (miniflux complete, test)
- **Cost:** per card $0.00; builds: Clef $0.00, 112 turns, 21 min
