import { DEFAULT_TOPOGRAPHIC_OPACITY, DEFAULT_TOPOGRAPHIC_VISIBILITY, type TopographicLayerId, type TopographicOpacity, type TopographicVisibility } from "./topographic-layers.ts";
import type { CartographicLayerId } from "./cartographic-layers.ts";

const LEGACY_THEMES = ["natural", "elevation", "hillshade", "slope", "aspect"] as const;
type LegacyTheme = (typeof LEGACY_THEMES)[number];

export function normalizeIsolatedTopographicPreferences(
  visibility: unknown,
  opacities: unknown,
  legacyTheme: unknown,
): { visibility: TopographicVisibility; opacities: TopographicOpacity } {
  const savedVisibility = visibility && typeof visibility === "object" ? visibility as Partial<Record<TopographicLayerId, unknown>> : null;
  const savedOpacities = opacities && typeof opacities === "object" ? opacities as Partial<Record<TopographicLayerId, unknown>> : null;
  const legacy = LEGACY_THEMES.includes(legacyTheme as LegacyTheme) ? legacyTheme as LegacyTheme : "natural";
  const migrated: TopographicVisibility = {
    elevation: legacy === "elevation",
    hillshade: legacy === "hillshade",
    slope: legacy === "slope",
    aspect: legacy === "aspect",
  };
  const ids = Object.keys(DEFAULT_TOPOGRAPHIC_VISIBILITY) as TopographicLayerId[];
  const normalizedVisibility = Object.fromEntries(ids.map((id) => [
    id,
    typeof savedVisibility?.[id] === "boolean" ? savedVisibility[id] : migrated[id],
  ])) as TopographicVisibility;
  const normalizedOpacities = Object.fromEntries(ids.map((id) => {
    const value = savedOpacities?.[id];
    return [id, typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100
      ? value : DEFAULT_TOPOGRAPHIC_OPACITY[id]];
  })) as TopographicOpacity;
  return { visibility: normalizedVisibility, opacities: normalizedOpacities };
}

export function cartographicLayerRenderOrder(order: readonly CartographicLayerId[], id: CartographicLayerId): number {
  const index = order.indexOf(id);
  return 1.2 + (index < 0 ? 0 : order.length - index) * 0.01;
}
