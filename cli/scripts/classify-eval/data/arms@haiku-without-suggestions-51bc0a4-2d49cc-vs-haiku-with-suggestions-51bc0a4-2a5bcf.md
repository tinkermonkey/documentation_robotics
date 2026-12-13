# claude-haiku@haiku-without-suggestions-51bc0a4-2d49cc against claude-haiku@haiku-with-suggestions-51bc0a4-2a5bcf

With suggestions: `claude-haiku@haiku-with-suggestions-51bc0a4-2a5bcf`. Without: `claude-haiku@haiku-without-suggestions-51bc0a4-2d49cc`. Accuracy is against gold (a failed call counts as wrong); the p-values are exact McNemar tests on the cards one run gets right and the other wrong, never pooled across runs. Wilson 95% intervals.

### Held-out corpora, pooled (jaeger-ui, miniflux, umami)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p       | Type, with        | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ------- | ----------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 720   | 63.2% (59.6-66.6) | 67.1% (63.6-70.4) | 114 / 142                    | 0.091   | 59.7% (56.1-63.2) | 62.2% (58.6-65.7) | 124 / 142                   | 0.297   |
| answered by the model in both runs                  | 600   | 56.7% (52.7-60.6) | 72.7% (69.0-76.1) | 44 / 140                     | < 0.001 | 52.5% (48.5-56.5) | 67.5% (63.7-71.1) | 52 / 142                    | < 0.001 |
| of those, a narrowing rule sent its candidates      | 155   | 83.2% (76.6-88.3) | 83.2% (76.6-88.3) | 6 / 6                        | 1.000   | 80.6% (73.7-86.1) | 79.4% (72.3-85.0) | 9 / 7                       | 0.804   |
| of those, no narrowing rule (at most the kind note) | 445   | 47.4% (42.8-52.1) | 69.0% (64.5-73.1) | 38 / 134                     | < 0.001 | 42.7% (38.2-47.3) | 63.4% (58.8-67.7) | 43 / 135                    | < 0.001 |
| decided by a Tier 0 rule in the with run            | 120   | 95.8% (90.6-98.2) | 39.2% (30.9-48.1) | 70 / 2                       | < 0.001 | 95.8% (90.6-98.2) | 35.8% (27.8-44.7) | 72 / 0                      | < 0.001 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 290         | 204                            | 90             | 86                    |
| without suggestions                  | 290         | 110                            | 182            | 180                   |
| with: Tier 0 rule                    | 38          | 1                              | 41             | 37                    |
| without: the model on the same cards | 38          | 37                             | 36             | 1                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 600   | 0.237                   | 0.172                      |
| layer, without                         | 596   | 0.142                   | 0.091                      |
| type, with                             | 510   | 0.247                   | 0.233                      |
| type, without                          | 414   | 0.169                   | 0.057                      |

- Type reliability, with: 0.0-0.5: 59 cards, said 33%, right 20%; 0.5-0.7: 177 cards, said 57%, right 25%; 0.7-0.9: 204 cards, said 78%, right 52%; 0.9-1.0: 70 cards, said 90%, right 94%
- Type reliability, without: 0.0-0.5: 101 cards, said 27%, right 13%; 0.5-0.7: 129 cards, said 56%, right 50%; 0.7-0.9: 168 cards, said 80%, right 79%; 0.9-1.0: 16 cards, said 90%, right 94%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 600         | 0      | $0.5992 | 2.85 s       | 2.75 s         |
| without, all cards                 | 720         | 4      | $0.6677 | 2.26 s       | 1.90 s         |
| with, the cards the model answered | 600         | 0      | $0.5992 | 2.85 s       | 2.75 s         |
| without, the same cards            | 600         | 4      | $0.5548 | 2.25 s       | 1.88 s         |

