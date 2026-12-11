import assert from "node:assert/strict";
import {
  buildSolarWmsTileTemplate,
  isLatestSolarRequest,
  isOutsideSolarExtent,
  parseSolarProductCatalog,
  selectSolarProduct,
  solarPublicationRecoveryAction,
  shouldRequestSolarWms,
  solarLegendGradient,
  solarLegendStopPosition,
} from "../src/lib/solar-products.ts";
import { get as getProjection } from "ol/proj.js";
import {
  createSolarMapWmsSource,
  solarMapMaximumZoom,
  solarMapWmsSourceIdentity,
  SolarWmsSourceRegistry,
  SOLAR_WMS_LAYER_CACHE_SIZE,
  SOLAR_WMS_SOURCE_CACHE_SIZE,
  SOLAR_MAP_RESAMPLING,
} from "../src/lib/solar-map-wms.ts";
import { DEFAULT_CARTOGRAPHIC_LAYER_ORDER, moveVisibleCartographicLayer, normalizeCartographicLayerOrder } from "../src/lib/cartographic-layers.ts";
import { readSolarMapPreferences, SOLAR_PREFERENCE_KEYS } from "../src/lib/solar-map-preferences.ts";

const stops = [
  { value: 865.3441040039063, color: "#ffffe5" },
  { value: 1114.2408447265625, color: "#fff7bc" },
  { value: 1510.4952392578125, color: "#fee391" },
  { value: 1960.618896484375, color: "#fec44f" },
  { value: 2250.072021484375, color: "#fe9929" },
  { value: 2451.546142578125, color: "#d95f0e" },
  { value: 2606.177841796875, color: "#993404" },
];

function product(source, plane, kind = "irradiation") {
  const variable = kind === "irradiation" ? "global_solar_irradiation" : "specific_pv_energy_yield";
  const group = kind === "irradiation" ? "annual_irradiation" : "pv_energy_yield";
  const id = `pvgis6.${group}.${source.toLowerCase()}.${plane}.2014-2024`;
  const eligible = kind === "irradiation";
  const unit = eligible ? "kWh/m²/year" : null;
  const legend = eligible ? {
    minimum: stops[0].value, maximum: stops.at(-1).value, unit,
    stops: structuredClone(stops), nodata: "transparent", out_of_range: "clamp_to_endpoint_color",
  } : null;
  return {
    id, title: "PVGIS annual average", variable, source, plane, period: "2014-2024",
    provider: "European Commission, Joint Research Centre", provider_version: "6", dataset_release: "1.0.0",
    catalog_unit: eligible ? "kWh/m²" : "kWh/kWp", geotiff_unit: eligible ? "kWh/m²/year" : "kWh/year",
    analytical_unit: unit, semantic_status: eligible ? "approved" : "pending_review",
    semantic_rationale: "Fixture semantics verified against the PVGIS metadata.", crs: "EPSG:4326",
    grid_resolution_degrees: source === "ERA5" ? 0.1 : 0.05,
    resolution_kind: "published_grid_spacing",
    width: source === "ERA5" ? 3600 : 2600, height: source === "ERA5" ? 1325 : 2450,
    band_count: 1, data_type: "Float32",
    geographic_extent: source === "ERA5"
      ? { west: -180, south: -57.5, east: 180, north: 75 }
      : { west: -65, south: -57.5, east: 65, north: 65 },
    nodata: -9999, pixel_interpretation: "Area", assumptions: [],
    license: "CC BY 4.0", attribution: "PVGIS © European Communities, 2001-2026",
    provenance_url: "https://research-data.ec.europa.eu/records/solar",
    availability: { state: eligible ? "installed_verified" : "not_installed", installed: eligible, verified: eligible, message: "fixture" },
    warnings: [],
    analytical_eligible: eligible,
    cartographic: eligible ? {
      eligible: true, available: true, status: "published",
      wms_layer_name: `solar_${group}.${source.toLowerCase()}.${plane}.2014-2024`.replace(/[.-]/g, "_"),
      wms_service_url: "/qgis/ogc/solar", style_id: "solar-style", legend,
    } : {
      eligible: false, available: false, status: "not_authorized",
      wms_layer_name: null, wms_service_url: null, style_id: null, legend: null,
    },
  };
}

