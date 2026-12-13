import { protectedFetch } from "../auth/protectedFetch.ts";
import type { GeoJSONDrawingGeometry } from "./geometry-types.js";
import { validateGeoJSONGeometry } from "./projects-api.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const MAX_GEOMETRY_BYTES = 512 * 1024;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES = 6 * 1024 * 1024;
const MAX_REQUEST_BYTES = 8 * 1024 * 1024;
export const OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS = 20_000;

export type ObjectiveCatalogCategory = { id: string; name: string };
export type ObjectiveCatalogCriterion = {
  id: string;
  name: string;
  description: string;
  category: string;
  unit: string;
  dependencies: string[];
  method: string;
  definition_version: string;
  geometry_types?: GeoJSONDrawingGeometry["type"][];
};
export type ObjectiveCriteriaCatalog = {
  catalog_version: string;
  categories: ObjectiveCatalogCategory[];
  criteria: ObjectiveCatalogCriterion[];
};

export type ObjectiveComparisonSelection = {
  alternatives: Array<{
    geometry_id: string;
    geometry_revision: number;
    analysis_id: string | null;
  }>;
  criteria: string[];
};

export type ObjectiveComparisonRequest = {
  alternatives: Array<{
    geometry_id: string;
    geometry_revision: number;
    analysis_id?: string;
    /** Explicitly prevents legacy server auto-selection when no UUID is chosen. */
    analysis_selection?: "none";
  }>;
  criteria: string[];
  expected_content_fingerprint?: string;
};

export type ObjectiveComparisonCell = {
  criterion_id: string;
  definition_version: string;
  value: number | null;
  unit: string;
  status: "available" | "partial_data" | "pending" | "incompatible" | "insufficient_data" | "invalidated" | "running" | "error";
  data_status?: "available" | "partial_data" | "coverage_unverified" | "pending" | "incompatible" | "insufficient_data" | "not_applicable" | null;
  evaluation_eligible?: boolean;
  evaluation_reason?: string | null;
  quality: Record<string, unknown> | null;
  provenance: Record<string, unknown>;
};

export type ObjectiveComparisonAlternative = {
  geometry_id: string;
  geometry_revision: number;
  name: string;
  geometry_type: "Polygon" | "MultiPolygon";
  geometry_fingerprint: string;
  geometry_snapshot: GeoJSONDrawingGeometry;
  analysis_id: string | null;
  analysis_result_fingerprint: string | null;
  cells: ObjectiveComparisonCell[];
};

export type ObjectiveComparisonValidity = {
  state: "current" | "pending" | "invalidated" | "incompatible";
  catalog_compatible: boolean;
  geometries?: Record<string, { state: "current" | "missing" | "revision_changed"; stored_revision: number; current_revision: number | null }>;
  analyses?: Record<string, { state: "compatible" | "incompatible" | "missing"; geometry_id: string | null; geometry_revision: number | null }>;
  criteria?: Record<string, { state: "current" | "incompatible"; stored_definition_version: string; current_definition_version: string | null }>;
  cells?: Array<{ geometry_id: string; criterion_id: string; state: "current" | "pending" | "invalidated" | "incompatible"; stored_status: string }>;
};

export type ObjectiveComparison = {
  schema_version: string;
  catalog_version: string;
  project_id: string;
  selection: ObjectiveComparisonSelection;
  alternatives: ObjectiveComparisonAlternative[];
  content_fingerprint: string;
  id?: string;
  version?: number;
  created_at?: string;
  updated_at?: string;
  created?: boolean;
  validity?: ObjectiveComparisonValidity;
};

export type SavedObjectiveComparison = ObjectiveComparison & {
  id: string;
  version: number;
  created_at: string;
  updated_at: string;
  validity: ObjectiveComparisonValidity;
  etag: string;
};

export type ObjectiveComparisonPublicationSummary = {
  id: string;
  created_at: string;
  content_fingerprint: string;
  publication_schema_version: string;
  source: {
    project_id: string;
    comparison_id: string;
    comparison_version: number;
    comparison_fingerprint: string;
    comparison_schema_version: string;
    catalog_version: string;
    comparison_created_at: string;
    comparison_updated_at: string;
  };
  completeness: {
    alternative_count: number;
    criterion_count: number;
    cell_count: number;
    null_value_count: number;
    partial_value_count?: number;
    analysis_count: number;
    analysis_results_available: number;
    analysis_results_unavailable: number;
    partial: boolean;
  };
};

