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
    title: "NASA VIIRS SNPP",
    description: "Color real corregido · diario · ~375 m al nadir",
    resolution: "375 m al nadir",
    referencePeriod: "Diaria · fecha predeterminada de GIBS",
    licenseNotice: "NASA GIBS · condiciones y crédito del producto",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_SNPP_CorrectedReflectance_TrueColor/default/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
  modis: {
    id: "MODIS_Terra_CorrectedReflectance_TrueColor",
    title: "NASA MODIS Terra",
    description: "Color real corregido · diario · 250 m",
    resolution: "250 m",
    referencePeriod: "Diaria · fecha predeterminada de GIBS",
    licenseNotice: "NASA GIBS · condiciones y crédito del producto",
    attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    urlTemplate: "https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/MODIS_Terra_CorrectedReflectance_TrueColor/default/GoogleMapsCompatible_Level9/{z}/{y}/{x}.jpg",
    maxZoom: 9,
  },
} as const;

export type SatelliteImagerySourceId = keyof typeof SATELLITE_IMAGERY_SOURCES;
export type SatelliteImageryStatus = "disabled" | "loading" | "available" | "error";

export function satelliteImageryTileUrl(sourceId: SatelliteImagerySourceId): string {
  return SATELLITE_IMAGERY_SOURCES[sourceId].urlTemplate;
}

export function satelliteImageryTileUrls(sourceId: SatelliteImagerySourceId): string[] {
  const template = satelliteImageryTileUrl(sourceId);
  return template.includes("{a-c}")
    ? ["a", "b", "c"].map((shard) => template.replace("{a-c}", shard))
    : [template];
}

export type CartographicSourceCategory = "base-map" | "overlay" | "analytical";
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
    category: "base-map",
    provider: "NASA ESDIS GIBS · Suomi NPP / VIIRS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "375 m al nadir; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fecha predeterminada del servicio GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y comprobar los créditos del producto",
    attribution: "NASA GIBS · ESDIS",
    availability: "Activo · servicio externo sin clave",
    capabilities: { visualization: true, analysis: false },
  },
  {
    id: "nasa-gibs-modis-terra",
    name: "NASA MODIS Terra · True Color",
    category: "base-map",
    provider: "NASA ESDIS GIBS · Terra / MODIS",
    dataType: "Teselas WMTS de reflectancia corregida renderizada en RGB",
    coverage: "Mundial",
    resolution: "250 m; visualización generalizada al alejarse",
    referencePeriod: "Diaria · fecha predeterminada del servicio GIBS",
    license: "Guía de uso abierto NASA; citar NASA GIBS y comprobar los créditos del producto",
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

export const DEFAULT_OVERLAY_VISIBILITY: GeographicOverlayVisibility = {
  boundaries: true,
  localities: true,
  rivers: false,
  lakes: false,
};
