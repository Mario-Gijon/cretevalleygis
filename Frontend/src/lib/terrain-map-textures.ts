import * as THREE from "three";
import { GEOGRAPHIC_OVERLAYS, HIGH_RESOLUTION_IMAGERY, resolveHighResolutionImagery, SATELLITE_IMAGERY_SOURCES, type GeographicOverlayId, type HighResolutionImageryMode, type HighResolutionImagerySourceId } from "@/lib/cartographic-layers";
import { buildGibsTileUrls, loadNasaGibsTileBlob, NasaGibsHttpError, NASA_GIBS_PRODUCTS, type NasaGibsProductId, type NasaGibsTileCoverage, type NasaGibsTileCoordinate } from "@/lib/nasa-gibs";
import { terrainGridFrame, type TerrainMeshData } from "@/lib/terrain-model-mesh";
import type { TerrainModelResponse } from "@/lib/terrain-model";
import { inverseUtmToWgs84, wgs84ToWebMercator } from "@/lib/terrain-coordinate-projection";
import { appPath } from "@/lib/app-path";

const WEB_MERCATOR_LIMIT = 20_037_508.342789244;
const MAX_TEXTURE_TILES = 16;

class TileHttpError extends Error {
  constructor(readonly status: number) {
    super(`La fuente de imagen respondió ${status}.`);
  }
}

export class TerrainTextureNoCoverageError extends Error {
  constructor() {
    super("NASA GIBS no tiene imagen para esta zona y fecha.");
  }
}

export type TerrainTextureRequest =
  | { id: "sentinel2024"; opacity: number }
  | { id: "pnoa"; opacity: number }
  | { id: "nasa"; opacity: number; product: NasaGibsProductId; date: string }
  | { id: "solar"; opacity: number; productId: string; serviceUrl: string; layerName: string; title: string; attribution: string }
  | { id: "geographic-overlay"; opacity: number; overlay: GeographicOverlayId };

export type TerrainTextureResult = {
  id: TerrainTextureRequest["id"];
  canvas: HTMLCanvasElement;
  mercatorExtent: [number, number, number, number];
  attribution: string;
  label: string;
  partialCoverage: boolean;
  coverageVerified: boolean;
};

function localProjectedToMercator(east: number, north: number, model: TerrainModelResponse): [number, number] {
  const longitudeLatitude = inverseUtmToWgs84(
    model.local_origin.projected_m.east + east,
    model.local_origin.projected_m.north + north,
    model.horizontal_crs,
  );
  return wgs84ToWebMercator(...longitudeLatitude);
}

function modelMercatorExtent(model: TerrainModelResponse): [number, number, number, number] {
  const frame = terrainGridFrame(model.grid);
  const projected: Array<[number, number]> = [];
  const segments = 12;
  for (let step = 0; step <= segments; step += 1) {
    const ratio = step / segments;
    projected.push(localProjectedToMercator(frame.west + (frame.east - frame.west) * ratio, frame.south, model));
    projected.push(localProjectedToMercator(frame.west + (frame.east - frame.west) * ratio, frame.north, model));
    projected.push(localProjectedToMercator(frame.west, frame.south + (frame.north - frame.south) * ratio, model));
    projected.push(localProjectedToMercator(frame.east, frame.south + (frame.north - frame.south) * ratio, model));
  }
  return [
    Math.min(...projected.map(([x]) => x)), Math.min(...projected.map(([, y]) => y)),
    Math.max(...projected.map(([x]) => x)), Math.max(...projected.map(([, y]) => y)),
  ];
}

export function terrainNasaProbeCoordinate(model: TerrainModelResponse): NasaGibsTileCoordinate {
  return terrainNasaProbeCoordinates(model)[0];
}

