import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import {
  parseStoredSolarZonalStatistics,
  type SolarAnalysisIdentity,
  type SolarZonalStatistics,
} from "./solar-zonal-analysis.ts";

export const SOLAR_PERSISTENCE_SCHEMA_VERSION = "1.0";
export const SOLAR_RESULT_SCHEMA_VERSION = "1.0";
export const SOLAR_FINGERPRINT_FORMAT = "solar-execution-v1";
export const SOLAR_HISTORY_PAGE_SIZE = 20;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH = /^[a-f\d]{64}$/;
const MAX_OFFSET = 2_147_483_647;

export type SolarAnalysisSummary = {
  id: string;
  project_id: string;
  geometry_id: string;
  geometry_name: string;
  geometry_revision: number;
  current_geometry_revision: number;
  is_current_revision: boolean;
  is_latest_for_revision_and_product: boolean;
  product_id: string;
  source: string;
  plane: string;
  period: string;
  unit: string;
  data_status: "available" | "partial_data" | "no_data";
  coverage: SolarZonalStatistics["coverage"];
  result_schema_version: string;
  algorithm_version: string;
  calculated_at: string;
  saved_at: string;
  source_availability: string;
};

export type SolarAnalysisPage = {
  items: SolarAnalysisSummary[];
  limit: number;
  offset: number;
  has_more: boolean;
  next_offset: number | null;
};

export type SolarAnalysisDetail = SolarAnalysisSummary & {
  persistence_schema_version: string;
  geometry_crs: "EPSG:4326";
  geometry_fingerprint: string;
  execution_fingerprint_format: "solar-execution-v1";
  execution_fingerprint: string;
  content_fingerprint: string;
  geometry_snapshot: GeoJSONSurfaceGeometry;
  result: SolarZonalStatistics;
};

export type SolarHistoryFilters = {
  productId?: string;
  geometryRevision?: number;
  currentOnly?: boolean;
  limit?: number;
  offset?: number;
};

/** Use only an active catalog ID or a product ID from a recovered snapshot. */
export function solarProductSelectionFallback(catalogProductId: string, recoveredProductIds: readonly string[]): string {
  if (catalogProductId) return catalogProductId;
  return recoveredProductIds.find((productId) => nonEmpty(productId, 128)) ?? "";
}

export class SolarPersistenceContractError extends Error {
  constructor() {
    super("La respuesta de persistencia solar no coincide con el contrato admitido.");
    this.name = "SolarPersistenceContractError";
  }
}

export class SolarPersistenceCompatibilityError extends Error {
  constructor() {
    super("El snapshot usa una versión de persistencia o de resultado no compatible. Se conserva sin modificar.");
    this.name = "SolarPersistenceCompatibilityError";
  }
}

export class SolarPersistenceApiError extends Error {
  readonly status: number | null;
  readonly outcomeUncertain: boolean;

  constructor(message: string, status: number | null = null, outcomeUncertain = false) {
    super(message);
    this.name = "SolarPersistenceApiError";
    this.status = status;
    this.outcomeUncertain = outcomeUncertain;
  }
}

export type SolarPersistenceRequester = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown, maximum = 512): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum;
}

function integer(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}

function finite(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum;
}

function timestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function parseCoverage(value: unknown): SolarAnalysisSummary["coverage"] {
  const keys = ["total_geometry_area_m2", "within_raster_area_m2", "valid_surface_area_m2", "nodata_area_m2", "outside_raster_area_m2", "raster_extent_percent", "valid_surface_percent", "valid_within_extent_percent"] as const;
  if (!isRecord(value) || !exactKeys(value, keys) || !keys.every((key) => finite(value[key]))) throw new SolarPersistenceContractError();
  if ((value.total_geometry_area_m2 as number) <= 0 || (value.raster_extent_percent as number) > 100
    || (value.valid_surface_percent as number) > 100 || (value.valid_within_extent_percent as number) > 100) throw new SolarPersistenceContractError();
  return value as unknown as SolarAnalysisSummary["coverage"];
}