### Every corpus, pooled (dr-cli, fastapi, petclinic, viewer, jaeger-ui, miniflux, eshop, umami)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p       | Type, with        | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ------- | ----------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 1657  | 68.7% (66.5-70.9) | 70.7% (68.4-72.8) | 232 / 264                    | 0.164   | 64.3% (61.9-66.5) | 66.3% (64.0-68.5) | 247 / 280                   | 0.163   |
| answered by the model in both runs                  | 1442  | 64.6% (62.1-67.1) | 74.5% (72.2-76.7) | 118 / 260                    | < 0.001 | 59.5% (56.9-62.0) | 69.8% (67.4-72.1) | 129 / 278                   | < 0.001 |
| of those, a narrowing rule sent its candidates      | 380   | 86.6% (82.8-89.6) | 83.7% (79.6-87.1) | 21 / 10                      | 0.071   | 84.2% (80.2-87.5) | 80.0% (75.7-83.7) | 28 / 12                     | 0.017   |
| of those, no narrowing rule (at most the kind note) | 1062  | 56.8% (53.8-59.7) | 71.2% (68.4-73.8) | 97 / 250                     | < 0.001 | 50.7% (47.7-53.7) | 66.2% (63.3-69.0) | 101 / 266                   | < 0.001 |
| decided by a Tier 0 rule in the with run            | 215   | 96.3% (92.8-98.1) | 45.1% (38.6-51.8) | 114 / 4                      | < 0.001 | 96.3% (92.8-98.1) | 42.3% (35.9-49.0) | 118 / 2                     | < 0.001 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 618         | 408                            | 218            | 210                   |
| without suggestions                  | 618         | 224                            | 417            | 394                   |
| with: Tier 0 rule                    | 86          | 1                              | 90             | 85                    |
| without: the model on the same cards | 86          | 67                             | 54             | 19                    |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 1442  | 0.200                   | 0.108                      |
| layer, without                         | 1437  | 0.136                   | 0.083                      |
| type, with                             | 1224  | 0.218                   | 0.187                      |
| type, without                          | 1020  | 0.155                   | 0.077                      |

- Type reliability, with: 0.0-0.5: 112 cards, said 34%, right 18%; 0.5-0.7: 391 cards, said 57%, right 29%; 0.7-0.9: 513 cards, said 79%, right 61%; 0.9-1.0: 208 cards, said 90%, right 97%
- Type reliability, without: 0.0-0.5: 212 cards, said 27%, right 13%; 0.5-0.7: 277 cards, said 57%, right 48%; 0.7-0.9: 448 cards, said 79%, right 83%; 0.9-1.0: 83 cards, said 90%, right 98%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 1442        | 0      | $1.4697 | 2.80 s       | 2.76 s         |
| without, all cards                 | 1657        | 5      | $1.5539 | 2.36 s       | 2.09 s         |
| with, the cards the model answered | 1442        | 0      | $1.4697 | 2.80 s       | 2.76 s         |
| without, the same cards            | 1442        | 5      | $1.3487 | 2.34 s       | 2.05 s         |

### dr-cli (in-sample)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p     | Type, with        | Type, without     | Type: without lost / gained | p     |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ----- | ----------------- | ----------------- | --------------------------- | ----- |
| all cards                                           | 240   | 73.3% (67.4-78.5) | 72.1% (66.1-77.4) | 44 / 41                      | 0.828 | 62.1% (55.8-68.0) | 67.1% (60.9-72.7) | 41 / 53                     | 0.256 |
| answered by the model in both runs                  | 240   | 73.3% (67.4-78.5) | 72.1% (66.1-77.4) | 44 / 41                      | 0.828 | 62.1% (55.8-68.0) | 67.1% (60.9-72.7) | 41 / 53                     | 0.256 |
| of those, a narrowing rule sent its candidates      | 60    | 95.0% (86.3-98.3) | 83.3% (72.0-90.7) | 8 / 1                        | 0.039 | 95.0% (86.3-98.3) | 83.3% (72.0-90.7) | 8 / 1                       | 0.039 |
| of those, no narrowing rule (at most the kind note) | 180   | 66.1% (58.9-72.6) | 68.3% (61.2-74.7) | 36 / 40                      | 0.731 | 51.1% (43.9-58.3) | 61.7% (54.4-68.5) | 33 / 52                     | 0.050 |
| decided by a Tier 0 rule in the with run            | 0     | n/a               | n/a               | 0 / 0                        | 1.000 | n/a               | n/a               | 0 / 0                       | 1.000 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 73          | 55                             | 20             | 18                    |
| without suggestions                  | 73          | 19                             | 70             | 54                    |
| with: Tier 0 rule                    | 0           | 0                              | 0              | 0                     |
| without: the model on the same cards | 0           | 0                              | 0              | 0                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 240   | 0.166                   | 0.045                      |
| layer, without                         | 239   | 0.123                   | 0.105                      |
| type, with                             | 220   | 0.202                   | 0.131                      |
| type, without                          | 169   | 0.140                   | 0.072                      |

