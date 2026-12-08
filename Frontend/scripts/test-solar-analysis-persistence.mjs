import assert from "node:assert/strict";
import { SolarAnalysisPersistenceController } from "../src/lib/solar-analysis-persistence-controller.ts";
import { createSolarAnalysisIdentity } from "../src/lib/solar-zonal-analysis.ts";
import {
  SolarPersistenceApiError,
  SolarPersistenceCompatibilityError,
  SolarPersistenceContractError,
  listSolarAnalysisSnapshots,
  parseSolarAnalysisDetail,
  parseSolarAnalysisSummary,
  saveSolarAnalysisSnapshot,
  solarProductSelectionFallback,
} from "../src/lib/solar-analysis-persistence.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const geometryId = "22222222-2222-4222-8222-222222222222";
const analysisId = "33333333-3333-4333-8333-333333333333";
const productId = "pvgis6.annual_irradiation.sarah3.horizontal.2014-2024";
const fingerprint = "a".repeat(64);
const identity = createSolarAnalysisIdentity("project:one|session:user", "surface-one", "Polygon", 3, {
  projectId, geometryId, geometryRevision: 3,
});
const geometry = { type: "Polygon", coordinates: [[[24, 35], [24.01, 35], [24.01, 35.01], [24, 35.01], [24, 35]]] };

function result() {
  return {
    schema_version: "1.0", algorithm_version: "1.0.1", status: "available",
    product: {
      id: productId, title: "PVGIS annual irradiation", provider: "European Commission, Joint Research Centre",
      provider_version: "6", dataset_release: "1.0.0", source: "SARAH3", variable: "global_solar_irradiation",
      plane: "horizontal", period: "2014-2024", unit: "kWh/m²/year", catalog_unit: "kWh/m²",
      catalog_expected_geotiff_unit_tag: "kWh/m²/year", nodata_value: -9999, pixel_interpretation: "Area",
      crs: "EPSG:4326", resolution_degrees: 0.05, license: "CC BY 4.0", attribution: "PVGIS attribution",
      provenance_url: "https://example.test/pvgis", assumptions: [],
    },
    source_raster_metadata: { observed_unit_tag: "kWh/m²/year", pixel_interpretation: "Area", data_type: "Float32" },
    source_file_identity: { filename: "fixture.tif", size_bytes: 64, sha256: "b".repeat(64), catalog_manifest_sha256: "c".repeat(64), verification: "Verified test fixture" },
    method: {
      weighting: "native-cell polygon intersection area", area: "WGS84 ellipsoidal CEA", raster_read: "native raster",
      boundary_semantics: "positive-area intersections", accumulation: "Float64 weighted mean", edge_densification: "recursive",
      sampled_projected_edge_deviation_tolerance_m: 0.1,
      minimum_cell_intersection_area_m2: { absolute: 1e-6, relative_to_cell: 1e-12, relative_to_total_geometry: 1e-12 },
      area_reconciliation_tolerance: { absolute_cap_m2: 1e-6, relative: 5e-9, ulp_multiplier: 64, formula: "equivalent formula text" },
    },
    statistics: { weighted_mean: 1200, minimum: 1200, maximum: 1200, population_weighted_variance: 0, population_weighted_standard_deviation: 0 },
    coverage: { total_geometry_area_m2: 100, within_raster_area_m2: 100, valid_surface_area_m2: 100, nodata_area_m2: 0, outside_raster_area_m2: 0, raster_extent_percent: 100, valid_surface_percent: 100, valid_within_extent_percent: 100 },
    quality: { intersected_unique_cell_count: 1, candidate_cell_count: 1, valid_cell_count: 1, nodata_cell_count: 0 },
    representativeness: { state: "single_cell", native_grid_resolution_degrees: 0.05, approximate_cell_dimensions_at_intersection_centroid_m: { east_west_m: 8000, north_south_m: 11000 }, warnings: ["One native raster cell represents the valid surface."] },
    warnings: [],
  };
}