export type ObjectiveComparisonPublication = ObjectiveComparisonPublicationSummary & {
  criteria: Array<ObjectiveCatalogCriterion & { definition_available?: boolean }>;
  comparison: ObjectiveComparison;
  analyses: Array<Record<string, unknown>>;
  freshness_at_publication: {
    geometries: Array<Record<string, unknown>>;
    analyses: Array<Record<string, unknown>>;
  };
};

export class ObjectiveComparisonApiError extends Error {
  readonly status: number | null;
  readonly code: string;
  readonly outcomeUncertain: boolean;
  readonly responsePreview?: unknown;

  constructor(
    message: string,
    status: number | null,
    code: string,
    outcomeUncertain = false,
    responsePreview?: unknown,
  ) {
    super(message);
    this.name = "ObjectiveComparisonApiError";
    this.status = status;
    this.code = code;
    this.outcomeUncertain = outcomeUncertain;
    this.responsePreview = responsePreview;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new ObjectiveComparisonApiError(message, 502, "invalid_response");
}

function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !UUID_RE.test(value)) fail(`${label} no contiene un UUID válido.`);
}

function assertSha(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || !SHA_RE.test(value)) fail(`${label} no contiene una huella SHA-256 válida.`);
}

function assertRevision(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < 1) fail(`${label} no contiene una revisión válida.`);
}

function parseCatalog(value: unknown): ObjectiveCriteriaCatalog {
  if (!isRecord(value) || typeof value.catalog_version !== "string" || !value.catalog_version.trim()
    || !Array.isArray(value.categories) || !Array.isArray(value.criteria)) fail("El catálogo backend está incompleto.");
  const categories = value.categories.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || typeof item.name !== "string" || !item.name.trim()) fail("El catálogo contiene una categoría no válida.");
    return { id: item.id, name: item.name };
  });
  const categoryIds = new Set(categories.map((item) => item.id));
  if (categoryIds.size !== categories.length) fail("El catálogo contiene categorías duplicadas.");
  const criteria = value.criteria.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || typeof item.name !== "string" || !item.name.trim()
      || typeof item.description !== "string" || !categoryIds.has(String(item.category))
      || typeof item.unit !== "string" || !item.unit.trim() || typeof item.method !== "string" || !item.method.trim()
      || typeof item.definition_version !== "string" || !item.definition_version.trim()
      || !Array.isArray(item.dependencies) || !item.dependencies.every((dependency) => typeof dependency === "string")) {
      fail("El catálogo contiene un criterio incompleto.");
    }
    return item as unknown as ObjectiveCatalogCriterion;
  });
  if (new Set(criteria.map((item) => item.id)).size !== criteria.length) fail("El catálogo contiene identificadores duplicados.");
  return { catalog_version: value.catalog_version, categories, criteria };
}

function parseQuality(value: unknown): Record<string, unknown> | null {
  if (value === null) return null;
  if (!isRecord(value)) fail("Una celda contiene calidad no válida.");
  for (const key of ["valid_coverage_percent", "valid_pixel_count", "included_pixel_count", "valid_surface_area_m2", "denominator_pixel_count"]) {
    const field = value[key];
    if (field !== undefined && field !== null && (typeof field !== "number" || !Number.isFinite(field))) fail("Una celda contiene una métrica de calidad no finita.");
  }
  const resolution = value.resolution_m;
  if (resolution !== undefined && resolution !== null && !(
    (typeof resolution === "number" && Number.isFinite(resolution))
    || (isRecord(resolution) && [resolution.x, resolution.y].every((axis) => typeof axis === "number" && Number.isFinite(axis)))
  )) fail("Una celda contiene una resolución no válida.");
  if (value.crs !== undefined && value.crs !== null && typeof value.crs !== "string") fail("Una celda contiene un CRS no válido.");
  if (value.source !== undefined && value.source !== null && typeof value.source !== "string") fail("Una celda contiene una fuente no válida.");
  if (value.warnings !== undefined && (!Array.isArray(value.warnings) || !value.warnings.every((warning) => typeof warning === "string"))) fail("Una celda contiene advertencias no válidas.");
  return value;
}

const CELL_STATUSES = new Set(["available", "partial_data", "pending", "incompatible", "insufficient_data", "invalidated", "running", "error"]);
const DATA_STATUSES = new Set(["available", "partial_data", "coverage_unverified", "pending", "incompatible", "insufficient_data", "not_applicable"]);