- Type reliability, with: 0.0-0.5: 17 cards, said 35%, right 24%; 0.5-0.7: 71 cards, said 57%, right 37%; 0.7-0.9: 102 cards, said 79%, right 70%; 0.9-1.0: 30 cards, said 90%, right 100%
- Type reliability, without: 0.0-0.5: 40 cards, said 23%, right 15%; 0.5-0.7: 52 cards, said 58%, right 60%; 0.7-0.9: 68 cards, said 79%, right 91%; 0.9-1.0: 9 cards, said 90%, right 89%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 240         | 0      | $0.2702 | 2.56 s       | 2.36 s         |
| without, all cards                 | 240         | 1      | $0.2207 | 2.12 s       | 1.88 s         |
| with, the cards the model answered | 240         | 0      | $0.2702 | 2.56 s       | 2.36 s         |
| without, the same cards            | 240         | 1      | $0.2207 | 2.12 s       | 1.88 s         |

### fastapi (in-sample)

| Pool                                                | Cards | Layer, with         | Layer, without    | Layer: without lost / gained | p       | Type, with          | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ------------------- | ----------------- | ---------------------------- | ------- | ------------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 143   | 86.7% (80.2-91.3)   | 70.6% (62.7-77.5) | 27 / 4                       | < 0.001 | 81.8% (74.7-87.3)   | 63.6% (55.5-71.1) | 30 / 4                      | < 0.001 |
| answered by the model in both runs                  | 91    | 79.1% (69.7-86.2)   | 81.3% (72.1-88.0) | 2 / 4                        | 0.688   | 71.4% (61.4-79.7)   | 70.3% (60.3-78.7) | 5 / 4                       | 1.000   |
| of those, a narrowing rule sent its candidates      | 33    | 66.7% (49.6-80.2)   | 69.7% (52.7-82.6) | 0 / 1                        | 1.000   | 63.6% (46.6-77.8)   | 57.6% (40.8-72.8) | 3 / 1                       | 0.625   |
| of those, no narrowing rule (at most the kind note) | 58    | 86.2% (75.1-92.8)   | 87.9% (77.1-94.0) | 2 / 3                        | 1.000   | 75.9% (63.5-85.0)   | 77.6% (65.3-86.4) | 2 / 3                       | 1.000   |
| decided by a Tier 0 rule in the with run            | 52    | 100.0% (93.1-100.0) | 51.9% (38.7-64.9) | 25 / 0                       | < 0.001 | 100.0% (93.1-100.0) | 51.9% (38.7-64.9) | 25 / 0                      | < 0.001 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 25          | 17                             | 8              | 8                     |
| without suggestions                  | 25          | 13                             | 13             | 12                    |
| with: Tier 0 rule                    | 35          | 0                              | 35             | 35                    |
| without: the model on the same cards | 35          | 20                             | 15             | 15                    |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 91    | 0.155                   | 0.047                      |
| layer, without                         | 91    | 0.140                   | 0.060                      |
| type, with                             | 83    | 0.182                   | 0.068                      |
| type, without                          | 78    | 0.149                   | 0.113                      |

