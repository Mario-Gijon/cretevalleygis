import assert from "node:assert/strict";
import {
  createProject,
  patchProject,
  deleteProject,
  createGeometry,
  deleteGeometry,
  geometriesEquivalent,
  geometriesExactlyEqual,
  geometriesMatchGeoJSONSerialization,
  getProject,
  getStoredGeometry,
  isGeometryRepresentableInWebMercator,
  listProjects,
  loadProject,
  patchGeometry,
  PersistenceApiError,
  validateGeoJSONGeometry,
} from "../src/lib/projects-api.ts";
import { canAssociateCandidate, PersistenceOperationGate } from "../src/lib/persistence-operation-gate.ts";
import { savePendingSequentially } from "../src/lib/project-switch-saves.ts";
import { workspaceFitExtent } from "../src/lib/workspace-extent.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const otherProjectId = "22222222-2222-4222-8222-222222222222";
const geometryId = "33333333-3333-4333-8333-333333333333";
const version = "V".repeat(64);
const timestamp = "2026-01-01T00:00:00Z";
const polygon = {
  type: "Polygon",
  coordinates: [
    [[-3, 37], [-2, 37], [-2, 38], [-3, 38], [-3, 37]],
    [[-2.8, 37.2], [-2.7, 37.2], [-2.7, 37.3], [-2.8, 37.3], [-2.8, 37.2]],
  ],
};
const multipolygon = { type: "MultiPolygon", coordinates: [[polygon.coordinates[0]], [[[-1, 36], [0, 36], [0, 37], [-1, 37], [-1, 36]]]] };
const project = { id: projectId, name: "Proyecto", description: null, created_at: timestamp, updated_at: timestamp, geometry_count: 0, version };
const storedGeometry = (overrides = {}) => ({
  id: geometryId, project_id: projectId, name: "Área", geometry: polygon,
  geometry_revision: 1, created_at: timestamp, updated_at: timestamp, version, ...overrides,
});
const page = (items, limit, offset, has_more = false, next_offset = null) => ({ items, limit, offset, has_more, next_offset });
const json = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers });

let requests = [];
function mockFetch(handler) {
  requests = [];
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: String(url), ...init });
    return handler(String(url), init, requests.length - 1);
  };
}

// GeoJSON validation preserves holes and disconnected polygon parts exactly.
assert.deepEqual(validateGeoJSONGeometry(multipolygon), multipolygon);
assert.throws(() => validateGeoJSONGeometry({ type: "Point", coordinates: [0, 91] }), PersistenceApiError);
assert.throws(() => validateGeoJSONGeometry({ type: "MultiPoint", coordinates: [] }), PersistenceApiError);
assert.equal(isGeometryRepresentableInWebMercator({ type: "Point", coordinates: [0, 90] }), false);
assert.equal(isGeometryRepresentableInWebMercator({ type: "Point", coordinates: [-3, 37] }), true);
assert.deepEqual(workspaceFitExtent([
  { type: "Point", coordinates: [-3, 37] },
  { type: "MultiPolygon", coordinates: [[[[1, 2], [2, 2], [2, 3], [1, 3], [1, 2]]]] },
]), { kind: "ok", extent: [-3, 2, 2, 37] });
assert.equal(workspaceFitExtent([{ type: "LineString", coordinates: [[179, 0], [-179, 1]] }]).kind, "antimeridian");
assert.equal(workspaceFitExtent([{ type: "Point", coordinates: [-170, 0] }, { type: "Point", coordinates: [20, 0] }]).kind, "global");
assert.equal(workspaceFitExtent([{ type: "Point", coordinates: [0, 90] }]).kind, "unsupported-latitude");
assert.equal(workspaceFitExtent([]).kind, "empty");

