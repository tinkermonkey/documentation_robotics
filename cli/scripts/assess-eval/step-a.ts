/**
 * The headless step A runner: runs the question bank through a coding agent by script and writes
 * the answer log `log-check.ts` and `score.ts` read (see README.md, "The headless step A runner").
 *
 *   bun step-a.ts --model heimdall --repo ~/workspace/heimdall --dry-run
 *   bun step-a.ts --model heimdall --repo ~/workspace/heimdall --yes-spend \
 *       --max-turns 60 --max-budget-usd 3 [--questions Q1,Q7] [--log <file>]
 *
 * A live run spends model tokens: it needs --yes-spend, --max-turns and --max-budget-usd.
 * Run `bun witnesses.ts --models <model>=<repo>` first: its witnesses.md is the agents' input.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadBank } from "./bank.js";
import { HARNESS_DIR } from "./catalog.js";
import { parseFlags } from "./run.js";
import { claudeCodeInvoker } from "./step-a-claude.js";
import {
  checkSpendGuard,
  dataFor,
  describePlan,
  planRun,
  readBank,
  runStepA,
  type AgentInvoker,
  type RunOptions
} from "./step-a-runner.js";

/** Add Copilot's invoker here: an `AgentInvoker` named "copilot". */
export const INVOKERS: Record<string, () => AgentInvoker> = {
  "claude-code": () => claudeCodeInvoker()
};

const split = (s: string | boolean | undefined, d: string) =>
  String(s ?? d)
    .split(" ")
    .filter(Boolean);

export function optionsFromFlags(
  f: Record<string, string | boolean>
): RunOptions {
  const model = String(f.model ?? "");
  const repo = String(f.repo ?? "");
  const num = (k: string) => (f[k] === undefined ? NaN : Number(f[k]));
  const dr = split(f["dr-command"], "dr");
  const cbm = split(f["cbm-command"], "codebase-memory-mcp");
  return {
    model,
    repo: path.resolve(repo.replace(/^~/, process.env.HOME ?? "~")),
    logPath: f.log
      ? path.resolve(String(f.log))
      : path.join(dataFor(model, HARNESS_DIR), "answers.jsonl"),
    only: f.questions ? String(f.questions).split(",").filter(Boolean) : [],
    agentModel: f["agent-model"] ? String(f["agent-model"]) : undefined,
    maxTurns: num("max-turns"),
    maxBudgetUsd: num("max-budget-usd"),
    maxTotalUsd: f["max-total-usd"] ? num("max-total-usd") : undefined,
    dryRun: f["dry-run"] === true,
    yesSpend: f["yes-spend"] === true,
    force: f.force === true,
    drCommand: { command: dr[0], args: dr.slice(1) },
    cbmCommand: { command: cbm[0], args: cbm.slice(1) }
  };
}

export async function main(argv: string[]): Promise<number> {
  const f = parseFlags(argv);
  const o = optionsFromFlags(f);
  if (!o.model || !f.repo) {
    console.error("Pass --model <name> and --repo <repository path>");
    return 2;
  }
  const agentName = String(f.agent ?? "claude-code");
  const make = INVOKERS[agentName];
  if (!make) {
    console.error(
      `No invoker for agent "${agentName}" (have: ${Object.keys(INVOKERS).join(", ")})`
    );
    return 2;
  }
  const problems = checkSpendGuard(o);
  if (problems.length) {
    console.error(`Refusing to run live:\n- ${problems.join("\n- ")}`);
    return 2;
  }
  const witnessFile = path.join(dataFor(o.model, HARNESS_DIR), "witnesses.md");
  const witnessMd = existsSync(witnessFile)
    ? readFileSync(witnessFile, "utf8")
    : undefined;
  if (!witnessMd)
    console.error(
      `No ${witnessFile}: run witnesses.ts first. Sessions would get no witness suggestions.`
    );
  const invoker = make();
  const plan = planRun(
    o,
    loadBank(),
    readBank(HARNESS_DIR).text,
    witnessMd,
    invoker.agent
  );
  if (o.dryRun) {
    console.log(describePlan(plan, invoker));
    return 0;
  }
  if (!witnessMd) return 2;
  const record = await runStepA(
    plan,
    { invoker, now: () => new Date().toISOString() },
    o.force
  );
  console.log(
    `${record.status}: ${record.questions.length} question(s), bank ${record.bankVersion}, log ${record.log}, record ${plan.metaPath}${record.totalCostUsd !== undefined ? `, $${record.totalCostUsd.toFixed(2)}` : ""}${record.stoppedBecause ? `\nStopped: ${record.stoppedBecause}` : ""}`
  );
  console.log(
    `Next: bun log-check.ts --model ${o.model}${f.log ? ` --log ${o.logPath}` : ""}`
  );
  return record.status === "complete" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main(process.argv.slice(2)).then((c) => process.exit(c));
