import { useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { AlertCircle, ArrowLeft, ArrowRight, ArrowUp, Compass, LoaderCircle, Mountain, RefreshCw, RotateCcw, X } from "lucide-react";
import { formatArea } from "@/lib/geometry-metrics";
import { appPath } from "@/lib/app-path";
import { booleanPreferenceOrDefault, isBoundedPreferenceNumber, numberPreferenceOrDefault } from "@/lib/display-preferences";
import {
  buildTerrainMesh,
  buildTerrainWireframeIndices,
  buildTerrainMeshForGeometry,
  buildTerrainVolumeSupports,
  projectGeometryToTexture,
  type TerrainMeshData,
  type TerrainSupportMeshData,
} from "@/lib/terrain-model-mesh";
import {
  ABSOLUTE_MODEL_ELEVATION_MAX_M,
  ABSOLUTE_MODEL_ELEVATION_MIN_M,
  ASPECT_THEME_LEGEND,
  SLOPE_THEME_LEGEND,
  TERRAIN_THEME_NODATA_COLOR,
  buildCategoricalColors,
  categoricalColorsToRgba,
  terrainModelColorForElevation,
  terrainModelLegendStops,
  type TerrainModelBaseTheme,
  type TerrainModelTheme,
} from "@/lib/terrain-model-styles";
import { observeIssueTerrainModel, observePersistentTerrainModel, observeTerrainModel, TerrainModelRequestError, type PersistentTerrainModelIdentity, type TerrainModelResponse } from "@/lib/terrain-model";
import {
  buildTerrainContours,
  selectAutomaticContourInterval,
  type TerrainContourBuildResult,
} from "@/lib/terrain-model-contours";
import {
  buildTerrainMapTexture,
  resolveTerrainImagerySource,
  terrainNasaProbeCoordinates,
  terrainTextureUvForMesh,
  TerrainTextureNoCoverageError,
  type TerrainTextureRequest,
} from "@/lib/terrain-map-textures";
import { CartographicLayerPanel, InfoTip } from "@/components/CartographicLayerPanel";
import { CartographicLoadingIndicator } from "@/components/CartographicLoadingIndicator";
import { cartographicLoadLabel } from "@/lib/cartographic-loading";
import { GEOGRAPHIC_OVERLAYS, GLOBAL_CONTOUR_LAYER, HIGH_RESOLUTION_IMAGERY, SATELLITE_IMAGERY_SOURCES, SOLAR_CARTOGRAPHIC_LAYER_ID, type CartographicLayerId, type GeographicOverlayId, type HighResolutionImageryMode } from "@/lib/cartographic-layers";
import { findPreviousNasaObservation, isNasaGibsProductId, nasaOpacityRatio, nasaProductHasNoDataMask, NASA_AUTOMATIC_LOOKBACK_DAYS, preserveGibsDateForProductChange, resolveGibsDateSelection, type NasaGibsDateSelection, type NasaGibsProductId } from "@/lib/nasa-gibs";
import type { SolarProduct } from "@/lib/solar-products";
import { DEFAULT_TOPOGRAPHIC_OPACITY, TOPOGRAPHIC_LAYERS, type TopographicLayerId, type TopographicOpacity, type TopographicVisibility } from "@/lib/topographic-layers";
import { cartographicLayerRenderOrder, normalizeIsolatedTopographicPreferences } from "@/lib/isolated-terrain-layers";
import { useNasaGibsDates } from "@/hooks/useNasaGibsDates";
import "@/components/IsolatedTerrainView.css";

type TerrainNavigationItem = { id: string; name: string };
type TerrainImagePreferences = {
  imageryVisible: boolean;
  imageryMode: HighResolutionImageryMode;
  nasaVisible: boolean;
  nasaProduct: NasaGibsProductId;
  nasaDate: NasaGibsDateSelection;
  solarVisible: boolean;
  solarOpacity: number;
  cartographyVisible: boolean;
  geographicVisibility: Record<keyof typeof GEOGRAPHIC_OVERLAYS, boolean>;
  geographicOpacities: Record<keyof typeof GEOGRAPHIC_OVERLAYS, number>;
  imageryOpacity: number;
  nasaOpacity: number;
  cartographyOpacity: number;
};

type IsolatedTerrainViewProps = {
  areaName: string;
  areaAreaM2: number;
  analysisId: string;
  persistentIdentity?: PersistentTerrainModelIdentity;
  issueModelEndpoint?: string;
  modelContextLabel?: string;
  theme: "light" | "dark";
  navigationItems?: TerrainNavigationItem[];
  navigationId?: string;
  navigationPosition?: { current: number; total: number } | null;
  onNavigate?: (id: string) => void;
  imagePreferences?: TerrainImagePreferences;
  solarProduct?: SolarProduct | null;
  cartographicLayerOrder: CartographicLayerId[];
  onMoveCartographicLayer: (id: CartographicLayerId, direction: -1 | 1) => void;
  onReorderCartographicLayer: (from: CartographicLayerId, to: CartographicLayerId) => void;
  onClose: () => void;
};

type LoadState = { status: "loading" } | {
  status: "ready";
  model: TerrainModelResponse;
  derivativesUnavailableReason: string | null;
} | { status: "error"; message: string };
type ModelShape = "surface" | "volume";
type ModelExtent = "isolated" | "context";
type BoundaryMode = "fill" | "outline" | "hidden";
type TerrainMeshVariant = { data: TerrainMeshData | null; error: string | null };
type TerrainMeshVariants = Record<ModelExtent, TerrainMeshVariant>;
type ContourCache = {
  model: TerrainModelResponse;
  meshData: TerrainMeshData;
  intervalM: number;
  result: TerrainContourBuildResult;
};

type TerrainTextureLayer = "imagery" | "nasa" | "solar" | `topography:${TopographicLayerId}` | `geographic:${GeographicOverlayId}`;
type ElevationScaleMode = "relative" | "absolute";
type TerrainTextureState = TerrainImagePreferences & {
  topographicVisibility: TopographicVisibility;
  topographicOpacities: TopographicOpacity;
  elevationScaleMode: ElevationScaleMode;
  geographicVisibility: Record<keyof typeof GEOGRAPHIC_OVERLAYS, boolean>;
};
type TextureLayerStatus = "idle" | "loading" | "available" | "partial" | "unavailable" | "no-observations" | "unverified" | "error";

function idleTextureStatuses(): Record<TerrainTextureLayer, TextureLayerStatus> {
  return {
    imagery: "idle", nasa: "idle", solar: "idle",
    "topography:elevation": "idle", "topography:hillshade": "idle", "topography:slope": "idle", "topography:aspect": "idle",
    "geographic:boundaries": "idle", "geographic:localities": "idle",
    "geographic:rivers": "idle", "geographic:lakes": "idle",
  };
}
const TERRAIN_TEXTURES_STORAGE_KEY = "cv-gis-isolated-terrain-textures";

const MODEL_SHAPE_STORAGE_KEY = "cv-gis-isolated-terrain-shape";
const MODEL_EXTENT_STORAGE_KEY = "cv-gis-isolated-terrain-extent";
const MODEL_THEME_STORAGE_KEY = "cv-gis-isolated-terrain-theme";
const MODEL_BOUNDARY_STORAGE_KEY = "cv-gis-isolated-terrain-boundary";
const MODEL_WIREFRAME_STORAGE_KEY = "cv-gis-isolated-terrain-wireframe";
const MODEL_EXAGGERATION_STORAGE_KEY = "cv-gis-isolated-terrain-exaggeration";
const MODEL_CONTOURS_STORAGE_KEY = "cv-gis-isolated-terrain-contours";
const MODEL_CONTOUR_INTERVAL_STORAGE_KEY = "cv-gis-isolated-terrain-contour-interval";
const MODEL_CONTOUR_MAJORS_STORAGE_KEY = "cv-gis-isolated-terrain-contour-majors";
const MODEL_CONTOUR_OPACITY_STORAGE_KEY = "cv-gis-isolated-terrain-contour-opacity";
const CONTOUR_INTERVAL_CHOICES = ["auto", "5", "10", "20", "50", "100", "200"] as const;
type ContourIntervalChoice = (typeof CONTOUR_INTERVAL_CHOICES)[number];

function readChoice<T extends string>(key: string, choices: readonly T[], fallback: T): T {
  try {
    const stored = window.sessionStorage.getItem(key);
    return choices.includes(stored as T) ? stored as T : fallback;
  } catch {
    return fallback;
  }
}

function readSessionBoolean(key: string, fallback: boolean): boolean {
  try {
    return booleanPreferenceOrDefault(window.sessionStorage.getItem(key), fallback);
  } catch {
    return fallback;
  }
}

function readSessionExaggeration(): number {
  try {
    return numberPreferenceOrDefault(window.sessionStorage.getItem(MODEL_EXAGGERATION_STORAGE_KEY), 1, 0.5, 3);
  } catch {
    return 1;
  }
}

function readSessionRatio(key: string, fallback: number, minimum: number, maximum: number): number {
  try {
    return numberPreferenceOrDefault(window.sessionStorage.getItem(key), fallback, minimum, maximum);
  } catch {
    return fallback;
  }
}

function hasVisualLayer(state: Pick<TerrainTextureState, "imageryVisible" | "nasaVisible" | "solarVisible" | "topographicVisibility">): boolean {
  return state.imageryVisible || state.nasaVisible || state.solarVisible || Object.values(state.topographicVisibility).some(Boolean);
}

function ensureVisualLayer(state: TerrainTextureState): TerrainTextureState {
  if (hasVisualLayer(state)) return state;
  return {
    ...state,
    topographicVisibility: { ...state.topographicVisibility, elevation: true },
    topographicOpacities: { ...state.topographicOpacities, elevation: 100 },
    elevationScaleMode: "relative",
  };
}

function readTextureState(defaults?: TerrainImagePreferences): TerrainTextureState {
  const legacyTheme = readChoice(MODEL_THEME_STORAGE_KEY, ["natural", "elevation", "hillshade", "slope", "aspect"], "natural");
  const legacyTopographic = normalizeIsolatedTopographicPreferences(undefined, undefined, legacyTheme);
  const fallback: TerrainTextureState = {
    ...(defaults ?? {
      imageryVisible: false, imageryMode: "automatic", nasaVisible: false, nasaProduct: "viirs", solarVisible: false, solarOpacity: 80,
      nasaDate: "latest", cartographyVisible: false,
      geographicVisibility: { boundaries: true, localities: true, rivers: false, lakes: false },
      geographicOpacities: { boundaries: 100, localities: 100, rivers: 100, lakes: 100 },
      imageryOpacity: 100, nasaOpacity: 85, cartographyOpacity: 85,
    }),
    topographicVisibility: { ...legacyTopographic.visibility, elevation: legacyTheme === "natural" ? true : legacyTopographic.visibility.elevation },
    topographicOpacities: { ...DEFAULT_TOPOGRAPHIC_OPACITY, elevation: 100 },
    elevationScaleMode: "relative",
  };
  try {
    const stored = JSON.parse(window.sessionStorage.getItem(TERRAIN_TEXTURES_STORAGE_KEY) ?? "null") as Partial<TerrainTextureState> | null;
    if (!stored || typeof stored !== "object") return ensureVisualLayer(fallback);
    const opacity = (value: unknown, initial: number) => isBoundedPreferenceNumber(value, 0, 100)
      ? value : initial;
    const storedVisibility = stored.geographicVisibility;
    const topographic = normalizeIsolatedTopographicPreferences(stored.topographicVisibility, stored.topographicOpacities, legacyTheme);
    return ensureVisualLayer({
      imageryVisible: typeof stored.imageryVisible === "boolean" ? stored.imageryVisible : fallback.imageryVisible,
      imageryMode: stored.imageryMode === "sentinel2024" || stored.imageryMode === "pnoa" || stored.imageryMode === "automatic" ? stored.imageryMode : fallback.imageryMode,
      nasaVisible: typeof stored.nasaVisible === "boolean" ? stored.nasaVisible : fallback.nasaVisible,
      nasaProduct: isNasaGibsProductId(stored.nasaProduct) ? stored.nasaProduct : fallback.nasaProduct,
      nasaDate: stored.nasaDate === "latest" || typeof stored.nasaDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(stored.nasaDate)
        ? stored.nasaDate : fallback.nasaDate,
      solarVisible: typeof stored.solarVisible === "boolean" ? stored.solarVisible : fallback.solarVisible,
      solarOpacity: opacity(stored.solarOpacity, fallback.solarOpacity),
      cartographyVisible: typeof stored.cartographyVisible === "boolean" ? stored.cartographyVisible : fallback.cartographyVisible,
      topographicVisibility: topographic.visibility,
      topographicOpacities: topographic.opacities,
      elevationScaleMode: stored.elevationScaleMode === "absolute" ? "absolute" : "relative",
      geographicVisibility: {
        boundaries: typeof storedVisibility?.boundaries === "boolean" ? storedVisibility.boundaries : fallback.geographicVisibility.boundaries,
        localities: typeof storedVisibility?.localities === "boolean" ? storedVisibility.localities : fallback.geographicVisibility.localities,
        rivers: typeof storedVisibility?.rivers === "boolean" ? storedVisibility.rivers : fallback.geographicVisibility.rivers,
        lakes: typeof storedVisibility?.lakes === "boolean" ? storedVisibility.lakes : fallback.geographicVisibility.lakes,
      },
      geographicOpacities: {
        boundaries: opacity((stored as Partial<TerrainTextureState>).geographicOpacities?.boundaries, fallback.geographicOpacities.boundaries),
        localities: opacity((stored as Partial<TerrainTextureState>).geographicOpacities?.localities, fallback.geographicOpacities.localities),
        rivers: opacity((stored as Partial<TerrainTextureState>).geographicOpacities?.rivers, fallback.geographicOpacities.rivers),
        lakes: opacity((stored as Partial<TerrainTextureState>).geographicOpacities?.lakes, fallback.geographicOpacities.lakes),
      },
      imageryOpacity: opacity(stored.imageryOpacity, fallback.imageryOpacity),
      nasaOpacity: opacity(stored.nasaOpacity, fallback.nasaOpacity),
      cartographyOpacity: opacity(stored.cartographyOpacity, fallback.cartographyOpacity),
    });
  } catch {
    return ensureVisualLayer(fallback);
  }
}

function createContourGeometry(positions: Float32Array, verticalOffsetM: number): THREE.BufferGeometry {
  const offsetPositions = new Float32Array(positions);
  for (let index = 1; index < offsetPositions.length; index += 3) offsetPositions[index] += verticalOffsetM;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(offsetPositions, 3));
  geometry.computeBoundingSphere();
  return geometry;
}

