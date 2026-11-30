import assert from "node:assert/strict";
import { inverseUtmToWgs84, wgs84ToWebMercator } from "../src/lib/terrain-coordinate-projection.ts";

const cases = [
  { crs: "EPSG:32631", easting: 500_000, northing: 0, expectedLongitude: 3 },
  { crs: "EPSG:25830", easting: 500_000, northing: 0, expectedLongitude: -3 },
  { crs: "EPSG:32733", easting: 500_000, northing: 10_000_000, expectedLongitude: 15 },
];

for (const testCase of cases) {
  const [longitude, latitude] = inverseUtmToWgs84(testCase.easting, testCase.northing, testCase.crs);
  assert.ok(Math.abs(longitude - testCase.expectedLongitude) < 1e-7, `${testCase.crs} central meridian`);
  assert.ok(Math.abs(latitude) < 1e-7, `${testCase.crs} equator`);
  const [x, y] = wgs84ToWebMercator(longitude, latitude);
  assert.ok(Number.isFinite(x) && Number.isFinite(y), `${testCase.crs} finite Web Mercator`);
  assert.ok(Math.abs(y) < 0.02, `${testCase.crs} equator maps to y=0`);
}

assert.throws(() => inverseUtmToWgs84(0, 0, "EPSG:3035"), /CRS/);
console.log("terrain coordinate projection smoke test passed");
