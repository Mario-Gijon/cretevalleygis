import { getSharedTerrariumDataTileSource, type TerrariumDemTile } from "@/lib/terrarium-data-tile";
import {
  buildGlobalContoursFromDemTile, mergeGlobalContourCollections, resolveGlobalContourIntervalForDemTiles,
  type GlobalContourCollection, type DemTileCoordinate, type GlobalContourNeighbors,
} from "@/lib/global-terrain-contours";
import {
  canCacheGlobalContourTile, createGlobalContourCollectionCache, globalContourNeighborState, globalContourTileCacheKey,
  signatureGlobalDemSamples,
  type GlobalDemSamplesSignature,
} from "@/lib/global-terrain-contour-cache";

const MAX_CONCURRENT_DEM_READS = 4;
const contourTileCache = createGlobalContourCollectionCache(32, 360_000);

function abortError(): DOMException {
  return new DOMException("La solicitud de curvas se canceló.", "AbortError");
}

export async function loadGlobalContourCollections(
  tiles: DemTileCoordinate[],
  intervalM: number,
  signal: AbortSignal,
): Promise<{ collection: GlobalContourCollection; failedTiles: number; effectiveIntervalM: number }> {
  const demTiles: Array<TerrariumDemTile | null> = new Array(tiles.length).fill(null);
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
        demTiles[index] = dem;
        if (dem.stats.failedRequests) failedTiles += 1;
      } catch (error) {
        if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
        failedTiles += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_DEM_READS, tiles.length) }, worker));
  if (signal.aborted) throw signal.reason ?? abortError();

  const tileCount = 2 ** (tiles[0]?.z ?? 0);
  const neighborIndexes = tiles.map((tile) => {
    const eastX = (tile.x + 1) % tileCount;
    const southY = tile.y + 1;
    return {
      east: coordinateKeys.get(`${tile.z}/${eastX}/${tile.y}`),
      south: southY < tileCount ? coordinateKeys.get(`${tile.z}/${tile.x}/${southY}`) : undefined,
      southeast: southY < tileCount ? coordinateKeys.get(`${tile.z}/${eastX}/${southY}`) : undefined,
    };
  });
  const demData = demTiles.map((dem) => dem?.data ?? null);
  const neighborsByTile: GlobalContourNeighbors[] = neighborIndexes.map(({ east, south, southeast }) => ({
    ...(east !== undefined && demTiles[east] ? { east: demTiles[east]!.data } : {}),
    ...(south !== undefined && demTiles[south] ? { south: demTiles[south]!.data } : {}),
    ...(southeast !== undefined && demTiles[southeast] ? { southeast: demTiles[southeast]!.data } : {}),
  }));
  const effectiveIntervalM = resolveGlobalContourIntervalForDemTiles(demData, intervalM, neighborsByTile);
  const signatures = new Map<Float32Array, GlobalDemSamplesSignature>();
  const signatureFor = (data: Float32Array) => {
    const known = signatures.get(data);
    if (known) return known;
    const signature = signatureGlobalDemSamples(data);
    signatures.set(data, signature);
    return signature;
  };

  const collections: GlobalContourCollection[] = new Array(tiles.length);
  for (let index = 0; index < tiles.length; index += 1) {
    const tile = tiles[index];
    const dem = demTiles[index];
    if (!dem) {
      collections[index] = { type: "FeatureCollection", features: [] };
      continue;
    }
    const indexes = neighborIndexes[index];
    const eastTile = indexes.east === undefined ? null : demTiles[indexes.east];
    const southTile = indexes.south === undefined ? null : demTiles[indexes.south];
    const southeastTile = indexes.southeast === undefined ? null : demTiles[indexes.southeast];
    const east = eastTile?.data;
    const south = southTile?.data;
    const southeast = southeastTile?.data;
    const cacheable = canCacheGlobalContourTile(dem.stats.failedRequests, [
      globalContourNeighborState(indexes.east !== undefined, eastTile?.stats),
      globalContourNeighborState(indexes.south !== undefined, southTile?.stats),
      globalContourNeighborState(indexes.southeast !== undefined, southeastTile?.stats),
    ]);
    const cacheKey = cacheable ? globalContourTileCacheKey(tile, effectiveIntervalM, signatureFor(dem.data), {
      ...(east ? { east: signatureFor(east) } : {}),
      ...(south ? { south: signatureFor(south) } : {}),
      ...(southeast ? { southeast: signatureFor(southeast) } : {}),
    }) : "";
    const cached = cacheable ? contourTileCache.get(cacheKey) : undefined;
    if (cached) {
      collections[index] = cached;
      continue;
    }
    const collection = buildGlobalContoursFromDemTile(dem.data, tile, effectiveIntervalM, {
      ...(east ? { east } : {}), ...(south ? { south } : {}), ...(southeast ? { southeast } : {}),
    });
    if (cacheable) contourTileCache.remember(cacheKey, collection);
    collections[index] = collection;
  }
  return { collection: mergeGlobalContourCollections(collections), failedTiles, effectiveIntervalM };
}
