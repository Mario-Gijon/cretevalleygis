import assert from "node:assert/strict";
import {
  automaticGlobalContourInterval, buildGlobalContoursFromDemTile, estimateGlobalContourWork,
  MAX_GLOBAL_CONTOUR_WORK, resolveGlobalContourIntervalForDemTiles, visibleDemTiles,
} from "../src/lib/global-terrain-contours.ts";
import {
  canCacheGlobalContourTile, countGlobalContourSegments, createGlobalContourCollectionCache,
  globalContourNeighborState, globalContourTileCacheKey, signatureGlobalDemSamples,
} from "../src/lib/global-terrain-contour-cache.ts";

const makeTile = (elevationAt) => {
  const data = new Float32Array(256 * 256 * 2);
  for (let y = 0; y < 256; y += 1) {
    for (let x = 0; x < 256; x += 1) {
      const offset = (y * 256 + x) * 2;
      const elevation = elevationAt(x, y);
      data[offset] = elevation ?? 0;
      data[offset + 1] = elevation === null ? 0 : 1;
    }
  }
  return data;
};

const makeSingleCellTile = (values, valid = [true, true, true, true]) => {
  const data = new Float32Array(256 * 256 * 2);
  const corners = [[0, 0], [1, 0], [1, 1], [0, 1]];
  corners.forEach(([x, y], index) => {
    const offset = (y * 256 + x) * 2;
    data[offset] = values[index];
    data[offset + 1] = valid[index] ? 1 : 0;
  });
  return data;
};