const SUMMARY_KEYS = [
  "id", "project_id", "geometry_id", "geometry_name", "geometry_revision", "current_geometry_revision",
  "is_current_revision", "is_latest_for_revision_and_product", "product_id", "source", "plane", "period", "unit",
  "data_status", "coverage", "result_schema_version", "algorithm_version", "calculated_at", "saved_at", "source_availability",
] as const;

export function parseSolarAnalysisSummary(value: unknown, projectId: string, geometryId: string): SolarAnalysisSummary {
  if (!isRecord(value) || !exactKeys(value, SUMMARY_KEYS)
    || typeof value.id !== "string" || !UUID.test(value.id)
    || value.project_id !== projectId || !UUID.test(projectId)
    || value.geometry_id !== geometryId || !UUID.test(geometryId)
    || !nonEmpty(value.geometry_name, 120)
    || !integer(value.geometry_revision, 1) || !integer(value.current_geometry_revision, 1)
    || typeof value.is_current_revision !== "boolean" || typeof value.is_latest_for_revision_and_product !== "boolean"
    || !nonEmpty(value.product_id, 128) || !nonEmpty(value.source, 32) || !nonEmpty(value.plane, 64)
    || !nonEmpty(value.period, 128) || !nonEmpty(value.unit, 64)
    || (value.data_status !== "available" && value.data_status !== "partial_data" && value.data_status !== "no_data")
    || !nonEmpty(value.result_schema_version, 32) || !nonEmpty(value.algorithm_version, 64)
    || !timestamp(value.calculated_at) || !timestamp(value.saved_at) || !nonEmpty(value.source_availability, 64)) {
    throw new SolarPersistenceContractError();
  }
  const coverage = parseCoverage(value.coverage);
  if (value.geometry_revision > value.current_geometry_revision
    || value.is_current_revision !== (value.geometry_revision === value.current_geometry_revision)) {
    throw new SolarPersistenceContractError();
  }
  return { ...value, coverage } as SolarAnalysisSummary;
}

function validateSurfaceSnapshot(value: unknown): GeoJSONSurfaceGeometry {
  if (!isRecord(value) || !exactKeys(value, ["type", "coordinates"])
    || (value.type !== "Polygon" && value.type !== "MultiPolygon")) throw new SolarPersistenceContractError();
  let count = 0;
  const position = (candidate: unknown): [number, number] => {
    if (!Array.isArray(candidate) || candidate.length !== 2 || !finiteCoordinate(candidate[0], 180)
      || !finiteCoordinate(candidate[1], 90) || candidate[1] < -90) throw new SolarPersistenceContractError();
    count += 1;
    if (count > 50_000) throw new SolarPersistenceContractError();
    return [candidate[0] as number, candidate[1] as number];
  };
  const ring = (candidate: unknown) => {
    if (!Array.isArray(candidate) || candidate.length < 4) throw new SolarPersistenceContractError();
    const points = candidate.map(position);
    const first = points[0];
    const last = points.at(-1);
    if (!last || first[0] !== last[0] || first[1] !== last[1]) throw new SolarPersistenceContractError();
  };
  const polygon = (candidate: unknown) => {
    if (!Array.isArray(candidate) || candidate.length === 0) throw new SolarPersistenceContractError();
    candidate.forEach(ring);
  };
  if (value.type === "Polygon") polygon(value.coordinates);
  else if (!Array.isArray(value.coordinates) || value.coordinates.length === 0) throw new SolarPersistenceContractError();
  else value.coordinates.forEach(polygon);
  return value as unknown as GeoJSONSurfaceGeometry;
}

function finiteCoordinate(value: unknown, maximum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= maximum;
}

