import assert from "node:assert/strict";
import {
  getObjectiveCriteria,
  createObjectiveComparisonPublication,
  getObjectiveComparisonPublication,
  listObjectiveComparisonPublications,
  getSavedObjectiveComparison,
  ObjectiveComparisonApiError,
  previewObjectiveComparison,
  saveObjectiveComparison,
} from "../src/lib/objective-comparisons-api.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const geometryA = "22222222-2222-4222-8222-222222222222";
const geometryB = "33333333-3333-4333-8333-333333333333";
const analysisUuid = "44444444-4444-4444-8444-444444444444";
const hash = "a".repeat(64);
const timestamp = "2026-11-29T10:00:00Z";
const polygon = { type: "Polygon", coordinates: [[[-3, 37], [-2.99, 37], [-2.99, 37.01], [-3, 37.01], [-3, 37]]] };
const catalog = {
  catalog_version: "objective-criteria-1.0.0",
  categories: [{ id: "geometry", name: "Geometría" }, { id: "elevation", name: "Elevación" }],
  criteria: [
    { id: "geometry-area-ha", name: "Superficie", description: "Área", category: "geometry", unit: "ha", dependencies: [], method: "geodesic", definition_version: "1" },
    { id: "elevation-minimum-m", name: "Elevación mínima", description: "Mínimo", category: "elevation", unit: "m", dependencies: ["elevation"], method: "zonal", definition_version: "1" },
  ],
};
const selection = {
  alternatives: [
    { geometry_id: geometryB, geometry_revision: 2, analysis_id: analysisUuid },
    { geometry_id: geometryA, geometry_revision: 1, analysis_id: null },
  ],
  criteria: ["elevation-minimum-m", "geometry-area-ha"],
};
const provenance = (geometryId, revision, analysisId = null) => ({
  catalog_version: catalog.catalog_version,
  criterion_definition_version: "1",
  geometry_id: geometryId,
  geometry_revision: revision,
  geometry_fingerprint: hash,
  geometry_type: "Polygon",
  method: "fixture method",
  ...(analysisId ? { analysis_uuid: analysisId, analysis_result_fingerprint: hash, source: "Copernicus DEM GLO-30 Public", crs: "EPSG:32630", resolution_m: 30 } : {}),
});
const makeComparison = ({ order = [geometryB, geometryA], saved = false, unverified = false } = {}) => {
  const alternatives = order.map((geometryId) => {
    const index = geometryId === geometryB ? 0 : 1;
    const selected = selection.alternatives[index];
    const analysisId = selected.analysis_id;
    const cells = selection.criteria.map((criterionId) => {
      const isGeometry = criterionId === "geometry-area-ha";
      return {
        criterion_id: criterionId,
        definition_version: "1",
        value: isGeometry ? (geometryId === geometryB ? 0 : null) : (geometryId === geometryB ? 12.5 : null),
        unit: isGeometry ? "ha" : "m",
        status: isGeometry ? "available" : !analysisId ? "pending" : unverified && geometryId === geometryB ? "available" : geometryId === geometryB ? "partial_data" : "available",
        data_status: isGeometry ? "available" : !analysisId ? "pending" : unverified && geometryId === geometryB ? "coverage_unverified" : "partial_data",
        evaluation_eligible: isGeometry || geometryId !== geometryB,
        evaluation_reason: unverified && geometryId === geometryB ? "coverage_unverified" : null,
        quality: isGeometry || !analysisId ? null : {
          valid_coverage_percent: unverified && geometryId === geometryB ? null : geometryId === geometryB ? 49.545 : 100,
          coverage_state: unverified && geometryId === geometryB ? "unverified" : geometryId === geometryB ? "partial" : "complete",
          valid_pixel_count: 4,
          included_pixel_count: 4,
          valid_surface_area_m2: 3600,
          resolution_m: { x: 30, y: 30 },
          crs: "EPSG:32630",
          source: "Copernicus DEM GLO-30 Public",
          warnings: [],
        },
        provenance: provenance(geometryId, selected.geometry_revision, isGeometry ? null : analysisId),
      };
    });
    return {
      geometry_id: geometryId,
      geometry_revision: selected.geometry_revision,
      name: geometryId === geometryB ? "B" : "A",
      geometry_type: "Polygon",
      geometry_fingerprint: hash,
      geometry_snapshot: polygon,
      analysis_id: analysisId,
      analysis_result_fingerprint: analysisId ? hash : null,
      cells,
    };
  });
  const comparison = {
    schema_version: "objective-comparison-1.0",
    catalog_version: catalog.catalog_version,
    project_id: projectId,
    selection: {
      alternatives: order.map((id) => selection.alternatives[id === geometryB ? 0 : 1]),
      criteria: selection.criteria,
    },
    alternatives,
    content_fingerprint: hash,
  };
  if (saved) Object.assign(comparison, {
    id: "55555555-5555-4555-8555-555555555555",
    version: 1,
    created_at: timestamp,
    updated_at: timestamp,
    validity: {
      state: "pending",
      catalog_compatible: true,
      geometries: Object.fromEntries(order.map((id) => [id, {
        state: "current", stored_revision: id === geometryB ? 2 : 1, current_revision: id === geometryB ? 2 : 1,
      }])),
      cells: order.flatMap((id) => selection.criteria.map((criterionId) => ({
        geometry_id: id,
        criterion_id: criterionId,
        state: criterionId === "elevation-minimum-m" && id === geometryA ? "pending" : "current",
        stored_status: "available",
      }))),
    },
  });
  return comparison;
};

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", ...headers },
});
let requests = [];
function mockFetch(handler) {
  requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), ...init });
    return handler(String(url), init, requests.length - 1);
  };
}

