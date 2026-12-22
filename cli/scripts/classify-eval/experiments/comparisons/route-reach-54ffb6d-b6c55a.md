# route-reach-54ffb6d-b6c55a against cascade-baseline-cbm013-6fab409-b6c55a

Generated 2026-12-21T22:59:50.099Z by `compare-experiment.ts` from the registry, the prediction files and the judge's verdicts files; no model was called. In every pair the baseline is A and the experiment B: "lost" counts what the experiment got wrong that the baseline got right, "gained" the reverse, and p is the exact two-sided McNemar test on those. Fewer than 6 discordant items are too few to tell. The held-out corpora decide; seen and in-sample corpora are shown apart. How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.

- **Experiment:** `route-reach-54ffb6d-b6c55a`: Route cards carry how the graph reaches them (#2062) and the route-rule fix (#2116), on codebase-memory 0.13.0 (#2095)
- **Baseline:** `cascade-baseline-cbm013-6fab409-b6c55a` (the arm's baseline: its earliest complete run with the suggestions on): Baseline on codebase-memory 0.13.0 (#2095): the cascade-baseline commit 6fab409 (Tier 0 rules plus Clef, --kind-narrow --tier0) re-recorded with its corpora indexed on CBM 0.13.0, so route-reach is compared on the same CBM version
- **Codebase-memory:** baseline 0.13.0, experiment 0.13.0.
- **Arm:** cloudflare:clef, the default qset, agent model opus. Suggestions: baseline Tier 0 on, kind rule on; experiment Tier 0 on, kind rule on.
- **Corpora compared:** jaeger-ui, miniflux, umami.
- **Sources:** baseline at `6fab409`, experiment at `54ffb6d`.

## Verdict: Can't tell

- End to end, held out (jaeger-ui, miniflux, umami): completeness 11.2% -> 6.5% over 107 questions; the experiment lost 8 and gained 3 (p 0.227): no difference shown.
- Per card, held out (jaeger-ui, miniflux, umami), type accuracy end to end: 80.8% -> 80.8% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell; layer accuracy: 83.3% -> 83.3% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell.

Cost is reported below, never netted against the verdict.

## End to end

| Corpus                                  | Suite                       | Tier 1 | Questions | Baseline completeness      | Experiment completeness  | Lost / gained | p     | Call                |
| --------------------------------------- | --------------------------- | ------ | --------- | -------------------------- | ------------------------ | ------------- | ----- | ------------------- |
| jaeger-ui                               | v1 3cad2650bc7fc4fb on opus | yes    | 35        | 11.4% (4/35; 4.5%-26.0%)   | 0.0% (0/35; 0.0%-9.9%)   | 4 / 0         | 0.125 | too few to tell     |
| miniflux                                | v1 54ec86e884fa6218 on opus | yes    | 36        | 11.1% (4/36; 4.4%-25.3%)   | 8.3% (3/36; 2.9%-21.8%)  | 1 / 0         | 1.000 | too few to tell     |
| umami                                   | v1 588eb7c03ea6e6aa on opus | yes    | 36        | 11.1% (4/36; 4.4%-25.3%)   | 11.1% (4/36; 4.4%-25.3%) | 3 / 3         | 1.000 | no difference shown |
| **pooled** (jaeger-ui, miniflux, umami) |                             |        | 107       | 11.2% (12/107; 6.5%-18.6%) | 6.5% (7/107; 3.2%-12.9%) | 8 / 3         | 0.227 | no difference shown |

Completeness is the share of questions answered yes with confidence, with its Wilson 95% interval. Discordant questions by area:

- jaeger-ui: purpose lost 1, gained 0 of 2; data lost 1, gained 0 of 3; request-path lost 1, gained 0 of 2; structure lost 1, gained 0 of 2
- miniflux: api lost 1, gained 0 of 2
- umami: structure lost 0, gained 1 of 1; user-flows lost 1, gained 0 of 3; api lost 1, gained 0 of 4; data lost 1, gained 0 of 4; request-path lost 0, gained 1 of 4; security lost 0, gained 1 of 4

## Per card

### Held out, pooled (decides): jaeger-ui, miniflux, umami

| Cards                                      | Count | Layer, baseline | Layer, experiment | Lost / gained | p     | Type, baseline | Type, experiment | Lost / gained | p     |
| ------------------------------------------ | ----- | --------------- | ----------------- | ------------- | ----- | -------------- | ---------------- | ------------- | ----- |
| every gold card                            | 720   | 83.3%           | 83.3%             | 0 / 0         | 1.000 | 80.8%          | 80.8%            | 0 / 0         | 1.000 |
| answered by the model in both runs         | 600   | 80.8%           | 80.8%             | 0 / 0         | 1.000 | 77.8%          | 77.8%            | 0 / 0         | 1.000 |
| decided by a Tier 0 rule in the baseline   | 120   | 95.8%           | 95.8%             | 0 / 0         | 1.000 | 95.8%          | 95.8%            | 0 / 0         | 1.000 |
| decided by a Tier 0 rule in the experiment | 120   | 95.8%           | 95.8%             | 0 / 0         | 1.000 | 95.8%          | 95.8%            | 0 / 0         | 1.000 |

| Calibration, on the cards the model answered in both | Cards | Brier (lower is better) | Expected calibration error |
| ---------------------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, baseline                                      | 600   | 0.398                   | 0.515                      |
| layer, experiment                                    | 600   | 0.398                   | 0.515                      |
| type, baseline                                       | 276   | 0.342                   | 0.420                      |
| type, experiment                                     | 276   | 0.342                   | 0.420                      |

Held-out ranking verdicts (Tier 1's bands at the default thresholds, `rankingMeets`):

- Baseline: the accept band (57 cards) does not rank above the escalate band by the target; the not-element band (137 cards) ranks above the escalate band
- Experiment: the accept band (57 cards) does not rank above the escalate band by the target; the not-element band (137 cards) ranks above the escalate band

### Each corpus

| Corpus    | Cards | Layer, baseline | Layer, experiment | Lost / gained | p     | Type, baseline | Type, experiment | Lost / gained | p     |
| --------- | ----- | --------------- | ----------------- | ------------- | ----- | -------------- | ---------------- | ------------- | ----- |
| jaeger-ui | 223   | 82.5%           | 82.5%             | 0 / 0         | 1.000 | 79.4%          | 79.4%            | 0 / 0         | 1.000 |
| miniflux  | 295   | 83.4%           | 83.4%             | 0 / 0         | 1.000 | 81.7%          | 81.7%            | 0 / 0         | 1.000 |
| umami     | 202   | 84.2%           | 84.2%             | 0 / 0         | 1.000 | 81.2%          | 81.2%            | 0 / 0         | 1.000 |

## Cost

| Per card   | Spend | Rows | Per card | Model calls | Mean latency | Median latency |
| ---------- | ----- | ---- | -------- | ----------- | ------------ | -------------- |
| baseline   | $0.67 | 720  | $0.0009  | 600         | 0.66 s       | 0.50 s         |
| experiment | $0.67 | 720  | $0.0009  | 600         | 0.70 s       | 0.55 s         |

| Build                       | Status   | Tier 1                     | Turns | Input / output tokens | Cache read / written | Time     | Notional (not billed) | Clef  | Elements |
| --------------------------- | -------- | -------------------------- | ----- | --------------------- | -------------------- | -------- | --------------------- | ----- | -------- |
| baseline `jaeger-ui-opus`   | complete | cloudflare-workers-ai:clef | 112   | 160 / 124.7k          | 15.73M / 391.4k      | 16.2 min | $8.98                 | $2.33 | 406      |
| baseline `miniflux-opus`    | complete | cloudflare-workers-ai:clef | 124   | 182 / 116.6k          | 20.18M / 313.2k      | 16.3 min | $9.05                 | $2.60 | 1727     |
| baseline `umami-opus`       | complete | cloudflare-workers-ai:clef | 130   | 208 / 135.6k          | 21.88M / 402.1k      | 22.4 min | $10.50                | $5.60 | 2878     |
| experiment `jaeger-ui-opus` | complete | cloudflare-workers-ai:clef | 126   | 196 / 99.1k           | 19.31M / 349.6k      | 13.9 min | $8.85                 | $2.33 | 265      |
| experiment `miniflux-opus`  | complete | cloudflare-workers-ai:clef | 106   | 166 / 125.9k          | 19.48M / 379.4k      | 17.2 min | $9.64                 | $2.60 | 1766     |
| experiment `umami-opus`     | complete | cloudflare-workers-ai:clef | 153   | 262 / 221.5k          | 29.54M / 621.1k      | 30.9 min | $15.70                | $5.60 | 3560     |

| Judge      | Sessions | Turns | Input / output tokens | Cache read / written | Time     | Notional (not billed) |
| ---------- | -------- | ----- | --------------------- | -------------------- | -------- | --------------------- |
| baseline   | 3        | 118   | 164 / 73.4k           | 14.57M / 682.3k      | 10.1 min | $9.84                 |
| experiment | 3        | 117   | 148 / 68.4k           | 12.78M / 397.8k      | 9.5 min  | $7.11                 |
