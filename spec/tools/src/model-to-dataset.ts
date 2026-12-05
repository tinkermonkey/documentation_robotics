/**
 * Export a DR model as a Context Studio dataset bundle (#1609).
 *
 *   bun spec/tools/src/model-to-dataset.ts export [--model DIR] [--dataset ID] [--out FILE] [--post [--dry-run]]
 *
 * `--model` is a model directory (default documentation-robotics/model); `--dataset` names the dataset
 * (default the model's project name). The bundle holds the spec's schema, so Context Studio sees the
 * taxonomy unchanged, and the model's elements and relationships against it. `--post` sends it to
 * Context Studio (`--cs URL`, default http://localhost:3100), which plans it against the workspace and
 * proposes the difference for a person to review; `--dry-run` plans without storing. What is left out
 * because it doesn't resolve against the spec is listed, never dropped silently.
 */
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { flagStr, parseFlags } from "./lib/flags.js";
import { repoRoot, toolsDir } from "./lib/paths.js";
import { buildDatasetBundle, readModel } from "./lib/dataset-bundle.js";

const flags = parseFlags(process.argv.slice(2));
if (process.argv[2] !== "export") throw new Error("Usage: model-to-dataset.ts export [options]");
const spec = path.resolve(flagStr(flags, "spec", path.join(repoRoot(), "spec"))!);
const modelDir = path.resolve(flagStr(flags, "model", path.join(repoRoot(), "documentation-robotics", "model"))!);
const cs = flagStr(flags, "cs", "http://localhost:3100")!.replace(/\/$/, "");
const identifiersFile = path.join(toolsDir(), "data", "dr_spec.identifiers.json");
const kept = existsSync(identifiersFile) ? JSON.parse(readFileSync(identifiersFile, "utf8")) : {};
const dataset = flagStr(flags, "dataset") ?? String(readModel(modelDir).project.name ?? "dr-model");

async function json(url: string, init?: RequestInit): Promise<unknown> {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${url}: ${res.status} ${await res.text()}`);
  return res.json();
}

const { bundle, skipped, gaps } = buildDatasetBundle(spec, modelDir, { dataset, identifiers: kept });
const text = JSON.stringify(bundle, null, 2) + "\n";
const out = flagStr(flags, "out");
if (out) writeFileSync(out, text);
console.error(`dataset '${dataset}': ${bundle.individuals.length} individuals, ${bundle.relationships.length} relationships`);
if (gaps.length) console.error(`Not carried in the bundle:\n${gaps.map((g) => `  - ${g}`).join("\n")}`);
if (skipped.length) {
  console.error(`${skipped.length} left out because they don't resolve against the spec:`);
  for (const s of skipped.slice(0, 30)) console.error(`  - ${s.kind} ${s.key}: ${s.reason}`);
  if (skipped.length > 30) console.error(`  ... and ${skipped.length - 30} more`);
}
if (flags.post) {
  const taxonomy = (await json(`${cs}/api/taxonomies`)) as any;
  const dr = (Array.isArray(taxonomy) ? taxonomy : (taxonomy.items ?? taxonomy.taxonomies ?? [])).find((t: any) => t.identifier === "dr_spec");
  if (!dr) throw new Error(`Context Studio at ${cs} has no taxonomy dr_spec: land the spec bundle first (spec-to-bundle.ts export --post)`);
  const held = ((await json(`${cs}/api/datasets?taxonomy_id=${dr.id}`)) as any[]).some((d) => d.identifier === dataset);
  if (!held && flags["dry-run"]) {
    console.log(`Context Studio has no dataset '${dataset}' yet; a real run creates it, then plans the bundle against it.`);
    process.exit(0);
  }
  if (!held) {
    // Creating a dataset is a direct action in Context Studio, not a proposal; the bundle's changes still are.
    await json(`${cs}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ taxonomy_id: dr.id, identifier: dataset, title: bundle.dataset.title }) });
    console.error(`created dataset '${dataset}' in Context Studio`);
  }
  const res = await fetch(`${cs}/api/v1/interchange/bundles?dry_run=${Boolean(flags["dry-run"])}&file_name=${encodeURIComponent(dataset)}.dataset.bundle.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(bundle),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`POST bundle: ${res.status} ${body}`);
  const plan = JSON.parse(body);
  // The whole plan is long: say what it would do, and where to review it.
  const counts = (plan.proposal?.counts ?? []) as { op: string; kind: string; count: number }[];
  console.log(`${flags["dry-run"] ? "Would propose" : "Proposed"}: ${counts.map((c) => `${c.op} ${c.kind} x${c.count}`).join(", ") || "no changes"}`);
} else if (!out) {
  process.stdout.write(text);
}
