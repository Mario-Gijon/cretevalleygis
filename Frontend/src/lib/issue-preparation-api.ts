import { protectedFetch } from "../auth/protectedFetch.ts";
import type { DraftGeometry } from "./issue-drafts-api.ts";
import type { GeoJSONDrawingGeometry } from "./geometry-types.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const GEOMETRY_TYPES = new Set(["Polygon", "MultiPolygon"]);
const CELL_STATUSES = new Set(["available", "pending", "partial_data", "insufficient_data", "incompatible", "not_applicable"]);

export type IssuePreparationCriterion = {
  id: string;
  name: string;
  description: string;
  category: string;
  unit: string;
  dependencies: string[];
  method: string;
  definition_version: string;
  geometry_types: GeoJSONDrawingGeometry["type"][];
  preview_available: true;
  publication_available: boolean;
  product_id?: string;
  provider?: string;
  provider_product?: string;
  provider_version?: string;
  dataset_release?: string;
  source?: string;
  variable?: string;
  plane?: string;
  period?: string;
  extraction_method?: string;
  recommended_optimization?: string;
  eligibility_policy_id?: string;
  eligibility_policy?: {
    policy_id: string;
    policy_version: string;
    requires_analysis: boolean;
    requires_complete_valid_footprint: boolean;
    minimum_valid_samples: number;
    requires_directional_samples: boolean;
  };
  capability_reason?: string;
};

export type IssuePreparationCatalog = {
  schema_version: "issue-preparation-catalog-1.0.0";
  catalog_version: string;
  evaluation_policy_version: string;
  solar_catalog_version: string;
  categories: Array<{ id: string; name: string }>;
  criteria: IssuePreparationCriterion[];
};

export function createIssuePreparationIdentity(input: {
  draftId: string | null;
  draftVersion: number | null;
  alternatives: readonly unknown[];
  criteria: readonly string[];
  step: number;
}): string {
  return JSON.stringify(input);
}

export function isCurrentIssuePreparationIdentity(current: string, request: string): boolean {
  return current === request;
}

export type IssueCoverageCell = {
  criterion_id: string;
  unit: string;
  value: number | null;
  status: "available" | "pending" | "partial_data" | "insufficient_data" | "incompatible" | "not_applicable";
  definition_version?: string;
  eligibility_policy_id?: string;
  eligibility_policy_version?: string;
  product_id?: string | null;
  data_status?: string | null;
  reference_value?: number | null;
  evaluation_eligible?: boolean;
  evaluation_value?: number | null;
  evaluation_reason?: string | null;
  representativeness?: { state: string; sample_count?: number } | null;
  comparability?: { state: string; reason?: string | null; different_properties?: string[]; message?: string | null };
  individual_eligibility?: { state: "eligible" | "ineligible" | "informational"; reason: string | null };
  compatibility?: { state: "not_assessed" | "incomplete" | "compatible" | "incompatible"; sha256: string | null; reason?: string | null };
  quality?: {
    coverage?: { raster_extent_percent: number; valid_surface_percent: number; valid_within_extent_percent: number };
    counts?: { valid_cell_count: number; intersected_unique_cell_count?: number; candidate_cell_count?: number; nodata_cell_count?: number };
    representativeness?: { state: string; warnings?: string[] };
    warnings?: string[];
    effective_valid_coverage_percent?: number | null;
    valid_coverage_percent?: number | null;
    center_sample_surface_estimate_percent?: number | null;
    valid_pixel_count?: number;
    nodata?: number | null;
    coverage_state?: string;
    coverage_method?: string;
    resolution_m?: { x: number; y: number };
    source?: string | null;
    source_version?: string | null;
    source_date?: string | null;
    source_reference_period?: string | null;
    comparability?: { status: string; different_properties?: string[] };
  } | null;
  provenance?: Record<string, unknown>;
};

export type IssueSolarCompatibility = {
  state: "incomplete" | "compatible" | "incompatible";
  reason: string | null;
  evaluation_eligible: boolean;
  compatibility_sha256: string | null;
  alternative_count: number;
  snapshot_count: number;
  individual_available_count: number;
  individual_eligible_count: number;
  evaluation_eligible_count: number;
  partial_count: number;
  insufficient_data_count: number;
  pending_count: number;
  incompatible_count: number;
};

