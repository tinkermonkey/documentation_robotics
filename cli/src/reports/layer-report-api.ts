/**
 * The structured layer report the server API serves (#1853) to the viewer's layer page (#1843).
 *
 * One source for both outputs: the markdown layer report is built from ModelReportDataCollector
 * (statistics, upstream and downstream layers, intra- and inter-layer relationships), and the
 * analysis the `dr report` command prints (relationship classification, quality, data-model notes)
 * from ReportDataModel. This module reads both and cuts them to one layer; it does not compute
 * anything of its own beyond that scoping.
 *
 * Element ids in the result are the model's element paths (`layer.type.name`), the ids the viewer
 * navigates by, so every relationship endpoint and orphan is a link target.
 */

import type { Model } from '../core/model.js';
import { getLayerOrder, type CanonicalLayerName } from '../core/layers.js';
import {
  ReportDataModel,
  type CircularPath,
  type ClassifiedRelationship,
  type DataModelEntity,
  type DataModelInsights,
} from '../core/report-data-model.js';
import { ModelReportDataCollector, type ModelLayerStatistics } from './model-report-data.js';

/** Default and largest page of a long list. */
export const LAYER_REPORT_DEFAULT_LIMIT = 100;
export const LAYER_REPORT_MAX_LIMIT = 1000;

/** A page of a long list, with its true total. */
export interface ReportPage {
  total: number;
  offset: number;
  limit: number;
  /** Where the next page starts, or null on the last page. */
  nextOffset: number | null;
}

/** The data-model layer's notes; the entity list is a page, every count is over all entities. */
export interface LayerReportDataModel extends Omit<DataModelInsights, 'entities'> {
  entities: DataModelEntity[];
  entitiesPage: ReportPage;
}

export interface LayerReport {
  layer: CanonicalLayerName;
  layerNumber: number;
  generatedAt: string;
  statistics: ModelLayerStatistics;
  upstreamLayers: CanonicalLayerName[];
  downstreamLayers: CanonicalLayerName[];
  relationships: {
    /** Relationships with this layer at either end (the true total, whatever the page). */
    total: number;
    intraLayerCount: number;
    interLayerCount: number;
    byCategory: Record<string, number>;
    byPredicate: Record<string, number>;
    /** Circular dependencies that pass through this layer's elements. */
    circularDependencies: CircularPath[];
    items: ClassifiedRelationship[];
    page: ReportPage;
  };
  quality: {
    elementCount: number;
    documentedElements: number;
    /** Percent (0-100) of this layer's elements with a description. */
    documentationCoverage: number;
    /** This layer's elements with no relationship at either end. */
    orphanedElements: string[];
    unknownPredicateCount: number;
    /** Percent (0-100) of this layer's relationships whose predicate is in the catalog. */
    specCompliance: number;
    /** Percent (0-100) of this layer's relationships with an ArchiMate alignment. */
    archimateCompliance: number;
  };
  /** Present for the data-model layer only. */
  dataModel: LayerReportDataModel | null;
}

export interface LayerReportOptions {
  /** Relationships page (default 100, at most 1000). */
  limit?: number;
  offset?: number;
  /** Data-model entities page. */
  entityLimit?: number;
  entityOffset?: number;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return LAYER_REPORT_DEFAULT_LIMIT;
  return Math.max(1, Math.min(LAYER_REPORT_MAX_LIMIT, Math.floor(limit)));
}

function pageOf(total: number, offset: number, limit: number): ReportPage {
  const next = offset + limit;
  return { total, offset, limit, nextOffset: next < total ? next : null };
}

const percent = (part: number, whole: number): number => (whole === 0 ? 100 : Math.round((part / whole) * 100));

/** Build one layer's report from the live model. */
export async function buildLayerReport(
  model: Model,
  layerName: CanonicalLayerName,
  options: LayerReportOptions = {}
): Promise<LayerReport> {
  const layerData = new ModelReportDataCollector().collectLayerData(model, layerName);
  const analysis = new ReportDataModel(model);
  const [allRelationships, stats] = await Promise.all([
    analysis.getRelationshipAnalysis(),
    analysis.getStatistics(),
  ]);

  const prefix = `${layerName}.`;
  const inLayer = (id: string): boolean => id.startsWith(prefix);

  const scoped = allRelationships.classified
    .filter((r) => r.sourceLayer === layerName || r.targetLayer === layerName)
    .sort((a, b) => a.id.localeCompare(b.id));

  const byCategory: Record<string, number> = {};
  const byPredicate: Record<string, number> = {};
  for (const rel of scoped) {
    byCategory[rel.category] = (byCategory[rel.category] ?? 0) + 1;
    byPredicate[rel.predicate] = (byPredicate[rel.predicate] ?? 0) + 1;
  }
  const intraLayerCount = scoped.filter((r) => !r.isCrossLayer).length;

  const limit = clampLimit(options.limit);
  const offset = Math.max(0, Math.floor(options.offset ?? 0));

  const documentedElements = layerData.elements.filter((e) => e.description && e.description.trim().length > 0).length;
  const specCompliant = scoped.filter((r) => r.isSpecCompliant).length;
  const archimateAligned = scoped.filter((r) => r.archimateAlignment).length;

  let dataModel: LayerReportDataModel | null = null;
  if (layerName === 'data-model') {
    const insights = await analysis.getDataModelInsights();
    const entityLimit = clampLimit(options.entityLimit);
    const entityOffset = Math.max(0, Math.floor(options.entityOffset ?? 0));
    dataModel = {
      ...insights,
      entities: insights.entities.slice(entityOffset, entityOffset + entityLimit),
      entitiesPage: pageOf(insights.entities.length, entityOffset, entityLimit),
    };
  }

  return {
    layer: layerName,
    layerNumber: getLayerOrder(layerName),
    generatedAt: new Date().toISOString(),
    statistics: layerData.statistics,
    upstreamLayers: layerData.upstreamLayers,
    downstreamLayers: layerData.downstreamLayers,
    relationships: {
      total: scoped.length,
      intraLayerCount,
      interLayerCount: scoped.length - intraLayerCount,
      byCategory,
      byPredicate,
      circularDependencies: allRelationships.circularDependencies.filter((c) => c.elements.some(inLayer)),
      items: scoped.slice(offset, offset + limit),
      page: pageOf(scoped.length, offset, limit),
    },
    quality: {
      elementCount: layerData.elements.length,
      documentedElements,
      documentationCoverage: percent(documentedElements, layerData.elements.length),
      orphanedElements: stats.orphanedElements.filter(inLayer).sort(),
      unknownPredicateCount: scoped.length - specCompliant,
      specCompliance: percent(specCompliant, scoped.length),
      archimateCompliance: percent(archimateAligned, scoped.length),
    },
    dataModel,
  };
}
