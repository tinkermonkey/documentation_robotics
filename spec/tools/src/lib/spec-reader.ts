/**
 * Reading the DR spec's source files (spec/schemas, spec/layers, spec/dist/manifest.json,
 * spec/DESIGN_CHARTER.md) into the records a Context Studio bundle is made from.
 *
 * This is the TypeScript side of what Context Studio's `adapters/interchange/dr_spec.py` and
 * `dr_relationships.py` read, so the bundle this package exports names things as Context Studio
 * already does (#1604): a layer's scheme, a node type's class slug, an attribute's snake-case
 * identifier and a relationship type's compressed identifier.
 */
import path from "node:path";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";

export type Json = Record<string, any>;

/** The source name DR's own references carry on Context Studio entities. */
export const DR_SOURCE = "documentation_robotics";
export const DR_TAXONOMY_IDENTIFIER = "dr_spec";
export const DR_TAXONOMY_TITLE = "Documentation Robotics";

/** The datatypes an attribute definition holds. */
const DATATYPES = new Set(["string", "integer", "number", "date", "boolean", "array", "object"]);

/** DR's relationship cardinalities as a relationship type's structure fields. */
const CARDINALITIES: Record<string, { min_per_source: number; max_per_source: number | null; max_per_target: number | null }> = {
  "many-to-many": { min_per_source: 0, max_per_source: null, max_per_target: null },
  "many-to-one": { min_per_source: 0, max_per_source: 1, max_per_target: null },
  "one-to-many": { min_per_source: 0, max_per_source: null, max_per_target: 1 },
  "one-to-one": { min_per_source: 0, max_per_source: 1, max_per_target: 1 },
};

export interface LayerRecord {
  id: string;
  name: string;
  description: string | null;
  nodeTypeCount: number;
  relationshipCount: number;
}

export interface AttributeRecord {
  name: string;
  datatype: string;
  description: string | null;
  required: boolean;
  allowedValues: string[] | null;
  /** The JSON Schema the datatype, description and allowed values do not hold (items, minimum, format...), or null. */
  schema: Json | null;
}

export interface NodeRecord {
  specNodeId: string;
  layerId: string;
  title: string;
  description: string | null;
  attributes: AttributeRecord[];
  /** x-dr-standard: the standard the node type follows. */
  standard: string | null;
  /** x-dr-evidence: observable signals of an instance. */
  evidence: string[];
  /** x-dr-distinguish: another node type's id to when to use it instead, in the schema's order. */
  distinguish: Array<{ specNodeId: string; when: string }>;
}

export interface RelationshipRecord {
  sourceSpecNodeId: string;
  destinationSpecNodeId: string;
  predicate: string;
  title: string;
  description: string | null;
  cardinality: string | null;
  strength: string | null;
  evidence: string[];
}

export function fullIdentifier(rel: RelationshipRecord): string {
  return `${rel.sourceSpecNodeId}.${rel.predicate}.${rel.destinationSpecNodeId}`;
}

function loadJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`Malformed or unreadable JSON in ${file}: ${(error as Error).message}`);
  }
}

/** 'motivation.goal' -> 'motivation_goal' (a class identifier). */
export const slugifySpecNodeId = (id: string): string => id.replace(/[.-]/g, "_");

/** A layer id as a scheme identifier: 'data-model' -> 'data_model'. */
export const schemeIdentifier = (layerId: string): string => layerId.replace(/-/g, "_");

/** A DR attribute name as an identifier: 'operationId' -> 'operation_id'. */
export function attributeIdentifier(name: string): string {
  const snake = name.replace(/(?<=[a-z0-9])(?=[A-Z])/g, "_").replace(/(?<=[A-Z])(?=[A-Z][a-z])/g, "_");
  return snake.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

export function readManifest(spec: string): { specVersion: string; layers: Json[] } {
  const file = path.join(spec, "dist", "manifest.json");
  const manifest = loadJson(file);
  if (!manifest.specVersion || !Array.isArray(manifest.layers)) throw new Error(`Manifest ${file} is missing specVersion or layers`);
  return { specVersion: manifest.specVersion, layers: manifest.layers };
}

/** The design charter as [vision, summary]: the summary is the text under "## In one paragraph", on one line. */
export function readCharter(spec: string): { vision: string | null; summary: string | null } {
  const file = path.join(spec, "DESIGN_CHARTER.md");
  if (!existsSync(file)) return { vision: null, summary: null };
  const vision = readFileSync(file, "utf8");
  const lines = vision.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "## In one paragraph");
  if (start < 0) return { vision, summary: null };
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break;
    if (line.trim()) body.push(line.trim());
  }
  return { vision, summary: body.join(" ") || null };
}