mockFetch((url) => {
  assert.equal(url, "/api/objective-criteria");
  return json(catalog);
});
const parsedCatalog = await getObjectiveCriteria();
assert.equal(parsedCatalog.catalog_version, catalog.catalog_version);
mockFetch(() => json({ ...catalog, criteria: [catalog.criteria[0], catalog.criteria[0]] }));
await assert.rejects(getObjectiveCriteria(), (error) => error instanceof ObjectiveComparisonApiError && error.code === "invalid_response");

const request = {
  alternatives: [
    { geometry_id: geometryB, geometry_revision: 2, analysis_id: analysisUuid },
    { geometry_id: geometryA, geometry_revision: 1, analysis_selection: "none" },
  ],
  criteria: [...selection.criteria],
};
mockFetch((url, init) => {
  assert.equal(url, `/api/projects/${projectId}/objective-comparison/preview`);
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(init.body), request, "the explicit alternative and criterion order reaches the server unchanged");
  return json(makeComparison());
});
const preview = await previewObjectiveComparison(projectId, request, parsedCatalog);
assert.deepEqual(preview.selection.alternatives.map((item) => item.geometry_id), [geometryB, geometryA]);
assert.deepEqual(preview.selection.criteria, selection.criteria);
assert.equal(preview.alternatives[0].cells[1].value, 0, "zero remains distinct from a missing value");
assert.equal(preview.alternatives[1].cells[1].value, null);
assert.equal(preview.alternatives[1].cells[0].status, "pending");
assert.equal(preview.alternatives[0].cells[0].status, "partial_data", "partial coverage is a valid persisted matrix cell state");
assert.equal(preview.alternatives[0].cells[0].quality.valid_coverage_percent, 49.545, "partial coverage quality is preserved");
mockFetch(() => json(makeComparison({ unverified: true })));
const unverifiedPreview = await previewObjectiveComparison(projectId, request, parsedCatalog);
assert.equal(unverifiedPreview.alternatives[0].cells[0].status, "available", "the measured value remains visible while coverage confidence stays separate");
assert.equal(unverifiedPreview.alternatives[0].cells[0].data_status, "coverage_unverified");
assert.equal(unverifiedPreview.alternatives[0].cells[0].evaluation_eligible, false);
assert.equal(unverifiedPreview.alternatives[0].cells[0].quality.valid_coverage_percent, null, "unknown coverage remains null, never zero");
mockFetch(() => {
  const comparison = makeComparison({ unverified: true });
  comparison.alternatives[0].cells[0].evaluation_eligible = true;
  return json(comparison);
});
await assert.rejects(previewObjectiveComparison(projectId, request, parsedCatalog), (error) => error instanceof ObjectiveComparisonApiError && error.code === "invalid_response");
mockFetch(() => json(makeComparison({ order: [geometryA, geometryB] })));
await assert.rejects(previewObjectiveComparison(projectId, request, parsedCatalog), (error) => error instanceof ObjectiveComparisonApiError && error.code === "invalid_response");
await assert.rejects(previewObjectiveComparison(projectId, { ...request, alternatives: [{ ...request.alternatives[0], analysis_id: "a1b2c3d4e5f60708" }, request.alternatives[1]] }, parsedCatalog), (error) => error instanceof ObjectiveComparisonApiError && error.code === "invalid_response");

mockFetch((url, init) => {
  assert.equal(url, `/api/projects/${projectId}/objective-comparison`);
  assert.equal(init.method, "PUT");
  assert.equal(new Headers(init.headers).get("If-None-Match"), "*");
  assert.equal(JSON.parse(init.body).expected_content_fingerprint, hash);
  return json({ ...makeComparison({ saved: true }), created: true }, 201, { ETag: '"1"' });
});
const created = await saveObjectiveComparison(projectId, request, parsedCatalog, null, hash);
assert.equal(created.created, true);
assert.equal(created.comparison.etag, '"1"');

mockFetch((url, init) => {
  assert.equal(new Headers(init.headers).get("If-Match"), '"1"', "ETag is sent opaquely for update");
  return json({ ...makeComparison({ saved: true }), version: 2, created: false }, 200, { ETag: '"2"' });
});
const updated = await saveObjectiveComparison(projectId, request, parsedCatalog, created.comparison.etag, hash);
assert.equal(updated.comparison.etag, '"2"');

