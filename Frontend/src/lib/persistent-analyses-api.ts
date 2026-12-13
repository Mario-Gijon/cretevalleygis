import { protectedFetch } from "../auth/protectedFetch.ts";
import type { ZonalTerrainStatistics, TerrainAnalysisDataStatus, TerrainVariableAnalysis } from "./terrain-analysis.js";
import { validateGeoJSONGeometry } from "./projects-api.ts";
import type { TerrainAnalysisGeometry, TerrainAnalysisResultResponse, TerrainAnalysisStatusResponse } from "./terrain-analysis.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_RE = /^[0-9a-f]{16}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const PAGE_SIZE = 100;

export type PersistentAnalysisContext = {
  projectId: string;
  geometryId: string;
};

export type PersistentAnalysisSummary = {
  id: string;
  project_id: string;
  geometry_id: string;
  geometry_revision: number;
  current_geometry_revision: number;
  is_current: boolean;
  analysis_type: "terrain_zonal";
  analysis_job_id: string;
  area_name_snapshot: string;
  analysis_schema_version: string;
  analysis_algorithm_version: string;
  source: string;
  resolution_m: number;
  horizontal_crs: string;
  data_status: TerrainAnalysisDataStatus;
  result_fingerprint: string;
  calculated_at: string;
  created_at: string;
  is_latest_current_for_type: boolean;
  compatible_with_current_analysis: boolean;
};

export type PersistentAnalysisDetail = PersistentAnalysisSummary & {
  geometry_fingerprint: string;
  geometry_snapshot: TerrainAnalysisGeometry;
  result: ZonalTerrainStatistics;
  provenance: Record<string, unknown>;
  execution_fingerprint?: string;
};

export type PersistentAnalysisPage = {
  items: PersistentAnalysisSummary[];
  limit: number;
  offset: number;
  has_more: boolean;
  next_offset: number | null;
  current_geometry_revision: number;
  latest_policy: string;
};

export type PersistentModelAvailability = {
  persistent_analysis_id: string;
  geometry_revision_status: "current" | "historical";
  geometry_revision: number;
  current_geometry_revision: number;
  analysis_compatibility: "compatible" | "incompatible";
  source_data_availability: "available" | "unavailable" | "incompatible" | "unknown";
  terrain_model_availability: "available" | "unavailable" | "incompatible" | "no_valid_data";
  reason: string | null;
  note?: string;
};

export class PersistentAnalysisApiError extends Error {
  readonly status: number | null;
  readonly outcomeUncertain: boolean;
  readonly code: string;

