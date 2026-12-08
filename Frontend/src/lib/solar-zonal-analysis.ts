import type { GeoJSONDrawingGeometry, GeoJSONSurfaceGeometry, SurfaceGeometryType } from "@/lib/geometry-types";
import type { SolarProduct } from "@/lib/solar-products";

const MAX_EDGE_DEVIATION_TOLERANCE_M = 0.1;
const MAX_CELL_AREA_ABSOLUTE_TOLERANCE_M2 = 1e-6;
const MAX_CELL_AREA_RELATIVE_TOLERANCE = 1e-12;
const MAX_AREA_RECONCILIATION_ABSOLUTE_CAP_M2 = 1e-6;
const MAX_AREA_RECONCILIATION_RELATIVE_TOLERANCE = 5e-9;
const MAX_AREA_RECONCILIATION_ULP_MULTIPLIER = 64;

export type SolarAnalysisIdentity = {
  contextKey: string;
  key: string;
  surfaceId: string;
  geometryType: SurfaceGeometryType;
  geometryRevision: number;
  persistentIdentity?: {
    projectId: string;
    geometryId: string;
    geometryRevision: number;
  };
};

export function solarRequestGeometry(
  localGeometry: GeoJSONSurfaceGeometry | undefined,
  persisted?: { canonicalGeometry: GeoJSONDrawingGeometry; eligible: boolean; geometryChangesPending: boolean } | null,
): GeoJSONSurfaceGeometry | undefined {
  const canonical = persisted?.canonicalGeometry;
  if (persisted?.eligible && !persisted.geometryChangesPending
    && canonical && (canonical.type === "Polygon" || canonical.type === "MultiPolygon")) {
    return canonical;
  }
  return localGeometry;
}

export type SolarZonalStatistics = {
  schema_version: "1.0";
  algorithm_version: string;
  status: "available" | "partial_data" | "no_data";
  product: {
    id: string;
    title: string;
    provider: string;
    provider_version: string;
    dataset_release: string;
    source: "ERA5" | "SARAH3";
    variable: string;
    plane: "horizontal" | "optimal_surface_tilt";
    period: string;
    unit: string;
    catalog_unit: string;
    catalog_expected_geotiff_unit_tag: string;
    nodata_value: number;
    pixel_interpretation: string;
    crs: string;
    resolution_degrees: number;
    license: string;
    attribution: string;
    provenance_url: string;
    assumptions: string[];
  };
  source_raster_metadata: { observed_unit_tag: string | null; pixel_interpretation: string; data_type: string };
  source_file_identity: { filename: string; size_bytes: number; sha256: string; catalog_manifest_sha256: string; verification: string };
  method: {
    weighting: string;
    area: string;
    raster_read: string;
    boundary_semantics: string;
    accumulation: string;
    edge_densification: string;
    sampled_projected_edge_deviation_tolerance_m: number;
    minimum_cell_intersection_area_m2: { absolute: number; relative_to_cell: number; relative_to_total_geometry: number };
    area_reconciliation_tolerance: { absolute_cap_m2: number; relative: number; ulp_multiplier: number; formula: string };
  };
  statistics: {
    weighted_mean: number | null;
    minimum: number | null;
    maximum: number | null;
    population_weighted_variance: number | null;
    population_weighted_standard_deviation: number | null;
  };
  coverage: {
    total_geometry_area_m2: number;
    within_raster_area_m2: number;
    valid_surface_area_m2: number;
    nodata_area_m2: number;
    outside_raster_area_m2: number;
    raster_extent_percent: number;
    valid_surface_percent: number;
    valid_within_extent_percent: number;
  };
  quality: { intersected_unique_cell_count: number; candidate_cell_count: number; valid_cell_count: number; nodata_cell_count: number };
  representativeness: {
    state: "none" | "single_cell" | "multiple_cells";
    native_grid_resolution_degrees: number;
    approximate_cell_dimensions_at_intersection_centroid_m: { east_west_m: number; north_south_m: number } | null;
    warnings: string[];
  };
  warnings: string[];
};