// Project list follows pages sequentially and validates the server offsets.
const projects = Array.from({ length: 101 }, (_, index) => ({ ...project, id: `${String(index + 1).padStart(8, "0")}-1111-4111-8111-111111111111`, name: `P${index}` }));
mockFetch((_url, _init, index) => index === 0
  ? json(page(projects.slice(0, 100), 100, 0, true, 100))
  : json(page(projects.slice(100), 100, 100)));
assert.equal((await listProjects()).length, 101);
assert.equal(requests.length, 2);
assert.ok(requests[1].url.includes("offset=100"));
mockFetch(() => json(page([project], 100, 0, true, 101)));
await assert.rejects(listProjects(), PersistenceApiError);

// Project hydration is read-only and refuses cross-project geometry payloads.
mockFetch((url) => url.endsWith(`/api/projects/${projectId}`)
  ? json(project)
  : json(page([storedGeometry()], 25, 0)));
const loaded = await loadProject(projectId);
assert.equal(loaded.geometries.length, 1);
assert.equal(requests.length, 2);
assert.ok(requests.every((request) => !["POST", "PATCH", "DELETE"].includes(request.method)));
mockFetch((url) => url.endsWith(`/api/projects/${projectId}`)
  ? json(project)
  : json(page([storedGeometry({ project_id: otherProjectId })], 25, 0)));
await assert.rejects(loadProject(projectId), /asociada a otro proyecto/);
await assert.rejects(loadProject("bad-id"), PersistenceApiError);

// Create returns the stable server identity; it is a single explicit POST.
mockFetch(() => json(storedGeometry(), 201));
const created = await createGeometry(projectId, { name: "Área", geometry: polygon });
assert.equal(created.id, geometryId);
assert.equal(requests.length, 1);
assert.equal(requests[0].method, "POST");

const roundTripPolygon = structuredClone(polygon);
roundTripPolygon.coordinates[0][1][0] += 1e-9;
mockFetch(() => json(storedGeometry({ geometry: roundTripPolygon }), 201));
const roundTripCreated = await createGeometry(projectId, { name: "Área", geometry: polygon });
assert.equal(roundTripCreated.geometry.coordinates[0][1][0], roundTripPolygon.coordinates[0][1][0],
  "a confirmed create accepts sub-centimetre CRS serialization noise and uses the server geometry as canonical");

const mismatchedPolygon = structuredClone(polygon);
mismatchedPolygon.coordinates[0][1][0] += 2e-7;
mockFetch(() => json(storedGeometry({ geometry: mismatchedPolygon }), 201));
await assert.rejects(createGeometry(projectId, { name: "Área", geometry: polygon }), (error) => error.outcomeUncertain === true,
  "a materially different geometry remains an uncertain create");

// Project metadata PATCH sends only explicitly editable values and requires If-Match.
mockFetch((url, init) => {
  assert.equal(url, `/api/projects/${projectId}`);
  assert.equal(init.method, "PATCH");
  assert.deepEqual(JSON.parse(init.body), { name: "Proyecto renombrado", description: null });
  assert.equal(init.headers["If-Match"], `"${version}"`);
  return json({ ...project, name: "Proyecto renombrado", version: "R".repeat(64) });
});
const metadataUpdated = await patchProject(projectId, version, { name: " Proyecto renombrado ", description: " " });
assert.equal(metadataUpdated.name, "Proyecto renombrado");
assert.equal(metadataUpdated.description, null);
assert.equal(requests.length, 1);

mockFetch(() => json({ detail: "stale project metadata" }, 412));
await assert.rejects(patchProject(projectId, version, { name: "Otro nombre" }), (error) => error.status === 412);
assert.equal(requests.length, 1);

mockFetch(() => json(null, 204));
await deleteProject(projectId, version);
assert.equal(requests[0].method, "DELETE");
assert.equal(requests[0].headers["If-Match"], `"${version}"`);

mockFetch(() => json(null, 200));
await assert.rejects(deleteProject(projectId, version), (error) => error.outcomeUncertain === true);

