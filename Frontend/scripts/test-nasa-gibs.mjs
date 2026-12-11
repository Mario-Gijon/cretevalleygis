import assert from "node:assert/strict";
import XYZ from "ol/source/XYZ.js";
import { get as getProjection } from "ol/proj.js";
import {
  buildGibsDescribeDomainsUrl,
  buildGibsTileUrls,
  buildNasaNoDataMaskWmsUrl,
  applyNasaNoDataMaskAlpha,
  classifyNasaTileCoverage,
  findPreviousNasaObservation,
  gibsDatesAvailableAsOf,
  gibsTileCoordinate,
  gibsViewportTileCoordinates,
  inspectNasaGibsTile,
  isNasaGibsProductId,
  nasaOpacityRatio,
  nasaCoordinateFromOpenLayersTile,
  NASA_AUTOMATIC_LOOKBACK_DAYS,
  nasaProductHasNoDataMask,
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
assert.deepEqual(gibsViewportTileCoordinates([0, 0], [-1, -1, 1, 1], 3), [
  { z: 3, x: 4, y: 4 }, { z: 3, x: 3, y: 4 }, { z: 3, x: 3, y: 3 },
  { z: 3, x: 4, y: 3 }, { z: 3, x: 4, y: 4 },
].filter((tile, index, list) => list.findIndex((entry) => entry.x === tile.x && entry.y === tile.y) === index),
"viewport sampling is bounded to the center and four corners without duplicate tile requests");
assert.equal(nasaOpacityRatio(0), 0);
assert.equal(nasaOpacityRatio(100), 1);
assert.equal(nasaOpacityRatio(-15), 0);
assert.equal(nasaOpacityRatio(140), 1);
assert.equal(nasaProductHasNoDataMask("modis"), true);
assert.equal(nasaProductHasNoDataMask("modisAqua"), true);
assert.equal(nasaProductHasNoDataMask("viirs"), false);
const maskUrl = new URL(buildNasaNoDataMaskWmsUrl("modis", "2026-12-02", { z: 8, x: 145, y: 101 }));
assert.equal(maskUrl.searchParams.get("LAYERS"), "MODIS_Terra_Data_No_Data");
assert.equal(maskUrl.searchParams.get("TIME"), "2026-12-02");
assert.equal(maskUrl.searchParams.get("FORMAT"), "image/png");
assert.equal(maskUrl.searchParams.get("WIDTH"), "256", "the compositing mask aligns at native tile resolution");

const previousImageConstructor = globalThis.Image;
globalThis.Image = class TestImage {};
try {
  const projection = getProjection("EPSG:3857");
  assert.ok(projection);
  const imageSource = new XYZ({ urls: buildGibsTileUrls("modis", "2026-12-02"), maxZoom: 9 });
  const imageTile = imageSource.getTile(8, -111, 101, 1, projection);
  const openLayersTileCoord = imageTile.getTileCoord();
  assert.deepEqual(openLayersTileCoord, [8, -111, 101], "XYZ getTileCoord keeps positive top-left-origin Y and the unwrapped world X");
  const urlTileCoord = imageSource.getTileCoordForTileUrlFunction(openLayersTileCoord, projection);
  assert.deepEqual(urlTileCoord, [8, 145, 101], "the actual XYZ image URL wraps X into the canonical world");
  const imageUrl = imageSource.getTileUrlFunction()(urlTileCoord, 1, projection);
  assert.ok(imageUrl);
  assert.match(imageUrl, /\/8\/101\/145\.jpg$/);
  const imageCoordinate = nasaCoordinateFromOpenLayersTile(openLayersTileCoord, imageUrl);
  assert.deepEqual(imageCoordinate, { z: 8, x: 145, y: 101 }, "the mask coordinate follows the OpenLayers tile and its actual wrapped image URL");
  assert.ok(imageCoordinate);
  const routeMaskUrl = new URL(buildNasaNoDataMaskWmsUrl("modis", "2026-12-02", imageCoordinate));
  const imageExtent = imageSource.getTileGrid().getTileCoordExtent(urlTileCoord);
  const maskExtent = routeMaskUrl.searchParams.get("BBOX").split(",").map(Number);
  assert.deepEqual(maskExtent, imageExtent, "the GIBS image URL and WMS mask use exactly the same geographic extent");
  assert.deepEqual(nasaCoordinateFromOpenLayersTile([8, 145, 100], imageUrl), null,
    "an image URL that does not match the OpenLayers source tile is rejected rather than masked at another extent");
  const wrappedMaskUrl = new URL(buildNasaNoDataMaskWmsUrl("modis", "2026-12-02", { z: 8, x: -111, y: 101 }));
  assert.deepEqual(wrappedMaskUrl.searchParams.get("BBOX").split(",").map(Number), imageExtent,
    "the mask builder wraps negative X coordinates to the same image extent");
} finally {
  if (previousImageConstructor === undefined) delete globalThis.Image;
  else globalThis.Image = previousImageConstructor;
}
const blackPixels = new Uint8ClampedArray([0, 0, 0, 255, 40, 80, 120, 255, 20, 40, 60, 255, 20, 40, 60, 255]);
const noDataAlpha = new Uint8ClampedArray([0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 128, 0, 0, 0, 255]);
assert.equal(applyNasaNoDataMaskAlpha(blackPixels, noDataAlpha), "partial");
assert.deepEqual([...blackPixels], [0, 0, 0, 255, 40, 80, 120, 0, 20, 40, 60, 127, 20, 40, 60, 0],
  "mask alpha clears only official no-data pixels, preserving legitimate black pixels and partial boundaries");

assert.equal(classifyNasaTileCoverage({ coveredTiles: 1, emptyTiles: 0, notFoundTiles: 0, errorTiles: 0 }), "available");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 1, emptyTiles: 1, notFoundTiles: 0, errorTiles: 0 }), "partial");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 0, emptyTiles: 1, notFoundTiles: 2, errorTiles: 0 }), "no-coverage");
assert.equal(classifyNasaTileCoverage({ coveredTiles: 0, emptyTiles: 0, notFoundTiles: 0, errorTiles: 1 }), "error", "a network failure is never reported as missing observations");

