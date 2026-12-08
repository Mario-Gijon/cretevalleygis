import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fromLonLat, toLonLat } from "ol/proj.js";
import { SolarAnalysisPersistenceController } from "../src/lib/solar-analysis-persistence-controller.ts";
import {
  SolarAnalysisController,
  SolarAnalysisContractError,
  createSolarAnalysisIdentity,
  isSolarProductAnalyticallyAvailable,
  parseSolarZonalStatistics,
  parseStoredSolarZonalStatistics,
  solarRequestGeometry,
} from "../src/lib/solar-zonal-analysis.ts";

function product(source = "ERA5", plane = "horizontal", cartographicAvailable = true) {
  const id = "pvgis6.annual_irradiation." + source.toLowerCase() + "." + plane + ".2014-2024";
  return {
    id,
    title: "PVGIS annual irradiation",
    provider: "European Commission, Joint Research Centre",
    provider_version: "6",
    dataset_release: "1.0.0",
    variable: "global_solar_irradiation",
    source,
    plane,
    period: "2014-2024",
    catalog_unit: "kWh/m²",
    geotiff_unit: "kWh/m²/year",
    analytical_unit: "kWh/m²/year",
    semantic_status: "approved",
    semantic_rationale: "approved",
    crs: "EPSG:4326",
    grid_resolution_degrees: source === "ERA5" ? 0.1 : 0.05,
    resolution_kind: "published_grid_spacing",
    width: source === "ERA5" ? 3600 : 2600,
    height: source === "ERA5" ? 1325 : 2450,
    band_count: 1,
    data_type: "Float32",
    geographic_extent: source === "ERA5"
      ? { west: -180, south: -57.5, east: 180, north: 75 }
      : { west: -65, south: -57.5, east: 65, north: 65 },
    nodata: -9999,
    pixel_interpretation: "Area",
    assumptions: [],
    license: "CC BY 4.0",
    attribution: "PVGIS attribution",
    provenance_url: "https://example.test/pvgis",
    availability: { state: "installed_verified", installed: true, verified: true, message: "Verificado" },
    warnings: [],
    analytical_eligible: true,
    cartographic: { eligible: true, available: cartographicAvailable, status: cartographicAvailable ? "published" : "publication_missing" },
  };
}