function parseCell(value: unknown, alternative: ObjectiveComparisonAlternative, criterion: string, catalog?: ObjectiveCriteriaCatalog): ObjectiveComparisonCell {
  if (!isRecord(value) || value.criterion_id !== criterion || typeof value.definition_version !== "string"
    || typeof value.unit !== "string" || !value.unit.trim() || !CELL_STATUSES.has(String(value.status))
    || !(value.value === null || (typeof value.value === "number" && Number.isFinite(value.value)))
    || !(value.data_status === undefined || value.data_status === null || DATA_STATUSES.has(String(value.data_status)))
    || !(value.evaluation_eligible === undefined || typeof value.evaluation_eligible === "boolean")
    || !(value.evaluation_reason === undefined || value.evaluation_reason === null || typeof value.evaluation_reason === "string")
    || (value.data_status === "coverage_unverified" && value.evaluation_eligible === true)
    || !isRecord(value.provenance)) fail("La matriz contiene una celda inválida o desordenada.");
  const definition = catalog?.criteria.find((item) => item.id === criterion);
  if (definition && (definition.definition_version !== value.definition_version || definition.unit !== value.unit)
    && value.provenance.catalog_version === catalog?.catalog_version) fail("La celda no coincide con la versión o unidad del catálogo.");
  const provenance = value.provenance;
  if (provenance.geometry_id !== alternative.geometry_id || provenance.geometry_revision !== alternative.geometry_revision
    || typeof provenance.method !== "string" || typeof provenance.catalog_version !== "string"
    || typeof provenance.criterion_definition_version !== "string") fail("La procedencia de una celda no coincide con su alternativa.");
  assertSha(provenance.geometry_fingerprint, "La procedencia geométrica");
  if (provenance.analysis_uuid !== undefined && provenance.analysis_uuid !== null) assertUuid(provenance.analysis_uuid, "El análisis de procedencia");
  if (provenance.analysis_result_fingerprint !== undefined && provenance.analysis_result_fingerprint !== null) assertSha(provenance.analysis_result_fingerprint, "La procedencia analítica");
  return {
    criterion_id: criterion,
    definition_version: value.definition_version,
    value: value.value,
    unit: value.unit,
    status: value.status as ObjectiveComparisonCell["status"],
    ...(typeof value.data_status === "string" ? { data_status: value.data_status as NonNullable<ObjectiveComparisonCell["data_status"]> } : {}),
    ...(typeof value.evaluation_eligible === "boolean" ? { evaluation_eligible: value.evaluation_eligible } : {}),
    ...(value.evaluation_reason === null || typeof value.evaluation_reason === "string" ? { evaluation_reason: value.evaluation_reason } : {}),
    quality: parseQuality(value.quality),
    provenance,
  };
}