const fixture = { schema_version: "1.0", products: [
  product("ERA5", "horizontal"), product("SARAH3", "horizontal"),
  product("ERA5", "optimal_surface_tilt"), product("SARAH3", "optimal_surface_tilt"),
  product("ERA5", "horizontal", "yield"), product("SARAH3", "horizontal", "yield"),
  product("ERA5", "optimal_surface_tilt", "yield"), product("SARAH3", "optimal_surface_tilt", "yield"),
] };

const catalog = parseSolarProductCatalog(fixture);
assert.equal(catalog.products.length, 8);
assert.equal(catalog.products.filter((item) => item.cartographic.available).length, 4);
assert.equal(catalog.products.filter((item) => !item.cartographic.eligible).length, 4, "yield stays unauthorized for map display");
const solarTileTemplates = catalog.products.filter((item) => item.cartographic.available).map((item) => {
  const template = buildSolarWmsTileTemplate(item, "http://localhost:5177");
  assert.ok(template);
  const url = new URL(template);
  assert.equal(url.pathname, "/qgis/ogc/solar");
  assert.equal(url.searchParams.get("SERVICE"), "WMS");
  assert.equal(url.searchParams.get("VERSION"), "1.1.1");
  assert.equal(url.searchParams.get("REQUEST"), "GetMap");
  assert.equal(url.searchParams.get("LAYERS"), item.cartographic.wms_layer_name);
  assert.equal(url.searchParams.get("FORMAT"), "image/png");
  assert.equal(url.searchParams.get("TRANSPARENT"), "TRUE");
  assert.equal(url.searchParams.get("BBOX"), "{bbox-epsg-3857}");
  return template;
});
assert.equal(solarTileTemplates.length, 4, "each published PVGIS product gets a MapLibre WMS tile template");
assert.equal(buildSolarWmsTileTemplate(catalog.products[4], "http://localhost:5177"), null, "unpublished products stay out of the map");
const publishedProducts = catalog.products.filter((item) => item.cartographic.available);
assert.deepEqual(publishedProducts.map(solarMapMaximumZoom), [4, 5, 4, 5], "ERA5 and SARAH3 stop requesting cartographic detail at their published grid spacing");
assert.equal(SOLAR_WMS_SOURCE_CACHE_SIZE, 64);
assert.equal(SOLAR_WMS_LAYER_CACHE_SIZE, 64);
assert.equal(SOLAR_MAP_RESAMPLING, "nearest", "both map renderers preserve native raster cells without smoothing");
assert.equal(new Set(publishedProducts.map(solarMapWmsSourceIdentity)).size, 4, "the four products have independent WMS cache identities");
const modifiedPublication = { ...publishedProducts[0], dataset_release: "1.0.1" };
assert.notEqual(solarMapWmsSourceIdentity(modifiedPublication), solarMapWmsSourceIdentity(publishedProducts[0]), "dataset publication changes invalidate solar map tiles");
const modifiedStyle = { ...publishedProducts[0], cartographic: { ...publishedProducts[0].cartographic, style_id: "solar-style-next" } };
assert.notEqual(solarMapWmsSourceIdentity(modifiedStyle), solarMapWmsSourceIdentity(publishedProducts[0]), "published style changes invalidate solar map tiles");
const tileSource = createSolarMapWmsSource(publishedProducts[0], "http://localhost:5177");
assert.ok(tileSource, "published product creates an OpenLayers TileWMS source");
const tileCoordinate = [3, 5, 3];
assert.equal(tileSource.getTileGrid().getMaxZoom(), 4, "ERA5 TileWMS grid stops at the published native spacing");
const tileUrl = tileSource.getTileUrlFunction()(tileCoordinate, 1, getProjection("EPSG:3857"));
assert.ok(tileUrl, "the standard XYZ tile coordinate produces a WMS request URL");
const tileRequest = new URL(tileUrl);
assert.equal(tileRequest.pathname, "/qgis/ogc/solar");
assert.equal(tileRequest.searchParams.get("REQUEST"), "GetMap");
assert.equal(tileRequest.searchParams.get("VERSION"), "1.1.1");
assert.equal(tileRequest.searchParams.get("LAYERS"), publishedProducts[0].cartographic.wms_layer_name);
assert.equal(tileRequest.searchParams.get("STYLES"), "", "the existing published QGIS default style remains selected");
assert.equal(tileRequest.searchParams.get("SRS"), "EPSG:3857");
assert.equal(tileRequest.searchParams.get("WIDTH"), "256");
assert.equal(tileRequest.searchParams.get("HEIGHT"), "256");
assert.equal(tileRequest.searchParams.get("FORMAT"), "image/png");
assert.equal(tileRequest.searchParams.get("TRANSPARENT"), "true", "NoData remains transparent over the base map");
assert.equal(tileRequest.searchParams.has("DPI"), false, "solar WMS tiles do not receive device pixel-ratio upscaling");
assert.match(tileRequest.searchParams.get("BBOX"), /^-?\d+(\.\d+)?,.*,-?\d+(\.\d+)?$/);
assert.deepEqual(tileRequest.searchParams.get("BBOX").split(",").map(Number),
  tileSource.getTileGrid().getTileCoordExtent(tileCoordinate), "the WMS image extent is exactly the OpenLayers XYZ tile extent");
