import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import {
  adaptPersistentAnalysis,
  getPersistentAnalysis,
  listPersistentAnalyses,
  parsePersistentAnalysisDetail,
  PersistentAnalysisApiError,
  reconcilePersistentAnalysisWrite,
  savePersistentAnalysis,
  startPersistentAnalysis,
} from "../src/lib/persistent-analyses-api.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const geometryId = "22222222-2222-4222-8222-222222222222";
const analysisUuid = "33333333-3333-4333-8333-333333333333";
const analysisId = "a1b2c3d4e5f60708";
const fingerprint = "f".repeat(64);
const executionFingerprint = "a".repeat(64);
const timestamp = "2026-11-29T10:00:00+00:00";
const polygon = { type: "Polygon", coordinates: [[[-3, 37], [-2.99, 37], [-2.99, 37.01], [-3, 37.01], [-3, 37]]] };
const variable = (unit, source) => ({
  status: "available", unit,
  statistics: { minimum: 1, maximum: 2, mean: 1.5, standard_deviation: 0.5, range: 1 },
  quality: {
    included_pixel_count: 2, valid_pixel_count: 2, valid_coverage_percent: 100,
    valid_pixel_fraction_of_included_percent: 100, valid_surface_area_m2: 1800,
    resolution_m: { x: 30, y: 30 }, crs: "EPSG:32630", source, nodata: null,
  },
  warnings: [],
  distribution: { denominator: "valid_pixels", denominator_pixel_count: 2, categories: [
    { id: "sample", label: "Muestra", pixel_count: 2, percentage: 100 },
  ] },
});
const result = {
  schema_version: "1.0", geometry_type: "Polygon", polygon_area_m2: 1000,
  pixel_inclusion: { method: "pixel_center_inside_polygon", included_pixel_count: 2, included_surface_area_m2: 1800, raster_coverage_percent: 100, distribution_denominator: "valid_pixels" },
  crs: { code: "EPSG:32630", horizontal_units: "m", resolution_m: { x: 30, y: 30 }, aspect_reference: "grid_north" },
  elevation: variable("m", "Copernicus DEM GLO-30 Public"),
  slope: variable("%", "Copernicus DEM GLO-30 Public"),
  aspect: variable("degrees", "Copernicus DEM GLO-30 Public"),
  warnings: [],
};
const detail = {
  id: analysisUuid, project_id: projectId, geometry_id: geometryId,
  geometry_revision: 4, current_geometry_revision: 4, is_current: true,
  analysis_type: "terrain_zonal", analysis_job_id: analysisId,
  area_name_snapshot: "Área persistida", analysis_schema_version: "terrain-zonal-1.0-Horn-v1",
  analysis_algorithm_version: "zonal:1.0;derivatives:Horn-v1;Horn",
  source: "Copernicus DEM GLO-30 Public", resolution_m: 30, horizontal_crs: "EPSG:32630",
  data_status: "available", result_fingerprint: fingerprint,
  calculated_at: timestamp, created_at: timestamp, is_latest_current_for_type: true,
  compatible_with_current_analysis: true, geometry_fingerprint: "e".repeat(64),
  execution_fingerprint: executionFingerprint,
  geometry_snapshot: polygon, result, provenance: { provider: "Copernicus DEM GLO-30 Public" },
};

let requests = [];
function mockFetch(handler) {
  requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), ...init });
    return handler(String(url), init, requests.length - 1);
  };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const context = { projectId, geometryId };
const controller = new AbortController();

mockFetch((url, init) => {
  assert.match(url, new RegExp(`/projects/${projectId}/geometries/${geometryId}/analysis/jobs$`));
  assert.deepEqual(JSON.parse(init.body), { geometry_revision: 4 });
  return json({
    analysis_id: analysisId, status: "queued", stage: "queued", data_status: null,
    area_name: "Área persistida", bbox_wgs84: [-3, 37, -2.99, 37.01],
    created_at: timestamp, started_at: null, completed_at: null, reused: false,
    status_url: `/api/analysis/jobs/${analysisId}`, result_url: null, error: null,
    project_id: projectId, geometry_id: geometryId, geometry_revision: 4,
    canonical_geometry: polygon,
  }, 202);
});
const started = await startPersistentAnalysis(context, 4, controller.signal);
assert.equal(started.analysis_id, analysisId);
assert.deepEqual(started.canonical_geometry, polygon, "persistent jobs return a validated server geometry for exact result checks");
assert.equal(requests.length, 1);

mockFetch((url, init) => {
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), { analysis_id: analysisId, geometry_revision: 4, execution_fingerprint: executionFingerprint });
  return json(detail, 201);
});
const saved = await savePersistentAnalysis(context, 4, analysisId, executionFingerprint, controller.signal);
assert.equal(saved.created, true);
assert.equal(saved.detail.id, analysisUuid);
assert.notEqual(saved.detail.id, saved.detail.analysis_job_id, "persistent UUID and working job ID are distinct");
const adapted = adaptPersistentAnalysis(saved.detail);
assert.equal(adapted.analysis_id, analysisId);
assert.equal(adapted.persistent.id, analysisUuid);
assert.equal(adapted.calculated_at, timestamp);
assert.equal("reused" in adapted, false, "persistent results do not invent reuse metadata");

