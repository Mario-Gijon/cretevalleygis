import assert from "node:assert/strict";
import { test } from "node:test";
import {
  differenceAreaIds,
  geometryOperationIdentityIsCurrent,
  geometryOperationInputIsSupported,
  geometryOperationRequestIsCurrent,
  geometryOperationResultState,
  geometryOperationSelectionCanPreviewImmediately,
  geometryOperationSelectionIsValid,
  limitGeometryOperationSelection,
  normalizeGeometryOperationSelectionState,
  normalizeGeometryOperationSelection,
  transitionGeometryOperationSelection,
  toggleGeometryOperationArea,
} from "../src/lib/geometry-operation-selection.ts";
import { invalidateGeometryOperationRequest } from "../src/lib/geometry-operation-request.ts";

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
  assert.equal(geometryOperationSelectionIsValid("convex_hull", ["point-a"]), true);
  assert.equal(geometryOperationSelectionIsValid("convex_hull", Array.from({ length: 20 }, (_, index) => `input-${index}`)), true);
  assert.equal(geometryOperationSelectionIsValid("convex_hull", Array.from({ length: 21 }, (_, index) => `input-${index}`)), false);
  assert.equal(geometryOperationSelectionIsValid("convex_hull", []), false);
  assert.deepEqual(normalizeGeometryOperationSelection(["a", "missing", "a", "b"], new Set(["a", "b"])), ["a", "b"]);
});

test("caps initial operation selections without hiding the omitted count", () => {
  const selection = limitGeometryOperationSelection([
    ...Array.from({ length: 20 }, (_, index) => `area-${index}`),
    "area-20", "area-20",
  ]);
  assert.equal(selection.selectedIds.length, 20);
  assert.equal(selection.selectedIds[0], "area-0");
  assert.equal(selection.selectedIds.at(-1), "area-19");
  assert.equal(selection.omittedCount, 1, "duplicate IDs do not inflate the omitted count");
});

test("only convex hull accepts points and lines; existing overlays remain surface-only", () => {
  for (const type of ["Point", "LineString", "Polygon", "MultiPolygon"]) {
    assert.equal(geometryOperationInputIsSupported("convex_hull", type), true);
  }
  for (const operation of ["union", "intersection", "difference", "symmetric_difference"]) {
    assert.equal(geometryOperationInputIsSupported(operation, "Point"), false);
    assert.equal(geometryOperationInputIsSupported(operation, "LineString"), false);
    assert.equal(geometryOperationInputIsSupported(operation, "Polygon"), true);
    assert.equal(geometryOperationInputIsSupported(operation, "MultiPolygon"), true);
  }
});

test("prevents direct preview when an initial mixed selection contains incompatible geometry", () => {
  const selectedIds = ["area-a", "point-a", "area-b"];
  assert.equal(geometryOperationSelectionCanPreviewImmediately("union", selectedIds, ["Polygon", "Point", "MultiPolygon"]), false);
  assert.equal(geometryOperationSelectionCanPreviewImmediately("intersection", selectedIds, ["Polygon", "Point", "MultiPolygon"]), false);
  assert.equal(geometryOperationSelectionCanPreviewImmediately("union", ["area-a", "area-b"], ["Polygon", "MultiPolygon"]), true);
  assert.equal(geometryOperationSelectionCanPreviewImmediately("convex_hull", selectedIds, ["Polygon", "Point", "MultiPolygon"]), true);
});

test("keeps difference principal first and excludes it from exclusions", () => {
  assert.deepEqual(differenceAreaIds("main", ["main", "cut-a", "cut-a", "cut-b"]), ["main", "cut-a", "cut-b"]);
});

test("clears a deleted principal and prunes deleted or duplicate selections", () => {
  const state = normalizeGeometryOperationSelectionState({
    selectedIds: ["area-a", "deleted-main", "area-b", "area-a"],
    mainAreaId: "deleted-main",
    exclusionIds: ["cut-a", "deleted-cut", "cut-a", "area-b"],
  }, new Set(["area-a", "area-b", "cut-a"]));

  assert.deepEqual(state, {
    selectedIds: ["area-a", "area-b"],
    mainAreaId: "",
    exclusionIds: ["cut-a", "area-b"],
  });
  assert.deepEqual(differenceAreaIds(state.mainAreaId, state.exclusionIds), []);
  assert.equal(geometryOperationSelectionIsValid("difference", differenceAreaIds(state.mainAreaId, state.exclusionIds)), false);
});

test("deleting selected areas frees capacity without resurrecting stale IDs", () => {
  const selectedIds = Array.from({ length: 20 }, (_, index) => `area-${index}`);
  const availableAfterDelete = new Set(selectedIds.filter((id) => id !== "area-7"));
  const state = normalizeGeometryOperationSelectionState({ selectedIds, mainAreaId: "", exclusionIds: [] }, availableAfterDelete);
  assert.equal(state.selectedIds.length, 19);

  const afterAdding = toggleGeometryOperationArea(state.selectedIds, "area-new");
  assert.equal(afterAdding.length, 20);
  const afterRestore = normalizeGeometryOperationSelectionState({ ...state, selectedIds: afterAdding }, new Set([...availableAfterDelete, "area-7", "area-new"]));
  assert.equal(afterRestore.selectedIds.length, 20);
  assert.equal(afterRestore.selectedIds.includes("area-7"), false);
  assert.equal(afterRestore.selectedIds.at(-1), "area-new");
});

