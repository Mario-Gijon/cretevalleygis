import assert from "node:assert/strict";
import { test } from "node:test";
import { asDraftGeometry, draftGeometryKey, toggleDraftGeometry } from "../src/lib/issue-selection.ts";

test("preserves order and distinguishes homonymous alternatives across projects", () => {
  const shape = { type: "Point", coordinates: [24.7, 35.1] };
  const initial = asDraftGeometry({ id: "geometry-a", project_id: "one", name: "Same name", version: "original", geometry: shape });
  const second = asDraftGeometry({ id: "geometry-b", project_id: "two", name: "Same name", version: "original", geometry: shape });
  const selection = toggleDraftGeometry(toggleDraftGeometry([], initial), second);
  assert.deepEqual(selection, [initial, second]);
  assert.deepEqual(toggleDraftGeometry(selection, { ...initial, version: "changed" }), [second]);
  assert.equal(draftGeometryKey(second), "two:geometry-b");
  assert.deepEqual(initial, { projectId: "one", geometryId: "geometry-a", name: "Same name", version: "original", type: "Point" });
});