export type IssueCoverage = {
  schema_version: "issue-preparation-preview-1.1.0";
  preparation_format_version: "issue-preparation-sha256-v2";
  preparation_fingerprint: string;
  solar_publication_eligibility: {
    state: "not_requested" | "eligible" | "blocked";
    eligible: boolean;
    reasons: Array<{ criterion_id?: string; geometry_id?: string; reason: string }>;
  };
  objective_publication_eligibility: {
    state: "not_requested" | "eligible" | "blocked";
    eligible: boolean;
    reasons: Array<{ criterion_id?: string; geometry_id?: string; reason: string; message?: string | null }>;
  };
  objective_policy_version: string;
  catalog_version: string;
  solar_catalog_version: string | null;
  criteria: string[];
  compatibility: Record<string, IssueSolarCompatibility>;
  alternatives: Array<Pick<DraftGeometry, "projectId" | "geometryId"> & {
    geometryRevision: number;
    cells: IssueCoverageCell[];
  }>;
};

export function hasIncompatibleIssueCells(coverage: IssueCoverage | null | undefined, criterionIds?: readonly string[]): boolean {
  const selected = criterionIds ? new Set(criterionIds) : null;
  return Boolean(coverage?.alternatives.some((alternative) =>
    alternative.cells.some((cell) => (!selected || selected.has(cell.criterion_id))
      && (cell.status === "incompatible" || cell.evaluation_eligible !== true))));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new Error(message);
}

function finiteOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isFinite(value));
}

function boundedPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100;
}

function nonnegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function parseCatalog(value: unknown): IssuePreparationCatalog {
  if (!isRecord(value) || value.schema_version !== "issue-preparation-catalog-1.0.0"
    || typeof value.catalog_version !== "string" || typeof value.solar_catalog_version !== "string"
    || typeof value.evaluation_policy_version !== "string"
    || !Array.isArray(value.categories) || !Array.isArray(value.criteria)) {
    fail("El catálogo de preparación GIS tiene un contrato inválido.");
  }
  const categories = value.categories.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || typeof item.name !== "string") fail("Categoría de criterios inválida.");
    return { id: item.id, name: item.name };
  });
  const categoryIds = categories.map(({ id }) => id);
  if (new Set(categoryIds).size !== categoryIds.length
    || categoryIds.join(",") !== "geometry,elevation,slope,aspect,solar"
    || categories.map(({ name }) => name).join("|") !== "Geometría|Elevación|Pendientes|Orientación de laderas|Energía solar") {
    fail("El catálogo no contiene las categorías esperadas de preparación.");
  }
  const criteria = value.criteria.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || typeof item.name !== "string"
      || typeof item.description !== "string" || typeof item.category !== "string" || !categoryIds.includes(item.category)
      || typeof item.unit !== "string" || !Array.isArray(item.dependencies) || !item.dependencies.every((entry) => typeof entry === "string")
      || typeof item.method !== "string" || typeof item.definition_version !== "string"
      || !Array.isArray(item.geometry_types) || !item.geometry_types.every((entry) => typeof entry === "string" && GEOMETRY_TYPES.has(entry))
      || item.preview_available !== true || typeof item.publication_available !== "boolean") {
      fail("Definición de criterio de preparación inválida.");
    }
    const criterion: IssuePreparationCriterion = {
      id: item.id, name: item.name, description: item.description, category: item.category,
      unit: item.unit, dependencies: item.dependencies, method: item.method,
      definition_version: item.definition_version, geometry_types: item.geometry_types,
      preview_available: true, publication_available: item.publication_available,
    };
    if (item.category === "solar") {
      const solarFields = ["product_id", "provider", "provider_product", "provider_version", "dataset_release", "source", "variable", "plane", "period", "extraction_method", "recommended_optimization", "eligibility_policy_id"] as const;
      if (item.publication_available !== true || solarFields.some((key) => typeof item[key] !== "string")
        || !item.geometry_types.every((entry) => entry === "Polygon" || entry === "MultiPolygon")
        || item.unit !== "kWh/m²/year" || item.period !== "2014-2024"
        || item.extraction_method !== "result.statistics.weighted_mean" || item.recommended_optimization !== "maximize") {
        fail("La definición solar no cumple el contrato de preview-only.");
      }
      Object.assign(criterion, Object.fromEntries(solarFields.map((key) => [key, item[key]])));
      if (typeof item.capability_reason === "string") criterion.capability_reason = item.capability_reason;
    } else {
      const policy = item.eligibility_policy;
      if (!isRecord(policy) || typeof policy.policy_id !== "string"
        || policy.policy_version !== value.evaluation_policy_version
        || typeof policy.requires_analysis !== "boolean"
        || typeof policy.requires_complete_valid_footprint !== "boolean"
        || !nonnegativeInteger(policy.minimum_valid_samples)
        || typeof policy.requires_directional_samples !== "boolean") {
        fail("La política de elegibilidad del criterio es inválida.");
      }
      criterion.eligibility_policy = policy as IssuePreparationCriterion["eligibility_policy"];
    }
    return criterion;
  });
  if (new Set(criteria.map(({ id }) => id)).size !== criteria.length) fail("El catálogo contiene IDs de criterio duplicados.");
  const solar = criteria.filter(({ category }) => category === "solar");
  const objective = criteria.filter(({ category }) => category !== "solar");
  if (solar.length !== 4 || objective.length !== 21 || new Set(solar.map(({ product_id }) => product_id)).size !== 4) {
    fail("El catálogo solar debe contener los cuatro productos aprobados y únicos.");
  }
  return {
    schema_version: "issue-preparation-catalog-1.0.0", catalog_version: value.catalog_version,
    evaluation_policy_version: value.evaluation_policy_version,
    solar_catalog_version: value.solar_catalog_version, categories, criteria,
  };
}

