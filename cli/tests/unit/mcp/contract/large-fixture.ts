/**
 * One large synthetic model for the tool contract tests (#2461, shared with #2460): built at test time,
 * deterministic, never committed as data.
 *
 * - About 2,500 elements across the layers, 1,400 of them test case sketches.
 * - Hubs: a component assigned to 300 functions, a function 400 sketches test and 60 functions it
 *   depends on, a requirement 200 services satisfy.
 * - A folder farm whose project has 28 registered checkouts (the main one and 27 worktrees) and
 *   120 plans staged in the worktrees (sibling plans).
 * - In the main checkout: the model committed to git, and an active plan of 100+ changes.
 * - A fake code graph of the model's source files, with a 20-file `since` range, for the codebase tools.
 */

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Model } from "../../../../src/core/model.js";
import { Layer } from "../../../../src/core/layer.js";
import { Element } from "../../../../src/core/element.js";
import { clearModelCache } from "../../../../src/mcp/tools/shared.js";
import { StagedChangesetStorage } from "../../../../src/core/staged-changeset-storage.js";
import { changesetCreateHandler } from "../../../../src/mcp/tools/changeset-lifecycle.js";
import { modelAddHandler } from "../../../../src/mcp/tools/model-add.js";
import { modelUpdateHandler } from "../../../../src/mcp/tools/model-update.js";
import {
  writeIndexMeta,
  writeSession
} from "../../../../src/analyzers/session-state.js";
import { centralFarm, git, type CentralFarm } from "../central-farm-fixture.js";

/** The fixture's size: one place, so a test can say what it ran against. */
export const FIXTURE_SIZE = {
  goals: 10,
  requirements: 40,
  principles: 5,
  features: 30,
  components: 6,
  services: 200,
  functions: 550,
  operations: 160,
  schemas: 100,
  testSketches: 1_400,
  /** Registered checkouts: the main one and the worktrees. */
  checkouts: 28,
  siblingPlans: 120,
  /** Elements the active plan adds (each with links), plus the updates below. */
  planAdds: 90,
  planUpdates: 20,
  sinceFiles: 20,
  /** Source files the code commits after the model's baseline change, each referenced by up to 25 elements (code drift). */
  driftFiles: 24,
  /** Commits that changed them, and files edited since the last one (uncommitted). */
  driftCommits: 6,
  uncommittedFiles: 4,
  /** Plans staged, inactive, in the main checkout. */
  stagedPlans: 12,
  /** Sketches testing the hub function, and functions it depends on. */
  hubTests: 400,
  hubDependencies: 60
} as const;

export const HEAD = "1111111111111111111111111111111111111111";
export const INDEX_META = {
  git_head: HEAD,
  timestamp: "2026-12-20T12:00:00.000Z",
  node_count: 9000,
  edge_count: 30000
};

/** Ids the calls name. */
export const IDS = {
  hubComponent: "application.applicationcomponent.core-component-0",
  hubFunction: "application.applicationfunction.function-0",
  hubRequirement: "motivation.requirement.requirement-0",
  feature: "product.feature.feature-0",
  service: "application.applicationservice.service-0",
  sketch: "testing.testcasesketch.sketch-0",
  plan: "large-plan",
  /** An element the active plan adds. */
  plannedFunction: "application.applicationfunction.planned-function-0"
} as const;

/** The source file an element of a kind and index sits in: 25 symbols a file, so files hold many. */
export function sourceFileOf(kind: string, i: number): string {
  return `src/${kind}/module-${String(Math.floor(i / 25)).padStart(3, "0")}.ts`;
}

/** The 20 files the `since` range changed. */
export function sinceFiles(): string[] {
  return Array.from({ length: FIXTURE_SIZE.sinceFiles }, (_, i) =>
    sourceFileOf("functions", i * 25)
  );
}

export interface LargeFixture {
  farm: CentralFarm;
  /** The main checkout: the model, its git history and the active plan. */
  root: string;
  worktrees: string[];
  cleanup: () => Promise<void>;
}

