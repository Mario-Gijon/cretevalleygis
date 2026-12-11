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
export const NASA_AUTOMATIC_LOOKBACK_DAYS = 7;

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

/**
 * OpenLayers XYZ tile coordinates use a top-left origin and a positive, downward
 * Y row. The URL passed to an ImageTile load function has already had X wrapped
 * by the XYZ source. Deriving the mask coordinate from both values keeps the
 * WMS mask on the exact same world copy and tile as the requested image.
 */
export function nasaCoordinateFromOpenLayersTile(
  tileCoord: readonly number[],
  imageUrl: string,
): NasaGibsTileCoordinate | null {
  if (tileCoord.length !== 3 || !tileCoord.every(Number.isSafeInteger)) return null;
  const [z, openLayersX, openLayersY] = tileCoord;
  if (z < 0 || z > 30) return null;
  const tileCount = 2 ** z;
  if (openLayersY < 0 || openLayersY >= tileCount) return null;

  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    return null;
  }
  if (!url.hostname.endsWith(".earthdata.nasa.gov")) return null;
  const match = url.pathname.match(/\/(\d+)\/(\d+)\/(\d+)\.(?:png|jpe?g)$/i);
  if (!match) return null;
  const [urlZoom, urlY, urlX] = match.slice(1).map(Number);
  const wrappedOpenLayersX = ((openLayersX % tileCount) + tileCount) % tileCount;
  if (urlZoom !== z || urlY !== openLayersY || urlX !== wrappedOpenLayersX || urlX >= tileCount) return null;
  return { z, x: urlX, y: urlY };
}

export class NasaGibsHttpError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`NASA GIBS returned HTTP ${status}.`);
    this.status = status;
  }
}

const NASA_NO_DATA_MASKS: Partial<Record<NasaGibsProductId, string>> = {
  modis: "MODIS_Terra_Data_No_Data",
  modisAqua: "MODIS_Aqua_Data_No_Data",
};

const TILE_MERCATOR_LIMIT = 20_037_508.342789244;
const COVERAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_COVERAGE_CACHE_ENTRIES = 4096;
const coverageCache = new Map<string, { expiresAt: number; coverage: NasaGibsTileCoverage }>();
const MAX_MASK_BLOB_CACHE_ENTRIES = 256;
const maskBlobCache = new Map<string, { expiresAt: number; blob: Blob }>();
const maskFetchQueue: Array<{ resolve: (release: () => void) => void; reject: (error: unknown) => void; signal: AbortSignal; abort: () => void }> = [];
let activeMaskFetches = 0;

export function nasaProductHasNoDataMask(productId: NasaGibsProductId): boolean {
  return Boolean(NASA_NO_DATA_MASKS[productId]);
}

function rememberCoverage(key: string, coverage: NasaGibsTileCoverage): NasaGibsTileCoverage {
  if (coverage === "error") return coverage;
  coverageCache.delete(key);
  coverageCache.set(key, { coverage, expiresAt: Date.now() + COVERAGE_CACHE_TTL_MS });
  while (coverageCache.size > MAX_COVERAGE_CACHE_ENTRIES) coverageCache.delete(coverageCache.keys().next().value as string);
  return coverage;
}

async function fetchWithTimeout(url: string, signal: AbortSignal, fetchTile: typeof fetch): Promise<Response> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    return await fetchTile(url, { signal: controller.signal, mode: "cors" });
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
  }
}

function acquireMaskFetch(signal: AbortSignal): Promise<() => void> {
  if (signal.aborted) return Promise.reject(new DOMException("Solicitud cancelada", "AbortError"));
  if (activeMaskFetches < 3) {
    activeMaskFetches += 1;
    return Promise.resolve(releaseMaskFetch);
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, abort: () => {} };
    waiter.abort = () => {
      const index = maskFetchQueue.indexOf(waiter);
      if (index >= 0) maskFetchQueue.splice(index, 1);
      reject(new DOMException("Solicitud cancelada", "AbortError"));
    };
    signal.addEventListener("abort", waiter.abort, { once: true });
    maskFetchQueue.push(waiter);
  });
}

function releaseMaskFetch(): void {
  while (maskFetchQueue.length > 0) {
    const waiter = maskFetchQueue.shift()!;
    waiter.signal.removeEventListener("abort", waiter.abort);
    if (waiter.signal.aborted) {
      waiter.reject(new DOMException("Solicitud cancelada", "AbortError"));
      continue;
    }
    waiter.resolve(releaseMaskFetch);
    return;
  }
  activeMaskFetches = Math.max(0, activeMaskFetches - 1);
}