const previousDocument = globalThis.document;
const previousCreateImageBitmap = globalThis.createImageBitmap;
const maskBlob = (coverage) => new Blob([coverage]);
globalThis.document = {
  createElement: () => ({
    width: 0,
    height: 0,
    getContext: () => ({
      image: null,
      drawImage(image) { this.image = image; },
      getImageData() { return { data: this.image.data }; },
    }),
  }),
};
globalThis.createImageBitmap = async (blob) => {
  const coverage = await blob.text();
  const data = new Uint8ClampedArray(32 * 32 * 4);
  for (let index = 3; index < data.length; index += 4) {
    data[index] = coverage === "none" ? 255 : coverage === "partial" && index >= data.length / 2 ? 255 : 0;
  }
  return { data, close() {} };
};
try {
  const coordinate = { z: 9, x: 250, y: 197 };
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", { ...coordinate, x: 249 }, new AbortController().signal,
    async (url) => url.includes("Data_No_Data")
      ? new Response(maskBlob("none"), { status: 200, headers: { "content-type": "image/png" } })
      : new Response("missing", { status: 404 })), "no-coverage");
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-02", coordinate, new AbortController().signal,
    async (url) => url.includes("Data_No_Data")
      ? new Response("temporary failure", { status: 503 })
      : new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } })), "error");
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-03", { ...coordinate, x: 251 }, new AbortController().signal,
    async (url) => url.includes("Data_No_Data")
      ? new Response(maskBlob("data"), { status: 200, headers: { "content-type": "image/png" } })
      : new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } })), "available", "transparent NASA mask pixels identify valid data even for a dark image");
  assert.equal(await inspectNasaGibsTile("modis", "2026-11-04", { ...coordinate, x: 252 }, new AbortController().signal,
    async (url) => url.includes("Data_No_Data")
      ? new Response(maskBlob("partial"), { status: 200, headers: { "content-type": "image/png" } })
      : new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } })), "partial");
  assert.equal(await inspectNasaGibsTile("viirs", "2026-11-04", { ...coordinate, x: 253 }, new AbortController().signal,
    async () => new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } })), "unverified", "an HTTP 200 without a compatible mask does not claim coverage");

  let transientMaskRequests = 0;
  const retryCoordinate = { z: 9, x: 230, y: 149 };
  const retryFetch = async (url) => {
    if (url.includes("Data_No_Data")) {
      transientMaskRequests += 1;
      if (transientMaskRequests === 1) return new Response("temporarily unavailable", { status: 503 });
      return new Response(maskBlob("data"), { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  assert.equal(await inspectNasaGibsTile("modis", "2030-07-01", retryCoordinate, new AbortController().signal, retryFetch), "error");
  assert.equal(await inspectNasaGibsTile("modis", "2030-07-01", retryCoordinate, new AbortController().signal, retryFetch), "available",
    "a temporary NASA failure is retried rather than cached as missing coverage");
  assert.equal(transientMaskRequests, 2);

  const cappedDates = Array.from({ length: 10 }, (_, index) => `2031-02-${String(index + 1).padStart(2, "0")}`);
  const searchedDates = new Set();
  const noCoverageFetch = async (url) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.searchParams.get("LAYERS") === "MODIS_Terra_Data_No_Data") {
      searchedDates.add(parsedUrl.searchParams.get("TIME"));
      return new Response(maskBlob("none"), { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  assert.deepEqual(await findPreviousNasaObservation("modis", cappedDates, cappedDates.at(-1), [
    { z: 9, x: 229, y: 149 },
  ], new AbortController().signal, NASA_AUTOMATIC_LOOKBACK_DAYS, noCoverageFetch), { status: "no-coverage" });
  assert.deepEqual([...searchedDates].sort(), cappedDates.slice(2, 9),
    "automatic fallback checks exactly the latest seven prior published dates, including the shared isolated-viewer limit");

  const searchCoordinate = { z: 9, x: 240, y: 197 };
  const searchFetch = async (url) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.searchParams.get("LAYERS") === "MODIS_Terra_Data_No_Data") {
      return new Response(maskBlob(parsedUrl.searchParams.get("TIME") === "2026-12-02" ? "none" : "data"), { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  assert.deepEqual(await findPreviousNasaObservation("modis", ["2026-12-01", "2026-12-02", "2026-12-03"],
    "2026-12-03", [searchCoordinate], new AbortController().signal, 7, searchFetch), { status: "found", date: "2026-12-01" });

  const multiTileSearchFetch = async (url) => {
    const parsedUrl = new URL(url);
    if (parsedUrl.searchParams.get("LAYERS") === "MODIS_Terra_Data_No_Data") {
      const tileHasData = parsedUrl.searchParams.get("BBOX")?.startsWith("-15028131") === true;
      const hasData = tileHasData && parsedUrl.searchParams.get("TIME") === "2026-12-01";
      return new Response(maskBlob(hasData ? "data" : "none"), { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response(new Blob(["jpeg"]), { status: 200, headers: { "content-type": "image/jpeg" } });
  };
  const multiTileDate = await findPreviousNasaObservation("modis", ["2026-12-01", "2026-12-02", "2026-12-03"],
    "2026-12-03", [
      { z: 3, x: 0, y: 4 }, { z: 3, x: 1, y: 4 }, { z: 3, x: 2, y: 4 },
      { z: 3, x: 3, y: 4 }, { z: 3, x: 4, y: 4 },
    ], new AbortController().signal, 7, multiTileSearchFetch);
  assert.deepEqual(multiTileDate, { status: "found", date: "2026-12-01" }, "fallback checks the sampled viewport, including tiles beyond its center");

  const controller = new AbortController();
  const pendingRequest = inspectNasaGibsTile("modis", "2026-11-02", coordinate, controller.signal,
    (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })));
  controller.abort();
  await assert.rejects(pendingRequest, { name: "AbortError" }, "rapid changes cancel obsolete tile requests");

  const pendingSearchController = new AbortController();
  const pendingSearch = findPreviousNasaObservation("modis", ["2032-01-01", "2032-01-02"], "2032-01-02",
    [{ z: 9, x: 221, y: 148 }], pendingSearchController.signal, NASA_AUTOMATIC_LOOKBACK_DAYS,
    (_url, options) => new Promise((_resolve, reject) => options.signal.addEventListener("abort",
      () => reject(new DOMException("Aborted", "AbortError")), { once: true })));
  pendingSearchController.abort();
  await assert.rejects(pendingSearch, { name: "AbortError" }, "a viewport change aborts an in-progress date search");
} finally {
  if (previousDocument === undefined) delete globalThis.document;
  else globalThis.document = previousDocument;
  if (previousCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
  else globalThis.createImageBitmap = previousCreateImageBitmap;
}

console.log("NASA GIBS regressions passed.");