export function isSolarIssueCriterion(
  criterion: IssuePreparationCriterion | undefined,
): criterion is IssuePreparationCriterion & { category: "solar" } {
  return criterion?.category === "solar";
}

export async function getIssuePreparationCatalog(signal: AbortSignal): Promise<IssuePreparationCatalog> {
  const response = await protectedFetch("/api/issue-preparation/catalog", { signal });
  const result = await response.json().catch(() => null) as unknown;
  if (!response.ok) throw new Error("No se pudo consultar el catálogo de preparación.");
  return parseCatalog(result);
}

function parseSolarCell(cell: Record<string, unknown>, criterion: IssuePreparationCriterion): IssueCoverageCell {
  if (cell.definition_version !== criterion.definition_version || cell.eligibility_policy_id !== criterion.eligibility_policy_id
    || cell.product_id !== criterion.product_id || cell.unit !== criterion.unit || !CELL_STATUSES.has(String(cell.status))
    || !(cell.data_status === null || ["available", "partial_data", "no_data"].includes(String(cell.data_status)))
    || !finiteOrNull(cell.reference_value) || cell.value !== cell.reference_value
    || typeof cell.evaluation_eligible !== "boolean" || !finiteOrNull(cell.evaluation_value)
    || !isRecord(cell.individual_eligibility) || !["eligible", "ineligible", "informational"].includes(String(cell.individual_eligibility.state))
    || !(cell.individual_eligibility.reason === null || typeof cell.individual_eligibility.reason === "string")
    || !isRecord(cell.compatibility) || !["not_assessed", "incomplete", "compatible", "incompatible"].includes(String(cell.compatibility.state))
    || !(cell.compatibility.sha256 === null || (typeof cell.compatibility.sha256 === "string" && SHA_RE.test(cell.compatibility.sha256)))) {
    fail("Una celda solar del preview no cumple el contrato de elegibilidad.");
  }
  if (cell.evaluation_eligible) {
    if (cell.evaluation_value === null || cell.reference_value === null || cell.status !== "available"
      || cell.evaluation_value !== cell.reference_value || cell.individual_eligibility.state !== "eligible" || cell.compatibility.state !== "compatible") {
      fail("El preview marca como evaluable una celda solar sin compatibilidad completa.");
    }
  } else if (cell.evaluation_value !== null) {
    fail("El preview solar expone un valor evaluable cuando la elegibilidad está bloqueada.");
  }
  if (cell.quality !== null) {
    const quality = cell.quality;
    if (!isRecord(quality) || !isRecord(quality.coverage) || !isRecord(quality.counts) || !isRecord(quality.representativeness)
      || !boundedPercent(quality.coverage.raster_extent_percent) || !boundedPercent(quality.coverage.valid_surface_percent)
      || !boundedPercent(quality.coverage.valid_within_extent_percent) || !nonnegativeInteger(quality.counts.valid_cell_count)
      || !["none", "single_cell", "multiple_cells"].includes(String(quality.representativeness.state))
      || !Array.isArray(quality.warnings) || !quality.warnings.every((warning) => typeof warning === "string")
      || !Array.isArray(quality.representativeness.warnings) || !quality.representativeness.warnings.every((warning) => typeof warning === "string")) {
      fail("La cobertura o representatividad solar no es válida.");
    }
  }
  if (!isRecord(cell.provenance) || !Number.isSafeInteger(cell.provenance.geometry_revision) || Number(cell.provenance.geometry_revision) < 1
    || !(cell.provenance.solar_snapshot_id === null || (typeof cell.provenance.solar_snapshot_id === "string" && UUID_RE.test(cell.provenance.solar_snapshot_id)))
    || !(cell.provenance.solar_execution_fingerprint === null || (typeof cell.provenance.solar_execution_fingerprint === "string" && SHA_RE.test(cell.provenance.solar_execution_fingerprint)))
    || !(cell.provenance.solar_content_fingerprint === null || (typeof cell.provenance.solar_content_fingerprint === "string" && SHA_RE.test(cell.provenance.solar_content_fingerprint)))) {
    fail("La procedencia solar del preview es inválida.");
  }
  for (const key of ["algorithm_version", "source", "plane", "period", "calculated_at", "saved_at"] as const) {
    if (!(cell.provenance[key] === null || typeof cell.provenance[key] === "string")) fail("La procedencia solar del preview es inválida.");
  }
  return cell as unknown as IssueCoverageCell;
}