export function buildNasaNoDataMaskWmsUrl(
  productId: NasaGibsProductId,
  date: string,
  coordinate: NasaGibsTileCoordinate,
): string | null {
  const layer = NASA_NO_DATA_MASKS[productId];
  if (!layer) return null;
  if (![coordinate.z, coordinate.x, coordinate.y].every(Number.isSafeInteger)
    || coordinate.z < 0 || coordinate.z > 30) return null;
  const sourceZoom = coordinate.z;
  const sourceTileCount = 2 ** sourceZoom;
  if (coordinate.y < 0 || coordinate.y >= sourceTileCount) return null;
  const wrappedSourceX = ((coordinate.x % sourceTileCount) + sourceTileCount) % sourceTileCount;
  const zoom = Math.min(9, sourceZoom);
  const scale = 2 ** (sourceZoom - zoom);
  const x = Math.floor(wrappedSourceX / scale);
  const y = Math.floor(coordinate.y / scale);
  const count = 2 ** zoom;
  if (y < 0 || x >= count || y >= count) return null;
  // Match OpenLayers' XYZ tile-grid calculation order and operation order so
  // the mask BBOX is the exact extent encoded by the requested image URL.
  const resolution = (2 * TILE_MERCATOR_LIMIT / 256) / count;
  const minX = -TILE_MERCATOR_LIMIT + x * 256 * resolution;
  const minY = TILE_MERCATOR_LIMIT - (y + 1) * 256 * resolution;
  const span = 256 * resolution;
  const bbox = [
    minX,
    minY,
    minX + span,
    minY + span,
  ];
  const query = new URLSearchParams({
    SERVICE: "WMS", VERSION: "1.1.1", REQUEST: "GetMap", SRS: "EPSG:3857",
    LAYERS: layer, STYLES: "", FORMAT: "image/png", TRANSPARENT: "TRUE",
    WIDTH: "256", HEIGHT: "256", BBOX: bbox.join(","), TIME: date,
  });
  return `https://gibs.earthdata.nasa.gov/wms/epsg3857/best/wms.cgi?${query.toString()}`;
}

async function fetchNasaMaskBlob(
  productId: NasaGibsProductId,
  date: string,
  coordinate: NasaGibsTileCoordinate,
  signal: AbortSignal,
  fetchTile: typeof fetch,
): Promise<{ blob: Blob | null; status: number }> {
  const maskUrl = buildNasaNoDataMaskWmsUrl(productId, date, coordinate);
  if (!maskUrl) return { blob: null, status: 0 };
  const cacheKey = `${productId}:${date}:${coordinate.z}/${coordinate.x}/${coordinate.y}`;
  const cached = maskBlobCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return { blob: cached.blob, status: 200 };
  const release = await acquireMaskFetch(signal);
  try {
    const response = await fetchWithTimeout(maskUrl, signal, fetchTile);
    if (!response.ok) return { blob: null, status: response.status };
    if (!response.headers.get("content-type")?.toLowerCase().includes("image/")) return { blob: null, status: 200 };
    const blob = await response.blob();
    maskBlobCache.delete(cacheKey);
    maskBlobCache.set(cacheKey, { blob, expiresAt: Date.now() + COVERAGE_CACHE_TTL_MS });
    while (maskBlobCache.size > MAX_MASK_BLOB_CACHE_ENTRIES) maskBlobCache.delete(maskBlobCache.keys().next().value as string);
    return { blob, status: 200 };
  } finally {
    release();
  }
}

export function applyNasaNoDataMaskAlpha(imagePixels: Uint8ClampedArray, maskPixels: Uint8ClampedArray): NasaGibsTileCoverage {
  if (imagePixels.length !== maskPixels.length || imagePixels.length % 4 !== 0 || imagePixels.length === 0) return "error";
  let noDataPixels = 0;
  const pixelCount = imagePixels.length / 4;
  for (let index = 3; index < imagePixels.length; index += 4) {
    const maskAlpha = maskPixels[index];
    if (maskAlpha > 16) noDataPixels += 1;
    imagePixels[index] = Math.round(imagePixels[index] * (255 - maskAlpha) / 255);
  }
  const noDataRatio = noDataPixels / pixelCount;
  return noDataRatio >= 0.995 ? "no-coverage" : noDataRatio > 0.005 ? "partial" : "available";
}