const solarSourceRegistry = new SolarWmsSourceRegistry(2);
const cachedEra5 = solarSourceRegistry.get(publishedProducts[0], "http://localhost:5177", 0);
assert.equal(solarSourceRegistry.get(publishedProducts[0], "http://localhost:5177", 0), cachedEra5, "same product reuses its in-memory tile source");
assert.notEqual(solarSourceRegistry.get(publishedProducts[0], "http://localhost:5177", 1), cachedEra5, "retry replaces cached error tiles with a fresh source");
const boundedRegistry = new SolarWmsSourceRegistry(2);
const firstSource = boundedRegistry.get(publishedProducts[0], "http://localhost:5177", 0);
const secondSource = boundedRegistry.get(publishedProducts[1], "http://localhost:5177", 0);
assert.equal(boundedRegistry.get(publishedProducts[0], "http://localhost:5177", 0), firstSource, "switching away and back reuses the same product cache");
boundedRegistry.get(publishedProducts[2], "http://localhost:5177", 0);
assert.notEqual(boundedRegistry.get(publishedProducts[1], "http://localhost:5177", 0), secondSource, "least recently used product sources are evicted from the bounded cache");
assert.ok(firstSource, "registry produces sources for available products");
solarSourceRegistry.clear();
boundedRegistry.clear();
assert.equal(selectSolarProduct(catalog.products, "SARAH3", "optimal_surface_tilt")?.id,
  "pvgis6.annual_irradiation.sarah3.optimal_surface_tilt.2014-2024");
assert.equal(shouldRequestSolarWms(false, true, catalog.products[0]), false, "inactive 2D map never requests solar WMS");
assert.equal(shouldRequestSolarWms(true, false, catalog.products[0]), false, "hidden solar layer never requests WMS");
assert.equal(shouldRequestSolarWms(true, true, catalog.products[4]), false, "unauthorized yield never requests WMS");
assert.equal(shouldRequestSolarWms(true, true, catalog.products[0]), true);
assert.equal(solarPublicationRecoveryAction(catalog.products[0], "error"), "retry-wms");
const unpublishedAnalytical = {
  ...catalog.products[0],
  cartographic: { ...catalog.products[0].cartographic, available: false, status: "publication_missing" },
};
assert.equal(solarPublicationRecoveryAction(unpublishedAnalytical, "publication-unavailable"), "refresh-catalog",
  "catalog publication changes require a catalog refresh rather than a WMS retry");