export function parseIssuePreparationPreview(
  value: unknown, alternatives: DraftGeometry[], criteria: string[], catalog: IssuePreparationCatalog,
): IssueCoverage {
  if (!isRecord(value) || value.schema_version !== "issue-preparation-preview-1.1.0"
    || value.preparation_format_version !== "issue-preparation-sha256-v2"
    || typeof value.preparation_fingerprint !== "string" || !SHA_RE.test(value.preparation_fingerprint)
    || value.objective_policy_version !== catalog.evaluation_policy_version
    || value.catalog_version !== catalog.catalog_version || !Array.isArray(value.criteria) || !Array.isArray(value.alternatives)
    || !isRecord(value.compatibility) || !isRecord(value.solar_publication_eligibility)
    || !isRecord(value.objective_publication_eligibility)) fail("El preview de preparación GIS tiene un contrato inválido.");
  const compatibilityValue = value.compatibility;
  const solarEligibility = value.solar_publication_eligibility;
  if (!(["not_requested", "eligible", "blocked"].includes(String(solarEligibility.state)))
    || typeof solarEligibility.eligible !== "boolean" || !Array.isArray(solarEligibility.reasons)
    || !solarEligibility.reasons.every((reason) => isRecord(reason) && typeof reason.reason === "string")) {
    fail("La elegibilidad de publicación solar no es válida.");
  }
  const objectiveEligibility = value.objective_publication_eligibility;
  if (!( ["not_requested", "eligible", "blocked"].includes(String(objectiveEligibility.state)) )
    || typeof objectiveEligibility.eligible !== "boolean" || !Array.isArray(objectiveEligibility.reasons)
    || !objectiveEligibility.reasons.every((reason) => isRecord(reason) && typeof reason.reason === "string")) {
    fail("La elegibilidad de los criterios geométricos y topográficos no es válida.");
  }
  if (value.criteria.length !== criteria.length || value.criteria.some((id, index) => id !== criteria[index])) fail("El preview no corresponde a los criterios solicitados.");
  if (value.alternatives.length !== alternatives.length) fail("El preview no corresponde a las alternativas solicitadas.");
  const requested = new Map(alternatives.map((item) => [`${item.projectId}:${item.geometryId}`, item]));
  const seenAlternatives = new Set<string>();
  const solarCriteria = criteria.map((id) => catalog.criteria.find((criterion) => criterion.id === id)).filter(isSolarIssueCriterion);
  const compatIds = Object.keys(compatibilityValue);
  if (compatIds.length !== solarCriteria.length || solarCriteria.some(({ id }) => !Object.hasOwn(compatibilityValue, id))) {
    fail("La compatibilidad agregada no corresponde a los criterios solares solicitados.");
  }
  const compatibility: Record<string, IssueSolarCompatibility> = {};
  for (const criterion of solarCriteria) {
    const item = compatibilityValue[criterion.id];
    if (!isRecord(item) || !["incomplete", "compatible", "incompatible"].includes(String(item.state))
      || !(item.reason === null || typeof item.reason === "string") || typeof item.evaluation_eligible !== "boolean"
      || !(item.compatibility_sha256 === null || (typeof item.compatibility_sha256 === "string" && SHA_RE.test(item.compatibility_sha256)))
      || ![item.alternative_count, item.snapshot_count, item.individual_available_count, item.individual_eligible_count,
        item.evaluation_eligible_count, item.partial_count, item.insufficient_data_count, item.pending_count, item.incompatible_count].every(nonnegativeInteger)
      || item.alternative_count !== alternatives.length
      || (item.evaluation_eligible && item.state !== "compatible")) fail("La compatibilidad solar agregada es inválida.");
    compatibility[criterion.id] = item as unknown as IssueSolarCompatibility;
  }
  const parsedAlternatives = value.alternatives.map((item) => {
    if (!isRecord(item) || typeof item.projectId !== "string" || !UUID_RE.test(item.projectId)
      || typeof item.geometryId !== "string" || !UUID_RE.test(item.geometryId)
      || typeof item.geometryRevision !== "number" || !Number.isSafeInteger(item.geometryRevision)
      || item.geometryRevision < 1 || !Array.isArray(item.cells)) fail("Alternativa de preview inválida.");
    const key = `${item.projectId}:${item.geometryId}`;
    const expected = requested.get(key);
    if (!expected || seenAlternatives.has(key)) fail("El preview incluye una alternativa distinta o duplicada.");
    seenAlternatives.add(key);
    if (item.cells.length !== criteria.length) fail("La matriz no contiene las celdas solicitadas.");
    const cells = item.cells.map((raw, index) => {
      const id = criteria[index];
      const criterion = catalog.criteria.find((candidate) => candidate.id === id);
      if (!criterion || !isRecord(raw) || raw.criterion_id !== id || raw.unit !== criterion.unit || !CELL_STATUSES.has(String(raw.status))) {
        fail("Una celda de preview no corresponde al catálogo solicitado.");
      }
      if (isSolarIssueCriterion(criterion)) {
        const solarCell = parseSolarCell(raw, criterion);
        if (solarCell.compatibility?.state !== compatibility[id].state) fail("La celda solar no coincide con la compatibilidad global.");
        if (solarCell.provenance?.geometry_revision !== item.geometryRevision) fail("La revisión solar no coincide con la alternativa del preview.");
        return solarCell;
      }
      const policy = criterion.eligibility_policy;
      if (!policy || raw.eligibility_policy_id !== policy.policy_id
        || raw.eligibility_policy_version !== policy.policy_version
        || raw.reference_value !== raw.value || !finiteOrNull(raw.value)
        || !finiteOrNull(raw.evaluation_value) || typeof raw.evaluation_eligible !== "boolean"
        || !(raw.evaluation_reason === null || typeof raw.evaluation_reason === "string")
        || !(raw.data_status === null || typeof raw.data_status === "string")
        || !isRecord(raw.comparability) || !["comparable", "incompatible", "not_assessed"].includes(String(raw.comparability.state))
        || (raw.evaluation_eligible === true && (raw.status !== "available" || raw.data_status !== "available"
          || raw.comparability.state !== "comparable" || raw.evaluation_value !== raw.reference_value))
        || (raw.evaluation_eligible === false && raw.evaluation_value !== null)) {
        fail("La elegibilidad objetiva no coincide con la política GIS publicada.");
      }
      return raw as unknown as IssueCoverageCell;
    });
    return { projectId: item.projectId, geometryId: item.geometryId, geometryRevision: item.geometryRevision, cells };
  });
  for (const criterion of solarCriteria) {
    const cells = parsedAlternatives.map(({ cells: matrix }) => matrix.find((cell) => cell.criterion_id === criterion.id)!);
    const global = compatibility[criterion.id];
    const individualAvailable = cells.filter((cell) => cell.status === "available").length;
    const individualEligible = cells.filter((cell) => cell.individual_eligibility?.state === "eligible").length;
    const evaluationEligible = cells.filter((cell) => cell.evaluation_eligible === true).length;
    const partial = cells.filter((cell) => cell.status === "partial_data").length;
    const insufficient = cells.filter((cell) => cell.status === "insufficient_data").length;
    const pending = cells.filter((cell) => cell.status === "pending").length;
    const incompatible = cells.filter((cell) => cell.status === "incompatible").length;
    const snapshots = cells.filter((cell) => cell.provenance?.solar_snapshot_id !== null).length;
    if (global.individual_available_count !== individualAvailable || global.individual_eligible_count !== individualEligible
      || global.evaluation_eligible_count !== evaluationEligible || global.partial_count !== partial
      || global.insufficient_data_count !== insufficient
      || global.pending_count !== pending || global.incompatible_count !== incompatible || global.snapshot_count !== snapshots
      || global.evaluation_eligible !== (evaluationEligible === cells.length)) {
      fail("Los conteos agregados no coinciden con las celdas del preview.");
    }
  }
  const hasSolar = solarCriteria.length > 0;
  const solarEligibilityConsistent = !hasSolar
    ? solarEligibility.state === "not_requested" && solarEligibility.eligible === true
    : solarEligibility.state === "eligible" && solarEligibility.eligible === true && solarEligibility.reasons.length === 0
      || solarEligibility.state === "blocked" && solarEligibility.eligible === false;
  const objectiveCriteria = criteria.map((id) => catalog.criteria.find((criterion) => criterion.id === id))
    .filter((criterion): criterion is IssuePreparationCriterion => Boolean(criterion) && !isSolarIssueCriterion(criterion));
  const objectiveCells = parsedAlternatives.flatMap(({ cells }) => cells.filter((cell) => objectiveCriteria.some(({ id }) => id === cell.criterion_id)));
  const objectiveEligible = objectiveCells.length === 0 || objectiveCells.every((cell) => cell.evaluation_eligible === true);
  const objectiveEligibilityConsistent = objectiveCells.length === 0
    ? objectiveEligibility.state === "not_requested" && objectiveEligibility.eligible === true
    : objectiveEligibility.eligible === objectiveEligible
      && (objectiveEligibility.state === "eligible") === objectiveEligible;
  if ((hasSolar && value.solar_catalog_version !== catalog.solar_catalog_version)
    || (!hasSolar && value.solar_catalog_version !== null)
    || !solarEligibilityConsistent || !objectiveEligibilityConsistent) fail("Las versiones de política del preview no corresponden a la selección.");
  return {
    schema_version: "issue-preparation-preview-1.1.0", catalog_version: value.catalog_version,
    preparation_format_version: "issue-preparation-sha256-v2",
    preparation_fingerprint: value.preparation_fingerprint,
    solar_publication_eligibility: solarEligibility as IssueCoverage["solar_publication_eligibility"],
    objective_publication_eligibility: objectiveEligibility as IssueCoverage["objective_publication_eligibility"],
    objective_policy_version: value.objective_policy_version as string,
    solar_catalog_version: hasSolar ? value.solar_catalog_version as string : null,
    criteria: [...criteria], compatibility, alternatives: parsedAlternatives,
  };
}

