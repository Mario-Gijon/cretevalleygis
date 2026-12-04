import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeGeometrySplitRequest,
  geometrySplitConfirmationCanStart,
  geometrySplitRequestCanStart,
  splitResultCanBeConfirmed,
} from "../src/lib/geometry-split-request.ts";
import { createGeometrySplitSnapshot } from "../src/lib/geometry-split-state.ts";

const sourceGeometry = {
  type: "Polygon",
  coordinates: [[[25, 35], [25.01, 35], [25.01, 35.01], [25, 35.01], [25, 35]]],
};
const leftPiece = {
  type: "Polygon",
  coordinates: [[[25, 35], [25.005, 35], [25.005, 35.01], [25, 35.01], [25, 35]]],
};
const rightPiece = {
  type: "Polygon",
  coordinates: [[[25.005, 35], [25.01, 35], [25.01, 35.01], [25.005, 35.01], [25.005, 35]]],
};
const snapshot = createGeometrySplitSnapshot(
  { id: "source-1", name: "Área QA", geometryType: "Polygon", geometryRevision: 7, geometry: sourceGeometry },
  [{ id: "cut-1", name: "Corte 1", geometry: { type: "LineString", coordinates: [[25.005, 34.99], [25.005, 35.02]] } }],
  {
    sourceId: "source-1", sourceType: "Polygon", sourceRevision: 7, projectId: "project-1",
    contextKey: "project:project-1:workspace", sessionGeneration: "session-1", cutCollectionRevision: 1,
    cuts: [{ id: "cut-1", geometry: { type: "LineString", coordinates: [[25.005, 34.99], [25.005, 35.02]] } }],
  },
);
assert.ok(snapshot);

function successBody() {
  return {
    operation: "split",
    result_status: "success",
    source_geometry_type: "Polygon",
    source_component_count: 1,
    processing_crs: "EPSG:3857",
    piece_count: 2,
    total_vertex_count: 10,
    pieces: [
      { piece_index: 1, geometry: structuredClone(leftPiece), result_geometry_type: "Polygon", vertex_count: 5 },
      { piece_index: 2, geometry: structuredClone(rightPiece), result_geometry_type: "Polygon", vertex_count: 5 },
    ],
    warnings: [],
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function jsonResponse(body) {
  const text = JSON.stringify(body);
  return { ok: true, status: 200, text: async () => text };
}

test("runs delayed A and B requests through fetch and validation; late cancelled A cannot publish or confirm", async () => {
  const responseA = deferred();
  const responseB = deferred();
  const controllerA = new AbortController();
  const controllerB = new AbortController();
  let activeToken = 1;
  const calls = [];
  const fetcher = (_input, init) => {
    calls.push({ method: init.method, body: JSON.parse(init.body), signal: init.signal });
    return init.signal === controllerA.signal ? responseA.promise : responseB.promise;
  };
  const requestA = executeGeometrySplitRequest({
    snapshot, signal: controllerA.signal, isCurrent: () => activeToken === 1, fetcher,
  });

  controllerA.abort();
  activeToken = 2;
  const requestB = executeGeometrySplitRequest({
    snapshot, signal: controllerB.signal, isCurrent: () => activeToken === 2, fetcher,
  });

  let responseAReads = 0;
  responseA.resolve({ ...jsonResponse(successBody()), text: async () => { responseAReads += 1; return JSON.stringify(successBody()); } });
  const outcomeA = await requestA;
  assert.deepEqual(outcomeA, { kind: "stale" });
  assert.equal(responseAReads, 0, "an aborted response is discarded before reading its body");

  responseB.resolve(jsonResponse(successBody()));
  const outcomeB = await requestB;
  assert.equal(outcomeB.kind, "success");
  assert.equal(outcomeB.result.status, "success");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.method), ["POST", "POST"]);
  assert.deepEqual(calls[0].body.geometry, snapshot.geometry);
  assert.deepEqual(calls[0].body.cut_lines, snapshot.cut_lines);

  const published = [];
  if (outcomeA.kind === "success" && activeToken === 1) published.push(1);
  if (outcomeB.kind === "success" && activeToken === 2) published.push(2);
  assert.deepEqual(published, [2]);
  assert.equal(splitResultCanBeConfirmed("old-result", "new-snapshot", "preview", 2), false);
  assert.equal(splitResultCanBeConfirmed(snapshot.key, snapshot.key, "preview", outcomeB.result.pieceCount), true);
  assert.equal(geometrySplitRequestCanStart(false, false, "idle"), true);
  assert.equal(geometrySplitRequestCanStart(true, false, "idle"), false, "double-click calculation cannot start a second request");
  assert.equal(geometrySplitRequestCanStart(false, false, "calculating"), false);
  assert.equal(geometrySplitConfirmationCanStart(false, "preview"), true);
  let confirming = false;
  const firstConfirmationStarts = geometrySplitConfirmationCanStart(confirming, "preview");
  if (firstConfirmationStarts) confirming = true;
  assert.equal(firstConfirmationStarts, true);
  assert.equal(geometrySplitConfirmationCanStart(confirming, "preview"), false, "a concurrent second confirmation is blocked");
  assert.equal(geometrySplitConfirmationCanStart(false, "idle"), false, "confirmation after invalidation is blocked");
});

test("cancellation while reading a response body drops it after the read resolves", async () => {
  const bodyStarted = deferred();
  const body = deferred();
  const controller = new AbortController();
  let current = true;
  const request = executeGeometrySplitRequest({
    snapshot,
    signal: controller.signal,
    isCurrent: () => current,
    fetcher: async () => ({ ok: true, status: 200, text: () => { bodyStarted.resolve(); return body.promise; } }),
  });

  await bodyStarted.promise;
  controller.abort();
  current = false; // covers a source/project/session identity invalidation during body read
  body.resolve(JSON.stringify(successBody()));
  assert.deepEqual(await request, { kind: "stale" });
});

test("returns bounded API errors and stale context transitions through the same request path", async () => {
  const controller = new AbortController();
  const error = await executeGeometrySplitRequest({
    snapshot,
    signal: controller.signal,
    isCurrent: () => true,
    fetcher: async () => ({ ok: false, status: 422, text: async () => JSON.stringify({ detail: "El corte no puede aplicarse." }) }),
  });
  assert.deepEqual(error, { kind: "error", message: "El corte no puede aplicarse." });

  let context = "project-a";
  const pending = deferred();
  const staleRequest = executeGeometrySplitRequest({
    snapshot,
    signal: new AbortController().signal,
    isCurrent: () => context === "project-a",
    fetcher: () => pending.promise,
  });
  context = "project-b";
  pending.resolve(jsonResponse(successBody()));
  assert.deepEqual(await staleRequest, { kind: "stale" });
});

test("drops the actual delayed fetch flow after project, source, cuts, close, or session invalidation", async () => {
  for (const invalidation of ["project", "source", "cuts", "close", "session"]) {
    const pending = deferred();
    const controller = new AbortController();
    let activeContext = "current";
    let open = true;
    const request = executeGeometrySplitRequest({
      snapshot,
      signal: controller.signal,
      isCurrent: () => open && activeContext === "current",
      fetcher: () => pending.promise,
    });

    if (invalidation === "close" || invalidation === "session") open = false;
    activeContext = invalidation;
    controller.abort();
    pending.resolve(jsonResponse(successBody()));
    assert.deepEqual(await request, { kind: "stale" }, `${invalidation} invalidation must discard late pieces`);
    assert.equal(splitResultCanBeConfirmed(snapshot.key, null, "preview", 2), false);
  }
});
