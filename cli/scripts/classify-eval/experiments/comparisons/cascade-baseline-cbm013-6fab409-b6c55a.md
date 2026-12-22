# cascade-baseline-cbm013-6fab409-b6c55a against cascade-baseline-6fab409-25937e

Generated 2026-12-21T22:59:50.167Z by `compare-experiment.ts` from the registry, the prediction files and the judge's verdicts files; no model was called. In every pair the baseline is A and the experiment B: "lost" counts what the experiment got wrong that the baseline got right, "gained" the reverse, and p is the exact two-sided McNemar test on those. Fewer than 6 discordant items are too few to tell. The held-out corpora decide; seen and in-sample corpora are shown apart. How a result is judged: docs/analyzers/EXTRACTION_EVALUATION.md.

- **Experiment:** `cascade-baseline-cbm013-6fab409-b6c55a`: Baseline on codebase-memory 0.13.0 (#2095): the cascade-baseline commit 6fab409 (Tier 0 rules plus Clef, --kind-narrow --tier0) re-recorded with its corpora indexed on CBM 0.13.0, so route-reach is compared on the same CBM version
- **Baseline:** `cascade-baseline-6fab409-25937e` (named with --baseline): Baseline: today's extraction cascade (Tier 0 rules plus Clef, --kind-narrow --tier0, the current question set) at origin/main on 2026-12-13, recorded as the baseline for its configuration (#1902)
- **Codebase-memory:** baseline 0.12.1, experiment 0.13.0: **different versions**, so the difference includes the analyzer itself.
- **Arm:** cloudflare:clef, the default qset, agent model opus. Suggestions: baseline Tier 0 on, kind rule on; experiment Tier 0 on, kind rule on.
- **Corpora compared:** jaeger-ui, miniflux, umami; the baseline's dr-cli, eshop, fastapi, petclinic, viewer left out (the experiment was not run on them).
- **Sources:** baseline at `6fab409`, experiment at `6fab409`.

## Verdict: Can't tell

- The two were indexed on different codebase-memory versions (baseline 0.12.1, experiment 0.13.0): the difference includes the analyzer itself.
- End to end, held out (jaeger-ui, miniflux, umami): completeness 10.3% -> 11.2% over 107 questions; the experiment lost 4 and gained 5 (p 1.000): no difference shown.
- Per card, held out (jaeger-ui, miniflux, umami), type accuracy end to end: 80.8% -> 80.8% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell; layer accuracy: 83.3% -> 83.3% over 720 cards; the experiment lost 0 and gained 0 (p 1.000): too few to tell.

Cost is reported below, never netted against the verdict.

## End to end

| Corpus                                  | Suite                       | Tier 1 | Questions | Baseline completeness      | Experiment completeness    | Lost / gained | p     | Call                |
| --------------------------------------- | --------------------------- | ------ | --------- | -------------------------- | -------------------------- | ------------- | ----- | ------------------- |
| jaeger-ui                               | v1 3cad2650bc7fc4fb on opus | yes    | 35        | 11.4% (4/35; 4.5%-26.0%)   | 11.4% (4/35; 4.5%-26.0%)   | 2 / 2         | 1.000 | too few to tell     |
| miniflux                                | v1 54ec86e884fa6218 on opus | yes    | 36        | 8.3% (3/36; 2.9%-21.8%)    | 11.1% (4/36; 4.4%-25.3%)   | 1 / 2         | 1.000 | too few to tell     |
| umami                                   | v1 588eb7c03ea6e6aa on opus | yes    | 36        | 11.1% (4/36; 4.4%-25.3%)   | 11.1% (4/36; 4.4%-25.3%)   | 1 / 1         | 1.000 | too few to tell     |
| **pooled** (jaeger-ui, miniflux, umami) |                             |        | 107       | 10.3% (11/107; 5.8%-17.5%) | 11.2% (12/107; 6.5%-18.6%) | 4 / 5         | 1.000 | no difference shown |

Completeness is the share of questions answered yes with confidence, with its Wilson 95% interval. Discordant questions by area:

- jaeger-ui: purpose lost 0, gained 1 of 2; features lost 1, gained 0 of 9; data lost 1, gained 0 of 3; structure lost 0, gained 1 of 2
- miniflux: purpose lost 1, gained 0 of 3; structure lost 0, gained 1 of 1; api lost 0, gained 1 of 2
- umami: features lost 1, gained 0 of 4; user-flows lost 0, gained 1 of 3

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
| baseline   | $0.67 | 720  | $0.0009  | 600         | 0.69 s       | 0.51 s         |
| experiment | $0.67 | 720  | $0.0009  | 600         | 0.66 s       | 0.50 s         |

| Build                       | Status   | Tier 1                     | Turns | Input / output tokens | Cache read / written | Time     | Notional (not billed) | Clef  | Elements |
| --------------------------- | -------- | -------------------------- | ----- | --------------------- | -------------------- | -------- | --------------------- | ----- | -------- |
| baseline `miniflux-opus`    | complete | cloudflare-workers-ai:clef | 98    | 148 / 125.5k          | 17.39M / 284.0k      | 16.5 min | $8.26                 | $2.08 | 465      |
| baseline `jaeger-ui-opus`   | complete | cloudflare-workers-ai:clef | 106   | 144 / 119.8k          | 13.87M / 343.3k      | 17.1 min | $8.16                 | $2.32 | 353      |
| baseline `umami-opus`       | complete | cloudflare-workers-ai:clef | 131   | 206 / 187.5k          | 19.80M / 453.3k      | 26.4 min | $11.58                | $5.23 | 1308     |
| experiment `jaeger-ui-opus` | complete | cloudflare-workers-ai:clef | 112   | 160 / 124.7k          | 15.73M / 391.4k      | 16.2 min | $8.98                 | $2.33 | 406      |
| experiment `miniflux-opus`  | complete | cloudflare-workers-ai:clef | 124   | 182 / 116.6k          | 20.18M / 313.2k      | 16.3 min | $9.05                 | $2.60 | 1727     |
| experiment `umami-opus`     | complete | cloudflare-workers-ai:clef | 130   | 208 / 135.6k          | 21.88M / 402.1k      | 22.4 min | $10.50                | $5.60 | 2878     |

| Judge      | Sessions | Turns | Input / output tokens | Cache read / written | Time     | Notional (not billed) |
| ---------- | -------- | ----- | --------------------- | -------------------- | -------- | --------------------- |
| baseline   | 3        | 121   | 174 / 72.8k           | 14.56M / 426.0k      | 10.2 min | $7.78                 |
| experiment | 3        | 118   | 164 / 73.4k           | 14.57M / 682.3k      | 10.1 min | $9.84                 |