export type SolarAnalysisState =
  | { status: "idle" }
  | { status: "calculating" }
  | { status: "completed"; result: SolarZonalStatistics; executionFingerprint: string | null }
  | { status: "error" | "cancelled"; message: string; previousResult?: SolarZonalStatistics; previousExecutionFingerprint?: string | null };

export type SolarActiveRequest = {
  surfaceId: string;
  identityKey: string;
  productId: string;
  productTitle: string;
};

export type SolarAnalysisRequester = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export class SolarAnalysisContractError extends Error {
  constructor() {
    super("The solar response does not match the supported contract.");
    this.name = "SolarAnalysisContractError";
  }
}

class SolarAnalysisRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolarAnalysisRequestError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function finite(value: unknown, minimum = Number.NEGATIVE_INFINITY): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function stringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(nonEmpty);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function near(a: number, b: number, scale = Math.max(Math.abs(a), Math.abs(b), 1)): boolean {
  return Math.abs(a - b) <= Math.max(1e-10, scale * 1e-9);
}

function areaTolerance(area: number, cap: number, relative: number, ulpMultiplier: number): number {
  const exponent = area > 0 ? Math.floor(Math.log2(area)) : -1074;
  const ulp = exponent < -1022 ? Number.MIN_VALUE : 2 ** (exponent - 52);
  return Math.max(ulpMultiplier * ulp, Math.min(cap, relative * area));
}

function validStats(value: unknown, status: SolarZonalStatistics["status"]): SolarZonalStatistics["statistics"] | null {
  if (!isRecord(value) || !exactKeys(value, [
    "weighted_mean", "minimum", "maximum", "population_weighted_variance", "population_weighted_standard_deviation",
  ])) return null;
  const fields = [value.weighted_mean, value.minimum, value.maximum, value.population_weighted_variance, value.population_weighted_standard_deviation];
  if (status === "no_data") {
    return fields.every((field) => field === null)
      ? value as SolarZonalStatistics["statistics"]
      : null;
  }
  if (!fields.every((field) => finite(field))) return null;
  const mean = value.weighted_mean as number;
  const minimum = value.minimum as number;
  const maximum = value.maximum as number;
  const variance = value.population_weighted_variance as number;
  const deviation = value.population_weighted_standard_deviation as number;
  if (minimum > maximum || mean < minimum - Math.max(1e-9, Math.abs(minimum) * 1e-9)
    || mean > maximum + Math.max(1e-9, Math.abs(maximum) * 1e-9)
    || variance < 0 || deviation < 0 || !near(deviation * deviation, variance)) return null;
  return value as SolarZonalStatistics["statistics"];
}

function validateProductIdentity(value: unknown, product?: SolarProduct): SolarZonalStatistics["product"] | null {
  const keys = [
    "id", "title", "provider", "provider_version", "dataset_release", "source", "variable", "plane", "period", "unit",
    "catalog_unit", "catalog_expected_geotiff_unit_tag", "nodata_value", "pixel_interpretation", "crs", "resolution_degrees",
    "license", "attribution", "provenance_url", "assumptions",
  ];
  if (!isRecord(value) || !exactKeys(value, keys) || !stringList(value.assumptions)) return null;
  if (value.variable !== "global_solar_irradiation"
    || (value.source !== "ERA5" && value.source !== "SARAH3")
    || (value.plane !== "horizontal" && value.plane !== "optimal_surface_tilt")) return null;
  if (product && (value.id !== product.id || value.title !== product.title || value.provider !== product.provider
    || value.provider_version !== product.provider_version || value.dataset_release !== product.dataset_release
    || value.source !== product.source || value.plane !== product.plane
    || value.period !== product.period || value.unit !== product.analytical_unit || value.catalog_unit !== product.catalog_unit
    || value.catalog_expected_geotiff_unit_tag !== product.geotiff_unit || value.nodata_value !== product.nodata
    || value.pixel_interpretation !== product.pixel_interpretation || value.crs !== product.crs
    || value.resolution_degrees !== product.grid_resolution_degrees || value.license !== product.license
    || value.attribution !== product.attribution || value.provenance_url !== product.provenance_url)) return null;
  if (!nonEmpty(value.title) || !nonEmpty(value.provider) || !nonEmpty(value.provider_version) || !nonEmpty(value.dataset_release)
    || !nonEmpty(value.unit) || !nonEmpty(value.catalog_unit) || !nonEmpty(value.catalog_expected_geotiff_unit_tag)
    || !finite(value.nodata_value) || !nonEmpty(value.pixel_interpretation) || !nonEmpty(value.crs)
    || !finite(value.resolution_degrees, Number.MIN_VALUE) || !nonEmpty(value.license)
    || !nonEmpty(value.attribution) || !nonEmpty(value.provenance_url)) return null;
  return value as SolarZonalStatistics["product"];
}

