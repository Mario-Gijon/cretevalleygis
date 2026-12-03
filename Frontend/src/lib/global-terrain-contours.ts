export type GlobalContourInterval = "auto" | 5 | 10 | 20 | 50 | 100 | 200;

export type GlobalContourFeature = {
  type: "Feature";
  properties: { elevation_m: number; major: boolean; label: string };
  geometry: { type: "MultiLineString"; coordinates: Array<Array<[number, number]>> };
};

export type GlobalContourCollection = {
  type: "FeatureCollection";
  features: GlobalContourFeature[];
};

export type DemTileCoordinate = { z: number; x: number; y: number };
export type GlobalContourNeighbors = { east?: Float32Array; south?: Float32Array; southeast?: Float32Array };

const TILE_SIZE = 256;
const WEB_MERCATOR_LIMIT = 20_037_508.342789244;
const EARTH_RADIUS = 6_378_137;
const MAX_MERCATOR_LATITUDE = 85.05112878;
export const MAX_GLOBAL_CONTOUR_WORK = 120_000;
const CONTOUR_INTERVAL_STEPS = [5, 10, 20, 50, 100, 200, 500, 1_000, 2_000, 5_000, 10_000];

export function automaticGlobalContourInterval(zoom: number): number {
  if (zoom < 4) return 200;
  if (zoom < 7) return 100;
  if (zoom < 9) return 50;
  if (zoom < 11) return 20;
  if (zoom < 13) return 10;
  return 5;
}

export function resolveGlobalContourInterval(choice: GlobalContourInterval, zoom: number): number {
  return choice === "auto" ? automaticGlobalContourInterval(zoom) : choice;
}

function validDemSample(data: Float32Array, x: number, y: number): number | null {
  const index = (y * TILE_SIZE + x) * 2;
  return data[index + 1] >= 0.99 && Number.isFinite(data[index]) ? data[index] : null;
}

function neighborSample(
  neighbors: GlobalContourNeighbors,
  x: number,
  y: number,
): number | null {
  if (x >= TILE_SIZE && y >= TILE_SIZE) return neighbors.southeast ? validDemSample(neighbors.southeast, 0, 0) : null;
  if (x >= TILE_SIZE) return neighbors.east ? validDemSample(neighbors.east, 0, y) : null;
  if (y >= TILE_SIZE) return neighbors.south ? validDemSample(neighbors.south, x, 0) : null;
  return null;
}

function tileSample(data: Float32Array, neighbors: GlobalContourNeighbors, x: number, y: number): number | null {
  return x < TILE_SIZE && y < TILE_SIZE
    ? validDemSample(data, x, y)
    : neighborSample(neighbors, x, y);
}

/** Estimates contour level crossings before allocating the viewport's line geometry. */
export function estimateGlobalContourWork(
  data: Float32Array,
  intervalM: number,
  stopAfter = Number.MAX_SAFE_INTEGER,
  neighbors: GlobalContourNeighbors = {},
): number {
  if (!Number.isFinite(intervalM) || intervalM <= 0 || data.length < TILE_SIZE * TILE_SIZE * 2) return 0;
  let work = 0;
  const cellRows = neighbors.south ? TILE_SIZE : TILE_SIZE - 1;
  const cellColumns = neighbors.east ? TILE_SIZE : TILE_SIZE - 1;
  for (let y = 0; y < cellRows; y += 1) {
    for (let x = 0; x < cellColumns; x += 1) {
      const topLeft = tileSample(data, neighbors, x, y);
      const topRight = tileSample(data, neighbors, x + 1, y);
      const bottomRight = tileSample(data, neighbors, x + 1, y + 1);
      const bottomLeft = tileSample(data, neighbors, x, y + 1);
      if (topLeft === null || topRight === null || bottomRight === null || bottomLeft === null) continue;
      const minimum = Math.min(topLeft, topRight, bottomRight, bottomLeft);
      const maximum = Math.max(topLeft, topRight, bottomRight, bottomLeft);
      if (maximum - minimum < 1e-6) continue;
      const firstLevel = Math.ceil(minimum / intervalM) * intervalM;
      const lastLevel = Math.floor(maximum / intervalM) * intervalM;
      if (lastLevel < firstLevel) continue;
      work += Math.floor((lastLevel - firstLevel) / intervalM) + 1;
      if (work > stopAfter) return work;
    }
  }
  return work;
}