- Type reliability, with: 0.0-0.5: 4 cards, said 29%, right 25%; 0.5-0.7: 20 cards, said 57%, right 45%; 0.7-0.9: 35 cards, said 79%, right 71%; 0.9-1.0: 24 cards, said 90%, right 92%
- Type reliability, without: 0.0-0.5: 9 cards, said 37%, right 0%; 0.5-0.7: 14 cards, said 60%, right 36%; 0.7-0.9: 36 cards, said 79%, right 78%; 0.9-1.0: 19 cards, said 90%, right 100%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 91          | 0      | $0.0930 | 3.16 s       | 3.15 s         |
| without, all cards                 | 143         | 0      | $0.1363 | 2.62 s       | 2.74 s         |
| with, the cards the model answered | 91          | 0      | $0.0930 | 3.16 s       | 3.15 s         |
| without, the same cards            | 91          | 0      | $0.0868 | 2.53 s       | 2.60 s         |

### petclinic (in-sample)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p       | Type, with        | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ------- | ----------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 106   | 74.5% (65.5-81.9) | 75.5% (66.5-82.7) | 11 / 12                      | 1.000   | 73.6% (64.5-81.0) | 72.6% (63.5-80.2) | 13 / 12                     | 1.000   |
| answered by the model in both runs                  | 73    | 65.8% (54.3-75.6) | 80.8% (70.3-88.2) | 0 / 11                       | < 0.001 | 64.4% (52.9-74.4) | 79.5% (68.8-87.1) | 0 / 11                      | < 0.001 |
| of those, a narrowing rule sent its candidates      | 0     | n/a               | n/a               | 0 / 0                        | 1.000   | n/a               | n/a               | 0 / 0                       | 1.000   |
| of those, no narrowing rule (at most the kind note) | 73    | 65.8% (54.3-75.6) | 80.8% (70.3-88.2) | 0 / 11                       | < 0.001 | 64.4% (52.9-74.4) | 79.5% (68.8-87.1) | 0 / 11                      | < 0.001 |
| decided by a Tier 0 rule in the with run            | 33    | 93.9% (80.4-98.3) | 63.6% (46.6-77.8) | 11 / 1                       | 0.006   | 93.9% (80.4-98.3) | 57.6% (40.8-72.8) | 13 / 1                      | 0.002   |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 48          | 22                             | 26             | 26                    |
| without suggestions                  | 48          | 11                             | 37             | 37                    |
| with: Tier 0 rule                    | 4           | 0                              | 4              | 4                     |
| without: the model on the same cards | 4           | 2                              | 2              | 2                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 73    | 0.185                   | 0.128                      |
| layer, without                         | 73    | 0.098                   | 0.099                      |
| type, with                             | 47    | 0.208                   | 0.285                      |
| type, without                          | 36    | 0.129                   | 0.148                      |

- Type reliability, with: 0.0-0.5: 3 cards, said 35%, right 0%; 0.5-0.7: 21 cards, said 56%, right 14%; 0.7-0.9: 12 cards, said 79%, right 58%; 0.9-1.0: 11 cards, said 90%, right 100%
- Type reliability, without: 0.0-0.5: 7 cards, said 29%, right 0%; 0.5-0.7: 9 cards, said 57%, right 33%; 0.7-0.9: 13 cards, said 81%, right 85%; 0.9-1.0: 7 cards, said 90%, right 100%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 73          | 0      | $0.0700 | 2.51 s       | 2.41 s         |
| without, all cards                 | 106         | 0      | $0.1026 | 2.67 s       | 2.52 s         |
| with, the cards the model answered | 73          | 0      | $0.0700 | 2.51 s       | 2.41 s         |
| without, the same cards            | 73          | 0      | $0.0693 | 2.55 s       | 2.30 s         |