/** Runtime validation for the exact public solar response; it does not recalculate raster statistics. */
export function parseSolarZonalStatistics(value: unknown, product?: SolarProduct): SolarZonalStatistics {
  const rootKeys = ["schema_version", "algorithm_version", "status", "product", "source_raster_metadata", "source_file_identity", "method", "statistics", "coverage", "quality", "representativeness", "warnings"];
  if (!isRecord(value) || !exactKeys(value, rootKeys) || value.schema_version !== "1.0"
    || !nonEmpty(value.algorithm_version) || value.algorithm_version.length > 64
    || (value.status !== "available" && value.status !== "partial_data" && value.status !== "no_data")
    || !stringList(value.warnings)) throw new SolarAnalysisContractError();
  const status = value.status;
  const productIdentity = validateProductIdentity(value.product, product);
  if (!productIdentity) throw new SolarAnalysisContractError();

  const raster = value.source_raster_metadata;
  if (!isRecord(raster) || !exactKeys(raster, ["observed_unit_tag", "pixel_interpretation", "data_type"])
    || !(raster.observed_unit_tag === null || typeof raster.observed_unit_tag === "string")
    || raster.pixel_interpretation !== productIdentity.pixel_interpretation || !nonEmpty(raster.data_type)
    || (product && raster.data_type !== product.data_type)) {
    throw new SolarAnalysisContractError();
  }
  const source = value.source_file_identity;
  if (!isRecord(source) || !exactKeys(source, ["filename", "size_bytes", "sha256", "catalog_manifest_sha256", "verification"])
    || !nonEmpty(source.filename) || source.filename.includes("/") || source.filename.includes("\\")
    || !integer(source.size_bytes) || typeof source.sha256 !== "string" || !/^[a-f\d]{64}$/.test(source.sha256)
    || typeof source.catalog_manifest_sha256 !== "string" || !/^[a-f\d]{64}$/.test(source.catalog_manifest_sha256)
    || !nonEmpty(source.verification)) throw new SolarAnalysisContractError();

  const method = value.method;
  if (!isRecord(method) || !exactKeys(method, [
    "weighting", "area", "raster_read", "boundary_semantics", "accumulation", "edge_densification",
    "sampled_projected_edge_deviation_tolerance_m", "minimum_cell_intersection_area_m2", "area_reconciliation_tolerance",
  ]) || ![method.weighting, method.area, method.raster_read, method.boundary_semantics, method.accumulation, method.edge_densification].every(nonEmpty)
    || !finite(method.sampled_projected_edge_deviation_tolerance_m, 0)
    || method.sampled_projected_edge_deviation_tolerance_m > MAX_EDGE_DEVIATION_TOLERANCE_M) throw new SolarAnalysisContractError();
  const minIntersection = method.minimum_cell_intersection_area_m2;
  if (!isRecord(minIntersection) || !exactKeys(minIntersection, ["absolute", "relative_to_cell", "relative_to_total_geometry"])
    || !finite(minIntersection.absolute, 0) || minIntersection.absolute > MAX_CELL_AREA_ABSOLUTE_TOLERANCE_M2
    || !finite(minIntersection.relative_to_cell, 0) || minIntersection.relative_to_cell > MAX_CELL_AREA_RELATIVE_TOLERANCE
    || !finite(minIntersection.relative_to_total_geometry, 0) || minIntersection.relative_to_total_geometry > MAX_CELL_AREA_RELATIVE_TOLERANCE) {
    throw new SolarAnalysisContractError();
  }
  const tolerance = method.area_reconciliation_tolerance;
  if (!isRecord(tolerance) || !exactKeys(tolerance, ["absolute_cap_m2", "relative", "ulp_multiplier", "formula"])
    || !finite(tolerance.absolute_cap_m2, 0) || tolerance.absolute_cap_m2 > MAX_AREA_RECONCILIATION_ABSOLUTE_CAP_M2
    || !finite(tolerance.relative, 0) || tolerance.relative > MAX_AREA_RECONCILIATION_RELATIVE_TOLERANCE
    || !finite(tolerance.ulp_multiplier, 1) || tolerance.ulp_multiplier > MAX_AREA_RECONCILIATION_ULP_MULTIPLIER
    || !nonEmpty(tolerance.formula) || tolerance.formula.length > 256) throw new SolarAnalysisContractError();

  const statistics = validStats(value.statistics, status);
  if (!statistics) throw new SolarAnalysisContractError();
  const coverage = value.coverage;
  const coverageKeys = ["total_geometry_area_m2", "within_raster_area_m2", "valid_surface_area_m2", "nodata_area_m2", "outside_raster_area_m2", "raster_extent_percent", "valid_surface_percent", "valid_within_extent_percent"];
  if (!isRecord(coverage) || !exactKeys(coverage, coverageKeys)
    || !coverageKeys.every((key) => finite(coverage[key], 0))
    || (coverage.total_geometry_area_m2 as number) <= 0
    || [coverage.raster_extent_percent, coverage.valid_surface_percent, coverage.valid_within_extent_percent].some((percent) => (percent as number) > 100)) {
    throw new SolarAnalysisContractError();
  }
  const totalArea = coverage.total_geometry_area_m2 as number;
  const allowedAreaError = areaTolerance(totalArea, tolerance.absolute_cap_m2 as number, tolerance.relative as number, tolerance.ulp_multiplier as number);
  const withinArea = coverage.within_raster_area_m2 as number;
  const validArea = coverage.valid_surface_area_m2 as number;
  const noDataArea = coverage.nodata_area_m2 as number;
  const outsideArea = coverage.outside_raster_area_m2 as number;
  if (withinArea > totalArea + allowedAreaError || validArea + noDataArea > withinArea + allowedAreaError
    || outsideArea > totalArea + allowedAreaError
    || Math.abs(withinArea + outsideArea - totalArea) > allowedAreaError
    || Math.abs(validArea + noDataArea - withinArea) > allowedAreaError) throw new SolarAnalysisContractError();
  const ratio = (numerator: number, denominator: number) => denominator === 0 ? 0 : 100 * numerator / denominator;
  if (!near(coverage.raster_extent_percent as number, ratio(withinArea, totalArea), 100)
    || !near(coverage.valid_surface_percent as number, ratio(validArea, totalArea), 100)
    || !near(coverage.valid_within_extent_percent as number, ratio(validArea, withinArea), 100)) throw new SolarAnalysisContractError();

  const quality = value.quality;
  if (!isRecord(quality) || !exactKeys(quality, ["intersected_unique_cell_count", "candidate_cell_count", "valid_cell_count", "nodata_cell_count"])
    || ![quality.intersected_unique_cell_count, quality.candidate_cell_count, quality.valid_cell_count, quality.nodata_cell_count].every(integer)
    || (quality.intersected_unique_cell_count as number) !== (quality.valid_cell_count as number) + (quality.nodata_cell_count as number)
    || (quality.candidate_cell_count as number) < (quality.intersected_unique_cell_count as number)) throw new SolarAnalysisContractError();
  const validCells = quality.valid_cell_count as number;
  if ((validCells === 0) !== (status === "no_data")
    || (status === "available" && Math.abs(validArea - totalArea) > allowedAreaError)
    || (status === "partial_data" && (validArea <= 0 || totalArea - validArea <= allowedAreaError))) throw new SolarAnalysisContractError();

  const representative = value.representativeness;
  if (!isRecord(representative) || !exactKeys(representative, [
    "state", "native_grid_resolution_degrees", "approximate_cell_dimensions_at_intersection_centroid_m", "warnings",
  ]) || !["none", "single_cell", "multiple_cells"].includes(String(representative.state))
    || representative.native_grid_resolution_degrees !== productIdentity.resolution_degrees || !stringList(representative.warnings)) {
    throw new SolarAnalysisContractError();
  }
  const expectedRepresentativeness = validCells === 0 ? "none" : validCells === 1 ? "single_cell" : "multiple_cells";
  if (representative.state !== expectedRepresentativeness) throw new SolarAnalysisContractError();
  const dimensions = representative.approximate_cell_dimensions_at_intersection_centroid_m;
  if (dimensions !== null && (!isRecord(dimensions) || !exactKeys(dimensions, ["east_west_m", "north_south_m"])
    || !finite(dimensions.east_west_m, Number.MIN_VALUE) || !finite(dimensions.north_south_m, Number.MIN_VALUE))) {
    throw new SolarAnalysisContractError();
  }
  if (validCells === 1 && !representative.warnings.some((warning) => warning.includes("native raster cell"))) {
    throw new SolarAnalysisContractError();
  }

  return value as SolarZonalStatistics;
}

