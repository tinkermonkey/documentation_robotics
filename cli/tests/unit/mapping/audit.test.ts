import { describe, test, expect } from 'bun:test';
import { applyMapping, auditMapping, loadMapping, renderAudit, type SpecMapping } from '../../../src/mapping/index.js';

const mapping: SpecMapping = {
  format: 'dr-spec-mapping',
  version: 1,
  id: 't',
  title: 'T',
  source: { vocabulary: 'dr-spec' },
  target: { vocabulary: 't', kinds: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }], relations: [{ id: 'uses', title: 'uses' }] },
  rules: {
    elements: [
      { id: 'e.one', type: 'x.one', kind: 'a' },
      { id: 'e.one-again', type: 'x.one', kind: 'b' },
      { id: 'e.guarded', type: 'x.two', kind: 'a', when: { attribute: 'k', in: ['v'] } },
      { id: 'e.two', type: 'x.two', kind: 'b' },
      { id: 'e.never', type: 'x.never', kind: 'a' },
    ],
    relationships: [{ id: 'r.uses', predicate: 'uses', direction: 'keep', relation: 'uses' }],
  },
};

describe('mapping audit', () => {
  const graph = { nodes: [{ id: '1', type: 'x.one', name: 'One' }, { id: '2', type: 'x.two', name: 'Two' }], links: [] };
  const audit = auditMapping(mapping, { types: ['x.one', 'x.two', 'x.never', 'x.other'], predicates: ['uses', 'serves'] }, [applyMapping(mapping, graph)]);

  test('lists what no rule names, what never fires and what a rule shadows', () => {
    expect(audit.unmappedTypes).toEqual(['x.other']);
    expect(audit.unusedPredicates).toEqual(['serves']);
    expect(audit.neverFired).toEqual(['e.one-again', 'e.guarded', 'e.never', 'r.uses']);
    expect(audit.unreachable).toEqual([{ rule: 'e.one-again', shadowedBy: 'e.one' }]);
  });

  test('without models it does not claim every rule is unfired', () => {
    const none = auditMapping(mapping, { types: [], predicates: [] }, []);
    expect(none.neverFired).toEqual([]);
    expect(renderAudit(none)).toMatch(/not checked/);
  });

  test('the C4 mapping has no unreachable rule', async () => {
    const c4 = await loadMapping('c4');
    expect(auditMapping(c4, { types: [], predicates: [] }, []).unreachable).toEqual([]);
  });

  test('counts the types and predicate a placement rule names, and a placement that places nothing as unfired', () => {
    const placed: SpecMapping = {
      ...mapping,
      rules: {
        ...mapping.rules,
        placements: [
          { id: 'p.host', predicate: 'hosts', source_type: 'x.host', target_type: 'x.one', host: 'source', of_kind: 'a', host_kind: 'b', kind: 'a' },
        ],
      },
    };
    const found = auditMapping(placed, { types: ['x.host', 'x.one'], predicates: ['hosts'] }, [applyMapping(placed, graph)]);
    expect(found.unmappedTypes).toEqual([]);
    expect(found.unusedPredicates).toEqual([]);
    expect(found.neverFired).toContain('p.host');
  });
});
