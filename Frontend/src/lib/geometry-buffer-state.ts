import type { DrawingGeometryType } from "@/lib/geometry-types";

export type BufferDirection = "outward" | "inward";

export type GeometryBufferIdentity = {
  sourceId: string;
  geometryRevision: number;
  inputGeometryType: DrawingGeometryType;
  direction: BufferDirection;
  distanceMeters: number;
  contextKey: string;
};

export type GeometryBufferElementIdentity = Pick<GeometryBufferIdentity, "sourceId" | "geometryRevision" | "inputGeometryType">;

export type GeometryBufferResultShape = {
  resultStatus?: string;
  geometry: { type?: string } | null | undefined;
  resultGeometryType?: string | null;
};

function isSurfaceGeometryType(type: string): type is "Polygon" | "MultiPolygon" {
  return type === "Polygon" || type === "MultiPolygon";
}

export function geometryBufferIdentityMatches(
  first: GeometryBufferIdentity | null | undefined,
  second: GeometryBufferIdentity | null | undefined,
): boolean {
  return Boolean(first && second
    && first.sourceId === second.sourceId
    && first.geometryRevision === second.geometryRevision
    && first.inputGeometryType === second.inputGeometryType
    && first.direction === second.direction
    && first.distanceMeters === second.distanceMeters
    && first.contextKey === second.contextKey);
}

export function geometryBufferIdentityIsCurrent(
  identity: GeometryBufferIdentity,
  currentIdentity: GeometryBufferIdentity | null | undefined,
  currentElement: GeometryBufferElementIdentity | null | undefined,
  currentContextKey: string,
): boolean {
  return geometryBufferIdentityMatches(identity, currentIdentity)
    && identity.contextKey === currentContextKey
    && currentElement?.sourceId === identity.sourceId
    && currentElement.geometryRevision === identity.geometryRevision
    && currentElement.inputGeometryType === identity.inputGeometryType;
}

export function geometryBufferRequestIsCurrent(
  requestToken: number,
  currentToken: number,
  aborted: boolean,
  identity: GeometryBufferIdentity,
  currentIdentity: GeometryBufferIdentity | null | undefined,
  currentElement: GeometryBufferElementIdentity | null | undefined,
  currentContextKey: string,
): boolean {
  return !aborted && requestToken === currentToken
    && geometryBufferIdentityIsCurrent(identity, currentIdentity, currentElement, currentContextKey);
}

export function geometryBufferDirectionIsSupported(
  geometryType: DrawingGeometryType,
  direction: BufferDirection,
): boolean {
  return direction === "outward" || isSurfaceGeometryType(geometryType);
}

export function geometryBufferResultState(result: GeometryBufferResultShape): "success" | "empty" | "invalid" {
  if (result.resultStatus === "empty") {
    return result.geometry == null && result.resultGeometryType == null ? "empty" : "invalid";
  }
  if (result.resultStatus !== undefined && result.resultStatus !== "success") return "invalid";
  const geometryType = result.geometry?.type;
  return geometryType && isSurfaceGeometryType(geometryType) && geometryType === result.resultGeometryType
    ? "success"
    : "invalid";
}