function readModelShape(): ModelShape {
  return readChoice(MODEL_SHAPE_STORAGE_KEY, ["surface", "volume"], "volume");
}

function readModelExtent(): ModelExtent {
  return readChoice(MODEL_EXTENT_STORAGE_KEY, ["isolated", "context"], "isolated");
}

function availableThematicThemes(model: TerrainModelResponse | null): { slope: boolean; aspect: boolean } {
  if (model?.schema_version !== "1.1") return { slope: false, aspect: false };
  return {
    slope: model.derivatives.slope.coverage.availability !== "no_data",
    aspect: model.derivatives.aspect.coverage.availability !== "no_data",
  };
}

function isCategoricalTheme(theme: TerrainModelTheme): theme is "slope" | "aspect" {
  return theme === "slope" || theme === "aspect";
}

function createCategoricalTexture(model: TerrainModelResponse, theme: "slope" | "aspect"): THREE.CanvasTexture | null {
  if (model.schema_version !== "1.1") return null;
  const { columns, rows } = model.grid;
  const canvas = document.createElement("canvas");
  canvas.width = columns;
  canvas.height = rows;
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) return null;
  const pixels = categoricalColorsToRgba(buildCategoricalColors(theme, model.derivatives));
  for (let index = 0; index < pixels.length / 4; index += 1) {
    const row = Math.floor(index / columns);
    const column = index % columns;
    const available = theme === "slope"
      ? model.derivatives.slope.values_percent[row][column] !== null
      : model.derivatives.aspect.values_degrees[row][column] !== null || model.derivatives.aspect.flat_mask[row][column];
    if (!available) pixels[index * 4 + 3] = 0;
  }
  const image = context.createImageData(columns, rows);
  image.data.set(pixels);
  context.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.flipY = true;
  texture.channel = 1;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

function createElevationTexture(model: TerrainModelResponse, scaleMode: ElevationScaleMode): THREE.CanvasTexture | null {
  const { columns, rows, values_m: values } = model.grid;
  const canvas = document.createElement("canvas");
  canvas.width = columns;
  canvas.height = rows;
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) return null;
  const image = context.createImageData(columns, rows);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const offset = (row * columns + column) * 4;
      const elevation = values[row][column];
      if (elevation === null || !Number.isFinite(elevation)) continue;
      const color = terrainModelColorForElevation(
        elevation,
        scaleMode === "relative" ? "natural" : "elevation",
        model.sampled_elevation_range_m?.minimum ?? 0,
        model.sampled_elevation_range_m?.maximum ?? 0,
      );
      image.data[offset] = Number.parseInt(color.slice(1, 3), 16);
      image.data[offset + 1] = Number.parseInt(color.slice(3, 5), 16);
      image.data[offset + 2] = Number.parseInt(color.slice(5, 7), 16);
      image.data[offset + 3] = 255;
    }
  }
  context.putImageData(image, 0, 0);
  const texture = new THREE.CanvasTexture(canvas);
  texture.flipY = true;
  texture.channel = 1;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.needsUpdate = true;
  return texture;
}

const numberFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
const integerFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 0 });

function formatMeters(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "Sin datos" : `${numberFormat.format(value)} m`;
}

function translateWarning(warning: string): string {
  if (/digital surface model/i.test(warning)) return "Es un modelo digital de superficie (DSM); edificios y vegetación pueden influir en las elevaciones.";
  if (/not a replacement for the original zonal analysis/i.test(warning)) return "Esta cuadrícula es solo visual. Las estadísticas zonales originales permanecen en la ficha del área.";
  if (/nominal 30 m cell spacing/i.test(warning)) return "La resolución nominal de 30 m no garantiza la precisión vertical.";
  if (/surrounding context was limited/i.test(warning)) return "El terreno disponible limita el margen de contexto alrededor de la alternativa.";
  if (/reduced with bilinear sampling/i.test(warning)) return "La ventana se redujo con muestreo bilineal; no se ha añadido detalle por debajo de la resolución fuente.";
  if (/remain null/i.test(warning)) return "Las zonas sin elevación válida quedan abiertas y no se rellenan.";
  if (/the thematic grid is sampled/i.test(warning)) return "La cuadrícula temática muestra muestras de la fuente en posiciones comunes; no es una agregación por superficie ni una distribución zonal.";
  if (/nearest-neighbour samples/i.test(warning)) return "Pendiente y orientación usan el vecino más próximo en los centros de la cuadrícula; la elevación mantiene el muestreo bilineal.";
  if (/negative slope samples were excluded/i.test(warning)) return warning.replace(/negative slope samples were excluded as invalid\./i, "muestras de pendiente negativas se excluyeron por ser inválidas.");
  if (/aspect samples outside 0–360 degrees were excluded/i.test(warning)) return warning.replace(/aspect samples outside 0–360 degrees were excluded as invalid\./i, "muestras de orientación fuera de 0–360° se excluyeron por ser inválidas.");
  if (/older style-revision tag/i.test(warning)) return "Los rásteres tienen una revisión de estilo anterior al manifiesto; se han validado algoritmo Horn, checksum, unidades y cuadrícula, sin regenerarlos.";
  if (/flat-slope threshold/i.test(warning)) return "NoData de orientación solo se marca como plano cuando la pendiente coincide con el umbral configurado; el resto permanece sin datos.";
  if (/missing or invalid slope samples/i.test(warning)) return "Las muestras de pendiente ausentes o inválidas permanecen sin datos; no se deducen de la elevación.";
  return warning;
}

function drawAlternativeBoundary(
  canvas: HTMLCanvasElement,
  model: TerrainModelResponse,
  mode: BoundaryMode,
): void {
  const { grid, geometry_local_m: localGeometry } = model;
  const context = canvas.getContext("2d", { alpha: true });
  if (!context) throw new Error("No se pudo crear la superposición del límite.");
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (mode === "hidden") return;

  const polygons = projectGeometryToTexture(localGeometry, grid, canvas.width, canvas.height);
  context.lineJoin = "round";
  context.lineCap = "round";
  for (const polygon of polygons) {
    context.beginPath();
    for (const ring of polygon.rings) {
      ring.forEach(([x, y], index) => index === 0 ? context.moveTo(x, y) : context.lineTo(x, y));
      context.closePath();
    }
    if (mode === "fill") {
      context.fillStyle = "rgba(69, 197, 197, 0.3)";
      context.fill("evenodd");
    }
    context.strokeStyle = "#134f8a";
    context.lineWidth = 2;
    context.stroke();
  }
}

function makeAlternativeBoundaryTexture(model: TerrainModelResponse, mode: BoundaryMode): THREE.CanvasTexture {
  const { grid } = model;
  const width = Math.max(64, Math.min(512, grid.columns * 2));
  const height = Math.max(64, Math.min(512, grid.rows * 2));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  drawAlternativeBoundary(canvas, model, mode);

  const texture = new THREE.CanvasTexture(canvas);
  // Canvas y=0 is north; default CanvasTexture flipY=true maps it to v=1,
  // matching the existing north-up mesh UVs and projected alternative rings.
  texture.flipY = true;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  return texture;
}

function createGeometry(data: TerrainMeshData): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  geometry.setAttribute("uv", new THREE.BufferAttribute(data.uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

function createTextureOverlayGeometry(data: TerrainMeshData): THREE.BufferGeometry {
  const geometry = createGeometry(data);
  geometry.setAttribute("uv1", new THREE.BufferAttribute(data.sampleUvs, 2));
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  for (let vertex = 0; vertex < position.count; vertex += 1) {
    position.setXYZ(vertex,
      position.getX(vertex) + normal.getX(vertex) * 0.22,
      position.getY(vertex) + normal.getY(vertex) * 0.22,
      position.getZ(vertex) + normal.getZ(vertex) * 0.22);
  }
  position.needsUpdate = true;
  geometry.computeBoundingSphere();
  return geometry;
}

function createSupportGeometry(data: TerrainSupportMeshData): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(data.positions, 3));
  geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return geometry;
}

function supportMaterialColors(modelTheme: TerrainModelTheme): { wall: string; base: string } {
  if (modelTheme === "hillshade") return { wall: "#a1a6a4", base: "#686f70" };
  if (isCategoricalTheme(modelTheme)) return { wall: "#a1a6a4", base: "#686f70" };
  return { wall: "#a28d68", base: "#746448" };
}

function legendGradient(theme: Exclude<TerrainModelBaseTheme, "hillshade">): string {
  const stops = terrainModelLegendStops(theme).map(({ position, color }) => `${color} ${position}%`).join(", ");
  return `linear-gradient(90deg, ${stops})`;
}

function updateTerrainLighting(
  ambient: THREE.HemisphereLight | null,
  directional: THREE.DirectionalLight | null,
  appTheme: "light" | "dark",
  modelTheme: TerrainModelTheme,
): void {
  if (!ambient || !directional) return;
  if (isCategoricalTheme(modelTheme)) {
    ambient.intensity = appTheme === "dark" ? 1.35 : 1.42;
    directional.intensity = 0.7;
    directional.color.set("#ffffff");
  } else if (modelTheme === "hillshade") {
    ambient.intensity = appTheme === "dark" ? 0.82 : 0.72;
    directional.intensity = appTheme === "dark" ? 2.05 : 2.25;
    directional.color.set(appTheme === "dark" ? "#e4e8e7" : "#fff4dc");
  } else {
    ambient.intensity = appTheme === "dark" ? 1.35 : 1.45;
    directional.intensity = 1.85;
    directional.color.set("#fff4dc");
  }
}

function scheduleSceneRender(
  renderer: THREE.WebGLRenderer | null,
  scene: THREE.Scene | null,
  camera: THREE.Camera | null,
  frameRequest: { current: number | null },
): void {
  if (!renderer || !scene || !camera || frameRequest.current !== null) return;
  frameRequest.current = requestAnimationFrame(() => {
    frameRequest.current = null;
    renderer.render(scene, camera);
  });
}

