# haiku-without-suggestions-51bc0a4-2d49cc against haiku-with-suggestions-51bc0a4-2a5bcf

Generated 2026-12-13T16:26:06.685Z by `compare-experiment.ts` from the registry, the prediction files and the judge's verdicts files; no model was called. In every pair the baseline is A and the experiment B: "lost" counts what the experiment got wrong that the baseline got right, "gained" the reverse, and p is the exact two-sided McNemar test on those. Fewer than 6 discordant items are too few to tell. The held-out corpora decide; seen and in-sample corpora are shown apart. How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.

- **Experiment:** `haiku-without-suggestions-51bc0a4-2d49cc`: Without suggestions (#1593): claude-haiku at effort medium with Tier 0 and the kind rule's note off, so the model is asked every card with no suggestion, compared with the haiku-with-suggestions baseline (same CLI commit 51bc0a4, same corpora)
- **Baseline:** `haiku-with-suggestions-51bc0a4-2a5bcf` (the arm's baseline: its earliest complete run with the suggestions on): Claude Haiku baseline for Claude-backend experiments (#1593): claude-haiku at effort medium with the suggestions on (Tier 0 rules decide some cards, the kind rule's application types go to the model as a note), on origin/main at 51bc0a4
- **Arm:** claude-haiku, effort medium, the default qset, agent model opus. Suggestions: baseline Tier 0 on, kind rule on; experiment Tier 0 off, kind rule off.
- **Corpora compared:** dr-cli, eshop, fastapi, jaeger-ui, miniflux, petclinic, umami, viewer.
- **Sources:** baseline at `51bc0a4`, experiment at `51bc0a4`.

## Verdict: Can't tell

- The experiment (partial) has no answer for 5 of 1657 gold cards (a failed call or a card not asked); they count as wrong.
- End to end: not compared. jaeger-ui: no complete judgment of either on jaeger-ui on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts); miniflux: no complete judgment of either on miniflux on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts); umami: no complete judgment of either on umami on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts).
- Per card, held out (jaeger-ui, miniflux, umami), type accuracy end to end: 59.7% -> 62.2% over 720 cards; the experiment lost 124 and gained 142 (p 0.297): no difference shown; layer accuracy: 63.2% -> 67.1% over 720 cards; the experiment lost 114 and gained 142 (p 0.091): no difference shown.

Cost is reported below, never netted against the verdict.

## End to end

Not compared: no held-out corpus has judgments of both that can be paired.

- jaeger-ui: no complete judgment of either on jaeger-ui on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts)
- miniflux: no complete judgment of either on miniflux on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts)
- umami: no complete judgment of either on umami on the arm's agent model (opus): build and judge it first (build-model.ts, judge.ts)

## Per card

### Held out, pooled (decides): jaeger-ui, miniflux, umami

| Cards                                      | Count | Layer, baseline | Layer, experiment | Lost / gained | p       | Type, baseline | Type, experiment | Lost / gained | p       |
| ------------------------------------------ | ----- | --------------- | ----------------- | ------------- | ------- | -------------- | ---------------- | ------------- | ------- |
| every gold card                            | 720   | 63.2%           | 67.1%             | 114 / 142     | 0.091   | 59.7%          | 62.2%            | 124 / 142     | 0.297   |
| answered by the model in both runs         | 600   | 56.7%           | 72.7%             | 44 / 140      | < 0.001 | 52.5%          | 67.5%            | 52 / 142      | < 0.001 |
| decided by a Tier 0 rule in the baseline   | 120   | 95.8%           | 39.2%             | 70 / 2        | < 0.001 | 95.8%          | 35.8%            | 72 / 0        | < 0.001 |
| decided by a Tier 0 rule in the experiment | 0     | n/a             | n/a               | 0 / 0         | 1.000   | n/a            | n/a              | 0 / 0         | 1.000   |

| Calibration, on the cards the model answered in both | Cards | Brier (lower is better) | Expected calibration error |
| ---------------------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, baseline                                      | 600   | 0.237                   | 0.172                      |
| layer, experiment                                    | 596   | 0.142                   | 0.091                      |
| type, baseline                                       | 510   | 0.247                   | 0.233                      |
| type, experiment                                     | 414   | 0.169                   | 0.057                      |

### Seen, pooled (reported apart): eshop, viewer

| Cards                                      | Count | Layer, baseline | Layer, experiment | Lost / gained | p       | Type, baseline | Type, experiment | Lost / gained | p       |
| ------------------------------------------ | ----- | --------------- | ----------------- | ------------- | ------- | -------------- | ---------------- | ------------- | ------- |
| every gold card                            | 448   | 68.1%           | 74.6%             | 36 / 65       | 0.005   | 65.0%          | 71.7%            | 39 / 69       | 0.005   |
| answered by the model in both runs         | 438   | 67.6%           | 75.8%             | 28 / 64       | < 0.001 | 64.4%          | 72.8%            | 31 / 68       | < 0.001 |
| decided by a Tier 0 rule in the baseline   | 10    | 90.0%           | 20.0%             | 8 / 1         | 0.039   | 90.0%          | 20.0%            | 8 / 1         | 0.039   |
| decided by a Tier 0 rule in the experiment | 0     | n/a             | n/a               | 0 / 0         | 1.000   | n/a            | n/a              | 0 / 0         | 1.000   |