export function isSolarProductAnalyticallyAvailable(product: SolarProduct): boolean {
  return product.variable === "global_solar_irradiation"
    && product.analytical_eligible
    && product.availability.state === "installed_verified"
    && product.availability.installed
    && product.availability.verified
    && product.analytical_unit === "kWh/m²/year";
}

/** Validate an immutable result snapshot without depending on the live product catalog. */
export function parseStoredSolarZonalStatistics(value: unknown, expectedProductId: string): SolarZonalStatistics {
  if (!isRecord(value) || value.schema_version !== "1.0" || !isRecord(value.product)
    || value.product.id !== expectedProductId) throw new SolarAnalysisContractError();
  return parseSolarZonalStatistics(value);
}

export function createSolarAnalysisIdentity(
  contextKey: string,
  surfaceId: string,
  geometryType: SurfaceGeometryType,
  geometryRevision: number,
  persistentIdentity?: SolarAnalysisIdentity["persistentIdentity"],
): SolarAnalysisIdentity {
  const key = JSON.stringify([
    contextKey,
    surfaceId,
    geometryType,
    geometryRevision,
    persistentIdentity?.projectId ?? null,
    persistentIdentity?.geometryId ?? null,
    persistentIdentity?.geometryRevision ?? null,
  ]);
  return { contextKey, key, surfaceId, geometryType, geometryRevision, ...(persistentIdentity ? { persistentIdentity } : {}) };
}

