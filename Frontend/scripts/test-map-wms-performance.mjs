import assert from "node:assert/strict";
import { DEFAULT_CARTOGRAPHIC_LAYER_ORDER } from "../src/lib/cartographic-layers.ts";
import {
  compositableGeographicOverlayRun,
  geographicOverlayWmsLayers,
  isCurrentGeographicOverlayRequest,
} from "../src/lib/map-wms-optimization.ts";

const fullOpacity = { boundaries: 100, localities: 100, rivers: 100, lakes: 100 };
const visibleGeographicOrder = DEFAULT_CARTOGRAPHIC_LAYER_ORDER.filter((id) => id.startsWith("geographic:") && id !== "geographic:contours");

assert.deepEqual(compositableGeographicOverlayRun(visibleGeographicOrder, fullOpacity),
  ["boundaries", "localities", "rivers", "lakes"], "default opaque overlays retain their cartographic order in one request");
assert.equal(geographicOverlayWmsLayers(["boundaries", "localities"]),
  "localities_110m,localities_50m,localities_10m,boundaries_110m,boundaries_50m,boundaries_10m",
  "WMS paints the bottom layer first while retaining each layer's scale-variant order");
assert.equal(geographicOverlayWmsLayers(["rivers", "lakes"]),
  "lakes_110m,lakes_50m,lakes_10m,rivers_110m,rivers_50m,rivers_10m",
  "the top user layer is serialized last for overlapping rivers and lakes");
assert.equal(geographicOverlayWmsLayers(["boundaries", "localities", "rivers", "lakes"]),
  "lakes_110m,lakes_50m,lakes_10m,rivers_110m,rivers_50m,rivers_10m,localities_110m,localities_50m,localities_10m,boundaries_110m,boundaries_50m,boundaries_10m",
  "the full contiguous overlay run is serialized from bottom to top without changing variant order");
assert.equal(geographicOverlayWmsLayers(["lakes", "rivers"]),
  "rivers_110m,rivers_50m,rivers_10m,lakes_110m,lakes_50m,lakes_10m",
  "reversing user order reverses overlay groups without reversing variants");
assert.deepEqual(compositableGeographicOverlayRun(["geographic:localities", "geographic:boundaries"], fullOpacity),
  ["localities", "boundaries"], "a user-selected reverse order is retained");
assert.equal(isCurrentGeographicOverlayRequest(["rivers", "lakes"], 4, ["rivers", "lakes"], 4), true,
  "a current request for the active group and view remains eligible");
assert.equal(isCurrentGeographicOverlayRequest(["rivers", "lakes"], 3, ["rivers", "lakes"], 4), false,
  "a failed request from an obsolete map view cannot disable the current group");
assert.equal(isCurrentGeographicOverlayRequest(["boundaries", "localities"], 4, ["rivers", "lakes"], 4), false,
  "a response for a previous group cannot change availability after rapid selection changes");
assert.equal(isCurrentGeographicOverlayRequest(undefined, undefined, ["rivers", "lakes"], 4), false,
  "an image event without a captured request identity cannot trigger the fallback");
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