export function terrainNasaProbeCoordinates(model: TerrainModelResponse): NasaGibsTileCoordinate[] {
  const extent = modelMercatorExtent(model);
  const zoom = 9;
  const count = 2 ** zoom;
  const samples: Array<[number, number]> = [
    [(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2],
    [extent[0] * 0.9 + extent[2] * 0.1, extent[1] * 0.9 + extent[3] * 0.1],
    [extent[0] * 0.9 + extent[2] * 0.1, extent[1] * 0.1 + extent[3] * 0.9],
    [extent[0] * 0.1 + extent[2] * 0.9, extent[1] * 0.9 + extent[3] * 0.1],
    [extent[0] * 0.1 + extent[2] * 0.9, extent[1] * 0.1 + extent[3] * 0.9],
  ];
  const coordinates = new Map<string, NasaGibsTileCoordinate>();
  for (const [xValue, yValue] of samples) {
    const coordinate = {
      z: zoom,
      x: Math.max(0, Math.min(count - 1, Math.floor((xValue + WEB_MERCATOR_LIMIT) / (2 * WEB_MERCATOR_LIMIT) * count))),
      y: Math.max(0, Math.min(count - 1, Math.floor((WEB_MERCATOR_LIMIT - yValue) / (2 * WEB_MERCATOR_LIMIT) * count))),
    };
    coordinates.set(`${zoom}/${coordinate.x}/${coordinate.y}`, coordinate);
  }
  return [...coordinates.values()];
}

function tileCoordinate(value: number, zoom: number, yAxis = false): number {
  const count = 2 ** zoom;
  const normalized = yAxis
    ? (WEB_MERCATOR_LIMIT - value) / (2 * WEB_MERCATOR_LIMIT)
    : (value + WEB_MERCATOR_LIMIT) / (2 * WEB_MERCATOR_LIMIT);
  return Math.max(0, Math.min(count - 1, Math.floor(normalized * count)));
}

function xyzLayout(extent: [number, number, number, number], maxZoom: number) {
  for (let zoom = maxZoom; zoom >= 2; zoom -= 1) {
    const minX = tileCoordinate(extent[0], zoom);
    const maxX = tileCoordinate(extent[2] - 0.01, zoom);
    const minY = tileCoordinate(extent[3], zoom, true);
    const maxY = tileCoordinate(extent[1] + 0.01, zoom, true);
    const count = (maxX - minX + 1) * (maxY - minY + 1);
    if (count > MAX_TEXTURE_TILES) continue;
    const tileSpan = 2 * WEB_MERCATOR_LIMIT / 2 ** zoom;
    return {
      zoom, minX, maxX, minY, maxY,
      extent: [minX * tileSpan - WEB_MERCATOR_LIMIT, WEB_MERCATOR_LIMIT - (maxY + 1) * tileSpan,
        (maxX + 1) * tileSpan - WEB_MERCATOR_LIMIT, WEB_MERCATOR_LIMIT - minY * tileSpan] as [number, number, number, number],
    };
  }
  throw new Error("El área es demasiado extensa para preparar una textura 3D acotada.");
}

async function imageForUrl(url: string, signal: AbortSignal): Promise<ImageBitmap> {
  const response = await fetch(url, { signal, mode: "cors", cache: "force-cache" });
  if (!response.ok) throw new TileHttpError(response.status);
  return createImageBitmap(await response.blob());
}

async function xyzCanvas(
  extent: [number, number, number, number],
  maxZoom: number,
  urls: string[],
  signal: AbortSignal,
  detectNasaNoData = false,
  nasaProduct?: NasaGibsProductId,
  nasaDate?: string,
): Promise<{ canvas: HTMLCanvasElement; extent: [number, number, number, number]; partialCoverage: boolean; coverageVerified: boolean }> {
  const layout = xyzLayout(extent, maxZoom);
  const columns = layout.maxX - layout.minX + 1;
  const rows = layout.maxY - layout.minY + 1;
  const canvas = document.createElement("canvas");
  canvas.width = columns * 256;
  canvas.height = rows * 256;
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) throw new Error("El navegador no pudo crear la textura del terreno.");
  if (signal.aborted) throw new DOMException("Solicitud cancelada", "AbortError");
  const tileTasks: Array<{ url: string; x: number; y: number }> = [];
  for (let y = layout.minY; y <= layout.maxY; y += 1) {
    for (let x = layout.minX; x <= layout.maxX; x += 1) {
      const urlTemplate = urls[(x + y) % urls.length];
      const url = urlTemplate.replace("{z}", String(layout.zoom)).replace("{x}", String(x)).replace("{y}", String(y));
      tileTasks.push({ url, x, y });
    }
  }
  const settled: PromiseSettledResult<{ bitmap: ImageBitmap; x: number; y: number; coverage?: NasaGibsTileCoverage }>[] = new Array(tileTasks.length);
  let nextTile = 0;
  await Promise.all(Array.from({ length: Math.min(4, tileTasks.length) }, async () => {
    while (nextTile < tileTasks.length) {
      const index = nextTile++;
      const task = tileTasks[index];
      try {
        if (detectNasaNoData) {
          if (!nasaProduct || !nasaDate) throw new Error("Falta identificar el producto o la fecha NASA de la textura.");
          const xyz = task.url.match(/\/(\d+)\/(\d+)\/(\d+)\.(?:jpg|jpeg|png)$/i);
          if (!xyz) throw new Error("No se pudieron leer las coordenadas de la tesela NASA.");
          const [z, x, y] = xyz.slice(1).map(Number);
          const result = await loadNasaGibsTileBlob(task.url, nasaProduct, nasaDate, { z, x, y }, signal);
          settled[index] = { status: "fulfilled", value: { ...task, bitmap: await createImageBitmap(result.blob), coverage: result.coverage } };
        } else {
          settled[index] = { status: "fulfilled", value: { ...task, bitmap: await imageForUrl(task.url, signal) } };
        }
      } catch (reason) {
        settled[index] = { status: "rejected", reason };
      }
    }
  }));
  if (signal.aborted) {
    settled.forEach((result) => { if (result.status === "fulfilled") result.value.bitmap.close(); });
    throw new DOMException("Solicitud cancelada", "AbortError");
  }
  const loadedTiles = settled.filter((result): result is PromiseFulfilledResult<{ bitmap: ImageBitmap; x: number; y: number; coverage?: NasaGibsTileCoverage }> => result.status === "fulfilled");
  let coveredTiles = 0;
  loadedTiles.forEach(({ value: { bitmap, x, y } }) => {
    coveredTiles += 1;
    context.drawImage(bitmap, (x - layout.minX) * 256, (y - layout.minY) * 256, 256, 256);
    bitmap.close();
  });
  if (detectNasaNoData) {
    const sourceNotFound = settled.filter((result) => result.status === "rejected" && (result.reason instanceof TileHttpError || result.reason instanceof NasaGibsHttpError) && result.reason.status === 404).length;
    if (loadedTiles.length === 0 && sourceNotFound === settled.length) throw new TerrainTextureNoCoverageError();
    const maskResults: Array<{ x: number; y: number; coverage: NasaGibsTileCoverage }> = loadedTiles.map(({ value }) => ({
      x: value.x, y: value.y, coverage: value.coverage ?? "unverified",
    }));
    const noCoverage = maskResults.filter((result) => result.coverage === "no-coverage");
    const verifiedTiles = maskResults.filter((result) => result.coverage === "available" || result.coverage === "partial");
    const unverifiedTiles = maskResults.filter((result) => result.coverage === "unverified");
    const maskErrors = maskResults.filter((result) => result.coverage === "error");
    if (verifiedTiles.length === 0 && unverifiedTiles.length === 0 && noCoverage.length > 0 && maskErrors.length === 0) throw new TerrainTextureNoCoverageError();
    if (coveredTiles === 0 || verifiedTiles.length === 0 && unverifiedTiles.length === 0) {
      const failure = settled.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
      if (maskErrors.length > 0) throw new Error("No se pudo verificar la cobertura en NASA GIBS.");
    }
    const partialCoverage = noCoverage.length > 0 || maskErrors.length > 0
      || verifiedTiles.some((result) => result.coverage === "partial")
      || settled.some((result) => result.status === "rejected");
    return { canvas, extent: layout.extent, partialCoverage, coverageVerified: unverifiedTiles.length === 0 };
  }
  if (coveredTiles === 0) throw new Error("La fuente no devolvió teselas disponibles para esta fecha y cobertura.");
  return { canvas, extent: layout.extent, partialCoverage: coveredTiles < settled.length, coverageVerified: true };
}