export async function previewIssuePreparation(
  alternatives: DraftGeometry[], criteria: string[], catalog: IssuePreparationCatalog, signal: AbortSignal,
): Promise<IssueCoverage> {
  if (!alternatives.length || alternatives.length > 200 || !criteria.length || criteria.length > 100
    || alternatives.length * criteria.length > 20_000 || new Set(criteria).size !== criteria.length
    || new Set(alternatives.map(({ projectId, geometryId }) => `${projectId}:${geometryId}`)).size !== alternatives.length
    || criteria.some((id) => !catalog.criteria.some((criterion) => criterion.id === id && criterion.preview_available))) {
    fail("La selección supera los límites o contiene criterios/alternativas duplicados o desconocidos.");
  }
  const response = await protectedFetch("/api/issue-preparation/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      alternatives: alternatives.map(({ projectId, geometryId, version }) => ({ projectId, geometryId, version })),
      criteria,
    }),
    signal,
  });
  const result = await response.json().catch(() => null) as unknown;
  if (!response.ok) {
    const message = response.status === 412 ? "Cambió una geometría. Recupera el borrador y revisa la selección."
      : response.status === 404 ? "Una de las geometrías seleccionadas ya no está disponible."
        : "No se pudo consultar la cobertura de los criterios.";
    throw new Error(message);
  }
  return parseIssuePreparationPreview(result, alternatives, criteria, catalog);
}
