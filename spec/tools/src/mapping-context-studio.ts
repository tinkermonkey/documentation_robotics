/**
 * Exchange a spec mapping with Context Studio (#1400). DR owns the translation; Context Studio holds
 * mappings in its generic bundle (the `mappings` section of the taxonomy that owns them).
 *
 *   bun scripts/spec-mapping/context-studio.ts to-bundle   --mapping c4 [--out FILE] [--post [--dry-run]]
 *   bun scripts/spec-mapping/context-studio.ts from-bundle --mapping c4 [--write]
 *   bun scripts/spec-mapping/context-studio.ts check       --mapping c4
 *
 * Common options: `--cs URL` (default http://localhost:3100) and `--dr-bundle FILE` (the DR taxonomy's
 * bundle, instead of fetching it from Context Studio's `dr_spec` taxonomy).
 *
 *  - `to-bundle` puts the mapping file's rules into the DR bundle's `mappings` section. `--post` sends
 *    that bundle to Context Studio, which plans it against the workspace and proposes the difference for a
 *    person to review (`--dry-run` plans without storing). The target taxonomy (C4's bundle,
 *    spec/mappings/c4/c4.bundle.json) must already be there: import it the same way first.
 *  - `from-bundle` reads the mapping Context Studio holds (after its proposal is decided) and applies it
 *    onto spec/mappings/{id}/{id}.mapping.json. Without `--write` it prints the changed rules.
 *  - `check` exits 1 when Context Studio's mapping and the file differ: the round trip.
 *
 * What the translation could not carry is printed, never dropped silently.
 */

import { spawnSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DrNames, fromBundleMapping, toBundleMapping, type BundleMapping, type SpecMapping } from '../../../cli/src/mapping/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const specDir = resolve(here, '../..');

const args = process.argv.slice(2);
const command = args[0];
const flag = (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const has = (name: string) => args.includes(`--${name}`);

const mappingId = flag('mapping') ?? 'c4';
const cs = (flag('cs') ?? 'http://localhost:3100').replace(/\/$/, '');
const mappingPath = join(specDir, 'mappings', mappingId, `${mappingId}.mapping.json`);

async function drBundle(): Promise<any> {
  const file = flag('dr-bundle');
  if (file) return JSON.parse(readFileSync(file, 'utf-8'));
  const taxonomies = (await (await fetch(`${cs}/api/taxonomies`)).json()) as any;
  const list: any[] = Array.isArray(taxonomies) ? taxonomies : (taxonomies.items ?? taxonomies.taxonomies ?? []);
  const dr = list.find((t) => t.identifier === 'dr_spec');
  if (!dr) throw new Error(`Context Studio at ${cs} has no taxonomy dr_spec`);
  const res = await fetch(`${cs}/api/v1/interchange/bundles/${dr.id}`);
  if (!res.ok) throw new Error(`GET bundle: ${res.status} ${await res.text()}`);
  return res.json();
}

/** Puts `next`'s keys in `prior`'s order (new keys last), recursively, so a landing changes only what changed. */
function inOrderOf(next: any, prior: any): any {
  if (Array.isArray(next)) {
    return next.map((item, i) => {
      const before = Array.isArray(prior) ? (item?.id !== undefined ? prior.find((p: any) => p?.id === item.id) : prior[i]) : undefined;
      return inOrderOf(item, before);
    });
  }
  if (!next || typeof next !== 'object') return next;
  const priorKeys = prior && typeof prior === 'object' && !Array.isArray(prior) ? Object.keys(prior) : [];
  const keys = [...priorKeys.filter((k) => k in next), ...Object.keys(next).filter((k) => !priorKeys.includes(k))];
  return Object.fromEntries(keys.map((k) => [k, inOrderOf(next[k], prior?.[k])]));
}

const readMapping = (): SpecMapping => JSON.parse(readFileSync(mappingPath, 'utf-8'));
const report = (issues: string[]) => {
  for (const issue of issues) console.error(`  - ${issue}`);
};

function entryOf(bundle: any): BundleMapping {
  const entry = (bundle.mappings ?? []).find((m: BundleMapping) => m.identifier === mappingId);
  if (!entry) throw new Error(`The bundle has no mapping '${mappingId}' (it has: ${(bundle.mappings ?? []).map((m: any) => m.identifier).join(', ') || 'none'})`);
  return entry;
}

async function main() {
  if (!existsSync(mappingPath)) throw new Error(`No mapping file at ${mappingPath}`);
  if (command === 'to-bundle') {
    const bundle = await drBundle();
    const { value, issues } = toBundleMapping(readMapping(), new DrNames(bundle));
    if (issues.length) {
      console.error('Not carried to the bundle:');
      report(issues);
    }
    bundle.version = 2;
    bundle.mappings = [...(bundle.mappings ?? []).filter((m: BundleMapping) => m.identifier !== mappingId), value];
    const out = flag('out');
    if (out) writeFileSync(out, JSON.stringify(bundle));
    if (has('post')) {
      const res = await fetch(`${cs}/api/v1/interchange/bundles?dry_run=${has('dry-run')}&file_name=${mappingId}.mapping.bundle.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bundle),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`POST bundle: ${res.status} ${text}`);
      console.log(text);
    } else if (!out) {
      console.log(JSON.stringify(value, null, 2));
    }
    return;
  }
  if (command === 'from-bundle' || command === 'check') {
    const bundle = await drBundle();
    const existing = readMapping();
    const translated = fromBundleMapping(entryOf(bundle), new DrNames(bundle), existing);
    const value = inOrderOf(translated.value, existing) as SpecMapping;
    const { issues } = translated;
    if (issues.length) {
      console.error('Not carried into the file:');
      report(issues);
    }
    const next = JSON.stringify(value, null, 2) + '\n';
    // Same content, not same bytes: the file is prettier-formatted and keeps its own key order.
    const same = isDeepStrictEqual(value, existing);
    if (command === 'check') {
      console.log(same ? `${mappingId}: Context Studio and the file agree` : `${mappingId}: Context Studio and the file differ`);
      process.exit(same ? 0 : 1);
    }
    if (same) {
      console.log(`${mappingId}: no change`);
    } else if (has('write')) {
      writeFileSync(mappingPath, next);
      spawnSync('npx', ['prettier', '--write', mappingPath], { cwd: resolve(here, '../../../cli'), stdio: 'ignore' });
      console.log(`${mappingId}: wrote ${mappingPath}. Run npm run build:spec at the repo root and npm run build in cli/, then commit spec/dist/ with it.`);
    } else {
      console.log(`${mappingId}: the file would change (pass --write):`);
      const before = new Map(Object.values(existing.rules).flat().map((r: any) => [r.id, JSON.stringify(r)]));
      for (const r of Object.values(value.rules).flat() as any[]) {
        if (before.get(r.id) !== JSON.stringify(r)) console.log(`  ${before.has(r.id) ? 'changed' : 'new'}: ${r.id}`);
      }
      for (const id of before.keys()) {
        if (!(Object.values(value.rules).flat() as any[]).some((r) => r.id === id)) console.log(`  removed: ${id}`);
      }
    }
    return;
  }
  throw new Error('Usage: context-studio.ts to-bundle | from-bundle | check --mapping <id>');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