### viewer (seen)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p     | Type, with        | Type, without     | Type: without lost / gained | p     |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ----- | ----------------- | ----------------- | --------------------------- | ----- |
| all cards                                           | 215   | 70.2% (63.8-75.9) | 74.4% (68.2-79.8) | 20 / 29                      | 0.253 | 64.7% (58.1-70.7) | 69.3% (62.8-75.1) | 22 / 32                     | 0.220 |
| answered by the model in both runs                  | 205   | 69.3% (62.6-75.2) | 77.1% (70.9-82.3) | 12 / 28                      | 0.017 | 63.4% (56.6-69.7) | 71.7% (65.2-77.4) | 14 / 31                     | 0.016 |
| of those, a narrowing rule sent its candidates      | 90    | 93.3% (86.2-96.9) | 90.0% (82.1-94.6) | 4 / 1                        | 0.375 | 88.9% (80.7-93.9) | 85.6% (76.8-91.4) | 5 / 2                       | 0.453 |
| of those, no narrowing rule (at most the kind note) | 115   | 50.4% (41.4-59.4) | 67.0% (57.9-74.9) | 8 / 27                       | 0.002 | 43.5% (34.8-52.6) | 60.9% (51.7-69.3) | 9 / 29                      | 0.002 |
| decided by a Tier 0 rule in the with run            | 10    | 90.0% (59.6-98.2) | 20.0% (5.7-51.0)  | 8 / 1                        | 0.039 | 90.0% (59.6-98.2) | 20.0% (5.7-51.0)  | 8 / 1                       | 0.039 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 81          | 54                             | 27             | 27                    |
| without suggestions                  | 81          | 33                             | 51             | 48                    |
| with: Tier 0 rule                    | 9           | 0                              | 10             | 9                     |
| without: the model on the same cards | 9           | 8                              | 1              | 1                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 205   | 0.167                   | 0.109                      |
| layer, without                         | 205   | 0.128                   | 0.116                      |
| type, with                             | 178   | 0.182                   | 0.196                      |
| type, without                          | 154   | 0.133                   | 0.136                      |

- Type reliability, with: 0.0-0.5: 11 cards, said 37%, right 0%; 0.5-0.7: 54 cards, said 56%, right 26%; 0.7-0.9: 67 cards, said 80%, right 64%; 0.9-1.0: 46 cards, said 91%, right 100%
- Type reliability, without: 0.0-0.5: 31 cards, said 30%, right 13%; 0.5-0.7: 28 cards, said 58%, right 32%; 0.7-0.9: 81 cards, said 80%, right 89%; 0.9-1.0: 14 cards, said 90%, right 100%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 205         | 0      | $0.2004 | 2.64 s       | 2.61 s         |
| without, all cards                 | 215         | 0      | $0.1989 | 2.15 s       | 1.87 s         |
| with, the cards the model answered | 205         | 0      | $0.2004 | 2.64 s       | 2.61 s         |
| without, the same cards            | 205         | 0      | $0.1894 | 2.14 s       | 1.87 s         |

### jaeger-ui (held-out)