const legacyUnverified = structuredClone(saved.detail);
legacyUnverified.data_status = "partial_data";
for (const name of ["elevation", "slope", "aspect"]) {
  legacyUnverified.result[name].status = "partial_data";
  Object.assign(legacyUnverified.result[name].quality, {
    coverage_state: "unverified", valid_coverage_percent: null,
    effective_valid_coverage_percent: null, valid_surface_area_m2: null,
  });
}
const recoveredLegacyUnverified = adaptPersistentAnalysis(parsePersistentAnalysisDetail(legacyUnverified, context));
assert.equal(recoveredLegacyUnverified.data_status, "coverage_unverified",
  "legacy resource-bound results recover as unknown coverage without rewriting their stored payload");
assert.equal(recoveredLegacyUnverified.result.elevation.status, "partial_data",
  "the immutable historic result remains byte-for-byte classified as it was stored");

const partialDetail = {
  ...saved.detail,
  result: {
    ...saved.detail.result,
    elevation: { ...saved.detail.result.elevation, status: "partial_data" },
    slope: { ...saved.detail.result.slope, status: "partial_data" },
  },
};
assert.equal(parsePersistentAnalysisDetail(partialDetail, context).result.elevation.status, "partial_data",
  "a saved zonal variable with partial coverage is a valid recoverable result");

const objectiveSource = await readFile(new URL("../src/lib/objective-criteria.ts", import.meta.url), "utf8");
const objectiveJavascript = ts.transpileModule(objectiveSource, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
}).outputText;
const objectiveModule = await import(`data:text/javascript;base64,${Buffer.from(objectiveJavascript).toString("base64")}`);
const area = { id: "drawing-fixture", geometryRevision: 7, geometryType: "Polygon", geometryInfo: { kind: "Area", area: 1000, perimeter: 130 } };
const slopeMean = objectiveModule.OBJECTIVE_CRITERION_BY_ID.get("slope-mean-percent");
const recoveredAnalysis = { geometryRevision: 7, state: "completed", analysisId, result: adapted, persistence: { state: "recovered", compatible: true } };
assert.deepEqual(objectiveModule.buildObjectiveCriterionCell(area, slopeMean, recoveredAnalysis), {
  areaId: area.id, criterionId: slopeMean.id, value: 1.5, unit: "%", status: "available",
  quality: {
    validCoveragePercent: 100, validPixelCount: 2, includedPixelCount: 2, validSurfaceAreaM2: 1800,
    resolutionM: { x: 30, y: 30 }, crs: "EPSG:32630", source: "Copernicus DEM GLO-30 Public",
    distributionDenominatorPixelCount: 2, warnings: [],
  }, analysisId,
});
const unverifiedSlopeCell = objectiveModule.buildObjectiveCriterionCell(area, slopeMean, {
  ...recoveredAnalysis, result: recoveredLegacyUnverified,
});
assert.equal(unverifiedSlopeCell.status, "coverage_unverified");
assert.equal(unverifiedSlopeCell.value, 1.5, "a measured historical value remains available for information");
assert.equal(unverifiedSlopeCell.quality.validCoveragePercent, null, "unknown coverage remains null");
const incompatible = adaptPersistentAnalysis({ ...saved.detail, compatible_with_current_analysis: false });
const incompatibleCell = objectiveModule.buildObjectiveCriterionCell(area, slopeMean, { ...recoveredAnalysis, result: incompatible, persistence: { state: "recovered", compatible: false } });
assert.equal(incompatibleCell.value, null);
assert.equal(incompatibleCell.status, "insufficient_data", "older algorithms are excluded from the current objective comparison");
assert.equal(objectiveModule.hasCompatibleObjectiveAnalysis(recoveredAnalysis), true);
assert.equal(objectiveModule.hasCompatibleObjectiveAnalysis({ ...recoveredAnalysis, result: incompatible }), false);
assert.equal(objectiveModule.hasCompatibleObjectiveAnalysis({ ...recoveredAnalysis, persistence: { state: "recovered", compatible: false } }), false);