function result(selectedProduct, status = "available") {
  const noData = status === "no_data";
  const partial = status === "partial_data";
  const total = 100;
  const inside = noData ? 80 : partial ? 60 : 100;
  const valid = noData ? 0 : partial ? 40 : 100;
  const nodata = inside - valid;
  const outside = total - inside;
  const validCells = noData ? 0 : 1;
  const noDataCells = noData || partial ? 1 : 0;
  return {
    schema_version: "1.0",
    algorithm_version: "1.0.1",
    status,
    product: {
      id: selectedProduct.id,
      title: selectedProduct.title,
      provider: selectedProduct.provider,
      provider_version: selectedProduct.provider_version,
      dataset_release: selectedProduct.dataset_release,
      source: selectedProduct.source,
      variable: selectedProduct.variable,
      plane: selectedProduct.plane,
      period: selectedProduct.period,
      unit: selectedProduct.analytical_unit,
      catalog_unit: selectedProduct.catalog_unit,
      catalog_expected_geotiff_unit_tag: selectedProduct.geotiff_unit,
      nodata_value: selectedProduct.nodata,
      pixel_interpretation: selectedProduct.pixel_interpretation,
      crs: selectedProduct.crs,
      resolution_degrees: selectedProduct.grid_resolution_degrees,
      license: selectedProduct.license,
      attribution: selectedProduct.attribution,
      provenance_url: selectedProduct.provenance_url,
      assumptions: [],
    },
    source_raster_metadata: { observed_unit_tag: "kWh/m²/year", pixel_interpretation: "Area", data_type: "Float32" },
    source_file_identity: {
      filename: "synthetic.tif",
      size_bytes: 64,
      sha256: "a".repeat(64),
      catalog_manifest_sha256: "b".repeat(64),
      verification: "Verified PVGIS fixture",
    },
    method: {
      weighting: "native-cell polygon intersection area in square metres",
      area: "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0)",
      raster_read: "original GeoTIFF at native resolution; no overviews or resampling",
      boundary_semantics: "positive-area intersections count",
      accumulation: "Float64 math.fsum with a centered weighted mean and population variance",
      edge_densification: "recursive projected-edge approximation",
      sampled_projected_edge_deviation_tolerance_m: 0.1,
      minimum_cell_intersection_area_m2: { absolute: 1e-6, relative_to_cell: 1e-12, relative_to_total_geometry: 1e-12 },
      area_reconciliation_tolerance: {
        absolute_cap_m2: 1e-6,
        relative: 5e-9,
        ulp_multiplier: 64,
        formula: "max(64 × ulp(área), min(1e-6 m², 5e-9 × área))",
      },
    },
    statistics: noData
      ? { weighted_mean: null, minimum: null, maximum: null, population_weighted_variance: null, population_weighted_standard_deviation: null }
      : { weighted_mean: 1200, minimum: 1200, maximum: 1200, population_weighted_variance: 0, population_weighted_standard_deviation: 0 },
    coverage: {
      total_geometry_area_m2: total,
      within_raster_area_m2: inside,
      valid_surface_area_m2: valid,
      nodata_area_m2: nodata,
      outside_raster_area_m2: outside,
      raster_extent_percent: inside,
      valid_surface_percent: valid,
      valid_within_extent_percent: inside === 0 ? 0 : 100 * valid / inside,
    },
    quality: {
      intersected_unique_cell_count: validCells + noDataCells,
      candidate_cell_count: 2,
      valid_cell_count: validCells,
      nodata_cell_count: noDataCells,
    },
    representativeness: {
      state: noData ? "none" : "single_cell",
      native_grid_resolution_degrees: selectedProduct.grid_resolution_degrees,
      approximate_cell_dimensions_at_intersection_centroid_m: noData ? null : { east_west_m: 8000, north_south_m: 11000 },
      warnings: noData ? [] : ["One native raster cell represents the valid surface."],
    },
    warnings: noData ? ["No positive-area valid raster cells intersect the geometry."] : [],
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const era5 = product("ERA5");
const sarah = product("SARAH3", "horizontal", false);
assert.equal(isSolarProductAnalyticallyAvailable(sarah), true, "analysis does not depend on WMS publication");
assert.equal(parseSolarZonalStatistics(result(era5), era5).status, "available");
assert.equal(parseSolarZonalStatistics(result(era5, "partial_data"), era5).status, "partial_data");
assert.equal(parseSolarZonalStatistics(result(era5, "no_data"), era5).statistics.weighted_mean, null);
const historicalFixture = result(era5);
historicalFixture.method.area_reconciliation_tolerance.formula = "tolerancia estructurada equivalente con otra descripción";
historicalFixture.algorithm_version = "1.1.0-compatible";
assert.equal(parseStoredSolarZonalStatistics(historicalFixture, era5.id).algorithm_version, "1.1.0-compatible",
  "compatible historical snapshots do not depend on the exact formula wording or current algorithm patch number");
assert.throws(() => parseStoredSolarZonalStatistics(historicalFixture, sarah.id), SolarAnalysisContractError);

const canonicalGeometry = { type: "Polygon", coordinates: [[[24.123456789, 35.123456789], [24.124567891, 35.123456789], [24.124567891, 35.124678912], [24.123456789, 35.124678912], [24.123456789, 35.123456789]]] };
const transformedGeometry = structuredClone(canonicalGeometry);
transformedGeometry.coordinates[0] = transformedGeometry.coordinates[0].map((coordinate) =>
  toLonLat(fromLonLat(coordinate, "EPSG:4326", "EPSG:3857"), "EPSG:3857", "EPSG:4326"));
assert.notDeepEqual(transformedGeometry, canonicalGeometry, "the real EPSG:4326 → EPSG:3857 → EPSG:4326 round trip changes coordinate bytes");
assert.deepEqual(solarRequestGeometry(transformedGeometry, {
  canonicalGeometry, eligible: true, geometryChangesPending: false,
}), canonicalGeometry, "eligible persisted surfaces use the exact server geometry snapshot");
assert.deepEqual(solarRequestGeometry(transformedGeometry, null), transformedGeometry,
  "temporary surfaces are analyzed with their current local coordinates");
assert.deepEqual(solarRequestGeometry(transformedGeometry, {
  canonicalGeometry, eligible: false, geometryChangesPending: true,
}), transformedGeometry, "edited surfaces use local geometry and remain non-persistable");

for (const status of ["available", "partial_data", "no_data"]) {
  const payload = result(era5, status);
  const invalidCases = [];
  const wrongSchema = structuredClone(payload);
  wrongSchema.schema_version = "2.0";
  invalidCases.push(wrongSchema);
  const nonFinite = structuredClone(payload);
  nonFinite.coverage.valid_surface_area_m2 = Number.POSITIVE_INFINITY;
  invalidCases.push(nonFinite);
  const wrongPercent = structuredClone(payload);
  wrongPercent.coverage.valid_surface_percent = 101;
  invalidCases.push(wrongPercent);
  const badCount = structuredClone(payload);
  badCount.quality.valid_cell_count = -1;
  invalidCases.push(badCount);
  const wrongProduct = structuredClone(payload);
  wrongProduct.product.id = sarah.id;
  invalidCases.push(wrongProduct);
  if (status === "no_data") {
    const nonNullNoData = structuredClone(payload);
    nonNullNoData.statistics.weighted_mean = 0;
    invalidCases.push(nonNullNoData);
  }
  for (const invalid of invalidCases) {
    assert.throws(() => parseSolarZonalStatistics(invalid, era5), SolarAnalysisContractError);
  }
}

const context = "project:qa|session:test";
const identity = createSolarAnalysisIdentity(context, "surface-1", "Polygon", 1, {
  projectId: "project-1", geometryId: "geometry-1", geometryRevision: 3,
});
const geometry = canonicalGeometry;
const requests = [];
const controller = new SolarAnalysisController((input, init) => {
  const wait = deferred();
  requests.push({ input, init, ...wait });
  return wait.promise;
});
controller.updateSnapshot(context, [identity, createSolarAnalysisIdentity(context, "surface-2", "MultiPolygon", 4)]);
assert.equal(controller.analyze(identity, geometry, era5), true);
const firstSolarCompletion = controller.waitForCompletion(identity, era5.id);
assert.equal(controller.analyze(identity, geometry, era5), false, "duplicate clicks do not start a second request");
const surface2 = createSolarAnalysisIdentity(context, "surface-2", "MultiPolygon", 4);
assert.equal(controller.analyze(surface2, { type: "MultiPolygon", coordinates: [] }, era5), false, "only one analysis request is active");
assert.deepEqual(Object.keys(JSON.parse(requests[0].init.body)).sort(), ["geometry", "product_id"]);
assert.equal(requests[0].input, "/api/solar/zonal-statistics");
assert.equal(requests[0].init.credentials, "same-origin");
assert.equal(controller.stateFor(identity, sarah.id).status, "idle", "another product never displays the pending result");
requests[0].resolve(new Response(JSON.stringify(result(era5)), { status: 200, headers: { "Content-Type": "application/json", "X-Solar-Execution-Fingerprint": "c".repeat(64) } }));
assert.equal((await firstSolarCompletion).status, "completed", "subscribers can await the real request completion without polling");
assert.equal(controller.stateFor(identity, era5.id).status, "completed");
assert.equal(controller.stateFor(identity, era5.id).executionFingerprint, "c".repeat(64));
assert.deepEqual(JSON.parse(requests[0].init.body).geometry, canonicalGeometry, "the analysis request uses the exact canonical geometry supplied for the saved revision");
assert.equal(controller.analyze(identity, geometry, era5), false, "a current product result is reused");
assert.equal(controller.analyze(identity, geometry, sarah), true);
requests[1].resolve(new Response(JSON.stringify(result(sarah)), { status: 200 }));
await new Promise((resolve) => setImmediate(resolve));
assert.equal(controller.stateFor(identity, sarah.id).status, "completed");
assert.equal(controller.stateFor(identity, sarah.id).executionFingerprint, null, "a valid temporal result without its response fingerprint remains visible but cannot be persisted");
assert.equal(controller.stateFor(identity, era5.id).status, "completed", "results remain separate by product");

assert.equal(controller.analyze(identity, geometry, era5, true), true, "recalculation is explicit");
controller.cancel();
assert.equal(requests[2].init.signal.aborted, true);
assert.equal(controller.stateFor(identity, era5.id).status, "cancelled");
assert.equal(controller.stateFor(identity, era5.id).previousResult?.statistics.weighted_mean, 1200,
  "cancelling an explicit recalculation preserves the previous valid result");
requests[2].resolve(new Response(JSON.stringify(result(era5)), { status: 200 }));
await new Promise((resolve) => setImmediate(resolve));
assert.equal(controller.stateFor(identity, era5.id).status, "cancelled", "a late response after cancellation is ignored");

const oldIdentity = identity;
const editedIdentity = createSolarAnalysisIdentity(context, "surface-1", "Polygon", 2);
assert.equal(controller.analyze(oldIdentity, geometry, era5, true), true);
const editRequest = requests[3];
controller.updateSnapshot(context, [editedIdentity, surface2]);
assert.equal(editRequest.init.signal.aborted, true, "editing aborts the client wait");
editRequest.resolve(new Response(JSON.stringify(result(era5)), { status: 200 }));
await new Promise((resolve) => setImmediate(resolve));
assert.equal(controller.stateFor(editedIdentity, era5.id).status, "idle", "a response for an old revision is not published");

const pendingBody = deferred();
assert.equal(controller.analyze(editedIdentity, geometry, era5), true);
const lateReadRequest = requests[4];
lateReadRequest.resolve({
  ok: true,
  headers: new Headers(),
  json: () => pendingBody.promise,
});
await new Promise((resolve) => setImmediate(resolve));
const projectIdentity = createSolarAnalysisIdentity("project:other|session:test", "surface-1", "Polygon", 2);
controller.updateSnapshot("project:other|session:test", [projectIdentity]);
pendingBody.resolve(result(era5));
await new Promise((resolve) => setImmediate(resolve));
assert.equal(controller.stateFor(projectIdentity, era5.id).status, "idle", "context changes discard a response after JSON parsing");
assert.equal(controller.stateFor(editedIdentity, era5.id).status, "idle");

const deletedController = new SolarAnalysisController(async () => new Response(JSON.stringify(result(era5)), { status: 200 }));
deletedController.updateSnapshot(context, [identity]);
assert.equal(deletedController.analyze(identity, geometry, era5), true);
await new Promise((resolve) => setImmediate(resolve));
assert.equal(deletedController.stateFor(identity, era5.id).status, "completed");
deletedController.updateSnapshot(context, []);
assert.equal(deletedController.stateFor(identity, era5.id).status, "idle", "deleting a surface clears its temporary result");

const busyController = new SolarAnalysisController(async () => new Response("{}", { status: 503, headers: { "Retry-After": "5" } }));
busyController.updateSnapshot(context, [identity]);
assert.equal(busyController.analyze(identity, geometry, era5), true);
await new Promise((resolve) => setImmediate(resolve));
const busyState = busyController.stateFor(identity, era5.id);
assert.equal(busyState.status, "error");
assert.match(busyState.message, /aproximadamente 5 s/);

const malformedFingerprintController = new SolarAnalysisController(async () => new Response(JSON.stringify(result(era5)), {
  status: 200, headers: { "X-Solar-Execution-Fingerprint": "not-a-hash" },
}));
malformedFingerprintController.updateSnapshot(context, [identity]);
malformedFingerprintController.analyze(identity, geometry, era5);
await new Promise((resolve) => setImmediate(resolve));
assert.equal(malformedFingerprintController.stateFor(identity, era5.id).status, "completed");
assert.equal(malformedFingerprintController.stateFor(identity, era5.id).executionFingerprint, null,
  "a malformed execution fingerprint does not invalidate the visible calculation but disables saving");

const partialFixture = JSON.parse(readFileSync(new URL("./fixtures/solar-partial-west-edge.json", import.meta.url), "utf8"));
const actualSarahCatalogProduct = {
  ...sarah,
  title: partialFixture.product.title,
  attribution: partialFixture.product.attribution,
  provenance_url: partialFixture.product.provenance_url,
};
const acceptedPartial = parseSolarZonalStatistics(partialFixture, actualSarahCatalogProduct);
assert.equal(acceptedPartial.status, "partial_data", "the real installed-raster west-edge response remains partial");
assert.equal(acceptedPartial.product.id, actualSarahCatalogProduct.id);
assert.equal(acceptedPartial.quality.valid_cell_count, 1);
assert.ok(Math.abs(acceptedPartial.coverage.valid_surface_percent - 50) < 1e-8);

const openLayersPartialFixture = JSON.parse(readFileSync(
  new URL("./fixtures/solar-partial-openlayers-west-edge.json", import.meta.url), "utf8",
));
const acceptedOpenLayersPartial = parseSolarZonalStatistics(openLayersPartialFixture, actualSarahCatalogProduct);
assert.equal(acceptedOpenLayersPartial.algorithm_version, "1.0.2");
assert.equal(acceptedOpenLayersPartial.status, "partial_data");
assert.equal(acceptedOpenLayersPartial.quality.valid_cell_count, 6);
assert.ok(Math.abs(acceptedOpenLayersPartial.coverage.valid_surface_percent - 49.545454545440414) < 1e-8);
assert.ok(acceptedOpenLayersPartial.coverage.outside_raster_area_m2 > 0);

for (const mutate of [
  (payload) => { payload.method.area_reconciliation_tolerance.absolute_cap_m2 = 1e9; },
  (payload) => { payload.method.area_reconciliation_tolerance.relative = 0.1; },
  (payload) => { payload.method.area_reconciliation_tolerance.ulp_multiplier = 1e9; },
  (payload) => { payload.method.sampled_projected_edge_deviation_tolerance_m = 1000; },
  (payload) => { payload.method.minimum_cell_intersection_area_m2.absolute = 1; },
  (payload) => { payload.method.minimum_cell_intersection_area_m2.relative_to_cell = 0.1; },
]) {
  const incompatibleTolerance = structuredClone(partialFixture);
  mutate(incompatibleTolerance);
  assert.throws(() => parseSolarZonalStatistics(incompatibleTolerance, actualSarahCatalogProduct), SolarAnalysisContractError,
    "unbounded numeric tolerances cannot relax validation of a partial result");
}

const transientIdentity = createSolarAnalysisIdentity(context, "surface-transient", "Polygon", 1);
const persistentIdentity = createSolarAnalysisIdentity(context, "surface-transient", "Polygon", 1, {
  projectId: "11111111-1111-4111-8111-111111111111",
  geometryId: "22222222-2222-4222-8222-222222222222",
  geometryRevision: 1,
});
const transientController = new SolarAnalysisController(async () => new Response(JSON.stringify(result(era5)), { status: 200 }));
transientController.updateSnapshot(context, [transientIdentity]);
transientController.analyze(transientIdentity, geometry, era5);
await new Promise((resolve) => setImmediate(resolve));
assert.equal(transientController.stateFor(transientIdentity, era5.id).status, "completed");
transientController.updateSnapshot(context, [persistentIdentity]);
assert.equal(transientController.stateFor(persistentIdentity, era5.id).status, "idle",
  "saving a temporary geometry changes identity and invalidates a result that cannot be guaranteed to match the server snapshot");

let preservedAttempt = 0;
const preservedController = new SolarAnalysisController(async () => {
  preservedAttempt += 1;
  return preservedAttempt === 1
    ? new Response(JSON.stringify(result(era5)), { status: 200 })
    : new Response("{}", { status: 503 });
});
preservedController.updateSnapshot(context, [identity]);
preservedController.analyze(identity, geometry, era5);
assert.equal((await preservedController.waitForCompletion(identity, era5.id)).status, "completed");
preservedController.analyze(identity, geometry, era5, true);
const failedRecalculation = await preservedController.waitForCompletion(identity, era5.id);
assert.equal(failedRecalculation.status, "error");
assert.equal(failedRecalculation.previousResult?.statistics.weighted_mean, 1200,
  "a failed recalculation keeps the last valid result available");

const completedBeforeSaveFailure = new SolarAnalysisController(async () => new Response(JSON.stringify(result(era5)), {
  status: 200,
  headers: { "Content-Type": "application/json", "X-Solar-Execution-Fingerprint": "f".repeat(64) },
}));
completedBeforeSaveFailure.updateSnapshot(context, [identity]);
completedBeforeSaveFailure.analyze(identity, geometry, era5);
const calculated = await completedBeforeSaveFailure.waitForCompletion(identity, era5.id);
const failedPersistence = new SolarAnalysisPersistenceController(async () => new Response("{}", { status: 503 }));
failedPersistence.updateSnapshot(context, [identity]);
await failedPersistence.save(identity, era5.id, calculated.result, calculated.executionFingerprint, () => true);
assert.equal(failedPersistence.stateFor(identity, era5.id).save.status, "uncertain");
assert.equal(completedBeforeSaveFailure.stateFor(identity, era5.id).status, "completed");
assert.equal(completedBeforeSaveFailure.stateFor(identity, era5.id).result.statistics.weighted_mean, 1200,
  "a persistence error does not discard the independently retained calculated result");
failedPersistence.dispose();
completedBeforeSaveFailure.dispose();

controller.dispose();
deletedController.dispose();
busyController.dispose();
malformedFingerprintController.dispose();
transientController.dispose();
preservedController.dispose();
console.log("Solar zonal contracts, product selection, temporary identity, cancellation, stale responses, and HTTP recovery passed.");