const solarResult = result();
const summary = {
  id: analysisId, project_id: projectId, geometry_id: geometryId, geometry_name: "Persisted surface",
  geometry_revision: 3, current_geometry_revision: 3, is_current_revision: true,
  is_latest_for_revision_and_product: true, product_id: productId, source: "SARAH3", plane: "horizontal",
  period: "2014-2024", unit: "kWh/m²/year", data_status: "available", coverage: solarResult.coverage,
  result_schema_version: "1.0", algorithm_version: "1.0.1", calculated_at: "2026-12-05T12:00:00Z",
  saved_at: "2026-12-05T12:01:00Z", source_availability: "installed_verified",
};
const detail = {
  ...summary, persistence_schema_version: "1.0", geometry_crs: "EPSG:4326", geometry_fingerprint: "d".repeat(64),
  execution_fingerprint_format: "solar-execution-v1", execution_fingerprint: fingerprint,
  content_fingerprint: "e".repeat(64), geometry_snapshot: geometry, result: solarResult,
};

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

assert.equal(parseSolarAnalysisDetail(detail, projectId, geometryId).result.statistics.weighted_mean, 1200);
assert.throws(() => parseSolarAnalysisSummary({ ...summary, geometry_revision: 4, current_geometry_revision: 3, is_current_revision: false }, projectId, geometryId), SolarPersistenceContractError,
  "a snapshot cannot be from a geometry revision newer than the server's current revision");
assert.throws(() => parseSolarAnalysisDetail({ ...detail, project_id: "44444444-4444-4444-8444-444444444444" }, projectId, geometryId), SolarPersistenceContractError);
assert.throws(() => parseSolarAnalysisDetail({ ...detail, persistence_schema_version: "2.0" }, projectId, geometryId), SolarPersistenceCompatibilityError);
const retiredProductId = "pvgis-retired-product-2020";
const retiredDetail = {
  ...detail,
  product_id: retiredProductId,
  source_availability: "no_longer_in_catalog",
  result: { ...solarResult, product: { ...solarResult.product, id: retiredProductId } },
};
assert.equal(parseSolarAnalysisDetail(retiredDetail, projectId, geometryId).result.product.id, retiredProductId,
  "a stored product snapshot remains structurally readable after its catalog entry is retired");
assert.equal(solarProductSelectionFallback("", [retiredProductId]), retiredProductId,
  "a recovered product remains selectable when no active catalog product exists");
assert.equal(solarProductSelectionFallback(productId, [retiredProductId]), productId,
  "the active catalog selection takes precedence over historical products");

const paths = [];
const listRequester = async (input) => {
  paths.push(String(input));
  return response({ items: [{ ...summary, product_id: "pvgis-retired-product-2020" }], limit: 20, offset: 0, has_more: true, next_offset: 20 });
};
const page = await listSolarAnalysisSnapshots(identity, { productId: "pvgis-retired-product-2020", limit: 20, offset: 0 }, listRequester);
assert.equal(page.items.length, 1);
assert.match(paths[0], /product_id=pvgis-retired-product-2020/);
assert.match(paths[0], /limit=20/);
assert.equal(page.next_offset, 20, "history pagination preserves the server continuation token");

let lastBody;
let saveStatus = 201;
const saveRequester = async (_input, init) => {
  lastBody = JSON.parse(init.body);
  return response(detail, saveStatus);
};
const saved = await saveSolarAnalysisSnapshot(identity, productId, fingerprint, saveRequester);
assert.equal(saved.status, 201);
assert.deepEqual(Object.keys(lastBody).sort(), ["execution_fingerprint", "geometry_revision", "product_id"]);
assert.deepEqual(lastBody, { geometry_revision: 3, product_id: productId, execution_fingerprint: fingerprint },
  "the browser sends no statistics, provenance, or coverage to the save endpoint");
