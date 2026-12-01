import assert from "node:assert/strict";
import {
  automaticGlobalContourInterval, buildGlobalContoursFromDemTile, estimateGlobalContourWork,
  MAX_GLOBAL_CONTOUR_WORK, resolveGlobalContourIntervalForDemTiles, visibleDemTiles,
} from "../src/lib/global-terrain-contours.ts";

const tile = new Float32Array(256 * 256 * 2);
for (let y = 0; y < 256; y += 1) {
  for (let x = 0; x < 256; x += 1) {
    const offset = (y * 256 + x) * 2;
    tile[offset] = x;
    tile[offset + 1] = 1;
  }
}
const contours = buildGlobalContoursFromDemTile(tile, { z: 8, x: 120, y: 100 }, 50);
assert.ok(contours.features.length > 0);
assert.ok(contours.features.every((feature) => feature.geometry.coordinates.length > 0));
assert.ok(contours.features.every((feature) => feature.properties.label.endsWith(" m")));
assert.ok(contours.features.some((feature) => feature.properties.major));

const makeContinuousTile = (xOffset, yOffset) => {
  const data = new Float32Array(256 * 256 * 2);
  for (let y = 0; y < 256; y += 1) {
    for (let x = 0; x < 256; x += 1) {
      const offset = (y * 256 + x) * 2;
      data[offset] = xOffset + x + yOffset + y + 0.25;
      data[offset + 1] = 1;
    }
  }
  return data;
};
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

const missing = new Float32Array(tile.length);
assert.deepEqual(buildGlobalContoursFromDemTile(missing, { z: 8, x: 120, y: 100 }, 50).features, []);
assert.equal(automaticGlobalContourInterval(3), 200);
assert.equal(automaticGlobalContourInterval(6), 100);
assert.equal(automaticGlobalContourInterval(8), 50);
assert.equal(automaticGlobalContourInterval(10), 20);
assert.equal(automaticGlobalContourInterval(12), 10);
assert.equal(automaticGlobalContourInterval(13), 5);

const extent = [-100_000, -100_000, 100_000, 100_000];
const tiles = visibleDemTiles(extent, 12, 4);
assert.ok(tiles.tiles.length <= 4);
assert.ok(tiles.tiles.length > 0);
assert.ok(tiles.tiles.every((item) => item.z === tiles.zoom));

const mountain = new Float32Array(256 * 256 * 2);
for (let y = 0; y < 256; y += 1) {
  for (let x = 0; x < 256; x += 1) {
    const offset = (y * 256 + x) * 2;
    mountain[offset] = 2_800 + 700 * Math.sin(x / 12) * Math.sin(y / 15) + x * 1.1 + y * 0.7;
    mountain[offset + 1] = 1;
  }
}
const mountainStart = performance.now();
const mountainInterval = resolveGlobalContourIntervalForDemTiles([mountain], 5);
const mountainWork = estimateGlobalContourWork(mountain, mountainInterval, MAX_GLOBAL_CONTOUR_WORK);
const mountainContours = buildGlobalContoursFromDemTile(mountain, { z: 12, x: 2030, y: 1400 }, mountainInterval);
const mountainElapsedMs = performance.now() - mountainStart;
const mountainSegments = mountainContours.features.reduce((count, feature) => count + feature.geometry.coordinates.length, 0);
assert.ok(mountainInterval > 5, "mountainous DEM should coarsen the requested interval within the shared work budget");
assert.ok(mountainWork <= MAX_GLOBAL_CONTOUR_WORK, "effective mountain contour work must stay under the viewport budget");
assert.ok(mountainSegments <= MAX_GLOBAL_CONTOUR_WORK * 2, "mountain contour allocation must stay bounded");
const mountainViewportInterval = resolveGlobalContourIntervalForDemTiles(Array.from({ length: 36 }, () => mountain), 5);
const mountainViewportWork = Array.from({ length: 36 }, () => estimateGlobalContourWork(mountain, mountainViewportInterval, MAX_GLOBAL_CONTOUR_WORK))
  .reduce((total, work) => total + work, 0);
assert.ok(mountainViewportInterval >= mountainInterval, "the viewport-wide interval must account for every visible mountain tile");
assert.ok(mountainViewportWork <= MAX_GLOBAL_CONTOUR_WORK, "all 36 mountain tiles must share the same bounded work budget");

console.log(`Global DEM contours: ${contours.features.length} levels; adjacent tile seams continuous; mountain interval ${mountainInterval} m (${mountainSegments} segments, ${mountainElapsedMs.toFixed(0)} ms); 36-tile mountain viewport ${mountainViewportInterval} m / ${mountainViewportWork} crossings; ${tiles.tiles.length} bounded DEM tile(s).`);