/** Coarsens every visible tile together when dense relief would create excessive geometry. */
export function resolveGlobalContourIntervalForDemTiles(
  dataTiles: Array<Float32Array | null>,
  requestedIntervalM: number,
  neighborsByTile: GlobalContourNeighbors[] = [],
): number {
  const validTiles = dataTiles.flatMap((data, index) => data ? [{ data, neighbors: neighborsByTile[index] ?? {} }] : []);
  if (validTiles.length === 0) return requestedIntervalM;
  let interval = CONTOUR_INTERVAL_STEPS.find((step) => step >= requestedIntervalM) ?? Math.max(requestedIntervalM, CONTOUR_INTERVAL_STEPS.at(-1)!);
  while (true) {
    let totalWork = 0;
    for (const { data, neighbors } of validTiles) {
      totalWork += estimateGlobalContourWork(data, interval, MAX_GLOBAL_CONTOUR_WORK - totalWork, neighbors);
      if (totalWork > MAX_GLOBAL_CONTOUR_WORK) break;
    }
    if (totalWork <= MAX_GLOBAL_CONTOUR_WORK) return interval;
    const next = CONTOUR_INTERVAL_STEPS.find((step) => step > interval);
    interval = next ?? interval * 2;
  }
}

export function lonLatBoundsToWebMercatorExtent(bounds: [number, number, number, number]): [number, number, number, number] {
  const project = (longitude: number, latitude: number): [number, number] => {
    const boundedLatitude = Math.max(-MAX_MERCATOR_LATITUDE, Math.min(MAX_MERCATOR_LATITUDE, latitude));
    const latitudeRadians = boundedLatitude * Math.PI / 180;
    return [longitude * Math.PI / 180 * EARTH_RADIUS,
      Math.log(Math.tan(Math.PI / 4 + latitudeRadians / 2)) * EARTH_RADIUS];
  };
  const [west, south] = project(bounds[0], bounds[1]);
  const [east, north] = project(bounds[2], bounds[3]);
  return [west, south, east, north];
}

function wrappedX(x: number, zoom: number): number {
  const count = 2 ** zoom;
  return ((x % count) + count) % count;
}

export function visibleDemTiles(
  extent: [number, number, number, number],
  requestedZoom: number,
  maximumTiles = 36,
  minimumZoom = 3,
  maximumZoom = 15,
): { zoom: number; tiles: DemTileCoordinate[] } {
  const [west, south, east, north] = extent;
  const boundedExtent: [number, number, number, number] = [
    Math.max(-WEB_MERCATOR_LIMIT, west), Math.max(-WEB_MERCATOR_LIMIT, south),
    Math.min(WEB_MERCATOR_LIMIT, east), Math.min(WEB_MERCATOR_LIMIT, north),
  ];
  let zoom = Math.max(minimumZoom, Math.min(maximumZoom, Math.floor(requestedZoom)));
  let tiles: DemTileCoordinate[] = [];
  for (; zoom >= minimumZoom; zoom -= 1) {
    const count = 2 ** zoom;
    const toX = (value: number) => Math.floor(((value + WEB_MERCATOR_LIMIT) / (2 * WEB_MERCATOR_LIMIT)) * count);
    const toY = (value: number) => Math.floor(((WEB_MERCATOR_LIMIT - value) / (2 * WEB_MERCATOR_LIMIT)) * count);
    const minX = toX(boundedExtent[0]);
    const maxX = toX(Math.min(boundedExtent[2], WEB_MERCATOR_LIMIT - 0.001));
    const minY = Math.max(0, Math.min(count - 1, toY(Math.min(boundedExtent[3], WEB_MERCATOR_LIMIT - 0.001))));
    const maxY = Math.max(0, Math.min(count - 1, toY(Math.max(boundedExtent[1], -WEB_MERCATOR_LIMIT + 0.001))));
    const next: DemTileCoordinate[] = [];
    const seen = new Set<string>();
    for (let y = minY; y <= maxY; y += 1) {
      for (let x = minX; x <= maxX; x += 1) {
        const wrapped = wrappedX(x, zoom);
        const key = `${wrapped}/${y}`;
        if (seen.has(key)) continue;
        seen.add(key);
        next.push({ z: zoom, x: wrapped, y });
      }
    }
    tiles = next;
    if (tiles.length <= maximumTiles) break;
  }
  return { zoom: Math.max(minimumZoom, zoom), tiles };
}

function worldPixelToLonLat(x: number, y: number, zoom: number): [number, number] {
  const scale = TILE_SIZE * 2 ** zoom;
  const longitude = (x / scale) * 360 - 180;
  const mercatorY = Math.PI * (1 - 2 * y / scale);
  const latitude = (Math.atan(Math.sinh(mercatorY)) * 180) / Math.PI;
  return [longitude, latitude];
}

