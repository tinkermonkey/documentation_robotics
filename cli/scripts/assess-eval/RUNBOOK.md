# Model review runbook

The protocol for track C of
[SELF_ASSESSMENT_ROADMAP.md](../../../docs/analyzers/SELF_ASSESSMENT_ROADMAP.md): one repository's
model reviewed with the question bank (`questions.json`, explained in
[REVIEW_QUESTION_BANK.md](../../../docs/analyzers/REVIEW_QUESTION_BANK.md)), then reviewed openly,
then judged by the maintainer. Any MCP-capable coding agent can follow it: everything it needs is
the dr MCP server (its `codebase_query` tool is the only way to the code graph), the source, and the files named here.

`<model>` below is the short name used with `--models` (for example `heimdall`). The files under
`data/<model>/` name the repository's elements and files and stay local (`data/.gitignore`).

## 0. Freeze

1. In the target repository, the working tree is clean, no changeset is active, and the model is
   at the spec version this harness reads (`project_status`).
2. Tag the starting point: `git tag assess/before-<YYYY-MM-DD>`.
3. Refresh the code index: `codebase_index` with `wait: 30`, then `status: true` until it is done.
4. Note the bank version in use (`questions.json`, `version`). It does not change during a round.
5. From this directory:

   ```bash
   bun witnesses.ts --models <model>=<repository path>
   ```

   This writes `data/<model>/witnesses.md`, the step A input.

## Step A: the questions

Work through the bank and nothing else. Do not fix what no question or ledger row asks about. Note
it in the log as `outside` (an `outside` key holding what you noticed), so step B and the maintainer
can see it.

1. **Open the changeset.** `changeset_create`, named `review-questions`, with the intent "Answers
   to review question bank <version>". Confirm the name with the maintainer first.
2. **Pre-pass P0.** Run `codebase_extract` with no `since`. It stages the element cards extraction
   would add. List the cards the model lacks, then `changeset_discard` the as-built changeset and
   `changeset_activate` `review-questions` again. Group the missing cards by layer. Each group is
   worked through under the question whose layers cover it (Q4 for application, Q7 for data, Q9
   for technology, and so on), not on its own.
3. **Each question, Q1 to Q14 in order:**
   1. Write a `begin` line to the log (below), now, with the current time (`date -u +%FT%TZ`).
      Every log line is written as the work happens, never reconstructed afterwards: `score.ts`
      attributes staged changes to questions by these timestamps.
   2. Check that it applies. `witnesses.md` says "Applies", "Does not apply", or "Applies if the
      code shows it: …". For the last, check the code. If the question does not apply, log
      `not-applicable` and move on.
   3. Run the code witnesses: the graph query (`codebase_query`: `view: "schema"` to see what the graph
      holds, `cypher` for routes, ADRs and imports, `view: "clusters"` and `"components"` for architecture),
      compared with the model. Page through a long answer with `page.nextOffset`.
   4. For every fired witness item, every code-witness difference, every ledger row assigned to the
      question and every P0 card in its group, find the evidence and decide.
      - Stage what is missing: `model_add` for elements and `relationship_add` for relationships,
        batched (`elements: [...]`, `relationships: [...]`). Check each type with `spec_type`, and
        follow the layer's modelling rules.
      - Give every staged element a source reference. Use `sourceProvenance: "extracted"` when it
        points at the code that is the element. Use `"inferred"` when the element is concluded
        rather than read, for example goals, outcomes, capabilities, personas and threats. Such
        intent may be proposed without a document naming it, and the log says why.
      - Large lists, for example hundreds of test cases with no coverage target: work by file or
        module, and log one line per group.
   5. Write an `end` line to the log, when the question's work is done.
4. **Close.** The close does not depend on `changeset_brief`'s unwired count.
   1. Run `bun log-check.ts --model <model>` (after `bun witnesses.ts`, so it can read
      `data/<model>/witnesses.json`). It checks that each question has a begin and an end in order,
      each item has one key and a known verdict, and every witness that fired has a verdict. Fix
      what it reports.
   2. `changeset_show` the changeset and check that it holds what the log says it staged.
      `changeset_brief` is optional: read its list of expected unwired links for the elements this
      changeset adds, and wire what the evidence supports. Its `optional` and `preexisting` counts
      are not yours to resolve.
   3. `changeset_deactivate`.

### The answer log

`data/<model>/answers.jsonl`, one JSON object per line:

