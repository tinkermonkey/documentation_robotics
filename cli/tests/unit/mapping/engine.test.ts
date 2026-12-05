/**
 * The spec mapping engine (#1399). The C4 cases are the viewer's c4Model reference cases, ported:
 * the viewer read the same hand-built model through the same rules, so the same expectations hold
 * for the engine reading the compiled C4 mapping. A second block runs a mapping the other way
 * round, a taxonomy's individuals onto DR elements.
 */

import { describe, test, expect } from 'bun:test';
import {
  applyMapping,
  ancestorsOf,
  graphFromBundle,
  graphFromDrPayload,
  loadMapping,
  toDrOperations,
  type DrPayloadLink,
  type DrPayloadNode,
  type MappedGraph,
  type SpecMapping,
} from '../../../src/mapping/index.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toKebabCase } from '../../../src/utils/id-generator.js';

// ─── The hand-built model ────────────────────────────────────────────────────

let seq = 0;
const node = (type: string, name: string, attributes: Record<string, unknown> = {}, description = ''): DrPayloadNode => {
  const [layer_id, short] = type.split('.');
  return { id: `uuid-${++seq}`, type: short, layer_id, name, attributes, description };
};
const link = (source: DrPayloadNode, predicate: string, target: DrPayloadNode): DrPayloadLink => ({
  id: `rel:${source.id}:${target.id}:${predicate}`,
  source: source.id,
  target: target.id,
  type: predicate,
});
const ref = (n: DrPayloadNode) => `${n.layer_id}.${n.type}.${toKebabCase(n.name)}`;

function sampleModel() {
  const persona = node('product.persona', 'Reviewer');
  const role = node('business.businessrole', 'Reviewer');
  const author = node('product.persona', 'Author');
  const authorRole = node('business.businessrole', 'Model Author');
  const human = node('security.actor', 'Developer', { type: 'human' });
  const cliActor = node('security.actor', 'CLI Server', { type: 'system' });
  const cliStakeholder = node('motivation.stakeholder', 'CLI Server', { type: 'external' });
  const team = node('motivation.stakeholder', 'Team', { type: 'internal' });
  const untyped = node('security.actor', 'Mystery');
  const app = node('ux.uxapplication', 'Viewer', { channel: 'web' }, 'The web app.');
  const db = node('data-store.database', 'Local Storage', { engine: 'localstorage' });
  const prefs = node('data-store.collection', 'Preferences');
  const component = (name: string) => node('application.applicationcomponent', name, { type: 'internal' });
  const shell = component('Shell');
  const canvas = component('Canvas');
  const inspector = component('Inspector');
  const lanes = component('Lanes');
  const hive = component('Hive');
  const tooltip = component('Tooltip');
  const service = (name: string) => node('application.applicationservice', name, { serviceType: 'synchronous' });
  const bands = service('Bands');
  const transform = service('Transform');
  const apiClient = service('API Client');
  const store = node('application.applicationfunction', 'UI Store');
  const feature = node('product.feature', 'Graph View', { priority: 'high', status: 'delivered' });
  const constraint = node('motivation.constraint', 'Needs the CLI');
  const operation = node('api.operation', 'Get Model');
  const pathItem = node('api.pathitem', '/api/model');
  const test = node('testing.testcasesketch', 'transform resolves links', { status: 'automated' });
  const heimdall = node('technology.systemsoftware', 'Heimdall UI', { softwareType: 'library' });
  const vite = node('technology.node', 'Vite Dev Server', { nodeType: 'container' });
  const orphan = node('security.threat', 'Token Theft');
  const schema = node('data-model.objectschema', 'Model Payload', { type: 'object' });
  const property = node('data-model.schemaproperty', 'nodes');

  const nodes = [
    persona, role, author, authorRole, human, cliActor, cliStakeholder, team, untyped,
    app, db, prefs, shell, canvas, inspector, lanes, hive, tooltip, bands, transform, apiClient, store,
    feature, constraint, operation, pathItem, test, heimdall, vite, orphan, schema, property,
  ];
  const links = [
    link(persona, 'references', role),
    link(author, 'references', authorRole),
    link(shell, 'composes', canvas),
    link(canvas, 'composes', inspector),
    link(canvas, 'composes', lanes),
    link(canvas, 'composes', hive),
    link(lanes, 'realizes', bands),
    link(hive, 'realizes', bands),
    link(shell, 'assigned-to', store),
    link(inspector, 'assigned-to', store),
    link(inspector, 'uses', tooltip),
    link(transform, 'serves', canvas),
    link(apiClient, 'depends-on', transform),
    link(store, 'accesses', prefs),
    link(db, 'composes', prefs),
    link(feature, 'serves', persona),
    link(feature, 'serves', author),
    link(transform, 'realizes', feature),
    link(operation, 'references', apiClient),
    link(pathItem, 'composes', operation),
    link(operation, 'satisfies', constraint),
    link(cliStakeholder, 'associated-with', constraint),
    link(test, 'tests', transform),
    link(heimdall, 'serves', canvas),
    link(vite, 'serves', shell),
    link(transform, 'accesses', schema),
    link(schema, 'composes', property),
  ];
  return {
    nodes,
    links,
    n: {
      persona, role, author, authorRole, human, cliActor, cliStakeholder, team, untyped, app, db, prefs,
      shell, canvas, inspector, lanes, hive, tooltip, bands, transform, apiClient, store,
      feature, constraint, operation, pathItem, test, heimdall, vite, orphan, schema, property,
    },
  };
}