export function parseSolarAnalysisDetail(value: unknown, projectId: string, geometryId: string, expectedAnalysisId?: string): SolarAnalysisDetail {
  const detailKeys = [
    ...SUMMARY_KEYS, "persistence_schema_version", "geometry_crs", "geometry_fingerprint", "execution_fingerprint_format",
    "execution_fingerprint", "content_fingerprint", "geometry_snapshot", "result",
  ];
  if (!isRecord(value) || !exactKeys(value, detailKeys)) throw new SolarPersistenceContractError();
  const summary = parseSolarAnalysisSummary(Object.fromEntries(SUMMARY_KEYS.map((key) => [key, value[key]])), projectId, geometryId);
  if ((expectedAnalysisId !== undefined && summary.id !== expectedAnalysisId)
    || value.geometry_crs !== "EPSG:4326"
    || typeof value.geometry_fingerprint !== "string" || !HASH.test(value.geometry_fingerprint)
    || value.execution_fingerprint_format !== SOLAR_FINGERPRINT_FORMAT
    || typeof value.execution_fingerprint !== "string" || !HASH.test(value.execution_fingerprint)
    || typeof value.content_fingerprint !== "string" || !HASH.test(value.content_fingerprint)) throw new SolarPersistenceContractError();
  if (value.persistence_schema_version !== SOLAR_PERSISTENCE_SCHEMA_VERSION
    || value.result_schema_version !== SOLAR_RESULT_SCHEMA_VERSION) throw new SolarPersistenceCompatibilityError();
  const geometrySnapshot = validateSurfaceSnapshot(value.geometry_snapshot);
  const result = parseStoredSolarZonalStatistics(value.result, summary.product_id);
  if (result.schema_version !== summary.result_schema_version || result.algorithm_version !== summary.algorithm_version
    || result.product.source !== summary.source || result.product.plane !== summary.plane
    || result.product.period !== summary.period || result.product.unit !== summary.unit || result.status !== summary.data_status) {
    throw new SolarPersistenceContractError();
  }
  return {
    ...summary,
    persistence_schema_version: SOLAR_PERSISTENCE_SCHEMA_VERSION,
    geometry_crs: "EPSG:4326",
    geometry_fingerprint: value.geometry_fingerprint,
    execution_fingerprint_format: SOLAR_FINGERPRINT_FORMAT,
    execution_fingerprint: value.execution_fingerprint,
    content_fingerprint: value.content_fingerprint,
    geometry_snapshot: geometrySnapshot,
    result,
  };
}

export function solarPersistenceErrorMessage(status: number): string {
  switch (status) {
    case 401: return "La sesión GIS ha caducado o no es válida. Inicia sesión de nuevo.";
    case 403: return "La sesión actual no puede consultar o guardar este análisis.";
    case 404: return "El proyecto, la superficie, el análisis o el producto ya no está disponible.";
    case 409: return "El resultado no coincide con la geometría o la fuente disponible. Recupera la geometría y vuelve a analizar.";
    case 412: return "La superficie tiene una revisión nueva. Recupera su estado y analiza de nuevo.";
    case 413: return "La superficie supera el límite admitido para este análisis.";
    case 422: return "La solicitud de persistencia no cumple el contrato del servidor.";
    case 503: return "El servicio de persistencia o el motor solar está ocupado. Actualiza el historial antes de reintentar.";
    default: return status >= 500 ? "El servicio no pudo completar la operación solar." : "No se pudo completar la operación solar.";
  }
}

