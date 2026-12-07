import assert from "node:assert/strict";
import { transform } from "ol/proj.js";
import {
  isPersistedTerrainGeometryMismatch,
  PERSISTED_TERRAIN_GEOMETRY_MISMATCH,
  terrainRequestGeometry,
  terrainResultMatchesGeometry,
} from "../src/lib/terrain-analysis-geometry.ts";

const canonical = {
  type: "Polygon",
  coordinates: [[
    [24.123456789123456, 35.123456789123456],
    [24.124567891234567, 35.123456789123456],
    [24.124567891234567, 35.124678912345678],
    [24.123456789123456, 35.124678912345678],
    [24.123456789123456, 35.123456789123456],
  ]],
};
const locallyProjected = structuredClone(canonical);
locallyProjected.coordinates[0] = locallyProjected.coordinates[0].map((coordinate) =>
  transform(transform(coordinate, "EPSG:4326", "EPSG:3857"), "EPSG:3857", "EPSG:4326"));

assert.notDeepEqual(locallyProjected, canonical,
  "an EPSG:4326 → EPSG:3857 → EPSG:4326 round trip can change coordinate bits");
assert.deepEqual(terrainRequestGeometry(locallyProjected, {
  canonicalGeometry: canonical, eligible: true, geometryChangesPending: false,
}), canonical, "individual persistent analysis uses the saved canonical geometry");
assert.deepEqual(terrainRequestGeometry(locallyProjected, {
  canonicalGeometry: canonical, eligible: false, geometryChangesPending: true,
}), locallyProjected, "temporary or edited geometry remains local");

const canonicalBatchGeometry = terrainRequestGeometry(locallyProjected, {
  canonicalGeometry: canonical, eligible: true, geometryChangesPending: false,
});
assert.deepEqual(canonicalBatchGeometry, canonical, "batch persistent analysis uses the saved canonical geometry");
assert.deepEqual(JSON.parse(JSON.stringify(canonicalBatchGeometry)), canonical,
  "GeoJSON JSON serialization preserves the canonical coordinate numbers exactly");
assert.equal(terrainResultMatchesGeometry({ geometry: canonical }, canonical), true,
  "a result for the stored geometry may be reused");
assert.equal(terrainResultMatchesGeometry({ geometry: locallyProjected }, canonical), false,
  "a result for a different coordinate structure must be recalculated");
const modifiedGeometry = structuredClone(canonical);
modifiedGeometry.coordinates[0][1][0] += 1e-12;
assert.equal(terrainResultMatchesGeometry({ geometry: canonical }, modifiedGeometry), false,
  "editing even one coordinate invalidates the previously calculated result");
assert.equal(terrainResultMatchesGeometry({ geometry: canonical }, { ...canonical, coordinates: structuredClone(canonical.coordinates).map((ring) => ring) }), true,
  "matching coordinate values remain reusable regardless of object identity");
assert.equal(isPersistedTerrainGeometryMismatch(409,
  "The exact coordinate structure does not match the stored geometry revision."), true);
assert.equal(isPersistedTerrainGeometryMismatch(409, "Another terrain process is running."), false);
assert.equal(isPersistedTerrainGeometryMismatch(412,
  "The exact coordinate structure does not match the stored geometry revision."), false);
assert.equal(PERSISTED_TERRAIN_GEOMETRY_MISMATCH, "persisted_geometry_mismatch");

console.log("terrain persistence geometry regressions passed");