function cacheKey(identityKey: string, productId: string): string {
  return JSON.stringify([identityKey, productId]);
}

function requestGeometry(geometry: GeoJSONSurfaceGeometry): GeoJSONSurfaceGeometry {
  return JSON.parse(JSON.stringify({ type: geometry.type, coordinates: geometry.coordinates })) as GeoJSONSurfaceGeometry;
}

function errorMessage(status: number, retryAfter: string | null): string {
  switch (status) {
    case 401: return "La sesión GIS ha caducado o no es válida. Inicia sesión de nuevo.";
    case 403: return "La sesión actual no puede solicitar análisis solares.";
    case 404: return "El producto seleccionado no existe en el catálogo solar.";
    case 409: return "El producto solar es conocido, pero ahora no está habilitado o verificado para análisis.";
    case 413: return "La superficie supera el presupuesto de cálculo permitido. Prueba con un área más pequeña.";
    case 422: return "La geometría o la solicitud no es válida para el análisis solar.";
    case 503: {
      const seconds = retryAfter && /^\d+$/.test(retryAfter) ? Number(retryAfter) : null;
      return seconds && seconds > 0
        ? "El motor solar está ocupado. Puedes volver a intentarlo en aproximadamente " + seconds + " s."
        : "El motor solar está ocupado. Puedes volver a intentarlo más tarde.";
    }
    default: return status >= 500 ? "No se pudo procesar el análisis solar." : "No se pudo completar la solicitud solar.";
  }
}

