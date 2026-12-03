import assert from "node:assert/strict";
import {
  buildGibsDescribeDomainsUrl,
  buildGibsTileUrls,
  classifyNasaTileCoverage,
  gibsDatesAvailableAsOf,
  gibsTileCoordinate,
  inspectNasaGibsTile,
  isNasaGibsProductId,
  nasaOpacityRatio,
  nasaReflectancePixelsContainData,
  NASA_GIBS_PRODUCTS,
  parseGibsDateCatalog,
  preserveGibsDateForProductChange,
  resolveGibsDateSelection,
} from "../src/lib/nasa-gibs.ts";

const officialProducts = {
  viirs: ["VIIRS_SNPP_CorrectedReflectance_TrueColor", 375],
  modis: ["MODIS_Terra_CorrectedReflectance_TrueColor", 250],
  modisAqua: ["MODIS_Aqua_CorrectedReflectance_TrueColor", 250],
  viirsNoaa20: ["VIIRS_NOAA20_CorrectedReflectance_TrueColor", 375],
  viirsNoaa21: ["VIIRS_NOAA21_CorrectedReflectance_TrueColor", 375],
};
assert.deepEqual(Object.keys(NASA_GIBS_PRODUCTS), Object.keys(officialProducts));
for (const [id, [layer, resolution]] of Object.entries(officialProducts)) {
  assert.equal(isNasaGibsProductId(id), true);
  assert.equal(NASA_GIBS_PRODUCTS[id].layer, layer);
  assert.equal(NASA_GIBS_PRODUCTS[id].resolutionMeters, resolution);
  assert.equal(NASA_GIBS_PRODUCTS[id].tileMatrixSet, "GoogleMapsCompatible_Level9");
  assert.equal(NASA_GIBS_PRODUCTS[id].format, "jpg");
  assert.equal(NASA_GIBS_PRODUCTS[id].maxZoom, 9);
  assert.match(buildGibsDescribeDomainsUrl(id), new RegExp(`LAYER=${layer}`));
  assert.equal(buildGibsTileUrls(id, "2026-11-02").length, 3);
}
assert.equal(isNasaGibsProductId("other"), false);

const catalogXml = `<Domains><DimensionDomain><ows:Identifier>time</ows:Identifier><Domain>2026-11-01/2026-11-02/P1D,2026-12-02/2026-12-04/P1D</Domain></DimensionDomain></Domains>`;
const catalog = parseGibsDateCatalog(catalogXml);
assert.deepEqual(catalog, {
  valid: true,
  dates: ["2026-11-01", "2026-11-02", "2026-12-02", "2026-12-03", "2026-12-04"],
});
assert.deepEqual(gibsDatesAvailableAsOf(catalog.dates, "2026-12-03"), [
  "2026-11-01", "2026-11-02", "2026-12-02", "2026-12-03",
]);
const terraDates = gibsDatesAvailableAsOf(["2026-11-02", "2026-12-02"], "2026-12-03");
assert.equal(resolveGibsDateSelection("latest", terraDates), "2026-12-02", "latest never advances to the current unpublished date");
assert.equal(resolveGibsDateSelection("2026-11-02", terraDates), "2026-11-02", "manual historical dates remain selected");
assert.equal(preserveGibsDateForProductChange("2026-11-02", ["2026-11-02", "2026-12-03"]), "2026-11-02");
assert.equal(preserveGibsDateForProductChange("2026-12-02", ["2026-12-03"]), "latest", "an unavailable date falls back to the new product latest");
assert.deepEqual(parseGibsDateCatalog(`<Domains><DimensionDomain><ows:Identifier>time</ows:Identifier><Domain></Domain></DimensionDomain></Domains>`), { valid: true, dates: [] });
assert.deepEqual(parseGibsDateCatalog(`<Exception>temporarily unavailable</Exception>`), { valid: false, dates: [] }, "metadata errors remain distinct from a valid empty catalog");
assert.deepEqual(parseGibsDateCatalog(`<Domains><DimensionDomain><ows:Identifier>time</ows:Identifier><Domain>not-a-date</Domain></DimensionDomain></Domains>`), { valid: false, dates: [] }, "malformed catalog text is an error, not an empty catalog");
assert.deepEqual(parseGibsDateCatalog(`<Domains><DimensionDomain><ows:Identifier>time</ows:Identifier><Domain>2026-02-31</Domain></DimensionDomain></Domains>`), { valid: false, dates: [] }, "invalid calendar dates are rejected");