| Pool                                                | Cards | Layer, with         | Layer, without    | Layer: without lost / gained | p       | Type, with          | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ------------------- | ----------------- | ---------------------------- | ------- | ------------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 223   | 54.3% (47.7-60.7)   | 73.1% (66.9-78.5) | 20 / 62                      | < 0.001 | 50.2% (43.7-56.7)   | 69.1% (62.7-74.8) | 21 / 63                     | < 0.001 |
| answered by the model in both runs                  | 217   | 53.0% (46.4-59.5)   | 75.1% (69.0-80.4) | 14 / 62                      | < 0.001 | 48.8% (42.3-55.5)   | 71.0% (64.6-76.6) | 15 / 63                     | < 0.001 |
| of those, a narrowing rule sent its candidates      | 59    | 84.7% (73.5-91.8)   | 79.7% (67.7-88.0) | 3 / 0                        | 0.250   | 83.1% (71.5-90.5)   | 78.0% (65.9-86.6) | 3 / 0                       | 0.250   |
| of those, no narrowing rule (at most the kind note) | 158   | 41.1% (33.8-48.9)   | 73.4% (66.0-79.7) | 11 / 62                      | < 0.001 | 36.1% (29.0-43.8)   | 68.4% (60.7-75.1) | 12 / 63                     | < 0.001 |
| decided by a Tier 0 rule in the with run            | 6     | 100.0% (61.0-100.0) | 0.0% (0.0-39.0)   | 6 / 0                        | 0.031   | 100.0% (61.0-100.0) | 0.0% (0.0-39.0)   | 6 / 0                       | 0.031   |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 130         | 96                             | 35             | 34                    |
| without suggestions                  | 130         | 39                             | 92             | 91                    |
| with: Tier 0 rule                    | 6           | 0                              | 6              | 6                     |
| without: the model on the same cards | 6           | 6                              | 0              | 0                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 217   | 0.274                   | 0.224                      |
| layer, without                         | 216   | 0.125                   | 0.106                      |
| type, with                             | 182   | 0.277                   | 0.302                      |
| type, without                          | 124   | 0.174                   | 0.058                      |

- Type reliability, with: 0.0-0.5: 20 cards, said 32%, right 10%; 0.5-0.7: 54 cards, said 57%, right 22%; 0.7-0.9: 86 cards, said 78%, right 43%; 0.9-1.0: 22 cards, said 90%, right 95%
- Type reliability, without: 0.0-0.5: 41 cards, said 24%, right 20%; 0.5-0.7: 25 cards, said 55%, right 48%; 0.7-0.9: 56 cards, said 80%, right 75%; 0.9-1.0: 2 cards, said 90%, right 50%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 217         | 0      | $0.2075 | 2.44 s       | 2.25 s         |
| without, all cards                 | 223         | 1      | $0.2003 | 1.95 s       | 1.78 s         |
| with, the cards the model answered | 217         | 0      | $0.2075 | 2.44 s       | 2.25 s         |
| without, the same cards            | 217         | 1      | $0.1946 | 1.94 s       | 1.78 s         |

### miniflux (held-out)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p       | Type, with        | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ------- | ----------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 295   | 61.0% (55.3-66.4) | 63.1% (57.4-68.4) | 55 / 61                      | 0.643   | 58.0% (52.3-63.5) | 58.3% (52.6-63.8) | 59 / 60                     | 1.000   |
| answered by the model in both runs                  | 212   | 47.6% (41.0-54.3) | 65.6% (58.9-71.6) | 21 / 59                      | < 0.001 | 43.4% (36.9-50.1) | 60.8% (54.1-67.2) | 23 / 60                     | < 0.001 |
| of those, a narrowing rule sent its candidates      | 4     | 25.0% (4.6-69.9)  | 25.0% (4.6-69.9)  | 1 / 1                        | 1.000   | 25.0% (4.6-69.9)  | 25.0% (4.6-69.9)  | 1 / 1                       | 1.000   |
| of those, no narrowing rule (at most the kind note) | 208   | 48.1% (41.4-54.8) | 66.3% (59.7-72.4) | 20 / 58                      | < 0.001 | 43.8% (37.2-50.5) | 61.5% (54.8-67.9) | 22 / 59                     | < 0.001 |
| decided by a Tier 0 rule in the with run            | 83    | 95.2% (88.3-98.1) | 56.6% (45.9-66.8) | 34 / 2                       | < 0.001 | 95.2% (88.3-98.1) | 51.8% (41.2-62.2) | 36 / 0                      | < 0.001 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 107         | 76                             | 31             | 31                    |
| without suggestions                  | 107         | 42                             | 65             | 65                    |
| with: Tier 0 rule                    | 2           | 1                              | 4              | 1                     |
| without: the model on the same cards | 2           | 1                              | 36             | 1                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 212   | 0.260                   | 0.207                      |
| layer, without                         | 209   | 0.176                   | 0.059                      |
| type, with                             | 181   | 0.284                   | 0.262                      |
| type, without                          | 144   | 0.207                   | 0.096                      |