function crossing(
  a: number,
  b: number,
  first: [number, number],
  second: [number, number],
  level: number,
): [number, number] | null {
  if (!((a < level && b >= level) || (b < level && a >= level))) return null;
  const ratio = (level - a) / (b - a);
  return [first[0] + (second[0] - first[0]) * ratio, first[1] + (second[1] - first[1]) * ratio];
}

function uniqueCrossings(points: Array<[number, number] | null>): Array<[number, number]> {
  const unique: Array<[number, number]> = [];
  for (const point of points) {
    if (!point || unique.some((known) => Math.hypot(known[0] - point[0], known[1] - point[1]) < 1e-10)) continue;
    unique.push(point);
  }
  return unique;
}

/** Resolves the saddle using the bilinear DEM interpolant, not the arithmetic corner mean. */
function saddleSegments(
  heights: [number, number, number, number],
  points: Array<[number, number]>,
  level: number,
  cellX: number,
  cellY: number,
): Array<Array<[number, number]>> {
  const [topLeft, topRight, bottomRight, bottomLeft] = heights;
  const determinant = (topLeft - level) * (bottomRight - level)
    - (topRight - level) * (bottomLeft - level);
  if (determinant > 0) return [[points[0], points[1]], [points[2], points[3]]];
  if (determinant < 0) return [[points[0], points[3]], [points[1], points[2]]];

  // At an exact bilinear saddle the contour passes through the critical point.
  const mixed = topLeft - topRight + bottomRight - bottomLeft;
  if (mixed === 0) return [];
  const saddle: [number, number] = [
    cellX + (topLeft - bottomLeft) / mixed,
    cellY + (topLeft - topRight) / mixed,
  ];
  return points.map((point) => [point, saddle]);
}

/** Extracts contours from a real interleaved DEM tile; missing samples are never interpolated. */
export function buildGlobalContoursFromDemTile(
  data: Float32Array,
  coordinate: DemTileCoordinate,
  intervalM: number,
  neighbors: GlobalContourNeighbors = {},
): GlobalContourCollection {
  if (!Number.isFinite(intervalM) || intervalM <= 0 || data.length < TILE_SIZE * TILE_SIZE * 2) {
    return { type: "FeatureCollection", features: [] };
  }
  const segmentsByLevel = new Map<number, Array<Array<[number, number]>>>();
  const sample = (x: number, y: number) => tileSample(data, neighbors, x, y);
  const cellRows = neighbors.south ? TILE_SIZE : TILE_SIZE - 1;
  const cellColumns = neighbors.east ? TILE_SIZE : TILE_SIZE - 1;
  for (let y = 0; y < cellRows; y += 1) {
    for (let x = 0; x < cellColumns; x += 1) {
      const values = [sample(x, y), sample(x + 1, y), sample(x + 1, y + 1), sample(x, y + 1)];
      if (values.some((value) => value === null)) continue;
      const heights = values as number[];
      const minimum = Math.min(...heights);
      const maximum = Math.max(...heights);
      if (maximum - minimum < 1e-6) continue;
      const firstLevel = Math.ceil(minimum / intervalM) * intervalM;
      const lastLevel = Math.floor(maximum / intervalM) * intervalM;
      const corners: Array<[number, number]> = [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]];
      for (let level = firstLevel; level <= lastLevel; level += intervalM) {
        const points = uniqueCrossings([
          crossing(heights[0], heights[1], corners[0], corners[1], level),
          crossing(heights[1], heights[2], corners[1], corners[2], level),
          crossing(heights[2], heights[3], corners[2], corners[3], level),
          crossing(heights[3], heights[0], corners[3], corners[0], level),
        ]);
        if (points.length !== 2 && points.length !== 4) continue;
        let segments = segmentsByLevel.get(level);
        if (!segments) {
          segments = [];
          segmentsByLevel.set(level, segments);
        }
        if (points.length === 2) segments.push(points);
        else segments.push(...saddleSegments(heights as [number, number, number, number], points, level, x, y));
      }
    }
  }

  return {
    type: "FeatureCollection",
    features: [...segmentsByLevel.entries()].map(([elevation, segments]) => ({
      type: "Feature",
      properties: { elevation_m: elevation, major: Math.round(elevation / intervalM) % 5 === 0, label: `${Math.round(elevation)} m` },
      geometry: { type: "MultiLineString", coordinates: segments.map((segment) => segment.map(([x, y]) =>
        worldPixelToLonLat(coordinate.x * TILE_SIZE + x + 0.5, coordinate.y * TILE_SIZE + y + 0.5, coordinate.z))) },
    })),
  };
}

export function mergeGlobalContourCollections(collections: GlobalContourCollection[]): GlobalContourCollection {
  return { type: "FeatureCollection", features: collections.flatMap((collection) => collection.features) };
}