test("changing the principal removes it from exclusions and transitions preserve valid cardinality", () => {
  const available = new Set(["main-a", "main-b", "cut-a", "cut-b"]);
  const changedPrincipal = normalizeGeometryOperationSelectionState({
    selectedIds: ["main-a", "main-b", "cut-a"],
    mainAreaId: "main-b",
    exclusionIds: ["main-b", "cut-a", "cut-a", "missing"],
  }, available);
  assert.deepEqual(changedPrincipal.exclusionIds, ["cut-a"]);

  const multiSelection = { ...changedPrincipal, selectedIds: ["main-a", "main-b", "cut-a"], mainAreaId: "", exclusionIds: [] };
  const symmetric = transitionGeometryOperationSelection("union", "symmetric_difference", multiSelection, available);
  assert.deepEqual(symmetric.selectedIds, ["main-a", "main-b", "cut-a"]);
  assert.equal(geometryOperationSelectionIsValid("symmetric_difference", symmetric.selectedIds), false);
  const reduced = toggleGeometryOperationArea(symmetric.selectedIds, "cut-a");
  assert.equal(geometryOperationSelectionIsValid("symmetric_difference", reduced), true);

  const difference = transitionGeometryOperationSelection("symmetric_difference", "difference", { ...symmetric, selectedIds: reduced }, available);
  assert.equal(difference.mainAreaId, "main-a");
  assert.deepEqual(difference.exclusionIds, ["main-b"]);
  assert.deepEqual(transitionGeometryOperationSelection("difference", "intersection", difference, available).selectedIds, ["main-a", "main-b"]);

  const withoutPrincipal = transitionGeometryOperationSelection("difference", "union", {
    selectedIds: ["deleted-main", "main-a"],
    mainAreaId: "deleted-main",
    exclusionIds: ["main-b", "cut-a"],
  }, available);
  assert.deepEqual(withoutPrincipal.selectedIds, ["main-b", "cut-a"]);

  const mixed = { selectedIds: ["point-a", "area-a", "line-a", "area-b"], mainAreaId: "", exclusionIds: [] };
  const surfaceOnly = transitionGeometryOperationSelection("convex_hull", "intersection", mixed, new Set(["area-a", "area-b"]));
  assert.deepEqual(surfaceOnly.selectedIds, ["area-a", "area-b"]);
  const backToHull = transitionGeometryOperationSelection("intersection", "convex_hull", surfaceOnly, new Set(["point-a", "line-a", "area-a", "area-b"]));
  assert.deepEqual(backToHull.selectedIds, ["area-a", "area-b"]);
});

test("invalidates an identity on operation, order, revision, deletion, or context change", () => {
  const identity = {
    operation: "difference",
    areaIds: ["main", "cut-a", "cut-b"],
    areaGeometryRevisions: [4, 2, 8],
    areaGeometryTypes: ["Polygon", "MultiPolygon", "Polygon"],
    contextKey: "project:one",
  };
  const revisions = new Map([["main", 4], ["cut-a", 2], ["cut-b", 8]]);
  assert.equal(geometryOperationIdentityIsCurrent(identity, structuredClone(identity), revisions), true);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, operation: "union" }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, areaIds: ["main", "cut-b", "cut-a"] }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, areaGeometryTypes: ["Polygon", "Polygon", "Polygon"] }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, { ...identity, contextKey: "project:two" }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, identity, new Map([["main", 5], ["cut-a", 2], ["cut-b", 8]])), false);
  assert.equal(geometryOperationIdentityIsCurrent(identity, identity, new Map([["main", 4], ["cut-a", 2]])), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, identity, identity, new Map([["main", 4], ["cut-a", 2]])), false);
});

test("drops cancelled and late requests and accepts only a current confirmation", () => {
  const identity = { operation: "union", areaIds: ["a", "b"], areaGeometryRevisions: [1, 1], areaGeometryTypes: ["Polygon", "MultiPolygon"], contextKey: "temporary:3" };
  const revisions = new Map([["a", 1], ["b", 1]]);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, identity, structuredClone(identity), revisions), true);
  assert.equal(geometryOperationRequestIsCurrent(4, 5, false, identity, identity, revisions), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, true, identity, identity, revisions), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, identity, { ...identity, contextKey: "temporary:4" }, revisions), false);
});

test("an invalid new selection aborts the active overlay request and advances its token", () => {
  const identity = { operation: "union", areaIds: ["a", "b"], areaGeometryRevisions: [1, 1], areaGeometryTypes: ["Polygon", "Polygon"], contextKey: "project:one" };
  const revisions = new Map([["a", 1], ["b", 1]]);
  const requestTokenRef = { current: 12 };
  const controller = new AbortController();
  const activeControllerRef = { current: controller };

  assert.equal(geometryOperationRequestIsCurrent(12, requestTokenRef.current, false, identity, identity, revisions), true);
  invalidateGeometryOperationRequest(requestTokenRef, activeControllerRef);
  assert.equal(controller.signal.aborted, true);
  assert.equal(activeControllerRef.current, null);
  assert.equal(requestTokenRef.current, 13);
  assert.equal(geometryOperationRequestIsCurrent(12, requestTokenRef.current, controller.signal.aborted, identity, identity, revisions), false);
});

test("distinguishes empty, valid surface, and invalid API results", () => {
  assert.equal(geometryOperationResultState("empty", null, null), "empty");
  assert.equal(geometryOperationResultState("success", { type: "MultiPolygon" }, "MultiPolygon"), "success");
  assert.equal(geometryOperationResultState("success", { type: "GeometryCollection" }, "GeometryCollection"), "invalid");
  assert.equal(geometryOperationResultState("success", null, null), "invalid");
});
