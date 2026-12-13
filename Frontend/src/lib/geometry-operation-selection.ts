import { isSurfaceGeometryType, type DrawingGeometryType } from "./geometry-types.ts";

export const MAX_GEOMETRY_OPERATION_AREAS = 20;

export function limitGeometryOperationSelection(selectedIds: readonly string[], maximum = MAX_GEOMETRY_OPERATION_AREAS) {
  const uniqueIds = [...new Set(selectedIds)];
  const limit = Math.max(0, Math.min(MAX_GEOMETRY_OPERATION_AREAS, Math.floor(maximum)));
  const includedIds = uniqueIds.slice(0, limit);
  return { selectedIds: includedIds, omittedCount: uniqueIds.length - includedIds.length };
}

export type GeometryOperationName = "union" | "intersection" | "difference" | "symmetric_difference" | "convex_hull" | "simplify";

export type GeometryOperationIdentity = {
  operation: GeometryOperationName;
  areaIds: string[];
  areaGeometryRevisions: number[];
  areaGeometryTypes: DrawingGeometryType[];
  contextKey: string;
  toleranceM?: number;
};

export type GeometryOperationSelectionState = {
  selectedIds: string[];
  mainAreaId: string;
  exclusionIds: string[];
};

export function geometryOperationSelectionIsValid(operation: GeometryOperationName, areaIds: string[]): boolean {
  return new Set(areaIds).size === areaIds.length
    && areaIds.length >= (operation === "convex_hull" || operation === "simplify" ? 1 : 2)
    && areaIds.length <= MAX_GEOMETRY_OPERATION_AREAS
    && (operation !== "simplify" || areaIds.length === 1)
    && (operation !== "symmetric_difference" || areaIds.length === 2);
}

export function geometryOperationInputIsSupported(
  operation: GeometryOperationName,
  geometryType: DrawingGeometryType,
): boolean {
  return operation === "convex_hull" || isSurfaceGeometryType(geometryType);
}

export function geometryOperationSelectionCanPreviewImmediately(
  operation: GeometryOperationName,
  selectedIds: string[],
  geometryTypes: DrawingGeometryType[],
): boolean {
  return geometryTypes.length === selectedIds.length
    && geometryOperationSelectionIsValid(operation, selectedIds)
    && geometryTypes.every((geometryType) => geometryOperationInputIsSupported(operation, geometryType));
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

export function normalizeGeometryOperationSelectionState(
  state: GeometryOperationSelectionState,
  availableIds: ReadonlySet<string>,
): GeometryOperationSelectionState {
  const mainAreaId = availableIds.has(state.mainAreaId) ? state.mainAreaId : "";
  return {
    selectedIds: normalizeGeometryOperationSelection(state.selectedIds, availableIds),
    mainAreaId,
    exclusionIds: normalizeGeometryOperationSelection(state.exclusionIds, availableIds, 19)
      .filter((id) => id !== mainAreaId),
  };
}

export function transitionGeometryOperationSelection(
  currentOperation: GeometryOperationName,
  nextOperation: GeometryOperationName,
  state: GeometryOperationSelectionState,
  availableIds: ReadonlySet<string>,
): GeometryOperationSelectionState {
  const normalized = normalizeGeometryOperationSelectionState(state, availableIds);
  if (currentOperation === nextOperation) return normalized;

  if (currentOperation === "difference" && nextOperation !== "difference") {
    return {
      ...normalized,
      selectedIds: [
        ...(normalized.mainAreaId ? [normalized.mainAreaId] : []),
        ...normalized.exclusionIds,
      ].slice(0, 20),
    };
  }

  if (nextOperation === "difference" && currentOperation !== "difference") {
    return {
      ...normalized,
      mainAreaId: normalized.selectedIds[0] ?? "",
      exclusionIds: normalized.selectedIds.slice(1, 20),
    };
  }

  // Keep the full selection when entering symmetric difference so the user can
  // explicitly reduce it to two instead of silently losing operands.
  return normalized;
}

export function geometryOperationIdentityIsCurrent(
  identity: GeometryOperationIdentity,
  expected: GeometryOperationIdentity,
  currentRevisions: ReadonlyMap<string, number>,
): boolean {
  if (
    identity.operation !== expected.operation
    || identity.contextKey !== expected.contextKey
    || identity.toleranceM !== expected.toleranceM
    || identity.areaIds.length !== expected.areaIds.length
    || identity.areaGeometryRevisions.length !== expected.areaGeometryRevisions.length
    || identity.areaGeometryTypes.length !== expected.areaGeometryTypes.length
  ) return false;
  if (identity.operation === "simplify" && (!Number.isFinite(identity.toleranceM) || (identity.toleranceM ?? 0) <= 0)) return false;
  for (let index = 0; index < identity.areaIds.length; index += 1) {
    const id = identity.areaIds[index];
    if (
      id !== expected.areaIds[index]
      || identity.areaGeometryRevisions[index] !== expected.areaGeometryRevisions[index]
      || identity.areaGeometryTypes[index] !== expected.areaGeometryTypes[index]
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
