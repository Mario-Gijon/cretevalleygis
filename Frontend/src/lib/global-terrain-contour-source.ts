import { getSharedTerrariumDataTileSource } from "@/lib/terrarium-data-tile";
import {
  buildGlobalContoursFromDemTile, mergeGlobalContourCollections,
  type GlobalContourCollection, type DemTileCoordinate,
} from "@/lib/global-terrain-contours";

const MAX_CACHED_TILE_CONTOURS = 32;
const MAX_CONCURRENT_DEM_READS = 4;
const contourTileCache = new Map<string, GlobalContourCollection>();

function remember(key: string, value: GlobalContourCollection): void {
  contourTileCache.delete(key);
  contourTileCache.set(key, value);
  while (contourTileCache.size > MAX_CACHED_TILE_CONTOURS) {
    const oldest = contourTileCache.keys().next().value;
    if (oldest === undefined) break;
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
): Promise<{ collection: GlobalContourCollection; failedTiles: number }> {
  const results: GlobalContourCollection[] = new Array(tiles.length);
  let nextIndex = 0;
  let failedTiles = 0;
  const source = getSharedTerrariumDataTileSource();
  const worker = async () => {
    while (true) {
      if (signal.aborted) throw signal.reason ?? abortError();
      const index = nextIndex++;
      if (index >= tiles.length) return;
      const tile = tiles[index];
      const key = `${tile.z}/${tile.x}/${tile.y}/${intervalM}`;
      const cached = contourTileCache.get(key);
      if (cached) {
        contourTileCache.delete(key);
        contourTileCache.set(key, cached);
        results[index] = cached;
        continue;
      }
      try {
        const dem = await source.loadDemTile(tile.z, tile.x, tile.y, signal);
        if (signal.aborted) throw signal.reason ?? abortError();
        const collection = buildGlobalContoursFromDemTile(dem.data, tile, intervalM);
        remember(key, collection);
        results[index] = collection;
      } catch (error) {
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
        failedTiles += 1;
        results[index] = { type: "FeatureCollection", features: [] };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_DEM_READS, tiles.length) }, worker));
  if (signal.aborted) throw signal.reason ?? abortError();
  return { collection: mergeGlobalContourCollections(results), failedTiles };
}