  constructor(message: string, status: number | null, outcomeUncertain = false, code = "request_failed") {
    super(message);
    this.name = "PersistentAnalysisApiError";
    this.status = status;
    this.outcomeUncertain = outcomeUncertain;
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function dataStatus(value: unknown): value is TerrainAnalysisDataStatus {
  return value === "available" || value === "partial_data" || value === "coverage_unverified" || value === "no_valid_data";
}

function effectiveDataStatus(result: ZonalTerrainStatistics, fallback: TerrainAnalysisDataStatus): TerrainAnalysisDataStatus {
  const states = ([result.elevation, result.slope, result.aspect] as TerrainVariableAnalysis[]).map((variable) => (
    variable.status !== "no_data" && variable.quality.coverage_state === "unverified" ? "coverage_unverified" : variable.status
  ));
  if (states.every((state) => state === "no_data")) return "no_valid_data";
  if (states.some((state) => state === "no_data" || state === "partial_data")) return "partial_data";
  if (states.includes("coverage_unverified")) return "coverage_unverified";
  return states.length ? "available" : fallback;
}

function assertZonalResult(value: unknown): asserts value is ZonalTerrainStatistics {
  if (!isRecord(value) || typeof value.schema_version !== "string"
    || (value.geometry_type !== "Polygon" && value.geometry_type !== "MultiPolygon")
    || !finite(value.polygon_area_m2) || !isRecord(value.pixel_inclusion)
    || !Number.isSafeInteger(value.pixel_inclusion.included_pixel_count)
    || !finite(value.pixel_inclusion.included_surface_area_m2)
    || !finite(value.pixel_inclusion.raster_coverage_percent)
    || !isRecord(value.crs) || !Array.isArray(value.warnings) || !value.warnings.every((item) => typeof item === "string")) {
    throw new PersistentAnalysisApiError("El resultado persistente no contiene estadísticas zonales válidas.", 502, false, "invalid_response");
  }
  for (const variableName of ["elevation", "slope", "aspect"] as const) {
    const variable = value[variableName];
    if (!isRecord(variable) || (variable.status !== "available" && variable.status !== "partial_data"
      && variable.status !== "coverage_unverified" && variable.status !== "no_data")
      || !isRecord(variable.quality) || !Array.isArray(variable.warnings)
      || !variable.warnings.every((item) => typeof item === "string")) {
      throw new PersistentAnalysisApiError(`La respuesta no contiene una capa ${variableName} válida.`, 502, false, "invalid_response");
    }
    if (variable.statistics !== null && variable.statistics !== undefined) {
      const stats = variable.statistics;
      if (!isRecord(stats)
        || !["minimum", "maximum", "mean", "standard_deviation", "range"].every((key) => finite(stats[key]))) {
        throw new PersistentAnalysisApiError(`Las estadísticas de ${variableName} no son válidas.`, 502, false, "invalid_response");
      }
    }
    if (variable.distribution !== undefined) {
      if (!isRecord(variable.distribution) || !Array.isArray(variable.distribution.categories)
        || !variable.distribution.categories.every((item) => isRecord(item)
          && typeof item.id === "string" && typeof item.label === "string"
          && Number.isSafeInteger(item.pixel_count) && (item.percentage === null || finite(item.percentage)))) {
        throw new PersistentAnalysisApiError(`La distribución de ${variableName} no es válida.`, 502, false, "invalid_response");
      }
    }
  }
}

function contextPath(context: PersistentAnalysisContext): string {
  if (!UUID_RE.test(context.projectId) || !UUID_RE.test(context.geometryId)) {
    throw new PersistentAnalysisApiError("La identidad persistente del área no es válida.", 400, false, "invalid_context");
  }
  return `/api/projects/${encodeURIComponent(context.projectId)}/geometries/${encodeURIComponent(context.geometryId)}/analyses`;
}

async function request(path: string, init: RequestInit = {}, write = false): Promise<{ response: Response; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await protectedFetch(path, {
      ...init,
      headers: { Accept: "application/json", ...(init.body ? { "Content-Type": "application/json" } : {}), ...init.headers },
    });
  } catch (error) {
    if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
    throw new PersistentAnalysisApiError("No se pudo conectar con la persistencia de análisis GIS.", null, write, "network");
  }
  let body: unknown = null;
  try { body = await response.json(); } catch { /* Error bodies can be empty. */ }
  if (!response.ok) {
    const detail = isRecord(body) ? body.detail : null;
    const message = typeof detail === "string" ? detail
      : isRecord(detail) && typeof detail.message === "string" ? detail.message
        : `La persistencia GIS respondió con el estado ${response.status}.`;
    throw new PersistentAnalysisApiError(message, response.status, write && response.status >= 500, "http");
  }
  if (!isRecord(body)) throw new PersistentAnalysisApiError("El servidor devolvió una respuesta de análisis ilegible.", 502, write, "invalid_response");
  return { response, body };
}

function parseSummary(value: unknown, context: PersistentAnalysisContext): PersistentAnalysisSummary {
  if (!isRecord(value) || !UUID_RE.test(String(value.id)) || value.project_id !== context.projectId
    || value.geometry_id !== context.geometryId || !Number.isSafeInteger(value.geometry_revision) || Number(value.geometry_revision) < 1
    || !Number.isSafeInteger(value.current_geometry_revision) || Number(value.current_geometry_revision) < 1
    || typeof value.is_current !== "boolean" || value.is_current !== (value.geometry_revision === value.current_geometry_revision)
    || value.analysis_type !== "terrain_zonal" || typeof value.analysis_job_id !== "string" || !JOB_RE.test(value.analysis_job_id)
    || typeof value.area_name_snapshot !== "string" || !value.area_name_snapshot.trim()
    || typeof value.analysis_schema_version !== "string" || typeof value.analysis_algorithm_version !== "string"
    || typeof value.source !== "string" || !value.source.trim() || !finite(value.resolution_m) || value.resolution_m <= 0
    || typeof value.horizontal_crs !== "string" || !value.horizontal_crs.trim() || !dataStatus(value.data_status)
    || typeof value.result_fingerprint !== "string" || !SHA_RE.test(value.result_fingerprint)
    || !timestamp(value.calculated_at) || !timestamp(value.created_at)
    || typeof value.is_latest_current_for_type !== "boolean" || typeof value.compatible_with_current_analysis !== "boolean") {
    throw new PersistentAnalysisApiError("El servidor devolvió un análisis de otra geometría o una respuesta incompleta.", 502, false, "invalid_response");
  }
  return value as unknown as PersistentAnalysisSummary;
}

export function parsePersistentAnalysisDetail(value: unknown, context: PersistentAnalysisContext): PersistentAnalysisDetail {
  const summary = parseSummary(value, context);
  if (!isRecord(value) || typeof value.geometry_fingerprint !== "string" || !SHA_RE.test(value.geometry_fingerprint)
    || (value.execution_fingerprint !== undefined && value.execution_fingerprint !== null
      && (typeof value.execution_fingerprint !== "string" || !SHA_RE.test(value.execution_fingerprint)))
    || !isRecord(value.provenance)) {
    throw new PersistentAnalysisApiError("El detalle del análisis persistente está incompleto.", 502, false, "invalid_response");
  }
  const geometry = validateGeoJSONGeometry(value.geometry_snapshot);
  if (geometry.type !== "Polygon" && geometry.type !== "MultiPolygon") {
    throw new PersistentAnalysisApiError("El análisis persistido no conserva una superficie compatible.", 502, false, "invalid_response");
  }
  assertZonalResult(value.result);
  return {
    ...summary,
    geometry_fingerprint: value.geometry_fingerprint,
    geometry_snapshot: geometry,
    result: value.result,
    provenance: value.provenance,
    ...(typeof value.execution_fingerprint === "string" ? { execution_fingerprint: value.execution_fingerprint } : {}),
  };
}

export function adaptPersistentAnalysis(detail: PersistentAnalysisDetail): TerrainAnalysisResultResponse {
  const coords = detail.geometry_snapshot.type === "Polygon"
    ? detail.geometry_snapshot.coordinates.flat()
    : detail.geometry_snapshot.coordinates.flat(2);
  const bbox = coords.reduce<[number, number, number, number]>(
    ([west, south, east, north], position) => [
      Math.min(west, position[0]), Math.min(south, position[1]),
      Math.max(east, position[0]), Math.max(north, position[1]),
    ], [Infinity, Infinity, -Infinity, -Infinity],
  );
  return {
    analysis_id: detail.analysis_job_id,
    status: "completed",
    data_status: effectiveDataStatus(detail.result, detail.data_status),
    area_name: detail.area_name_snapshot,
    geometry: detail.geometry_snapshot,
    bbox_wgs84: bbox,
    calculated_at: detail.calculated_at,
    schema_version: detail.analysis_schema_version,
    source: detail.source,
    resolution_m: detail.resolution_m,
    horizontal_crs: detail.horizontal_crs,
    result: detail.result,
    execution_fingerprint: detail.execution_fingerprint,
    persistent: {
      id: detail.id,
      geometry_id: detail.geometry_id,
      geometry_revision: detail.geometry_revision,
      current_geometry_revision: detail.current_geometry_revision,
      result_fingerprint: detail.result_fingerprint,
      compatible_with_current_analysis: detail.compatible_with_current_analysis,
      is_latest_current_for_type: detail.is_latest_current_for_type,
      recovered: true,
    },
  } as TerrainAnalysisResultResponse;
}

export type PersistedJob = TerrainAnalysisStatusResponse & {
  project_id: string;
  geometry_id: string;
  geometry_revision: number;
  canonical_geometry: TerrainAnalysisGeometry;
};

export async function startPersistentAnalysis(
  context: PersistentAnalysisContext,
  geometryRevision: number,
  signal: AbortSignal,
): Promise<PersistedJob> {
  const { response, body } = await request(
    `${contextPath(context).replace(/\/analyses$/, "/analysis/jobs")}`,
    { method: "POST", body: JSON.stringify({ geometry_revision: geometryRevision }), signal },
  );
  if (!JOB_RE.test(String(body.analysis_id)) || body.project_id !== context.projectId || body.geometry_id !== context.geometryId
    || body.geometry_revision !== geometryRevision || ![200, 202].includes(response.status)
    || !["queued", "checking_data", "preparing_elevation", "generating_derivatives", "calculating_statistics", "completed", "failed"].includes(String(body.status))) {
    throw new PersistentAnalysisApiError("El servidor inició un trabajo fuera de la geometría persistente solicitada.", 502, false, "invalid_response");
  }
  let canonicalGeometry: ReturnType<typeof validateGeoJSONGeometry>;
  try {
    canonicalGeometry = validateGeoJSONGeometry(body.canonical_geometry);
  } catch (error) {
    throw new PersistentAnalysisApiError(
      error instanceof Error ? error.message : "La geometría canónica del trabajo no es válida.",
      502,
      false,
      "invalid_response",
    );
  }
  if (canonicalGeometry.type !== "Polygon" && canonicalGeometry.type !== "MultiPolygon") {
    throw new PersistentAnalysisApiError("El servidor vinculó el análisis a una geometría que no es una superficie.", 502, false, "invalid_response");
  }
  return { ...body, canonical_geometry: canonicalGeometry } as unknown as PersistedJob;
}

export async function savePersistentAnalysis(
  context: PersistentAnalysisContext,
  geometryRevision: number,
  analysisId: string,
  executionFingerprint: string,
  signal: AbortSignal,
): Promise<{ detail: PersistentAnalysisDetail; created: boolean }> {
  if (!JOB_RE.test(analysisId)) throw new PersistentAnalysisApiError("El identificador del trabajo no es válido.", 400, false, "invalid_job_id");
  if (!SHA_RE.test(executionFingerprint)) throw new PersistentAnalysisApiError("La huella del resultado analítico no es válida.", 400, false, "invalid_execution_fingerprint");
  const { response, body } = await request(contextPath(context), {
    method: "POST",
    body: JSON.stringify({ analysis_id: analysisId, geometry_revision: geometryRevision, execution_fingerprint: executionFingerprint }),
    signal,
  }, true);
  let detail: PersistentAnalysisDetail;
  try {
    detail = parsePersistentAnalysisDetail(body, context);
    if (detail.geometry_revision !== geometryRevision || detail.analysis_job_id !== analysisId
      || detail.execution_fingerprint !== executionFingerprint) {
      throw new PersistentAnalysisApiError("El resultado persistido no coincide con el trabajo ni con la revisión solicitada.", 502, false, "invalid_response");
    }
  } catch (error) {
    const apiError = error instanceof PersistentAnalysisApiError ? error : null;
    throw new PersistentAnalysisApiError(
      apiError?.message ?? "La respuesta de guardado no se pudo validar.",
      apiError?.status ?? 502,
      true,
      apiError?.code ?? "invalid_response",
    );
  }
  return { detail, created: response.status === 201 };
}

export async function listPersistentAnalyses(
  context: PersistentAnalysisContext,
  options: { limit?: number; offset?: number; currentOnly?: boolean; signal?: AbortSignal } = {},
): Promise<PersistentAnalysisPage> {
  const limit = options.limit ?? PAGE_SIZE;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE || !Number.isInteger(offset) || offset < 0) {
    throw new PersistentAnalysisApiError("La paginación del historial no es válida.", 400, false, "invalid_pagination");
  }
  const url = `${contextPath(context)}?limit=${limit}&offset=${offset}&current_only=${options.currentOnly === true}`;
  const { body } = await request(url, { signal: options.signal });
  if (!Array.isArray(body.items) || body.limit !== limit || body.offset !== offset
    || typeof body.has_more !== "boolean" || !Number.isSafeInteger(body.current_geometry_revision)
    || typeof body.latest_policy !== "string") {
    throw new PersistentAnalysisApiError("El servidor devolvió una página de historial incompleta.", 502, false, "invalid_response");
  }
  const nextOffset = body.next_offset;
  if ((body.has_more && nextOffset !== offset + limit) || (!body.has_more && nextOffset !== null)) {
    throw new PersistentAnalysisApiError("El servidor devolvió una continuación de historial no válida.", 502, false, "invalid_response");
  }
  return {
    ...body,
    items: body.items.map((item) => parseSummary(item, context)),
  } as PersistentAnalysisPage;
}