mockFetch(() => json({ ...project, geometry_count: -1 }));
await assert.rejects(getProject(projectId), (error) => error.code === "invalid-response");

// A successful POST with an invalid or mismatched payload is uncertain, not an ordinary retryable error.
mockFetch(() => json({ ...storedGeometry(), geometry: { type: "Point", coordinates: [0, 91] } }, 201));
await assert.rejects(createGeometry(projectId, { name: "Área", geometry: polygon }), (error) => error.outcomeUncertain === true);
assert.equal(requests.length, 1);
mockFetch(() => json({ ...project, id: otherProjectId }, 201));
await assert.rejects(createProject({ name: "Nuevo", description: null }), (error) => error.outcomeUncertain === true);
assert.equal(requests.length, 1);

// Local validation failures happen before fetch and remain certain.
mockFetch(() => json(storedGeometry(), 201));
await assert.rejects(createGeometry(projectId, { name: "Área", geometry: { type: "Point", coordinates: [0, 91] } }), (error) => error.outcomeUncertain === false);
assert.equal(requests.length, 0);

// PATCH carries only the requested changed fields and a quoted strong If-Match.
mockFetch((url, init) => {
  assert.equal(url, `/api/projects/${projectId}/geometries/${geometryId}`);
  assert.deepEqual(JSON.parse(init.body), { name: "Renombrada" });
  assert.equal(init.headers["If-Match"], `"${version}"`);
  return json(storedGeometry({ name: "Renombrada", version: "N".repeat(64) }));
});
const renamed = await patchGeometry(projectId, geometryId, version, { name: "Renombrada" });
assert.equal(renamed.name, "Renombrada");

// A successful PATCH must return the requested geometry UUID and project.
mockFetch(() => json(storedGeometry({ id: otherProjectId, name: "Renombrada" })));
await assert.rejects(patchGeometry(projectId, geometryId, version, { name: "Renombrada" }), (error) => error.outcomeUncertain === true);
assert.equal(requests.length, 1);

// Individual reads also verify both identifiers.
mockFetch(() => json(storedGeometry({ id: otherProjectId })));
await assert.rejects(getStoredGeometry(projectId, geometryId), (error) => error.outcomeUncertain === false);
mockFetch(() => json({ ...project, id: otherProjectId }));
await assert.rejects(getProject(projectId), /otro proyecto/);

// Stale versions produce a visible conflict without retrying.
mockFetch(() => json({ detail: "stale" }, 412));
await assert.rejects(patchGeometry(projectId, geometryId, version, { geometry: polygon }), (error) => error.status === 412);
assert.equal(requests.length, 1);

// Geographic CRS round-trip noise does not trigger a geometry write during a rename.
assert.equal(geometriesEquivalent(
  { type: "Point", coordinates: [-3.70379000000001, 40.41677500000002] },
  { type: "Point", coordinates: [-3.70379, 40.416775] },
), true);
assert.equal(geometriesExactlyEqual(
  { type: "Point", coordinates: [-3.70379001, 40.416775] },
  { type: "Point", coordinates: [-3.70379, 40.416775] },
), false);

const highPrecisionArea5 = { type: "Point", coordinates: [-65.05389401812786, -0.0021897741175394003] };
const area5GeoJSON17 = { type: "Point", coordinates: [-65.05389401812786, -0.0021897741175394] };
assert.equal(geometriesExactlyEqual(highPrecisionArea5, area5GeoJSON17), false);
assert.equal(geometriesMatchGeoJSONSerialization(highPrecisionArea5, area5GeoJSON17), true,
  "the project API's 17-decimal GeoJSON serialization preserves the exact coordinate structure");
assert.equal(geometriesMatchGeoJSONSerialization(
  highPrecisionArea5,
  { type: "Point", coordinates: [-65.05389401812786, -0.0021897741185394] },
), false, "a real coordinate change remains different");

