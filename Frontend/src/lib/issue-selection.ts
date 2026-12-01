import type { DraftGeometry } from "./issue-drafts-api.ts";
import type { StoredGeometry } from "./projects-api.ts";

export function draftGeometryKey(geometry: Pick<DraftGeometry, "projectId" | "geometryId">): string {
  return `${geometry.projectId}:${geometry.geometryId}`;
}

export function asDraftGeometry(geometry: StoredGeometry): DraftGeometry {
  return {
    projectId: geometry.project_id,
    geometryId: geometry.id,
    version: geometry.version,
    name: geometry.name,
    type: geometry.geometry.type,
  };
}

export function toggleDraftGeometry(selection: DraftGeometry[], geometry: DraftGeometry): DraftGeometry[] {
  const identity = draftGeometryKey(geometry);
  return selection.some((item) => draftGeometryKey(item) === identity)
    ? selection.filter((item) => draftGeometryKey(item) !== identity)
    : [...selection, geometry];
}
