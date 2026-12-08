/**
 * Exchange a spec mapping with Context Studio (#1400, #1703). DR owns the translation; Context Studio
 * holds mappings in its generic bundle (the `mappings` section of the taxonomy that owns them). Each
 * mapping has its own bundle, proposals and landing, independent of the spec's and of the others': a
 * bundle posted for one mapping rides on the spec Context Studio already holds, so it plans that
 * mapping's rules and nothing else.
 *
 *   bun spec/tools/src/mapping-context-studio.ts list
 *   bun spec/tools/src/mapping-context-studio.ts to-bundle   --mapping c4 [--out FILE] [--post [--dry-run]]
 *   bun spec/tools/src/mapping-context-studio.ts from-bundle --mapping c4 [--write]
 *   bun spec/tools/src/mapping-context-studio.ts check       [--mapping c4 | --mapping all]
 *
 * Common options: `--cs URL` (default http://localhost:3100) and `--dr-bundle FILE` (the DR taxonomy's
 * bundle, instead of fetching it from Context Studio's `dr_spec` taxonomy). `--mapping` defaults to c4;
 * `all` (for `check` and `from-bundle`) takes every mapping under spec/mappings/ one at a time, so a
 * mapping Context Studio doesn't hold yet fails its own check and no other.
 *
 *  - `list` says, for each mapping file, whether Context Studio holds it and whether they agree.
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
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { csIdentifier, fileIdentifier } from './lib/mapping-identifier.js';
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

const mappingOption = flag('mapping') ?? 'c4';
let mappingId = mappingOption;
const cs = (flag('cs') ?? 'http://localhost:3100').replace(/\/$/, '');
const mappingPathOf = (id: string) => join(specDir, 'mappings', id, `${id}.mapping.json`);
let mappingPath = mappingPathOf(mappingId);

/** Every mapping under spec/mappings/ (a directory holding {id}.mapping.json), sorted. */
const mappingIds = (): string[] =>
  readdirSync(join(specDir, 'mappings'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(mappingPathOf(d.name)))
    .map((d) => d.name)
    .sort();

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

function entryOf(bundle: any, id: string = mappingId): BundleMapping {
  const entry = (bundle.mappings ?? []).find((m: BundleMapping) => m.identifier === csIdentifier(id));
  if (!entry) {
    const held = (bundle.mappings ?? []).map((m: any) => fileIdentifier(m.identifier, mappingIds()));
    throw new Error(`The bundle has no mapping '${id}' (it has: ${held.join(', ') || 'none'})`);
  }
  return entry;
}

async function exchange(): Promise<number> {
  if (!existsSync(mappingPath)) throw new Error(`No mapping file at ${mappingPath}`);
  if (command === 'to-bundle') {
    const bundle = await drBundle();
    const translated = toBundleMapping(readMapping(), new DrNames(bundle));
    const { issues } = translated;
    // Context Studio's identifiers have no hyphen: the file's `c4-deployment` is `c4_deployment` there
    const value = { ...translated.value, identifier: csIdentifier(mappingId) };
    if (issues.length) {
      console.error('Not carried to the bundle:');
      report(issues);
    }
    bundle.version = Math.max(bundle.version ?? 2, 2);
    bundle.mappings = [...(bundle.mappings ?? []).filter((m: BundleMapping) => m.identifier !== value.identifier), value];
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
    return 0;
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
      return same ? 0 : 1;
    }
    if (same) {
      console.log(`${mappingId}: no change`);
    } else if (has('write')) {
      writeFileSync(mappingPath, next);
      spawnSync('npx', ['prettier', '--write', mappingPath], { cwd: resolve(here, '../../../cli'), stdio: 'ignore' });
      console.log(`${mappingId}: wrote ${mappingPath}. Run npm run build:spec at the repo root and npm run build in cli/, then commit spec/dist/ with it.`);
    } else {
      console.log(`${mappingId}: the file would change (pass --write):`);
      for (const field of Object.keys({ ...existing, ...value }).filter((k) => k !== 'rules')) {
        if (!isDeepStrictEqual((existing as any)[field], (value as any)[field])) console.log(`  changed: ${field}`);
      }
      const before = new Map(Object.values(existing.rules).flat().map((r: any) => [r.id, JSON.stringify(r)]));
      for (const r of Object.values(value.rules).flat() as any[]) {
        if (before.get(r.id) !== JSON.stringify(r)) console.log(`  ${before.has(r.id) ? 'changed' : 'new'}: ${r.id}`);
      }
      for (const id of before.keys()) {
        if (!(Object.values(value.rules).flat() as any[]).some((r) => r.id === id)) console.log(`  removed: ${id}`);
      }
    }
    return 0;
  }
  throw new Error('Usage: mapping-context-studio.ts list | to-bundle | from-bundle | check [--mapping <id>|all]');
}

/** One mapping's state against the bundle Context Studio holds: 'agree', 'differ' or 'not held'. */
async function state(id: string): Promise<'agree' | 'differ' | 'not held'> {
  const bundle = await drBundle();
  if (!(bundle.mappings ?? []).some((m: BundleMapping) => m.identifier === csIdentifier(id))) return 'not held';
  const existing = JSON.parse(readFileSync(mappingPathOf(id), 'utf-8')) as SpecMapping;
  const translated = fromBundleMapping(entryOf(bundle, id), new DrNames(bundle), existing);
  return isDeepStrictEqual(inOrderOf(translated.value, existing), existing) ? 'agree' : 'differ';
}

async function main(): Promise<number> {
  if (command === 'list') {
    const ids = mappingIds();
    if (!ids.length) throw new Error(`No mappings under ${join(specDir, 'mappings')}`);
    for (const id of ids) console.log(`${id}: ${await state(id)}`);
    return 0;
  }
  const ids = mappingOption === 'all' ? mappingIds() : [mappingOption];
  if (mappingOption === 'all' && command === 'to-bundle') throw new Error('to-bundle posts one mapping at a time: pass --mapping <id>');
  let worst = 0;
  for (const id of ids) {
    mappingId = id;
    mappingPath = mappingPathOf(id);
    // A mapping that fails stops only itself: the others have their own lifecycle
    try {
      worst = Math.max(worst, await exchange());
    } catch (error) {
      console.error(`${id}: ${error instanceof Error ? error.message : error}`);
      worst = 2;
    }
  }
  return worst;
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(2);
  },
);
