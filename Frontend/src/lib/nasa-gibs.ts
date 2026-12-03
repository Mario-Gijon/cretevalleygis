export const NASA_GIBS_PRODUCTS = {
  viirs: {
    layer: "VIIRS_SNPP_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS Suomi NPP",
    resolution: "375 m al nadir",
    resolutionMeters: 375,
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
  modis: {
    layer: "MODIS_Terra_CorrectedReflectance_TrueColor",
    title: "NASA MODIS Terra",
    resolution: "250 m al nadir",
    resolutionMeters: 250,
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
  modisAqua: {
    layer: "MODIS_Aqua_CorrectedReflectance_TrueColor",
    title: "NASA MODIS Aqua",
    resolution: "250 m al nadir",
    resolutionMeters: 250,
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
  viirsNoaa20: {
    layer: "VIIRS_NOAA20_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS NOAA-20",
    resolution: "375 m al nadir",
    resolutionMeters: 375,
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
  viirsNoaa21: {
    layer: "VIIRS_NOAA21_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS NOAA-21",
    resolution: "375 m al nadir",
    resolutionMeters: 375,
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
} as const;

export type NasaGibsProductId = keyof typeof NASA_GIBS_PRODUCTS;
export type NasaGibsDateSelection = string | "latest";

export const NASA_GIBS_PRODUCT_IDS = Object.keys(NASA_GIBS_PRODUCTS) as NasaGibsProductId[];

export function isNasaGibsProductId(value: unknown): value is NasaGibsProductId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(NASA_GIBS_PRODUCTS, value);
}

export function buildGibsDescribeDomainsUrl(productId: NasaGibsProductId): string {
  const product = NASA_GIBS_PRODUCTS[productId];
  const url = new URL("https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/wmts.cgi");
  url.search = new URLSearchParams({
    SERVICE: "WMTS",
    REQUEST: "DescribeDomains",
    VERSION: "1.0.0",
    LAYER: product.layer,
    TILEMATRIXSET: product.tileMatrixSet,
  }).toString();
  return url.toString();
}

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function dateRangeValues(start: string, end: string, period = "P1D"): string[] {
  if (!isCalendarDate(start) || !isCalendarDate(end)) return [];
  const first = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  if (!Number.isFinite(first.getTime()) || !Number.isFinite(last.getTime()) || first > last) return [];
  const values: string[] = [];
  const cursor = new Date(first);
  const match = period.match(/^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?$/);
  if (!match) return [];
  const years = Number(match[1] ?? 0);
  const months = Number(match[2] ?? 0);
  const days = Number(match[3] ?? 0);
  if (years === 0 && months === 0 && days === 0) return [];
  // GIBS imagery products are daily. Cap unexpected metadata to bound memory.
  while (cursor <= last && values.length < 20_000) {
    values.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCFullYear(cursor.getUTCFullYear() + years);
    cursor.setUTCMonth(cursor.getUTCMonth() + months);
    cursor.setUTCDate(cursor.getUTCDate() + days);
  }
  return values;
}

export type GibsDateCatalog = { valid: boolean; dates: string[] };

export function parseGibsDateCatalog(xml: string): GibsDateCatalog {
  if (!/<(?:[\w.-]+:)?Domains\b/i.test(xml)) return { valid: false, dates: [] };
  const block = xml.match(/<(?:[\w.-]+:)?DimensionDomain\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?DimensionDomain>/i)?.[1];
  if (!block || !/<(?:[\w.-]+:)?Identifier\b[^>]*>\s*time\s*<\//i.test(block)) return { valid: false, dates: [] };
  const domainMatch = block.match(/<(?:[\w.-]+:)?Domain\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?Domain>/i);
  if (!domainMatch) return { valid: false, dates: [] };
  const domain = domainMatch[1].trim();
  if (!domain) return { valid: true, dates: [] };
  const dates = new Set<string>();
  for (const interval of domain.split(",")) {
    const parts = interval.trim().split("/");
    if (parts.length === 1 && isCalendarDate(parts[0])) dates.add(parts[0]);
    else if (parts.length === 3 || parts.length === 2) {
      const values = dateRangeValues(parts[0], parts[1], parts[2] ?? "P1D");
      if (values.length === 0) return { valid: false, dates: [] };
      values.forEach((date) => dates.add(date));
    } else return { valid: false, dates: [] };
  }
  return { valid: true, dates: [...dates].sort() };
}

export function parseGibsAvailableDates(xml: string): string[] {
  return parseGibsDateCatalog(xml).dates;
}

export function gibsDatesAvailableAsOf(dates: string[], asOfDate: string): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfDate)) return [];
  return dates.filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= asOfDate);
}

export function resolveGibsDateSelection(selection: NasaGibsDateSelection, dates: string[]): string | null {
  if (selection === "latest") return dates.at(-1) ?? null;
  return dates.includes(selection) ? selection : null;
}

export function preserveGibsDateForProductChange(
  selection: NasaGibsDateSelection,
  dates: string[],
): NasaGibsDateSelection {
  if (selection === "latest" || dates.includes(selection)) return selection;
  return "latest";
}

export function buildGibsTileUrlTemplate(productId: NasaGibsProductId, date: string): string {
  const product = NASA_GIBS_PRODUCTS[productId];
  return `https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/${product.layer}/default/${date}/${product.tileMatrixSet}/{z}/{y}/{x}.${product.format}`;
}

export function buildGibsTileUrls(productId: NasaGibsProductId, date: string): string[] {
  const template = buildGibsTileUrlTemplate(productId, date);
  return ["a", "b", "c"].map((shard) => template.replace("{a-c}", shard));
}

export type NasaGibsTileCoordinate = { z: number; x: number; y: number };

export function gibsTileCoordinate(longitude: number, latitude: number, zoom: number): NasaGibsTileCoordinate {
  const z = Math.max(0, Math.min(9, Math.floor(zoom)));
  const count = 2 ** z;
  const clampedLatitude = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  const wrappedLongitude = ((longitude + 180) % 360 + 360) % 360;
  const latitudeRadians = clampedLatitude * Math.PI / 180;
  return {
    z,
    x: Math.min(count - 1, Math.floor(wrappedLongitude / 360 * count)),
    y: Math.max(0, Math.min(count - 1, Math.floor((1 - Math.asinh(Math.tan(latitudeRadians)) / Math.PI) / 2 * count))),
  };
}

export type NasaGibsTileCoverage = "available" | "no-coverage" | "error";

export function nasaOpacityRatio(opacityPercent: number): number {
  return Math.max(0, Math.min(100, opacityPercent)) / 100;
}

export async function inspectNasaGibsTile(
  productId: NasaGibsProductId,
  date: string,
  coordinate: NasaGibsTileCoordinate,
  signal: AbortSignal,
  fetchTile: typeof fetch = fetch,
): Promise<NasaGibsTileCoverage> {
  const url = buildGibsTileUrls(productId, date)[(coordinate.x + coordinate.y) % 3]
    .replace("{z}", String(coordinate.z)).replace("{x}", String(coordinate.x)).replace("{y}", String(coordinate.y));
  try {
    const response = await fetchTile(url, { signal, mode: "cors" });
    if (!response.ok) return response.status === 404 ? "no-coverage" : "error";
    const bitmap = await createImageBitmap(await response.blob());
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return "error";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      return nasaReflectancePixelsContainData(context.getImageData(0, 0, canvas.width, canvas.height).data)
        ? "available"
        : "no-coverage";
    } finally {
      bitmap.close();
    }
  } catch (error) {
    if (signal.aborted || error instanceof DOMException && error.name === "AbortError") throw error;
    return "error";
  }
}

export function nasaReflectancePixelsContainData(pixels: Uint8ClampedArray): boolean {
  let visiblePixels = 0;
  const pixelCount = Math.floor(pixels.length / 4);
  if (pixelCount === 0) return false;
  for (let index = 0; index + 2 < pixels.length; index += 4) {
    if (Math.max(pixels[index], pixels[index + 1], pixels[index + 2]) > 12) visiblePixels += 1;
  }
  // JPEG no-observation tiles are black. Ignore occasional compression noise.
  return visiblePixels / pixelCount >= 0.005;
}

export function classifyNasaTileCoverage(input: {
  coveredTiles: number;
  emptyTiles: number;
  notFoundTiles: number;
  errorTiles: number;
}): "available" | "partial" | "no-coverage" | "error" {
  const { coveredTiles, emptyTiles, notFoundTiles, errorTiles } = input;
  const requested = coveredTiles + emptyTiles + notFoundTiles + errorTiles;
  if (requested === 0 || coveredTiles === 0 && errorTiles > 0) return "error";
  if (coveredTiles === 0) return "no-coverage";
  return coveredTiles < requested ? "partial" : "available";
}
