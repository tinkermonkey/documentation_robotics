# Held-out test: clef@cbm012-kind-tier0-qset2-spec016 on viewer, jaeger-ui, miniflux, eshop, umami

Generated 2026-12-03T20:09:51.253Z by `held-out.ts`. Question set dr-qset-2, model clef, served by cloudflare-workers-ai, spec 0.17.0. Held-out corpora `viewer` at 607ca095cd56ce9ef8435f2880bf8e6d3c709fa5, `jaeger-ui` at d6bbc16428e0e195f5e1e6bc7a2a400ef48a3c7b, `miniflux` at fb043227ef6ad98569c848e8cdade0d237dab87e, `eshop` at 913acea66708a59595351174cee9b29f37179d29, `umami` at b18d5144dfe7342edeeca6f61d13ba3baabed9ad. Thresholds T_layer 0.6, T_type 0.4, T_none 0.6 (the defaults in `bands.ts`). Intervals are Wilson 95%.

| scope                                                        | gold cards | layer accuracy    | type accuracy, end to end | model-asked | accept: cards (coverage) | type precision      | not-element: cards (coverage) | precision           |
| ------------------------------------------------------------ | ---------- | ----------------- | ------------------------- | ----------- | ------------------------ | ------------------- | ----------------------------- | ------------------- |
| viewer (held out)                                            | 215        | 84.7% (79.2-88.9) | 81.4% (75.7-86.0)         | 205         | 63 (30.7%)               | 93.7% (84.8-97.5)   | 48 (23.4%)                    | 89.6% (77.8-95.5)   |
| jaeger-ui (held out)                                         | 223        | 83.0% (77.5-87.3) | 79.8% (74.1-84.6)         | 217         | 11 (5.1%)                | 72.7% (43.4-90.3)   | 71 (32.7%)                    | 98.6% (92.4-99.8)   |
| miniflux (held out)                                          | 295        | 82.0% (77.2-86.0) | 81.0% (76.2-85.1)         | 212         | 2 (0.9%)                 | 50.0% (9.5-90.5)    | 51 (24.1%)                    | 98.0% (89.7-99.7)   |
| eshop (held out)                                             | 233        | 83.3% (77.9-87.5) | 77.3% (71.5-82.2)         | 233         | 47 (20.2%)               | 85.1% (72.3-92.6)   | 37 (15.9%)                    | 100.0% (90.6-100.0) |
| umami (held out)                                             | 202        | 86.6% (81.3-90.6) | 83.7% (77.9-88.1)         | 171         | 51 (29.8%)               | 98.0% (89.7-99.7)   | 37 (21.6%)                    | 78.4% (62.8-88.6)   |
| held out, pooled (viewer, jaeger-ui, miniflux, eshop, umami) | 1168       | 83.7% (81.5-85.7) | 80.6% (78.2-82.7)         | 1038        | 174 (16.8%)              | 90.8% (85.6-94.3)   | 244 (23.5%)                   | 93.9% (90.1-96.2)   |
| in-sample, pooled (dr-cli, fastapi, petclinic)               | 489        | 89.8% (86.8-92.2) | 84.5% (81.0-87.4)         | 404         | 87 (21.5%)               | 92.0% (84.3-96.0)   | 84 (20.8%)                    | 97.6% (91.7-99.3)   |
| dr-cli                                                       | 240        | 92.5% (88.5-95.2) | 83.8% (78.6-87.9)         | 240         | 51 (21.3%)               | 98.0% (89.7-99.7)   | 38 (15.8%)                    | 100.0% (90.8-100.0) |
| fastapi                                                      | 143        | 82.5% (75.5-87.9) | 80.4% (73.2-86.1)         | 91          | 35 (38.5%)               | 82.9% (67.3-91.9)   | 10 (11.0%)                    | 90.0% (59.6-98.2)   |
| petclinic                                                    | 106        | 93.4% (87.0-96.8) | 91.5% (84.6-95.5)         | 73          | 1 (1.4%)                 | 100.0% (20.7-100.0) | 36 (49.3%)                    | 97.2% (85.8-99.5)   |

