import { appPath } from "./app-path.ts";

export type SolarSource = "ERA5" | "SARAH3";
export type SolarPlane = "horizontal" | "optimal_surface_tilt";
export type SolarAvailabilityState =
  | "not_installed"
  | "installation_incomplete"
  | "installed_unverified"
  | "installed_verified"
  | "corrupt_or_incompatible"
  | "storage_unavailable";
export type SolarSemanticStatus = "approved" | "pending_review";
export type SolarCartographicStatus = "not_authorized" | "raster_not_verified" | "publication_missing" | "published";
export type SolarWmsStatus = "disabled" | "loading" | "image-received" | "within-extent" | "outside-extent" | "publication-unavailable" | "error";

export type SolarBounds = { west: number; south: number; east: number; north: number };
export type SolarLegendStop = { value: number; color: string };
export type SolarLegend = {
  minimum: number;
  maximum: number;
  unit: string;
  stops: SolarLegendStop[];
  nodata: "transparent";
  out_of_range: "clamp_to_endpoint_color";
};
export type SolarAvailability = {
  state: SolarAvailabilityState;
  installed: boolean;
  verified: boolean;
  message: string;
};
export type SolarCartographic = {
  eligible: boolean;
  available: boolean;
  status: SolarCartographicStatus;
  wms_layer_name: string | null;
  wms_service_url: string | null;
  style_id: string | null;
  legend: SolarLegend | null;
};
export type SolarProduct = {
  id: string;
  title: string;
  provider: string;
  provider_version: string;
  dataset_release: string;
  variable: string;
  source: SolarSource;
  plane: SolarPlane;
  period: string;
  catalog_unit: string;
  geotiff_unit: string;
  analytical_unit: string | null;
  semantic_status: SolarSemanticStatus;
  semantic_rationale: string;
  crs: string;
  grid_resolution_degrees: number;
  resolution_kind: "published_grid_spacing";
  width: number;
  height: number;
  band_count: number;
  data_type: string;
  geographic_extent: SolarBounds;
  nodata: number;
  pixel_interpretation: string;
  assumptions: string[];
  license: string;
  attribution: string;
  provenance_url: string;
  availability: SolarAvailability;
  warnings: string[];
  analytical_eligible: boolean;
  cartographic: SolarCartographic;
};
export type SolarProductCatalog = { schema_version: "1.0"; analysis_algorithm_version: string; products: SolarProduct[] };

export type SolarCatalogState =
  | { status: "loading"; products: []; message: string }
  | { status: "available"; products: SolarProduct[]; analysisAlgorithmVersion: string; message: "" }
  | { status: "session-invalid" | "not-authorized" | "network-error" | "invalid-response"; products: []; message: string };

