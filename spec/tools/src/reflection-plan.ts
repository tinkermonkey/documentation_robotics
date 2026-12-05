/**
 * Exchange a reflection plan with Context Studio in its proposal document format (#1606).
 *
 *   bun spec/tools/src/reflection-plan.ts to-document --plan FILE [--out FILE] [--post] [--skip-missing]
 *   bun spec/tools/src/reflection-plan.ts decisions   --plan FILE --document FILE [--out FILE]
 *
 * `FILE` for --plan is what cli/scripts/spec-enrich/proposal-export.ts writes (`dr-reflection-plan/1`, the
 * pipeline's own record). `to-document` turns it into a `context-studio-proposal` document, naming
 * relationship types by their bundle identifier; `--post` submits it (POST /api/proposals/document) for a
 * person to review. An operation naming something the spec no longer has stops the run, listed, unless
 * `--skip-missing` leaves those out (and lists them). `decisions` reads the document Context Studio exports
 * once reviewed (GET /api/proposals/{id}/document) as the decisions `proposal-import.ts --decisions` takes.
 */
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { flagStr, parseFlags } from "./lib/flags.js";
import { repoRoot, toolsDir } from "./lib/paths.js";
import { documentToDecisions, planToProposalDocument, type ReflectionPlan } from "./lib/reflection-document.js";
import { readNodes, readRelationships } from "./lib/spec-reader.js";

const flags = parseFlags(process.argv.slice(2));
const command = process.argv[2];
const spec = path.resolve(flagStr(flags, "spec", path.join(repoRoot(), "spec"))!);
const cs = flagStr(flags, "cs", "http://localhost:3100")!.replace(/\/$/, "");
const identifiersFile = path.join(toolsDir(), "data", "dr_spec.identifiers.json");

async function main() {
  const planFile = flagStr(flags, "plan");
  if (!planFile || (command !== "to-document" && command !== "decisions")) throw new Error("Usage: reflection-plan.ts to-document | decisions --plan FILE [options]");
  const plan = JSON.parse(readFileSync(planFile, "utf8")) as ReflectionPlan;
  const nodes = readNodes(spec);
  if (command === "to-document") {
    const kept = existsSync(identifiersFile) ? JSON.parse(readFileSync(identifiersFile, "utf8")) : {};
    const { document, skipped } = planToProposalDocument(plan, readRelationships(spec), nodes, kept);
    if (skipped.length) {
      console.error(`${skipped.length} operations name something the spec does not have:`);
      for (const s of skipped) console.error(`  - ${s}`);
      if (!flags["skip-missing"]) throw new Error("Nothing written. Pass --skip-missing to leave those out of the document.");
    }
    const out = flagStr(flags, "out");
    if (out) writeFileSync(out, JSON.stringify(document, null, 2) + "\n");
    if (flags.post) {
      const res = await fetch(`${cs}/api/proposals/document`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(document) });
      const body = await res.text();
      if (!res.ok) throw new Error(`POST proposal document: ${res.status} ${body}`);
      console.log(body);
    } else if (!out) {
      console.log(JSON.stringify(document, null, 2));
    } else {
      console.log(`wrote ${out}: ${document.operations.length} operations`);
    }
    return;
  }
  const documentFile = flagStr(flags, "document");
  if (!documentFile) throw new Error("decisions needs --document FILE (Context Studio's export of the reviewed proposal)");
  // The document's operations are the plan's, less the ones to-document skipped: translate again to find which
  const kept = existsSync(identifiersFile) ? JSON.parse(readFileSync(identifiersFile, "utf8")) : {};
  const { document: original, planSeqs } = planToProposalDocument(plan, readRelationships(spec), nodes, kept);
  const document = JSON.parse(readFileSync(documentFile, "utf8"));
  if (document.operations?.length !== original.operations.length) throw new Error(`The document has ${document.operations?.length} operations and the plan makes ${original.operations.length}: they are not the same proposal (or the spec changed since it was posted)`);
  const decisions = documentToDecisions(document, nodes, planSeqs);
  const out = flagStr(flags, "out");
  const text = JSON.stringify(decisions, null, 2) + "\n";
  if (out) writeFileSync(out, text);
  else process.stdout.write(text);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
