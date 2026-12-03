/**
 * The coverage audit of a spec mapping (#1400).
 *
 *   bun scripts/spec-mapping/audit.ts --mapping c4 [--models ROOT,ROOT,...] [--json]
 *
 * `--models` names project roots whose DR models the rules are run on, to find rules that never fire
 * (the corpus: for C4, the heimdall, stagecraft and viewer checkouts). Without it only the static
 * checks run. It reads the compiled mapping and spec bundled with this CLI.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Model } from '../../src/core/model.js';
import { applyMapping, auditMapping, graphFromDrModel, loadMapping, renderAudit } from '../../src/mapping/index.js';
import { buildSpecCatalog } from '../../../spec/scripts/lib/mapping-conformance.js';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, '../../../spec/dist');
const args = process.argv.slice(2);
const flag = (n: string) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const readJson = (...p: string[]) => JSON.parse(readFileSync(join(dist, ...p), 'utf-8'));
const manifest = readJson('manifest.json');
const layers = manifest.layers.map((l: { id: string }) => readJson(`${l.id}.json`));
const catalog = buildSpecCatalog(layers, readJson('base.json').predicates);

const mapping = await loadMapping(flag('mapping') ?? 'c4');
const results = [];
for (const root of (flag('models') ?? '').split(',').map((r) => r.trim()).filter(Boolean)) {
  const { graph } = graphFromDrModel(await Model.load(root));
  results.push(applyMapping(mapping, graph));
}
const audit = auditMapping(mapping, { types: catalog.types.keys(), predicates: catalog.predicates }, results);
console.log(args.includes('--json') ? JSON.stringify(audit, null, 2) : renderAudit(audit));