export function readLayers(spec: string): LayerRecord[] {
  const { layers } = readManifest(spec);
  const descriptions = new Map<string, string>();
  const dir = path.join(spec, "layers");
  if (existsSync(dir)) {
    for (const fn of readdirSync(dir).filter((f) => f.endsWith(".layer.json")).sort()) {
      const data = loadJson(path.join(dir, fn));
      if (data.id && data.description) descriptions.set(data.id, data.description);
    }
  }
  return layers.map((layer) => ({
    id: layer.id,
    name: layer.name,
    description: descriptions.get(layer.id) ?? null,
    nodeTypeCount: layer.nodeTypeCount,
    relationshipCount: layer.relationshipCount,
  }));
}

/** The predicate catalog, as spec/dist/base.json holds it, by predicate id (sorted). */
export function readPredicateCatalog(spec: string): Record<string, Json> {
  const file = path.join(spec, "dist", "base.json");
  const predicates = loadJson(file).predicates;
  if (!predicates || typeof predicates !== "object" || !Object.keys(predicates).length) throw new Error(`${file} has no predicates object`);
  return Object.fromEntries(Object.keys(predicates).sort().map((id) => [id, predicates[id]]));
}

function attributeRecords(file: string, attributes: Json): AttributeRecord[] {
  const properties: Json = attributes.properties ?? {};
  const required = new Set<string>(attributes.required ?? []);
  return Object.entries(properties).map(([name, schema]) => {
    if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new Error(`Node schema ${file}: attribute '${name}' is not an object`);
    const s = schema as Json;
    let jsonType: string | undefined = s.type;
    if (jsonType === undefined && typeof s.const === "string") jsonType = "string";
    let datatype = jsonType ?? "string";
    if (jsonType === "string" && s.format === "date") datatype = "date";
    if (!DATATYPES.has(datatype)) throw new Error(`Node schema ${file}: attribute '${name}' has type '${jsonType}', which an attribute definition can't hold`);
    const enumValues = Array.isArray(s.enum) && s.enum.every((v: unknown) => typeof v === "string") ? (s.enum as string[]) : null;
    const allowed = enumValues ?? (typeof s.const === "string" ? [s.const as string] : null);
    // What the bundle's own fields already hold is left out of the schema: the type (or the date format
    // that made it a date), the description, and an enum or const read as allowed values.
    const rest: Json = { ...s };
    delete rest.type;
    delete rest.description;
    if (enumValues) delete rest.enum;
    if (typeof s.const === "string") delete rest.const;
    if (datatype === "date") delete rest.format;
    return { name, datatype, description: s.description ?? null, required: required.has(name), allowedValues: allowed, schema: Object.keys(rest).length ? rest : null };
  });
}

function schemaFiles(dir: string, suffix: string): string[] {
  if (!existsSync(dir)) throw new Error(`Spec schema directory not found: ${dir}`);
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .flatMap((d) =>
      readdirSync(path.join(dir, d.name))
        .filter((f) => f.endsWith(suffix))
        .sort()
        .map((f) => path.join(dir, d.name, f)),
    );
}

export function readNodes(spec: string): NodeRecord[] {
  return schemaFiles(path.join(spec, "schemas", "nodes"), ".node.schema.json").map((file) => {
    const data = loadJson(file);
    const props = data.properties;
    const specNodeId = props?.spec_node_id?.const;
    const layerId = props?.layer_id?.const;
    if (!specNodeId || !layerId || !data.title) throw new Error(`Node schema ${file} is missing spec_node_id, layer_id or title`);
    const evidence = data["x-dr-evidence"] ?? [];
    if (!Array.isArray(evidence) || !evidence.every((e: unknown) => typeof e === "string")) throw new Error(`Node schema ${file}: x-dr-evidence is not a string list`);
    const distinguish = data["x-dr-distinguish"] ?? {};
    if (!distinguish || typeof distinguish !== "object" || Array.isArray(distinguish) || !Object.values(distinguish).every((w) => typeof w === "string")) {
      throw new Error(`Node schema ${file}: x-dr-distinguish is not a map of node type id to text`);
    }
    if (data["x-dr-standard"] !== undefined && typeof data["x-dr-standard"] !== "string") throw new Error(`Node schema ${file}: x-dr-standard is not text`);
    return {
      specNodeId,
      layerId,
      title: data.title,
      description: data.description ?? null,
      attributes: attributeRecords(file, props.attributes ?? {}),
      standard: data["x-dr-standard"]?.trim() || null,
      evidence: (evidence as string[]).map((e) => e.trim()).filter(Boolean),
      distinguish: Object.entries(distinguish as Record<string, string>)
        .map(([id, when]) => ({ specNodeId: id, when: when.trim() }))
        .filter((d) => d.when),
    };
  });
}