saveStatus = 200;
assert.equal((await saveSolarAnalysisSnapshot(identity, productId, fingerprint, saveRequester)).status, 200,
  "an idempotent existing snapshot is accepted");

await assert.rejects(() => saveSolarAnalysisSnapshot(identity, productId, fingerprint, async () => { throw new Error("offline"); }),
  (error) => error instanceof SolarPersistenceApiError && error.outcomeUncertain && error.status === null);

const context = identity.contextKey;
let selectedIdentity = identity;
const isCurrent = (expected, requireEligible = false) => expected.key === selectedIdentity.key && (!requireEligible || true);
let holdSave = false;
let pendingSave;
let responseMode = "normal";
let calls = [];
const requester = async (input, init = {}) => {
  const url = String(input);
  calls.push({ url, init });
  if (init.method === "POST") {
    if (holdSave) {
      pendingSave = deferred();
      return pendingSave.promise;
    }
    if (responseMode === "offline") throw new Error("internal network detail must not be surfaced");
    if (responseMode === "conflict") return response({ detail: "database internals must not be surfaced" }, 412);
    return response(detail, saveStatus);
  }
  if (url.includes("/solar-analyses/") && !url.includes("?")) return response(detail);
  const currentPage = url.includes("current_only=true");
  const pageSize = currentPage ? 100 : 20;
  return response({ items: [summary], limit: pageSize, offset: 0, has_more: false, next_offset: null });
};
const controller = new SolarAnalysisPersistenceController(requester);
controller.updateSnapshot(context, [identity]);
await controller.hydrate(identity, () => isCurrent(identity, false));
assert.equal(controller.stateFor(identity, productId).hydration.status, "loaded");
assert.equal(controller.stateFor(identity, productId).savedForProduct.id, analysisId,
  "opening the persisted surface hydrates current snapshots by product");

await controller.loadHistory(identity, { limit: 20, offset: 0 }, () => isCurrent(identity, false));
assert.equal(controller.stateFor(identity, productId).history.page.items[0].id, analysisId);
await controller.selectHistory(identity, analysisId, () => isCurrent(identity, false));
assert.equal(controller.stateFor(identity, productId).historicalDetail.detail.id, analysisId);
assert.equal(controller.stateFor(identity, productId).savedForProduct.id, analysisId,
  "selecting history does not replace the independently hydrated current result");
controller.returnToCurrent(identity);
assert.equal(controller.stateFor(identity, productId).historicalDetail.status, "idle");

await controller.save(identity, productId, solarResult, fingerprint, () => isCurrent(identity, true));
assert.equal(controller.stateFor(identity, productId).save.status, "saved");
assert.equal(controller.stateFor(identity, productId).save.httpStatus, 200);
assert.equal(controller.stateFor(identity, productId).history.status, "idle",
  "a confirmed save invalidates the previously loaded history page so the UI can refresh it");

responseMode = "offline";
await controller.save(identity, productId, solarResult, fingerprint, () => isCurrent(identity, true));
assert.equal(controller.stateFor(identity, productId).save.status, "uncertain");
assert.match(controller.stateFor(identity, productId).save.message, /podría haberse guardado/);
assert.doesNotMatch(controller.stateFor(identity, productId).save.message, /internal network detail/);
assert.equal(controller.stateFor(identity, productId).savedForProduct, null,
  "an uncertain write is removed from the current cache until history confirms the latest snapshot");

responseMode = "conflict";
await controller.save(identity, productId, solarResult, fingerprint, () => isCurrent(identity, true));
assert.equal(controller.stateFor(identity, productId).save.status, "conflict");
assert.doesNotMatch(controller.stateFor(identity, productId).save.message, /database internals/);
controller.clearConflictForRecalculation(identity, productId);
assert.equal(controller.stateFor(identity, productId).save.status, "idle");
responseMode = "normal";