function parseValidity(value: unknown, projectGeometryIds: string[], alternatives: ObjectiveComparisonAlternative[]): ObjectiveComparisonValidity {
  if (!isRecord(value) || !["current", "pending", "invalidated", "incompatible"].includes(String(value.state))
    || typeof value.catalog_compatible !== "boolean") fail("El servidor devolvió una vigencia no válida.");
  const result: ObjectiveComparisonValidity = {
    state: value.state as ObjectiveComparisonValidity["state"],
    catalog_compatible: value.catalog_compatible,
  };
  if (value.geometries !== undefined) {
    if (!isRecord(value.geometries) || Object.keys(value.geometries).length !== projectGeometryIds.length) fail("La vigencia geométrica no coincide con la matriz.");
    const geometries: NonNullable<ObjectiveComparisonValidity["geometries"]> = {};
    for (const area of alternatives) {
      const entry = value.geometries[area.geometry_id];
      if (!isRecord(entry) || !["current", "missing", "revision_changed"].includes(String(entry.state))
        || entry.stored_revision !== area.geometry_revision
        || !(entry.current_revision === null || Number.isSafeInteger(entry.current_revision))) fail("La vigencia de una geometría no es válida.");
      geometries[area.geometry_id] = entry as NonNullable<ObjectiveComparisonValidity["geometries"]>[string];
    }
    result.geometries = geometries;
  }
  if (value.analyses !== undefined) {
    if (!isRecord(value.analyses)) fail("La vigencia analítica no es válida.");
    const analyses: NonNullable<ObjectiveComparisonValidity["analyses"]> = {};
    for (const [id, entry] of Object.entries(value.analyses)) {
      assertUuid(id, "El identificador de análisis");
      if (!isRecord(entry) || !["compatible", "incompatible", "missing"].includes(String(entry.state))) fail("La vigencia de un análisis no es válida.");
      if (entry.geometry_id !== null) assertUuid(entry.geometry_id, "La geometría del análisis");
      if (entry.geometry_revision !== null) assertRevision(entry.geometry_revision, "La revisión del análisis");
      analyses[id] = entry as NonNullable<ObjectiveComparisonValidity["analyses"]>[string];
    }
    result.analyses = analyses;
  }
  if (value.criteria !== undefined) {
    if (!isRecord(value.criteria)) fail("La vigencia del catálogo no es válida.");
    const criteria: NonNullable<ObjectiveComparisonValidity["criteria"]> = {};
    for (const [id, entry] of Object.entries(value.criteria)) {
      if (!isRecord(entry) || !["current", "incompatible"].includes(String(entry.state))
        || typeof entry.stored_definition_version !== "string"
        || !(entry.current_definition_version === null || typeof entry.current_definition_version === "string")) fail("La vigencia de un criterio no es válida.");
      criteria[id] = entry as NonNullable<ObjectiveComparisonValidity["criteria"]>[string];
    }
    result.criteria = criteria;
  }
  if (value.cells !== undefined) {
    if (!Array.isArray(value.cells)) fail("La vigencia de celdas no es válida.");
    const expected = alternatives.flatMap((alternative) => alternative.cells.map((cell) => `${alternative.geometry_id}:${cell.criterion_id}`));
    if (value.cells.length !== expected.length || value.cells.some((item, index) => !isRecord(item)
      || `${item.geometry_id}:${item.criterion_id}` !== expected[index]
      || !["current", "pending", "invalidated", "incompatible"].includes(String(item.state))
      || typeof item.stored_status !== "string")) fail("La vigencia de las celdas no conserva el orden de la matriz.");
    result.cells = value.cells as ObjectiveComparisonValidity["cells"];
  }
  return result;
}