const tileCoordinate = { z: 8, x: 120, y: 100 };
const toLocalPixel = ([longitude, latitude]) => {
  const scale = 256 * 2 ** tileCoordinate.z;
  return [
    ((longitude + 180) / 360) * scale - tileCoordinate.x * 256 - 0.5,
    ((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2) * scale - tileCoordinate.y * 256 - 0.5,
  ];
};
const edgeName = ([x, y]) => {
  if (Math.abs(y) < 1e-7) return "top";
  if (Math.abs(x - 1) < 1e-7) return "right";
  if (Math.abs(y - 1) < 1e-7) return "bottom";
  if (Math.abs(x) < 1e-7) return "left";
  return "saddle";
};
const marchingSquareSegments = (values, valid = [true, true, true, true]) => {
  const collection = buildGlobalContoursFromDemTile(makeSingleCellTile(values, valid), tileCoordinate, 100);
  const feature = collection.features.find((item) => item.properties.elevation_m === 0);
  return (feature?.geometry.coordinates ?? []).map((line) => line.map(toLocalPixel));
};
const edgePairings = (segments) => segments.map((segment) => segment.map(edgeName).sort().join("-")).sort();

const ambiguousDiagonal = [9, -1, 9, -1];
const expectedAmbiguousPairings = ["bottom-left", "right-top"];
const rotateClockwise = ([topLeft, topRight, bottomRight, bottomLeft]) => [bottomLeft, topLeft, topRight, bottomRight];
const rotateEdgeClockwise = { top: "right", right: "bottom", bottom: "left", left: "top" };
let rotatedValues = ambiguousDiagonal;
let rotatedPairings = expectedAmbiguousPairings;
for (let rotation = 0; rotation < 4; rotation += 1) {
  assert.deepEqual(edgePairings(marchingSquareSegments(rotatedValues)), rotatedPairings,
    `bilinear saddle connectivity must rotate consistently (${rotation * 90} degrees)`);
  rotatedValues = rotateClockwise(rotatedValues);
  rotatedPairings = rotatedPairings.map((pair) => pair.split("-").map((edge) => rotateEdgeClockwise[edge]).sort().join("-")).sort();
}
assert.deepEqual(edgePairings(marchingSquareSegments([1, -9, 1, -9])), ["bottom-right", "left-top"],
  "the opposite bilinear determinant sign must select the other saddle connectivity");
const mirroredValues = [ambiguousDiagonal[1], ambiguousDiagonal[0], ambiguousDiagonal[3], ambiguousDiagonal[2]];
const mirrorEdge = { top: "top", right: "left", bottom: "bottom", left: "right" };
assert.deepEqual(edgePairings(marchingSquareSegments(mirroredValues)),
  expectedAmbiguousPairings.map((pair) => pair.split("-").map((edge) => mirrorEdge[edge]).sort().join("-")).sort(),
  "saddle connectivity must remain consistent under reflection");

const exactSaddleSegments = marchingSquareSegments([1, -1, 1, -1]);
assert.equal(exactSaddleSegments.length, 4, "an exact bilinear saddle emits four branches meeting at the interpolated saddle point");
assert.ok(exactSaddleSegments.every((segment) => segment.length === 2
  && segment.some((point) => Math.abs(point[0] - 0.5) < 1e-7 && Math.abs(point[1] - 0.5) < 1e-7)),
  "all exact saddle branches meet at the center sample interpolation");
const equalLevelSegments = marchingSquareSegments([0, -1, 1, 1]);
assert.equal(equalLevelSegments.length, 1, "samples exactly on the contour level produce one non-degenerate segment");
assert.ok(equalLevelSegments[0].length === 2
  && Math.hypot(equalLevelSegments[0][0][0] - equalLevelSegments[0][1][0], equalLevelSegments[0][0][1] - equalLevelSegments[0][1][1]) > 1e-7,
  "equal-level corner intersections are deduplicated without a zero-length segment");
assert.equal(marchingSquareSegments([1, -1, 1, -1], [true, true, false, true]).length, 0,
  "NoData corners must suppress the cell instead of creating artificial contour segments");

const tile = makeTile((x) => x);
const contours = buildGlobalContoursFromDemTile(tile, { z: 8, x: 120, y: 100 }, 50);
assert.ok(contours.features.length > 0);
assert.ok(contours.features.every((feature) => feature.geometry.coordinates.length > 0));
assert.ok(contours.features.every((feature) => feature.properties.label.endsWith(" m")));
assert.ok(contours.features.some((feature) => feature.properties.major));

const makeContinuousTile = (xOffset, yOffset) => makeTile((x, y) => xOffset + x + yOffset + y + 0.25);
const topLeft = makeContinuousTile(0, 0);
const topRight = makeContinuousTile(256, 0);
const bottomLeft = makeContinuousTile(0, 256);
const bottomRight = makeContinuousTile(256, 256);
const leftTile = { z: 8, x: 120, y: 100 };
const rightTile = { ...leftTile, x: leftTile.x + 1 };
const lowerTile = { ...leftTile, y: leftTile.y + 1 };
const upperLeftContours = buildGlobalContoursFromDemTile(topLeft, leftTile, 100, {
  east: topRight, south: bottomLeft, southeast: bottomRight,
});
const upperRightContours = buildGlobalContoursFromDemTile(topRight, rightTile, 100, { south: bottomRight });
const lowerLeftContours = buildGlobalContoursFromDemTile(bottomLeft, lowerTile, 100, { east: bottomRight });
const lonLatAtWorldPixel = (x, y, zoom) => [
  (x / (256 * 2 ** zoom)) * 360 - 180,
  Math.atan(Math.sinh(Math.PI * (1 - 2 * y / (256 * 2 ** zoom)))) * 180 / Math.PI,
];
const containsLevelPoint = (collection, level, point) => collection.features
  .filter((feature) => feature.properties.elevation_m === level)
  .some((feature) => feature.geometry.coordinates.some((line) => line.some(([x, y]) =>
    Math.abs(x - point[0]) < 1e-10 && Math.abs(y - point[1]) < 1e-10)));
const eastSeamPoint = lonLatAtWorldPixel((leftTile.x + 1) * 256 + 0.5, leftTile.y * 256 + 43.75 + 0.5, leftTile.z);
assert.ok(containsLevelPoint(upperLeftContours, 300, eastSeamPoint), "west tile must extend its contour through the shared edge cell");
assert.ok(containsLevelPoint(upperRightContours, 300, eastSeamPoint), "east tile contour must meet the same shared-edge coordinate");
const southSeamPoint = lonLatAtWorldPixel(leftTile.x * 256 + 43.75 + 0.5, (leftTile.y + 1) * 256 + 0.5, leftTile.z);
assert.ok(containsLevelPoint(upperLeftContours, 300, southSeamPoint), "north tile must extend its contour through the shared edge cell");
assert.ok(containsLevelPoint(lowerLeftContours, 300, southSeamPoint), "south tile contour must meet the same shared-edge coordinate");

const emptyNeighbor = makeTile(() => null);
const eastFailedSignature = signatureGlobalDemSamples(emptyNeighbor);
const eastRecoveredSignature = signatureGlobalDemSamples(topRight);
const ownSignature = signatureGlobalDemSamples(topLeft);
const eastFailedKey = globalContourTileCacheKey(leftTile, 100, ownSignature, { east: eastFailedSignature });
const eastRecoveredKey = globalContourTileCacheKey(leftTile, 100, ownSignature, { east: eastRecoveredSignature });
assert.notEqual(eastFailedKey, eastRecoveredKey, "recovered east-edge validity/elevations must change the cache key");
const notRequested = globalContourNeighborState(false);
const requestFailed = globalContourNeighborState(true, null);
const loadedComplete = globalContourNeighborState(true, { validPixels: 256 * 256, missingPixels: 0, failedRequests: false });
const loadedPartial = globalContourNeighborState(true, { validPixels: 1, missingPixels: 256 * 256 - 1, failedRequests: false });
const loadedWithFailedFallback = globalContourNeighborState(true, { validPixels: 10, missingPixels: 256 * 256 - 10, failedRequests: true });
assert.equal(notRequested.status, "not-requested", "a neighbor omitted from the requested tile set is distinct from failure");
assert.equal(requestFailed.status, "request-failed", "a requested neighbor that throws is recorded as a failure");
assert.deepEqual(loadedComplete, { status: "loaded", completeness: "complete", failedRequests: false });
assert.deepEqual(loadedPartial, { status: "loaded", completeness: "partial", failedRequests: false },
  "a successfully loaded neighbor with NoData samples remains explicitly partial");
assert.deepEqual(loadedWithFailedFallback, { status: "loaded", completeness: "partial", failedRequests: true });
assert.equal(canCacheGlobalContourTile(false, [notRequested]), true, "an unrequested neighbor does not make the available geometry incomplete");
assert.equal(canCacheGlobalContourTile(false, [requestFailed]), false, "a requested neighbor exception must block contour caching");
assert.equal(canCacheGlobalContourTile(false, [loadedComplete]), true);
assert.equal(canCacheGlobalContourTile(false, [loadedPartial]), true, "partial validity is signed and can be cached when no request failed");
assert.equal(canCacheGlobalContourTile(false, [loadedWithFailedFallback]), false, "failed parent requests must block caching of fallback-derived edges");
const withoutEast = buildGlobalContoursFromDemTile(topLeft, leftTile, 100, { east: emptyNeighbor });
const withRecoveredEast = buildGlobalContoursFromDemTile(topLeft, leftTile, 100, { east: topRight });
assert.ok(!containsLevelPoint(withoutEast, 300, eastSeamPoint), "failed east neighbor has no edge contour");
assert.ok(containsLevelPoint(withRecoveredEast, 300, eastSeamPoint), "recovered east neighbor restores the shared contour");
const recoveryCache = createGlobalContourCollectionCache(4, 10_000);
if (canCacheGlobalContourTile(false, [requestFailed])) recoveryCache.remember(eastFailedKey, withoutEast);
assert.equal(recoveryCache.size, 0, "geometry generated while the east neighbor is failed must not be retained");
if (canCacheGlobalContourTile(false, [loadedComplete])) recoveryCache.remember(eastRecoveredKey, withRecoveredEast);
assert.equal(recoveryCache.get(eastRecoveredKey), withRecoveredEast, "recovered east geometry can be cached under its sample signature");

const southFailedSignature = signatureGlobalDemSamples(emptyNeighbor);
const southRecoveredSignature = signatureGlobalDemSamples(bottomLeft);
const southFailedKey = globalContourTileCacheKey(leftTile, 100, ownSignature, { south: southFailedSignature });
const southRecoveredKey = globalContourTileCacheKey(leftTile, 100, ownSignature, { south: southRecoveredSignature });
assert.notEqual(southFailedKey, southRecoveredKey, "recovered south-edge validity/elevations must change the cache key");
const withoutSouth = buildGlobalContoursFromDemTile(topLeft, leftTile, 100, { south: emptyNeighbor });
const withRecoveredSouth = buildGlobalContoursFromDemTile(topLeft, leftTile, 100, { south: bottomLeft });
assert.ok(!containsLevelPoint(withoutSouth, 300, southSeamPoint), "failed south neighbor has no edge contour");
assert.ok(containsLevelPoint(withRecoveredSouth, 300, southSeamPoint), "recovered south neighbor restores the shared contour");
assert.equal(canCacheGlobalContourTile(false, [notRequested, requestFailed]), false, "a failed south request must also block caching");

const changedEastElevation = topRight.slice();
changedEastElevation[(7 * 256) * 2] += 123;
assert.notEqual(
  eastRecoveredKey,
  globalContourTileCacheKey(leftTile, 100, ownSignature, { east: signatureGlobalDemSamples(changedEastElevation) }),
  "an east-edge elevation change with unchanged validity must alter the cache key",
);
const changedSouthElevation = bottomLeft.slice();
changedSouthElevation[7 * 2] += 123;
assert.notEqual(
  southRecoveredKey,
  globalContourTileCacheKey(leftTile, 100, ownSignature, { south: signatureGlobalDemSamples(changedSouthElevation) }),
  "a south-edge elevation change with unchanged validity must alter the cache key",
);
const southeastSignature = signatureGlobalDemSamples(bottomRight);
const southeastKey = globalContourTileCacheKey(leftTile, 100, ownSignature, { southeast: southeastSignature });
const changedSoutheastCorner = bottomRight.slice();
changedSoutheastCorner[0] += 123;
assert.notEqual(
  southeastKey,
  globalContourTileCacheKey(leftTile, 100, ownSignature, { southeast: signatureGlobalDemSamples(changedSoutheastCorner) }),
  "changing the southeast tile's northwest corner must invalidate the shared corner-cell geometry",
);
const invalidSoutheastCorner = bottomRight.slice();
invalidSoutheastCorner[1] = 0;
assert.notEqual(
  southeastKey,
  globalContourTileCacheKey(leftTile, 100, ownSignature, { southeast: signatureGlobalDemSamples(invalidSoutheastCorner) }),
  "changing southeast-corner validity must invalidate its shared corner-cell geometry",
);

const changedOwn = topLeft.slice();
changedOwn[(128 * 256 + 128) * 2] += 321;
const changedOwnKey = globalContourTileCacheKey(leftTile, 100, signatureGlobalDemSamples(changedOwn), { east: eastRecoveredSignature });
assert.notEqual(eastRecoveredKey, changedOwnKey, "changed own-tile samples must not reuse obsolete geometry");
const ownValidityChanged = topLeft.slice();
ownValidityChanged[(128 * 256 + 128) * 2 + 1] = 0;
assert.notEqual(
  signatureGlobalDemSamples(topLeft).all,
  signatureGlobalDemSamples(ownValidityChanged).all,
  "own-tile validity changes must be represented in the cache signature",
);

const makeCollection = (segments) => ({
  type: "FeatureCollection",
  features: segments === 0 ? [] : [{
    type: "Feature",
    properties: { elevation_m: 100, major: false, label: "100 m" },
    geometry: { type: "MultiLineString", coordinates: Array.from({ length: segments }, () => [[0, 0], [1, 1]]) },
  }],
});
const lru = createGlobalContourCollectionCache(3, 5);
const twoSegments = makeCollection(2);
lru.remember("a", twoSegments);
lru.remember("b", twoSegments);
lru.remember("c", makeCollection(1));
assert.equal(lru.get("a"), twoSegments, "cache hit should return and promote the collection");
lru.remember("d", twoSegments);
assert.equal(lru.get("b"), undefined, "least recently used entry should be evicted at the entry cap");
assert.equal(lru.size, 3);
assert.equal(lru.segmentCount, 5);
lru.remember("e", makeCollection(4));
assert.equal(lru.get("e") && countGlobalContourSegments(lru.get("e")), 4);
assert.equal(lru.segmentCount, 4, "segment cap should evict older collections until the retained segment total fits");
assert.equal(lru.get("a"), undefined);
lru.remember("oversize", makeCollection(6));
assert.equal(lru.get("oversize"), undefined, "a single over-budget collection should not enter the cache");
assert.equal(lru.segmentCount, 4);

assert.equal(automaticGlobalContourInterval(3), 200);
assert.equal(automaticGlobalContourInterval(6), 100);
assert.equal(automaticGlobalContourInterval(8), 50);
assert.equal(automaticGlobalContourInterval(10), 20);
assert.equal(automaticGlobalContourInterval(12), 10);
assert.equal(automaticGlobalContourInterval(13), 5);

const extent = [-100_000, -100_000, 100_000, 100_000];
const visible = visibleDemTiles(extent, 12, 4);
assert.ok(visible.tiles.length <= 4);
assert.ok(visible.tiles.length > 0);
assert.ok(visible.tiles.every((item) => item.z === visible.zoom));

const makeMountainTile = (tileX, tileY) => makeTile((x, y) => {
  const worldX = tileX * 256 + x;
  const worldY = tileY * 256 + y;
  return 2_450
    + 1_250 * Math.sin(worldX / 55) * Math.sin(worldY / 61)
    + 260 * Math.sin((worldX + worldY) / 19);
});
const mountainTiles = [];
const mountainCoordinates = [];
const mountainIndexes = new Map();
for (let tileY = 0; tileY < 6; tileY += 1) {
  for (let tileX = 0; tileX < 6; tileX += 1) {
    const index = mountainTiles.length;
    mountainTiles.push(makeMountainTile(tileX, tileY));
    mountainCoordinates.push({ z: 12, x: 2000 + tileX, y: 1000 + tileY });
    mountainIndexes.set(`${tileX}/${tileY}`, index);
  }
}
const mountainNeighbors = mountainCoordinates.map((_, index) => {
  const tileX = index % 6;
  const tileY = Math.floor(index / 6);
  const east = mountainIndexes.get(`${tileX + 1}/${tileY}`);
  const south = mountainIndexes.get(`${tileX}/${tileY + 1}`);
  const southeast = mountainIndexes.get(`${tileX + 1}/${tileY + 1}`);
  return {
    ...(east === undefined ? {} : { east: mountainTiles[east] }),
    ...(south === undefined ? {} : { south: mountainTiles[south] }),
    ...(southeast === undefined ? {} : { southeast: mountainTiles[southeast] }),
  };
});
const requestedIntervalM = 5;
const effectiveMountainInterval = resolveGlobalContourIntervalForDemTiles(mountainTiles, requestedIntervalM, mountainNeighbors);
const estimatedMountainCrossings = mountainTiles.reduce((total, data, index) =>
  total + estimateGlobalContourWork(data, effectiveMountainInterval, MAX_GLOBAL_CONTOUR_WORK - total, mountainNeighbors[index]), 0);
assert.equal(mountainTiles.length, 36, "benchmark must build a 6 by 6 set of independent DEM tiles");
assert.ok(effectiveMountainInterval > requestedIntervalM, "mountainous DEM should coarsen the requested interval");
assert.ok(estimatedMountainCrossings <= MAX_GLOBAL_CONTOUR_WORK, "all 36 tiles and their generated seam cells must fit the shared work budget");

const generationStart = performance.now();
const mountainCollections = mountainTiles.map((data, index) => buildGlobalContoursFromDemTile(
  data,
  mountainCoordinates[index],
  effectiveMountainInterval,
  mountainNeighbors[index],
));
const generationElapsedMs = performance.now() - generationStart;
const mountainSegments = mountainCollections.reduce((total, collection) => total + countGlobalContourSegments(collection), 0);
assert.equal(mountainCollections.length, 36, "benchmark must build actual contour geometry for all 36 tiles");
assert.ok(mountainSegments > 0, "mountain benchmark must create real contour segments");

const signatureStart = performance.now();
const mountainSignatures = mountainTiles.map(signatureGlobalDemSamples);
const signatureElapsedMs = performance.now() - signatureStart;
assert.equal(mountainSignatures.length, 36);
for (let tileY = 0; tileY < 6; tileY += 1) {
  for (let tileX = 0; tileX < 6; tileX += 1) {
    const index = mountainIndexes.get(`${tileX}/${tileY}`);
    const east = mountainIndexes.get(`${tileX + 1}/${tileY}`);
    const south = mountainIndexes.get(`${tileX}/${tileY + 1}`);
    if (east !== undefined) {
      const keyBeforeEastChange = globalContourTileCacheKey(mountainCoordinates[index], effectiveMountainInterval, mountainSignatures[index], { east: mountainSignatures[east] });
      const changedEast = mountainTiles[east].slice();
      changedEast[1] = 0;
      const keyAfterEastChange = globalContourTileCacheKey(mountainCoordinates[index], effectiveMountainInterval, mountainSignatures[index], { east: signatureGlobalDemSamples(changedEast) });
      assert.notEqual(keyBeforeEastChange, keyAfterEastChange, "east-border validity affects neighboring contour cache entries");
    }
    if (south !== undefined) {
      const keyBeforeSouthChange = globalContourTileCacheKey(mountainCoordinates[index], effectiveMountainInterval, mountainSignatures[index], { south: mountainSignatures[south] });
      const changedSouth = mountainTiles[south].slice();
      changedSouth[1] = 0;
      const keyAfterSouthChange = globalContourTileCacheKey(mountainCoordinates[index], effectiveMountainInterval, mountainSignatures[index], { south: signatureGlobalDemSamples(changedSouth) });
      assert.notEqual(keyBeforeSouthChange, keyAfterSouthChange, "south-border validity affects neighboring contour cache entries");
    }
  }
}

console.log(`Global DEM contours: ${contours.features.length} levels; east/south seams continuous; failed-neighbor recovery and own-data cache invalidation pass; LRU ${lru.size} entries/${lru.segmentCount} segments. 36-tile mountain benchmark (6x6): requested ${requestedIntervalM} m, common interval ${effectiveMountainInterval} m; ${estimatedMountainCrossings} estimated level crossings (limit ${MAX_GLOBAL_CONTOUR_WORK}); ${mountainSegments} real geometry segments; ${generationElapsedMs.toFixed(0)} ms generation, ${signatureElapsedMs.toFixed(0)} ms data signatures; ${visible.tiles.length} bounded DEM tile(s).`);
