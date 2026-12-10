import assert from "node:assert/strict";
import { normalizeIsolatedTopographicPreferences, cartographicLayerRenderOrder } from "../src/lib/isolated-terrain-layers.ts";

const migrated = normalizeIsolatedTopographicPreferences(undefined, undefined, "slope");
assert.equal(migrated.visibility.slope, true, "legacy exclusive theme migrates into the matching visual layer");
assert.equal(migrated.visibility.elevation, false);

const saved = normalizeIsolatedTopographicPreferences(
  { elevation: true, hillshade: true, slope: false, aspect: true },
  { elevation: 0, hillshade: 40, slope: 75, aspect: 60 },
  "slope",
);
assert.deepEqual(saved.visibility, { elevation: true, hillshade: true, slope: false, aspect: true });
assert.equal(saved.opacities.elevation, 0, "zero opacity remains a valid saved preference");
assert.equal(saved.opacities.hillshade, 40);

const lower = ["high-resolution-imagery", "topography:slope", "solar-irradiation"];
const upper = ["high-resolution-imagery", "solar-irradiation", "topography:slope"];
// Earlier layers are rendered on top, matching MapView's descending z-index.
assert.ok(cartographicLayerRenderOrder(lower, "topography:slope") > cartographicLayerRenderOrder(lower, "solar-irradiation"));
assert.ok(cartographicLayerRenderOrder(upper, "topography:slope") < cartographicLayerRenderOrder(upper, "solar-irradiation"));

console.log("Isolated terrain layer preference and render-order checks passed.");