function parseComparison(value: unknown, expectedProjectId: string, expectedSelection?: ObjectiveComparisonRequest, catalog?: ObjectiveCriteriaCatalog): ObjectiveComparison {
  if (!isRecord(value) || value.project_id !== expectedProjectId || typeof value.schema_version !== "string"
    || !value.schema_version.startsWith("objective-comparison-") || typeof value.catalog_version !== "string"
    || !isRecord(value.selection) || !Array.isArray(value.selection.alternatives)
    || !Array.isArray(value.selection.criteria) || !Array.isArray(value.alternatives)) fail("La respuesta de comparación pertenece a otro proyecto o está incompleta.");
  const selectedCriteria = value.selection.criteria;
  if (!selectedCriteria.every((id) => typeof id === "string") || selectedCriteria.length < 1
    || new Set(selectedCriteria).size !== selectedCriteria.length) fail("La selección de criterios de la matriz es inválida.");
  const selections = value.selection.alternatives;
  if (selections.length < 1 || value.alternatives.length !== selections.length
    || selections.length * selectedCriteria.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS) fail("La matriz supera el límite técnico de celdas.");
  const selectionIds = new Set<string>();
  const alternatives = value.alternatives.map((item, index) => {
    const selection = selections[index];
    if (!isRecord(selection) || !isRecord(item)) fail("La selección de alternativas no es válida.");
    assertUuid(selection.geometry_id, "La selección de geometría");
    assertRevision(selection.geometry_revision, "La selección de revisión");
    if (selection.analysis_id !== null) assertUuid(selection.analysis_id, "La selección de análisis");
    if (selectionIds.has(selection.geometry_id)) fail("La matriz contiene geometrías duplicadas.");
    selectionIds.add(selection.geometry_id);
    if (item.geometry_id !== selection.geometry_id || item.geometry_revision !== selection.geometry_revision
      || item.analysis_id !== selection.analysis_id) fail("La matriz no respeta el orden de selección de alternativas.");
    assertUuid(item.geometry_id, "La geometría de comparación");
    assertRevision(item.geometry_revision, "La revisión geométrica");
    assertSha(item.geometry_fingerprint, "La huella geométrica");
    if (typeof item.name !== "string" || !item.name.trim()
      || (item.geometry_type !== "Polygon" && item.geometry_type !== "MultiPolygon")
      || !Array.isArray(item.cells) || item.cells.length !== selectedCriteria.length) fail("Una alternativa de la matriz es incompleta.");
    const geometry = validateGeoJSONGeometry(item.geometry_snapshot);
    if (geometry.type !== item.geometry_type) fail("La instantánea no coincide con el tipo de geometría declarado.");
    const geometryBytes = new TextEncoder().encode(JSON.stringify(geometry)).byteLength;
    if (geometryBytes > MAX_GEOMETRY_BYTES) fail("La instantánea supera el tamaño máximo por geometría.");
    if (item.analysis_id !== null) assertUuid(item.analysis_id, "El análisis de la alternativa");
    if (item.analysis_result_fingerprint !== null) assertSha(item.analysis_result_fingerprint, "La huella del análisis");
    return {
      geometry_id: item.geometry_id,
      geometry_revision: item.geometry_revision,
      name: item.name,
      geometry_type: item.geometry_type,
      geometry_fingerprint: item.geometry_fingerprint,
      geometry_snapshot: geometry,
      analysis_id: item.analysis_id,
      analysis_result_fingerprint: item.analysis_result_fingerprint,
      cells: item.cells.map((cell, cellIndex) => parseCell(cell, item as ObjectiveComparisonAlternative, String(selectedCriteria[cellIndex]), catalog)),
    } satisfies ObjectiveComparisonAlternative;
  });
  const bytes = alternatives.reduce((sum, item) => sum + new TextEncoder().encode(JSON.stringify(item.geometry_snapshot)).byteLength, 0);
  if (bytes > MAX_SNAPSHOT_BYTES || new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_RESPONSE_BYTES) fail("La comparación supera el tamaño máximo permitido.");
  const selected: ObjectiveComparisonSelection = {
    alternatives: selections.map((item) => ({
      geometry_id: String((item as Record<string, unknown>).geometry_id),
      geometry_revision: Number((item as Record<string, unknown>).geometry_revision),
      analysis_id: (item as Record<string, unknown>).analysis_id as string | null,
    })),
    criteria: [...selectedCriteria] as string[],
  };
  if (expectedSelection) {
    const requestAlternatives = expectedSelection.alternatives;
    if (requestAlternatives.length !== selected.alternatives.length || requestAlternatives.some((item, index) =>
      item.geometry_id !== selected.alternatives[index].geometry_id || item.geometry_revision !== selected.alternatives[index].geometry_revision)
      || expectedSelection.criteria.length !== selected.criteria.length
      || expectedSelection.criteria.some((criterion, index) => criterion !== selected.criteria[index])) fail("La matriz no coincide con la selección solicitada.");
    const requiresAnalysis = Boolean(catalog && expectedSelection.criteria.some((id) => catalog.criteria.find((criterion) => criterion.id === id)?.dependencies.length));
    if (requiresAnalysis && expectedSelection.alternatives.some((item, index) =>
      item.analysis_id ? selected.alternatives[index].analysis_id !== item.analysis_id : item.analysis_selection === "none" && selected.alternatives[index].analysis_id !== null)) {
      fail("La matriz no conserva la referencia de análisis elegida para cada alternativa.");
    }
    if (catalog && value.catalog_version !== catalog.catalog_version) fail("La matriz pertenece a otra versión del catálogo.");
  }
  assertSha(value.content_fingerprint, "La huella de comparación");
  const result: ObjectiveComparison = {
    schema_version: value.schema_version,
    catalog_version: value.catalog_version,
    project_id: value.project_id,
    selection: selected,
    alternatives,
    content_fingerprint: value.content_fingerprint,
  };
  if (value.id !== undefined) assertUuid(value.id, "La comparación guardada");
  if (value.version !== undefined && (!Number.isSafeInteger(value.version) || Number(value.version) < 1)) fail("La versión de comparación no es válida.");
  if (value.created_at !== undefined && (typeof value.created_at !== "string" || !Number.isFinite(Date.parse(value.created_at)))) fail("La fecha de creación no es válida.");
  if (value.updated_at !== undefined && (typeof value.updated_at !== "string" || !Number.isFinite(Date.parse(value.updated_at)))) fail("La fecha de actualización no es válida.");
  if (value.validity !== undefined) result.validity = parseValidity(value.validity, selected.alternatives.map((item) => item.geometry_id), alternatives);
  if (typeof value.created === "boolean") result.created = value.created;
  if (typeof value.id === "string") result.id = value.id;
  if (typeof value.version === "number") result.version = value.version;
  if (typeof value.created_at === "string") result.created_at = value.created_at;
  if (typeof value.updated_at === "string") result.updated_at = value.updated_at;
  return result;
}

