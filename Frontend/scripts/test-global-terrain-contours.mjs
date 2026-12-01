import assert from "node:assert/strict";
import {
  automaticGlobalContourInterval, buildGlobalContoursFromDemTile, visibleDemTiles,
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

console.log(`Global DEM contours: ${contours.features.length} levels; ${tiles.tiles.length} bounded DEM tile(s).`);