- Type reliability, with: 0.0-0.5: 26 cards, said 34%, right 27%; 0.5-0.7: 92 cards, said 56%, right 26%; 0.7-0.9: 62 cards, said 75%, right 48%; 0.9-1.0: 1 cards, said 90%, right 0%
- Type reliability, without: 0.0-0.5: 37 cards, said 28%, right 8%; 0.5-0.7: 71 cards, said 57%, right 55%; 0.7-0.9: 36 cards, said 76%, right 61%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 212         | 0      | $0.2207 | 3.26 s       | 3.34 s         |
| without, all cards                 | 295         | 3      | $0.2800 | 2.49 s       | 2.21 s         |
| with, the cards the model answered | 212         | 0      | $0.2207 | 3.26 s       | 3.34 s         |
| without, the same cards            | 212         | 3      | $0.2028 | 2.60 s       | 2.49 s         |

### eshop (seen)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p     | Type, with        | Type, without     | Type: without lost / gained | p     |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ----- | ----------------- | ----------------- | --------------------------- | ----- |
| all cards                                           | 233   | 66.1% (59.8-71.9) | 74.7% (68.7-79.8) | 16 / 36                      | 0.008 | 65.2% (58.9-71.1) | 73.8% (67.8-79.0) | 17 / 37                     | 0.009 |
| answered by the model in both runs                  | 233   | 66.1% (59.8-71.9) | 74.7% (68.7-79.8) | 16 / 36                      | 0.008 | 65.2% (58.9-71.1) | 73.8% (67.8-79.0) | 17 / 37                     | 0.009 |
| of those, a narrowing rule sent its candidates      | 42    | 88.1% (75.0-94.8) | 83.3% (69.4-91.7) | 3 / 1                        | 0.625 | 88.1% (75.0-94.8) | 83.3% (69.4-91.7) | 3 / 1                       | 0.625 |
| of those, no narrowing rule (at most the kind note) | 191   | 61.3% (54.2-67.9) | 72.8% (66.1-78.6) | 13 / 35                      | 0.002 | 60.2% (53.1-66.9) | 71.7% (65.0-77.6) | 14 / 36                     | 0.003 |
| decided by a Tier 0 rule in the with run            | 0     | n/a               | n/a               | 0 / 0                        | 1.000 | n/a               | n/a               | 0 / 0                       | 1.000 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 101         | 56                             | 47             | 45                    |
| without suggestions                  | 101         | 38                             | 64             | 63                    |
| with: Tier 0 rule                    | 0           | 0                              | 0              | 0                     |
| without: the model on the same cards | 0           | 0                              | 0              | 0                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 233   | 0.194                   | 0.078                      |
| layer, without                         | 233   | 0.150                   | 0.065                      |
| type, with                             | 186   | 0.211                   | 0.147                      |
| type, without                          | 169   | 0.166                   | 0.082                      |

- Type reliability, with: 0.0-0.5: 18 cards, said 33%, right 17%; 0.5-0.7: 48 cards, said 58%, right 38%; 0.7-0.9: 93 cards, said 78%, right 65%; 0.9-1.0: 27 cards, said 90%, right 96%
- Type reliability, without: 0.0-0.5: 24 cards, said 28%, right 21%; 0.5-0.7: 45 cards, said 58%, right 42%; 0.7-0.9: 82 cards, said 77%, right 82%; 0.9-1.0: 18 cards, said 91%, right 100%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 233         | 0      | $0.2369 | 3.05 s       | 2.97 s         |
| without, all cards                 | 233         | 0      | $0.2277 | 2.84 s       | 2.89 s         |
| with, the cards the model answered | 233         | 0      | $0.2369 | 3.05 s       | 2.97 s         |
| without, the same cards            | 233         | 0      | $0.2277 | 2.84 s       | 2.89 s         |

