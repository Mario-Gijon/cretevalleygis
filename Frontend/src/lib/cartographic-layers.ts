import { appPath } from "./app-path.ts";

export const BASE_MAP_WMS_LAYERS = [
  "land_110m",
  "land_50m",
  "land_10m",
  "countries_110m",
  "countries_50m",
  "countries_10m",
] as const;

export const SATELLITE_IMAGERY_SOURCES = {
  sentinel2024: {
    id: "s2cloudless-2024_3857",
    title: "Sentinel-2 Cloudless · 2024",
    description: "Mosaico anual global · 10 m · referencia 2024",
    resolution: "10 m",
    referencePeriod: "Mosaico anual 2024",
    licenseNotice: "CC BY-NC-SA 4.0 · uso no comercial",
    attribution: '<a href="https://cloudless.eox.at" target="_blank" rel="noreferrer">EOxCloudless</a> by <a href="https://eox.at" target="_blank" rel="noreferrer">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2024)',
    urlTemplate: "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg",
    maxZoom: 14,
  },
  viirs: {
    id: "VIIRS_SNPP_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS Suomi NPP",
    description: "Color real corregido · diario · ~375 m al nadir",
    resolution: "375 m al nadir",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    licenseNotice: "NASA GIBS · condiciones y crédito del producto",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
  modis: {
    id: "MODIS_Terra_CorrectedReflectance_TrueColor",
    title: "NASA MODIS Terra",
    description: "Color real corregido · diario · 250 m",
    resolution: "250 m",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    licenseNotice: "NASA GIBS · condiciones y crédito del producto",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Terra_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
  modisAqua: {
    id: "MODIS_Aqua_CorrectedReflectance_TrueColor",
    title: "NASA MODIS Aqua",
    description: "Color real corregido · diario · 250 m al nadir",
    resolution: "250 m al nadir",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    licenseNotice: "NASA GIBS · citar NASA GIBS y ESDIS",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Aqua_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
  viirsNoaa20: {
    id: "VIIRS_NOAA20_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS NOAA-20",
    description: "Color real corregido · diario · 375 m al nadir",
    resolution: "375 m al nadir",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    licenseNotice: "NASA GIBS · citar NASA GIBS y ESDIS",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA20_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
  viirsNoaa21: {
    id: "VIIRS_NOAA21_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS NOAA-21",
    description: "Color real corregido · diario · 375 m al nadir",
    resolution: "375 m al nadir",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    licenseNotice: "NASA GIBS · citar NASA GIBS y ESDIS",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_NOAA21_CorrectedReflectance_TrueColor/default/{date}/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
} as const;

export type SatelliteImagerySourceId = keyof typeof SATELLITE_IMAGERY_SOURCES;
export type SatelliteImageryStatus = "disabled" | "loading" | "available" | "partial" | "no-coverage" | "no-observations" | "unverified" | "error";

export function satelliteImageryTileUrl(sourceId: SatelliteImagerySourceId): string {
  return SATELLITE_IMAGERY_SOURCES[sourceId].urlTemplate;
}

export function satelliteImageryTileUrls(sourceId: SatelliteImagerySourceId): string[] {
  const template = satelliteImageryTileUrl(sourceId);
  return template.includes("{a-c}")
    ? ["a", "b", "c"].map((shard) => template.replace("{a-c}", shard))
    : [template];
}

export const HIGH_RESOLUTION_IMAGERY = {
  sentinel2024: {
    title: "EOxCloudless Sentinel-2 · 2024",
    resolution: "10 m nominales",
    period: "Mosaico anual 2024",
    license: "CC BY-NC-SA 4.0 · uso no comercial",
    attribution: '<a href="https://cloudless.eox.at" target="_blank" rel="noreferrer">EOxCloudless</a> by <a href="https://eox.at" target="_blank" rel="noreferrer">EOX IT Services GmbH</a> (Contains modified Copernicus Sentinel data 2024)',
    urlTemplate: "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg",
    maxZoom: 14,
  },
  pnoa: {
    title: "PNOA Máxima Actualidad · España",
    resolution: "Variable por escala: Sentinel-2 a escalas pequeñas y ortofoto PNOA a escalas grandes",
    period: "La fecha varía por hoja; consultar el producto oficial",
    license: "CC BY 4.0 · scne.es",
    attribution: '<a href="https://pnoa.ign.es/" target="_blank" rel="noreferrer">PNOA Máxima Actualidad · CC BY 4.0 scne.es</a>',
    url: appPath("/pnoa/wms-inspire/pnoa-ma"),
    layer: "OI.OrthoimageCoverage",
    maxZoom: 19,
  },
} as const;

export type HighResolutionImageryMode = "automatic" | "sentinel2024" | "pnoa";
export type HighResolutionImagerySourceId = keyof typeof HIGH_RESOLUTION_IMAGERY;
export type HighResolutionImageryStatus = "disabled" | "loading" | "available" | "partial" | "no-coverage" | "error";
export type HighResolutionImageryLoadStatus = "available" | "partial" | "error";

export function highResolutionImageryLoadStatus(loadedAny: boolean, hadError: boolean): HighResolutionImageryLoadStatus {
  if (!loadedAny) return "error";
  return hadError ? "partial" : "available";
}

export const PNOA_MIN_ZOOM = 13;

export function highResolutionImageryResolution(
  sourceId: HighResolutionImagerySourceId,
  zoom: number,
): string {
  if (sourceId === "sentinel2024") return HIGH_RESOLUTION_IMAGERY.sentinel2024.resolution;
  return zoom < PNOA_MIN_ZOOM
    ? "Sentinel-2 · ~10 m"
    : "GSD de 15–25 cm según hoja (variable)";
}

// Generalized outlines for automatic selection. The official WMS remains
// authoritative for per-sheet coverage and may return gaps inside these areas.
const PNOA_COVERAGE_RINGS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [-9.3, 43.8], [-7.2, 43.8], [-6.7, 43.6], [-4.5, 43.5], [-3.0, 43.4], [-1.8, 43.4],
    [-1.8, 43.0], [-1.0, 42.8], [0.5, 42.7], [1.5, 42.6], [3.3, 42.4], [3.2, 41.9],
    [2.5, 41.4], [3.2, 41.0], [3.0, 40.0], [2.4, 39.5], [1.8, 38.8], [0.1, 38.8],
    [-0.2, 38.0], [-0.7, 37.5], [-1.5, 37.4], [-2.0, 36.7], [-3.0, 36.7], [-4.3, 36.0],
    [-5.6, 36.0], [-6.3, 36.8], [-7.2, 37.0], [-7.4, 37.2], [-7.0, 38.7], [-7.0, 40.0],
    [-6.9, 41.0], [-7.0, 41.9], [-8.2, 41.8], [-9.3, 42.1],
  ],
  [[1.1, 38.6], [4.4, 38.6], [4.4, 40.2], [1.1, 40.2]], // Balearic Islands
  [[-18.3, 27.5], [-13.1, 27.5], [-13.1, 29.5], [-18.3, 29.5]], // Canary Islands
  [[-5.5, 35.7], [-5.2, 35.7], [-5.2, 36.0], [-5.5, 36.0]], // Ceuta
  [[-3.1, 35.1], [-2.8, 35.1], [-2.8, 35.4], [-3.1, 35.4]], // Melilla
];

function pointInRing(longitude: number, latitude: number, ring: ReadonlyArray<readonly [number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const crosses = (yi > latitude) !== (yj > latitude)
      && longitude < ((xj - xi) * (latitude - yi)) / (yj - yi) + xi;
    if (crosses) inside = !inside;
  }
  return inside;
}

export function resolveHighResolutionImagery(
  mode: HighResolutionImageryMode,
  longitude: number,
  latitude: number,
  zoom: number,
  currentSource: HighResolutionImagerySourceId | null = null,
): HighResolutionImagerySourceId | null {
  const inPnoaCoverage = PNOA_COVERAGE_RINGS.some((ring) => pointInRing(longitude, latitude, ring));
  // Keep the map covered when PNOA is selected outside Spain. The IGN WMS
  // layer returns blank tiles beyond its actual imagery footprint, so use the
  // global Sentinel mosaic there and return to PNOA inside the region.
  if (mode === "pnoa") return inPnoaCoverage ? "pnoa" : "sentinel2024";
  if (mode === "sentinel2024") return "sentinel2024";
  // Keep the regional source through a narrow zoom band to prevent source flapping.
  if (inPnoaCoverage && zoom >= PNOA_MIN_ZOOM) return "pnoa";
  if (inPnoaCoverage && currentSource === "pnoa" && zoom >= PNOA_MIN_ZOOM - 0.6) return "pnoa";
  return "sentinel2024";
}

export type CartographicSourceCategory = "base-map" | "observation" | "overlay" | "analytical" | "energy" | "environmental" | "territorial";
export type CartographicSource = {
  id: string;
  name: string;
  category: CartographicSourceCategory;
  provider: string;
  dataType: string;
  coverage: string;
  resolution: string;
  referencePeriod: string;
  license: string;
  attribution: string;
  availability: string;
  capabilities: { visualization: boolean; analysis: boolean };
};

/** Lightweight inventory. Runtime layer definitions remain beside their map engines. */
export const CARTOGRAPHIC_SOURCE_CATALOG = [
  {
    id: "openfreemap",
    name: "OpenFreeMap",
    category: "base-map",
    provider: "OpenFreeMap / OpenMapTiles",
    dataType: "Teselas vectoriales de estilo cartográfico",
    coverage: "Mundial, con detalle variable",
    resolution: "Variable según escala",
    referencePeriod: "Datos de OpenStreetMap con actualización periódica",
    license: "Datos OpenStreetMap bajo ODbL; revisar atribuciones de OpenMapTiles",
    attribution: "OpenFreeMap · OpenMapTiles · OpenStreetMap",
    availability: "Activo · servicio externo",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "openstreetmap",
    name: "OpenStreetMap",
    category: "base-map",
    provider: "OpenStreetMap Foundation y colaboradores",
    dataType: "Teselas ráster de calles y lugares",
    coverage: "Mundial, con detalle variable",
    resolution: "Variable según escala",
    referencePeriod: "Datos colaborativos con actualización continua",
    license: "ODbL 1.0",
    attribution: "© OpenStreetMap contributors",
    availability: "Activo · servicio externo",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "crete-valley-natural-earth",
    name: "Crete Valley GIS · Natural Earth",
    category: "base-map",
    provider: "Natural Earth · QGIS Server local",
    dataType: "Vectorial WMS",
    coverage: "Mundial",
    resolution: "Escalas 1:110m, 1:50m y 1:10m",
    referencePeriod: "Edición Natural Earth disponible en el volumen local",
    license: "Dominio público según Natural Earth",
    attribution: "Made with Natural Earth",
    availability: "Activo · QGIS Server local",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "natural-earth-overlays",
    name: "Límites, localidades, ríos y lagos",
    category: "overlay",
    provider: "Natural Earth · QGIS Server local",
    dataType: "Capas vectoriales WMS",
    coverage: "Mundial",
    resolution: "Escalas 1:110m, 1:50m y 1:10m",
    referencePeriod: "Edición Natural Earth disponible en el volumen local",
    license: "Dominio público según Natural Earth",
    attribution: "Made with Natural Earth",
    availability: "Activo · QGIS Server local",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "nasa-gibs-viirs",
    name: "NASA VIIRS SNPP · True Color",
    category: "observation",
    provider: "NASA ESDIS GIBS · Suomi NPP / VIIRS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "375 m al nadir; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y comprobar los créditos del producto",
    attribution: "NASA GIBS · ESDIS",
    availability: "Activo · servicio externo sin clave",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "nasa-gibs-modis-terra",
    name: "NASA MODIS Terra · True Color",
    category: "observation",
    provider: "NASA ESDIS GIBS · Terra / MODIS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "250 m; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y comprobar los créditos del producto",
    attribution: "NASA GIBS · ESDIS",
    availability: "Activo · servicio externo sin clave",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "nasa-gibs-modis-aqua",
    name: "NASA MODIS Aqua · True Color",
    category: "observation",
    provider: "NASA ESDIS GIBS · Aqua / MODIS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "250 m al nadir; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y ESDIS",
    attribution: "NASA GIBS · ESDIS",
    availability: "Activo · servicio externo sin clave",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "nasa-gibs-viirs-noaa20",
    name: "NASA VIIRS NOAA-20 · True Color",
    category: "observation",
    provider: "NASA ESDIS GIBS · NOAA-20 / VIIRS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "375 m al nadir; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y ESDIS",
    attribution: "NASA GIBS · ESDIS",
    availability: "Activo · servicio externo sin clave",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "nasa-gibs-viirs-noaa21",
    name: "NASA VIIRS NOAA-21 · True Color",
    category: "observation",
    provider: "NASA ESDIS GIBS · NOAA-21 / VIIRS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "375 m al nadir; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fechas consultadas al dominio temporal GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y ESDIS",
    attribution: "NASA GIBS · ESDIS",
    availability: "Activo · servicio externo sin clave",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "eoxcloudless-sentinel-2-2024",
    name: "EOxCloudless Sentinel-2 · 2024",
    category: "base-map",
    provider: "EOX IT Services GmbH · Copernicus Sentinel-2",
    dataType: "Mosaico RGB global WMTS, libre de nubes",
    coverage: "Mundial, cobertura terrestre con vacíos oceánicos en Viewing Basic",
    resolution: "10 m nominales; teselas Web Mercator hasta zoom 14",
    referencePeriod: "Mosaico anual 2024",
    license: "CC BY-NC-SA 4.0 · gratuito para usos no comerciales",
    attribution: "EOxCloudless by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024)",
    availability: "Activo · servicio externo sin SLA; política de uso razonable",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "pnoa-maxima-actualidad",
    name: "PNOA Máxima Actualidad",
    category: "overlay",
    provider: "IGN / CNIG / Sistema Cartográfico Nacional",
    dataType: "Ortofotografía WMS; el servicio incorpora Sentinel-2 a escalas pequeñas y PNOA a escalas grandes",
    coverage: "España; cobertura y fecha por zona",
    resolution: "Variable; mosaicos disponibles desde 0,25 m GSD",
    referencePeriod: "Variable por hoja; cobertura en actualización",
    license: "CC BY 4.0 · scne.es",
    attribution: "PNOA Máxima Actualidad CC-BY 4.0 scne.es",
    availability: "Activo · WMS oficial",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "sentinel-2-l2a-cogs",
    name: "Sentinel-2 L2A · COG Collection 1",
    category: "analytical",
    provider: "ESA / Copernicus · COG y STAC en AWS Open Data / Earth Search",
    dataType: "Bandas georreferenciadas Surface Reflectance en Cloud-Optimized GeoTIFF",
    coverage: "Mundial; cobertura L2A global desde 2017 según el catálogo",
    resolution: "10 m, 20 m o 60 m según la banda",
    referencePeriod: "Escenas con actualización periódica; el backfill histórico de COG puede estar pausado",
    license: "Datos Sentinel gratuitos y abiertos conforme a sus términos de acceso y uso",
    attribution: "Contains modified Copernicus Sentinel data [year]",
    availability: "Catalogado para futura conexión; no se consulta desde el visor",
    capabilities: { visualization: true, analysis: true },
  },
] satisfies readonly CartographicSource[];

export const GEOGRAPHIC_OVERLAYS = {
  boundaries: {
    title: "Límites",
    description: "Fronteras entre países",
    layers: ["boundaries_110m", "boundaries_50m", "boundaries_10m"],
  },
  localities: {
    title: "Localidades",
    description: "Ciudades principales",
    layers: ["localities_110m", "localities_50m", "localities_10m"],
  },
  rivers: {
    title: "Ríos",
    description: "Ríos principales",
    layers: ["rivers_110m", "rivers_50m", "rivers_10m"],
  },
  lakes: {
    title: "Lagos",
    description: "Lagos y embalses",
    layers: ["lakes_110m", "lakes_50m", "lakes_10m"],
  },
} as const;

export type GeographicOverlayId = keyof typeof GEOGRAPHIC_OVERLAYS;
export type GeographicOverlayVisibility = Record<GeographicOverlayId, boolean>;

export const GLOBAL_CONTOUR_LAYER = {
  id: "geographic:contours" as const,
  title: "Curvas de nivel",
  source: "Mapzen Terrain Tiles",
  description: "Curvas calculadas bajo demanda desde el DEM visible; intervalo automático o configurable.",
};

export const SOLAR_CARTOGRAPHIC_LAYER_ID = "solar-irradiation" as const;

export type CartographicLayerId =
  | "high-resolution-imagery"
  | "nasa-observation"
  | typeof SOLAR_CARTOGRAPHIC_LAYER_ID
  | `topography:${import("@/lib/topographic-layers").TopographicLayerId}`
  | `geographic:${GeographicOverlayId}`
  | typeof GLOBAL_CONTOUR_LAYER.id;

export const DEFAULT_CARTOGRAPHIC_LAYER_ORDER: CartographicLayerId[] = [
  "high-resolution-imagery", "nasa-observation", SOLAR_CARTOGRAPHIC_LAYER_ID,
  "topography:elevation", "topography:slope", "topography:aspect", "topography:hillshade",
  "geographic:boundaries", "geographic:localities", "geographic:rivers", "geographic:lakes",
  GLOBAL_CONTOUR_LAYER.id,
];

export function normalizeCartographicLayerOrder(saved: unknown): CartographicLayerId[] {
  const valid = Array.isArray(saved)
    ? saved.filter((id): id is CartographicLayerId => typeof id === "string" && DEFAULT_CARTOGRAPHIC_LAYER_ORDER.includes(id as CartographicLayerId))
    : [];
  return [...new Set([...valid, ...DEFAULT_CARTOGRAPHIC_LAYER_ORDER])];
}

export function moveVisibleCartographicLayer(
  order: readonly CartographicLayerId[],
  id: CartographicLayerId,
  direction: -1 | 1,
  isVisible: (candidate: CartographicLayerId) => boolean,
): CartographicLayerId[] {
  const visible = order.filter(isVisible);
  const activeIndex = visible.indexOf(id);
  const adjacent = visible[activeIndex + direction];
  if (activeIndex < 0 || !adjacent) return [...order];
  const from = order.indexOf(id);
  const to = order.indexOf(adjacent);
  if (from < 0 || to < 0) return [...order];
  const next = [...order];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export const DEFAULT_OVERLAY_VISIBILITY: GeographicOverlayVisibility = {
  boundaries: true,
  localities: true,
  rivers: false,
  lakes: false,
};