function maskCoverageFromBlob(blob: Blob): Promise<NasaGibsTileCoverage> {
  return createImageBitmap(blob).then((bitmap) => {
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 32;
      canvas.height = 32;
      const context = canvas.getContext("2d", { willReadFrequently: true });
      if (!context) return "error";
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      const coverageOnlyImage = new Uint8ClampedArray(pixels.length);
      return applyNasaNoDataMaskAlpha(coverageOnlyImage, new Uint8ClampedArray(pixels));
    } finally {
      bitmap.close();
    }
  }).catch(() => "error");
}

async function transparentNasaTileBlob(): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 256;
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) throw new Error("No se pudo crear una tesela NASA transparente.");
  context.clearRect(0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("No se pudo codificar una tesela NASA transparente.");
  return blob;
}

/** Fetches a NASA image tile and applies its official MODIS Data/NoData mask as alpha.
 * If the mask service fails, return a transparent tile so the basemap remains visible and surface the verification error.
 */
export async function loadNasaGibsTileBlob(
  imageUrl: string,
  productId: NasaGibsProductId,
  date: string,
  coordinate: NasaGibsTileCoordinate,
  signal: AbortSignal,
  fetchTile: typeof fetch = fetch,
): Promise<{ blob: Blob; coverage: NasaGibsTileCoverage }> {
  const imageResponse = await fetchWithTimeout(imageUrl, signal, fetchTile);
  if (!imageResponse.ok) throw new NasaGibsHttpError(imageResponse.status);
  const imageBlob = await imageResponse.blob();
  const maskUrl = buildNasaNoDataMaskWmsUrl(productId, date, coordinate);
  if (!maskUrl) return { blob: imageBlob, coverage: "unverified" };
  const mask = await fetchNasaMaskBlob(productId, date, coordinate, signal, fetchTile);
  if (!mask.blob) {
    return { blob: await transparentNasaTileBlob(), coverage: mask.status === 404 ? "no-coverage" : "error" };
  }
  const maskCoverage = await maskCoverageFromBlob(mask.blob);
  if (maskCoverage === "error") return { blob: await transparentNasaTileBlob(), coverage: maskCoverage };
  const [image, maskBitmap] = await Promise.all([createImageBitmap(imageBlob), createImageBitmap(mask.blob)]);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return { blob: await transparentNasaTileBlob(), coverage: "error" };
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const imageData = context.getImageData(0, 0, canvas.width, canvas.height);
    const maskCanvas = document.createElement("canvas");
    maskCanvas.width = canvas.width;
    maskCanvas.height = canvas.height;
    const maskContext = maskCanvas.getContext("2d", { willReadFrequently: true });
    if (!maskContext) return { blob: await transparentNasaTileBlob(), coverage: "error" };
    maskContext.imageSmoothingEnabled = false;
    maskContext.drawImage(maskBitmap, 0, 0, maskCanvas.width, maskCanvas.height);
    const maskData = maskContext.getImageData(0, 0, maskCanvas.width, maskCanvas.height).data;
    const coverage = applyNasaNoDataMaskAlpha(imageData.data, maskData);
    context.putImageData(imageData, 0, 0);
    const processedBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
    return processedBlob ? { blob: processedBlob, coverage } : { blob: await transparentNasaTileBlob(), coverage: "error" };
  } finally {
    image.close();
    maskBitmap.close();
  }
}

export async function inspectNasaGibsMask(
  productId: NasaGibsProductId,
  date: string,
  coordinate: NasaGibsTileCoordinate,
  signal: AbortSignal,
  fetchTile: typeof fetch = fetch,
): Promise<NasaGibsTileCoverage> {
  const key = `${productId}:${date}:${coordinate.z}/${coordinate.x}/${coordinate.y}`;
  const cached = coverageCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.coverage;
  const maskUrl = buildNasaNoDataMaskWmsUrl(productId, date, coordinate);
  if (!maskUrl) return rememberCoverage(key, "unverified");
  try {
    const result = await fetchNasaMaskBlob(productId, date, coordinate, signal, fetchTile);
    if (!result.blob) return rememberCoverage(key, result.status === 404 ? "no-coverage" : "error");
    return rememberCoverage(key, await maskCoverageFromBlob(result.blob));
  } catch (error) {
    if (signal.aborted || error instanceof DOMException && error.name === "AbortError") throw error;
    return "error";
  }
}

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

