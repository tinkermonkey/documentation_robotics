/**
 * Export the DR spec as a Context Studio bundle, and check it against Context Studio's copy.
 *
 *   bun spec/tools/src/spec-to-bundle.ts export [--out FILE] [--identifiers FILE] [--post [--dry-run]]
 *   bun spec/tools/src/spec-to-bundle.ts check  [--bundle FILE | --cs URL] [--identifiers FILE]
 *
 * Common options: `--spec DIR` (default the repository's spec/), `--cs URL` (default
 * http://localhost:3100).
 *
 *  - `export` writes the bundle (stdout without `--out`). `--post` sends it to Context Studio, which
 *    plans it against the workspace and proposes the difference for a person to review (`--dry-run`
 *    plans without storing). A re-import of an unchanged spec plans nothing.
 *  - `check` is the round trip: it exports the spec, reads the bundle Context Studio holds (from
 *    `--bundle FILE`, or its REST API) and lists every difference. It exits 1 when there are any,
 *    which is a spec change not yet landed in Context Studio, or one landed there and not yet here.
 *
 * Identifiers: a relationship type's identifier is the one Context Studio's loader computes, unless
 * `--identifiers` gives one (default data/dr_spec.identifiers.json, written by `identifiers`), so
 * the bundle names entities as Context Studio already holds them and a re-import recreates nothing.
 *
 *   bun spec/tools/src/spec-to-bundle.ts identifiers --bundle FILE [--out FILE]
 *
 * writes that file from a bundle Context Studio exported, keeping only the identifiers that differ
 * from what this exporter computes.
 */
import path from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { flagStr, parseFlags } from "./lib/flags.js";
import { repoRoot, toolsDir } from "./lib/paths.js";
import { buildSpecBundle, type KeptIdentifiers } from "./lib/spec-bundle.js";
import { diffBundles } from "./lib/bundle-diff.js";
import { attributeIdentifier, readNodes, readRelationships, relationshipIdentifiers, slugifySpecNodeId, type Json } from "./lib/spec-reader.js";

const flags = parseFlags(process.argv.slice(2));
const command = process.argv[2];
const spec = path.resolve(flagStr(flags, "spec", path.join(repoRoot(), "spec"))!);
const cs = flagStr(flags, "cs", "http://localhost:3100")!.replace(/\/$/, "");
const identifiersFile = flagStr(flags, "identifiers", path.join(toolsDir(), "data", "dr_spec.identifiers.json"))!;

function keptIdentifiers(): KeptIdentifiers {
  return existsSync(identifiersFile) ? JSON.parse(readFileSync(identifiersFile, "utf8")) : {};
}

/** The bundle Context Studio holds for dr_spec, from a file or its REST API. */
export async function heldBundle(): Promise<Json> {
  const file = flagStr(flags, "bundle");
  if (file) return JSON.parse(readFileSync(file, "utf8"));
  const res = await fetch(`${cs}/api/taxonomies`);
  if (!res.ok) throw new Error(`GET taxonomies: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as any;
  const list: any[] = Array.isArray(body) ? body : (body.items ?? body.taxonomies ?? []);
  const dr = list.find((t) => t.identifier === "dr_spec");
  if (!dr) throw new Error(`Context Studio at ${cs} has no taxonomy dr_spec`);
  const bundle = await fetch(`${cs}/api/v1/interchange/bundles/${dr.id}?schema_only=true`);
  if (!bundle.ok) throw new Error(`GET bundle: ${bundle.status} ${await bundle.text()}`);
  return (await bundle.json()) as Json;
}

async function main() {
  if (command === "identifiers") {
    const held = await heldBundle();
    const computed = relationshipIdentifiers(readRelationships(spec));
    const relationships: Record<string, string> = {};
    for (const prop of held.properties ?? []) {
      const ref = (prop.external_references ?? []).find((r: Json) => r.source === "documentation_robotics");
      if (ref && computed.get(ref.identifier) !== prop.identifier) relationships[ref.identifier] = prop.identifier;
    }
    // A held attribute's title is its DR name; keep the identifier where it isn't the one computed from that name.
    const attributes: Record<string, string> = {};
    const heldClasses = new Map<string, Json>((held.classes ?? []).map((c: Json) => [c.identifier, c]));
    for (const node of readNodes(spec)) {
      const held = new Map<string, string>((heldClasses.get(slugifySpecNodeId(node.specNodeId))?.attributes ?? []).map((a: Json) => [a.title, a.identifier]));
      for (const attr of node.attributes) {
        const kept = held.get(attr.name);
        if (kept && kept !== attributeIdentifier(attr.name)) attributes[`${node.specNodeId}.${attr.name}`] = kept;
      }
    }
        const file = flagStr(flags, "out", identifiersFile)!;
    writeFileSync(file, JSON.stringify({ relationships: Object.fromEntries(Object.entries(relationships).sort()), attributes: Object.fromEntries(Object.entries(attributes).sort()) }, null, 2) + "\n");
    console.log(`${Object.keys(relationships).length} relationship and ${Object.keys(attributes).length} attribute identifiers differ from the computed ones; wrote ${file}`);
    return;
  }
  if (command !== "export" && command !== "check") throw new Error("Usage: spec-to-bundle.ts export | check | identifiers [options]");
  const { bundle, gaps } = buildSpecBundle(spec, { identifiers: keptIdentifiers() });
  if (command === "export") {
    const text = JSON.stringify(bundle, null, 2) + "\n";
    const out = flagStr(flags, "out");
    if (out) writeFileSync(out, text);
    if (gaps.length) console.error(`Not carried in the bundle:\n${gaps.map((g) => `  - ${g}`).join("\n")}`);
    if (flags.post) {
      const res = await fetch(`${cs}/api/v1/interchange/bundles?dry_run=${Boolean(flags["dry-run"])}&file_name=dr_spec.bundle.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(bundle),
      });
      const body = await res.text();
      if (!res.ok) throw new Error(`POST bundle: ${res.status} ${body}`);
      console.log(body);
    } else if (!out) {
      process.stdout.write(text);
    }
    return;
  }
  const differences = diffBundles(bundle, await heldBundle());
  if (!differences.length) {
    console.log("Context Studio and the spec agree.");
    return;
  }
  console.log(`${differences.length} differences between the spec (here) and Context Studio (there):`);
  for (const line of differences.slice(0, Number(flagStr(flags, "limit", "200"))) ) console.log(`  ${line}`);
  if (differences.length > Number(flagStr(flags, "limit", "200"))) console.log(`  ... and ${differences.length - Number(flagStr(flags, "limit", "200"))} more (--limit N to see more)`);
  process.exit(1);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