assert.deepEqual(gibsTileCoordinate(-3.7, 37.8, 9), { z: 9, x: 250, y: 197 }, "tile coordinates match the known Jaen observation tile");
assert.equal(gibsTileCoordinate(356.3, 37.8, 9).x, 250, "wrapped map longitudes keep the same geographic tile");
assert.equal(nasaOpacityRatio(0), 0);
assert.equal(nasaOpacityRatio(100), 1);
assert.equal(nasaOpacityRatio(-15), 0);
assert.equal(nasaOpacityRatio(140), 1);

const blackPixels = new Uint8ClampedArray(32 * 32 * 4);
const imageryPixels = new Uint8ClampedArray(32 * 32 * 4);
for (let pixel = 0; pixel < 32 * 32; pixel += 1) {
  const offset = pixel * 4;
  imageryPixels[offset] = 45;
  imageryPixels[offset + 1] = 70;
  imageryPixels[offset + 2] = 92;
  imageryPixels[offset + 3] = 255;
}
assert.equal(nasaReflectancePixelsContainData(blackPixels), false, "black JPEG tiles represent no coverage");
assert.equal(nasaReflectancePixelsContainData(imageryPixels), true, "non-black reflectance pixels represent imagery");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 1, emptyTiles: 0, notFoundTiles: 0, errorTiles: 0 }), "available");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 1, emptyTiles: 1, notFoundTiles: 0, errorTiles: 0 }), "partial");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 0, emptyTiles: 1, notFoundTiles: 2, errorTiles: 0 }), "no-coverage");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 0, emptyTiles: 0, notFoundTiles: 0, errorTiles: 1 }), "error", "a network failure is never reported as missing observations");

const previousDocument = globalThis.document;
const previousCreateImageBitmap = globalThis.createImageBitmap;
let tilePixels = imageryPixels;
globalThis.document = {
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage() {},
      getImageData: () => ({ data: tilePixels }),
    }),
  }),
};
globalThis.createImageBitmap = async () => ({ close() {} });
try {
  const coordinate = { z: 9, x: 250, y: 197 };
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", coordinate, new AbortController().signal,
    async () => new Response("missing", { status: 404 })), "no-coverage");
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", coordinate, new AbortController().signal,
    async () => new Response("temporary failure", { status: 503 })), "error");
  tilePixels = blackPixels;
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", coordinate, new AbortController().signal,
    async () => new Response("jpeg", { status: 200 })), "no-coverage");
  tilePixels = imageryPixels;
  let attempts = 0;
  const recoverableFetch = async () => {
    attempts += 1;
    return attempts === 1 ? new Response("temporary failure", { status: 503 }) : new Response("jpeg", { status: 200 });
  };
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", coordinate, new AbortController().signal, recoverableFetch), "error");
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", coordinate, new AbortController().signal, recoverableFetch), "available", "a retry can recover a failed tile without remounting the viewer");

  const controller = new AbortController();
  const pendingRequest = inspectNasaGibsTile("modis", "2026-11-02", coordinate, controller.signal,
    (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })));
  controller.abort();
  await assert.rejects(pendingRequest, { name: "AbortError" }, "rapid changes cancel obsolete tile requests");
} finally {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
  if (previousCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
  else globalThis.createImageBitmap = previousCreateImageBitmap;
}

console.log("NASA GIBS regressions passed.");