assert.equal(solarPublicationRecoveryAction(catalog.products[0], "within-extent"), null);

const legend = catalog.products[0].cartographic.legend;
assert.equal(solarLegendStopPosition(legend, legend.stops[1]),
  (legend.stops[1].value - legend.minimum) / (legend.maximum - legend.minimum) * 100);
assert.match(solarLegendGradient(legend), /#fff7bc 14\.2976%/);
assert.notEqual(solarLegendStopPosition(legend, legend.stops[1]), 100 / 6, "legend preserves nonuniform data positions");

assert.equal(isOutsideSolarExtent({ west: 90, south: 10, east: 110, north: 30 }, catalog.products[1].geographic_extent), true);
assert.equal(isOutsideSolarExtent({ west: 20, south: 30, east: 30, north: 40 }, catalog.products[1].geographic_extent), false);
assert.equal(isLatestSolarRequest(8, 8, false), true);
assert.equal(isLatestSolarRequest(7, 8, false), false, "superseded catalog response is ignored");
assert.equal(isLatestSolarRequest(8, 8, true), false, "aborted catalog response is ignored");

const invalidPayloads = [];
const duplicate = structuredClone(fixture);
duplicate.products[1].id = duplicate.products[0].id;
invalidPayloads.push(duplicate);
const arbitraryUrl = structuredClone(fixture);
arbitraryUrl.products[0].cartographic.wms_service_url = "https://other.example/ogc/solar";
invalidPayloads.push(arbitraryUrl);
const wrongLayer = structuredClone(fixture);
wrongLayer.products[0].cartographic.wms_layer_name = "another-layer";
invalidPayloads.push(wrongLayer);
const badLegendOrder = structuredClone(fixture);
[badLegendOrder.products[0].cartographic.legend.stops[1], badLegendOrder.products[0].cartographic.legend.stops[2]] =
  [badLegendOrder.products[0].cartographic.legend.stops[2], badLegendOrder.products[0].cartographic.legend.stops[1]];
invalidPayloads.push(badLegendOrder);
const badLegendColor = structuredClone(fixture);
badLegendColor.products[0].cartographic.legend.stops[2].color = "red";
invalidPayloads.push(badLegendColor);
const wrongPeriod = structuredClone(fixture);
wrongPeriod.products[0].period = "daily";
invalidPayloads.push(wrongPeriod);
for (const invalid of invalidPayloads) assert.throws(() => parseSolarProductCatalog(invalid));

const saved = new Map([
  [SOLAR_PREFERENCE_KEYS.visible, "true"],
  [SOLAR_PREFERENCE_KEYS.source, "SARAH3"],
  [SOLAR_PREFERENCE_KEYS.plane, "optimal_surface_tilt"],
  [SOLAR_PREFERENCE_KEYS.opacity, "0"],
  [SOLAR_PREFERENCE_KEYS.layerOrder, JSON.stringify(["geographic:lakes", "nasa-observation", "unknown"])],
]);
const preferences = readSolarMapPreferences((key) => saved.get(key) ?? null);
assert.equal(preferences.visible, true);
assert.equal(preferences.source, "SARAH3");
assert.equal(preferences.plane, "optimal_surface_tilt");
assert.equal(preferences.opacity, 0, "explicit zero opacity is retained");
assert.deepEqual(preferences.layerOrder.slice(0, 2), ["geographic:lakes", "nasa-observation"], "custom order survives adding solar");
assert.ok(preferences.layerOrder.includes("solar-irradiation"));
assert.equal(preferences.layerOrder.length, DEFAULT_CARTOGRAPHIC_LAYER_ORDER.length);

const invalidPreferences = readSolarMapPreferences((key) => new Map([
  [SOLAR_PREFERENCE_KEYS.visible, "yes"],
  [SOLAR_PREFERENCE_KEYS.source, "other"],
  [SOLAR_PREFERENCE_KEYS.plane, "daily"],
  [SOLAR_PREFERENCE_KEYS.opacity, "101"],
  [SOLAR_PREFERENCE_KEYS.layerOrder, "not-json"],
]).get(key) ?? null);
assert.deepEqual(invalidPreferences.layerOrder, DEFAULT_CARTOGRAPHIC_LAYER_ORDER);
assert.equal(invalidPreferences.visible, false);
assert.equal(invalidPreferences.source, "ERA5");
assert.equal(invalidPreferences.plane, "horizontal");
assert.equal(invalidPreferences.opacity, 65);
assert.deepEqual(normalizeCartographicLayerOrder(["geographic:rivers", "solar-irradiation", "bogus"]),
  ["geographic:rivers", "solar-irradiation", ...DEFAULT_CARTOGRAPHIC_LAYER_ORDER.filter((id) => !["geographic:rivers", "solar-irradiation"].includes(id))]);
const visibleOrderFixture = ["high-resolution-imagery", "topography:elevation", "geographic:boundaries", "geographic:contours", "solar-irradiation", "geographic:localities"];
const isVisibleForOrder = (id) => ["high-resolution-imagery", "geographic:boundaries", "solar-irradiation", "geographic:localities"].includes(id);
const movedVisibleOrder = moveVisibleCartographicLayer(visibleOrderFixture, "solar-irradiation", -1, isVisibleForOrder);
assert.deepEqual(movedVisibleOrder.filter(isVisibleForOrder), ["high-resolution-imagery", "solar-irradiation", "geographic:boundaries", "geographic:localities"],
  "ordering moves solar relative to the adjacent visible layer across hidden layers");
assert.deepEqual(moveVisibleCartographicLayer(movedVisibleOrder, "solar-irradiation", 1, isVisibleForOrder), visibleOrderFixture,
  "moving back restores the exact order including hidden layers");
const independentPreferences = readSolarMapPreferences((key) => new Map([
  [SOLAR_PREFERENCE_KEYS.visible, "true"],
  [SOLAR_PREFERENCE_KEYS.source, "SARAH3"],
  [SOLAR_PREFERENCE_KEYS.plane, "optimal_surface_tilt"],
  [SOLAR_PREFERENCE_KEYS.opacity, "0"],
  [SOLAR_PREFERENCE_KEYS.layerOrder, "not-json"],
]).get(key) ?? null);
assert.equal(independentPreferences.visible, true, "a malformed layer order does not reset solar visibility");
assert.equal(independentPreferences.source, "SARAH3", "a malformed layer order does not reset the source");
assert.equal(independentPreferences.plane, "optimal_surface_tilt", "a malformed layer order does not reset the plane");
assert.equal(independentPreferences.opacity, 0, "zero opacity survives a malformed layer order");
assert.deepEqual(independentPreferences.layerOrder, DEFAULT_CARTOGRAPHIC_LAYER_ORDER);
const partlyUnavailablePreferences = readSolarMapPreferences((key) => {
  if (key === SOLAR_PREFERENCE_KEYS.layerOrder) throw new Error("storage key unavailable");
  return new Map([
    [SOLAR_PREFERENCE_KEYS.visible, "true"],
    [SOLAR_PREFERENCE_KEYS.source, "SARAH3"],
    [SOLAR_PREFERENCE_KEYS.plane, "horizontal"],
    [SOLAR_PREFERENCE_KEYS.opacity, "0"],
  ]).get(key) ?? null;
});
assert.equal(partlyUnavailablePreferences.visible, true, "one inaccessible preference key does not reset valid solar choices");
assert.equal(partlyUnavailablePreferences.opacity, 0);
assert.deepEqual(readSolarMapPreferences(() => { throw new Error("storage disabled"); }), invalidPreferences);

console.log("Solar catalog, layer state, order, legend, extent, race and preference regressions passed.");
