# assess-eval

Experimental harness for the assessment pass: a stage after extraction that asks whether the
model it produced is complete. Design and experiment plan:
[docs/analyzers/SELF_ASSESSMENT_DESIGN.md](../../../docs/analyzers/SELF_ASSESSMENT_DESIGN.md).
Results: [docs/analyzers/SELF_ASSESSMENT_RESULTS.md](../../../docs/analyzers/SELF_ASSESSMENT_RESULTS.md).

Not a `dr` command. Nothing here calls a model (except `step-a.ts`, which does only past its spend guard) or writes to a DR model: it reads model YAML, the
compiled spec (`spec/dist`), the CBM edge mapping, and, when codebase-memory-mcp has an index for
the model's repository, the code graph.

## Run

From this directory, with the CLI's dependencies installed (`cd cli && npm install`):

```bash
M="viewer=~/workspace/documentation_robotics_viewer,context-studio=~/workspace/context-studio,heimdall=~/workspace/heimdall,stagecraft=~/workspace/stagecraft"
bun ledger.ts --models $M        # experiment 1: the ledger and each finder's volume
bun seeded.ts --models $M        # experiment 3: seeded gaps
bun label-sheet.ts --models viewer=~/workspace/documentation_robotics_viewer,context-studio=~/workspace/context-studio   # experiment 2: the sheet to fill in
bun witnesses.ts --models $M     # track B: the question bank's witnesses (--check validates questions.json only)
bun log-check.ts --model heimdall # track C step A close: the answer log against its witnesses
bun withheld-report.ts --models $M # unmatched code edges and the catalog triples the edge mapping withholds (evidence, changes nothing)
bun step-a.ts --model heimdall --repo ~/workspace/heimdall --dry-run   # the headless step A runner (no model call)
bun score.ts --model heimdall --repo ~/workspace/heimdall   # track C: score a model review (RUNBOOK.md step C)
```

`score.ts` reads one repository's review: its `assess/before-*` and `assess/after-*` tags (latest
by default, or `--before`, `--after`), the `review-questions` and `review-open` changesets as
staged, the logs in `data/<model>/`, and the session transcripts under `~/.claude/projects` for
token use (`--no-transcripts` skips them).

