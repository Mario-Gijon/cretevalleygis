import { getSharedTerrariumDataTileSource } from "@/lib/terrarium-data-tile";
import {
  buildGlobalContoursFromDemTile, mergeGlobalContourCollections, resolveGlobalContourIntervalForDemTiles,
  type GlobalContourCollection, type DemTileCoordinate,
} from "@/lib/global-terrain-contours";

const MAX_CACHED_TILE_CONTOURS = 32;
const MAX_CACHED_CONTOUR_SEGMENTS = 360_000;
const MAX_CONCURRENT_DEM_READS = 4;
const contourTileCache = new Map<string, GlobalContourCollection>();
let cachedContourSegments = 0;

function segmentCount(collection: GlobalContourCollection): number {
  return collection.features.reduce((count, feature) => count + feature.geometry.coordinates.length, 0);
}

function remember(key: string, value: GlobalContourCollection): void {
  const previous = contourTileCache.get(key);
  if (previous) cachedContourSegments -= segmentCount(previous);
  contourTileCache.delete(key);
  contourTileCache.set(key, value);
  cachedContourSegments += segmentCount(value);
  while (contourTileCache.size > MAX_CACHED_TILE_CONTOURS || cachedContourSegments > MAX_CACHED_CONTOUR_SEGMENTS) {
    const oldest = contourTileCache.keys().next().value;
    if (oldest === undefined) break;
    cachedContourSegments -= segmentCount(contourTileCache.get(oldest)!);
    contourTileCache.delete(oldest);
  }
}

function abortError(): DOMException {
  return new DOMException("La solicitud de curvas se canceló.", "AbortError");
}

export async function loadGlobalContourCollections(
  tiles: DemTileCoordinate[],
  intervalM: number,
  signal: AbortSignal,
): Promise<{ collection: GlobalContourCollection; failedTiles: number; effectiveIntervalM: number }> {
  const demTiles: Array<Float32Array | null> = new Array(tiles.length).fill(null);
  let nextIndex = 0;
  let failedTiles = 0;
  const source = getSharedTerrariumDataTileSource();
  const coordinateKeys = new Map<string, number>();
  tiles.forEach((tile, index) => coordinateKeys.set(`${tile.z}/${tile.x}/${tile.y}`, index));
  const worker = async () => {
    while (true) {
      if (signal.aborted) throw signal.reason ?? abortError();
      const index = nextIndex++;
      if (index >= tiles.length) return;
      const tile = tiles[index];
      try {
        const dem = await source.loadDemTile(tile.z, tile.x, tile.y, signal);
        if (signal.aborted) throw signal.reason ?? abortError();
        demTiles[index] = dem.data;
      } catch (error) {
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
        failedTiles += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_DEM_READS, tiles.length) }, worker));
  if (signal.aborted) throw signal.reason ?? abortError();
  const effectiveIntervalM = resolveGlobalContourIntervalForDemTiles(demTiles, intervalM);
  const collections: GlobalContourCollection[] = new Array(tiles.length);
  const tileCount = 2 ** (tiles[0]?.z ?? 0);
  for (let index = 0; index < tiles.length; index += 1) {
    const tile = tiles[index];
    const dem = demTiles[index];
    if (!dem) {
      collections[index] = { type: "FeatureCollection", features: [] };
      continue;
    }
    const eastX = (tile.x + 1) % tileCount;
    const southY = tile.y + 1;
    const eastIndex = coordinateKeys.get(`${tile.z}/${eastX}/${tile.y}`);
    const southIndex = southY < tileCount ? coordinateKeys.get(`${tile.z}/${tile.x}/${southY}`) : undefined;
    const southeastIndex = southY < tileCount ? coordinateKeys.get(`${tile.z}/${eastX}/${southY}`) : undefined;
    const east = eastIndex === undefined ? null : demTiles[eastIndex];
    const south = southIndex === undefined ? null : demTiles[southIndex];
    const southeast = southeastIndex === undefined ? null : demTiles[southeastIndex];
    const continuityKey = `${east ? "e" : "-"}${south ? "s" : "-"}${southeast ? "d" : "-"}`;
    const cacheKey = `${tile.z}/${tile.x}/${tile.y}/${effectiveIntervalM}/${continuityKey}`;
    const cached = contourTileCache.get(cacheKey);
    if (cached) {
      contourTileCache.delete(cacheKey);
      contourTileCache.set(cacheKey, cached);
      collections[index] = cached;
      continue;
    }
    const collection = buildGlobalContoursFromDemTile(dem, tile, effectiveIntervalM, {
      ...(east ? { east } : {}), ...(south ? { south } : {}), ...(southeast ? { southeast } : {}),
    });
    remember(cacheKey, collection);
    collections[index] = collection;
  }
  return { collection: mergeGlobalContourCollections(collections), failedTiles, effectiveIntervalM };
}