export async function getPersistentAnalysis(
  context: PersistentAnalysisContext,
  analysisUuid: string,
  signal?: AbortSignal,
): Promise<PersistentAnalysisDetail> {
  if (!UUID_RE.test(analysisUuid)) throw new PersistentAnalysisApiError("El identificador persistente no es válido.", 400, false, "invalid_uuid");
  const { body } = await request(`${contextPath(context)}/${encodeURIComponent(analysisUuid)}`, { signal });
  const detail = parsePersistentAnalysisDetail(body, context);
  if (detail.id.toLowerCase() !== analysisUuid.toLowerCase()) {
    throw new PersistentAnalysisApiError("El servidor devolvió otro análisis persistente.", 502, false, "invalid_response");
  }
  return detail;
}

export async function getPersistentModelAvailability(
  context: PersistentAnalysisContext,
  analysisUuid: string,
  signal?: AbortSignal,
): Promise<PersistentModelAvailability> {
  if (!UUID_RE.test(analysisUuid)) throw new PersistentAnalysisApiError("El identificador persistente no es válido.", 400, false, "invalid_uuid");
  const { body } = await request(`${contextPath(context)}/${encodeURIComponent(analysisUuid)}/model-availability`, { signal });
  if (body.persistent_analysis_id !== analysisUuid
    || !["current", "historical"].includes(String(body.geometry_revision_status))
    || !["compatible", "incompatible"].includes(String(body.analysis_compatibility))
    || !["available", "unavailable", "incompatible", "unknown"].includes(String(body.source_data_availability))
    || !["available", "unavailable", "incompatible", "no_valid_data"].includes(String(body.terrain_model_availability))
    || !Number.isSafeInteger(body.geometry_revision) || Number(body.geometry_revision) < 1
    || !Number.isSafeInteger(body.current_geometry_revision) || Number(body.current_geometry_revision) < 1
    || (body.reason !== null && typeof body.reason !== "string")) {
    throw new PersistentAnalysisApiError("El servidor devolvió una disponibilidad de modelo no válida.", 502, false, "invalid_response");
  }
  return body as unknown as PersistentModelAvailability;
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

/** Resolve an uncertain POST only when the exact completed result snapshot is present. */
export async function reconcilePersistentAnalysisWrite(
  context: PersistentAnalysisContext,
  expected: { geometryRevision: number; analysisId: string; result: TerrainAnalysisResultResponse },
  signal: AbortSignal,
): Promise<PersistentAnalysisDetail | null> {
  let offset = 0;
  do {
    const page = await listPersistentAnalyses(context, { offset, currentOnly: false, signal });
    for (const summary of page.items) {
      if (summary.analysis_job_id !== expected.analysisId || summary.geometry_revision !== expected.geometryRevision) continue;
      const detail = await getPersistentAnalysis(context, summary.id, signal);
      if (detail.analysis_job_id === expected.analysisId
        && detail.geometry_revision === expected.geometryRevision
        && normalizeTimestamp(detail.calculated_at) === normalizeTimestamp(expected.result.calculated_at)
        && detail.execution_fingerprint === expected.result.execution_fingerprint
        && detail.source === expected.result.source
        && detail.resolution_m === expected.result.resolution_m
        && detail.horizontal_crs === expected.result.horizontal_crs
        && canonical(detail.geometry_snapshot) === canonical(expected.result.geometry)
        && canonical(detail.result) === canonical(expected.result.result)) return detail;
    }
    if (!page.has_more || page.next_offset === null) return null;
    offset = page.next_offset;
  } while (offset <= 2_147_483_647);
  return null;
}

function normalizeTimestamp(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
