import { booleanPreferenceOrDefault, choicePreferenceOrDefault, numberPreferenceOrDefault } from "./display-preferences.ts";
import type { CartographicLayerId } from "./cartographic-layers.ts";
import { DEFAULT_CARTOGRAPHIC_LAYER_ORDER, normalizeCartographicLayerOrder } from "./cartographic-layers.ts";
import type { SolarPlane, SolarSource } from "./solar-products.ts";

export const SOLAR_PREFERENCE_KEYS = {
  visible: "cv-gis-solar-visible",
  source: "cv-gis-solar-source",
  plane: "cv-gis-solar-plane",
  opacity: "cv-gis-solar-opacity",
  layerOrder: "cv-gis-cartographic-layer-order",
} as const;

export type SolarMapPreferences = {
  visible: boolean;
  source: SolarSource;
  plane: SolarPlane;
  opacity: number;
  layerOrder: CartographicLayerId[];
};

export const DEFAULT_SOLAR_MAP_PREFERENCES: Omit<SolarMapPreferences, "layerOrder"> = {
  visible: false,
  source: "ERA5",
  plane: "horizontal",
  opacity: 65,
};

export function readSolarMapPreferences(read: (key: string) => string | null): SolarMapPreferences {
  const fallback: SolarMapPreferences = {
    ...DEFAULT_SOLAR_MAP_PREFERENCES,
    layerOrder: [...DEFAULT_CARTOGRAPHIC_LAYER_ORDER],
  };
  const safeRead = (key: string): string | null => {
    try { return read(key); } catch { return null; }
  };
  let layerOrder = fallback.layerOrder;
  try {
    layerOrder = normalizeCartographicLayerOrder(JSON.parse(safeRead(SOLAR_PREFERENCE_KEYS.layerOrder) ?? "null") as unknown);
  } catch {
    // A malformed layer order has its own fallback and does not erase the other solar choices.
  }
  return {
    visible: booleanPreferenceOrDefault(safeRead(SOLAR_PREFERENCE_KEYS.visible), fallback.visible),
    source: choicePreferenceOrDefault(safeRead(SOLAR_PREFERENCE_KEYS.source), ["ERA5", "SARAH3"] as const, fallback.source),
    plane: choicePreferenceOrDefault(safeRead(SOLAR_PREFERENCE_KEYS.plane), ["horizontal", "optimal_surface_tilt"] as const, fallback.plane),
    opacity: numberPreferenceOrDefault(safeRead(SOLAR_PREFERENCE_KEYS.opacity), fallback.opacity, 0, 100),
    layerOrder,
  };
}
