# Held-out test: clef@cascade-baseline-6fab409-25937e on jaeger-ui, miniflux, umami, viewer, eshop

Generated 2026-12-13T16:02:59.299Z by `held-out.ts`. Question set dr-qset-2, model clef, served by cloudflare-workers-ai, spec 0.21.0. Corpora: held out `jaeger-ui` at d6bbc16428e0e195f5e1e6bc7a2a400ef48a3c7b, held out `miniflux` at fb043227ef6ad98569c848e8cdade0d237dab87e, held out `umami` at b18d5144dfe7342edeeca6f61d13ba3baabed9ad, seen `viewer` at 607ca095cd56ce9ef8435f2880bf8e6d3c709fa5, seen `eshop` at 913acea66708a59595351174cee9b29f37179d29. Seen corpora are reported in rows of their own and never pooled into the held-out rows, the record or a verdict. Thresholds T_layer 0.6, T_type 0.4, T_none 0.6 (the defaults in `bands.ts`). Intervals are Wilson 95%.

| scope                                          | gold cards | layer accuracy    | type accuracy, end to end | model-asked | accept: cards (coverage) | type precision      | not-element: cards (coverage) | precision           |
| ---------------------------------------------- | ---------- | ----------------- | ------------------------- | ----------- | ------------------------ | ------------------- | ----------------------------- | ------------------- |
| jaeger-ui (held out)                           | 223        | 82.5% (77.0-86.9) | 79.4% (73.6-84.2)         | 217         | 9 (4.1%)                 | 66.7% (35.4-87.9)   | 57 (26.3%)                    | 100.0% (93.7-100.0) |
| miniflux (held out)                            | 295        | 83.4% (78.7-87.2) | 81.7% (76.9-85.7)         | 212         | 2 (0.9%)                 | 50.0% (9.5-90.5)    | 43 (20.3%)                    | 97.7% (87.9-99.6)   |
| umami (held out)                               | 202        | 84.2% (78.5-88.5) | 81.2% (75.2-86.0)         | 171         | 46 (26.9%)               | 95.7% (85.5-98.8)   | 37 (21.6%)                    | 81.1% (65.8-90.5)   |
| held out, pooled (jaeger-ui, miniflux, umami)  | 720        | 83.3% (80.4-85.9) | 80.8% (77.8-83.5)         | 600         | 57 (9.5%)                | 89.5% (78.9-95.1)   | 137 (22.8%)                   | 94.2% (88.9-97.0)   |
| viewer (seen)                                  | 215        | 82.8% (77.2-87.2) | 79.1% (73.1-84.0)         | 205         | 62 (30.2%)               | 93.5% (84.6-97.5)   | 44 (21.5%)                    | 93.2% (81.8-97.7)   |
| eshop (seen)                                   | 233        | 83.3% (77.9-87.5) | 76.0% (70.1-81.0)         | 233         | 50 (21.5%)               | 84.0% (71.5-91.7)   | 40 (17.2%)                    | 100.0% (91.2-100.0) |
| in-sample, pooled (dr-cli, fastapi, petclinic) | 489        | 89.2% (86.1-91.6) | 83.4% (79.9-86.5)         | 404         | 76 (18.8%)               | 88.2% (79.0-93.6)   | 76 (18.8%)                    | 100.0% (95.2-100.0) |
| dr-cli                                         | 240        | 92.1% (88.0-94.9) | 82.1% (76.7-86.4)         | 240         | 41 (17.1%)               | 92.7% (80.6-97.5)   | 34 (14.2%)                    | 100.0% (89.8-100.0) |
| fastapi                                        | 143        | 80.4% (73.2-86.1) | 78.3% (70.9-84.3)         | 91          | 34 (37.4%)               | 82.4% (66.5-91.7)   | 9 (9.9%)                      | 100.0% (70.1-100.0) |
| petclinic                                      | 106        | 94.3% (88.2-97.4) | 93.4% (87.0-96.8)         | 73          | 1 (1.4%)                 | 100.0% (20.7-100.0) | 33 (45.2%)                    | 100.0% (89.6-100.0) |

## Ranking quality (the measure for suggestions)