async function wmsCanvas(
  path: string,
  layers: string[],
  extent: [number, number, number, number],
  signal: AbortSignal,
): Promise<HTMLCanvasElement> {
  const query = new URLSearchParams({
    SERVICE: "WMS", VERSION: "1.1.1", REQUEST: "GetMap", SRS: "EPSG:3857",
    LAYERS: layers.join(","), STYLES: "", FORMAT: "image/png", TRANSPARENT: "TRUE",
    WIDTH: "768", HEIGHT: "768", BBOX: extent.join(","),
  });
  const image = await imageForUrl(`${path}?${query.toString()}`, signal);
  const canvas = document.createElement("canvas");
  canvas.width = 768; canvas.height = 768;
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) { image.close(); throw new Error("El navegador no pudo crear la textura cartográfica."); }
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  image.close();
  return canvas;
}

const sourceCache = new Map<string, { canvas: HTMLCanvasElement; extent: [number, number, number, number]; partialCoverage: boolean; coverageVerified: boolean }>();

function cacheResult(key: string, result: { canvas: HTMLCanvasElement; extent: [number, number, number, number]; partialCoverage: boolean; coverageVerified: boolean }) {
  sourceCache.delete(key);
  sourceCache.set(key, result);
  while (sourceCache.size > 4) sourceCache.delete(sourceCache.keys().next().value as string);
}