/** Sample the visible region so coverage represents the displayed zone, not only its center tile. */
export function gibsViewportTileCoordinates(
  center: [number, number],
  extent: [number, number, number, number],
  zoom: number,
): NasaGibsTileCoordinate[] {
  const [west, south, east, north] = extent;
  const samples: Array<[number, number]> = [center,
    [west, south], [west, north], [east, south], [east, north]];
  const coordinates = new Map<string, NasaGibsTileCoordinate>();
  for (const [longitude, latitude] of samples) {
    if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) continue;
    const tile = gibsTileCoordinate(longitude, latitude, zoom);
    coordinates.set(`${tile.z}/${tile.x}/${tile.y}`, tile);
  }
  return [...coordinates.values()].slice(0, 5);
}

export type NasaGibsTileCoverage = "available" | "partial" | "no-coverage" | "unverified" | "error";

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
  const key = `${productId}:${date}:${coordinate.z}/${coordinate.x}/${coordinate.y}`;
  const cached = coverageCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.coverage;
  const url = buildGibsTileUrls(productId, date)[(coordinate.x + coordinate.y) % 3]
    .replace("{z}", String(coordinate.z)).replace("{x}", String(coordinate.x)).replace("{y}", String(coordinate.y));
  try {
    const imageResponse = await fetchWithTimeout(url, signal, fetchTile);
    if (!imageResponse.ok) return rememberCoverage(key, imageResponse.status === 404 ? "no-coverage" : "error");
    const maskUrl = buildNasaNoDataMaskWmsUrl(productId, date, coordinate);
    // GIBS currently publishes Data/NoData masks for MODIS Terra and Aqua only.
    // A successful VIIRS tile response proves transport availability, not coverage.
    if (!maskUrl) return rememberCoverage(key, "unverified");
    return await inspectNasaGibsMask(productId, date, coordinate, signal, fetchTile);
  } catch (error) {
    if (signal.aborted || error instanceof DOMException && error.name === "AbortError") throw error;
    return "error";
  }
}

export type NasaObservationSearchResult =
  | { status: "found"; date: string }
  | { status: "no-coverage" }
  | { status: "unverified" }
  | { status: "error" };

async function mapWithCoverageLimit<T, R>(values: T[], limit: number, visit: (value: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await visit(values[index]);
    }
  }));
  return results;
}

export async function inspectNasaGibsViewport(
  productId: NasaGibsProductId,
  date: string,
  coordinates: NasaGibsTileCoordinate[],
  signal: AbortSignal,
): Promise<NasaGibsTileCoverage> {
  if (coordinates.length === 0) return "error";
  const coverages = await mapWithCoverageLimit([...new Map(coordinates.map((coordinate) =>
    [`${coordinate.z}/${coordinate.x}/${coordinate.y}`, coordinate])).values()].slice(0, 5), 3,
  (coordinate) => inspectNasaGibsTile(productId, date, coordinate, signal));
  if (coverages.some((coverage) => coverage === "available" || coverage === "partial")) {
    return coverages.some((coverage) => coverage !== "available") ? "partial" : "available";
  }
  if (coverages.includes("unverified")) return "unverified";
  if (coverages.includes("error")) return "error";
  return "no-coverage";
}

export async function findPreviousNasaObservation(
  productId: NasaGibsProductId,
  dates: string[],
  afterDate: string,
  coordinates: NasaGibsTileCoordinate[],
  signal: AbortSignal,
  maxPreviousDates = 7,
  fetchTile: typeof fetch = fetch,
): Promise<NasaObservationSearchResult> {
  const startIndex = dates.indexOf(afterDate);
  if (startIndex <= 0 || coordinates.length === 0) return { status: "no-coverage" };
  const candidates = dates.slice(Math.max(0, startIndex - Math.max(1, maxPreviousDates)), startIndex).reverse();
  for (const date of candidates) {
    if (signal.aborted) throw new DOMException("Solicitud cancelada", "AbortError");
    const limitedCoordinates = coordinates.slice(0, 5);
    const coverages = await mapWithCoverageLimit(limitedCoordinates, 3,
      (coordinate) => inspectNasaGibsTile(productId, date, coordinate, signal, fetchTile));
    if (coverages.some((coverage) => coverage === "available" || coverage === "partial")) return { status: "found", date };
    if (coverages.includes("unverified")) return { status: "unverified" };
    if (coverages.includes("error")) return { status: "error" };
  }
  return { status: "no-coverage" };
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