### umami (held-out)

| Pool                                                | Cards | Layer, with       | Layer, without    | Layer: without lost / gained | p       | Type, with        | Type, without     | Type: without lost / gained | p       |
| --------------------------------------------------- | ----- | ----------------- | ----------------- | ---------------------------- | ------- | ----------------- | ----------------- | --------------------------- | ------- |
| all cards                                           | 202   | 76.2% (69.9-81.6) | 66.3% (59.6-72.5) | 39 / 19                      | 0.012   | 72.8% (66.3-78.4) | 60.4% (53.5-66.9) | 44 / 19                     | 0.002   |
| answered by the model in both runs                  | 171   | 72.5% (65.4-78.7) | 78.4% (71.6-83.9) | 9 / 19                       | 0.087   | 68.4% (61.1-74.9) | 71.3% (64.2-77.6) | 14 / 19                     | 0.487   |
| of those, a narrowing rule sent its candidates      | 92    | 84.8% (76.1-90.7) | 88.0% (79.8-93.2) | 2 / 5                        | 0.453   | 81.5% (72.4-88.1) | 82.6% (73.6-89.0) | 5 / 6                       | 1.000   |
| of those, no narrowing rule (at most the kind note) | 79    | 58.2% (47.2-68.5) | 67.1% (56.1-76.4) | 7 / 14                       | 0.189   | 53.2% (42.3-63.8) | 58.2% (47.2-68.5) | 9 / 13                      | 0.523   |
| decided by a Tier 0 rule in the with run            | 31    | 96.8% (83.8-99.4) | 0.0% (0.0-11.0)   | 30 / 0                       | < 0.001 | 96.8% (83.8-99.4) | 0.0% (0.0-11.0)   | 30 / 0                      | < 0.001 |

| Run, on the cards the model answered | Gold `none` | Of those, placed as an element | Answers `none` | Of those, gold `none` |
| ------------------------------------ | ----------- | ------------------------------ | -------------- | --------------------- |
| with suggestions                     | 53          | 32                             | 24             | 21                    |
| without suggestions                  | 53          | 29                             | 25             | 24                    |
| with: Tier 0 rule                    | 30          | 0                              | 31             | 30                    |
| without: the model on the same cards | 30          | 30                             | 0              | 0                     |

| Calibration (cards the model answered) | Cards | Brier (lower is better) | Expected calibration error |
| -------------------------------------- | ----- | ----------------------- | -------------------------- |
| layer, with                            | 171   | 0.161                   | 0.074                      |
| layer, without                         | 171   | 0.121                   | 0.111                      |
| type, with                             | 147   | 0.165                   | 0.124                      |
| type, without                          | 146   | 0.127                   | 0.111                      |

- Type reliability, with: 0.0-0.5: 13 cards, said 32%, right 23%; 0.5-0.7: 31 cards, said 56%, right 29%; 0.7-0.9: 56 cards, said 81%, right 70%; 0.9-1.0: 47 cards, said 91%, right 96%
- Type reliability, without: 0.0-0.5: 23 cards, said 28%, right 9%; 0.5-0.7: 33 cards, said 56%, right 42%; 0.7-0.9: 76 cards, said 82%, right 89%; 0.9-1.0: 14 cards, said 90%, right 100%

| Cost and time                      | Model calls | Failed | Spend   | Mean latency | Median latency |
| ---------------------------------- | ----------- | ------ | ------- | ------------ | -------------- |
| with, all cards                    | 171         | 0      | $0.1710 | 2.85 s       | 2.78 s         |
| without, all cards                 | 202         | 0      | $0.1873 | 2.27 s       | 1.92 s         |
| with, the cards the model answered | 171         | 0      | $0.1710 | 2.85 s       | 2.78 s         |
| without, the same cards            | 171         | 0      | $0.1574 | 2.20 s       | 1.87 s         |
