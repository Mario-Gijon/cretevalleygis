export const MAX_GEOMETRY_OPERATION_AREAS = 20;

export type GeometryOperationName = "union" | "intersection" | "difference" | "symmetric_difference";

export type GeometryOperationIdentity = {
  operation: GeometryOperationName;
  areaIds: string[];
  areaGeometryRevisions: number[];
  contextKey: string;
};

export function geometryOperationSelectionIsValid(operation: GeometryOperationName, areaIds: string[]): boolean {
  return new Set(areaIds).size === areaIds.length
    && areaIds.length >= 2
    && areaIds.length <= MAX_GEOMETRY_OPERATION_AREAS
    && (operation !== "symmetric_difference" || areaIds.length === 2);
}

export function toggleGeometryOperationArea(
  selectedIds: string[],
  areaId: string,
  maximum = MAX_GEOMETRY_OPERATION_AREAS,
): string[] {
  if (!areaId) return selectedIds;
  if (selectedIds.includes(areaId)) return selectedIds.filter((id) => id !== areaId);
  if (selectedIds.length >= maximum) return selectedIds;
  return [...selectedIds, areaId];
}

export function normalizeGeometryOperationSelection(
  selectedIds: string[],
  availableIds: ReadonlySet<string>,
  maximum = MAX_GEOMETRY_OPERATION_AREAS,
): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const id of selectedIds) {
    if (!id || seen.has(id) || !availableIds.has(id)) continue;
    seen.add(id);
    normalized.push(id);
    if (normalized.length >= maximum) break;
  }
  return normalized;
}

export function differenceAreaIds(mainAreaId: string, exclusionIds: string[]): string[] {
  if (!mainAreaId) return [];
  const seen = new Set<string>([mainAreaId]);
  const exclusions = exclusionIds.filter((id) => {
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  return [mainAreaId, ...exclusions];
}

export function geometryOperationIdentityIsCurrent(
  identity: GeometryOperationIdentity,
  expected: GeometryOperationIdentity,
  currentRevisions: ReadonlyMap<string, number>,
): boolean {
  if (
    identity.operation !== expected.operation
    || identity.contextKey !== expected.contextKey
    || identity.areaIds.length !== expected.areaIds.length
    || identity.areaGeometryRevisions.length !== expected.areaGeometryRevisions.length
  ) return false;
  for (let index = 0; index < identity.areaIds.length; index += 1) {
    const id = identity.areaIds[index];
    if (
      id !== expected.areaIds[index]
      || identity.areaGeometryRevisions[index] !== expected.areaGeometryRevisions[index]
      || currentRevisions.get(id) !== identity.areaGeometryRevisions[index]
    ) return false;
  }
  return true;
}

export function geometryOperationRequestIsCurrent(
  requestToken: number,
  currentToken: number,
  aborted: boolean,
  identity: GeometryOperationIdentity,
  expected: GeometryOperationIdentity,
  currentRevisions: ReadonlyMap<string, number>,
): boolean {
  return requestToken === currentToken
    && !aborted
    && geometryOperationIdentityIsCurrent(identity, expected, currentRevisions);
}

export function geometryOperationResultState(
  resultStatus: "success" | "empty" | undefined,
  geometry: { type?: string } | null | undefined,
  resultGeometryType: string | null | undefined,
): "success" | "empty" | "invalid" {
  if (resultStatus === "empty" && geometry === null && !resultGeometryType) return "empty";
  if (
    resultStatus === "success"
    && geometry
    && (geometry.type === "Polygon" || geometry.type === "MultiPolygon")
    && resultGeometryType === geometry.type
  ) return "success";
  return "invalid";
}