`--legacy-finders` (on `ledger.ts` and `seeded.ts`) adds the finders that left the default run, to
reproduce earlier results: `review-check` (the starter checks in `checks.json`, replaced by the
bank's witnesses), `same-symbol`, `frontier-probe` and `residual`. Without it a run uses
`ledger-empty-pair`, `ledger-open-type`, `peer-pattern`, `fleet-prior`, `witness`, `name-join`
and, with a code index, `edge-probe` and `path-probe`.

`--models` takes `name=path` pairs; a path is a repository root or a model directory.
`DR_ASSESS_MODELS` is read when the flag is absent. `--no-code` skips the code index. The reports
record each model's commit, so a run can be tied to the model it read.

The code finders need a current index. They do not build one: index the repository first
(`dr analyzer index`, or the `codebase_index` MCP tool).

## Files

| File                 | What it does                                                                                                                                          |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `catalog.ts`         | The relationship catalog, and which types a mapped CBM edge can produce                                                                               |
| `model.ts`           | A model as plain data, and `ablate` to cut holes in it                                                                                                |
| `ledger-core.ts`     | The gap ledger: layer-pair rows and relationship-type rows                                                                                            |
| `finders.ts`         | Finders that need only the model: peer patterns, fleet prior, the bank's `witness` finder, name joins; legacy: review-check, same-symbol              |
| `checks.json`        | The starter question bank, each question as a deterministic check (legacy `review-check`)                                                             |
| `code-graph.ts`      | Finders that read the code index: edge and path probes; legacy: frontier probe, residual                                                              |
| `run.ts`             | Flags, model loading, one pass of every finder                                                                                                        |
| `ledger.ts`          | Experiment 1 report                                                                                                                                   |
| `withheld-core.ts`   | Why a code edge becomes no relationship: the catalog triples between the two types that the edge mapping does not produce, and what it lacks for each |
| `withheld-report.ts` | The report: unmatched edge groups with their withheld triples, element pairs, examples; groups with no catalog triple listed apart                    |
| `seeded.ts`          | Experiment 3: trials, scoring and report                                                                                                              |
| `label-sheet.ts`     | Experiment 2 sheet (`data/pair-labels.csv`); keeps verdicts already filled in                                                                         |
| `questions.json`     | The review question bank (track B), with its witnesses                                                                                                |
| `bank.ts`            | The bank's shape, loading, validation and ledger-row assignment                                                                                       |
| `witness-core.ts`    | Evaluates a witness over a model (shared by `witnesses.ts` and the `witness` finder)                                                                  |
| `witnesses.ts`       | Validates the bank against the spec (`--check`); writes each model's witnesses                                                                        |
| `log-check.ts`       | Step A's close: checks an answer log against its witnesses                                                                                            |
| `RUNBOOK.md`         | The model review protocol the agent follows (track C, steps A to C)                                                                                   |
| `step-a.ts`          | The headless step A runner's command line (dry run, spend guard, agent choice)                                                                        |
| `step-a-runner.ts`   | The runner's core: prompts, plan, cost ceiling, the log writer, the `AgentInvoker` interface                                                          |
| `step-a-claude.ts`   | Claude Code's invoker: `claude -p` with the dr and codebase-memory servers attached                                                                   |
| `score.ts`           | Track C: precision, verdicts, spec gaps and tokens per question of a review                                                                           |

## The headless step A runner

`step-a.ts` runs RUNBOOK.md's step A by script, so the repeatability measure and track D's rebuilds
do not need someone running a session each time. One agent session per question, each with the dr
and codebase-memory MCP servers attached (and nothing else: `--strict-mcp-config`) and the
repository as its working directory. The prompt is the bank's question, its section of
`data/<model>/witnesses.md` (so run `witnesses.ts` first) and the step A instructions. Per the
founding rule it gives the agent suggestions and asks it to interpret them: the runner chooses no
verdict, skips no question as not applicable and drops no line. It writes the `begin` line, starts
the session, appends the agent's own verdict lines (adding only `t` and `q`) and writes the `end`
line, so `log-check.ts` and `score.ts` read the result as they read a live session's log.

```bash
bun witnesses.ts --models heimdall=~/workspace/heimdall
bun step-a.ts --model heimdall --repo ~/workspace/heimdall --dry-run    # prompt, command, MCP servers, log path, bank version, cost ceiling; writes nothing
bun step-a.ts --model heimdall --repo ~/workspace/heimdall \
    --yes-spend --max-turns 60 --max-budget-usd 3 [--max-total-usd 30] [--questions Q1,Q7] [--log <file>]
bun log-check.ts --model heimdall
```

- **Spend guard.** A live run spends model tokens. It refuses to start without `--yes-spend`,
  `--max-turns` (ended by the runner counting assistant turns) and `--max-budget-usd` (per
  question, Claude Code's own cap). `--max-total-usd` stops the run before a question once that
  much is spent. The dry run prints the ceiling (sessions times the per-question cap); it claims no
  typical cost.
- **Bank version.** Each run writes a record beside its log (`answers.jsonl` gets
  `answers.meta.json`): bank version and a hash of `questions.json`, agent and its version, model,
  caps, and per question the stop reason, turns, cost, tokens and any lines it could not use. For
  repeats, give each run its own `--log` (`--force` replaces a log; the default refuses).
- **Agents.** `AgentInvoker` (`step-a-runner.ts`) is the interface: `describe`, `version`, `invoke`.
  Claude Code's is `step-a-claude.ts`. Copilot's goes beside it and into `INVOKERS` in `step-a.ts`
  (`--agent copilot`); nothing else changes. Claude Code's session gets only the listed built-in
  tools (`--tools`, anything else denied, so no `Bash` and no subagents), none of the user's
  settings or plugins (`--setting-sources project,local`), and the named `dr` served in process
  (`DR_MCP_IN_PROCESS=1`), so that `dr`'s own code answers rather than the user's central DR
  process. It also runs from inside a Claude Code session (the nested-session marker is removed).
- **Not done yet.** The P0 pre-pass (`codebase_extract`) is left to the agent inside a session.
  Step A itself has not been run live (no model spend was approved). The invoker has: classify-eval's
  `build-model.ts` drives it to build a corpus's model, so check step A's first live record against
  that.
- **Tests.** `tests/unit/scripts/assess-step-a-runner.test.ts` drives the runner with a stub
  invoker, offline.

## Data

- `data/ledger-report.md`: experiment 1. The per-model dumps beside it (`data/<model>/ledger.json`,
  `data/<model>/findings.json`) name elements and files of the repositories assessed, so
  `data/.gitignore` keeps them local.
- `data/seeded-report.md`, `data/seeded-results.json`: experiment 3.
- `data/pair-labels.csv`: experiment 2, filled in by the maintainer.
- `data/witness-report.md`: the bank's witness counts per model. The per-model
  `data/<model>/witnesses.*`, `answers.jsonl` and `open.jsonl` stay local.
- `data/<model>/score-report.md`, `data/<model>/score.json`: `score.ts`, local like the logs it
  reads (`answers.jsonl`, `open.jsonl`, `rejected-by-rule.jsonl`, and `spec-gaps.json`, which
  places spec-gap verdicts on the roadmap's register rows when the log does not name one).

## Reading a finding

Each finder reports at the precision it has: a `relationship` (source, predicate, target), a
`link` (two elements and the relationship types the catalog allows between them), a `shape` (an
element lacking a relationship of some predicate to some type), a `type` (a relationship type the
model does not use), a `pair` (two layers with nothing between them), or an `element` (code that
may be a missing element). The seeded-gap scoring credits a finder at its own level and every
coarser one.