const terrainModelModule = await import("../src/lib/terrain-model.ts");
const terrainModel = {
  schema_version: "1.0", analysis_id: analysisId, source: "Copernicus DEM GLO-30 Public", model_type: "DSM",
  horizontal_crs: "EPSG:32630", vertical_reference: "EGM2008", units: { horizontal: "m", vertical: "m" },
  source_resolution_m: { east: 30, north: 30 }, source_nodata: -9999,
  extent_projected_m: { west: 0, south: 0, east: 60, north: 60 },
  local_origin: { projected_m: { east: 0, north: 0 }, local_m: { east: 0, north: 0 }, definition: "fixture" },
  geometry_local_m: { type: "Polygon", coordinates: [[[2, 2], [58, 2], [58, 58], [2, 58], [2, 2]]] },
  grid: { columns: 2, rows: 2, first_sample_local_m: { east: 15, north: 45 }, sample_spacing_m: { east: 30, north: 30 }, column_order: "west_to_east", row_order: "north_to_south", position_convention: "cell centres", sampling_method: "native_pixel_centres", values_m: [[100, 110], [120, 130]] },
  coverage: { availability: "available", valid_samples: 4, missing_samples: 0, valid_sample_fraction: 1 },
  sampled_elevation_range_m: { minimum: 100, maximum: 130 }, context: { requested_margin_m: 0, was_clipped_to_coverage: false }, warnings: [],
};
globalThis.window = { setTimeout, clearTimeout };
mockFetch((url) => url.includes("include_derivatives=true")
  ? json({ detail: { code: "slope_raster_unavailable", message: "fixture" } }, 404)
  : json(terrainModel));
const temporaryModelObservation = terrainModelModule.observeTerrainModel(analysisId, 16);
const persistentModelObservation = terrainModelModule.observePersistentTerrainModel({ projectId, geometryId, analysisUuid }, analysisId, 16);
const [temporaryModel, persistentModel] = await Promise.all([temporaryModelObservation.promise, persistentModelObservation.promise]);
temporaryModelObservation.release();
persistentModelObservation.release();
assert.equal(temporaryModel.model.schema_version, "1.0");
assert.equal(persistentModel.model.analysis_id, analysisId);
assert.ok(requests.some((request) => request.url.startsWith(`/api/analysis/jobs/${analysisId}/terrain-model`)));
assert.ok(requests.some((request) => request.url.startsWith(`/api/projects/${projectId}/geometries/${geometryId}/analyses/${analysisUuid}/terrain-model`)));

mockFetch((url) => {
  assert.match(url, /current_only=true/);
  return json({ items: [detail], limit: 1, offset: 0, has_more: true, next_offset: 1, current_geometry_revision: 4, latest_policy: "latest_current_per_type" });
});
const page = await listPersistentAnalyses(context, { limit: 1, currentOnly: true });
assert.equal(page.items[0].id, analysisUuid);
assert.equal(page.next_offset, 1);

mockFetch(() => json({ ...detail, project_id: "44444444-4444-4444-8444-444444444444" }));
await assert.rejects(getPersistentAnalysis(context, analysisUuid), PersistentAnalysisApiError, "cross-project responses are rejected");
mockFetch(() => json({ ...detail, id: "55555555-5555-4555-8555-555555555555" }));
await assert.rejects(getPersistentAnalysis(context, analysisUuid), (error) => error instanceof PersistentAnalysisApiError && error.code === "invalid_response");
assert.throws(() => parsePersistentAnalysisDetail({ ...detail, analysis_job_id: analysisUuid }, context), PersistentAnalysisApiError);

mockFetch(() => json({ ...detail, geometry_snapshot: { type: "Point", coordinates: [0, 0] } }, 201));
await assert.rejects(
  savePersistentAnalysis(context, 4, analysisId, executionFingerprint, controller.signal),
  (error) => error instanceof PersistentAnalysisApiError && error.outcomeUncertain,
  "an invalid successful write response must be treated as uncertain",
);

const expectedResult = {
  analysis_id: analysisId, status: "completed", data_status: "available", area_name: detail.area_name_snapshot,
  geometry: polygon, bbox_wgs84: [-3, 37, -2.99, 37.01], calculated_at: timestamp,
  schema_version: detail.analysis_schema_version, source: detail.source, resolution_m: 30,
  horizontal_crs: "EPSG:32630", result, execution_fingerprint: executionFingerprint,
  calculated_at: "2026-11-29T11:00:00+01:00",
};
mockFetch((url) => url.endsWith(`/analyses/${analysisUuid}`)
  ? json(detail)
  : json({ items: [detail], limit: 100, offset: 0, has_more: false, next_offset: null, current_geometry_revision: 4, latest_policy: "latest_current_per_type" }));
const reconciled = await reconcilePersistentAnalysisWrite(context, { geometryRevision: 4, analysisId, result: expectedResult }, controller.signal);
assert.equal(reconciled?.id, analysisUuid, "uncertain writes reconcile only the exact result snapshot");

mockFetch(() => { throw new TypeError("connection dropped"); });
await assert.rejects(savePersistentAnalysis(context, 4, analysisId, executionFingerprint, controller.signal), (error) => error instanceof PersistentAnalysisApiError && error.outcomeUncertain);
assert.equal(requests.length, 1, "uncertain POST is not retried by the client");

console.log("Persistent analysis API checks passed.");