export async function buildTerrainMapTexture(
  model: TerrainModelResponse,
  request: TerrainTextureRequest,
  signal: AbortSignal,
): Promise<TerrainTextureResult> {
  const extent = modelMercatorExtent(model);
  const cacheKey = request.id === "nasa"
    ? `nasa:${request.product}:${request.date}:${extent.map((value) => Math.round(value)).join(":")}`
    : request.id === "solar"
      ? `solar:${request.productId}:${request.serviceUrl}:${request.layerName}:${extent.map((value) => Math.round(value)).join(":")}`
    : request.id === "geographic-overlay"
      ? `geographic:${request.overlay}:${extent.map((value) => Math.round(value)).join(":")}`
      : `${request.id}:${extent.map((value) => Math.round(value)).join(":")}`;
  let raster = sourceCache.get(cacheKey);
  if (!raster) {
    if (request.id === "sentinel2024") {
      raster = await xyzCanvas(extent, HIGH_RESOLUTION_IMAGERY.sentinel2024.maxZoom,
        [HIGH_RESOLUTION_IMAGERY.sentinel2024.urlTemplate], signal);
    } else if (request.id === "pnoa") {
      raster = { canvas: await wmsCanvas(HIGH_RESOLUTION_IMAGERY.pnoa.url, [HIGH_RESOLUTION_IMAGERY.pnoa.layer], extent, signal), extent, partialCoverage: false, coverageVerified: true };
    } else if (request.id === "nasa") {
      const urls = buildGibsTileUrls(request.product, request.date);
      raster = await xyzCanvas(extent, NASA_GIBS_PRODUCTS[request.product].maxZoom, urls, signal, true, request.product, request.date);
    } else if (request.id === "solar") {
      raster = { canvas: await wmsCanvas(request.serviceUrl, [request.layerName], extent, signal), extent, partialCoverage: false, coverageVerified: true };
    } else {
      raster = {
        canvas: await wmsCanvas(appPath("/qgis/ogc/world"), [...GEOGRAPHIC_OVERLAYS[request.overlay].layers], extent, signal),
        extent,
        partialCoverage: false,
        coverageVerified: true,
      };
    }
    if (signal.aborted) throw new DOMException("Solicitud cancelada", "AbortError");
    cacheResult(cacheKey, raster);
  }

  const attribution = request.id === "sentinel2024" ? HIGH_RESOLUTION_IMAGERY.sentinel2024.attribution
    : request.id === "pnoa" ? HIGH_RESOLUTION_IMAGERY.pnoa.attribution
      : request.id === "nasa" ? SATELLITE_IMAGERY_SOURCES[request.product].attribution
        : request.id === "solar" ? request.attribution
        : '<a href="https://www.naturalearthdata.com/" target="_blank" rel="noreferrer">Natural Earth</a> · QGIS Server local';
  const label = request.id === "sentinel2024" ? HIGH_RESOLUTION_IMAGERY.sentinel2024.title
    : request.id === "pnoa" ? HIGH_RESOLUTION_IMAGERY.pnoa.title
      : request.id === "nasa" ? `${SATELLITE_IMAGERY_SOURCES[request.product].title} · ${request.date}`
        : request.id === "solar" ? request.title
        : `${GEOGRAPHIC_OVERLAYS[request.overlay].title} · Natural Earth`;
  return { id: request.id, canvas: raster.canvas, mercatorExtent: raster.extent, attribution, label, partialCoverage: raster.partialCoverage, coverageVerified: raster.coverageVerified };
}

export function terrainTextureUvForMesh(model: TerrainModelResponse, meshData: TerrainMeshData, extent: [number, number, number, number]): Float32Array {
  const uv = new Float32Array(meshData.positions.length / 3 * 2);
  const centerEast = model.grid.first_sample_local_m.east + (model.grid.columns - 1) * model.grid.sample_spacing_m.east / 2;
  const centerNorth = model.grid.first_sample_local_m.north - (model.grid.rows - 1) * model.grid.sample_spacing_m.north / 2;
  for (let vertex = 0; vertex < meshData.positions.length / 3; vertex += 1) {
    const east = meshData.positions[vertex * 3] + centerEast;
    const north = -meshData.positions[vertex * 3 + 2] + centerNorth;
    const [x, y] = localProjectedToMercator(east, north, model);
    uv[vertex * 2] = THREE.MathUtils.clamp((x - extent[0]) / (extent[2] - extent[0]), 0, 1);
    uv[vertex * 2 + 1] = THREE.MathUtils.clamp((y - extent[1]) / (extent[3] - extent[1]), 0, 1);
  }
  return uv;
}

export function availableHighResolutionTextureSource(model: TerrainModelResponse, zoom: number): HighResolutionImagerySourceId | null {
  return resolveTerrainImagerySource(model, "automatic", zoom);
}

export function resolveTerrainImagerySource(model: TerrainModelResponse, mode: HighResolutionImageryMode, zoom: number): HighResolutionImagerySourceId | null {
  const frame = terrainGridFrame(model.grid);
  const [longitude, latitude] = inverseUtmToWgs84(
    model.local_origin.projected_m.east + (frame.west + frame.east) / 2,
    model.local_origin.projected_m.north + (frame.south + frame.north) / 2,
    model.horizontal_crs,
  );
  return resolveHighResolutionImagery(mode, longitude, latitude, zoom);
}
