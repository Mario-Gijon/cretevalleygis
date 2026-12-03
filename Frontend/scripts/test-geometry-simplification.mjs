import assert from "node:assert/strict";
import { test } from "node:test";
import {
  geometryOperationIdentityIsCurrent,
  geometryOperationInputIsSupported,
  geometryOperationRequestIsCurrent,
  geometryOperationSelectionIsValid,
  transitionGeometryOperationSelection,
  toggleGeometryOperationArea,
} from "../src/lib/geometry-operation-selection.ts";
import {
  convertSimplificationToleranceValue,
  getSimplificationMetrics,
  MAX_SIMPLIFICATION_TOLERANCE_M,
  normalizeSimplificationTolerance,
} from "../src/lib/geometry-simplification-state.ts";

const simplifyIdentity = {
  operation: "simplify",
  areaIds: ["surface-a"],
  areaGeometryRevisions: [4],
  areaGeometryTypes: ["Polygon"],
  contextKey: "project:one:session:user-a",
  toleranceM: 1250,
};
const revisions = new Map([["surface-a", 4]]);

test("simplification requires one distinct Polygon or MultiPolygon", () => {
  assert.equal(geometryOperationSelectionIsValid("simplify", ["surface-a"]), true);
  assert.equal(geometryOperationSelectionIsValid("simplify", []), false);
  assert.equal(geometryOperationSelectionIsValid("simplify", ["surface-a", "surface-b"]), false);
  assert.equal(geometryOperationSelectionIsValid("simplify", ["surface-a", "surface-a"]), false);
  for (const type of ["Polygon", "MultiPolygon"]) {
    assert.equal(geometryOperationInputIsSupported("simplify", type), true);
  }
  for (const type of ["Point", "LineString"]) {
    assert.equal(geometryOperationInputIsSupported("simplify", type), false);
  }
});

test("switching from a multiple operation keeps selected surfaces until the user reduces them", () => {
  const selected = { selectedIds: ["surface-a", "surface-b"], mainAreaId: "", exclusionIds: [] };
  const next = transitionGeometryOperationSelection(
    "union", "simplify", selected, new Set(["surface-a", "surface-b"]),
  );
  assert.deepEqual(next.selectedIds, ["surface-a", "surface-b"]);
  assert.equal(geometryOperationSelectionIsValid("simplify", next.selectedIds), false);
  const reduced = toggleGeometryOperationArea(next.selectedIds, "surface-b");
  assert.deepEqual(reduced, ["surface-a"]);
  assert.equal(geometryOperationSelectionIsValid("simplify", reduced), true);
});

test("tolerance validation, unit conversion, and maximum are normalized in projected meters", () => {
  assert.equal(normalizeSimplificationTolerance("1250", "m"), 1250);
  assert.equal(normalizeSimplificationTolerance("1.25", "km"), 1250);
  assert.equal(normalizeSimplificationTolerance("50", "km"), MAX_SIMPLIFICATION_TOLERANCE_M);
  assert.equal(normalizeSimplificationTolerance("50.001", "km"), null);
  for (const value of ["", "0", "-1", "NaN", "Infinity", "text"]) {
    assert.equal(normalizeSimplificationTolerance(value, "m"), null);
  }
  const km = convertSimplificationToleranceValue("1250", "m", "km");
  assert.equal(km, "1.25");
  assert.equal(normalizeSimplificationTolerance(km, "km"), 1250);
  assert.equal(convertSimplificationToleranceValue(km, "km", "m"), "1250");
});

test("vertex and area metrics distinguish simplification from surface variation", () => {
  const reduced = getSimplificationMetrics(101, 41, 1000, 980);
  assert.deepEqual(reduced, {
    inputVertices: 101,
    resultVertices: 41,
    removedVertices: 60,
    reductionPercent: 60 / 101 * 100,
    areaDelta: -20,
    areaDeltaPercent: -2,
  });
  assert.equal(getSimplificationMetrics(101, 101, 1000, 1020)?.removedVertices, 0);
  assert.equal(getSimplificationMetrics(101, 41, 1000, 1020)?.areaDelta, 20);
  assert.equal(getSimplificationMetrics(101, 102, 1000, 1020), null);
});

test("preview identity changes with tolerance, operation, operand, edit, context, and cancellation", () => {
  assert.equal(geometryOperationIdentityIsCurrent(simplifyIdentity, { ...simplifyIdentity }, revisions), true);
  for (const change of [
    { toleranceM: 1500 },
    { operation: "union" },
    { areaIds: ["surface-b"] },
    { contextKey: "project:two:session:user-a" },
  ]) {
    assert.equal(geometryOperationIdentityIsCurrent(simplifyIdentity, { ...simplifyIdentity, ...change }, revisions), false);
  }
  assert.equal(geometryOperationIdentityIsCurrent(simplifyIdentity, { ...simplifyIdentity, toleranceM: undefined }, revisions), false);
  assert.equal(geometryOperationIdentityIsCurrent(simplifyIdentity, simplifyIdentity, new Map([["surface-a", 5]])), false);
  assert.equal(geometryOperationIdentityIsCurrent(simplifyIdentity, simplifyIdentity, new Map()), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, simplifyIdentity, simplifyIdentity, revisions), true);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, false, simplifyIdentity, { ...simplifyIdentity, toleranceM: 2000 }, revisions), false);
  assert.equal(geometryOperationRequestIsCurrent(4, 5, false, simplifyIdentity, simplifyIdentity, revisions), false);
  assert.equal(geometryOperationRequestIsCurrent(5, 5, true, simplifyIdentity, simplifyIdentity, revisions), false);
});