holdSave = true;
const staleSave = controller.save(identity, productId, solarResult, fingerprint, () => isCurrent(identity, true));
await new Promise((resolve) => setImmediate(resolve));
const otherIdentity = createSolarAnalysisIdentity("project:two|session:user", "surface-two", "Polygon", 1, {
  projectId: "44444444-4444-4444-8444-444444444444", geometryId: "55555555-5555-4555-8555-555555555555", geometryRevision: 1,
});
selectedIdentity = otherIdentity;
controller.updateSnapshot(otherIdentity.contextKey, [otherIdentity]);
pendingSave.resolve(response(detail, 201));
await staleSave;
assert.equal(controller.stateFor(otherIdentity, productId).savedForProduct, null,
  "a late save response from another project is never published in the new context");

holdSave = false;
controller.dispose();
controller.updateSnapshot(context, [identity]);
selectedIdentity = identity;
await controller.save(identity, productId, solarResult, fingerprint, () => isCurrent(identity, true));
assert.equal(controller.stateFor(identity, productId).save.status, "saved",
  "a controller reused after effect cleanup is reactivated by its next snapshot");
controller.dispose();

const identityB = createSolarAnalysisIdentity(context, "surface-two", "Polygon", 1, {
  projectId,
  geometryId: "66666666-6666-4666-8666-666666666666",
  geometryRevision: 1,
});
const changedProjectIdentity = createSolarAnalysisIdentity("project:two|session:user", "surface-one", "Polygon", 1, {
  projectId: "44444444-4444-4444-8444-444444444444",
  geometryId: "55555555-5555-4555-8555-555555555555",
  geometryRevision: 1,
});
const pagePayload = (items, limit = 100) => ({ items, limit, offset: 0, has_more: false, next_offset: null });
const detailTwo = {
  ...detail,
  id: "77777777-7777-4777-8777-777777777777",
  calculated_at: "2026-12-05T13:00:00Z",
  saved_at: "2026-12-05T13:01:00Z",
};

// A -> B -> A while hydration is pending must settle against A's still-live identity.
const hydrationResponse = deferred();
const hydrationLifecycle = new SolarAnalysisPersistenceController(async (input) => {
  const url = String(input);
  if (url.includes("current_only=true")) return hydrationResponse.promise;
  if (url.endsWith(`/${analysisId}`)) return response(detail);
  throw new Error(`unexpected hydration request: ${url}`);
});
hydrationLifecycle.updateSnapshot(context, [identity, identityB]);
let visibleIdentity = identity;
const visibleCheck = (expected) => expected.key === visibleIdentity.key;
const pendingHydration = hydrationLifecycle.hydrate(identity, () => visibleCheck(identity));
const hydrationWait = hydrationLifecycle.waitForHydration(identity, () => true);
await new Promise((resolve) => setImmediate(resolve));
visibleIdentity = identityB;
hydrationResponse.resolve(response(pagePayload([summary])));
await pendingHydration;
assert.equal((await hydrationWait).status, "loaded", "the coordinator can await an already-running history recovery by subscription");
assert.equal(hydrationLifecycle.stateFor(identity, productId).hydration.status, "loaded",
  "A's recovery completes even while B is selected, so returning to A cannot leave it stuck loading");
assert.equal(hydrationLifecycle.stateFor(identity, productId).savedForProduct.id, analysisId);
visibleIdentity = identity;
hydrationLifecycle.dispose();