export default function IsolatedTerrainView({ areaName, areaAreaM2, analysisId, persistentIdentity, issueModelEndpoint, modelContextLabel, theme, navigationItems = [], navigationId, navigationPosition, onNavigate, imagePreferences, solarProduct = null, cartographicLayerOrder, onMoveCartographicLayer, onReorderCartographicLayer, onClose }: IsolatedTerrainViewProps) {
  const [loadState, setLoadState] = useState<LoadState>({ status: "loading" });
  const [retryVersion, setRetryVersion] = useState(0);
  const [rendererVersion, setRendererVersion] = useState(0);
  const [rendererError, setRendererError] = useState<string | null>(null);
  const [exaggeration, setExaggeration] = useState(readSessionExaggeration);
  const [modelShape, setModelShape] = useState<ModelShape>(readModelShape);
  const [modelExtent, setModelExtent] = useState<ModelExtent>(readModelExtent);
  const [boundaryMode, setBoundaryMode] = useState<BoundaryMode>(() => readChoice(MODEL_BOUNDARY_STORAGE_KEY, ["fill", "outline", "hidden"], "fill"));
  const [showTriangularMesh, setShowTriangularMesh] = useState(() => readSessionBoolean(MODEL_WIREFRAME_STORAGE_KEY, false));
  const [showContours, setShowContours] = useState(() => readSessionBoolean(MODEL_CONTOURS_STORAGE_KEY, false));
  const [contourIntervalChoice, setContourIntervalChoice] = useState<ContourIntervalChoice>(() => readChoice(MODEL_CONTOUR_INTERVAL_STORAGE_KEY, CONTOUR_INTERVAL_CHOICES, "auto"));
  const [emphasizeMajorContours, setEmphasizeMajorContours] = useState(() => readSessionBoolean(MODEL_CONTOUR_MAJORS_STORAGE_KEY, true));
  const [contourOpacity, setContourOpacity] = useState(() => readSessionRatio(MODEL_CONTOUR_OPACITY_STORAGE_KEY, 0.78, 0, 1));
  const [textureState, setTextureState] = useState<TerrainTextureState>(() => readTextureState(imagePreferences));
  const [nasaRetryRevision, setNasaRetryRevision] = useState(0);
  const [nasaDateNotice, setNasaDateNotice] = useState<string | null>(null);
  const [automaticNasaResolution, setAutomaticNasaResolution] = useState<{
    productId: NasaGibsProductId;
    modelKey: string;
    latestDate: string;
    attemptedDate: string;
    status: "searching" | "resolved" | "none" | "unverified" | "error";
    date: string | null;
  } | null>(null);
  const pendingNasaProductChangeRef = useRef<{ productId: NasaGibsProductId; selection: NasaGibsDateSelection } | null>(null);
  const nasaDateAvailability = useNasaGibsDates(
    textureState.nasaProduct,
    textureState.nasaVisible || pendingNasaProductChangeRef.current?.productId === textureState.nasaProduct,
  );
  const latestNasaPublishedDate = nasaDateAvailability.dates.at(-1) ?? null;
  const nasaModelKey = loadState.status === "ready" ? loadState.model.analysis_id : analysisId ?? areaName;
  const automaticResolutionMatches = Boolean(automaticNasaResolution
    && automaticNasaResolution.productId === textureState.nasaProduct
    && automaticNasaResolution.modelKey === nasaModelKey
    && automaticNasaResolution.latestDate === latestNasaPublishedDate);
  const currentAutomaticNasaResolution = automaticResolutionMatches ? automaticNasaResolution : null;
  const effectiveNasaDate = textureState.nasaDate === "latest"
    ? currentAutomaticNasaResolution?.status === "none" ? null
      : currentAutomaticNasaResolution?.date ?? latestNasaPublishedDate
    : resolveGibsDateSelection(textureState.nasaDate, nasaDateAvailability.dates);
  const nasaDateIsAvailable = Boolean(effectiveNasaDate && nasaDateAvailability.dates.includes(effectiveNasaDate));
  const textureStateRef = useRef(textureState);
  textureStateRef.current = textureState;
  const nasaDatesRef = useRef(nasaDateAvailability.dates);
  nasaDatesRef.current = nasaDateAvailability.dates;
  const [textureStatus, setTextureStatus] = useState<Record<TerrainTextureLayer, TextureLayerStatus>>(idleTextureStatuses);
  useEffect(() => {
    if (loadState.status === "loading") setTextureStatus(idleTextureStatuses());
  }, [loadState.status]);
  const [contourSummary, setContourSummary] = useState<TerrainContourBuildResult | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const canvasHostRef = useRef<HTMLDivElement>(null);
  const northIndicatorRef = useRef<HTMLSpanElement>(null);
  const rendererRef = useRef<THREE.WebGLRenderer | null>(null);
  const sceneRef = useRef<THREE.Scene | null>(null);
  const cameraRef = useRef<THREE.PerspectiveCamera | null>(null);
  const modelGroupRef = useRef<THREE.Group | null>(null);
  const variantGroupsRef = useRef<Partial<Record<ModelExtent, THREE.Group>>>({});
  const supportGroupsRef = useRef<Partial<Record<ModelExtent, THREE.Group>>>({});
  const boundaryMaterialRef = useRef<THREE.MeshBasicMaterial | null>(null);
  const supportWallMaterialRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const supportBaseMaterialRef = useRef<THREE.MeshStandardMaterial | null>(null);
  const wireframeMaterialRef = useRef<THREE.LineBasicMaterial | null>(null);
  const contourMinorMaterialRef = useRef<THREE.LineBasicMaterial | null>(null);
  const contourMajorMaterialRef = useRef<THREE.LineBasicMaterial | null>(null);
  const boundaryTextureRef = useRef<THREE.CanvasTexture | null>(null);
  const overlayGeometriesRef = useRef<Partial<Record<ModelExtent, THREE.BufferGeometry>>>({});
  const boundaryCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const boundaryMeshRef = useRef<THREE.Mesh | null>(null);
  const wireframesRef = useRef<Partial<Record<ModelExtent, THREE.LineSegments>>>({});
  const contourMinorRef = useRef<THREE.LineSegments | null>(null);
  const contourMajorRef = useRef<THREE.LineSegments | null>(null);
  const contourCacheRef = useRef<ContourCache | null>(null);
  const contourAttachedRef = useRef<{ model: TerrainModelResponse; meshData: TerrainMeshData; intervalM: number; rendererVersion: number } | null>(null);
  const textureGroupsRef = useRef<Partial<Record<TerrainTextureLayer, THREE.Group>>>({});
  const textureMaterialsRef = useRef<Partial<Record<TerrainTextureLayer, THREE.MeshBasicMaterial>>>({});
  const elevationTextureScaleRef = useRef<ElevationScaleMode | null>(null);
  const textureRequestKeysRef = useRef<Partial<Record<TerrainTextureLayer, string>>>({});
  const textureControllersRef = useRef<Partial<Record<TerrainTextureLayer, AbortController>>>({});
  const textureLayerRunnerRef = useRef<((id: TerrainTextureLayer, request: TerrainTextureRequest | null, status?: TextureLayerStatus) => void) | null>(null);
  const cartographicLayerOrderRef = useRef(cartographicLayerOrder);
  const modelShapeRef = useRef(modelShape);
  const modelExtentRef = useRef(modelExtent);
  const boundaryModeRef = useRef(boundaryMode);
  const showTriangularMeshRef = useRef(showTriangularMesh);
  const exaggerationRef = useRef(exaggeration);
  const ambientLightRef = useRef<THREE.HemisphereLight | null>(null);
  const directionalLightRef = useRef<THREE.DirectionalLight | null>(null);
  const resetViewRef = useRef<(() => void) | null>(null);
  const topViewRef = useRef<(() => void) | null>(null);
  const themeRef = useRef(theme);
  cartographicLayerOrderRef.current = cartographicLayerOrder;
  const frameRequestRef = useRef<number | null>(null);
  const meshBuildResult = useMemo((): { variants: TerrainMeshVariants | null } => {
    if (loadState.status !== "ready") return { variants: null };
    const { grid, geometry_local_m: geometry } = loadState.model;
    let context: TerrainMeshVariant;
    let isolated: TerrainMeshVariant;
    try {
      context = { data: buildTerrainMesh(grid), error: null };
    } catch (error) {
      context = { data: null, error: error instanceof Error ? error.message : "No se pudo generar el terreno con entorno." };
    }
    try {
      isolated = { data: buildTerrainMeshForGeometry(grid, geometry), error: null };
    } catch (error) {
      isolated = { data: null, error: error instanceof Error ? error.message : "No se pudo recortar la malla a la geometría seleccionada." };
    }
    return { variants: { isolated, context } };
  }, [loadState]);
  const meshVariants = meshBuildResult.variants;
  const selectedMeshVariant = meshVariants?.[modelExtent] ?? null;
  const meshData = selectedMeshVariant?.data ?? null;
  const meshBuildError = selectedMeshVariant?.error ?? null;
  const hasRenderableMesh = Boolean(meshVariants && Object.values(meshVariants).some((variant) => (variant.data?.triangleCount ?? 0) > 0));
  const volumeSupportVariants = useMemo(() => {
    if (!meshVariants) return null;
    return {
      isolated: meshVariants.isolated.data ? buildTerrainVolumeSupports(meshVariants.isolated.data) : null,
      context: meshVariants.context.data ? buildTerrainVolumeSupports(meshVariants.context.data) : null,
    };
  }, [meshVariants]);
  const volumeSupportData = volumeSupportVariants?.[modelExtent] ?? null;

  useEffect(() => {
    const observation = issueModelEndpoint
      ? observeIssueTerrainModel(issueModelEndpoint, analysisId, 128)
      : persistentIdentity
        ? observePersistentTerrainModel(persistentIdentity, analysisId, 128)
        : observeTerrainModel(analysisId, 128);
    let active = true;
    setLoadState({ status: "loading" });
    setRendererError(null);
    observation.promise.then(({ model, derivativesUnavailableReason }) => {
      if (active) setLoadState({ status: "ready", model, derivativesUnavailableReason });
    }).catch((error: unknown) => {
      if (!active || (error instanceof DOMException && error.name === "AbortError")) return;
      const message = error instanceof TerrainModelRequestError
        ? error.message
        : "No se pudo cargar el modelo de elevación.";
      setLoadState({ status: "error", message });
    });
    return () => {
      active = false;
      observation.release();
    };
  }, [analysisId, issueModelEndpoint, persistentIdentity?.projectId, persistentIdentity?.geometryId, persistentIdentity?.analysisUuid, retryVersion]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const closeButton = dialog?.querySelector<HTMLButtonElement>(".isolated-terrain-close");
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeButton?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, []);

  useEffect(() => {
    themeRef.current = theme;
    const scene = sceneRef.current;
    if (scene) scene.background = new THREE.Color(theme === "dark" ? "#0b1b2a" : "#eef2f3");
    wireframeMaterialRef.current?.color.set(theme === "dark" ? "#d8e0dd" : "#294553");
    updateTerrainLighting(ambientLightRef.current, directionalLightRef.current, theme, "natural");
    scheduleSceneRender(rendererRef.current, scene, cameraRef.current, frameRequestRef);
  }, [theme]);

  useEffect(() => {
    if (loadState.status !== "ready" || !meshVariants || !hasRenderableMesh || !canvasHostRef.current) return;
    setRendererError(null);
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false, powerPreference: "low-power" });
    } catch {
      setRendererError("Este navegador no pudo iniciar WebGL para mostrar el modelo 3D.");
      return;
    }
    rendererRef.current = renderer;
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.domElement.className = "isolated-terrain-canvas";
    canvasHostRef.current.appendChild(renderer.domElement);

    let boundaryTexture: THREE.CanvasTexture;
    try {
      boundaryTexture = makeAlternativeBoundaryTexture(loadState.model, boundaryModeRef.current);
    } catch {
      renderer.domElement.remove();
      renderer.dispose();
      rendererRef.current = null;
      setRendererError("No se pudo preparar la representación cartográfica local del terreno.");
      return;
    }

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(themeRef.current === "dark" ? "#0b1b2a" : "#eef2f3");
    const terrainGroup = new THREE.Group();
    terrainGroup.name = "Terrain model extent selector";
    terrainGroup.scale.y = exaggeration;
    modelGroupRef.current = terrainGroup;

    const thematicAvailability = availableThematicThemes(loadState.model);
    const elevationTexture = createElevationTexture(loadState.model, textureStateRef.current.elevationScaleMode);
    elevationTextureScaleRef.current = textureStateRef.current.elevationScaleMode;
    const slopeTexture = thematicAvailability.slope ? createCategoricalTexture(loadState.model, "slope") : null;
    const aspectTexture = thematicAvailability.aspect ? createCategoricalTexture(loadState.model, "aspect") : null;
    const material = new THREE.MeshStandardMaterial({
      color: "#c7cecb",
      roughness: 0.88,
      metalness: 0,
      side: THREE.FrontSide,
    });

    boundaryCanvasRef.current = boundaryTexture.image as HTMLCanvasElement;
    boundaryTextureRef.current = boundaryTexture;
    const boundaryMaterial = new THREE.MeshBasicMaterial({
      map: boundaryTexture,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.FrontSide,
      toneMapped: false,
    });
    boundaryMaterialRef.current = boundaryMaterial;
    const wireframeMaterial = new THREE.LineBasicMaterial({
      color: themeRef.current === "dark" ? "#d8e0dd" : "#294553",
      transparent: true,
      opacity: 0.48,
      depthTest: true,
      depthWrite: false,
    });
    wireframeMaterialRef.current = wireframeMaterial;
    const supportColors = supportMaterialColors("natural");
    const wallMaterial = new THREE.MeshStandardMaterial({ color: supportColors.wall, roughness: 0.94, metalness: 0 });
    const baseMaterial = new THREE.MeshStandardMaterial({ color: supportColors.base, roughness: 1, metalness: 0 });
    supportWallMaterialRef.current = wallMaterial;
    supportBaseMaterialRef.current = baseMaterial;

    const variantGroups: Partial<Record<ModelExtent, THREE.Group>> = {};
    const supportGroups: Partial<Record<ModelExtent, THREE.Group>> = {};
    const wireframes: Partial<Record<ModelExtent, THREE.LineSegments>> = {};
    const surfaceMeshes: Partial<Record<ModelExtent, THREE.Mesh>> = {};
    const overlayGeometries: Partial<Record<ModelExtent, THREE.BufferGeometry>> = {};
    for (const extent of ["isolated", "context"] as const) {
      const variantData = meshVariants[extent].data;
      if (!variantData || variantData.triangleCount === 0) continue;
      const variantGroup = new THREE.Group();
      variantGroup.name = extent === "isolated" ? "Exact Polygon/MultiPolygon surface" : "Rectangular terrain with alternative boundary";
      variantGroup.visible = extent === modelExtentRef.current;
      const surface = createGeometry(variantData);
      surface.setAttribute("uv1", new THREE.BufferAttribute(variantData.sampleUvs, 2));
      overlayGeometries[extent] = createTextureOverlayGeometry(variantData);
      const terrainMesh = new THREE.Mesh(surface, material);
      terrainMesh.name = `${extent} terrain surface`;
      variantGroup.add(terrainMesh);
      surfaceMeshes[extent] = terrainMesh;

      if (extent === "context") {
        const boundaryMesh = new THREE.Mesh(surface, boundaryMaterial);
        boundaryMesh.name = "Alternative boundary and fill overlay";
        boundaryMesh.visible = boundaryModeRef.current !== "hidden";
        boundaryMesh.renderOrder = 2;
        boundaryMeshRef.current = boundaryMesh;
        variantGroup.add(boundaryMesh);
      }

      const wireframeData = buildTerrainWireframeIndices(variantData);
      if (wireframeData.segmentCount > 0) {
        const normals = surface.getAttribute("normal");
        const offsetPositions = new Float32Array(variantData.positions.length);
        const offset = Math.min(loadState.model.grid.sample_spacing_m.east, loadState.model.grid.sample_spacing_m.north) * 0.003;
        for (let vertex = 0; vertex < offsetPositions.length / 3; vertex += 1) {
          const offsetIndex = vertex * 3;
          offsetPositions[offsetIndex] = variantData.positions[offsetIndex] + normals.getX(vertex) * offset;
          offsetPositions[offsetIndex + 1] = variantData.positions[offsetIndex + 1] + normals.getY(vertex) * offset;
          offsetPositions[offsetIndex + 2] = variantData.positions[offsetIndex + 2] + normals.getZ(vertex) * offset;
        }
        const wireframeGeometry = new THREE.BufferGeometry();
        wireframeGeometry.setAttribute("position", new THREE.BufferAttribute(offsetPositions, 3));
        wireframeGeometry.setIndex(new THREE.BufferAttribute(wireframeData.indices, 1));
        const wireframe = new THREE.LineSegments(wireframeGeometry, wireframeMaterial);
        wireframe.name = `${extent} valid terrain triangulation edges`;
        wireframe.visible = extent === modelExtentRef.current && showTriangularMeshRef.current;
        wireframe.renderOrder = 2.8;
        wireframes[extent] = wireframe;
        variantGroup.add(wireframe);
      }

      const supportGroup = new THREE.Group();
      supportGroup.name = `${extent} graphic volume supports`;
      supportGroup.visible = extent === modelExtentRef.current && modelShapeRef.current === "volume";
      const supportData = volumeSupportVariants?.[extent];
      if (supportData && supportData.walls.triangleCount > 0 && supportData.base.triangleCount > 0) {
        const walls = new THREE.Mesh(createSupportGeometry(supportData.walls), wallMaterial);
        walls.name = "Walls along valid terrain boundaries";
        supportGroup.add(walls);
        const base = new THREE.Mesh(createSupportGeometry(supportData.base), baseMaterial);
        base.name = "Base under valid terrain triangles";
        supportGroup.add(base);
      }
      supportGroups[extent] = supportGroup;
      variantGroup.add(supportGroup);
      variantGroups[extent] = variantGroup;
      terrainGroup.add(variantGroup);
    }
    overlayGeometriesRef.current = overlayGeometries;
    textureGroupsRef.current = {};
    textureMaterialsRef.current = {};
    const topographicTextures: Partial<Record<TopographicLayerId, THREE.CanvasTexture>> = {
      ...(elevationTexture ? { elevation: elevationTexture } : {}),
      ...(slopeTexture ? { slope: slopeTexture } : {}),
      ...(aspectTexture ? { aspect: aspectTexture } : {}),
    };
    for (const id of ["hillshade", "elevation", "slope", "aspect"] as TopographicLayerId[]) {
      if (id === "slope" && !thematicAvailability.slope || id === "aspect" && !thematicAvailability.aspect) continue;
      if (id === "elevation" && !elevationTexture) continue;
      const root = new THREE.Group();
      root.name = `topography:${id} visual layer`;
      root.visible = textureStateRef.current.topographicVisibility[id];
      const layerOpacity = textureStateRef.current.topographicOpacities[id] / 100;
      const layerMaterial: THREE.MeshBasicMaterial | THREE.MeshStandardMaterial = id === "hillshade"
        ? new THREE.MeshStandardMaterial({ color: "#aeb5b2", roughness: 1, transparent: true, opacity: layerOpacity, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, side: THREE.FrontSide })
        : new THREE.MeshBasicMaterial({ map: topographicTextures[id], transparent: true, opacity: layerOpacity, depthWrite: false, depthTest: true, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1, side: THREE.FrontSide, toneMapped: false });
      if (id === "elevation" && layerMaterial instanceof THREE.MeshBasicMaterial) textureMaterialsRef.current["topography:elevation"] = layerMaterial;
      for (const extent of ["isolated", "context"] as const) {
        const geometry = overlayGeometries[extent];
        if (!geometry) continue;
        const overlay = new THREE.Mesh(geometry, layerMaterial);
        overlay.name = `topography:${id} ${extent}`;
        overlay.renderOrder = cartographicLayerRenderOrder(cartographicLayerOrderRef.current, `topography:${id}`);
        const extentGroup = new THREE.Group();
        extentGroup.name = extent;
        extentGroup.visible = extent === modelExtentRef.current;
        extentGroup.add(overlay);
        root.add(extentGroup);
      }
      textureGroupsRef.current[`topography:${id}`] = root;
      terrainGroup.add(root);
    }
    variantGroupsRef.current = variantGroups;
    supportGroupsRef.current = supportGroups;
    wireframesRef.current = wireframes;
    scene.add(terrainGroup);

    const ambient = new THREE.HemisphereLight(0xf2f7f4, 0x66705d, 1.55);
    ambientLightRef.current = ambient;
    scene.add(ambient);
    const directional = new THREE.DirectionalLight(0xfff4dc, 2.1);
    directional.position.set(-0.65, 1.5, 0.8).multiplyScalar(1200);
    directionalLightRef.current = directional;
    scene.add(directional);

    const host = canvasHostRef.current;
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    const camera = new THREE.PerspectiveCamera(40, width / height, 0.1, 250_000);
    const frameMeshData = (extent: ModelExtent) => meshVariants[extent].data
      ?? meshVariants[extent === "isolated" ? "context" : "isolated"].data!;
    const cameraFrame = (extent: ModelExtent, shape: ModelShape, verticalExaggeration: number, frameWidth: number, frameHeight: number) => {
      const activeMeshData = frameMeshData(extent);
      const { east: gridEast, north: gridNorth } = loadState.model.grid.sample_spacing_m;
      const spanX = Math.max(gridEast, activeMeshData.bounds.maxX - activeMeshData.bounds.minX);
      const spanZ = Math.max(gridNorth, activeMeshData.bounds.maxZ - activeMeshData.bounds.minZ);
      const centerX = (activeMeshData.bounds.minX + activeMeshData.bounds.maxX) / 2;
      const centerZ = (activeMeshData.bounds.minZ + activeMeshData.bounds.maxZ) / 2;
      const supportData = volumeSupportVariants?.[extent];
      const baseY = (supportData?.baseElevationM ?? activeMeshData.minimumElevationM ?? 0) - activeMeshData.referenceElevationM;
      const minimumSurfaceY = (activeMeshData.minimumElevationM ?? 0) - activeMeshData.referenceElevationM;
      const maximumY = (activeMeshData.maximumElevationM ?? 0) - activeMeshData.referenceElevationM;
      const lowerY = (shape === "volume" ? baseY : minimumSurfaceY) * verticalExaggeration;
      const upperY = maximumY * verticalExaggeration;
      const target = new THREE.Vector3(centerX, (lowerY + upperY) / 2, centerZ);
      const radius = Math.max(1, Math.hypot(spanX / 2, spanZ / 2, (upperY - lowerY) / 2));
      const aspect = Math.max(0.1, frameWidth / frameHeight);
      const verticalFov = THREE.MathUtils.degToRad(camera.fov);
      const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * aspect);
      const limitingHalfFov = Math.min(verticalFov, horizontalFov) / 2;
      const distance = radius / Math.sin(limitingHalfFov) * 1.12;
      const direction = new THREE.Vector3(0.72, 0.82, 0.92).normalize();
      return { target, position: target.clone().addScaledVector(direction, distance), radius, distance, spanX, spanZ };
    };
    const initialFrame = cameraFrame(modelExtentRef.current, modelShapeRef.current, exaggerationRef.current, width, height);
    let restoredPose = false;
    try {
      if (window.sessionStorage.getItem("cv-gis-isolated-terrain-camera-pending") === "true") {
        const saved = JSON.parse(window.sessionStorage.getItem("cv-gis-isolated-terrain-camera-pose") ?? "null") as {
          direction?: number[]; up?: number[]; distanceRatio?: number;
        } | null;
        const distanceRatio = saved?.distanceRatio;
        if (saved?.direction?.length === 3 && saved.up?.length === 3
          && [...saved.direction, ...saved.up, saved.distanceRatio].every((value) => typeof value === "number" && Number.isFinite(value))
          && typeof distanceRatio === "number" && distanceRatio > 0) {
          const direction = new THREE.Vector3(saved.direction[0], saved.direction[1], saved.direction[2]).normalize();
          camera.up.set(saved.up[0], saved.up[1], saved.up[2]).normalize();
          camera.position.copy(initialFrame.target).addScaledVector(direction, initialFrame.radius * distanceRatio);
          restoredPose = true;
        }
        window.sessionStorage.removeItem("cv-gis-isolated-terrain-camera-pending");
      }
    } catch { /* use the default framing if the prior camera pose cannot be restored */ }
    if (!restoredPose) camera.position.copy(initialFrame.position);
    camera.lookAt(initialFrame.target);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.target.copy(initialFrame.target);
    controls.enableDamping = false;
    controls.screenSpacePanning = true;
    controls.minDistance = Math.max(0.5, initialFrame.radius * 0.08);
    const contextFrame = cameraFrame("context", modelShapeRef.current, exaggerationRef.current, width, height);
    const isolatedFrame = cameraFrame("isolated", modelShapeRef.current, exaggerationRef.current, width, height);
    controls.maxDistance = Math.max(contextFrame.distance, isolatedFrame.distance) * 7;
    controls.minPolarAngle = 0.08;
    controls.maxPolarAngle = Math.PI / 2 - 0.02;
    controls.update();

    const render = () => {
      if (!rendererRef.current || frameRequestRef.current !== null) return;
      frameRequestRef.current = requestAnimationFrame(() => {
        frameRequestRef.current = null;
        renderer.render(scene, camera);
      });
    };
    const resetView = () => {
      const nextWidth = Math.max(1, host.clientWidth);
      const nextHeight = Math.max(1, host.clientHeight);
      const frame = cameraFrame(modelExtentRef.current, modelShapeRef.current, exaggerationRef.current, nextWidth, nextHeight);
      camera.up.set(0, 1, 0);
      camera.position.copy(frame.position);
      controls.target.copy(frame.target);
      controls.minDistance = Math.max(0.5, frame.radius * 0.08);
      controls.maxDistance = frame.distance * 7;
      controls.update();
      camera.lookAt(frame.target);
      updateNorth();
      render();
    };
    const topView = () => {
      const nextWidth = Math.max(1, host.clientWidth);
      const nextHeight = Math.max(1, host.clientHeight);
      const frame = cameraFrame(modelExtentRef.current, modelShapeRef.current, exaggerationRef.current, nextWidth, nextHeight);
      const horizontalRadius = Math.max(frame.spanX, frame.spanZ) / 2;
      const verticalFov = THREE.MathUtils.degToRad(camera.fov);
      const horizontalFov = 2 * Math.atan(Math.tan(verticalFov / 2) * Math.max(0.1, nextWidth / nextHeight));
      const limitingHalfFov = Math.min(verticalFov, horizontalFov) / 2;
      const overheadDistance = Math.max(frame.distance * 0.82, horizontalRadius / Math.sin(limitingHalfFov) * 1.16);
      camera.up.set(0, 0, -1);
      camera.position.set(frame.target.x, frame.target.y + overheadDistance, frame.target.z);
      controls.target.copy(frame.target);
      controls.minDistance = Math.max(0.5, frame.radius * 0.08);
      controls.maxDistance = Math.max(contextFrame.distance, isolatedFrame.distance) * 7;
      controls.update();
      camera.lookAt(frame.target);
      updateNorth();
      render();
    };
    const updateNorth = () => {
      const origin = new THREE.Vector3(0, 0, 0).project(camera);
      const north = new THREE.Vector3(0, 0, -1).project(camera);
      const dx = north.x - origin.x;
      const dy = -(north.y - origin.y);
      const angle = Math.atan2(dx, -dy) * 180 / Math.PI;
      northIndicatorRef.current?.style.setProperty("--north-rotation", `${angle}deg`);
    };
    const handleControlsChange = () => {
      updateNorth();
      try {
        const currentFrame = cameraFrame(modelExtentRef.current, modelShapeRef.current, exaggerationRef.current, Math.max(1, host.clientWidth), Math.max(1, host.clientHeight));
        const direction = camera.position.clone().sub(controls.target).normalize();
        const up = camera.up.clone().normalize();
        window.sessionStorage.setItem("cv-gis-isolated-terrain-camera-pose", JSON.stringify({
          direction: direction.toArray(), up: up.toArray(), distanceRatio: camera.position.distanceTo(controls.target) / currentFrame.radius,
        }));
      } catch { /* camera interaction remains available without session storage */ }
      render();
    };
    controls.addEventListener("change", handleControlsChange);
    sceneRef.current = scene;
    cameraRef.current = camera;
    resetViewRef.current = resetView;
    topViewRef.current = topView;

    const resizeObserver = new ResizeObserver(() => {
      const nextWidth = Math.max(1, host.clientWidth);
      const nextHeight = Math.max(1, host.clientHeight);
      camera.aspect = nextWidth / nextHeight;
      camera.updateProjectionMatrix();
      renderer.setSize(nextWidth, nextHeight, false);
      render();
    });
    resizeObserver.observe(host);
    const handleContextLost = (event: Event) => {
      event.preventDefault();
      setRendererError("Se perdió el contexto gráfico. Puedes intentar crear de nuevo el visor.");
    };
    const handleContextRestored = () => {
      setRendererError(null);
      render();
    };
    renderer.domElement.addEventListener("webglcontextlost", handleContextLost);
    renderer.domElement.addEventListener("webglcontextrestored", handleContextRestored);
    renderer.setSize(width, height, false);
    updateNorth();
    render();

    return () => {
      resizeObserver.disconnect();
      controls.removeEventListener("change", handleControlsChange);
      controls.dispose();
      renderer.domElement.removeEventListener("webglcontextlost", handleContextLost);
      renderer.domElement.removeEventListener("webglcontextrestored", handleContextRestored);
      if (frameRequestRef.current !== null) cancelAnimationFrame(frameRequestRef.current);
      frameRequestRef.current = null;
      Object.values(surfaceMeshes).forEach((terrainMesh) => terrainMesh?.geometry.dispose());
      Object.values(overlayGeometries).forEach((geometry) => geometry?.dispose());
      material.dispose();
      boundaryMaterial.dispose();
      boundaryTexture.dispose();
      Object.values(wireframes).forEach((wireframe) => wireframe?.geometry.dispose());
      wireframeMaterial.dispose();
      for (const contourLine of [contourMinorRef.current, contourMajorRef.current]) {
        if (contourLine) contourLine.geometry.dispose();
      }
      contourMinorMaterialRef.current?.dispose();
      contourMajorMaterialRef.current?.dispose();
      contourMinorRef.current = null;
      contourMajorRef.current = null;
      contourMinorMaterialRef.current = null;
      contourMajorMaterialRef.current = null;
      contourAttachedRef.current = null;
      for (const textureGroup of Object.values(textureGroupsRef.current)) {
        textureGroup?.traverse((child) => {
          if (!(child instanceof THREE.Mesh)) return;
          if (!textureGroup.name.startsWith("topography:")) child.geometry.dispose();
          const materials = Array.isArray(child.material) ? child.material : [child.material];
          materials.forEach((overlayMaterial) => {
            if (overlayMaterial instanceof THREE.MeshBasicMaterial || overlayMaterial instanceof THREE.MeshStandardMaterial) overlayMaterial.map?.dispose();
            overlayMaterial.dispose();
          });
        });
      }
      Object.values(textureControllersRef.current).forEach((controller) => controller?.abort());
      textureControllersRef.current = {};
      textureRequestKeysRef.current = {};
      textureGroupsRef.current = {};
      textureMaterialsRef.current = {};
      elevationTextureScaleRef.current = null;
      overlayGeometriesRef.current = {};
      for (const supportGroup of Object.values(supportGroups)) {
        for (const child of supportGroup?.children ?? []) {
          if (child instanceof THREE.Mesh) child.geometry.dispose();
        }
      }
      wallMaterial.dispose();
      baseMaterial.dispose();
      terrainGroup.clear();
      scene.clear();
      renderer.dispose();
      renderer.domElement.remove();
      rendererRef.current = null;
      sceneRef.current = null;
      cameraRef.current = null;
      modelGroupRef.current = null;
      variantGroupsRef.current = {};
      supportGroupsRef.current = {};
      boundaryMaterialRef.current = null;
      supportWallMaterialRef.current = null;
      supportBaseMaterialRef.current = null;
      wireframeMaterialRef.current = null;
      boundaryTextureRef.current = null;
      boundaryCanvasRef.current = null;
      boundaryMeshRef.current = null;
      wireframesRef.current = {};
      ambientLightRef.current = null;
      directionalLightRef.current = null;
      resetViewRef.current = null;
      topViewRef.current = null;
    };
  }, [loadState, meshBuildResult, rendererVersion, volumeSupportVariants, hasRenderableMesh]);

  useEffect(() => {
    try { window.sessionStorage.setItem(TERRAIN_TEXTURES_STORAGE_KEY, JSON.stringify(textureState)); } catch { /* the model still works without saved display preferences */ }
  }, [textureState]);

  useEffect(() => {
    for (const [id, group] of Object.entries(textureGroupsRef.current) as Array<[TerrainTextureLayer, THREE.Group]>) {
      const opacity = id === "imagery" ? textureState.imageryOpacity / 100
        : id === "nasa" ? nasaOpacityRatio(textureState.nasaOpacity)
          : id === "solar" ? textureState.solarOpacity / 100
            : id.startsWith("topography:") ? textureState.topographicOpacities[id.slice(11) as TopographicLayerId] / 100
              : textureState.geographicOpacities[id.slice(11) as GeographicOverlayId] / 100;
      group.traverse((child) => {
        if (!(child instanceof THREE.Mesh)) return;
        const materials = Array.isArray(child.material) ? child.material : [child.material];
        materials.forEach((material) => { material.opacity = opacity; });
      });
    }
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [textureState.imageryOpacity, textureState.nasaOpacity, textureState.solarOpacity, textureState.topographicOpacities, textureState.geographicOpacities]);

  useEffect(() => {
    for (const id of Object.keys(TOPOGRAPHIC_LAYERS) as TopographicLayerId[]) {
      const group = textureGroupsRef.current[`topography:${id}`];
      if (group) group.visible = textureState.topographicVisibility[id];
    }
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [textureState.topographicVisibility]);

  useEffect(() => {
    if (loadState.status !== "ready" || elevationTextureScaleRef.current === textureState.elevationScaleMode) return;
    const material = textureMaterialsRef.current["topography:elevation"];
    if (!material) return;
    const texture = createElevationTexture(loadState.model, textureState.elevationScaleMode);
    if (!texture) return;
    material.map?.dispose();
    material.map = texture;
    material.needsUpdate = true;
    elevationTextureScaleRef.current = textureState.elevationScaleMode;
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [loadState, textureState.elevationScaleMode, rendererVersion]);

  useEffect(() => {
    for (const [id, group] of Object.entries(textureGroupsRef.current) as Array<[TerrainTextureLayer, THREE.Group]>) {
      const layerId: CartographicLayerId = id === "imagery" ? "high-resolution-imagery" : id === "nasa" ? "nasa-observation" : id === "solar" ? SOLAR_CARTOGRAPHIC_LAYER_ID : id;
      const renderOrder = cartographicLayerRenderOrder(cartographicLayerOrder, layerId);
      group.traverse((child) => { if (child instanceof THREE.Mesh) child.renderOrder = renderOrder; });
    }
    const contourRenderOrder = cartographicLayerRenderOrder(cartographicLayerOrder, GLOBAL_CONTOUR_LAYER.id);
    for (const line of [contourMinorRef.current, contourMajorRef.current]) {
      if (line) line.renderOrder = contourRenderOrder;
    }
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [cartographicLayerOrder]);

  useEffect(() => {
    const model = loadState.status === "ready" ? loadState.model : null;
    const terrainGroup = modelGroupRef.current;
    const variants = meshVariants;
    if (!model || !terrainGroup || !variants || !rendererRef.current || !sceneRef.current) return;
    let active = true;

    const removeTextureLayer = (id: TerrainTextureLayer, cancelPending = true) => {
      if (cancelPending) {
        textureControllersRef.current[id]?.abort();
        delete textureControllersRef.current[id];
        delete textureRequestKeysRef.current[id];
      }
      const old = textureGroupsRef.current[id];
      if (old) {
        terrainGroup.remove(old);
        old.traverse((child) => {
          if (!(child instanceof THREE.Mesh)) return;
          child.geometry.dispose();
          const materials = Array.isArray(child.material) ? child.material : [child.material];
          materials.forEach((material) => {
            if (material instanceof THREE.MeshBasicMaterial) material.map?.dispose();
            material.dispose();
          });
        });
      }
      delete textureGroupsRef.current[id];
      delete textureMaterialsRef.current[id];
      scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
    };

    const showTextureLayer = async (id: TerrainTextureLayer, request: TerrainTextureRequest) => {
      const { opacity: _opacity, ...requestSource } = request;
      const requestKey = `${id}:${JSON.stringify(requestSource)}:${model.analysis_id}:${rendererVersion}`;
      if (textureGroupsRef.current[id] && textureRequestKeysRef.current[id] === requestKey) return;
      if (textureControllersRef.current[id] && textureRequestKeysRef.current[id] === requestKey) return;
      textureControllersRef.current[id]?.abort();
      const controller = new AbortController();
      textureControllersRef.current[id] = controller;
      textureRequestKeysRef.current[id] = requestKey;
      if (id === "nasa" && textureGroupsRef.current[id]) removeTextureLayer(id, false);
      setTextureStatus((current) => ({ ...current, [id]: "loading" }));
      const selectedData = variants[modelExtentRef.current].data ?? variants.isolated.data ?? variants.context.data;
      if (!selectedData) {
        delete textureControllersRef.current[id];
        delete textureRequestKeysRef.current[id];
        setTextureStatus((current) => ({ ...current, [id]: "unavailable" }));
        return;
      }
      try {
        const result = await buildTerrainMapTexture(model, request, controller.signal);
        if (!active || controller.signal.aborted || textureControllersRef.current[id] !== controller) return;
        const texture = new THREE.CanvasTexture(result.canvas);
        texture.flipY = true;
        texture.channel = 0;
        texture.colorSpace = THREE.SRGBColorSpace;
        texture.wrapS = THREE.ClampToEdgeWrapping;
        texture.wrapT = THREE.ClampToEdgeWrapping;
        texture.minFilter = THREE.LinearMipmapLinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = true;
        texture.needsUpdate = true;
        const latestOpacity = id === "imagery" ? textureStateRef.current.imageryOpacity
          : id === "nasa" ? textureStateRef.current.nasaOpacity
            : id === "solar" ? textureStateRef.current.solarOpacity
              : textureStateRef.current.geographicOpacities[id.slice(11) as GeographicOverlayId];
        const root = new THREE.Group();
        root.name = `${id} georeferenced overlay`;
        for (const extent of ["isolated", "context"] as const) {
          const data = variants[extent].data;
          const geometry = overlayGeometriesRef.current[extent];
          if (!data || data.triangleCount === 0 || !geometry) continue;
          const projectedGeometry = geometry.clone();
          projectedGeometry.setAttribute("uv", new THREE.BufferAttribute(terrainTextureUvForMesh(model, data, result.mercatorExtent), 2));
          const material = new THREE.MeshBasicMaterial({
            map: texture,
            transparent: true,
            opacity: id === "nasa" ? nasaOpacityRatio(latestOpacity) : latestOpacity / 100,
            depthWrite: false,
            depthTest: true,
            polygonOffset: true,
            polygonOffsetFactor: -1,
            polygonOffsetUnits: -1,
            side: THREE.FrontSide,
            toneMapped: false,
          });
          const overlay = new THREE.Mesh(projectedGeometry, material);
          overlay.name = `${id} ${extent} texture`;
          const stackLayerId: CartographicLayerId = id === "imagery" ? "high-resolution-imagery" : id === "nasa" ? "nasa-observation" : id === "solar" ? SOLAR_CARTOGRAPHIC_LAYER_ID : id;
          overlay.renderOrder = cartographicLayerRenderOrder(cartographicLayerOrderRef.current, stackLayerId);
          const extentGroup = new THREE.Group();
          extentGroup.name = extent;
          extentGroup.visible = extent === modelExtentRef.current;
          extentGroup.add(overlay);
          root.add(extentGroup);
          textureMaterialsRef.current[id] = material;
        }
        if (textureGroupsRef.current[id]) removeTextureLayer(id, false);
        textureGroupsRef.current[id] = root;
        textureRequestKeysRef.current[id] = requestKey;
        delete textureControllersRef.current[id];
        terrainGroup.add(root);
        if (id === "nasa" && !result.coverageVerified) {
          setNasaDateNotice("NASA GIBS no publica una máscara Data/NoData para este producto; se muestra la fecha seleccionada sin inferir cobertura por píxeles oscuros.");
        }
        setTextureStatus((current) => ({
          ...current,
          [id]: id === "nasa" && !result.coverageVerified ? "unverified" : result.partialCoverage ? "partial" : "available",
        }));
        scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
      } catch (reason) {
        if (!active || controller.signal.aborted || textureControllersRef.current[id] !== controller
          || (reason instanceof DOMException && reason.name === "AbortError")) return;
        if (id === "nasa" && request.id === "nasa" && reason instanceof TerrainTextureNoCoverageError
          && textureStateRef.current.nasaDate === "latest" && nasaProductHasNoDataMask(request.product)) {
          const latestDate = nasaDatesRef.current.at(-1) ?? request.date;
          setAutomaticNasaResolution({
            productId: request.product, modelKey: model.analysis_id, latestDate,
            attemptedDate: request.date, status: "searching", date: request.date,
          });
          const search = await findPreviousNasaObservation(request.product, nasaDatesRef.current, request.date,
            terrainNasaProbeCoordinates(model), controller.signal, NASA_AUTOMATIC_LOOKBACK_DAYS).catch(() => ({ status: "error" as const }));
          if (!active || controller.signal.aborted || textureControllersRef.current[id] !== controller) return;
          delete textureControllersRef.current[id];
          delete textureRequestKeysRef.current[id];
          if (search.status === "found") {
            setAutomaticNasaResolution({
              productId: request.product, modelKey: model.analysis_id, latestDate,
              attemptedDate: request.date, status: "resolved", date: search.date,
            });
            setNasaDateNotice(`Última publicada: ${latestDate}. Se visualiza ${search.date}, la fecha más reciente con observaciones en esta superficie.`);
            setTextureStatus((current) => ({ ...current, nasa: "loading" }));
          } else if (search.status === "no-coverage") {
            setAutomaticNasaResolution({
              productId: request.product, modelKey: model.analysis_id, latestDate,
              attemptedDate: request.date, status: "none", date: null,
            });
            setNasaDateNotice(`No hay observaciones en esta superficie dentro de las últimas ${NASA_AUTOMATIC_LOOKBACK_DAYS} fechas consultadas desde ${latestDate}. La textura NASA se ocultó; puedes elegir otra fecha manualmente.`);
            setTextureStatus((current) => ({ ...current, nasa: "no-observations" }));
          } else if (search.status === "unverified") {
            setAutomaticNasaResolution({
              productId: request.product, modelKey: model.analysis_id, latestDate,
              attemptedDate: request.date, status: "unverified", date: request.date,
            });
            setNasaDateNotice("No se puede confirmar la cobertura de fechas anteriores para este producto; se conserva la fecha actual.");
            setTextureStatus((current) => ({ ...current, nasa: "unverified" }));
          } else {
            setAutomaticNasaResolution({
              productId: request.product, modelKey: model.analysis_id, latestDate,
              attemptedDate: request.date, status: "error", date: request.date,
            });
            setNasaDateNotice("No se pudo consultar la disponibilidad de fechas anteriores en NASA GIBS. Se mantiene la fecha actual.");
            setTextureStatus((current) => ({ ...current, nasa: "error" }));
          }
          return;
        }
        delete textureControllersRef.current[id];
        delete textureRequestKeysRef.current[id];
        setTextureStatus((current) => ({
          ...current,
          [id]: id === "nasa" && reason instanceof TerrainTextureNoCoverageError ? "no-observations" : "error",
        }));
      }
    };
    const runLayer = (id: TerrainTextureLayer, request: TerrainTextureRequest | null, status: TextureLayerStatus = "idle") => {
      if (request) {
        void showTextureLayer(id, request);
        return;
      }
      if (status === "idle" || status === "unavailable" || id === "nasa") removeTextureLayer(id);
      else {
        textureControllersRef.current[id]?.abort();
        delete textureControllersRef.current[id];
      }
      setTextureStatus((current) => ({ ...current, [id]: status }));
    };
    textureLayerRunnerRef.current = runLayer;

    return () => {
      active = false;
      Object.values(textureControllersRef.current).forEach((controller) => controller?.abort());
      textureControllersRef.current = {};
      textureLayerRunnerRef.current = null;
    };
  }, [loadState, meshVariants, rendererVersion]);

  useEffect(() => {
    const runner = textureLayerRunnerRef.current;
    if (!runner || loadState.status !== "ready") return;
    if (!textureState.imageryVisible) runner("imagery", null);
    else {
      const source = resolveTerrainImagerySource(loadState.model, textureState.imageryMode, 16);
      if (!source) runner("imagery", null, "unavailable");
      else runner("imagery", { id: source, opacity: textureState.imageryOpacity });
    }
  }, [loadState, meshVariants, rendererVersion, textureState.imageryVisible, textureState.imageryMode, textureState.imageryOpacity]);

  useEffect(() => {
    const runner = textureLayerRunnerRef.current;
    if (!runner || loadState.status !== "ready") return;
    if (!textureState.nasaVisible) runner("nasa", null);
    else if (nasaDateAvailability.loading) runner("nasa", null, "loading");
    else if (nasaDateAvailability.error) runner("nasa", null, "error");
    else if (nasaDateAvailability.catalogEmpty || !nasaDateIsAvailable || !effectiveNasaDate) runner("nasa", null, "no-observations");
    else runner("nasa", { id: "nasa", opacity: textureState.nasaOpacity, product: textureState.nasaProduct, date: effectiveNasaDate });
  }, [effectiveNasaDate, loadState, meshVariants, nasaDateAvailability.catalogEmpty, nasaDateAvailability.error, nasaDateAvailability.loading, nasaDateIsAvailable, nasaRetryRevision, rendererVersion, textureState.nasaOpacity, textureState.nasaProduct, textureState.nasaVisible]);

  useEffect(() => {
    const runner = textureLayerRunnerRef.current;
    if (!runner || loadState.status !== "ready") return;
    if (!textureState.solarVisible) runner("solar", null);
    else if (!solarProduct?.cartographic.eligible || !solarProduct.cartographic.available
      || !solarProduct.cartographic.wms_service_url || !solarProduct.cartographic.wms_layer_name) {
      runner("solar", null, "unavailable");
    } else {
      runner("solar", {
        id: "solar",
        opacity: textureState.solarOpacity,
        productId: solarProduct.id,
        serviceUrl: appPath(solarProduct.cartographic.wms_service_url),
        layerName: solarProduct.cartographic.wms_layer_name,
        title: solarProduct.title,
        attribution: solarProduct.attribution,
      });
    }
  }, [loadState, meshVariants, rendererVersion, solarProduct, textureState.solarOpacity, textureState.solarVisible]);

  useEffect(() => {
    const runner = textureLayerRunnerRef.current;
    if (!runner || loadState.status !== "ready") return;
    (Object.keys(GEOGRAPHIC_OVERLAYS) as GeographicOverlayId[]).forEach((overlay) => {
      const id = `geographic:${overlay}` as const;
      if (!textureState.geographicVisibility[overlay]) runner(id, null);
      else runner(id, { id: "geographic-overlay", opacity: textureState.geographicOpacities[overlay], overlay });
    });
  }, [loadState, meshVariants, rendererVersion, textureState.geographicVisibility, textureState.geographicOpacities]);

  useEffect(() => {
    modelShapeRef.current = modelShape;
    for (const extent of ["isolated", "context"] as const) {
      const isActiveExtent = extent === modelExtentRef.current;
      const supportGroup = supportGroupsRef.current[extent];
      if (supportGroup) supportGroup.visible = isActiveExtent && modelShape === "volume";
    }
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [modelShape]);

  useEffect(() => {
    modelExtentRef.current = modelExtent;
    for (const extent of ["isolated", "context"] as const) {
      const active = extent === modelExtent;
      const variantGroup = variantGroupsRef.current[extent];
      const supportGroup = supportGroupsRef.current[extent];
      const wireframe = wireframesRef.current[extent];
      if (variantGroup) variantGroup.visible = active;
      if (supportGroup) supportGroup.visible = active && modelShapeRef.current === "volume";
      if (wireframe) wireframe.visible = active && showTriangularMeshRef.current;
      for (const textureGroup of Object.values(textureGroupsRef.current)) {
        const extentGroup = textureGroup?.children.find((child) => child instanceof THREE.Group && child.name === extent);
        if (extentGroup) extentGroup.visible = active;
      }
    }
    if (boundaryMeshRef.current) boundaryMeshRef.current.visible = modelExtent === "context" && boundaryModeRef.current !== "hidden";
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [modelExtent]);

  useEffect(() => {
    boundaryModeRef.current = boundaryMode;
    const model = loadState.status === "ready" ? loadState.model : null;
    const canvas = boundaryCanvasRef.current;
    const texture = boundaryTextureRef.current;
    if (model && canvas && texture) {
      drawAlternativeBoundary(canvas, model, boundaryMode);
      texture.needsUpdate = true;
    }
    if (boundaryMeshRef.current) boundaryMeshRef.current.visible = modelExtentRef.current === "context" && boundaryMode !== "hidden";
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [boundaryMode, loadState]);

  useEffect(() => {
    showTriangularMeshRef.current = showTriangularMesh;
    for (const extent of ["isolated", "context"] as const) {
      const wireframe = wireframesRef.current[extent];
      if (wireframe) wireframe.visible = extent === modelExtentRef.current && showTriangularMesh;
    }
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [showTriangularMesh]);

  useEffect(() => {
    try {
      window.sessionStorage.setItem(MODEL_SHAPE_STORAGE_KEY, modelShape);
      window.sessionStorage.setItem(MODEL_EXTENT_STORAGE_KEY, modelExtent);
      window.sessionStorage.setItem(MODEL_BOUNDARY_STORAGE_KEY, boundaryMode);
      window.sessionStorage.setItem(MODEL_WIREFRAME_STORAGE_KEY, String(showTriangularMesh));
      window.sessionStorage.setItem(MODEL_EXAGGERATION_STORAGE_KEY, String(exaggeration));
      window.sessionStorage.setItem(MODEL_CONTOURS_STORAGE_KEY, String(showContours));
      window.sessionStorage.setItem(MODEL_CONTOUR_INTERVAL_STORAGE_KEY, contourIntervalChoice);
      window.sessionStorage.setItem(MODEL_CONTOUR_MAJORS_STORAGE_KEY, String(emphasizeMajorContours));
      window.sessionStorage.setItem(MODEL_CONTOUR_OPACITY_STORAGE_KEY, String(contourOpacity));
    } catch {
      // The current view still works when session storage is unavailable.
    }
  }, [modelShape, modelExtent, boundaryMode, showTriangularMesh, exaggeration, showContours, contourIntervalChoice, emphasizeMajorContours, contourOpacity]);

  useEffect(() => {
    exaggerationRef.current = exaggeration;
    const group = modelGroupRef.current;
    if (!group) return;
    group.scale.y = exaggeration;
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [exaggeration]);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    event.stopPropagation();
    const target = event.target instanceof HTMLElement ? event.target : null;
    if (event.altKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")
      && !target?.closest("input, textarea, select, [contenteditable='true'], [role='textbox']")
      && !canvasHostRef.current?.contains(target)) {
      const index = navigationItems.findIndex((item) => item.id === navigationId);
      const next = navigationItems[index + (event.key === "ArrowLeft" ? -1 : 1)];
      if (next) {
        event.preventDefault();
        try { window.sessionStorage.setItem("cv-gis-isolated-terrain-camera-pending", "true"); } catch { /* camera reset is still available */ }
        onNavigate?.(next.id);
      }
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, a[href], [tabindex]:not([tabindex='-1'])",
    ));
    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialog)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const model = loadState.status === "ready" ? loadState.model : null;
  const themeAvailability = availableThematicThemes(model);
  const derivativeUnavailableReason = loadState.status === "ready" ? loadState.derivativesUnavailableReason : null;
  const topographicAvailability: Record<TopographicLayerId, boolean> = {
    elevation: Boolean(model), hillshade: Boolean(model), ...themeAvailability,
  };
  const topographicStatus: Record<TopographicLayerId, string> = {
    elevation: model ? "Disponible" : "Consultando el modelo…",
    hillshade: model ? "Disponible" : "Consultando el modelo…",
    slope: !model ? "Consultando el modelo…" : themeAvailability.slope ? "Disponible" : "Sin muestras válidas",
    aspect: !model ? "Consultando el modelo…" : themeAvailability.aspect ? "Disponible" : "Sin muestras válidas",
  };
  const derivativeSource = model?.schema_version === "1.1"
    ? `${model.derivatives.source} · ${model.derivatives.algorithm} · resolución ${formatMeters(model.derivatives.source_resolution_m.east)} × ${formatMeters(model.derivatives.source_resolution_m.north)}`
    : derivativeUnavailableReason ?? "Derivados no incluidos en este modelo.";
  const derivativeSampling = model?.schema_version === "1.1"
    ? model.derivatives.sampling_method === "native_pixel_centres" ? "centros de píxel nativos" : "vecino más próximo en centros comunes"
    : "muestreo no disponible";
  const slopeCoverageInfo = model?.schema_version === "1.1"
    ? `${model.derivatives.slope.coverage.valid_samples} de ${model.derivatives.slope.coverage.total_samples} muestras; ${numberFormat.format(model.derivatives.slope.coverage.fraction_of_elevation_samples_covered * 100)} % de las muestras con elevación. Solapamiento ${model.derivatives.slope.coverage.valid_with_elevation_samples} / ${model.derivatives.slope.coverage.elevation_valid_samples}.`
    : "";
  const aspectCoverageInfo = model?.schema_version === "1.1"
    ? `${model.derivatives.aspect.coverage.valid_samples} de ${model.derivatives.aspect.coverage.total_samples} muestras; ${numberFormat.format(model.derivatives.aspect.coverage.fraction_of_elevation_samples_covered * 100)} % de las muestras con elevación. ${model.derivatives.aspect.coverage.directional_samples} direccionales y ${model.derivatives.aspect.coverage.flat_samples} planas. Umbral de plano ≤ ${numberFormat.format(model.derivatives.flat_slope_threshold_percent)} %.`
    : "";
  const topographicInfo: Record<TopographicLayerId, string> = {
    elevation: `${TOPOGRAPHIC_LAYERS.elevation.description}.`,
    hillshade: `${TOPOGRAPHIC_LAYERS.hillshade.description}. Sombreado de las normales de esta misma malla 3D con la iluminación de escena.`,
    slope: `${TOPOGRAPHIC_LAYERS.slope.description}. ${derivativeSource}; muestreo: ${derivativeSampling}. ${slopeCoverageInfo} Las muestras inválidas permanecen transparentes; la cobertura corresponde a la cuadrícula de visualización, no es una estadística zonal.`,
    aspect: `${TOPOGRAPHIC_LAYERS.aspect.description}. ${derivativeSource}; muestreo: ${derivativeSampling}. ${aspectCoverageInfo} Las muestras ausentes quedan transparentes; la cobertura corresponde a la cuadrícula de visualización, no es una estadística zonal.`,
  };
  const surfaceMissing = model && selectedMeshVariant?.data && selectedMeshVariant.data.triangleCount === 0;
  const coveragePercent = model ? numberFormat.format(model.coverage.valid_sample_fraction * 100) : "0";
  const elevationTicks = [ABSOLUTE_MODEL_ELEVATION_MIN_M, 0, ABSOLUTE_MODEL_ELEVATION_MAX_M].map((valueM) => ({
    valueM,
    position: (valueM - ABSOLUTE_MODEL_ELEVATION_MIN_M)
      / (ABSOLUTE_MODEL_ELEVATION_MAX_M - ABSOLUTE_MODEL_ELEVATION_MIN_M) * 100,
    label: `${integerFormat.format(valueM).replace("-", "−")} m`,
  }));
  const aspectCoverage = model?.schema_version === "1.1" ? model.derivatives.aspect.coverage : null;
  const slopeCoverage = model?.schema_version === "1.1" ? model.derivatives.slope.coverage : null;
  const derivativeWarnings = model?.schema_version === "1.1" ? model.derivatives.warnings : [];
  const activeTopographicLayers = (Object.keys(TOPOGRAPHIC_LAYERS) as TopographicLayerId[])
    .filter((id) => textureState.topographicVisibility[id] && topographicAvailability[id]);
  const hasOtherVisualLayer = textureState.imageryVisible || textureState.nasaVisible || textureState.solarVisible
    || (Object.keys(textureState.topographicVisibility) as TopographicLayerId[]).some((id) => id !== "elevation" && textureState.topographicVisibility[id]);
  const topographicElevationRequired = textureState.topographicVisibility.elevation && !hasOtherVisualLayer;
  const imageryAttributionSource = model ? resolveTerrainImagerySource(model, textureState.imageryMode, 16) : null;
  const activeAttributions = Array.from(new Set([
    model?.source ?? "Copernicus DEM GLO-30",
    textureState.imageryVisible && imageryAttributionSource
      ? `${HIGH_RESOLUTION_IMAGERY[imageryAttributionSource].attribution.replace(/<[^>]+>/g, "")} · ${HIGH_RESOLUTION_IMAGERY[imageryAttributionSource].license}` : "",
    textureState.nasaVisible
      ? `${SATELLITE_IMAGERY_SOURCES[textureState.nasaProduct].attribution.replace(/<[^>]+>/g, "")} · ${textureState.nasaDate === "latest" ? effectiveNasaDate ?? "última fecha disponible" : textureState.nasaDate}` : "",
    textureState.solarVisible && solarProduct ? `${solarProduct.attribution.replace(/<[^>]+>/g, "")} · ${solarProduct.license}` : "",
    activeTopographicLayers.some((id) => id === "slope" || id === "aspect") && model?.schema_version === "1.1" ? model.derivatives.source : "",
    Object.values(textureState.geographicVisibility).some(Boolean) ? "Natural Earth · QGIS Server local" : "",
    showContours ? `${GLOBAL_CONTOUR_LAYER.source} · DEM visual` : "",
  ].filter(Boolean)));
  const effectiveContourIntervalM = contourIntervalChoice === "auto"
    ? meshData?.minimumElevationM !== null && meshData?.minimumElevationM !== undefined && meshData.maximumElevationM !== null
      ? selectAutomaticContourInterval(meshData.minimumElevationM, meshData.maximumElevationM)
      : 20
    : Number(contourIntervalChoice);
  const contourStatus = showContours
    ? !contourSummary ? "Calculando…"
      : contourSummary.status === "ready" && contourSummary.segmentCount > 0
        ? `Equidistancia efectiva: ${formatMeters(contourSummary.intervalM)} · ${contourSummary.levels.length} niveles · ${contourSummary.majorLevelCount} cotas maestras.`
        : contourSummary.status === "ready"
          ? "Sin tramos de curva en esta cuadrícula."
          : contourSummary.status === "no_data"
            ? "La malla no contiene elevaciones válidas."
            : contourSummary.status === "no_levels"
              ? "No hay cotas de esta equidistancia en el rango del terreno."
              : "Demasiados niveles o segmentos; elige una equidistancia mayor."
    : null;
  const navigationIndex = navigationItems.findIndex((item) => item.id === navigationId);
  const navigateTerrain = (offset: -1 | 1) => {
    const next = navigationItems[navigationIndex + offset];
    if (!next || !onNavigate) return;
    try { window.sessionStorage.setItem("cv-gis-isolated-terrain-camera-pending", "true"); } catch { /* camera reset is still available */ }
    onNavigate(next.id);
  };
  const updateTextureState = (change: Partial<TerrainTextureState>) => setTextureState((current) => ensureVisualLayer({
    ...current,
    ...change,
    geographicVisibility: change.geographicVisibility ?? current.geographicVisibility,
    topographicVisibility: change.topographicVisibility ?? current.topographicVisibility,
    topographicOpacities: change.topographicOpacities ?? current.topographicOpacities,
  }));

  const changeNasaProduct = (productId: NasaGibsProductId) => {
    if (productId === textureState.nasaProduct) return;
    pendingNasaProductChangeRef.current = { productId, selection: textureState.nasaDate };
    setAutomaticNasaResolution(null);
    setNasaDateNotice(null);
    updateTextureState({ nasaProduct: productId });
  };
  const changeNasaDate = (date: NasaGibsDateSelection) => {
    if (!date) return;
    setAutomaticNasaResolution(null);
    setNasaDateNotice(null);
    updateTextureState({ nasaDate: date });
  };
  const retryNasa = () => {
    setAutomaticNasaResolution(null);
    setNasaRetryRevision((revision) => revision + 1);
    nasaDateAvailability.refresh();
  };

  useEffect(() => {
    const pending = pendingNasaProductChangeRef.current;
    if (!pending || pending.productId !== textureState.nasaProduct
      || nasaDateAvailability.productId !== textureState.nasaProduct
      || nasaDateAvailability.loading || nasaDateAvailability.error) return;
    const selection = preserveGibsDateForProductChange(pending.selection, nasaDateAvailability.dates);
    pendingNasaProductChangeRef.current = null;
    setTextureState((current) => current.nasaProduct === pending.productId && current.nasaDate !== selection
      ? { ...current, nasaDate: selection }
      : current);
    setNasaDateNotice(selection === "latest" && pending.selection !== "latest"
      ? "Fecha no publicada para este producto; se eligió la última disponible."
      : null);
  }, [nasaDateAvailability.dates, nasaDateAvailability.error, nasaDateAvailability.loading, nasaDateAvailability.productId, textureState.nasaProduct]);

  useEffect(() => {
    const today = new Date().toISOString().slice(0, 10);
    if (!textureState.nasaVisible || pendingNasaProductChangeRef.current
      || nasaDateAvailability.loading || nasaDateAvailability.error || nasaDateAvailability.catalogEmpty
      || textureState.nasaDate === "latest" || nasaDateAvailability.dates.includes(textureState.nasaDate)
      || textureState.nasaDate !== today) return;
    setTextureState((current) => current.nasaProduct === textureState.nasaProduct && current.nasaDate === today
      ? { ...current, nasaDate: "latest" }
      : current);
    setNasaDateNotice("La fecha de hoy aún no está publicada; se eligió la última disponible.");
  }, [nasaDateAvailability.catalogEmpty, nasaDateAvailability.dates, nasaDateAvailability.error, nasaDateAvailability.loading, textureState.nasaDate, textureState.nasaProduct, textureState.nasaVisible]);

  useEffect(() => {
    const cached = contourCacheRef.current;
    if (cached && (cached.model !== model || cached.meshData !== meshData)) {
      contourCacheRef.current = null;
      setContourSummary(null);
    }
  }, [model, meshData]);

  useEffect(() => {
    const group = modelGroupRef.current;
    if (!showContours || !model || !meshData || !group) return;

    let cached = contourCacheRef.current;
    if (!cached || cached.model !== model || cached.meshData !== meshData || cached.intervalM !== effectiveContourIntervalM) {
      const result = buildTerrainContours(model.grid, meshData, effectiveContourIntervalM);
      cached = { model, meshData, intervalM: effectiveContourIntervalM, result };
      contourCacheRef.current = cached;
    }
    setContourSummary(cached.result);

    const attached = contourAttachedRef.current;
    if (attached?.model === model && attached.meshData === meshData
      && attached.intervalM === effectiveContourIntervalM && attached.rendererVersion === rendererVersion) return;

    const spacing = Math.min(model.grid.sample_spacing_m.east, model.grid.sample_spacing_m.north);
    const verticalOffsetM = Math.max(0.005, spacing * 0.001);
    const updateLine = (
      current: THREE.LineSegments | null,
      positions: Float32Array,
      name: string,
      color: string,
    ): THREE.LineSegments | null => {
      if (!current && positions.length === 0) return null;
      const geometry = positions.length ? createContourGeometry(positions, verticalOffsetM) : new THREE.BufferGeometry();
      if (current) {
        current.geometry.dispose();
        current.geometry = geometry;
        return current;
      }
      const material = new THREE.LineBasicMaterial({
        color,
        transparent: true,
        opacity: 0.5,
        depthTest: true,
        depthWrite: false,
        toneMapped: false,
      });
      const line = new THREE.LineSegments(geometry, material);
      line.name = name;
      line.visible = false;
      const contourStackIndex = cartographicLayerOrderRef.current.indexOf(GLOBAL_CONTOUR_LAYER.id);
      line.renderOrder = 1.2 + Math.max(0, contourStackIndex) * 0.01;
      group.add(line);
      return line;
    };

    const baseColor = themeRef.current === "dark" ? "#d8e2df" : "#263c49";
    const masterColor = themeRef.current === "dark" ? "#fff0bd" : "#123144";
    const minorLine = updateLine(
      contourMinorRef.current,
      cached.result.minorPositions,
      "Terrain contour segments",
      baseColor,
    );
    const majorLine = updateLine(
      contourMajorRef.current,
      cached.result.majorPositions,
      "Terrain master contour segments",
      masterColor,
    );
    contourMinorRef.current = minorLine;
    contourMajorRef.current = majorLine;
    contourMinorMaterialRef.current = minorLine?.material as THREE.LineBasicMaterial | null ?? null;
    contourMajorMaterialRef.current = majorLine?.material as THREE.LineBasicMaterial | null ?? null;
    contourAttachedRef.current = { model, meshData, intervalM: effectiveContourIntervalM, rendererVersion };
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [showContours, model, meshData, effectiveContourIntervalM, rendererVersion]);

  useEffect(() => {
    const hasLines = showContours && contourSummary?.status === "ready" && contourSummary.segmentCount > 0;
    const minorMaterial = contourMinorMaterialRef.current;
    const majorMaterial = contourMajorMaterialRef.current;
    if (minorMaterial) {
      minorMaterial.color.set(theme === "dark" ? "#d8e2df" : "#263c49");
      minorMaterial.opacity = contourOpacity * 0.68;
    }
    if (majorMaterial) {
      majorMaterial.color.set(theme === "dark"
        ? (emphasizeMajorContours ? "#fff0bd" : "#d8e2df")
        : (emphasizeMajorContours ? "#123144" : "#263c49"));
      majorMaterial.opacity = contourOpacity * (emphasizeMajorContours ? 1 : 0.68);
    }
    if (contourMinorRef.current) contourMinorRef.current.visible = Boolean(hasLines && contourSummary && contourSummary.minorPositions.length > 0);
    if (contourMajorRef.current) contourMajorRef.current.visible = Boolean(hasLines && contourSummary && contourSummary.majorPositions.length > 0);
    scheduleSceneRender(rendererRef.current, sceneRef.current, cameraRef.current, frameRequestRef);
  }, [showContours, contourSummary, contourOpacity, emphasizeMajorContours, theme, rendererVersion]);

  const isolatedLoadingLayerIds: CartographicLayerId[] = loadState.status !== "ready" ? [] : [
    ...(textureState.imageryVisible && textureStatus.imagery === "loading" ? ["high-resolution-imagery" as const] : []),
    ...(textureState.nasaVisible && textureStatus.nasa === "loading" ? ["nasa-observation" as const] : []),
    ...(textureState.solarVisible && textureStatus.solar === "loading" ? [SOLAR_CARTOGRAPHIC_LAYER_ID] : []),
    ...((Object.keys(TOPOGRAPHIC_LAYERS) as TopographicLayerId[])
      .filter((id) => textureState.topographicVisibility[id] && textureStatus[`topography:${id}`] === "loading")
      .map((id) => `topography:${id}` as CartographicLayerId)),
    ...((Object.keys(GEOGRAPHIC_OVERLAYS) as GeographicOverlayId[])
      .filter((id) => textureState.geographicVisibility[id] && textureStatus[`geographic:${id}`] === "loading")
      .map((id) => `geographic:${id}` as CartographicLayerId)),
    ...(showContours && !contourSummary ? [GLOBAL_CONTOUR_LAYER.id] : []),
  ];
  const isolatedLoadingItems = isolatedLoadingLayerIds.map((id) => ({ id, label: cartographicLoadLabel(id), status: "active" as const }));

  return (
    <div
      className="isolated-terrain-backdrop"
      data-theme={theme}
      onClick={(event) => {
        event.stopPropagation();
        if (event.target === event.currentTarget) onClose();
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div
        ref={dialogRef}
        className="isolated-terrain-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="isolated-terrain-title"
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="isolated-terrain-header">
          <div className="isolated-terrain-title-wrap">
            <span className="isolated-terrain-icon"><Mountain size={17} aria-hidden="true" /></span>
            <div>
              <p>MODELO DE TERRENO 3D</p>
              <h2 id="isolated-terrain-title">{areaName}</h2>
              {modelContextLabel && <small className="isolated-terrain-context-label">{modelContextLabel}</small>}
            </div>
          </div>
          {navigationPosition && navigationPosition.total > 1 && (
            <nav className="isolated-terrain-navigation" aria-label="Alternativas geográficas">
              <button type="button" aria-label="Alternativa anterior" title="Alt + ←" disabled={navigationPosition.current <= 1} onClick={() => navigateTerrain(-1)}>
                <ArrowLeft size={15} aria-hidden="true" />
              </button>
              <span>{navigationPosition.current} de {navigationPosition.total}</span>
              <button type="button" aria-label="Alternativa siguiente" title="Alt + →" disabled={navigationPosition.current >= navigationPosition.total} onClick={() => navigateTerrain(1)}>
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            </nav>
          )}
          <button className="isolated-terrain-close" type="button" aria-label="Cerrar modelo 3D" onClick={onClose}>
            <X size={19} aria-hidden="true" />
          </button>
        </header>

        <div className="isolated-terrain-body">
          <section className="isolated-terrain-viewport" aria-label="Modelo tridimensional navegable del terreno">
            {model && hasRenderableMesh && (
              <div ref={canvasHostRef} className="isolated-terrain-canvas-host" />
            )}
            {model && hasRenderableMesh && <CartographicLoadingIndicator
              loads={isolatedLoadingItems}
              className="cartographic-loading-indicator--isolated"
            />}
            {loadState.status === "loading" && (
              <div className="isolated-terrain-state" role="status">
                <LoaderCircle size={20} className="spinner" aria-hidden="true" />
                <span>Cargando la cuadrícula Copernicus…</span>
              </div>
            )}
            {loadState.status === "error" && (
              <div className="isolated-terrain-state isolated-terrain-state--message" role="alert">
                <AlertCircle size={20} aria-hidden="true" />
                <span>{loadState.message}</span>
                <button type="button" className="isolated-terrain-retry" onClick={() => setRetryVersion((value) => value + 1)}>
                  <RefreshCw size={14} aria-hidden="true" /> Reintentar
                </button>
              </div>
            )}
            {meshBuildError && (
              <div className="isolated-terrain-state isolated-terrain-state--message" role="alert">
                <AlertCircle size={20} aria-hidden="true" />
                <span>{meshBuildError}</span>
              </div>
            )}
            {surfaceMissing && model && (
              <div className="isolated-terrain-state isolated-terrain-state--message" role="status">
                <AlertCircle size={20} aria-hidden="true" />
                <span>{model.coverage.availability === "no_data"
                  ? "La cuadrícula no contiene elevaciones válidas. La ausencia de datos no se representa como cota cero."
                  : modelExtent === "isolated"
                    ? "No hay triángulos de elevación válidos dentro del polígono seleccionado. La ausencia de datos no se representa como cota cero."
                    : "No hay triángulos de elevación válidos en la cuadrícula de entorno. La ausencia de datos no se representa como cota cero."}</span>
              </div>
            )}
            {rendererError && (
              <div className="isolated-terrain-state isolated-terrain-state--message" role="alert">
                <AlertCircle size={20} aria-hidden="true" />
                <span>{rendererError}</span>
                <button type="button" className="isolated-terrain-retry" onClick={() => setRendererVersion((value) => value + 1)}>
                  <RefreshCw size={14} aria-hidden="true" /> Reintentar visor
                </button>
              </div>
            )}
            {model && hasRenderableMesh && !rendererError && (
              <>
                <div className="isolated-terrain-north" aria-label="Flecha de norte de cuadrícula">
                  <span ref={northIndicatorRef}>↑</span>
                  <strong>N</strong>
                </div>
                <div className="isolated-terrain-view-actions">
                  <button type="button" className="isolated-terrain-top-view" onClick={() => topViewRef.current?.()} title="Ver el terreno desde arriba">
                    <ArrowUp size={14} aria-hidden="true" /> Vista superior
                  </button>
                  <button
                    type="button"
                    className="isolated-terrain-reset"
                    onClick={() => resetViewRef.current?.()}
                    title="Reiniciar la perspectiva del modelo"
                  >
                    <RotateCcw size={14} aria-hidden="true" /> Restablecer vista
                  </button>
                </div>
                <span className="isolated-terrain-hint">Arrastra para rotar · rueda o gesto para acercar · botón derecho o dos dedos para desplazar</span>
              </>
            )}
            {activeAttributions.length > 0 && <div className="isolated-terrain-attribution"><InfoTip label="Atribución cartográfica">{activeAttributions.join(" · ")}</InfoTip></div>}
          </section>

          <aside className="isolated-terrain-info" aria-label="Información del modelo">
            <div className="isolated-terrain-metric isolated-terrain-metric--primary">
              <span>Superficie de la alternativa</span>
              <strong>{formatArea(areaAreaM2)}</strong>
              <small>Medida de la ficha; no se recalcula aquí.</small>
            </div>

            <div className="isolated-terrain-shape-control" role="group" aria-label="Extensión del modelo 3D">
              <span>EXTENSIÓN DEL MODELO</span>
              <div className="isolated-terrain-shape-options">
                <button
                  type="button"
                  aria-pressed={modelExtent === "isolated"}
                  onClick={() => setModelExtent("isolated")}
                >Alternativa aislada</button>
                <button
                  type="button"
                  aria-pressed={modelExtent === "context"}
                  onClick={() => setModelExtent("context")}
                >Con entorno</button>
              </div>
            </div>

            <div className="isolated-terrain-shape-control" role="group" aria-label="Forma del modelo 3D">
              <span>FORMA DEL MODELO <InfoTip label="Grosor gráfico del volumen">Grosor gráfico: {formatMeters(volumeSupportData?.thicknessM)} bajo la cota mínima. Solo facilita la lectura visual; no representa profundidad geológica ni volumen real del terreno.</InfoTip></span>
              <div className="isolated-terrain-shape-options">
                <button
                  type="button"
                  aria-pressed={modelShape === "surface"}
                  onClick={() => setModelShape("surface")}
                >Superficie</button>
                <button
                  type="button"
                  aria-pressed={modelShape === "volume"}
                  onClick={() => setModelShape("volume")}
                >Volumen</button>
              </div>
            </div>

            <section className="isolated-terrain-map-textures" aria-label="Capas cartográficas del terreno">
              <CartographicLayerPanel mode="isolated" isolated={{
                loadingLayers: isolatedLoadingItems,
                imageryVisible: textureState.imageryVisible,
                imageryMode: textureState.imageryMode,
                imagerySource: imageryAttributionSource,
                imageryOpacity: textureState.imageryOpacity,
                imageryStatus: textureStatus.imagery === "loading" ? "loading" : textureStatus.imagery === "available" ? "available" : textureStatus.imagery === "partial" ? "partial" : textureStatus.imagery === "error" ? "error" : textureStatus.imagery === "unavailable" ? "no-coverage" : "disabled",
                onImageryVisibleChange: (value) => updateTextureState({ imageryVisible: value }),
                onImageryModeChange: (value) => updateTextureState({ imageryMode: value }),
                onImageryOpacityChange: (value) => updateTextureState({ imageryOpacity: value }),
                nasaVisible: textureState.nasaVisible,
                nasaProduct: textureState.nasaProduct,
                nasaDate: textureState.nasaDate,
                nasaOpacity: textureState.nasaOpacity,
                nasaStatus: currentAutomaticNasaResolution?.status === "searching" ? "loading" : textureStatus.nasa,
                onNasaVisibleChange: (value) => updateTextureState({ nasaVisible: value }),
                onNasaProductChange: changeNasaProduct,
                onNasaDateChange: changeNasaDate,
                nasaDates: nasaDateAvailability.dates,
                nasaDateLoading: nasaDateAvailability.loading,
                nasaDateError: nasaDateAvailability.error,
                nasaDateCatalogEmpty: nasaDateAvailability.catalogEmpty,
                effectiveNasaDate,
                nasaDateIsAvailable,
                nasaDateNotice,
                nasaDateErrorMessage: null,
                onNasaRetry: retryNasa,
                onNasaOpacityChange: (value) => updateTextureState({ nasaOpacity: value }),
                solarProduct,
                solarVisible: textureState.solarVisible,
                solarOpacity: textureState.solarOpacity,
                solarStatus: textureStatus.solar === "unverified" ? "error" : textureStatus.solar,
                onSolarVisibleChange: (value) => updateTextureState({ solarVisible: value }),
                onSolarOpacityChange: (value) => updateTextureState({ solarOpacity: value }),
                overlayVisibility: textureState.geographicVisibility,
                overlayOpacities: textureState.geographicOpacities,
                overlayStatus: {
                  boundaries: textureStatus["geographic:boundaries"] === "unverified" ? "error" : textureStatus["geographic:boundaries"],
                  localities: textureStatus["geographic:localities"] === "unverified" ? "error" : textureStatus["geographic:localities"],
                  rivers: textureStatus["geographic:rivers"] === "unverified" ? "error" : textureStatus["geographic:rivers"],
                  lakes: textureStatus["geographic:lakes"] === "unverified" ? "error" : textureStatus["geographic:lakes"],
                },
                onOverlayVisibilityChange: (id, value) => updateTextureState({ geographicVisibility: { ...textureState.geographicVisibility, [id]: value } }),
                onOverlayOpacityChange: (id, value) => updateTextureState({ geographicOpacities: { ...textureState.geographicOpacities, [id]: value } }),
                topographicVisibility: textureState.topographicVisibility,
                topographicOpacities: textureState.topographicOpacities,
                topographicAvailability,
                topographicStatus,
                topographicInfo,
                topographicElevationScaleMode: textureState.elevationScaleMode,
                topographicElevationRequired,
                onTopographicVisibilityChange: (id, value) => updateTextureState({ topographicVisibility: { ...textureState.topographicVisibility, [id]: value } }),
                onTopographicOpacityChange: (id, value) => updateTextureState({ topographicOpacities: { ...textureState.topographicOpacities, [id]: value } }),
                onTopographicElevationScaleModeChange: (mode) => updateTextureState({ elevationScaleMode: mode }),
                layerOrder: cartographicLayerOrder,
                onMoveLayer: onMoveCartographicLayer,
                onReorderLayer: onReorderCartographicLayer,
                contoursVisible: showContours,
                onContoursVisibleChange: setShowContours,
                contourInterval: contourIntervalChoice,
                onContourIntervalChange: (value) => setContourIntervalChoice(value as ContourIntervalChoice),
                contourOpacity: Math.round(contourOpacity * 100),
                onContourOpacityChange: (value) => setContourOpacity(value / 100),
                contourMajorLines: emphasizeMajorContours,
                onContourMajorLinesChange: setEmphasizeMajorContours,
                contourStatus,
              }} />
            </section>

            {derivativeUnavailableReason && model?.schema_version === "1.0" && (
              <div className="isolated-terrain-derivative-status" role="status">
                <strong>Derivados no disponibles</strong>
                <span>{derivativeUnavailableReason} Pendientes y orientación no están disponibles en esta visualización.</span>
                <button type="button" className="isolated-terrain-retry" onClick={() => setRetryVersion((value) => value + 1)}>
                  <RefreshCw size={13} aria-hidden="true" /> Reintentar derivados
                </button>
              </div>
            )}
            {activeTopographicLayers.map((id) => <div className={`isolated-terrain-legend isolated-terrain-legend--${id}`} key={id} aria-label={`Leyenda: ${TOPOGRAPHIC_LAYERS[id].title}`}>
              {id === "elevation" && <>
                {textureState.elevationScaleMode === "relative" ? <>
                  <span>Elevación relativa · metros</span>
                  <div className="isolated-terrain-legend-bar" style={{ background: legendGradient("natural") }} />
                  <div className="isolated-terrain-legend-range"><span>{formatMeters(model?.sampled_elevation_range_m?.minimum)}</span><span>{formatMeters(model?.sampled_elevation_range_m?.maximum)}</span></div>
                </> : <>
                  <span>Elevación absoluta · metros</span>
                  <div className="isolated-terrain-absolute-bar-wrap">
                    <div className="isolated-terrain-legend-bar" style={{ background: legendGradient("elevation") }} />
                    {elevationTicks.map((tick) => <span className="isolated-terrain-absolute-tick" key={tick.valueM} style={{ left: `${tick.position}%` }}><i /><small>{tick.label}</small></span>)}
                  </div>
                </>}
                {model?.coverage.availability === "partial" && <small>Los huecos NoData no reciben color ni triangulación.</small>}
              </>}
              {id === "hillshade" && <><span>Relieve sombreado</span><small>Sombreado monocromo por la luz de escena; sin unidad numérica.</small></>}
              {id === "slope" && model?.schema_version === "1.1" && <>
                <span>Pendiente · porcentaje</span>
                <div className="isolated-terrain-category-legend">{SLOPE_THEME_LEGEND.map((category) => <div key={category.label}><i style={{ backgroundColor: category.color }} /><span>{category.label}</span></div>)}
                  {slopeCoverage && slopeCoverage.missing_samples > 0 && <div><i style={{ backgroundColor: TERRAIN_THEME_NODATA_COLOR }} /><span>Sin datos</span></div>}
                </div>
                <InfoTip label="Escala de pendientes">Los intervalos incluyen su límite superior; el último agrupa pendientes superiores al 60 %, incluidas las mayores del 100 %.</InfoTip>
              </>}
              {id === "aspect" && model?.schema_version === "1.1" && <>
                <span>Orientación · norte de cuadrícula</span>
                <div className="isolated-terrain-category-legend isolated-terrain-category-legend--aspect">{ASPECT_THEME_LEGEND.map((category) => <div key={category.direction}><i style={{ backgroundColor: category.color }} /><span>{category.direction === "flat" ? "Plano" : `${category.direction} · ${category.label}`}</span></div>)}
                  {aspectCoverage && aspectCoverage.missing_samples > 0 && <div><i style={{ backgroundColor: TERRAIN_THEME_NODATA_COLOR }} /><span>Sin datos</span></div>}
                </div>
                <InfoTip label="Escala de orientación">Ocho sectores de 45°. Norte incluye 0°/360°; las muestras planas mantienen su categoría y las ausentes son transparentes.</InfoTip>
              </>}
            </div>)}

            <div className="isolated-terrain-overlays" role="group" aria-label="Herramientas del modelo 3D">
              <span>MODELO 3D</span>
              {modelExtent === "context" && (
                <>
                  <label>Límites de la alternativa</label>
                  <div className="isolated-terrain-boundary-options">
                    <button type="button" aria-pressed={boundaryMode === "fill"} onClick={() => setBoundaryMode("fill")}>Relleno y contorno</button>
                    <button type="button" aria-pressed={boundaryMode === "outline"} onClick={() => setBoundaryMode("outline")}>Solo contorno</button>
                    <button type="button" aria-pressed={boundaryMode === "hidden"} onClick={() => setBoundaryMode("hidden")}>Ocultos</button>
                  </div>
                </>
              )}
              <label className="isolated-terrain-wireframe-toggle">
                <input type="checkbox" checked={showTriangularMesh} onChange={(event) => setShowTriangularMesh(event.target.checked)} />
                <span>Mostrar malla triangular</span>
              </label>
            </div>

            <div className="isolated-terrain-control">
              <label htmlFor="isolated-terrain-exaggeration">Exageración vertical</label>
              <div className="isolated-terrain-range-row">
                <input
                  id="isolated-terrain-exaggeration"
                  type="range"
                  min="0.5"
                  max="3"
                  step="0.1"
                  value={exaggeration}
                  onChange={(event) => setExaggeration(Number(event.target.value))}
                  aria-valuetext={`${numberFormat.format(exaggeration)} veces`}
                />
                <strong>{numberFormat.format(exaggeration)}×</strong>
              </div>
              <small>Solo cambia la apariencia vertical.</small>
            </div>

            {model ? (
              <>
                <dl className="isolated-terrain-data-list">
                  <div><dt>Fuente</dt><dd>{model.source}</dd></div>
                  <div><dt>Modelo</dt><dd>DSM · elevación visual</dd></div>
                  <div><dt>Resolución fuente</dt><dd>{formatMeters(model.source_resolution_m.east)} × {formatMeters(model.source_resolution_m.north)}</dd></div>
                  <div><dt>Separación de muestras</dt><dd>{formatMeters(model.grid.sample_spacing_m.east)} × {formatMeters(model.grid.sample_spacing_m.north)}</dd></div>
                  <div><dt>Cuadrícula disponible</dt><dd>{model.coverage.valid_samples.toLocaleString("es-ES")} / {(model.grid.rows * model.grid.columns).toLocaleString("es-ES")} ({coveragePercent} %)</dd></div>
                  <div><dt>Rango de la cuadrícula</dt><dd>{model.sampled_elevation_range_m
                    ? `${formatMeters(model.sampled_elevation_range_m.minimum)} – ${formatMeters(model.sampled_elevation_range_m.maximum)}`
                    : "Sin muestras válidas"}</dd></div>
                  <div><dt>Referencia vertical</dt><dd>{model.vertical_reference ?? "No indicada"}</dd></div>
                </dl>
                <div className={`isolated-terrain-coverage isolated-terrain-coverage--${model.coverage.availability}`} role="status">
                  <span>{model.coverage.availability === "available"
                    ? "Cobertura completa de la cuadrícula visual."
                    : model.coverage.availability === "partial"
                      ? "Cobertura parcial: solo se dibujan triángulos con elevaciones válidas; los huecos permanecen abiertos."
                      : model.coverage.availability === "no_data"
                        ? "La cuadrícula no tiene elevaciones disponibles."
                        : "Las muestras no tienen vecinos suficientes para formar superficie."}</span>
                </div>
                {model.coverage.availability === "partial" && (
                  <p className="isolated-terrain-area-warning">La alternativa puede quedar parcialmente sin representar donde no haya muestras válidas.</p>
                )}
                <details className="isolated-terrain-notes">
                  <summary>Procedencia y notas</summary>
                  <ul>
                    {model.warnings.map((warning) => <li key={warning}>{translateWarning(warning)}</li>)}
                    {derivativeWarnings.map((warning) => <li key={`derivative-${warning}`}>{translateWarning(warning)}</li>)}
                    <li>Los colores son representaciones visuales y no alteran las cotas ni las estadísticas zonales.</li>
                    <li>Los límites se proyectan sobre una textura de hasta 512 × 512 píxeles; Polygon, huecos y MultiPolygon conservan su geometría local.</li>
                    <li>Las categorías se proyectan desde los centros de la cuadrícula muestreada; no reproducen cada píxel original ni equivalen a estadísticas zonales.</li>
                  </ul>
                </details>
              </>
            ) : loadState.status === "error" ? (
              <p className="isolated-terrain-info-error">No se pudo cargar la información del modelo.</p>
            ) : (
              <p className="isolated-terrain-info-loading"><LoaderCircle size={14} className="spinner" aria-hidden="true" /> Consultando datos…</p>
            )}
            <p className="isolated-terrain-grid-note"><Compass size={13} aria-hidden="true" /> Norte de cuadrícula proyectada; no es una corrección al norte geográfico.</p>
          </aside>
        </div>
      </div>
    </div>
  );
}
