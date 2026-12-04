import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_SPLIT_CUT_LINES,
  MAX_SPLIT_CUT_VERTICES,
  createGeometrySplitSnapshot,
  geometrySplitIdentityKey,
  splitCutBudget,
  splitCutStartError,
  validateSplitLineString,
} from "../src/lib/geometry-split-state.ts";

const line = (coordinates) => ({ type: "LineString", coordinates });
const polygon = {
  type: "Polygon",
  coordinates: [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
};
const multiPolygon = {
  type: "MultiPolygon",
  coordinates: [
    polygon.coordinates,
    [[[2, 0], [3, 0], [3, 1], [2, 1], [2, 0]]],
  ],
};
const validCut = { id: "cut-1", name: "Corte 1", geometry: line([[0.5, -0.1], [0.5, 1.1]]) };

test("accepts simple, closed, and crossing 2D cut lines", () => {
  assert.equal(validateSplitLineString(validCut.geometry), null);
  assert.equal(validateSplitLineString(line([[0, 0], [1, 0], [1, 1], [0, 0]])), null);
  assert.equal(validateSplitLineString(line([[0, 0], [1, 1], [0, 1], [1, 0]])), null);
});

test("rejects incomplete, repeated, malformed, non-finite, and 3D cut positions", () => {
  for (const invalid of [
    line([]),
    line([[0, 0]]),
    line([[1, 1], [1, 1]]),
    line([[0, 0], [1, 1, 4]]),
    line([[0, 0], [Number.NaN, 1]]),
    { type: "LineString", coordinates: [[0, 0], [1, 1]], extra: true },
  ]) assert.notEqual(validateSplitLineString(invalid), null);
  assert.equal(validateSplitLineString(line([[0, 0]]), { allowIncomplete: true }), null);
});

test("enforces Web Mercator geography and the antimeridian rule", () => {
  assert.notEqual(validateSplitLineString(line([[0, 0], [181, 1]])), null);
  assert.notEqual(validateSplitLineString(line([[0, 0], [1, 85.1]])), null);
  assert.match(validateSplitLineString(line([[179, 0], [-179, 1]])), /antimeridiano/);
  assert.equal(validateSplitLineString(line([[-180, 0], [-179, 1]])), null);
  assert.equal(validateSplitLineString(line([[179, 0], [180, 1]])), null);
});

test("counts both hard limits and restores capacity after deleting a completed cut", () => {
  const manyCuts = Array.from({ length: MAX_SPLIT_CUT_LINES }, (_, index) => ({
    id: `cut-${index}`,
    name: `Corte ${index + 1}`,
    geometry: line([[index, 0], [index, 1]]),
  }));
  assert.deepEqual(splitCutBudget(manyCuts), {
    cutCount: MAX_SPLIT_CUT_LINES,
    vertexCount: MAX_SPLIT_CUT_LINES * 2,
    remainingCuts: 0,
    remainingVertices: MAX_SPLIT_CUT_VERTICES - MAX_SPLIT_CUT_LINES * 2,
  });
  assert.match(splitCutStartError(manyCuts), /máximo de 20/);
  assert.equal(splitCutStartError(manyCuts.slice(1)), null);

  const maximumLine = line(Array.from({ length: MAX_SPLIT_CUT_VERTICES }, (_, index) => [index / 100_000, index / 200_000]));
  assert.equal(validateSplitLineString(maximumLine), null);
  assert.equal(splitCutBudget([{ geometry: maximumLine }]).remainingVertices, 0);
  assert.match(splitCutStartError([{ geometry: maximumLine }]), /No quedan dos vértices/);
  assert.match(validateSplitLineString(line([[0, 0], [1, 1], [2, 2]]), { maximumVertices: 2 }), /límite/);
});

test("identity includes source revision, workspace, session, collection revision, and cut geometry", () => {
  const base = {
    sourceId: "source-a",
    sourceType: "Polygon",
    sourceRevision: 3,
    projectId: "project-a",
    contextKey: "project:project-a:workspace:4",
    sessionGeneration: "session-one",
    cutCollectionRevision: 2,
    cuts: [{ id: "cut-1", geometry: line([[0, 0], [1, 1]]) }],
  };
  const key = geometrySplitIdentityKey(base);
  for (const change of [
    { sourceId: "source-b" },
    { sourceType: "MultiPolygon" },
    { sourceRevision: 4 },
    { projectId: "project-b" },
    { contextKey: "project:project-a:workspace:5" },
    { sessionGeneration: "session-two" },
    { cutCollectionRevision: 3 },
    { cuts: [{ id: "cut-1", geometry: line([[0, 0], [2, 2]]) }] },
    { cuts: [{ id: "cut-2", geometry: line([[0, 0], [1, 1]]) }] },
  ]) assert.notEqual(geometrySplitIdentityKey({ ...base, ...change }), key);
});

test("snapshot is validated, immutable from later input mutation, and rejects stale source metadata", () => {
  const source = {
    id: "source-a",
    name: "Área QA",
    geometryType: "Polygon",
    geometryRevision: 5,
    geometry: structuredClone(polygon),
    areaM2: 12,
  };
  const cuts = [structuredClone(validCut)];
  const identityInput = {
    sourceId: source.id,
    sourceType: source.geometryType,
    sourceRevision: source.geometryRevision,
    projectId: "project-a",
    contextKey: "project:project-a:workspace:1",
    sessionGeneration: "session-one",
    cutCollectionRevision: 1,
    cuts: cuts.map(({ id, geometry }) => ({ id, geometry })),
  };
  const snapshot = createGeometrySplitSnapshot(source, cuts, identityInput);
  assert.ok(snapshot);
  assert.equal(snapshot.cut_lines.length, 1);
  assert.equal("cuts" in snapshot, false);

  source.geometry.coordinates[0][0][0] = 50;
  cuts[0].geometry.coordinates[0][0] = 50;
  assert.equal(snapshot.geometry.coordinates[0][0][0], 0);
  assert.equal(snapshot.cut_lines[0].coordinates[0][0], 0.5);

  assert.equal(createGeometrySplitSnapshot({ ...source, geometryRevision: 6 }, cuts, identityInput), null);
  assert.equal(createGeometrySplitSnapshot(source, [], identityInput), null);
});

test("accepts a MultiPolygon source without flattening its components", () => {
  const source = {
    id: "source-multi",
    name: "Área compuesta QA",
    geometryType: "MultiPolygon",
    geometryRevision: 1,
    geometry: structuredClone(multiPolygon),
  };
  const cuts = [structuredClone(validCut)];
  const identityInput = {
    sourceId: source.id,
    sourceType: source.geometryType,
    sourceRevision: source.geometryRevision,
    projectId: null,
    contextKey: "temporary:workspace:1",
    sessionGeneration: "session-one",
    cutCollectionRevision: 1,
    cuts: cuts.map(({ id, geometry }) => ({ id, geometry })),
  };
  const snapshot = createGeometrySplitSnapshot(source, cuts, identityInput);
  assert.ok(snapshot);
  assert.equal(snapshot.geometry.type, "MultiPolygon");
  assert.equal(snapshot.geometry.coordinates.length, 2);
  assert.equal(snapshot.cut_lines.length, 1);
});