async function requestJson(path: string, init: RequestInit, requester: SolarPersistenceRequester): Promise<{ payload: unknown; response: Response }> {
  let response: Response;
  try {
    response = await requester(path, init);
  } catch (error) {
    if (init.signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
    const write = init.method === "POST";
    throw new SolarPersistenceApiError(write
      ? "No llegó la confirmación del guardado. El análisis podría haberse guardado; consulta el historial o reintenta explícitamente."
      : "No se pudo conectar con el servicio de persistencia solar.", null, write);
  }
  if (!response.ok) {
    const uncertain = init.method === "POST" && response.status >= 500;
    throw new SolarPersistenceApiError(
      uncertain
        ? "No se confirmó el guardado. Comprueba el historial antes de reintentar."
        : solarPersistenceErrorMessage(response.status),
      response.status,
      uncertain,
    );
  }
  try {
    return { payload: await response.json() as unknown, response };
  } catch {
    throw new SolarPersistenceContractError();
  }
}

function collectionPath(projectId: string, geometryId: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/geometries/${encodeURIComponent(geometryId)}/solar-analyses`;
}

export async function listSolarAnalysisSnapshots(
  identity: SolarAnalysisIdentity,
  filters: SolarHistoryFilters = {},
  requester: SolarPersistenceRequester,
  signal?: AbortSignal,
): Promise<SolarAnalysisPage> {
  const persistent = identity.persistentIdentity;
  if (!persistent) throw new SolarPersistenceContractError();
  const limit = filters.limit ?? SOLAR_HISTORY_PAGE_SIZE;
  const offset = filters.offset ?? 0;
  if (!integer(limit, 1) || limit > 100 || !integer(offset) || offset > MAX_OFFSET
    || (filters.geometryRevision !== undefined && !integer(filters.geometryRevision, 1))) throw new SolarPersistenceContractError();
  const query = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (filters.productId) query.set("product_id", filters.productId);
  if (filters.geometryRevision !== undefined) query.set("geometry_revision", String(filters.geometryRevision));
  if (filters.currentOnly !== undefined) query.set("current_only", String(filters.currentOnly));
  const { payload } = await requestJson(`${collectionPath(persistent.projectId, persistent.geometryId)}?${query}`, {
    method: "GET", headers: { Accept: "application/json" }, signal,
  }, requester);
  if (!isRecord(payload) || !Array.isArray(payload.items) || payload.limit !== limit || payload.offset !== offset
    || typeof payload.has_more !== "boolean") throw new SolarPersistenceContractError();
  const hasMore = payload.has_more;
  const nextOffset = payload.next_offset;
  if ((hasMore && (!integer(nextOffset) || nextOffset !== offset + limit || nextOffset > MAX_OFFSET)) || (!hasMore && nextOffset !== null)) {
    throw new SolarPersistenceContractError();
  }
  const items = payload.items.map((item) => parseSolarAnalysisSummary(item, persistent.projectId, persistent.geometryId));
  if (items.length > limit || items.some((item) => (filters.productId && item.product_id !== filters.productId)
    || (filters.currentOnly && !item.is_current_revision)
    || (filters.geometryRevision !== undefined && item.geometry_revision !== filters.geometryRevision))) throw new SolarPersistenceContractError();
  if (filters.currentOnly && items.some((item) => item.current_geometry_revision !== persistent.geometryRevision)) {
    throw new SolarPersistenceApiError("La revisión guardada cambió en el servidor. Recupera la geometría antes de analizar.", 412);
  }
  return { items, limit, offset, has_more: hasMore, next_offset: hasMore ? nextOffset as number : null };
}

export async function getSolarAnalysisSnapshot(
  identity: SolarAnalysisIdentity,
  analysisId: string,
  requester: SolarPersistenceRequester,
  signal?: AbortSignal,
): Promise<SolarAnalysisDetail> {
  const persistent = identity.persistentIdentity;
  if (!persistent || !UUID.test(analysisId)) throw new SolarPersistenceContractError();
  const { payload } = await requestJson(`${collectionPath(persistent.projectId, persistent.geometryId)}/${encodeURIComponent(analysisId)}`, {
    method: "GET", headers: { Accept: "application/json" }, signal,
  }, requester);
  return parseSolarAnalysisDetail(payload, persistent.projectId, persistent.geometryId, analysisId);
}

export async function saveSolarAnalysisSnapshot(
  identity: SolarAnalysisIdentity,
  productId: string,
  executionFingerprint: string,
  requester: SolarPersistenceRequester,
  signal?: AbortSignal,
): Promise<{ detail: SolarAnalysisDetail; status: number }> {
  const persistent = identity.persistentIdentity;
  if (!persistent || !nonEmpty(productId, 128) || !HASH.test(executionFingerprint)) throw new SolarPersistenceContractError();
  const { payload, response } = await requestJson(collectionPath(persistent.projectId, persistent.geometryId), {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    signal,
    body: JSON.stringify({
      geometry_revision: persistent.geometryRevision,
      product_id: productId,
      execution_fingerprint: executionFingerprint,
    }),
  }, requester);
  const detail = parseSolarAnalysisDetail(payload, persistent.projectId, persistent.geometryId);
  if (detail.geometry_revision !== persistent.geometryRevision || detail.product_id !== productId
    || detail.execution_fingerprint !== executionFingerprint) throw new SolarPersistenceContractError();
  if (response.status !== 200 && response.status !== 201) throw new SolarPersistenceContractError();
  return { detail, status: response.status };
}