export function readRelationships(spec: string): RelationshipRecord[] {
  return schemaFiles(path.join(spec, "schemas", "relationships"), ".relationship.schema.json").map((file) => {
    const data = loadJson(file);
    const props = data.properties;
    const evidence = data["x-dr-evidence"] ?? [];
    if (!Array.isArray(evidence) || !evidence.every((e: unknown) => typeof e === "string")) throw new Error(`Relationship schema ${file}: x-dr-evidence is not a string list`);
    const cardinality = props?.cardinality?.const ?? null;
    if (cardinality !== null && !(cardinality in CARDINALITIES)) throw new Error(`Relationship schema ${file}: cardinality '${cardinality}' is not one of ${Object.keys(CARDINALITIES).join(", ")}`);
    const source = props?.source_spec_node_id?.const;
    const destination = props?.destination_spec_node_id?.const;
    const predicate = props?.predicate?.const;
    if (!source || !destination || !predicate || !data.title) throw new Error(`Relationship schema ${file} is missing its source, destination, predicate or title`);
    return {
      sourceSpecNodeId: source,
      destinationSpecNodeId: destination,
      predicate,
      title: data.title,
      description: data.description ?? null,
      cardinality,
      strength: props?.strength?.const ?? null,
      evidence,
    };
  });
}

/** A cardinality as the structure fields of a relationship type (many-to-many when the schema gives none). */
export function cardinalityFields(cardinality: string | null) {
  return { ...CARDINALITIES[cardinality ?? "many-to-many"] };
}

const IDENTIFIER_MAX = 64;
const TRUNCATED = 59;

function strippedIdentifier(rel: RelationshipRecord): string {
  const type = (id: string) => id.slice(id.indexOf(".") + 1);
  return `${type(rel.sourceSpecNodeId)}_${rel.predicate.replace(/-/g, "_")}_${type(rel.destinationSpecNodeId)}`;
}

function hashedIdentifier(rel: RelationshipRecord): string {
  const digest = createHash("sha256").update(fullIdentifier(rel), "utf8").digest("hex").slice(0, 4);
  return `${strippedIdentifier(rel).slice(0, TRUNCATED)}_${digest}`;
}

/**
 * Each relationship's identifier as Context Studio's loader assigns it: the layer-stripped
 * `{source type}_{predicate}_{destination type}`, hashed (59 characters and 4 of a SHA-256) when
 * it is over 64 characters or two relationships strip to the same form. `held` lists the
 * identifiers another entity already holds (the classes', say), which force the hashed form too.
 */
export function relationshipIdentifiers(records: RelationshipRecord[], held: Set<string> = new Set()): Map<string, string> {
  const out = new Map<string, string>();
  for (const rel of records) {
    const stripped = strippedIdentifier(rel);
    out.set(fullIdentifier(rel), stripped.length <= IDENTIFIER_MAX ? stripped : hashedIdentifier(rel));
  }
  const byForm = new Map<string, RelationshipRecord[]>();
  for (const rel of records) {
    const form = out.get(fullIdentifier(rel))!;
    byForm.set(form, [...(byForm.get(form) ?? []), rel]);
  }
  for (const group of byForm.values()) if (group.length > 1) for (const rel of group) out.set(fullIdentifier(rel), hashedIdentifier(rel));
  for (const rel of records) {
    const id = fullIdentifier(rel);
    if (held.has(out.get(id)!)) {
      out.set(id, hashedIdentifier(rel));
      if (held.has(out.get(id)!)) throw new Error(`Relationship '${id}': its identifiers are both held by other entities`);
    }
  }
  const values = [...out.values()];
  if (new Set(values).size !== values.length) throw new Error("Relationship identifier compression produced duplicate identifiers");
  const tooLong = values.filter((v) => v.length > IDENTIFIER_MAX);
  if (tooLong.length) throw new Error(`Relationship identifiers exceed ${IDENTIFIER_MAX} characters: ${tooLong.join(", ")}`);
  return out;
}