// A successful geometry PATCH response may round only to the API's GeoJSON17 representation.
const tinyMove = { type: "Point", coordinates: [-65.05389401812786, -0.0021897741175394003] };
mockFetch((_url, init) => {
  assert.deepEqual(JSON.parse(init.body).geometry, tinyMove);
  return json(storedGeometry({ geometry: area5GeoJSON17 }));
});
const geometryPatched = await patchGeometry(projectId, geometryId, version, { geometry: tinyMove });
assert.equal(geometryPatched.geometry.coordinates[1], area5GeoJSON17.coordinates[1]);

// PATCH still refuses to confirm a coordinate change outside the exact API serialization.
const changedGeometry = { type: "Point", coordinates: [-65.05389401812786, -0.0021897741185394] };
mockFetch(() => json(storedGeometry({ geometry: changedGeometry })));
await assert.rejects(patchGeometry(projectId, geometryId, version, { geometry: tinyMove }), (error) => error.outcomeUncertain === true);

// Operation gate prevents same-entity save/delete overlap and ignores late reconciliation after a workspace change.
const gate = new PersistenceOperationGate();
assert.equal(gate.setWorkspace(projectId), true);
const createToken = gate.begin("drawing-1", projectId);
assert.ok(createToken);
assert.equal(gate.begin("drawing-1", projectId), null);
assert.equal(gate.beginTransition(), false);
gate.finish(createToken);
const reconcileToken = gate.begin("drawing-1", projectId);
let lateResponseApplied = false;
const reconcileResponse = Promise.resolve().then(() => {
  if (reconcileToken && gate.canApply(reconcileToken)) lateResponseApplied = true;
});
gate.finish(reconcileToken);
assert.equal(gate.setWorkspace(otherProjectId), true);
await reconcileResponse;
assert.equal(lateResponseApplied, false);

// Manual candidate binding is one-to-one and project-scoped.
const candidate = storedGeometry();
assert.equal(canAssociateCandidate({}, "drawing-a", projectId, candidate), true);
assert.equal(canAssociateCandidate({ "drawing-a": { projectId, geometryId } }, "drawing-b", projectId, candidate), false);
assert.equal(canAssociateCandidate({}, "drawing-a", otherProjectId, candidate), false);
assert.equal(gate.reserveCandidate("drawing-a", geometryId), true);
assert.equal(gate.reserveCandidate("drawing-b", geometryId), false);
gate.releaseCandidate("drawing-a", geometryId);
assert.equal(gate.reserveCandidate("drawing-b", geometryId), true);
gate.releaseCandidate("drawing-b", geometryId);

// A pending create blocks delete, and partial project saves stop before later records.
assert.equal(gate.setWorkspace(projectId), true);
const pendingCreate = gate.begin("drawing-pending", projectId);
assert.ok(pendingCreate);
assert.equal(gate.begin("drawing-pending", projectId), null);
gate.finish(pendingCreate);
const attempts = [];
const partial = await savePendingSequentially(
  ["a", "b", "c"],
  (id) => ({ id }),
  async (item) => { attempts.push(item.id); return item.id !== "b"; },
  () => true,
);
assert.deepEqual(attempts, ["a", "b"]);
assert.deepEqual(partial, { completedIds: ["a"], failedId: "b", stale: false });

// Lost POST response remains explicitly uncertain and is never retried.
mockFetch(() => { throw new TypeError("connection dropped"); });
await assert.rejects(createGeometry(projectId, { name: "Área", geometry: polygon }), (error) => error.outcomeUncertain === true);
assert.equal(requests.length, 1);

// Delete uses If-Match and only treats 204 as confirmed.
mockFetch((_url, init) => {
  assert.equal(init.method, "DELETE");
  assert.equal(init.headers["If-Match"], `"${version}"`);
  return new Response(null, { status: 204 });
});
await deleteGeometry(projectId, geometryId, version);
assert.equal(requests.length, 1);

console.log("Project API persistence checks passed.");