type ActiveEntry = {
  id: number;
  identity: SolarAnalysisIdentity;
  product: SolarProduct;
  controller: AbortController;
  key: string;
};

type StoredResult = { surfaceId: string; identityKey: string; result: SolarZonalStatistics; executionFingerprint: string | null };
type StoredMessage = { surfaceId: string; identityKey: string; status: "error" | "cancelled"; message: string };

/** In-memory, single-flight cache scoped to one editable GIS context. */
export class SolarAnalysisController {
  private readonly request: SolarAnalysisRequester;
  private contextKey = "";
  private surfaceKeys = new Map<string, string>();
  private results = new Map<string, StoredResult>();
  private messages = new Map<string, StoredMessage>();
  private active: ActiveEntry | null = null;
  private requestId = 0;
  private version = 0;
  private listeners = new Set<() => void>();

  constructor(request: SolarAnalysisRequester) {
    this.request = request;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): number => this.version;

  getActiveRequest = (): SolarActiveRequest | null => this.active ? ({
    surfaceId: this.active.identity.surfaceId,
    identityKey: this.active.identity.key,
    productId: this.active.product.id,
    productTitle: this.active.product.title,
  }) : null;

  updateSnapshot(contextKey: string, identities: readonly SolarAnalysisIdentity[]): void {
    const changedContext = this.contextKey !== contextKey;
    if (changedContext) {
      this.abortActive();
      this.results.clear();
      this.messages.clear();
      this.contextKey = contextKey;
    }
    const next = new Map(identities.map((identity) => [identity.surfaceId, identity.key]));
    const changed = changedContext || next.size !== this.surfaceKeys.size
      || [...next].some(([id, key]) => this.surfaceKeys.get(id) !== key);
    if (!changed) return;
    this.surfaceKeys = next;
    for (const [key, entry] of this.results) {
      if (next.get(entry.surfaceId) !== entry.identityKey) this.results.delete(key);
    }
    for (const [key, entry] of this.messages) {
      if (next.get(entry.surfaceId) !== entry.identityKey) this.messages.delete(key);
    }
    if (this.active && next.get(this.active.identity.surfaceId) !== this.active.identity.key) this.abortActive();
    this.notify();
  }

  stateFor(identity: SolarAnalysisIdentity, productId: string): SolarAnalysisState {
    if (!this.isIdentityCurrent(identity)) return { status: "idle" };
    const key = cacheKey(identity.key, productId);
    if (this.active?.key === key) return { status: "calculating" };
    const message = this.messages.get(key);
    const result = this.results.get(key);
    if (message) return {
      status: message.status,
      message: message.message,
      ...(result ? { previousResult: result.result, previousExecutionFingerprint: result.executionFingerprint } : {}),
    };
    return result ? {
      status: "completed",
      result: result.result,
      executionFingerprint: result.executionFingerprint,
    } : { status: "idle" };
  }

  waitForCompletion(identity: SolarAnalysisIdentity, productId: string): Promise<SolarAnalysisState> {
    return new Promise((resolve) => {
      let done = false;
      let unsubscribe: () => void = () => {};
      const finish = (state: SolarAnalysisState) => {
        if (done) return;
        done = true;
        unsubscribe();
        resolve(state);
      };
      const check = () => {
        if (!this.isIdentityCurrent(identity)) {
          finish({ status: "cancelled", message: "La identidad de la superficie cambió durante el análisis." });
          return;
        }
        const state = this.stateFor(identity, productId);
        if (state.status !== "idle" && state.status !== "calculating") finish(state);
        else if (state.status === "idle") {
          const active = this.getActiveRequest();
          if (!active || active.identityKey !== identity.key || active.productId !== productId) finish(state);
        }
      };
      unsubscribe = this.subscribe(check);
      check();
    });
  }