function projectPath(projectId: string): string {
  assertUuid(projectId, "El proyecto");
  return `/api/projects/${encodeURIComponent(projectId)}/objective-comparison`;
}

async function request(path: string, init: RequestInit = {}, write = false): Promise<{ response: Response; body: unknown }> {
  let response: Response;
  try {
    response = await protectedFetch(path, {
      ...init,
      headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
      cache: "no-store",
    });
  } catch (error) {
    if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
    throw new ObjectiveComparisonApiError("No se pudo conectar con el servicio de comparaciones GIS.", null, "network", write);
  }
  let body: unknown = null;
  try { body = await response.json(); } catch { /* Empty responses have no document. */ }
  if (!response.ok) {
    const detail = isRecord(body) ? body.detail : null;
    const code = isRecord(detail) && typeof detail.code === "string" ? detail.code
      : response.status === 404 && typeof detail === "string" && detail.startsWith("No objective comparison") ? "no_comparison"
        : response.status === 404 && typeof detail === "string" && detail.startsWith("Project not found") ? "project_not_found"
          : response.status === 503 ? "unavailable" : "http_error";
    const message = typeof detail === "string" ? detail : isRecord(detail) && typeof detail.message === "string" ? detail.message
      : `El servicio de comparaciones respondió con el estado ${response.status}.`;
    throw new ObjectiveComparisonApiError(message, response.status, code, write && response.status >= 500,
      isRecord(detail) ? detail.preview : undefined);
  }
  return { response, body };
}

function responseEtag(response: Response): string {
  const etag = response.headers.get("ETag");
  if (!etag || etag.startsWith("W/") || !/^"[^"\r\n]+"$/.test(etag)) fail("El servidor no devolvió un ETag fuerte válido.");
  return etag;
}

export async function getObjectiveCriteria(signal?: AbortSignal): Promise<ObjectiveCriteriaCatalog> {
  const { body } = await request("/api/objective-criteria", { signal });
  return parseCatalog(body);
}

function validateRequest(projectId: string, input: ObjectiveComparisonRequest, catalog: ObjectiveCriteriaCatalog): ObjectiveComparisonRequest {
  assertUuid(projectId, "El proyecto");
  if (!input.alternatives.length || input.criteria.length < 1 || input.alternatives.length * input.criteria.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS
    || new Set(input.alternatives.map((item) => item.geometry_id)).size !== input.alternatives.length
    || new Set(input.criteria).size !== input.criteria.length) throw new ObjectiveComparisonApiError("La selección supera el límite técnico de la matriz o contiene duplicados.", 422, "invalid_selection");
  for (const item of input.alternatives) {
    assertUuid(item.geometry_id, "La alternativa");
    assertRevision(item.geometry_revision, "La revisión");
    if (item.analysis_id !== undefined) assertUuid(item.analysis_id, "El análisis persistente");
    if (item.analysis_id !== undefined && item.analysis_selection === "none") throw new ObjectiveComparisonApiError("Elige un UUID de análisis o indica explícitamente que no se usará ninguno.", 422, "invalid_analysis_selection");
  }
  const ids = new Set(catalog.criteria.map((item) => item.id));
  if (input.criteria.some((id) => !ids.has(id))) throw new ObjectiveComparisonApiError("La selección incluye criterios que ya no existen en el catálogo actual.", 422, "unknown_criterion");
  if (new TextEncoder().encode(JSON.stringify(input)).byteLength > MAX_REQUEST_BYTES) throw new ObjectiveComparisonApiError("La selección supera el tamaño técnico máximo de solicitud.", 413, "request_too_large");
  return input;
}

