import type { GlobalContourCollection, DemTileCoordinate } from "./global-terrain-contours.ts";

const TILE_SIZE = 256;
const TILE_PIXEL_COUNT = TILE_SIZE * TILE_SIZE;
const MIN_VALIDITY = 0.99;

export type GlobalDemSamplesSignature = {
  all: string;
  west: string;
  north: string;
  northWest: string;
  validSamples: number;
};

export type GlobalContourNeighborSignatures = {
  east?: GlobalDemSamplesSignature;
  south?: GlobalDemSamplesSignature;
  southeast?: GlobalDemSamplesSignature;
};

export type GlobalContourNeighborState =
  | { status: "not-requested" }
  | { status: "request-failed" }
  | { status: "loaded"; completeness: "complete" | "partial"; failedRequests: boolean };

type HashState = { first: number; second: number };

function updateHash(hash: HashState, token: number): void {
  hash.first = Math.imul(hash.first ^ token, 0x01000193);
  hash.second = Math.imul(hash.second ^ (token ^ 0x85ebca6b), 0xc2b2ae35);
}

function formatHash(hash: HashState): string {
  return `${(hash.first >>> 0).toString(16).padStart(8, "0")}${(hash.second >>> 0).toString(16).padStart(8, "0")}`;
}

/** Hashes precisely the valid elevation samples used by contour extraction and its shared edges. */
export function signatureGlobalDemSamples(data: Float32Array): GlobalDemSamplesSignature {
  if (data.length < TILE_SIZE * TILE_SIZE * 2) {
    return { all: "invalid", west: "invalid", north: "invalid", northWest: "invalid", validSamples: 0 };
  }
  const sampleBits = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const all: HashState = { first: 0x811c9dc5, second: 0x9e3779b9 };
  const west: HashState = { first: 0x811c9dc5, second: 0x9e3779b9 };
  const north: HashState = { first: 0x811c9dc5, second: 0x9e3779b9 };
  const northWest: HashState = { first: 0x811c9dc5, second: 0x9e3779b9 };
  let validSamples = 0;

  for (let y = 0; y < TILE_SIZE; y += 1) {
    for (let x = 0; x < TILE_SIZE; x += 1) {
      const elevationIndex = (y * TILE_SIZE + x) * 2;
      const valid = data[elevationIndex + 1] >= MIN_VALIDITY && Number.isFinite(data[elevationIndex]);
      const token = valid ? sampleBits.getUint32(elevationIndex * Float32Array.BYTES_PER_ELEMENT, true) : 0x7fc00000;
      if (valid) validSamples += 1;
      updateHash(all, token);
      if (x === 0) updateHash(west, token);
      if (y === 0) updateHash(north, token);
      if (x === 0 && y === 0) updateHash(northWest, token);
    }
  }

  return { all: formatHash(all), west: formatHash(west), north: formatHash(north), northWest: formatHash(northWest), validSamples };
}

export function globalContourTileCacheKey(
  coordinate: DemTileCoordinate,
  intervalM: number,
  own: GlobalDemSamplesSignature,
  neighbors: GlobalContourNeighborSignatures = {},
): string {
  return [
    coordinate.z, coordinate.x, coordinate.y, intervalM, own.all,
    `e:${neighbors.east?.west ?? "-"}`,
    `s:${neighbors.south?.north ?? "-"}`,
    `d:${neighbors.southeast?.northWest ?? "-"}`,
  ].join("/");
}

/** Distinguishes an omitted neighbor from a requested tile that failed to produce a DEM. */
export function globalContourNeighborState(
  requested: boolean,
  stats?: { validPixels: number; missingPixels: number; failedRequests: boolean } | null,
): GlobalContourNeighborState {
  if (!requested) return { status: "not-requested" };
  if (!stats) return { status: "request-failed" };
  return {
    status: "loaded",
    completeness: stats.validPixels === TILE_PIXEL_COUNT && stats.missingPixels === 0 ? "complete" : "partial",
    failedRequests: stats.failedRequests,
  };
}

/** Failed requests can expose fallback pixels, but their results should not be retained as complete. */
export function canCacheGlobalContourTile(
  ownFailedRequests: boolean,
  neighbors: GlobalContourNeighborState[],
): boolean {
  return !ownFailedRequests && neighbors.every((neighbor) =>
    neighbor.status === "not-requested"
    || (neighbor.status === "loaded" && !neighbor.failedRequests));
}

export function countGlobalContourSegments(collection: GlobalContourCollection): number {
  return collection.features.reduce((count, feature) => count + feature.geometry.coordinates.length, 0);
}

export type GlobalContourCollectionCache = {
  get(key: string): GlobalContourCollection | undefined;
  remember(key: string, value: GlobalContourCollection): void;
  clear(): void;
  readonly size: number;
  readonly segmentCount: number;
};

/** Small bounded LRU: both the entry count and retained geometry segments stay capped. */
export function createGlobalContourCollectionCache(
  maximumEntries = 32,
  maximumSegments = 360_000,
): GlobalContourCollectionCache {
  const entries = new Map<string, GlobalContourCollection>();
  let cachedSegments = 0;

  const remove = (key: string) => {
    const previous = entries.get(key);
    if (!previous) return;
    cachedSegments -= countGlobalContourSegments(previous);
    entries.delete(key);
  };

  return {
    get(key) {
      const value = entries.get(key);
      if (!value) return undefined;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    remember(key, value) {
      remove(key);
      const segments = countGlobalContourSegments(value);
      if (maximumEntries < 1 || maximumSegments < 0 || segments > maximumSegments) return;
      entries.set(key, value);
      cachedSegments += segments;
      while (entries.size > maximumEntries || cachedSegments > maximumSegments) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        remove(oldest);
      }
    },
    clear() {
      entries.clear();
      cachedSegments = 0;
    },
    get size() { return entries.size; },
    get segmentCount() { return cachedSegments; },
  };
}