// A confirmed save and an explicit conflict both settle while another surface is visible.
for (const mode of ["confirmed", "failed"]) {
  const postResponse = deferred();
  const saveWhileAway = new SolarAnalysisPersistenceController(async (_input, init = {}) => {
    if (init.method === "POST") return postResponse.promise;
    return response(detail);
  });
  saveWhileAway.updateSnapshot(context, [identity, identityB]);
  visibleIdentity = identity;
  const pending = saveWhileAway.save(identity, productId, solarResult, fingerprint, () => visibleCheck(identity));
  const saveWait = saveWhileAway.waitForSave(identity, productId);
  await new Promise((resolve) => setImmediate(resolve));
  visibleIdentity = identityB;
  postResponse.resolve(mode === "confirmed" ? response(detail, 201) : response({ detail: "safe conflict" }, 412));
  await pending;
  assert.equal((await saveWait).status, mode === "confirmed" ? "saved" : "conflict",
    "the coordinator can wait for an in-progress solar save without polling");
  assert.equal(saveWhileAway.hasActiveSave(), false, `${mode} save releases its global saving lock`);
  assert.notEqual(saveWhileAway.stateFor(identity, productId).save.status, "saving",
    `${mode} save does not remain blocked when A is no longer selected`);
  assert.equal(saveWhileAway.stateFor(identity, productId).save.status, mode === "confirmed" ? "saved" : "conflict");
  if (mode === "confirmed") assert.equal(saveWhileAway.stateFor(identity, productId).savedForProduct.id, analysisId);
  saveWhileAway.dispose();
}

// A lost POST confirmation is uncertain, and an explicit history read can reconcile it.
const uncertainSave = new SolarAnalysisPersistenceController(async (input, init = {}) => {
  const url = String(input);
  if (init.method === "POST") throw new Error("connection dropped after request dispatch");
  if (url.includes("/solar-analyses/") && !url.includes("?")) return response(detail);
  return response(pagePayload([summary], url.includes("current_only=true") ? 100 : 20));
});
uncertainSave.updateSnapshot(context, [identity, identityB]);
visibleIdentity = identity;
await uncertainSave.save(identity, productId, solarResult, fingerprint, () => visibleCheck(identity));
visibleIdentity = identityB;
assert.equal(uncertainSave.stateFor(identity, productId).save.status, "uncertain");
await uncertainSave.loadHistory(identity, { productId, limit: 20 }, () => visibleCheck(identity));
visibleIdentity = identity;
const pendingRecoveryDetail = uncertainSave.selectHistory(identity, analysisId, () => visibleCheck(identity));
await new Promise((resolve) => setImmediate(resolve));
visibleIdentity = identityB;
await pendingRecoveryDetail;
assert.equal(uncertainSave.stateFor(identity, productId).historicalDetail.status, "loaded");
assert.equal(uncertainSave.stateFor(identity, productId).savedForProduct.id, analysisId,
  "history can reconcile a write whose response was lost without claiming cancellation rolled it back");
uncertainSave.dispose();

// Both orderings of a list/detail recovery racing a new save preserve the newer snapshot.
const pendingList = deferred();
const hydrateFirst = new SolarAnalysisPersistenceController(async (input, init = {}) => {
  const url = String(input);
  if (init.method === "POST") return response(detailTwo, 201);
  if (url.includes("current_only=true")) return pendingList.promise;
  return response(detail);
});
hydrateFirst.updateSnapshot(context, [identity]);
const staleHydration = hydrateFirst.hydrate(identity, () => true);
await new Promise((resolve) => setImmediate(resolve));
await hydrateFirst.save(identity, productId, solarResult, fingerprint, () => true);
pendingList.resolve(response(pagePayload([summary])));
await staleHydration;
assert.equal(hydrateFirst.stateFor(identity, productId).savedForProduct.id, detailTwo.id,
  "a hydration started before save cannot replace a more recently confirmed snapshot");
hydrateFirst.dispose();

const pendingPost = deferred();
const saveFirst = new SolarAnalysisPersistenceController(async (input, init = {}) => {
  const url = String(input);
  if (init.method === "POST") return pendingPost.promise;
  if (url.includes("current_only=true")) return response(pagePayload([summary]));
  return response(detail);
});
saveFirst.updateSnapshot(context, [identity]);
const pendingNewSave = saveFirst.save(identity, productId, solarResult, fingerprint, () => true);
await new Promise((resolve) => setImmediate(resolve));
await saveFirst.hydrate(identity, () => true);
assert.equal(saveFirst.stateFor(identity, productId).hydration.status, "error",
  "a recovery that finishes during a save requests explicit reconciliation instead of publishing stale data");