  analyze(identity: SolarAnalysisIdentity, geometry: GeoJSONSurfaceGeometry, product: SolarProduct, force = false): boolean {
    if (!this.isIdentityCurrent(identity) || !isSolarProductAnalyticallyAvailable(product)) return false;
    if (this.active) return false;
    const key = cacheKey(identity.key, product.id);
    if (!force && this.results.has(key)) return false;
    this.messages.delete(key);
    const entry: ActiveEntry = { id: ++this.requestId, identity, product, controller: new AbortController(), key };
    this.active = entry;
    this.notify();
    const geometryCopy = requestGeometry(geometry);
    void this.execute(entry, geometryCopy);
    return true;
  }

  cancel(): void {
    const entry = this.active;
    if (!entry) return;
    entry.controller.abort();
    this.active = null;
    this.messages.set(entry.key, {
      surfaceId: entry.identity.surfaceId,
      identityKey: entry.identity.key,
      status: "cancelled",
      message: "Se canceló la espera del análisis. El servidor podría terminar el cálculo que ya había comenzado.",
    });
    this.notify();
  }

  dispose(): void {
    this.abortActive();
    this.listeners.clear();
  }

  private async execute(entry: ActiveEntry, geometry: GeoJSONSurfaceGeometry): Promise<void> {
    try {
      const response = await this.request("/api/solar/zonal-statistics", {
        method: "POST",
        credentials: "same-origin",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ geometry, product_id: entry.product.id }),
        signal: entry.controller.signal,
      });
      if (!this.isEntryCurrent(entry)) return;
      if (!response.ok) throw new SolarAnalysisRequestError(errorMessage(response.status, response.headers.get("Retry-After")));
      const payload: unknown = await response.json();
      if (!this.isEntryCurrent(entry)) return;
      const result = parseSolarZonalStatistics(payload, entry.product);
      const fingerprint = response.headers.get("X-Solar-Execution-Fingerprint");
      const executionFingerprint = fingerprint && /^[a-f\d]{64}$/.test(fingerprint) ? fingerprint : null;
      if (!this.isEntryCurrent(entry)) return;
      this.results.set(entry.key, {
        surfaceId: entry.identity.surfaceId,
        identityKey: entry.identity.key,
        result,
        executionFingerprint,
      });
      this.messages.delete(entry.key);
      while (this.results.size > 128) this.results.delete(this.results.keys().next().value as string);
    } catch (error) {
      if (!this.isEntryCurrent(entry)) return;
      this.messages.set(entry.key, {
        surfaceId: entry.identity.surfaceId,
        identityKey: entry.identity.key,
        status: "error",
        message: error instanceof SolarAnalysisContractError
          ? "La respuesta del backend no coincide con el contrato solar esperado. Actualiza el catálogo o informa del problema."
          : error instanceof SolarAnalysisRequestError
            ? error.message
            : "No se pudo conectar con el servicio de análisis solar. Comprueba la conexión e inténtalo de nuevo.",
      });
    } finally {
      if (this.active === entry) {
        this.active = null;
        this.notify();
      }
    }
  }

  private isIdentityCurrent(identity: SolarAnalysisIdentity): boolean {
    return identity.contextKey === this.contextKey && this.surfaceKeys.get(identity.surfaceId) === identity.key;
  }

  private isEntryCurrent(entry: ActiveEntry): boolean {
    return this.active === entry && entry.id === this.requestId && !entry.controller.signal.aborted && this.isIdentityCurrent(entry.identity);
  }

  private abortActive(): void {
    this.active?.controller.abort();
    this.active = null;
  }

  private notify(): void {
    this.version += 1;
    this.listeners.forEach((listener) => listener());
  }
}