Tier 1 only suggests: its bands order the cards an agent reads, so a band is judged by how much likelier its suggestions are right than those of the escalate band, the cards it ranks below, not by whether it is right often enough to act alone (#1492, #1602). Target (`RANKING_TARGETS`): the band pooled over the held-out corpora, at the lower bound of its Wilson 95% interval, is at least 10 points above the precision of the escalate band, with at least 30 cards, and no corpus with 10 or more cards in the band has it under its own escalate band. A suggestion is right when its layer and type match gold (a not-element suggestion: gold says `none`). The AUC is the chance that a card whose suggestion is right outranks one whose suggestion is wrong, by confidence; it is described, not a target.

| scope                                         | accept: precision (cards) | escalate band | lift      | not-element: precision (cards) | escalate band | lift     | AUC   |
| --------------------------------------------- | ------------------------- | ------------- | --------- | ------------------------------ | ------------- | -------- | ----- |
| jaeger-ui (held out)                          | 66.7% (9)                 | 71.5% (151)   | -4.9 pts  | 100.0% (57)                    | 71.5% (151)   | 28.5 pts | 0.806 |
| miniflux (held out)                           | 50.0% (2)                 | 71.3% (167)   | -21.3 pts | 97.7% (43)                     | 71.3% (167)   | 26.4 pts | 0.796 |
| umami (held out)                              | 95.7% (46)                | 68.2% (88)    | 27.5 pts  | 81.1% (37)                     | 68.2% (88)    | 12.9 pts | 0.649 |
| held out, pooled (jaeger-ui, miniflux, umami) | 89.5% (57)                | 70.7% (406)   | 18.8 pts  | 94.2% (137)                    | 70.7% (406)   | 23.5 pts | 0.753 |
| viewer (seen)                                 | 93.5% (62)                | 62.6% (99)    | 30.9 pts  | 93.2% (44)                     | 62.6% (99)    | 30.6 pts | 0.772 |
| eshop (seen)                                  | 84.0% (50)                | 66.4% (143)   | 17.6 pts  | 100.0% (40)                    | 66.4% (143)   | 33.6 pts | 0.727 |
| in-sample, pooled                             | 88.2% (76)                | 72.2% (252)   | 15.9 pts  | 100.0% (76)                    | 72.2% (252)   | 27.8 pts | 0.681 |
| dr-cli                                        | 92.7% (41)                | 75.8% (165)   | 16.9 pts  | 100.0% (34)                    | 75.8% (165)   | 24.2 pts | 0.759 |
| fastapi                                       | 82.4% (34)                | 47.9% (48)    | 34.4 pts  | 100.0% (9)                     | 47.9% (48)    | 52.1 pts | 0.486 |
| petclinic                                     | 100.0% (1)                | 87.2% (39)    | 12.8 pts  | 100.0% (33)                    | 87.2% (39)    | 12.8 pts | 0.891 |

Held out, pooled: the accept band **does not rank above the escalate band by the target** and the not-element band **ranks above the escalate band**.

## Legacy verdict (stage and hide modes, which predate the founding rule)

Kept for comparison with TIER1_CALIBRATION.md sections 6 to 15; Tier 1 never stages or hides now, so this no longer judges the suggestions. Each band is verified on its own (`verdictOf`). Rule `lower-bound` (`HELD_OUT_RULE`): the band's Wilson interval clears the target (lower bound >= target); `within-interval` (shown for comparison): the interval reaches it. Pooling `pooled-with-floor` (`HELD_OUT_POOLING`): the band pooled over the held-out corpora meets the rule and no corpus's point estimate is under the target; `pooled` drops the floor; `each-corpus` asks every corpus to meet the rule alone. A band of fewer than 30 cards (`HELD_OUT_MIN_CARDS`) fails: here accept 57, not-element 137 pooled. Both bands verified is stage mode; the not-element band alone is hide mode.

| targets (type / none)                  | rule            | pooling           | accept | not-element | mode      |
| -------------------------------------- | --------------- | ----------------- | ------ | ----------- | --------- |
| 0.85 / 0.90                            | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.85 / 0.90                            | lower-bound     | pooled            | misses | misses      | suggest   |
| 0.85 / 0.90                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.85 / 0.90                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.85 / 0.90                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.85 / 0.90                            | within-interval | each-corpus       | misses | meets       | **hide**  |
| 0.88 / 0.90 **(the targets and rule)** | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.88 / 0.90                            | lower-bound     | pooled            | misses | misses      | suggest   |
| 0.88 / 0.90                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.88 / 0.90                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.88 / 0.90                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.88 / 0.90                            | within-interval | each-corpus       | misses | meets       | **hide**  |
| 0.90 / 0.90                            | lower-bound     | pooled-with-floor | misses | misses      | suggest   |
| 0.90 / 0.90                            | lower-bound     | pooled            | misses | misses      | suggest   |
| 0.90 / 0.90                            | lower-bound     | each-corpus       | misses | misses      | suggest   |
| 0.90 / 0.90                            | within-interval | pooled-with-floor | misses | misses      | suggest   |
| 0.90 / 0.90                            | within-interval | pooled            | meets  | meets       | **stage** |
| 0.90 / 0.90                            | within-interval | each-corpus       | misses | meets       | **hide**  |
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
      "corpus": "jaeger-ui",
      "sourceCommit": "d6bbc16428e0e195f5e1e6bc7a2a400ef48a3c7b",
      "cards": 217,
      "accept": {
        "cards": 9,
        "correct": 6
      },
      "notElement": {
        "cards": 57,
        "correct": 57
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
        "cards": 43,
        "correct": 42
      }
    },
    {
      "corpus": "umami",
      "sourceCommit": "b18d5144dfe7342edeeca6f61d13ba3baabed9ad",
      "cards": 171,
      "accept": {
        "cards": 46,
        "correct": 44
      },
      "notElement": {
        "cards": 37,
        "correct": 30
      }
    }
  ],
  "run": "clef@cascade-baseline-6fab409-25937e",
  "cards": 600,
  "specVersion": "0.21.0",
  "date": "2026-12-13",
  "serving": {
    "provider": "cloudflare-workers-ai",
    "upstream": null
  },
  "criteriaDigest": "9df2206a2f17586fff0a948fd26d4120daede03b8195a8a68ce8aead2de52be6",
  "accept": {
    "cards": 57,
    "correct": 51
  },
  "notElement": {
    "cards": 137,
    "correct": 129
  }
}
```
