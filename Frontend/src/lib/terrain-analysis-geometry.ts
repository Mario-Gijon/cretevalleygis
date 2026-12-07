import type { GeoJSONDrawingGeometry, GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import type { TerrainAnalysisGeometry, TerrainAnalysisResultResponse } from "@/lib/terrain-analysis";

export type PersistedTerrainGeometryIdentity = {
  canonicalGeometry: GeoJSONDrawingGeometry;
  eligible: boolean;
  geometryChangesPending: boolean;
};

export const PERSISTED_TERRAIN_GEOMETRY_MISMATCH = "persisted_geometry_mismatch";
export const PERSISTED_TERRAIN_GEOMETRY_MISMATCH_MESSAGE =
  "El análisis se calculó sobre una geometría distinta de la revisión guardada. Recalcula el análisis para usar la geometría guardada; volver a intentar el guardado de este resultado volverá a fallar.";

export function terrainRequestGeometry(
  localGeometry: GeoJSONSurfaceGeometry | undefined,
  persisted?: PersistedTerrainGeometryIdentity | null,
): GeoJSONSurfaceGeometry | undefined {
  const canonical = persisted?.canonicalGeometry;
  if (persisted?.eligible && !persisted.geometryChangesPending
    && canonical && (canonical.type === "Polygon" || canonical.type === "MultiPolygon")) {
    return canonical;
  }
  return localGeometry;
}

export function terrainGeometriesExactlyEqual(
  left: TerrainAnalysisGeometry | GeoJSONSurfaceGeometry | undefined,
  right: TerrainAnalysisGeometry | GeoJSONSurfaceGeometry | undefined,
): boolean {
  if (!left || !right || left.type !== right.type) return false;
  const equalValue = (a: unknown, b: unknown): boolean => {
    if (typeof a === "number" && typeof b === "number") return a === b;
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((value, index) => equalValue(value, b[index]));
    }
    return a === b;
  };
  return equalValue(left.coordinates, right.coordinates);
}

export function terrainResultMatchesGeometry(
  result: TerrainAnalysisResultResponse | undefined,
  geometry: TerrainAnalysisGeometry | undefined,
): boolean {
  return terrainGeometriesExactlyEqual(result?.geometry, geometry);
}

export function isPersistedTerrainGeometryMismatch(status: number | null, message: string): boolean {
  return status === 409
    && /the exact coordinate structure does not match the stored geometry revision/i.test(message);
}