| Calibration, on the cards the model answered in both | Cards | Brier (lower is better) | Expected calibration error |
| ---------------------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, baseline                                      | 438   | 0.181                   | 0.091                      |
| layer, experiment                                    | 438   | 0.140                   | 0.089                      |
| type, baseline                                       | 364   | 0.197                   | 0.171                      |
| type, experiment                                     | 323   | 0.151                   | 0.108                      |

### In-sample, pooled (context): dr-cli, fastapi, petclinic

| Cards                                      | Count | Layer, baseline | Layer, experiment | Lost / gained | p       | Type, baseline | Type, experiment | Lost / gained | p       |
| ------------------------------------------ | ----- | --------------- | ----------------- | ------------- | ------- | -------------- | ---------------- | ------------- | ------- |
| every gold card                            | 489   | 77.5%           | 72.4%             | 82 / 57       | 0.041   | 70.3%          | 67.3%            | 84 / 69       | 0.258   |
| answered by the model in both runs         | 404   | 73.3%           | 75.7%             | 46 / 56       | 0.373   | 64.6%          | 70.0%            | 46 / 68       | 0.049   |
| decided by a Tier 0 rule in the baseline   | 85    | 97.6%           | 56.5%             | 36 / 1        | < 0.001 | 97.6%          | 54.1%            | 38 / 1        | < 0.001 |
| decided by a Tier 0 rule in the experiment | 0     | n/a             | n/a               | 0 / 0         | 1.000   | n/a            | n/a              | 0 / 0         | 1.000   |

| Calibration, on the cards the model answered in both | Cards | Brier (lower is better) | Expected calibration error |
| ---------------------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, baseline                                      | 404   | 0.167                   | 0.037                      |
| layer, experiment                                    | 403   | 0.122                   | 0.093                      |
| type, baseline                                       | 350   | 0.198                   | 0.137                      |
| type, experiment                                     | 283   | 0.141                   | 0.084                      |

Held-out ranking verdicts (Tier 1's bands at the default thresholds, `rankingMeets`):

- Baseline: none: no Tier 1 thresholds for no question set x claude-haiku: bands are a decision model's
- Experiment: none: no Tier 1 thresholds for no question set x claude-haiku: bands are a decision model's

### Each corpus

| Corpus    | Cards | Layer, baseline | Layer, experiment | Lost / gained | p       | Type, baseline | Type, experiment | Lost / gained | p       |
| --------- | ----- | --------------- | ----------------- | ------------- | ------- | -------------- | ---------------- | ------------- | ------- |
| dr-cli    | 240   | 73.3%           | 72.1%             | 44 / 41       | 0.828   | 62.1%          | 67.1%            | 41 / 53       | 0.256   |
| eshop     | 233   | 66.1%           | 74.7%             | 16 / 36       | 0.008   | 65.2%          | 73.8%            | 17 / 37       | 0.009   |
| fastapi   | 143   | 86.7%           | 70.6%             | 27 / 4        | < 0.001 | 81.8%          | 63.6%            | 30 / 4        | < 0.001 |
| jaeger-ui | 223   | 54.3%           | 73.1%             | 20 / 62       | < 0.001 | 50.2%          | 69.1%            | 21 / 63       | < 0.001 |
| miniflux  | 295   | 61.0%           | 63.1%             | 55 / 61       | 0.643   | 58.0%          | 58.3%            | 59 / 60       | 1.000   |
| petclinic | 106   | 74.5%           | 75.5%             | 11 / 12       | 1.000   | 73.6%          | 72.6%            | 13 / 12       | 1.000   |
| umami     | 202   | 76.2%           | 66.3%             | 39 / 19       | 0.012   | 72.8%          | 60.4%            | 44 / 19       | 0.002   |
| viewer    | 215   | 70.2%           | 74.4%             | 20 / 29       | 0.253   | 64.7%          | 69.3%            | 22 / 32       | 0.220   |

## Cost

| Per card   | Spend | Rows | Per card | Model calls | Mean latency | Median latency |
| ---------- | ----- | ---- | -------- | ----------- | ------------ | -------------- |
| baseline   | $1.47 | 1657 | $0.0009  | 1442        | 2.80 s       | 2.76 s         |
| experiment | $1.55 | 1657 | $0.0009  | 1657        | 2.36 s       | 2.09 s         |

No builds of either.

No judgments of either.
