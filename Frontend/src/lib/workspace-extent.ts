import type { GeoJSONDrawingGeometry } from "@/lib/geometry-types";

export type WorkspaceFitResult =
  | { kind: "empty" }
  | { kind: "antimeridian" }
  | { kind: "global" }
  | { kind: "unsupported-latitude" }
  | { kind: "ok"; extent: [number, number, number, number] };

const WEB_MERCATOR_MAX_LATITUDE = 85.0511287798066;

/** Return a safe WGS84 bbox for a collection of geometries, refusing ambiguous world-spanning fits. */
export function workspaceFitExtent(geometries: GeoJSONDrawingGeometry[]): WorkspaceFitResult {
  if (!geometries.length) return { kind: "empty" };
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  let unsupportedLatitude = false;
  let crossesAntimeridian = false;

  const visit = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    const isPosition = value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number";
    if (isPosition) {
      const longitude = value[0] as number;
      const latitude = value[1] as number;
      west = Math.min(west, longitude);
      east = Math.max(east, longitude);
      south = Math.min(south, latitude);
      north = Math.max(north, latitude);
      if (Math.abs(latitude) > WEB_MERCATOR_MAX_LATITUDE) unsupportedLatitude = true;
      return;
    }
    const positions = value.filter((item): item is number[] => Array.isArray(item)
      && item.length >= 2 && typeof item[0] === "number" && typeof item[1] === "number");
    for (let index = 1; index < positions.length; index += 1) {
      if (Math.abs((positions[index][0] as number) - (positions[index - 1][0] as number)) > 180) {
        crossesAntimeridian = true;
      }
    }
    for (const item of value) visit(item);
  };

  for (const geometry of geometries) visit(geometry.coordinates);
  if (!Number.isFinite(west) || !Number.isFinite(south)) return { kind: "empty" };
  if (unsupportedLatitude) return { kind: "unsupported-latitude" };
  if (crossesAntimeridian) return { kind: "antimeridian" };
  if (east - west >= 180) return { kind: "global" };
  return { kind: "ok", extent: [west, south, east, north] };
}
