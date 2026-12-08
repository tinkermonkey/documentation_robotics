/**
 * The translation between a spec mapping file and Context Studio's bundle `mappings` section (#1400):
 * the C4 mapping goes to a bundle and back to the same file, and a rule changed in the bundle comes
 * back as that change alone.
 */

import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  DrNames,
  fromBundleMapping,
  toBundleMapping,
  type BundleMapping,
  type DrBundleLike,
  type SpecMapping,
} from '../../../src/mapping/index.js';

const root = resolve(import.meta.dir, '../../..');
const c4 = (): SpecMapping => JSON.parse(readFileSync(join(root, '../spec/mappings/c4/c4.mapping.json'), 'utf-8'));
const drBundle: DrBundleLike = JSON.parse(readFileSync(join(root, 'tests/fixtures/mapping/dr-spec.trimmed.bundle.json'), 'utf-8'));
const names = new DrNames(drBundle);

describe('mapping file and Context Studio bundle', () => {
  test('the C4 mapping goes to a bundle entry in Context Studio terms', () => {
    const { value, issues } = toBundleMapping(c4(), names);
    // the only thing it cannot carry is the containment through a second link (#1800)
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/containment\.ux-uxapplication-aggregates-ux-uxspec-aggregates-ux-view reads a containment through a second link/);
    expect(value.rules.some((r) => r.identifier.includes('uxspec'))).toBe(false);
    expect(value).toMatchObject({ identifier: 'c4', target: 'c4', settings: { fold_depth: 2, merge_by_name: ['c4:c4_person', 'c4:c4_external_system'] } });
    const persona = value.rules.find((r) => r.identifier === 'element.product-persona')!;
    expect(persona).toEqual({ kind: 'element', identifier: 'element.product-persona', params: { source_class: 'product_persona', target_class: 'c4:c4_person' } });
    const actor = value.rules.find((r) => r.kind === 'element' && r.params.when)!;
    expect(actor.params.when.attribute).toBe('security_actor.type');
    const container = value.rules.find((r) => r.params.set?.some((s: any) => s.attribute === 'c4:c4_container.technology'))!;
    expect(container.params.set[0]).toMatchObject({ from: expect.stringMatching(/\./) });
    const containment = value.rules.find((r) => r.kind === 'containment')!;
    expect(containment.params.relationship_type).toBe('applicationcomponent_composes_applicationcomponent');
    const tech = value.rules.find((r) => r.kind === 'fold' && r.params.set)!;
    expect(tech.params.set).toEqual([{ attribute: 'c4:c4_component.technology', from_name: true }]);
  });

  test('a bundle entry comes back as the file it was made from', () => {
    const original = c4();
    const { value: entry } = toBundleMapping(original, names);
    const { value: back, issues } = fromBundleMapping(entry, names, original);
    expect(issues).toEqual([]);
    // the containment through a second link and the runnable-unit rules (same types, container parent) come back as the file has them
    expect(back).toEqual(original);
  });

  test('a rule changed in Context Studio is the only change in the file', () => {
    const original = c4();
    const { value: entry } = toBundleMapping(original, names);
    const edited: BundleMapping = JSON.parse(JSON.stringify(entry));
    const rule = edited.rules.find((r) => r.identifier === 'element.product-persona')!;
    rule.params.target_class = 'c4:c4_external_system';
    rule.curation = { justification: 'semapv:ManualMappingCuration', reviewer_id: 'Austin', mapping_date: '2026-12-03' };
    edited.settings.fold_depth = 3;

    const { value: back } = fromBundleMapping(edited, names, original);
    const expected = c4();
    expected.rules.elements!.find((r) => r.id === 'element.product-persona')!.kind = 'external-system';
    expected.rules.elements!.find((r) => r.id === 'element.product-persona')!.curation = {
      justification: 'semapv:ManualMappingCuration',
      reviewer: 'Austin',
      date: '2026-12-03',
    };
    expected.options!.fold_depth = 3;
    expect(back).toEqual(expected);
  });

  test('keeps what Context Studio has no place for, and says what it could not carry', () => {
    const original = c4();
    const { value: entry } = toBundleMapping(original, names);
    entry.rules.push({
      kind: 'element',
      identifier: 'element.made-up',
      params: { source_class: 'no_such_class', target_class: 'c4:c4_component' },
    });
    entry.rules.push({
      kind: 'element',
      identifier: 'element.odd-setter',
      params: { source_class: 'product_persona', target_class: 'c4:c4_person', set: [{ attribute: 'c4:c4_person.colour', value: 'red' }] },
    });
    const { value: back, issues } = fromBundleMapping(entry, names, original);
    expect(back.structure).toEqual(original.structure);
    expect(back.target.shapes).toEqual(original.target.shapes);
    expect(back.rules.elements!.some((r) => r.id === 'element.made-up')).toBe(false);
    expect(issues.join('\n')).toMatch(/element\.made-up: no DR node type for the class no_such_class, so it was left out/);
    expect(issues.join('\n')).toMatch(/element\.odd-setter: setter of c4:c4_person\.colour/);
  });

  test('a containment rule with a through hop stays where the file had it when a rule is added or removed in the bundle', () => {
    const original = c4();
    const { value: entry } = toBundleMapping(original, names);
    const dropped = entry.rules.filter((r) => r.identifier !== 'containment.ux-uxapplication-aggregates-application-applicationcomponent');
    const { value: back } = fromBundleMapping({ ...entry, rules: dropped }, names, original);
    const ids = back.rules.containment!.map((r) => r.id);
    expect(ids).toContain('containment.ux-uxapplication-aggregates-ux-uxspec-aggregates-ux-view');
    expect(ids).not.toContain('containment.ux-uxapplication-aggregates-application-applicationcomponent');
    expect(back.rules.containment!.find((r) => r.through)?.through).toEqual({ predicate: 'aggregates', type: 'ux.uxspec' });
  });

  test("a fold's technology goes on the container when the mapping has no component kind (c4-deployment, #1882)", () => {
    const original = c4();
    const fold = original.rules.folds!.find((f) => f.technology)!;
    const mapping: SpecMapping = {
      ...original,
      target: {
        ...original.target,
        kinds: [
          { id: 'deployment-environment', title: 'Deployment environment', class: 'c4_deployment_environment' },
          { id: 'container', title: 'Container', class: 'c4_container' },
        ],
      },
      options: undefined,
      rules: { folds: [fold] },
    };
    const { value } = toBundleMapping(mapping, names);
    expect(value.rules.find((r) => r.kind === 'fold')!.params.set).toEqual([{ attribute: 'c4:c4_container.technology', from_name: true }]);
  });

  test('keeps placement rules in the file: not carried to the bundle, not lost on the way back', () => {
    const original = c4();
    original.rules.placements = [
      {
        id: 'placement.container-on-node',
        predicate: 'serves',
        source_type: 'technology.node',
        target_type: 'application.applicationcomponent',
        host: 'source',
        of_kind: 'container',
        host_kind: 'component',
        kind: 'component',
      },
    ];
    const { value, issues } = toBundleMapping(original, names);
    expect(value.rules.some((r) => r.identifier === 'placement.container-on-node')).toBe(false);
    expect(issues.some((i) => i.includes('placement.container-on-node'))).toBe(true);
    const back = fromBundleMapping(value, names, original);
    expect(back.value.rules.placements).toEqual(original.rules.placements);
  });

  test('keeps instance_relationships rules in the file: said not to be carried, not lost on the way back', () => {
    const original = c4();
    original.rules.instance_relationships = [
      { id: 'instance-relationship.uses', predicates: ['depends-on'], direction: 'keep', of_kind: 'component', pairs: 'connected', relation: 'uses' },
    ];
    const { value, issues } = toBundleMapping(original, names);
    expect(value.rules.some((r) => r.identifier === 'instance-relationship.uses')).toBe(false);
    expect(issues.some((i) => i.includes('instance-relationship.uses'))).toBe(true);
    const back = fromBundleMapping(value, names, original);
    expect(back.value.rules.instance_relationships).toEqual(original.rules.instance_relationships);
  });

  test('keeps a derived rule\'s symmetric in the file: said not to be carried, not lost on the way back', () => {
    const original = c4();
    const rule = original.rules.derived![0]!;
    rule.symmetric = true;
    const { value, issues } = toBundleMapping(original, names);
    expect(issues.some((i) => i.includes(rule.id) && i.includes('symmetric'))).toBe(true);
    const back = fromBundleMapping(value, names, original);
    expect(back.value.rules.derived!.find((r) => r.id === rule.id)!.symmetric).toBe(true);
    expect(back.value.rules.derived!.filter((r) => r.id !== rule.id).some((r) => r.symmetric)).toBe(false);
  });
});
