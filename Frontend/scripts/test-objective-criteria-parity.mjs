import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import GeoJSON from "ol/format/GeoJSON.js";
import { getArea, getLength } from "ol/sphere.js";

const fixture = JSON.parse(await readFile(new URL("../../Backend/tests/fixtures/objective_criteria_parity.json", import.meta.url), "utf8"));
const source = await readFile(new URL("../src/lib/objective-criteria.ts", import.meta.url), "utf8");
const javascript = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const criteriaModule = await import(`data:text/javascript;base64,${Buffer.from(javascript).toString("base64")}`);
const criteria = criteriaModule.OBJECTIVE_CRITERIA;
assert.deepEqual(criteria.map((criterion) => criterion.id), fixture.criterion_ids);
const format = new GeoJSON();
const analysis = { result: fixture.analysis_result };
const tolerance = (expected) => Math.max(1e-9, Math.abs(expected) * 1e-12);

for (const [name, geometry] of Object.entries(fixture.geometries)) {
  const projected = format.readGeometry(geometry, { dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" });
  const area = getArea(projected, { projection: "EPSG:3857" });
  const perimeter = getLength(projected, { projection: "EPSG:3857" });
  assert.ok(Math.abs(area - geometry.expected_area_m2) <= tolerance(geometry.expected_area_m2), `${name} area`);
  assert.ok(Math.abs(perimeter - geometry.expected_perimeter_m) <= tolerance(geometry.expected_perimeter_m), `${name} perimeter`);
  const context = { area: { geometryInfo: { kind: "Area", area, perimeter } }, result: analysis };
  for (const [criterionId, expected] of Object.entries(fixture.expected_values)) {
    const criterion = criteria.find((item) => item.id === criterionId);
    assert.ok(criterion, `missing criterion ${criterionId}`);
    const actual = criterion.getValue(context);
    assert.equal(typeof actual, "number", `${criterionId} should have a value`);
    assert.ok(Math.abs(actual - expected) <= tolerance(expected), `${criterionId}: ${actual} != ${expected}`);
  }
  assert.ok(Math.abs(criteria.find((item) => item.id === "geometry-area-ha").getValue(context) - area / 10000) <= tolerance(area / 10000));
  assert.ok(Math.abs(criteria.find((item) => item.id === "geometry-perimeter-m").getValue(context) - perimeter) <= tolerance(perimeter));
}

const nullResult = structuredClone(fixture.analysis_result);
nullResult.elevation.statistics = null;
nullResult.slope.distribution.denominator_pixel_count = 0;
const nullContext = {
  area: { geometryInfo: { kind: "Area", area: 0, perimeter: 0 } },
  result: { result: nullResult },
};
assert.equal(criteria.find((item) => item.id === "elevation-minimum-m").getValue(nullContext), null);
assert.equal(criteria.find((item) => item.id === "slope-up-to-15-percent").getValue(nullContext), null);
assert.equal(criteria.find((item) => item.id === "slope-minimum-percent").getValue(nullContext), 0);

console.log("Objective criteria frontend parity fixture passed.");