pendingPost.resolve(response(detailTwo, 201));
await pendingNewSave;
assert.equal(saveFirst.stateFor(identity, productId).savedForProduct.id, detailTwo.id);
assert.equal(saveFirst.stateFor(identity, productId).hydration.status, "loaded");
saveFirst.dispose();

// The list/detail boundary rejects a changed server revision; old history remains readable only as history.
const changedRevisionDetail = {
  ...detail,
  current_geometry_revision: 4,
  is_current_revision: false,
};
const revisionRace = new SolarAnalysisPersistenceController(async (input) => {
  const url = String(input);
  if (url.includes("current_only=true")) return response(pagePayload([summary]));
  return response(changedRevisionDetail);
});
revisionRace.updateSnapshot(context, [identity]);
await revisionRace.hydrate(identity, () => true);
assert.equal(revisionRace.stateFor(identity, productId).hydration.status, "error");
assert.equal(revisionRace.stateFor(identity, productId).savedForProduct, null,
  "a detail whose server revision advanced after listing never enters the current cache");
revisionRace.dispose();

const historicalDetail = {
  ...detail,
  geometry_revision: 2,
  current_geometry_revision: 3,
  is_current_revision: false,
  is_latest_for_revision_and_product: false,
};
const pendingHistoryPage = deferred();
const pendingHistoricalDetail = deferred();
const historyLifecycle = new SolarAnalysisPersistenceController(async (input) => {
  const url = String(input);
  if (url.includes("/solar-analyses/") && !url.includes("?")) return pendingHistoricalDetail.promise;
  return pendingHistoryPage.promise;
});
historyLifecycle.updateSnapshot(context, [identity, identityB]);
visibleIdentity = identity;
const pendingHistory = historyLifecycle.loadHistory(identity, { limit: 20 }, () => visibleCheck(identity));
await new Promise((resolve) => setImmediate(resolve));
visibleIdentity = identityB;
pendingHistoryPage.resolve(response(pagePayload([{ ...summary, geometry_revision: 2, is_current_revision: false }], 20)));
await pendingHistory;
assert.ok(historyLifecycle.stateFor(identity, productId).history.page);
visibleIdentity = identity;
const pendingHistoricalRead = historyLifecycle.selectHistory(identity, analysisId, () => visibleCheck(identity));
await new Promise((resolve) => setImmediate(resolve));
visibleIdentity = identityB;
pendingHistoricalDetail.resolve(response(historicalDetail));
await pendingHistoricalRead;
assert.equal(historyLifecycle.stateFor(identity, productId).historicalDetail.status, "loaded",
  "a selected historical detail finishes even if the viewer changes surfaces");
assert.equal(historyLifecycle.stateFor(identity, productId).savedForProduct, null,
  "an older revision remains readable but cannot become the current result");
historyLifecycle.dispose();

// A project/session switch invalidates delayed reads even if their transport ignores abort.
const delayedProjectRead = deferred();
const projectSwitch = new SolarAnalysisPersistenceController(async (input) => {
  if (String(input).includes("current_only=true")) return delayedProjectRead.promise;
  return response(detail);
});
projectSwitch.updateSnapshot(context, [identity]);
const oldProjectHydration = projectSwitch.hydrate(identity, () => true);
await new Promise((resolve) => setImmediate(resolve));
projectSwitch.updateSnapshot(changedProjectIdentity.contextKey, [changedProjectIdentity]);
delayedProjectRead.resolve(response(pagePayload([summary])));
await oldProjectHydration;
assert.equal(projectSwitch.stateFor(changedProjectIdentity, productId).savedForProduct, null);
assert.equal(projectSwitch.stateFor(identity, productId).hydration.status, "idle");
projectSwitch.dispose();

console.log("Solar persistence contracts, async lifecycle and race regressions, history recovery, idempotency, and stale-context protection passed.");