const AVAILABILITY_STATES: readonly SolarAvailabilityState[] = [
  "not_installed", "installation_incomplete", "installed_unverified", "installed_verified", "corrupt_or_incompatible", "storage_unavailable",
];
const CARTOGRAPHIC_STATUSES: readonly SolarCartographicStatus[] = ["not_authorized", "raster_not_verified", "publication_missing", "published"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function stringArray(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`Campo solar inválido: ${key}`);
  return value;
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Campo solar inválido: ${key}`);
  return value;
}

function productIdFor(variable: string, source: SolarSource, plane: SolarPlane, period: string): string | null {
  const group = variable === "global_solar_irradiation"
    ? "annual_irradiation"
    : variable === "specific_pv_energy_yield" ? "pv_energy_yield" : null;
  return group ? `pvgis6.${group}.${source.toLowerCase()}.${plane}.${period}` : null;
}

function expectedWmsLayerName(productId: string): string {
  return `solar_${productId.slice("pvgis6.".length).replace(/[.-]/g, "_")}`;
}

function parseBounds(value: unknown): SolarBounds {
  if (!isRecord(value)) throw new Error("Extensión solar inválida");
  const { west, south, east, north } = value;
  if (!isFiniteNumber(west) || !isFiniteNumber(south) || !isFiniteNumber(east) || !isFiniteNumber(north)
    || west < -180 || east > 180 || west >= east
    || south < -90 || north > 90 || south >= north) {
    throw new Error("Extensión solar inválida");
  }
  return { west, south, east, north };
}

function parseAvailability(value: unknown): SolarAvailability {
  if (!isRecord(value)) throw new Error("Disponibilidad solar inválida");
  const { state, installed, verified } = value;
  if (typeof state !== "string" || !AVAILABILITY_STATES.includes(state as SolarAvailabilityState)
    || typeof installed !== "boolean" || typeof verified !== "boolean") {
    throw new Error("Disponibilidad solar inválida");
  }
  const message = requiredString(value, "message");
  const expectedFlags: Record<SolarAvailabilityState, [boolean, boolean]> = {
    not_installed: [false, false],
    installation_incomplete: [false, false],
    installed_unverified: [true, false],
    installed_verified: [true, true],
    corrupt_or_incompatible: [true, false],
    storage_unavailable: [false, false],
  };
  if (installed !== expectedFlags[state as SolarAvailabilityState][0] || verified !== expectedFlags[state as SolarAvailabilityState][1]) {
    throw new Error("Estado de disponibilidad solar incompatible");
  }
  return { state: state as SolarAvailabilityState, installed, verified, message };
}

function parseLegend(value: unknown, analyticalUnit: string | null): SolarLegend {
  if (!isRecord(value) || !isFiniteNumber(value.minimum) || !isFiniteNumber(value.maximum)
    || value.minimum >= value.maximum || typeof value.unit !== "string"
    || value.nodata !== "transparent" || value.out_of_range !== "clamp_to_endpoint_color"
    || !Array.isArray(value.stops) || value.stops.length < 2) {
    throw new Error("Leyenda solar inválida");
  }
  if (analyticalUnit !== null && analyticalUnit !== value.unit) throw new Error("Unidad de leyenda incompatible con el producto");
  const stops: SolarLegendStop[] = [];
  for (const candidate of value.stops) {
    if (!isRecord(candidate) || !isFiniteNumber(candidate.value)
      || typeof candidate.color !== "string" || !/^#[\da-f]{6}$/i.test(candidate.color)) {
      throw new Error("Parada de leyenda solar inválida");
    }
    if (stops.length > 0 && candidate.value <= stops[stops.length - 1].value) throw new Error("Las paradas de leyenda deben estar ordenadas");
    stops.push({ value: candidate.value, color: candidate.color });
  }
  if (stops[0].value !== value.minimum || stops[stops.length - 1].value !== value.maximum) {
    throw new Error("Extremos de leyenda incompatibles con sus paradas");
  }
  return {
    minimum: value.minimum,
    maximum: value.maximum,
    unit: value.unit,
    stops,
    nodata: "transparent",
    out_of_range: "clamp_to_endpoint_color",
  };
}

function parseProduct(value: unknown): SolarProduct {
  if (!isRecord(value)) throw new Error("Producto solar inválido");
  const id = requiredString(value, "id");
  const title = requiredString(value, "title");
  const variable = requiredString(value, "variable");
  const source = value.source;
  const plane = value.plane;
  const period = requiredString(value, "period");
  if ((source !== "ERA5" && source !== "SARAH3")
    || (plane !== "horizontal" && plane !== "optimal_surface_tilt")
    || period !== "2014-2024"
    || productIdFor(variable, source, plane, period) !== id) {
    throw new Error("Identidad de producto solar incompatible");
  }

  const analyticalUnit = value.analytical_unit;
  const semanticStatus = value.semantic_status;
  if ((analyticalUnit !== null && typeof analyticalUnit !== "string")
    || (semanticStatus !== "approved" && semanticStatus !== "pending_review")) {
    throw new Error("Semántica solar inválida");
  }
  const gridResolution = value.grid_resolution_degrees;
  if (!isFiniteNumber(gridResolution) || gridResolution <= 0 || gridResolution > 180) throw new Error("Resolución solar inválida");
  const provider = requiredString(value, "provider");
  const providerVersion = requiredString(value, "provider_version");
  const datasetRelease = requiredString(value, "dataset_release");
  const catalogUnit = requiredString(value, "catalog_unit");
  const geotiffUnit = requiredString(value, "geotiff_unit");
  const semanticRationale = requiredString(value, "semantic_rationale");
  const crs = requiredString(value, "crs");
  const resolutionKind = value.resolution_kind;
  const width = value.width;
  const height = value.height;
  const bandCount = value.band_count;
  const dataType = requiredString(value, "data_type");
  const nodata = value.nodata;
  const pixelInterpretation = requiredString(value, "pixel_interpretation");
  const assumptions = stringArray(value.assumptions, "assumptions");
  const warnings = stringArray(value.warnings, "warnings");
  if (provider !== "European Commission, Joint Research Centre" || providerVersion !== "6" || datasetRelease !== "1.0.0"
    || resolutionKind !== "published_grid_spacing" || !positiveInteger(width) || !positiveInteger(height)
    || !positiveInteger(bandCount) || !isFiniteNumber(nodata) || !/^EPSG:\d+$/.test(crs)
    || dataType !== "Float32" || pixelInterpretation !== "Area") {
    throw new Error("Metadatos técnicos solares incompatibles");
  }
  const license = requiredString(value, "license");
  const attribution = requiredString(value, "attribution");
  const provenanceUrl = requiredString(value, "provenance_url");
  let provenance: URL;
  try { provenance = new URL(provenanceUrl); } catch { throw new Error("Procedencia solar inválida"); }
  if (provenance.protocol !== "https:") throw new Error("La procedencia solar debe usar HTTPS");

  const availability = parseAvailability(value.availability);
  const analyticalEligible = value.analytical_eligible;
  if (typeof analyticalEligible !== "boolean") throw new Error("Elegibilidad analítica inválida");
  const bounds = parseBounds(value.geographic_extent);
  const expectedGrid = source === "ERA5"
    ? { resolution: 0.1, width: 3600, height: 1325, extent: { west: -180, south: -57.5, east: 180, north: 75 } }
    : { resolution: 0.05, width: 2600, height: 2450, extent: { west: -65, south: -57.5, east: 65, north: 65 } };
  if (gridResolution !== expectedGrid.resolution || width !== expectedGrid.width || height !== expectedGrid.height
    || Object.entries(expectedGrid.extent).some(([key, expected]) => bounds[key as keyof SolarBounds] !== expected)) {
    throw new Error("La cuadrícula solar no coincide con la fuente declarada");
  }
  const isIrradiation = variable === "global_solar_irradiation";
  if (isIrradiation
    ? catalogUnit !== "kWh/m²" || geotiffUnit !== "kWh/m²/year" || analyticalUnit !== "kWh/m²/year" || semanticStatus !== "approved"
    : catalogUnit !== "kWh/kWp" || geotiffUnit !== "kWh/year" || analyticalUnit !== null || semanticStatus !== "pending_review") {
    throw new Error("La semántica solar no coincide con la variable");
  }
  if (!isRecord(value.cartographic)) throw new Error("Publicación cartográfica solar inválida");
  const cartographicValue = value.cartographic;
  const eligible = cartographicValue.eligible;
  const available = cartographicValue.available;
  const status = cartographicValue.status;
  if (typeof eligible !== "boolean" || typeof available !== "boolean"
    || typeof status !== "string" || !CARTOGRAPHIC_STATUSES.includes(status as SolarCartographicStatus)) {
    throw new Error("Publicación cartográfica solar inválida");
  }

  const wmsLayerName = cartographicValue.wms_layer_name;
  const wmsServiceUrl = cartographicValue.wms_service_url;
  const styleId = cartographicValue.style_id;
  if (eligible !== isIrradiation) throw new Error("Autorización cartográfica incompatible con la variable");
  if (analyticalEligible !== (availability.verified && semanticStatus === "approved")) {
    throw new Error("Elegibilidad analítica incompatible con verificación y semántica");
  }

  let cartographic: SolarCartographic;
  if (!eligible) {
    if (status !== "not_authorized" || available || wmsLayerName !== null || wmsServiceUrl !== null || styleId !== null || cartographicValue.legend !== null) {
      throw new Error("El producto no autorizado contiene datos de publicación");
    }
    cartographic = { eligible, available, status: "not_authorized", wms_layer_name: null, wms_service_url: null, style_id: null, legend: null };
  } else {
    if (typeof wmsLayerName !== "string" || wmsLayerName !== expectedWmsLayerName(id)
      || wmsServiceUrl !== "/qgis/ogc/solar"
      || typeof styleId !== "string" || styleId.trim() === ""
      || status === "not_authorized") {
      throw new Error("Servicio cartográfico solar incompatible");
    }
    const legend = parseLegend(cartographicValue.legend, typeof analyticalUnit === "string" ? analyticalUnit : null);
    if (available !== (status === "published")
      || (status === "published" && !availability.verified)
      || (status === "raster_not_verified" && availability.verified)
      || (status === "publication_missing" && !availability.verified)) {
      throw new Error("Estado de publicación solar incompatible");
    }
    cartographic = {
      eligible,
      available,
      status: status as SolarCartographicStatus,
      wms_layer_name: wmsLayerName,
      wms_service_url: wmsServiceUrl,
      style_id: styleId,
      legend,
    };
  }

  return {
    id, title, provider, provider_version: providerVersion, dataset_release: datasetRelease,
    variable, source, plane, period, catalog_unit: catalogUnit, geotiff_unit: geotiffUnit,
    analytical_unit: typeof analyticalUnit === "string" ? analyticalUnit : null,
    semantic_status: semanticStatus, semantic_rationale: semanticRationale, crs,
    grid_resolution_degrees: gridResolution, resolution_kind: "published_grid_spacing",
    width, height, band_count: bandCount, data_type: dataType,
    geographic_extent: bounds, nodata, pixel_interpretation: pixelInterpretation, assumptions,
    license, attribution, provenance_url: provenanceUrl,
    availability, warnings, analytical_eligible: analyticalEligible, cartographic,
  };
}

export function parseSolarProductCatalog(value: unknown): SolarProductCatalog {
  if (!isRecord(value) || value.schema_version !== "1.0" || typeof value.analysis_algorithm_version !== "string"
    || value.analysis_algorithm_version.trim() === "" || !Array.isArray(value.products) || value.products.length !== 8) {
    throw new Error("La respuesta del catálogo solar no coincide con el contrato esperado");
  }
  const products = value.products.map(parseProduct);
  const ids = new Set(products.map((product) => product.id));
  if (ids.size !== products.length) throw new Error("El catálogo solar contiene productos duplicados");
  const authorizedIds = products.filter((product) => product.cartographic.eligible);
  if (authorizedIds.length !== 4) throw new Error("El catálogo solar contiene una autorización cartográfica incompatible");
  return { schema_version: "1.0", analysis_algorithm_version: value.analysis_algorithm_version, products };
}

export function selectSolarProduct(products: readonly SolarProduct[], source: SolarSource, plane: SolarPlane): SolarProduct | null {
  return products.find((product) => product.variable === "global_solar_irradiation" && product.source === source && product.plane === plane) ?? null;
}

export function solarLegendGradient(legend: SolarLegend): string {
  const span = legend.maximum - legend.minimum;
  const stops = legend.stops.map((stop) => `${stop.color} ${((stop.value - legend.minimum) / span * 100).toFixed(4)}%`);
  return `linear-gradient(90deg, ${stops.join(", ")})`;
}

export function solarLegendStopPosition(legend: SolarLegend, stop: SolarLegendStop): number {
  return (stop.value - legend.minimum) / (legend.maximum - legend.minimum) * 100;
}

export function isOutsideSolarExtent(view: SolarBounds, product: SolarBounds): boolean {
  return view.east <= product.west || view.west >= product.east || view.north <= product.south || view.south >= product.north;
}

export function shouldRequestSolarWms(active: boolean, visible: boolean, product: SolarProduct | null): boolean {
  return active && visible && Boolean(product?.cartographic.eligible && product.cartographic.available);
}

export function buildSolarWmsTileTemplate(product: SolarProduct, baseUrl: string): string | null {
  const { available, eligible, wms_layer_name: layerName, wms_service_url: serviceUrl } = product.cartographic;
  if (!available || !eligible || !layerName || !serviceUrl) return null;

  const url = new URL(appPath(serviceUrl), baseUrl);
  const parameters = url.searchParams;
  parameters.set("SERVICE", "WMS");
  parameters.set("VERSION", "1.1.1");
  parameters.set("REQUEST", "GetMap");
  parameters.set("LAYERS", layerName);
  parameters.set("STYLES", "");
  parameters.set("FORMAT", "image/png");
  parameters.set("TRANSPARENT", "TRUE");
  parameters.set("SRS", "EPSG:3857");
  parameters.set("WIDTH", "256");
  parameters.set("HEIGHT", "256");
  parameters.set("BBOX", "__MAPLIBRE_BBOX__");
  return url.toString().replace("__MAPLIBRE_BBOX__", "{bbox-epsg-3857}");
}

export function solarPublicationRecoveryAction(product: SolarProduct | null, wmsStatus: SolarWmsStatus): "refresh-catalog" | "retry-wms" | null {
  if (product && !product.cartographic.available) return "refresh-catalog";
  if (product?.cartographic.available && wmsStatus === "error") return "retry-wms";
  return null;
}

export function isLatestSolarRequest(requestId: number, currentRequestId: number, aborted: boolean): boolean {
  return !aborted && requestId === currentRequestId;
}