const SYSTEM = 'system';
const APP_CONTAINER = 'container:app';
const UNASSIGNED = 'container:unassigned';

async function c4Of(nodes: DrPayloadNode[], links: DrPayloadLink[]) {
  const mapping = await loadMapping('c4');
  const { graph } = graphFromDrPayload({ nodes, links });
  const mapped = applyMapping(mapping, graph);
  const byId = new Map(mapped.elements.map((e) => [e.id, e]));
  return { mapped, byId, graph };
}

const parentOf = (c: Awaited<ReturnType<typeof c4Of>>, n: DrPayloadNode) => c.byId.get(c.mapped.elementOf[n.id])!.parentId;
const rel = (m: MappedGraph, from: string, to: string) => m.relationships.find((r) => r.sourceId === from && r.targetId === to);

describe('engine: C4 reference cases', () => {
  test('merges a persona and its business role into one person', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    const people = c.mapped.elements.filter((e) => e.kind === 'person');
    expect(people.map((p) => p.name).sort()).toEqual(['Author', 'Developer', 'Reviewer']);
    const reviewer = c.byId.get(c.mapped.elementOf[n.persona.id])!;
    expect(reviewer.sources.sort()).toEqual([n.persona.id, n.role.id].sort());
    expect(c.mapped.elementOf[n.author.id]).toBe(c.mapped.elementOf[n.authorRole.id]);
    expect(c.byId.get(c.mapped.elementOf[n.author.id])!.name).toBe('Author');
  });

  test('names a merged person after the persona and keeps every role it references (#1385)', async () => {
    const persona = node('product.persona', 'Home Woodworker');
    const designer = node('business.businessrole', 'Cabinet Designer');
    const builder = node('business.businessrole', 'Shop Builder');
    const links = [link(persona, 'references', designer), link(persona, 'references', builder)];
    const c = await c4Of([persona, designer, builder], links);
    const people = c.mapped.elements.filter((e) => e.kind === 'person');
    expect(people.map((p) => p.name)).toEqual(['Home Woodworker']);
    expect(people[0].sources.sort()).toEqual([persona.id, designer.id, builder.id].sort());
  });

  test('draws a business actor as one connected person with the roles it fills (#1385)', async () => {
    const actor = node('business.businessactor', 'Woodworker');
    const designer = node('business.businessrole', 'Cabinet Designer');
    const builder = node('business.businessrole', 'Shop Builder');
    const persona = node('product.persona', 'Home Woodworker');
    const feature = node('product.feature', 'Cut sheets');
    const cli = node('application.applicationcomponent', 'Sheets', { type: 'internal' });
    const links = [
      link(actor, 'assigned-to', designer),
      link(actor, 'assigned-to', builder),
      link(persona, 'references', designer),
      link(persona, 'references', builder),
      link(feature, 'serves', persona),
      link(cli, 'realizes', feature),
    ];
    const nodes = [actor, designer, builder, persona, feature, cli];
    const forward = await c4Of(nodes, links);
    const people = forward.mapped.elements.filter((e) => e.kind === 'person');
    expect(people).toHaveLength(1);
    expect(people[0].sources.sort()).toEqual([actor.id, designer.id, builder.id, persona.id].sort());
    expect(people[0].name).toBe('Woodworker');
    expect(rel(forward.mapped, people[0].id, ref(cli))).toBeDefined();
    // The same graph in another order is the same picture.
    const reversed = await c4Of([...nodes].reverse(), [...links].reverse());
    expect(reversed.mapped.elements).toEqual(forward.mapped.elements);
  });

  test('makes a CLI or batch job a container and nests its module components in it (#1386)', async () => {
    const cli = node('application.applicationcomponent', 'Sheets CLI', { type: 'runnable-unit' });
    const loader = node('application.applicationcomponent', 'Loader', { type: 'internal' });
    const writer = node('application.applicationcomponent', 'Writer', { type: 'internal' });
    const c = await c4Of([cli, loader, writer], [link(cli, 'composes', loader), link(cli, 'composes', writer)]);
    expect(c.byId.get(ref(cli))).toMatchObject({ kind: 'container', parentId: SYSTEM });
    expect(parentOf(c, loader)).toBe(ref(cli));
    expect(parentOf(c, writer)).toBe(ref(cli));
    expect(c.mapped.issues).toEqual([]);
    expect(c.byId.has(APP_CONTAINER)).toBe(false);
  });

  test('shows third-party middleware or a developer tool as an external system the code uses (#1387)', async () => {
    const cli = node('application.applicationcomponent', 'Extractor', { type: 'internal' });
    const fusion = node('technology.systemsoftware', 'Autodesk Fusion', { softwareType: 'middleware' });
    const python = node('technology.systemsoftware', 'CPython', { softwareType: 'language-runtime' });
    const links = [link(fusion, 'serves', cli), link(python, 'serves', cli)];
    const c = await c4Of([cli, fusion, python], links);
    expect(c.byId.get(ref(fusion))).toMatchObject({ kind: 'external-system', name: 'Autodesk Fusion' });
    expect(rel(c.mapped, ref(cli), ref(fusion))?.labels).toEqual({ uses: 1 });
    // A runtime stays a technology line on what it serves, as before.
    expect(python.id in c.mapped.elementOf).toBe(false);
    expect(c.byId.get(ref(cli))!.technology).toBe('CPython');
  });

  test('reads an actor by its type, and one external system for a same-named actor and stakeholder', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    expect(c.byId.get(c.mapped.elementOf[n.human.id])!.kind).toBe('person');
    const external = c.mapped.elements.filter((e) => e.kind === 'external-system');
    expect(external).toHaveLength(1);
    expect(external[0].sources.sort()).toEqual([n.cliActor.id, n.cliStakeholder.id].sort());
    expect(n.team.id in c.mapped.elementOf).toBe(false);
    expect(n.untyped.id in c.mapped.elementOf).toBe(false);
  });

  test('gives a container its technology from the model, and a component the system software serving it', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    expect(c.byId.get(ref(n.app))!.technology).toBe('web app');
    expect(c.byId.get(ref(n.db))).toMatchObject({ kind: 'container', shape: 'datastore', technology: 'localstorage' });
    expect(c.byId.get(ref(n.canvas))!.technology).toBe('Heimdall UI');
    expect(n.heimdall.id in c.mapped.elementOf).toBe(false);
    expect(c.mapped.elements.some((e) => e.name === 'Heimdall UI')).toBe(false);
  });

  test('nests components by composes and puts unowned ones in the app container', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    expect(parentOf(c, n.canvas)).toBe(ref(n.shell));
    expect(parentOf(c, n.inspector)).toBe(ref(n.canvas));
    expect(parentOf(c, n.shell)).toBe(ref(n.app));
    expect(parentOf(c, n.tooltip)).toBe(ref(n.app));
    expect(parentOf(c, n.transform)).toBe(ref(n.app));
    expect(c.byId.get(ref(n.app))!.parentId).toBe(SYSTEM);
    expect(c.byId.get(ref(n.db))!.parentId).toBe(SYSTEM);
    expect(ancestorsOf(c.mapped, ref(n.inspector))).toEqual([ref(n.inspector), ref(n.canvas), ref(n.shell), ref(n.app), SYSTEM]);
  });

  test('puts an element several parents claim under their nearest common ancestor', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    expect(parentOf(c, n.bands)).toBe(ref(n.canvas));
    expect(parentOf(c, n.store)).toBe(ref(n.shell));
  });

  test('stands in a container when the model has none, and says so', async () => {
    const a = node('application.applicationcomponent', 'A', { type: 'internal' });
    const c = await c4Of([a], []);
    expect(c.byId.get(ref(a))!.parentId).toBe(APP_CONTAINER);
    expect(c.byId.get(APP_CONTAINER)).toMatchObject({ kind: 'container', synthetic: true });
    expect(c.mapped.issues.join(' ')).toMatch(/no container, so its components sit in a stand-in/);
  });

  test('leaves unowned components unassigned when the model has several application containers', async () => {
    const a = node('application.applicationcomponent', 'A', { type: 'internal' });
    const web = node('ux.uxapplication', 'Web', { channel: 'web' });
    const mobile = node('ux.uxapplication', 'Mobile', { channel: 'mobile' });
    const c = await c4Of([a, web, mobile], []);
    expect(c.byId.get(ref(a))!.parentId).toBe(UNASSIGNED);
    expect(c.mapped.issues.join(' ')).toMatch(/has 2 containers/);
  });

  test('reads ux views, sub-views and library components as components, nested by composes', async () => {
    const app = node('ux.uxapplication', 'Web', { channel: 'web' });
    const view = node('ux.view', 'Model View');
    const sub = node('ux.subview', 'Page View');
    const shell = node('ux.librarycomponent', 'App Shell');
    const rail = node('ux.librarycomponent', 'Left Rail');
    const c = await c4Of([app, view, sub, shell, rail], [link(view, 'composes', sub), link(shell, 'composes', rail)]);
    expect(c.mapped.issues).toEqual([]);
    for (const x of [view, sub, shell, rail]) expect(c.byId.get(c.mapped.elementOf[x.id])!.kind).toBe('component');
    expect(parentOf(c, sub)).toBe(ref(view));
    expect(parentOf(c, rail)).toBe(ref(shell));
    expect(parentOf(c, view)).toBe(ref(app));
    expect(parentOf(c, shell)).toBe(ref(app));
  });

  test('puts a sub-view several views compose in what holds them all, not under the first', async () => {
    const app = node('ux.uxapplication', 'Web', { channel: 'web' });
    const model = node('ux.view', 'Model View');
    const schema = node('ux.view', 'Schema View');
    const page = node('ux.subview', 'Page View');
    const inbox = node('ux.subview', 'Inbox');
    const c = await c4Of(
      [app, model, schema, page, inbox],
      [link(model, 'composes', page), link(schema, 'composes', page), link(schema, 'composes', inbox)],
    );
    expect(parentOf(c, page)).toBe(ref(app));
    expect(parentOf(c, inbox)).toBe(ref(schema));
  });

  test('never closes a containment cycle', async () => {
    const a = node('application.applicationcomponent', 'A', { type: 'internal' });
    const b = node('application.applicationcomponent', 'B', { type: 'internal' });
    const c = await c4Of([a, b], [link(a, 'composes', b), link(b, 'composes', a)]);
    expect(c.byId.get(ref(b))!.parentId).toBe(ref(a));
    expect(c.byId.get(ref(a))!.parentId).toBe(APP_CONTAINER);
  });

  test('keeps the source ids of every element and relationship', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    const linkIds = new Set(links.map((l) => l.id));
    const idOfNode = new Map(c.graph.nodes.map((x) => [x.id, x.key ?? x.id]));
    for (const e of c.mapped.elements) {
      if (e.synthetic) continue;
      expect(e.sources.length).toBeGreaterThan(0);
      expect(e.id).toBe(idOfNode.get(e.sources[0]!)!);
    }
    for (const r of c.mapped.relationships) {
      expect(r.linkIds.length).toBeGreaterThan(0);
      for (const id of r.linkIds) expect(linkIds.has(id)).toBe(true);
      expect(c.byId.has(r.sourceId) && c.byId.has(r.targetId)).toBe(true);
    }
    const uses = rel(c.mapped, ref(n.inspector), ref(n.tooltip))!;
    expect(uses.labels).toEqual({ uses: 1 });
    expect(uses.derivedBy).toEqual([]);
  });

  test('turns "serves" round, so every arrow reads as a use', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    expect(rel(c.mapped, ref(n.canvas), ref(n.transform))!.labels).toEqual({ uses: 1 });
    expect(rel(c.mapped, ref(n.transform), ref(n.canvas))).toBeUndefined();
    expect(rel(c.mapped, ref(n.shell), ref(n.canvas))).toBeUndefined();
  });

  test('derives the arrows the model holds as a two-link path', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    const reviewer = c.mapped.elementOf[n.persona.id]!;
    const external = c.mapped.elementOf[n.cliActor.id]!;
    const uses = rel(c.mapped, reviewer, ref(n.transform))!;
    expect(uses.labels).toEqual({ uses: 1 });
    expect(uses.derivedBy).toEqual(['derived.person-uses-what-realizes-their-feature']);
    expect(uses.linkIds).toHaveLength(2);
    expect(rel(c.mapped, ref(n.store), ref(n.db))!.labels).toEqual({ 'reads/writes': 1 });
    expect(rel(c.mapped, ref(n.apiClient), external)!.labels).toEqual({ 'depends on': 1 });
  });

  test('folds what is not a C4 element onto the one it tests or references, and counts the rest', async () => {
    const { nodes, links, n } = sampleModel();
    const c = await c4Of(nodes, links);
    const { mapped } = c;
    expect(mapped.anchorsOf[n.test.id]).toEqual([ref(n.transform)]);
    expect(c.byId.get(ref(n.transform))!.folded['testing.testcasesketch']).toBe(1);
    expect(mapped.anchorsOf[n.operation.id]).toEqual([ref(n.apiClient)]);
    expect(mapped.anchorsOf[n.schema.id]).toEqual([ref(n.transform)]);
    expect(mapped.anchorsOf[n.property.id]).toEqual([ref(n.transform)]);
    expect(n.pathItem.id in mapped.anchorsOf).toBe(false);
    expect(mapped.unplaced.byType['security.threat']).toBe(1);
    expect(mapped.unplaced.byType['technology.node']).toBe(1);
    expect(n.orphan.id in mapped.anchorsOf).toBe(false);
  });

  test('is deterministic: the same input in any order gives the same bytes', async () => {
    const { nodes, links } = sampleModel();
    const a = await c4Of(nodes, links);
    const b = await c4Of([...nodes].reverse(), [...links].reverse());
    expect(JSON.stringify(b.mapped)).toBe(JSON.stringify(a.mapped));
  });

  test('counts every rule as fired or not, and lists links to nodes the input lacks', async () => {
    const { nodes, links } = sampleModel();
    const mapping = await loadMapping('c4');
    const dangling: DrPayloadLink = { id: 'dangling', source: nodes[0]!.id, target: 'nobody', type: 'serves' };
    const { graph } = graphFromDrPayload({ nodes, links: [...links, dangling] });
    const mapped = applyMapping(mapping, graph);
    expect(mapped.unresolvedLinks).toEqual(['dangling']);
    const ids = Object.values(mapping.rules).flat().map((r) => (r as { id: string }).id);
    expect(Object.keys(mapped.fired).sort()).toEqual([...ids].sort());
    expect(mapped.fired['derived.person-uses-what-realizes-their-feature']).toBeGreaterThan(0);
  });
});

