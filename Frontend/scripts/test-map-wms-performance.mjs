import assert from "node:assert/strict";
import { DEFAULT_CARTOGRAPHIC_LAYER_ORDER } from "../src/lib/cartographic-layers.ts";
import {
  compositableGeographicOverlayRun,
  geographicOverlayWmsLayers,
} from "../src/lib/map-wms-optimization.ts";

const fullOpacity = { boundaries: 100, localities: 100, rivers: 100, lakes: 100 };
const visibleGeographicOrder = DEFAULT_CARTOGRAPHIC_LAYER_ORDER.filter((id) => id.startsWith("geographic:") && id !== "geographic:contours");

assert.deepEqual(compositableGeographicOverlayRun(visibleGeographicOrder, fullOpacity),
  ["boundaries", "localities", "rivers", "lakes"], "default opaque overlays retain their cartographic order in one request");
assert.equal(geographicOverlayWmsLayers(["boundaries", "localities"]),
  "boundaries_110m,boundaries_50m,boundaries_10m,localities_110m,localities_50m,localities_10m",
  "combined GetMap requests include every scale variant in layer order");
assert.deepEqual(compositableGeographicOverlayRun(["geographic:localities", "geographic:boundaries"], fullOpacity),
  ["localities", "boundaries"], "a user-selected reverse order is retained");
assert.deepEqual(compositableGeographicOverlayRun(["high-resolution-imagery", "geographic:boundaries", "geographic:localities"], fullOpacity),
  ["boundaries", "localities"], "unrelated layers outside the run do not prevent grouping");
assert.equal(compositableGeographicOverlayRun(["geographic:boundaries"], fullOpacity), null,
  "one visible geographic layer uses its original source");
assert.equal(compositableGeographicOverlayRun(["geographic:boundaries", "geographic:localities"], { ...fullOpacity, localities: 65 }), null,
  "partial opacity keeps individual layer composition");
assert.equal(compositableGeographicOverlayRun(["geographic:boundaries", "solar-irradiation", "geographic:localities"], fullOpacity), null,
  "a visible layer interleaved by cartographic order keeps separate sources");
assert.equal(compositableGeographicOverlayRun(["geographic:boundaries", "geographic:contours", "geographic:localities"], fullOpacity), null,
  "vector contours interleaved in the order keep separate sources");

console.log("Map WMS performance regressions passed.");