function parsePublicationSummary(value: unknown): ObjectiveComparisonPublicationSummary {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.created_at !== "string"
    || !Number.isFinite(Date.parse(value.created_at)) || typeof value.publication_schema_version !== "string"
    || !isRecord(value.source) || !isRecord(value.completeness)) fail("La publicación devuelta está incompleta.");
  assertUuid(value.id, "La publicación");
  assertSha(value.content_fingerprint, "La huella de publicación");
  const source = value.source;
  assertUuid(source.project_id, "El proyecto de origen");
  assertUuid(source.comparison_id, "La comparación de origen");
  assertRevision(source.comparison_version, "La versión de comparación");
  assertSha(source.comparison_fingerprint, "La huella de comparación de origen");
  for (const field of ["comparison_schema_version", "catalog_version", "comparison_created_at", "comparison_updated_at"]) {
    if (typeof source[field] !== "string" || !source[field]) fail("La publicación no conserva las referencias de origen.");
  }
  for (const field of ["alternative_count", "criterion_count", "cell_count", "null_value_count", "analysis_count", "analysis_results_available", "analysis_results_unavailable"]) {
    if (!Number.isSafeInteger(value.completeness[field]) || Number(value.completeness[field]) < 0) fail("El resumen de integridad de publicación no es válido.");
  }
  if (value.completeness.partial_value_count !== undefined
    && (!Number.isSafeInteger(value.completeness.partial_value_count) || Number(value.completeness.partial_value_count) < 0)) {
    fail("El resumen de mediciones parciales no es válido.");
  }
  if (typeof value.completeness.partial !== "boolean") fail("El estado parcial de la publicación no es válido.");
  return value as unknown as ObjectiveComparisonPublicationSummary;
}

function parsePublication(value: unknown): ObjectiveComparisonPublication {
  if (!isRecord(value) || new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_RESPONSE_BYTES
    || !Array.isArray(value.criteria) || !Array.isArray(value.analyses) || !isRecord(value.comparison)
    || !isRecord(value.freshness_at_publication) || !Array.isArray(value.freshness_at_publication.geometries)
    || !Array.isArray(value.freshness_at_publication.analyses)) fail("La instantánea de publicación supera el límite o está incompleta.");
  const summary = parsePublicationSummary(value);
  const comparison = parseComparison(value.comparison, summary.source.project_id);
  if (comparison.content_fingerprint !== summary.source.comparison_fingerprint) fail("La publicación no coincide con la huella de su comparación de origen.");
  const criteria = value.criteria.map((item) => {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id || typeof item.name !== "string"
      || typeof item.description !== "string" || typeof item.category !== "string" || typeof item.unit !== "string"
      || typeof item.method !== "string" || typeof item.definition_version !== "string"
      || !Array.isArray(item.dependencies) || !item.dependencies.every((dependency) => typeof dependency === "string")) {
      fail("La publicación contiene definiciones de criterio incompletas.");
    }
    if (item.definition_available !== undefined && typeof item.definition_available !== "boolean") fail("La disponibilidad de una definición archivada no es válida.");
    return item as unknown as ObjectiveCatalogCriterion & { definition_available?: boolean };
  });
  if (criteria.length !== comparison.selection.criteria.length
    || criteria.some((criterion, index) => criterion.id !== comparison.selection.criteria[index])) fail("La publicación no conserva el orden de criterios.");
  const analyses = value.analyses.map((item) => {
    if (!isRecord(item)) fail("Una instantánea analítica de publicación no es válida.");
    assertUuid(item.analysis_id, "El UUID de análisis publicado");
    if (typeof item.availability !== "string" || !["available", "unavailable_at_publication"].includes(item.availability)) fail("La disponibilidad de un análisis publicado no es válida.");
    return item;
  });
  return {
    ...summary,
    criteria,
    comparison,
    analyses,
    freshness_at_publication: value.freshness_at_publication as ObjectiveComparisonPublication["freshness_at_publication"],
  };
}

export async function previewObjectiveComparison(
  projectId: string,
  input: ObjectiveComparisonRequest,
  catalog: ObjectiveCriteriaCatalog,
  signal?: AbortSignal,
): Promise<ObjectiveComparison> {
  const payload = validateRequest(projectId, input, catalog);
  const { body } = await request(`${projectPath(projectId)}/preview`, { method: "POST", body: JSON.stringify(payload), signal });
  return parseComparison(body, projectId, payload, catalog);
}

export async function getSavedObjectiveComparison(
  projectId: string,
  catalog?: ObjectiveCriteriaCatalog,
  signal?: AbortSignal,
): Promise<SavedObjectiveComparison | null> {
  const { response, body } = await request(projectPath(projectId), { signal }).catch((error) => {
    if (error instanceof ObjectiveComparisonApiError && error.code === "no_comparison") return { response: new Response(null, { status: 404 }), body: null };
    throw error;
  });
  if (response.status === 404 && body === null) return null;
  const parsed = parseComparison(body, projectId, undefined, catalog);
  if (!parsed.id || !parsed.version || !parsed.created_at || !parsed.updated_at || !parsed.validity) fail("La comparación guardada no incluye su versión y vigencia.");
  return { ...parsed, id: parsed.id, version: parsed.version, created_at: parsed.created_at, updated_at: parsed.updated_at, validity: parsed.validity, etag: responseEtag(response) };
}

