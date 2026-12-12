import {
  GEOGRAPHIC_OVERLAYS,
  type CartographicLayerId,
  type GeographicOverlayId,
} from "./cartographic-layers.ts";

const GEOGRAPHIC_LAYER_IDS = new Set<CartographicLayerId>(
  (Object.keys(GEOGRAPHIC_OVERLAYS) as GeographicOverlayId[]).map((id) => `geographic:${id}` as CartographicLayerId),
);

/**
 * Returns a contiguous, fully opaque run of visible geographic layers that can
 * be rendered by one WMS request without changing their cartographic order.
 */
export function compositableGeographicOverlayRun(
  visibleOrder: readonly CartographicLayerId[],
  opacities: Readonly<Record<GeographicOverlayId, number>>,
): GeographicOverlayId[] | null {
  const overlayIndices = visibleOrder.flatMap((id, index) => GEOGRAPHIC_LAYER_IDS.has(id) ? [index] : []);
  if (overlayIndices.length < 2) return null;

  const first = overlayIndices[0];
  const last = overlayIndices.at(-1);
  if (first === undefined || last === undefined) return null;

  const run = visibleOrder.slice(first, last + 1);
  if (run.some((id) => !GEOGRAPHIC_LAYER_IDS.has(id))) return null;

  const overlayIds = run.map((id) => id.slice("geographic:".length) as GeographicOverlayId);
  if (overlayIds.some((id) => opacities[id] !== 100)) return null;
  return overlayIds;
}

export function geographicOverlayWmsLayers(ids: readonly GeographicOverlayId[]): string {
  // OpenLayers gives the first user layer the highest z-index, while QGIS WMS
  // paints LAYERS from first (bottom) to last (top). Reverse the group order,
  // retaining the scale-variant order inside each group.
  return [...ids].reverse().flatMap((id) => GEOGRAPHIC_OVERLAYS[id].layers).join(",");
}

export function isCurrentGeographicOverlayRequest(
  requestedOverlayIds: readonly GeographicOverlayId[] | undefined,
  requestViewRevision: number | undefined,
  currentOverlayIds: readonly GeographicOverlayId[],
  currentViewRevision: number,
): boolean {
  return requestViewRevision === currentViewRevision
    && requestedOverlayIds?.length === currentOverlayIds.length
    && requestedOverlayIds.every((id, index) => id === currentOverlayIds[index]);
}