/** A UUID from the element's id, so the fixture is the same on every run. */
function uuidOf(id: string): string {
  const h = createHash("sha1").update(id).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const SENTENCE =
  "It reads the rows, checks them against the rules and records what it found.";

function element(
  layer: string,
  type: string,
  name: string,
  i: number,
  attributes: Record<string, unknown> = {},
  source?: { kind: string; symbol: string }
): Element {
  const id = `${layer}.${type}.${name}`;
  return new Element({
    id: uuidOf(id),
    path: id,
    spec_node_id: `${layer}.${type}`,
    layer_id: layer,
    name,
    type,
    layer,
    description: `${name} does one thing in the large fixture (${i}). ${SENTENCE} ${SENTENCE}`,
    attributes,
    relationships: [],
    references: [],
    ...(source && {
      source_reference: {
        provenance: "extracted",
        locations: [
          { file: sourceFileOf(source.kind, i), symbol: source.symbol }
        ]
      }
    })
  } as any);
}

function series(n: number, make: (i: number) => Element): Element[] {
  return Array.from({ length: n }, (_, i) => make(i));
}

/** Writes the base model into `root` (already a model): the elements by layer, and the hubs and spread of relationships. */
async function writeBaseModel(root: string): Promise<void> {
  const S = FIXTURE_SIZE;
  const model = await Model.load(root, { lazyLoad: false });
  const layers: Record<string, Element[]> = {
    motivation: [
      ...series(S.goals, (i) =>
        element("motivation", "goal", `goal-${i}`, i, { priority: "high" })
      ),
      ...series(S.requirements, (i) =>
        element("motivation", "requirement", `requirement-${i}`, i, {
          requirementType: "functional",
          priority: "high"
        })
      ),
      ...series(S.principles, (i) =>
        element("motivation", "principle", `principle-${i}`, i, {
          category: "architecture"
        })
      )
    ],
    product: series(S.features, (i) =>
      element("product", "feature", `feature-${i}`, i, {
        priority: "high",
        status: "delivered"
      })
    ),
    application: [
      ...series(S.components, (i) =>
        element(
          "application",
          "applicationcomponent",
          `core-component-${i}`,
          i,
          { type: "internal" },
          { kind: "components", symbol: `Component${i}` }
        )
      ),
      ...series(S.services, (i) =>
        element(
          "application",
          "applicationservice",
          `service-${i}`,
          i,
          { serviceType: "synchronous" },
          { kind: "services", symbol: `Service${i}` }
        )
      ),
      ...series(S.functions, (i) =>
        element(
          "application",
          "applicationfunction",
          `function-${i}`,
          i,
          {},
          { kind: "functions", symbol: `function${i}` }
        )
      )
    ],
    api: series(S.operations, (i) =>
      element(
        "api",
        "operation",
        `operation-${i}`,
        i,
        {
          operationId: `getResource${i}`,
          summary: `Reads resource ${i}.`,
          tags: "resources"
        },
        { kind: "routes", symbol: `getResource${i}` }
      )
    ),
    "data-model": series(S.schemas, (i) =>
      element(
        "data-model",
        "objectschema",
        `schema-${i}`,
        i,
        { type: "object" },
        { kind: "schemas", symbol: `Schema${i}` }
      )
    ),
    testing: series(S.testSketches, (i) =>
      element(
        "testing",
        "testcasesketch",
        `sketch-${i}`,
        i,
        { status: "automated", implementationFormat: "automated" },
        { kind: "tests", symbol: `test ${i}` }
      )
    )
  };
  for (const [name, elements] of Object.entries(layers)) {
    const layer = (await model.getLayer(name)) ?? new Layer(name);
    for (const el of elements) layer.addElement(el);
    if (!(await model.getLayer(name))) model.addLayer(layer);
  }

  const rel = (source: string, predicate: string, target: string) => {
    const layerOf = (id: string) => id.split(".")[0];
    model.relationships.add({
      source,
      predicate,
      target,
      layer: layerOf(source),
      targetLayer: layerOf(target)
    });
  };
  const fn = (i: number) => `application.applicationfunction.function-${i}`;
  const svc = (i: number) => `application.applicationservice.service-${i}`;
  // Hubs.
  for (let i = 0; i < 300; i++) rel(IDS.hubComponent, "assigned-to", fn(i));
  for (let i = 1; i <= S.hubDependencies; i++)
    rel(IDS.hubFunction, "depends-on", fn(i));
  for (let i = 0; i < S.services; i++)
    rel(svc(i), "satisfies", IDS.hubRequirement);
  // Spread: every function realizes a service and reads a schema; every service realizes a feature.
  for (let i = 0; i < S.functions; i++) {
    rel(fn(i), "realizes", svc(i % S.services));
    rel(fn(i), "accesses", `data-model.objectschema.schema-${i % S.schemas}`);
  }
  for (let i = 0; i < S.services; i++)
    rel(svc(i), "realizes", `product.feature.feature-${i % S.features}`);
  for (let i = 0; i < S.testSketches; i++) {
    const target = i < S.hubTests ? IDS.hubFunction : fn(i % S.functions);
    rel(`testing.testcasesketch.sketch-${i}`, "tests", target);
    rel(
      `testing.testcasesketch.sketch-${i}`,
      "satisfies",
      `motivation.requirement.requirement-${i % S.requirements}`
    );
  }
  await model.save();
  await model.saveRelationships();
}

/** The active plan: 90 functions added, each linked, and 20 services updated. */
async function stagePlan(root: string): Promise<void> {
  const S = FIXTURE_SIZE;
  const created = await changesetCreateHandler({
    name: IDS.plan,
    intent:
      "Add a planned function per service and describe the services anew (the large fixture's plan).",
    rootPath: root
  });
  if (created.isError) throw new Error(created.content[0].text as string);
  const added = await modelAddHandler({
    rootPath: root,
    elements: Array.from({ length: S.planAdds }, (_, i) => ({
      layer: "application",
      type: "applicationfunction",
      name: `planned-function-${i}`,
      description: `A planned function (${i}). ${SENTENCE}`
    })),
    relationships: Array.from({ length: S.planAdds }, (_, i) => [
      {
        source: `application.applicationfunction.planned-function-${i}`,
        predicate: "realizes",
        target: `application.applicationservice.service-${i}`
      },
      {
        source: `application.applicationfunction.planned-function-${i}`,
        predicate: "depends-on",
        target: IDS.hubFunction
      }
    ]).flat()
  } as any);
  if (added.isError) throw new Error(added.content[0].text as string);
  const updated = await modelUpdateHandler({
    rootPath: root,
    updates: Array.from({ length: S.planUpdates }, (_, i) => ({
      id: `application.applicationservice.service-${i}`,
      description: `Service ${i}, described anew by the plan. ${SENTENCE}`
    }))
  } as any);
  if (updated.isError) throw new Error(updated.content[0].text as string);
}

/**
 * Plans staged in the worktrees: 120 across 27 checkouts. Written through the changeset storage, not
 * changeset_create: each create lists the siblings already there, which makes 120 of them minutes.
 */
async function stageSiblingPlans(worktrees: string[]): Promise<void> {
  const storages = worktrees.map((root) => new StagedChangesetStorage(root));
  for (let i = 0; i < FIXTURE_SIZE.siblingPlans; i++) {
    const id = `changeset-1798000000${String(i).padStart(3, "0")}-sibling${i}`;
    await storages[i % worktrees.length].create(
      id,
      `sibling-plan-${i}-for-issue-${3000 + i}`,
      `Plan ${i} in another checkout. ${SENTENCE}`,
      "0",
      undefined,
      { purpose: "plan" }
    );
  }
}

/** What the files hold: a line per commit, so each commit changes each file. */
const sourceText = (file: string, revision: number) =>
  Array.from({ length: revision + 1 }, (_, i) => `// ${file}: revision ${i}`).join("\n") + "\n";

/**
 * What project_status reads on a real repository and a bare model doesn't have: code commits after
 * the model's baseline (the files the elements reference, and files nothing references), uncommitted
 * edits, and plans staged and left inactive. The status's compact answer counts them; its lists
 * (changedSourceFiles, stagedChangesets, ...) page them.
 */
async function stageDrift(root: string): Promise<void> {
  const S = FIXTURE_SIZE;
  const referenced = Array.from({ length: S.driftFiles }, (_, i) =>
    sourceFileOf("functions", i * 25)
  );
  const unreferenced = ["scripts/build.ts", "scripts/release.ts", "docs/notes.md"];
  const files = [...referenced, ...unreferenced];
  for (let commit = 0; commit < S.driftCommits; commit++) {
    for (const file of files) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), sourceText(file, commit));
    }
    git(root, "add", ...files);
    git(root, "commit", "-q", "-m", `code change ${commit}`);
  }
  for (const file of referenced.slice(0, S.uncommittedFiles))
    await writeFile(path.join(root, file), sourceText(file, S.driftCommits));
  const storage = new StagedChangesetStorage(root);
  for (let i = 0; i < S.stagedPlans; i++)
    await storage.create(
      `changeset-1797900000${String(i).padStart(3, "0")}-staged${i}`,
      `staged-plan-${i}-for-issue-${2000 + i}`,
      `Plan ${i}, staged and left. ${SENTENCE}`,
      "0",
      undefined,
      { purpose: "plan" }
    );
}

export async function largeFixture(): Promise<LargeFixture> {
  clearModelCache();
  const farm = await centralFarm("Large Fixture Model");
  // A build that fails partway would leave the farm and its worktrees in the temp folder: clean them up.
  try {
    const root = farm.project;
    await writeBaseModel(root);
    // .dr/ (the analyzer session, the index meta) is local state, as in a real checkout.
    await writeFile(path.join(root, ".gitignore"), ".dr/\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "large fixture model");
    await farm.register();
    const worktrees: string[] = [];
    for (let i = 1; i < FIXTURE_SIZE.checkouts; i++)
      worktrees.push(await farm.addWorktree(`checkout-${i}`));
    await stageSiblingPlans(worktrees);
    clearModelCache();
    await stagePlan(root);
    await stageDrift(root);
    await writeSession(
      { active_analyzer: "cbm", selected_at: "2026-12-20T12:00:00.000Z" },
      root
    );
    await writeIndexMeta(INDEX_META, root, "cbm");
    clearModelCache();
    return { farm, root, worktrees, cleanup: () => farm.cleanup() };
  } catch (error) {
    await farm.cleanup();
    throw error;
  }
}