## Ranking quality (the measure for suggestions)

Tier 1 only suggests: its bands order the cards an agent reads, so a band is judged by how much likelier its suggestions are right than those of the escalate band, the cards it ranks below, not by whether it is right often enough to act alone (#1492, #1602). Target (`RANKING_TARGETS`): the band pooled over the held-out corpora, at the lower bound of its Wilson 95% interval, is at least 10 points above the precision of the escalate band, with at least 30 cards, and no corpus with 10 or more cards in the band has it under its own escalate band. A suggestion is right when its layer and type match gold (a not-element suggestion: gold says `none`). The AUC is the chance that a card whose suggestion is right outranks one whose suggestion is wrong, by confidence; it is described, not a target.

| scope                                                        | accept: precision (cards) | escalate band | lift      | not-element: precision (cards) | escalate band | lift     | AUC   |
| ------------------------------------------------------------ | ------------------------- | ------------- | --------- | ------------------------------ | ------------- | -------- | ----- |
| viewer (held out)                                            | 93.7% (63)                | 68.1% (94)    | 25.6 pts  | 89.6% (48)                     | 68.1% (94)    | 21.5 pts | 0.740 |
| jaeger-ui (held out)                                         | 72.7% (11)                | 69.6% (135)   | 3.1 pts   | 98.6% (71)                     | 69.6% (135)   | 29.0 pts | 0.820 |
| miniflux (held out)                                          | 50.0% (2)                 | 68.6% (159)   | -18.6 pts | 98.0% (51)                     | 68.6% (159)   | 29.5 pts | 0.760 |
| eshop (held out)                                             | 85.1% (47)                | 69.1% (149)   | 16.0 pts  | 100.0% (37)                    | 69.1% (149)   | 30.9 pts | 0.745 |
| umami (held out)                                             | 98.0% (51)                | 72.3% (83)    | 25.8 pts  | 78.4% (37)                     | 72.3% (83)    | 6.1 pts  | 0.642 |
| held out, pooled (viewer, jaeger-ui, miniflux, eshop, umami) | 90.8% (174)               | 69.4% (620)   | 21.4 pts  | 93.9% (244)                    | 69.4% (620)   | 24.5 pts | 0.752 |
| in-sample, pooled                                            | 92.0% (87)                | 72.1% (233)   | 19.9 pts  | 97.6% (84)                     | 72.1% (233)   | 25.5 pts | 0.688 |
| dr-cli                                                       | 98.0% (51)                | 74.8% (151)   | 23.2 pts  | 100.0% (38)                    | 74.8% (151)   | 25.2 pts | 0.771 |
| fastapi                                                      | 82.9% (35)                | 54.3% (46)    | 28.5 pts  | 90.0% (10)                     | 54.3% (46)    | 35.7 pts | 0.484 |
| petclinic                                                    | 100.0% (1)                | 83.3% (36)    | 16.7 pts  | 97.2% (36)                     | 83.3% (36)    | 13.9 pts | 0.879 |

Held out, pooled: the accept band **ranks above the escalate band** and the not-element band **ranks above the escalate band**.

## Legacy verdict (stage and hide modes, which predate the founding rule)

Kept for comparison with TIER1_CALIBRATION.md sections 6 to 15; Tier 1 never stages or hides now, so this no longer judges the suggestions. Each band is verified on its own (`verdictOf`). Rule `lower-bound` (`HELD_OUT_RULE`): the band's Wilson interval clears the target (lower bound >= target); `within-interval` (shown for comparison): the interval reaches it. Pooling `pooled-with-floor` (`HELD_OUT_POOLING`): the band pooled over the held-out corpora meets the rule and no corpus's point estimate is under the target; `pooled` drops the floor; `each-corpus` asks every corpus to meet the rule alone. A band of fewer than 30 cards (`HELD_OUT_MIN_CARDS`) fails: here accept 174, not-element 244 pooled. Both bands verified is stage mode; the not-element band alone is hide mode.

| targets (type / none)                  | rule            | pooling           | accept | not-element | mode      |
| -------------------------------------- | --------------- | ----------------- | ------ | ----------- | --------- |
| 0.85 / 0.90                            | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.85 / 0.90                            | lower-bound     | pooled            | meets  | meets       | **stage** |
| 0.85 / 0.90                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.85 / 0.90                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.85 / 0.90                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.85 / 0.90                            | within-interval | each-corpus       | misses | misses      | suggest   |
| 0.88 / 0.90 **(the targets and rule)** | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.88 / 0.90                            | lower-bound     | pooled            | misses | meets       | **hide**  |
| 0.88 / 0.90                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.88 / 0.90                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.88 / 0.90                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.88 / 0.90                            | within-interval | each-corpus       | misses | misses      | suggest   |
| 0.90 / 0.90                            | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.90 / 0.90                            | lower-bound     | pooled            | misses | meets       | **hide**  |
| 0.90 / 0.90                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.90 / 0.90                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.90 / 0.90                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.90 / 0.90                            | within-interval | each-corpus       | misses | misses      | suggest   |
| 0.90 / 0.95                            | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.90 / 0.95                            | lower-bound     | pooled            | misses | misses      | suggest   |
| 0.90 / 0.95                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.90 / 0.95                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.90 / 0.95                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.90 / 0.95                            | within-interval | each-corpus       | misses | misses      | suggest   |

Under the targets (0.88 / 0.9, lower-bound, pooled-with-floor): **neither band verified**: `in-sample` (suggest mode).

The `heldOut` record for `DEFAULT_THRESHOLDS["dr-qset-2"]["clef"]`:

```json
{
  "corpora": [
    {
      "corpus": "viewer",
      "sourceCommit": "607ca095cd56ce9ef8435f2880bf8e6d3c709fa5",
      "cards": 205,
      "accept": {
        "cards": 63,
        "correct": 59
      },
      "notElement": {
        "cards": 48,
        "correct": 43
      }
    },
    {
      "corpus": "jaeger-ui",
      "sourceCommit": "d6bbc16428e0e195f5e1e6bc7a2a400ef48a3c7b",
      "cards": 217,
      "accept": {
        "cards": 11,
        "correct": 8
      },
      "notElement": {
        "cards": 71,
        "correct": 70
      }
    },
    {
      "corpus": "miniflux",
      "sourceCommit": "fb043227ef6ad98569c848e8cdade0d237dab87e",
      "cards": 212,
      "accept": {
        "cards": 2,
        "correct": 1
      },
      "notElement": {
        "cards": 51,
        "correct": 50
      }
    },
    {
      "corpus": "eshop",
      "sourceCommit": "913acea66708a59595351174cee9b29f37179d29",
      "cards": 233,
      "accept": {
        "cards": 47,
        "correct": 40
      },
      "notElement": {
        "cards": 37,
        "correct": 37
      }
    },
    {
      "corpus": "umami",
      "sourceCommit": "b18d5144dfe7342edeeca6f61d13ba3baabed9ad",
      "cards": 171,
      "accept": {
        "cards": 51,
        "correct": 50
      },
      "notElement": {
        "cards": 37,
        "correct": 29
      }
    }
  ],
  "run": "clef@cbm012-kind-tier0-qset2-spec016",
  "cards": 1038,
  "specVersion": "0.17.0",
  "date": "2026-12-03",
  "serving": {
    "provider": "cloudflare-workers-ai",
    "upstream": null
  },
  "criteriaDigest": "e2cd2d05669668f18aec8ee533eb1a4139cff0a8a2796196436bd4d640bb027a",
  "accept": {
    "cards": 174,
    "correct": 158
  },
  "notElement": {
    "cards": 244,
    "correct": 229
  }
}
```