```json
{"t":"2026-11-21T10:04:00Z","q":"Q7","event":"begin"}
{"t":"…","q":"Q7","witness":"collection-accessed","item":"data-store.collection.users","verdict":"wired","staged":["application.applicationfunction.save-user accesses data-store.collection.users"],"provenance":"extracted","evidence":["src/db/users.ts:42"],"note":""}
{"t":"…","q":"Q7","ledger":"type data-store.collection.maps-to.api.response (unused)","verdict":"expected-absent","evidence":[],"note":"no API returns a stored view directly"}
{"t":"…","q":"Q7","witness":"collection-in-database","verdict":"not-fired","note":""}
{"t":"…","q":"Q7","outside":"README says Postgres 14, compose pins 16","verdict":"outside","evidence":["docker-compose.yml:7"],"note":""}
{"t":"…","q":"Q7","p0":"data-store.collection.sessions","verdict":"added","staged":["data-store.collection.sessions"],"provenance":"extracted","evidence":["migrations/004.sql"]}
{"t":"…","q":"Q7","event":"end"}
```

Each item has exactly one of `witness`, `ledger`, `p0` and `outside`. The `verdict` is one of:

| Verdict           | Meaning                                                                                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wired`           | Relationships staged between existing elements                                                                                                                          |
| `added`           | Elements staged (with their relationships)                                                                                                                              |
| `expected-absent` | The system genuinely has none; `note` says why                                                                                                                          |
| `not-fired`       | A witness that did not fire (the model has what it asks for), logged as one line with no `item`                                                                         |
| `blind-spot`      | The code cannot tell; `note` says what would                                                                                                                            |
| `spec-gap`        | The spec has no type or triple for it: a candidate Context Studio proposal                                                                                              |
| `stale`           | The model has the element and the code no longer does (renamed, moved or removed); stage its removal or the fix, and `note` says what the code has now                  |
| `unsure`          | Undecided; `note` says what is in doubt                                                                                                                                 |
| `not-applicable`  | The question does not apply (question level only)                                                                                                                       |
| `outside`         | Something noticed that no question asked about; the row has an `outside` key (what was noticed) instead of `witness`, `ledger` or `p0`, and nothing is staged in step A |

Log every witness: one line with a verdict for each fired item (or group of items), and one `not-fired`
line for each witness that did not fire, so step C can tell "asked and satisfied" from "not asked".
A code witness gets a line either way.

`score.ts` (step C) uses the `begin` and `end` timestamps to attribute each staged change to a
question, and the session's token use from its transcript.

## Step B: open review

A fresh session that has not seen step A's reasoning.

1. Read step A's proposals with `changeset_show` on `review-questions`, so as not to repeat
   them. Then `changeset_create` `review-open`: step B stages there.
2. The prompt is the manual one, with no bank:

   > Review this architecture model against the code as an experienced software architect. Make it
   > complete: whatever the system has that the model lacks, and whatever the model gets wrong.
   > The changeset `review-questions` already proposes changes; don't repeat them.

3. Log in `data/<model>/open.jsonl`, in the same format with `q` set to a short category of your own
   choosing (for example `"deployment"` or `"error handling"`). The categories show what the bank
   is missing.
4. Record the session's total tokens at the end. This is experiment 1's control: the cost of the
   manual prompt.

## Step C: maintainer review

The maintainer reviews both changesets in the viewer (`review_open`), not one item per turn.
Accepted items land; rejected ones are noted with a reason. Then:

1. Tag the result: `git tag assess/after-<YYYY-MM-DD>`.
2. Score the run, from this directory:

   ```bash
   bun score.ts --model <model> --repo <repository path>
   ```

   It reads each step's changeset as staged (the first commit after the `assess/before` tag that
   holds it, so commit each changeset as its step leaves it, before step C changes it), the model
   at the `assess/after` tag, the answer logs, and `data/<model>/rejected-by-rule.jsonl` for the
   ruling or reason behind each rejection (one line per change: `changeset`, `seq`, `change`,
   `item`, `ruling`, `reason`). An item is accepted if the after model has it. Per question and
   per step B category it reports precision with a Wilson interval, the share of everything
   accepted, the verdict counts, spec-gap verdicts per register row (from a `register` key in the
   log, or mapped in `data/<model>/spec-gaps.json`), and tokens per accepted item. It writes
   `data/<model>/score-report.md` and `score.json`. Step B's categories that no question covers
   are candidates for the next bank version.