// ─── The other way round: a taxonomy onto DR ─────────────────────────────────

const valueStreamMapping: SpecMapping = {
  format: 'dr-spec-mapping',
  version: 1,
  id: 'value-stream',
  title: 'Value stream onto DR',
  source: { vocabulary: 'value-stream' },
  target: {
    vocabulary: 'dr-spec',
    kinds: [
      { id: 'business.businessprocess', title: 'Business process' },
      { id: 'business.businessservice', title: 'Business service' },
    ],
    relations: [{ id: 'realizes', title: 'realizes' }],
  },
  rules: {
    elements: [
      { id: 'element.stage-is-process', type: 'vs.stage', kind: 'business.businessprocess' },
      { id: 'element.offering-is-service', type: 'vs.offering', kind: 'business.businessservice' },
    ],
    relationships: [
      { id: 'relationship.delivers', predicate: 'vs.delivers', direction: 'keep', relation: 'realizes', label: 'realizes' },
    ],
  },
};

describe('engine: a mapping the other way round', () => {
  const bundle = {
    individuals: [
      { id: 'i1', classes: ['vs.stage'], title: 'Order Fulfilment', description: 'Pick, pack, ship.' },
      { id: 'i2', classes: ['vs.offering'], title: 'Same-day Delivery' },
      { id: 'i3', classes: ['vs.stage'], title: 'Order Fulfilment' },
      { id: 'i4', title: 'No Class' },
      { id: 'i5', classes: ['vs.unmapped'], title: 'Left Over' },
    ],
    relationships: [
      { source: 'i1', property: 'vs.delivers', target: 'i2' },
      { source: 'i1', property: 'vs.delivers', target: 'gone' },
    ],
  };

  test('reads a bundle, applies a mapping onto the spec, and lists what it could not place', () => {
    const source = graphFromBundle(bundle);
    expect(source.issues).toHaveLength(2); // the classless individual, the dangling relationship
    const mapped = applyMapping(valueStreamMapping, source.graph);
    expect(mapped.elements.map((e) => `${e.kind}:${e.name}`)).toEqual([
      'business.businessprocess:Order Fulfilment',
      'business.businessprocess:Order Fulfilment',
      'business.businessservice:Same-day Delivery',
    ]);
    expect(mapped.unplaced.byType).toEqual({ 'vs.unmapped': 1 });
    expect(mapped.fired['element.stage-is-process']).toBe(2);
  });

  test('turns the mapped graph into model_add and relationship_add shaped operations', () => {
    const mapped = applyMapping(valueStreamMapping, graphFromBundle(bundle).graph);
    const ops = toDrOperations(mapped);
    expect(ops.elements.map((e) => e.id)).toEqual([
      'business.businessprocess.order-fulfilment',
      'business.businessservice.same-day-delivery',
    ]);
    expect(ops.elements[0]).toMatchObject({ layer: 'business', type: 'businessprocess', name: 'Order Fulfilment' });
    expect(ops.relationships).toEqual([
      { source: 'business.businessprocess.order-fulfilment', predicate: 'realizes', target: 'business.businessservice.same-day-delivery' },
    ]);
    // Two individuals with one name would be one id: only the first is proposed, and it says so.
    expect(ops.issues.join(' ')).toMatch(/would both be business\.businessprocess\.order-fulfilment/);
    expect(ops.issues.join(' ')).toMatch(/no rule placed/);
  });
});