export async function saveObjectiveComparison(
  projectId: string,
  input: ObjectiveComparisonRequest,
  catalog: ObjectiveCriteriaCatalog,
  etag: string | null,
  expectedContentFingerprint?: string,
  signal?: AbortSignal,
): Promise<{ comparison: SavedObjectiveComparison; created: boolean }> {
  if (etag !== null && (!etag || etag.startsWith("W/") || !/^"[^"\r\n]+"$/.test(etag))) throw new ObjectiveComparisonApiError("El ETag de la comparación no es válido.", 400, "invalid_etag");
  if (expectedContentFingerprint) assertSha(expectedContentFingerprint, "La huella previsualizada");
  const payload = validateRequest(projectId, { ...input, ...(expectedContentFingerprint ? { expected_content_fingerprint: expectedContentFingerprint } : {}) }, catalog);
  const { response, body } = await request(projectPath(projectId), {
    method: "PUT",
    headers: etag === null ? { "If-None-Match": "*" } : { "If-Match": etag },
    body: JSON.stringify(payload), signal,
  }, true);
  let parsed: ObjectiveComparison;
  try { parsed = parseComparison(body, projectId, payload, catalog); }
  catch (error) {
    throw new ObjectiveComparisonApiError(error instanceof Error ? error.message : "La respuesta de guardado no se pudo validar.", 502, "invalid_response", true);
  }
  if (!parsed.id || !parsed.version || !parsed.created_at || !parsed.updated_at || !parsed.validity) {
    throw new ObjectiveComparisonApiError("La respuesta confirmada no contiene una comparación guardada completa.", 502, "invalid_response", true);
  }
  if (expectedContentFingerprint && parsed.content_fingerprint !== expectedContentFingerprint) {
    throw new ObjectiveComparisonApiError("El contenido guardado no coincide con la matriz revisada.", 502, "write_uncertain", true);
  }
  const saved: SavedObjectiveComparison = {
    ...parsed,
    etag: responseEtag(response),
    id: parsed.id,
    version: parsed.version,
    created_at: parsed.created_at,
    updated_at: parsed.updated_at,
    validity: parsed.validity,
  };
  return { comparison: saved, created: response.status === 201 };
}

export async function createObjectiveComparisonPublication(
  projectId: string,
  etag: string,
  signal?: AbortSignal,
): Promise<ObjectiveComparisonPublication> {
  assertUuid(projectId, "El proyecto");
  if (!etag || etag.startsWith("W/") || !/^"[1-9][0-9]*"$/.test(etag)) throw new ObjectiveComparisonApiError("El ETag de la comparación no es válido.", 400, "invalid_etag");
  const { body } = await request(`${projectPath(projectId)}/publications`, {
    method: "POST", headers: { "If-Match": etag }, signal,
  }, true);
  return parsePublication(body);
}

export async function listObjectiveComparisonPublications(
  projectId: string,
  options: { limit?: number; offset?: number; signal?: AbortSignal } = {},
): Promise<{ items: ObjectiveComparisonPublicationSummary[]; limit: number; offset: number; has_more: boolean; next_offset: number | null }> {
  assertUuid(projectId, "El proyecto");
  const limit = options.limit ?? 20;
  const offset = options.offset ?? 0;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) throw new ObjectiveComparisonApiError("La paginación de publicaciones no es válida.", 422, "invalid_pagination");
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  const { body } = await request(`${projectPath(projectId)}/publications?${query}`, { signal: options.signal });
  if (!isRecord(body) || !Array.isArray(body.items) || body.limit !== limit || body.offset !== offset
    || typeof body.has_more !== "boolean" || !(body.next_offset === null || Number.isSafeInteger(body.next_offset))) fail("El listado de publicaciones está incompleto.");
  return { items: body.items.map(parsePublicationSummary), limit, offset, has_more: body.has_more, next_offset: body.next_offset as number | null };
}

export async function getObjectiveComparisonPublication(
  publicationId: string,
  signal?: AbortSignal,
): Promise<ObjectiveComparisonPublication> {
  assertUuid(publicationId, "La publicación");
  const { body } = await request(`/api/objective-comparison-publications/${encodeURIComponent(publicationId)}`, { signal });
  return parsePublication(body);
}