const publicationId = "66666666-6666-4666-8666-666666666666";
const publication = {
  id: publicationId,
  created_at: timestamp,
  content_fingerprint: hash,
  publication_schema_version: "objective-comparison-publication-1.0",
  source: {
    project_id: projectId,
    comparison_id: "55555555-5555-4555-8555-555555555555",
    comparison_version: 1,
    comparison_fingerprint: hash,
    comparison_schema_version: "objective-comparison-1.0",
    catalog_version: catalog.catalog_version,
    comparison_created_at: timestamp,
    comparison_updated_at: timestamp,
  },
  criteria: [
    { id: "elevation-minimum-m", name: "Elevación mínima", description: "Mínimo", category: "elevation", unit: "m", dependencies: ["elevation"], method: "zonal", definition_version: "1" },
    { id: "geometry-area-ha", name: "Superficie", description: "Área", category: "geometry", unit: "ha", dependencies: [], method: "geodesic", definition_version: "1" },
  ],
  comparison: makeComparison({ saved: true }),
  analyses: [{ analysis_id: analysisUuid, availability: "available", result_payload: { result: { elevation: { statistics: { minimum: 12.5 } } } }, provenance: { source: "Copernicus DEM GLO-30 Public" } }],
  freshness_at_publication: { geometries: [], analyses: [] },
  completeness: { alternative_count: 2, criterion_count: 2, cell_count: 4, null_value_count: 1, analysis_count: 1, analysis_results_available: 1, analysis_results_unavailable: 0, partial: true },
};
mockFetch((url, init) => {
  assert.equal(url, `/api/projects/${projectId}/objective-comparison/publications`);
  assert.equal(init.method, "POST");
  assert.equal(new Headers(init.headers).get("If-Match"), '"1"');
  return json(publication, 201);
});
const createdPublication = await createObjectiveComparisonPublication(projectId, '"1"');
assert.equal(createdPublication.id, publicationId);
assert.equal(createdPublication.completeness.partial, true);
assert.equal(createdPublication.comparison.alternatives[1].cells[1].value, null);
assert.equal(createdPublication.criteria[0].unit, "m");

mockFetch((url) => {
  assert.equal(url, `/api/projects/${projectId}/objective-comparison/publications?limit=20&offset=0`);
  return json({ items: [publication], limit: 20, offset: 0, has_more: false, next_offset: null });
});
const listedPublications = await listObjectiveComparisonPublications(projectId);
assert.equal(listedPublications.items[0].id, publicationId);

mockFetch((url) => {
  assert.equal(url, `/api/objective-comparison-publications/${publicationId}`);
  return json(publication);
});
const recoveredPublication = await getObjectiveComparisonPublication(publicationId);
assert.equal(recoveredPublication.comparison.selection.alternatives.length, 2);
assert.equal(recoveredPublication.analyses[0].availability, "available");

mockFetch(() => json({ detail: "The comparison changed since it was read." }, 412));
await assert.rejects(saveObjectiveComparison(projectId, request, parsedCatalog, '"1"', hash), (error) => error instanceof ObjectiveComparisonApiError && error.status === 412);
mockFetch(() => json({ detail: { code: "preview_changed", message: "Changed", preview: makeComparison() } }, 409));
await assert.rejects(saveObjectiveComparison(projectId, request, parsedCatalog, null, "b".repeat(64)), (error) => error instanceof ObjectiveComparisonApiError && error.code === "preview_changed" && Boolean(error.responsePreview));

mockFetch(() => json({ detail: "No objective comparison has been saved for this project." }, 404));
assert.equal(await getSavedObjectiveComparison(projectId, parsedCatalog), null, "a missing comparison differs from an API failure");
mockFetch(() => json({ detail: "Project not found." }, 404));
await assert.rejects(getSavedObjectiveComparison(projectId, parsedCatalog), (error) => error instanceof ObjectiveComparisonApiError && error.code === "project_not_found");
mockFetch(() => { throw new TypeError("socket closed after write"); });
await assert.rejects(saveObjectiveComparison(projectId, request, parsedCatalog, null, hash), (error) => error instanceof ObjectiveComparisonApiError && error.outcomeUncertain);

const wideCriteria = Array.from({ length: 22 }, (_, index) => ({
  id: `test-criterion-${index + 1}`, name: `Criterio ${index + 1}`, description: "Prueba", category: "geometry",
  unit: "u", dependencies: [], method: "fixture", definition_version: "1",
}));
const wideCatalog = { ...catalog, criteria: wideCriteria };
const wideRequest = {
  alternatives: Array.from({ length: 9 }, (_, index) => ({
    geometry_id: `77777777-7777-4777-8777-${String(index + 1).padStart(12, "0")}`,
    geometry_revision: 1,
    analysis_selection: "none",
  })),
  criteria: wideCriteria.map((criterion) => criterion.id),
};
mockFetch((url) => url === "/api/objective-criteria" ? json(wideCatalog) : json({}));
const wideParsedCatalog = await getObjectiveCriteria();
await assert.rejects(previewObjectiveComparison(projectId, wideRequest, wideParsedCatalog), (error) => error instanceof ObjectiveComparisonApiError && error.code === "invalid_response");
assert.equal(requests.length, 2, "the client sends more than eight alternatives and 21 catalog-backed criteria to the server without arbitrary count rejection");

console.log("Objective comparison API checks passed.");