// ─── Placements and environments (C4 Deployment) ─────────────────────────────

describe('engine: placements and environments', () => {
  const fixture = (): SpecMapping =>
    JSON.parse(readFileSync(join(import.meta.dir, '../../fixtures/mapping/deployment.mapping.json'), 'utf-8'));
  const hosts = (name: string, environment?: string) =>
    node('technology.node', name, environment ? { environment } : {});
  const run = (mapping: SpecMapping, nodes: DrPayloadNode[], links: DrPayloadLink[]) => {
    const { graph } = graphFromDrPayload({ nodes, links });
    const mapped = applyMapping(mapping, graph);
    return { mapped, byId: new Map(mapped.elements.map((e) => [e.id, e])), graph };
  };

  function threeHosts() {
    const api = node('application.applicationcomponent', 'API', { type: 'internal' }, 'The API.');
    const worker = node('application.applicationcomponent', 'Worker');
    const a = hosts('Prod EU', 'production');
    const b = hosts('Prod US', 'production');
    const c = hosts('Laptop', 'dev');
    const d = hosts('Shared Box');
    const links = [link(a, 'serves', api), link(b, 'serves', api), link(c, 'serves', api), link(d, 'serves', worker)];
    return { api, worker, a, b, c, d, nodes: [api, worker, a, b, c, d], links };
  }

  test('makes one instance per hosting link, each with its own id, instanceOf the source and the host as parent', () => {
    const m = threeHosts();
    const { mapped, byId } = run(fixture(), m.nodes, m.links);
    const instances = mapped.elements.filter((e) => e.kind === 'container-instance');
    expect(instances.length).toBe(4);
    const apiId = mapped.elementOf[m.api.id];
    const ofApi = instances.filter((e) => e.instanceOf === apiId);
    expect(ofApi.length).toBe(3);
    expect(new Set(ofApi.map((e) => e.id)).size).toBe(3);
    expect(ofApi.map((e) => e.parentId).sort()).toEqual([m.a, m.b, m.c].map((h) => mapped.elementOf[h.id]).sort());
    for (const instance of ofApi) {
      expect(instance.id).toBe(`${apiId}@${instance.parentId}`);
      expect(instance.name).toBe('API');
      expect(instance.description).toBe('The API.');
      expect(instance.rule).toBe('placement.container-on-node');
      expect(instance.sources).toEqual(byId.get(apiId)!.sources);
      expect(instance.linkIds!.length).toBe(1);
    }
    expect(mapped.fired['placement.container-on-node']).toBe(4);
  });

  test('gives an instance the technology line of its element, what is folded onto it included', async () => {
    const c4 = await loadMapping('c4');
    const mapping: SpecMapping = { ...c4, structure: undefined, rules: { ...c4.rules, elements: [...c4.rules.elements!, { id: 'element.node', type: 'technology.node', kind: 'component' }], placements: [
      { id: 'placement.on-node', predicate: 'serves', source_type: 'technology.node', target_type: 'application.applicationcomponent', host: 'source', of_kind: 'component', host_kind: 'component', kind: 'component' },
    ] } };
    const lib = node('technology.systemsoftware', 'Runtime', { softwareType: 'library' });
    const comp = node('application.applicationcomponent', 'Svc', { type: 'internal' });
    const hostNode = node('technology.node', 'Box');
    const { mapped } = run(mapping, [lib, comp, hostNode], [link(lib, 'serves', comp), link(hostNode, 'serves', comp)]);
    const instance = mapped.elements.find((e) => e.instanceOf)!;
    const element = mapped.elements.find((e) => e.id === instance.instanceOf)!;
    expect(element.technology).toBeTruthy();
    expect(instance.technology).toBe(element.technology);
  });

  test('counts the instances on the element they are instances of', () => {
    const m = threeHosts();
    const { mapped, byId } = run(fixture(), m.nodes, m.links);
    expect(byId.get(mapped.elementOf[m.api.id])!.instanceCount).toBe(3);
    expect(byId.get(mapped.elementOf[m.worker.id])!.instanceCount).toBe(1);
    expect(byId.get(mapped.elementOf[m.a.id])!.instanceCount).toBeUndefined();
  });

  test('two links between one element and one host are one instance that keeps both links', () => {
    const m = threeHosts();
    const extra = { ...link(m.a, 'serves', m.api), id: 'second-link' };
    const { mapped } = run(fixture(), m.nodes, [...m.links, extra]);
    const instances = mapped.elements.filter((e) => e.instanceOf === mapped.elementOf[m.api.id]);
    expect(instances.length).toBe(3);
    expect(instances.find((e) => e.parentId === mapped.elementOf[m.a.id])!.linkIds!.length).toBe(2);
  });

  test('reads the host from the end the rule names, and applies only the declared types and kinds', () => {
    const m = threeHosts();
    const flipped = fixture();
    flipped.rules.placements![0] = { ...flipped.rules.placements![0], host: 'target' };
    // With the host on the wrong end the kinds don't match: no instance, rather than a wrong one.
    expect(run(flipped, m.nodes, m.links).mapped.elements.some((e) => e.instanceOf)).toBe(false);
    const wrongKind = fixture();
    wrongKind.rules.placements![0].host_kind = 'container';
    expect(run(wrongKind, m.nodes, m.links).mapped.elements.some((e) => e.instanceOf)).toBe(false);
    // An unrelated predicate between the same types places nothing.
    const other = fixture();
    other.rules.placements![0].predicate = 'depends-on';
    expect(run(other, m.nodes, m.links).mapped.fired['placement.container-on-node']).toBe(0);
  });

  test('puts an instance under the node that holds it, however that node is nested', () => {
    const m = threeHosts();
    const mapping = fixture();
    // Nesting is containment's: a node inside a node (the spec's composition of nodes is being proposed separately).
    mapping.rules.containment = [
      { id: 'containment.node-in-node', predicate: 'depends-on', source_type: 'technology.node', target_type: 'technology.node', parent: 'source', mode: 'strict', parent_kind: 'deployment-node', child_kind: 'deployment-node' },
    ];
    const inner = hosts('Pod');
    const placed = link(inner, 'serves', m.worker);
    const { mapped, byId } = run(mapping, [...m.nodes, inner], [...m.links, placed, link(m.d, 'depends-on', inner)]);
    const podId = mapped.elementOf[inner.id];
    expect(byId.get(podId)!.parentId).toBe(mapped.elementOf[m.d.id]);
    const instance = mapped.elements.find((e) => e.parentId === podId)!;
    expect(instance.instanceOf).toBe(mapped.elementOf[m.worker.id]);
    expect(ancestorsOf(mapped, instance.id)).toEqual([instance.id, podId, mapped.elementOf[m.d.id], 'environment:unassigned']);
  });

  test('gives one synthetic root per environment, and says what has no environment', () => {
    const m = threeHosts();
    const { mapped, byId } = run(fixture(), m.nodes, m.links);
    expect(mapped.rootId).toBeNull();
    expect(mapped.rootIds).toEqual(['environment:dev', 'environment:production', 'environment:unassigned']);
    for (const id of mapped.rootIds) {
      const root = byId.get(id)!;
      expect(root.synthetic).toBe(true);
      expect(root.kind).toBe('deployment-environment');
      expect(root.parentId).toBeNull();
    }
    expect(byId.get('environment:production')!.name).toBe('production');
    const parent = (n: DrPayloadNode) => byId.get(mapped.elementOf[n.id])!.parentId;
    expect(parent(m.a)).toBe('environment:production');
    expect(parent(m.b)).toBe('environment:production');
    expect(parent(m.c)).toBe('environment:dev');
    expect(parent(m.d)).toBe('environment:unassigned');
    expect(byId.get(mapped.elementOf[m.api.id])!.parentId).toBeNull(); // a container is not a node: not grouped
    expect(mapped.issues.some((i) => i.includes('carry no environment'))).toBe(true);
  });

  test('names the attribute in the mapping, not in the engine', () => {
    const m = threeHosts();
    const mapping = fixture();
    mapping.structure!.environments!.attribute = 'stage';
    const { mapped } = run(mapping, m.nodes, m.links);
    expect(mapped.rootIds).toEqual(['environment:unassigned']);
    const staged = hosts('Staged');
    staged.attributes = { stage: 'canary' };
    expect(run(mapping, [staged], []).mapped.rootIds).toEqual(['environment:canary']);
  });

  test('keeps the single root when the mapping has one, and the same bytes for the same input in any order', () => {
    const m = threeHosts();
    const forward = JSON.stringify(run(fixture(), m.nodes, m.links).mapped);
    const reversed = JSON.stringify(run(fixture(), [...m.nodes].reverse(), [...m.links].reverse()).mapped);
    expect(reversed).toBe(forward);
    const c4 = sampleModel();
    return loadMapping('c4').then((mapping) => {
      const mapped = applyMapping(mapping, graphFromDrPayload({ nodes: c4.nodes, links: c4.links }).graph);
      expect(mapped.rootId).toBe('system');
      expect(mapped.rootIds).toEqual(['system']);
      expect(mapped.elements.some((e) => e.instanceOf)).toBe(false);
    });
  });

  test('leaves instances out of the operations staged for DR', () => {
    const m = threeHosts();
    const { mapped } = run(fixture(), m.nodes, m.links);
    // Read the kinds as DR node types, as a mapping onto the spec would.
    const asDr = {
      ...mapped,
      elements: mapped.elements.map((e) => ({ ...e, kind: e.kind === 'container-instance' || e.kind === 'container' ? 'application.applicationcomponent' : 'technology.node' })),
    };
    const ops = toDrOperations(asDr);
    expect(ops.elements.filter((e) => e.name === 'API').length).toBe(1);
    expect(ops.elements.length).toBe(m.nodes.length);
  });
});
