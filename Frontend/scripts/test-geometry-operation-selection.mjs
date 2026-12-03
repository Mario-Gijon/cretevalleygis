import assert from "node:assert/strict";
import { test } from "node:test";
import {
  differenceAreaIds,
  geometryOperationIdentityIsCurrent,
  geometryOperationRequestIsCurrent,
  geometryOperationResultState,
  geometryOperationSelectionIsValid,
  normalizeGeometryOperationSelection,
  toggleGeometryOperationArea,
} from "../src/lib/geometry-operation-selection.ts";

test("supports bounded multi-area selection without duplicate IDs", () => {
  let selected = toggleGeometryOperationArea([], "area-a");
  selected = toggleGeometryOperationArea(selected, "area-b");
  selected = toggleGeometryOperationArea(selected, "area-b");
  assert.deepEqual(selected, ["area-a"]);
  for (let index = 0; index < 25; index += 1) selected = toggleGeometryOperationArea(selected, `area-${index}`);
  assert.equal(selected.length, 20);
  assert.equal(new Set(selected).size, selected.length);
  assert.equal(geometryOperationSelectionIsValid("union", selected), true);
  assert.equal(geometryOperationSelectionIsValid("intersection", ["a"]), false);
  assert.equal(geometryOperationSelectionIsValid("symmetric_difference", ["a", "b"]), true);
  assert.equal(geometryOperationSelectionIsValid("symmetric_difference", ["a", "b", "c"]), false);
  assert.deepEqual(normalizeGeometryOperationSelection(["a", "missing", "a", "b"], new Set(["a", "b"])), ["a", "b"]);
});

test("keeps difference principal first and excludes it from exclusions", () => {
  assert.deepEqual(differenceAreaIds("main", ["main", "cut-a", "cut-a", "cut-b"]), ["main", "cut-a", "cut-b"]);
});

test("invalidates an identity on operation, order, revision, deletion, or context change", () => {
  const identity = {
    operation: "difference",
    areaIds: ["main", "cut-a", "cut-b"],
    areaGeometryRevisions: [4, 2, 8],
    contextKey: "project:one",
  };
  const revisions = new Map([["main", 4], ["cut-a", 2], ["cut-b", 8]]);
  assert.equal(geometryOperationIdentityIsCurrent(identity, structuredClone(identity), revisions), true);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, operation: "union" }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, areaIds: ["main", "cut-b", "cut-a"] }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, contextKey: "project:two" }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, identity, new Map([["main", 5], ["cut-a", 2], ["cut-b", 8]])), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, identity, new Map([["main", 4], ["cut-a", 2]])), false);
});

test("drops cancelled and late requests and accepts only a current confirmation", () => {
  const identity = { operation: "union", areaIds: ["a", "b"], areaGeometryRevisions: [1, 1], contextKey: "temporary:3" };
  const revisions = new Map([["a", 1], ["b", 1]]);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, identity, structuredClone(identity), revisions), true);
  assert.equal(geometryOperationRequestIsCurrent(4, 5, false, identity, identity, revisions), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, true, identity, identity, revisions), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, identity, { ...identity, contextKey: "temporary:4" }, revisions), false);
});

test("distinguishes empty, valid surface, and invalid API results", () => {
  assert.equal(geometryOperationResultState("empty", null, null), "empty");
  assert.equal(geometryOperationResultState("success", { type: "MultiPolygon" }, "MultiPolygon"), "success");
  assert.equal(geometryOperationResultState("success", { type: "GeometryCollection" }, "GeometryCollection"), "invalid");
  assert.equal(geometryOperationResultState("success", null, null), "invalid");
});
