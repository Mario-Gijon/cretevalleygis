import assert from "node:assert/strict";
import { test } from "node:test";
import {
  geometryBufferDirectionIsSupported,
  geometryBufferIdentityIsCurrent,
  geometryBufferIdentityMatches,
  geometryBufferRequestIsCurrent,
  geometryBufferResultState,
} from "../src/lib/geometry-buffer-state.ts";

const baseIdentity = {
  sourceId: "area-a",
  geometryRevision: 3,
  inputGeometryType: "Polygon",
  direction: "inward",
  distanceMeters: 100,
  contextKey: "project:one:session:user-a",
};
const source = {
  sourceId: baseIdentity.sourceId,
  geometryRevision: baseIdentity.geometryRevision,
  inputGeometryType: baseIdentity.inputGeometryType,
};

test("interior direction is available only for surface geometries", () => {
  for (const type of ["Polygon", "MultiPolygon"]) {
    assert.equal(geometryBufferDirectionIsSupported(type, "inward"), true);
    assert.equal(geometryBufferDirectionIsSupported(type, "outward"), true);
  }
  for (const type of ["Point", "LineString"]) {
    assert.equal(geometryBufferDirectionIsSupported(type, "inward"), false);
    assert.equal(geometryBufferDirectionIsSupported(type, "outward"), true);
  }
});

test("preview identity includes source, revision, direction, distance, and workspace context", () => {
  assert.equal(geometryBufferIdentityMatches(baseIdentity, structuredClone(baseIdentity)), true);
  for (const change of [
    { sourceId: "area-b" },
    { geometryRevision: 4 },
    { inputGeometryType: "MultiPolygon" },
    { direction: "outward" },
    { distanceMeters: 200 },
    { contextKey: "project:two:session:user-a" },
  ]) {
    assert.equal(geometryBufferIdentityMatches(baseIdentity, { ...baseIdentity, ...change }), false);
  }
  assert.equal(geometryBufferIdentityIsCurrent(baseIdentity, baseIdentity, source, baseIdentity.contextKey), true);
  assert.equal(geometryBufferIdentityIsCurrent(baseIdentity, baseIdentity, source, "project:two:session:user-a"), false);
  assert.equal(geometryBufferIdentityIsCurrent(baseIdentity, baseIdentity, { ...source, geometryRevision: 4 }, baseIdentity.contextKey), false);
});

test("the operations view validates a Buffer preview against its Buffer context", () => {
  const bufferState = { ...baseIdentity, status: "preview" };
  const operationPreviewContext = `${baseIdentity.contextKey}:split-session-generation`;
  assert.equal(geometryBufferIdentityIsCurrent(bufferState, bufferState, source, baseIdentity.contextKey), true);
  assert.equal(geometryBufferIdentityIsCurrent(bufferState, bufferState, source, operationPreviewContext), false);
});

test("cancelled, late, edited, removed, or context-stale requests cannot publish", () => {
  assert.equal(geometryBufferRequestIsCurrent(5, 5, false, baseIdentity, baseIdentity, source, baseIdentity.contextKey), true);
  assert.equal(geometryBufferRequestIsCurrent(4, 5, false, baseIdentity, baseIdentity, source, baseIdentity.contextKey), false);
  assert.equal(geometryBufferRequestIsCurrent(5, 5, true, baseIdentity, baseIdentity, source, baseIdentity.contextKey), false);
  assert.equal(geometryBufferRequestIsCurrent(5, 5, false, baseIdentity, { ...baseIdentity, direction: "outward" }, source, baseIdentity.contextKey), false);
  assert.equal(geometryBufferRequestIsCurrent(5, 5, false, baseIdentity, baseIdentity, null, baseIdentity.contextKey), false);
  assert.equal(geometryBufferRequestIsCurrent(5, 5, false, baseIdentity, baseIdentity, source, "temporary:next"), false);
});

test("empty erosion is distinct from invalid and successful surface responses", () => {
  assert.equal(geometryBufferResultState({ resultStatus: "empty", geometry: null, resultGeometryType: null }), "empty");
  assert.equal(geometryBufferResultState({ resultStatus: "success", geometry: { type: "Polygon" }, resultGeometryType: "Polygon" }), "success");
  assert.equal(geometryBufferResultState({ geometry: { type: "MultiPolygon" }, resultGeometryType: "MultiPolygon" }), "success");
  assert.equal(geometryBufferResultState({ resultStatus: "empty", geometry: { type: "Polygon" }, resultGeometryType: "Polygon" }), "invalid");
  assert.equal(geometryBufferResultState({ resultStatus: "success", geometry: { type: "GeometryCollection" }, resultGeometryType: "GeometryCollection" }), "invalid");
});
