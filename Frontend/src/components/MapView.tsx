import { useEffect, useRef, useState } from "react";
import type Feature from "ol/Feature.js";
import type Map from "ol/Map.js";
import Attribution from "ol/control/Attribution.js";
import ScaleLine from "ol/control/ScaleLine.js";
import { defaults as defaultControls } from "ol/control/defaults.js";
import { fromLonLat, toLonLat, transformExtent } from "ol/proj.js";
import { unByKey } from "ol/Observable.js";
import OSM from "ol/source/OSM.js";
import XYZ from "ol/source/XYZ.js";
import type ImageTile from "ol/ImageTile.js";
import type ImageSourceImage from "ol/Image.js";
import type { ImageSourceEvent } from "ol/source/Image.js";
import TileState from "ol/TileState.js";
import type DataTileSource from "ol/source/DataTile.js";
import ImageWMS from "ol/source/ImageWMS.js";
import { appPath } from "@/lib/app-path";
import type DataTile from "ol/DataTile.js";
import type { TileSourceEvent } from "ol/source/Tile.js";
import OlMap from "ol/Map.js";
import LayerGroup from "ol/layer/Group.js";
import WebGLTileLayer from "ol/layer/WebGLTile.js";
import VectorTileLayer from "ol/layer/VectorTile.js";
import type Geometry from "ol/geom/Geometry.js";
import TileLayer from "ol/layer/Tile.js";
import ImageLayer from "ol/layer/Image.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import GeoJSON from "ol/format/GeoJSON.js";
import Style from "ol/style/Style.js";
import Stroke from "ol/style/Stroke.js";
import Fill from "ol/style/Fill.js";
import Text from "ol/style/Text.js";
import TileWMS from "ol/source/TileWMS.js";
import View from "ol/View.js";
import {
  OPEN_FREE_MAP_ATTRIBUTION_HTML,
  OPEN_FREE_MAP_STYLES,
  type BaseMapId,
  type OpenFreeMapId,
  type OpenFreeMapStatus,
} from "@/lib/base-maps";
import {
  BASE_MAP_WMS_LAYERS,
  GEOGRAPHIC_OVERLAYS,
  HIGH_RESOLUTION_IMAGERY,
  highResolutionImageryLoadStatus,
  SOLAR_CARTOGRAPHIC_LAYER_ID,
  type CartographicLayerId,
  type HighResolutionImagerySourceId,
  type HighResolutionImageryStatus,
  type SatelliteImageryStatus,
  type GeographicOverlayId,
} from "@/lib/cartographic-layers";
import { compositableGeographicOverlayRun, geographicOverlayWmsLayers, isCurrentGeographicOverlayRequest } from "@/lib/map-wms-optimization";
import { buildGibsTileUrls, gibsViewportTileCoordinates, inspectNasaGibsViewport, loadNasaGibsTileBlob, nasaCoordinateFromOpenLayersTile, NASA_GIBS_PRODUCTS, nasaOpacityRatio, type NasaGibsProductId, type NasaGibsTileCoordinate } from "@/lib/nasa-gibs";
import { TOPOGRAPHIC_LAYERS, type TopographicLayerId, type TopographicOpacity, type TopographicVisibility } from "@/lib/topographic-layers";
import { CRETE_CENTER } from "@/lib/map-config";
import {
  ABSOLUTE_ELEVATION_MAX_M,
  ABSOLUTE_ELEVATION_MIN_M,
  ABSOLUTE_ELEVATION_STOPS,
  ADAPTIVE_LAND_STOPS,
  EXPLORATION_TERRAIN,
  ASPECT_CLASSES,
  ASPECT_FLAT_COLOR,
  SLOPE_CLASSES,
  OCEAN_ELEVATION_STOPS,
  absoluteElevationScale,
  adaptiveElevationScale,
  effectiveTerrainSourceZoom,
  terrainPixelGroundDistanceMeters,
  type ExplorationElevationMode,
  type ExplorationElevationScale,
  type ExplorationTerrainStatus,
} from "@/lib/exploration-terrain";
import { getSharedTerrariumDataTileSource, TERRARIUM_DATA_GUTTER } from "@/lib/terrarium-data-tile";
import { loadGlobalContourCollections } from "@/lib/global-terrain-contour-source";
import { resolveGlobalContourInterval, visibleDemTiles, type GlobalContourInterval } from "@/lib/global-terrain-contours";
import { isOutsideSolarExtent, shouldRequestSolarWms, type SolarCatalogState, type SolarProduct, type SolarWmsStatus } from "@/lib/solar-products";
import { CartographicLoadRegistry, trackCartographicSourceLoads, type CartographicLoadId, type CartographicLoadSnapshot, type CartographicSourceLoadBinding } from "@/lib/cartographic-loading";

export type MapStatus = {
  ready: boolean;
  loading: boolean;
  error: boolean;
};

type MutableRef<T> = { current: T };
type CartographicLoadLayer = {
  getSource: () => object | null;
  getVisible: () => boolean;
  on: (eventType: string, listener: () => void) => unknown;
  un: (eventType: string, listener: () => void) => void;
};
type CartographicSourceLoadBinder = (
  source: object | null,
  kind: "tile" | "image",
  getLayerIds: () => CartographicLoadId[],
) => CartographicSourceLoadBinding;
const nasaTileAborters = new WeakMap<XYZ, () => void>();

function createNasaObservationSource(productId: NasaGibsProductId, date: string): XYZ {
  const pending = new Set<AbortController>();
  const source = new XYZ({
    urls: buildGibsTileUrls(productId, date),
    maxZoom: NASA_GIBS_PRODUCTS[productId].maxZoom,
    crossOrigin: "anonymous",
    attributions: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
    tileLoadFunction: (tile, sourceUrl) => {
      const imageTile = tile as ImageTile;
      const coordinate = nasaCoordinateFromOpenLayersTile(imageTile.getTileCoord(), sourceUrl);
      if (!coordinate) {
        imageTile.setState(TileState.ERROR);
        return;
      }
      const controller = new AbortController();
      pending.add(controller);
      void loadNasaGibsTileBlob(sourceUrl, productId, date, coordinate, controller.signal).then(({ blob }) => {
        if (controller.signal.aborted) return;
        const image = imageTile.getImage() as HTMLImageElement;
        const objectUrl = URL.createObjectURL(blob);
        const cleanup = () => {
          URL.revokeObjectURL(objectUrl);
          image.onload = null;
          image.onerror = null;
        };
        image.onload = cleanup;
        image.onerror = cleanup;
        image.src = objectUrl;
      }).catch(() => {
        if (!controller.signal.aborted) imageTile.setState(TileState.ERROR);
      }).finally(() => pending.delete(controller));
    },
  });
  nasaTileAborters.set(source, () => pending.forEach((controller) => controller.abort()));
  return source;
}

/* Tile requests are canceled when their product/date source is replaced or the map is disposed. */
function cancelNasaObservationSource(source: XYZ | null | undefined): void {
  if (source) nasaTileAborters.get(source)?.();
}

export type OverlayLayers = Record<GeographicOverlayId, ImageLayer<ImageWMS>>;
export type VectorBaseMapLayers = Record<OpenFreeMapId, LayerGroup>;
export type BaseMapLayers = {
  osm: TileLayer<OSM>;
  qgis: ImageLayer<ImageWMS>;
  vector: VectorBaseMapLayers;
  overlays: OverlayLayers;
  geographicOverlayComposite: ImageLayer<ImageWMS>;
  contours: VectorLayer<VectorSource<Feature<Geometry>>>;
  topography: Record<TopographicLayerId, WebGLTileLayer> | null;
  nasaObservation: TileLayer<XYZ>;
  solar: ImageLayer<ImageWMS>;
  highResolutionImagery: TileLayer<XYZ | TileWMS>;
  highResolutionImageryPending: TileLayer<XYZ | TileWMS>;
};
export type QgisStatus = "idle" | "loading" | "available" | "error";
type VectorTileListenerCleanup = () => void;

function supportsWebGL(): boolean {
  if (typeof document === "undefined") return false;
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("webgl") ?? canvas.getContext("experimental-webgl");
  if (!context) return false;
  (context as WebGLRenderingContext).getExtension("WEBGL_lose_context")?.loseContext();
  return true;
}

const contourStyleCache = new globalThis.Map<string, Style[]>();

function globalContourStyles(
  feature: Feature<Geometry>,
  resolution: number,
  settings: { majorLines: boolean; labels: boolean; width: number; color: string },
): Style[] {
  const major = settings.majorLines && feature.get("major") === true;
  const showLabel = settings.labels && major && resolution < 650;
  const key = `${major}:${showLabel}:${settings.width}:${settings.color}:${feature.get("label") ?? ""}`;
  const cached = contourStyleCache.get(key);
  if (cached) return cached;
  const styles = [new Style({ stroke: new Stroke({ color: settings.color, width: settings.width * (major ? 1.65 : 1) }) })];
  if (showLabel) styles.push(new Style({ text: new Text({
    text: String(feature.get("label") ?? ""),
    placement: "line",
    repeat: 320,
    overflow: true,
    font: "600 10px Inter, sans-serif",
    fill: new Fill({ color: settings.color }),
    stroke: new Stroke({ color: "rgba(255,255,255,0.78)", width: 3 }),
  }) }));
  contourStyleCache.set(key, styles);
  while (contourStyleCache.size > 160) {
    const first = contourStyleCache.keys().next().value;
    if (first === undefined) break;
    contourStyleCache.delete(first);
  }
  return styles;
}

function colorChannel(color: string, channel: number): number {
  return Number.parseInt(color.slice(1 + channel * 2, 3 + channel * 2), 16);
}

function interpolateChannel(input: unknown[], stops: Array<{ value: number; color: string }>, channel: number) {
  return [
    "interpolate",
    ["linear"],
    input,
    ...stops.flatMap((stop) => [stop.value, colorChannel(stop.color, channel)]),
  ];
}

function createShadedReliefStyle(theme: TopographicLayerId) {
  const elevation = (xOffset: number, yOffset: number) => ["band", 1, xOffset, yOffset];
  const pixelDistance = ["*", 2, ["var", "groundResolution"]];
  const z0x = ["*", ["var", "verticalExaggeration"], elevation(-1, 0)];
  const z1x = ["*", ["var", "verticalExaggeration"], elevation(1, 0)];
  const dzdx = ["/", ["-", z1x, z0x], pixelDistance];
  const z0y = ["*", ["var", "verticalExaggeration"], elevation(0, -1)];
  const z1y = ["*", ["var", "verticalExaggeration"], elevation(0, 1)];
  const dzdy = ["/", ["-", z1y, z0y], pixelDistance];
  // These derivatives use source-pixel ground distance and unexaggerated elevations.
  const terrainDzdx = ["/", ["-", elevation(1, 0), elevation(-1, 0)], pixelDistance];
  const terrainDzdy = ["/", ["-", elevation(0, 1), elevation(0, -1)], pixelDistance];
  const terrainSlopePercent = ["*", 100, ["sqrt", ["+", ["^", terrainDzdx, 2], ["^", terrainDzdy, 2]]]];
  // atan(y, x) is atan2. Signed degrees use 0° at north and increase clockwise.
  const terrainAspectDegrees = ["*", ["atan", ["-", 0, terrainDzdx], terrainDzdy], 180 / Math.PI];
  const slope = ["atan", ["sqrt", ["+", ["^", dzdx, 2], ["^", dzdy, 2]]]];
  const aspect = ["clamp", ["atan", ["-", 0, dzdx], dzdy], -Math.PI, Math.PI];
  const sunElevation = ["*", Math.PI / 180, ["var", "sunElevation"]];
  const sunAzimuth = ["*", Math.PI / 180, ["var", "sunAzimuth"]];
  const incidence = [
    "+",
    ["*", ["sin", sunElevation], ["cos", slope]],
    ["*", ["cos", sunElevation], ["sin", slope], ["cos", ["-", sunAzimuth, aspect]]],
  ];
  const landElevation = ["clamp", elevation(0, 0), 0, ABSOLUTE_ELEVATION_MAX_M];
  const oceanElevation = ["clamp", elevation(0, 0), ABSOLUTE_ELEVATION_MIN_M, 0];
  const adaptiveElevation = [
    "clamp",
    ["/", ["-", landElevation, ["var", "adaptiveMin"]], ["-", ["var", "adaptiveMax"], ["var", "adaptiveMin"]]],
    0,
    1,
  ];
  const oceanColor = [0, 1, 2].map((channel) => interpolateChannel(
    oceanElevation,
    OCEAN_ELEVATION_STOPS.map((stop) => ({ value: stop.valueM, color: stop.color })),
    channel,
  ));
  const absoluteLandColor = [0, 1, 2].map((channel) => interpolateChannel(
    landElevation,
    ABSOLUTE_ELEVATION_STOPS.map((stop) => ({ value: stop.valueM, color: stop.color })),
    channel,
  ));
  const adaptiveLandColor = [0, 1, 2].map((channel) => interpolateChannel(
    adaptiveElevation,
    ADAPTIVE_LAND_STOPS.map((stop) => ({ value: stop.position, color: stop.color })),
    channel,
  ));
  const landColor = [0, 1, 2].map((channel) => [
    "case",
    [">", ["var", "adaptiveScale"], 0.5],
    adaptiveLandColor[channel],
    absoluteLandColor[channel],
  ]);
  const elevationColor = [0, 1, 2].map((channel) => [
    "case",
    [">=", elevation(0, 0), 0],
    landColor[channel],
    oceanColor[channel],
  ]);
  const channelValue = (color: string, channel: number) => colorChannel(color, channel);
  const slopeColor = [0, 1, 2].map((channel) => {
    let result: unknown[] | number = channelValue(SLOPE_CLASSES.at(-1)!.color, channel);
    for (let index = SLOPE_CLASSES.length - 2; index >= 0; index -= 1) {
      result = ["case", ["<=", terrainSlopePercent, SLOPE_CLASSES[index].maximumPercent], channelValue(SLOPE_CLASSES[index].color, channel), result];
    }
    return result;
  });
  const aspectColor = [0, 1, 2].map((channel) => {
    const colorForDirection = (direction: string) => channelValue(ASPECT_CLASSES.find((item) => item.direction === direction)!.color, channel);
    const north = colorForDirection("N");
    const northEast = colorForDirection("NE");
    const east = colorForDirection("E");
    const southEast = colorForDirection("SE");
    const south = colorForDirection("S");
    const southWest = colorForDirection("SO");
    const west = colorForDirection("O");
    const northWest = colorForDirection("NO");
    const flat = channelValue(ASPECT_FLAT_COLOR, channel);
    const sector = EXPLORATION_TERRAIN.aspectSectorHalfWidthDegrees;
    const positiveAspect: unknown[] = [
      "case", ["<=", terrainAspectDegrees, 3 * sector], northEast,
      ["case", ["<=", terrainAspectDegrees, 5 * sector], east,
        ["case", ["<=", terrainAspectDegrees, 7 * sector], southEast, south]],
    ];
    const negativeAspect: unknown[] = [
      "case", [">=", terrainAspectDegrees, -3 * sector], northWest,
      ["case", [">=", terrainAspectDegrees, -5 * sector], west,
        ["case", [">=", terrainAspectDegrees, -7 * sector], southWest, south]],
    ];
    return [
      "case",
      ["<=", terrainSlopePercent, EXPLORATION_TERRAIN.flatAspectThresholdPercent], flat,
      ["case", ["<=", ["abs", terrainAspectDegrees], sector], north,
        ["case", [">", terrainAspectDegrees, 0], positiveAspect, negativeAspect]],
    ];
  });
  const thematicColor = [0, 1, 2].map((channel) => [
    "case", [">", ["var", "showElevation"], 0.5], elevationColor[channel],
    ["case", [">", ["var", "showSlope"], 0.5], slopeColor[channel], aspectColor[channel]],
  ]);
  // Terrarium encodes elevation but no water mask. Require positive center and neighbor
  // elevations for derivatives; this conservatively removes bathymetry and low areas.
  const validDerivativeNeighbors = [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1]] as const;
  const derivativeValid = validDerivativeNeighbors.reduce<unknown>((valid, [x, y]) => [
    "case",
    ["<", ["band", 2, x, y], 0.99], 0,
    ["case", ["<=", elevation(x, y), 0], 0, valid],
  ], 1);
  const shadeAmount = ["*", ["var", "showHillshade"], ["var", "hillshadeOpacity"]];
  const themeOpacity = ["var", "themeOpacity"];
  const themeSelected = ["+", ["var", "showElevation"], ["var", "showSlope"], ["var", "showAspect"]];
  const themeAmount = ["*", ["case", [">", themeSelected, 0.5], 1, 0], themeOpacity];
  const lightFactor = ["clamp", ["+", 0.9, ["*", 0.25, incidence]], 0.72, 1.12];
  const terrainLighting = ["+", 1, ["*", shadeAmount, ["-", lightFactor, 1]]];
  const shadedThematicColor = thematicColor.map((channel) => ["clamp", ["*", channel, terrainLighting], 0, 255]);
  const grayHillshade = ["clamp", ["*", 255, incidence], 0, 255];
  const colorizedTerrain = [">", themeAmount, 0];
  const derivativeThemeValid = ["case", [">", ["var", "showElevation"], 0.5], 1, derivativeValid];
  const tileAlpha = ["band", 2];
  const outputAlpha = ["*", tileAlpha, ["case", colorizedTerrain,
    ["case", [">", derivativeThemeValid, 0.5], themeAmount, shadeAmount],
    shadeAmount,
  ]];
  const thematicOutputColor = shadedThematicColor.map((channel) => ["case", [">", derivativeThemeValid, 0.5], channel, grayHillshade]);
  const colorizedOutput = ["color", ...thematicOutputColor, outputAlpha];
  const shadedOutput = ["color", grayHillshade, outputAlpha];

  return {
    variables: {
      groundResolution: 1,
      showHillshade: theme === "hillshade" ? 1 : 0,
      showElevation: theme === "elevation" ? 1 : 0,
      showSlope: theme === "slope" ? 1 : 0,
      showAspect: theme === "aspect" ? 1 : 0,
      hillshadeOpacity: 1,
      themeOpacity: 1,
      adaptiveScale: 0,
      adaptiveMin: 0,
      adaptiveMax: EXPLORATION_TERRAIN.minimumDisplayRangeM,
      verticalExaggeration: EXPLORATION_TERRAIN.verticalExaggeration,
      sunElevation: EXPLORATION_TERRAIN.sunElevationDegrees,
      sunAzimuth: EXPLORATION_TERRAIN.sunAzimuthDegrees,
    },
    color: ["case", colorizedTerrain, colorizedOutput, shadedOutput],
  };
}

function sampleTerrariumTile(tile: DataTile): Float32Array | null {
  const data = tile.getData();
  if (!(data instanceof Float32Array)) return null;
  const [width, height] = tile.getSize();
  const tileWidth = width + TERRARIUM_DATA_GUTTER * 2;
  const tileHeight = height + TERRARIUM_DATA_GUTTER * 2;
  if (data.length < tileWidth * tileHeight * 2) return null;
  const axis = EXPLORATION_TERRAIN.samplesPerTileAxis;
  const samples = new Float32Array(axis * axis);
  let count = 0;
  for (let row = 0; row < axis; row += 1) {
    const y = TERRARIUM_DATA_GUTTER + Math.min(height - 1, Math.floor(((row + 0.5) * height) / axis));
    for (let column = 0; column < axis; column += 1) {
      const x = TERRARIUM_DATA_GUTTER + Math.min(width - 1, Math.floor(((column + 0.5) * width) / axis));
      const offset = (y * tileWidth + x) * 2;
      if (data[offset + 1] < 0.99) continue;
      samples[count] = data[offset];
      count += 1;
    }
  }
  return samples.slice(0, count);
}

function wrappedTileX(x: number, zoom: number): number {
  const worldSize = 2 ** zoom;
  return ((x % worldSize) + worldSize) % worldSize;
}

function trimMapEntries<T>(entries: globalThis.Map<string, T>, maximumSize: number): void {
  while (entries.size > maximumSize) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) return;
    entries.delete(oldestKey);
  }
}

type MapViewProps = {
  active: boolean;
  center: [number, number];
  zoom: number;
  baseMap: BaseMapId;
  mapRef: MutableRef<Map | null>;
  baseLayersRef: MutableRef<BaseMapLayers | null>;
  drawingsLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  measurementsLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  pointInspectorLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  placeSearchMarkerLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  elevationProfileMarkerLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  geometryBufferPreviewLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  geometryOperationInputLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  geometryOperationPreviewLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  geometrySplitPreviewLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  geometrySplitCutsLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  publishedAlternativesLayer: VectorLayer<VectorSource<Feature<Geometry>>>;
  issueView: boolean;
  explorationElevationMode: ExplorationElevationMode;
  explorationElevationScale: ExplorationElevationScale;
  explorationElevationScaleRefresh: number;
  topographicVisibility: TopographicVisibility;
  topographicOpacities: TopographicOpacity;
  cartographicLayerOrder: CartographicLayerId[];
  contoursVisible: boolean;
  contourInterval: GlobalContourInterval;
  contourOpacity: number;
  contourMajorLines: boolean;
  contourLabels: boolean;
  contourLineWidth: number;
  contourLineColor: string;
  onContourStatusChange: (status: "disabled" | "loading" | "available" | "partial" | "no-data" | "error", resolution: string | null) => void;
  overlayOpacities: Record<GeographicOverlayId, number>;
  satelliteImageryVisible: boolean;
  satelliteImageryOpacity: number;
  satelliteImagerySourceId: NasaGibsProductId;
  satelliteObservationDate: string | null;
  satelliteImageryRetryRevision: number;
  solarCatalogStatus: SolarCatalogState["status"];
  solarSelectedProduct: SolarProduct | null;
  solarVisible: boolean;
  solarOpacity: number;
  solarRetryRevision: number;
  highResolutionImageryVisible: boolean;
  highResolutionImageryOpacity: number;
  highResolutionImagerySource: HighResolutionImagerySourceId | null;
  highResolutionImageryStatus: HighResolutionImageryStatus;
  overlayVisibility: Record<GeographicOverlayId, boolean>;
  onStatusChange: (status: MapStatus) => void;
  onQgisStatusChange: (status: QgisStatus) => void;
  onOpenFreeMapStatusChange: (id: OpenFreeMapId, status: OpenFreeMapStatus) => void;
  onOverlayAvailabilityChange: (id: GeographicOverlayId, available: boolean) => void;
  onCartographicLoadsChange: (loads: CartographicLoadSnapshot[]) => void;
  onSatelliteImageryStatusChange: (status: SatelliteImageryStatus, coordinates?: NasaGibsTileCoordinate[]) => void;
  onSolarWmsStatusChange: (status: SolarWmsStatus) => void;
  onHighResolutionImageryStatusChange: (status: HighResolutionImageryStatus) => void;
  onHighResolutionImageryDisplayedSourceChange: (source: HighResolutionImagerySourceId | null) => void;
  onExplorationTerrainStatusChange: (status: ExplorationTerrainStatus) => void;
  onExplorationElevationScaleChange: (scale: ExplorationElevationScale) => void;
  onMapReady: (map: Map) => (() => void) | void;
  onCenterChange: (
    center: [number, number],
    extent: [number, number, number, number],
    resolution: number,
    zoom: number,
  ) => void;
};

export default function MapView({
  active,
  center,
  zoom,
  baseMap,
  mapRef,
  baseLayersRef,
  drawingsLayer,
  measurementsLayer,
  pointInspectorLayer,
  placeSearchMarkerLayer,
  elevationProfileMarkerLayer,
  geometryBufferPreviewLayer,
  geometryOperationInputLayer,
  geometryOperationPreviewLayer,
  geometrySplitPreviewLayer,
  geometrySplitCutsLayer,
  publishedAlternativesLayer,
  issueView,
  explorationElevationMode,
  explorationElevationScale,
  explorationElevationScaleRefresh,
  topographicVisibility,
  topographicOpacities,
  cartographicLayerOrder,
  contoursVisible,
  contourInterval,
  contourOpacity,
  contourMajorLines,
  contourLabels,
  contourLineWidth,
  contourLineColor,
  onContourStatusChange,
  overlayOpacities,
  satelliteImageryVisible,
  satelliteImageryOpacity,
  satelliteImagerySourceId,
  satelliteObservationDate,
  satelliteImageryRetryRevision,
  solarCatalogStatus,
  solarSelectedProduct,
  solarVisible,
  solarOpacity,
  solarRetryRevision,
  highResolutionImageryVisible,
  highResolutionImageryOpacity,
  highResolutionImagerySource,
  highResolutionImageryStatus,
  overlayVisibility,
  onStatusChange,
  onQgisStatusChange,
  onOpenFreeMapStatusChange,
  onOverlayAvailabilityChange,
  onCartographicLoadsChange,
  onSatelliteImageryStatusChange,
  onSolarWmsStatusChange,
  onHighResolutionImageryStatusChange,
  onHighResolutionImageryDisplayedSourceChange,
  onExplorationTerrainStatusChange,
  onExplorationElevationScaleChange,
  onMapReady,
  onCenterChange,
}: MapViewProps) {
  const targetRef = useRef<HTMLDivElement>(null);
  const [mapGeneration, setMapGeneration] = useState(0);
  const baseMapRef = useRef(baseMap);
  const vectorLoadedRef = useRef(new Set<OpenFreeMapId>());
  const vectorPromisesRef = useRef(new globalThis.Map<OpenFreeMapId, Promise<void>>());
  const vectorTileListenersRef = useRef(new globalThis.Map<OpenFreeMapId, VectorTileListenerCleanup[]>());
  const overlayCompositeIdsRef = useRef<GeographicOverlayId[]>([]);
  const explorationStatusRef = useRef(onExplorationTerrainStatusChange);
  const topographyLayersRef = useRef<Record<TopographicLayerId, WebGLTileLayer> | null>(null);
  const topographicVisibilityRef = useRef(topographicVisibility);
  const topographicOpacitiesRef = useRef(topographicOpacities);
  const explorationElevationModeRef = useRef(explorationElevationMode);
  const explorationElevationScaleRef = useRef(explorationElevationScale);
  const explorationScaleChangeRef = useRef(onExplorationElevationScaleChange);
  const mapZoomRef = useRef<number | null>(null);
  const updateExplorationRef = useRef<((zoom: number, latitude: number, resolution: number) => void) | null>(null);
  const scheduleElevationScaleRef = useRef<(() => void) | null>(null);
  const activeBaseMapRef = useRef<BaseMapId | null>(null);
  const disposedRef = useRef(false);
  const suspendedRef = useRef(false);
  const activeRef = useRef(active);
  const cartographicLoadsCallbackRef = useRef(onCartographicLoadsChange);
  const cartographicLoadsRegistryRef = useRef<CartographicLoadRegistry | null>(null);
  const externalSourceLoadBinderRef = useRef<CartographicSourceLoadBinder | null>(null);
  const trackedBaseMapRef = useRef(baseMap);
  const contourSettingsRef = useRef({ visible: contoursVisible, interval: contourInterval, opacity: contourOpacity,
    majorLines: contourMajorLines, labels: contourLabels, width: contourLineWidth, color: contourLineColor });
  const contourRefreshRef = useRef<(() => void) | null>(null);
  const contourStatusCallbackRef = useRef(onContourStatusChange);
  const solarSettingsRef = useRef({ active, catalogStatus: solarCatalogStatus, selectedProduct: solarSelectedProduct, visible: solarVisible, opacity: solarOpacity, retryRevision: solarRetryRevision });
  const solarStatusCallbackRef = useRef(onSolarWmsStatusChange);
  const solarRefreshRef = useRef<(() => void) | null>(null);
  contourSettingsRef.current = { visible: contoursVisible, interval: contourInterval, opacity: contourOpacity,
    majorLines: contourMajorLines, labels: contourLabels, width: contourLineWidth, color: contourLineColor };
  contourStatusCallbackRef.current = onContourStatusChange;
  solarSettingsRef.current = { active, catalogStatus: solarCatalogStatus, selectedProduct: solarSelectedProduct, visible: solarVisible, opacity: solarOpacity, retryRevision: solarRetryRevision };
  solarStatusCallbackRef.current = onSolarWmsStatusChange;
  activeRef.current = active;
  cartographicLoadsCallbackRef.current = onCartographicLoadsChange;
  const centerRef = useRef(center);
  const zoomRef = useRef(zoom);
  centerRef.current = center;
  zoomRef.current = zoom;
  baseMapRef.current = baseMap;
  explorationStatusRef.current = onExplorationTerrainStatusChange;
  explorationScaleChangeRef.current = onExplorationElevationScaleChange;
  topographicVisibilityRef.current = topographicVisibility;
  topographicOpacitiesRef.current = topographicOpacities;
  explorationElevationModeRef.current = explorationElevationMode;
  explorationElevationScaleRef.current = explorationElevationScale;

  useEffect(() => {
    if (!active) cartographicLoadsRegistryRef.current?.clearAll();
  }, [active]);

  useEffect(() => {
    if (trackedBaseMapRef.current !== baseMap) {
      cartographicLoadsRegistryRef.current?.clear("base-map");
      trackedBaseMapRef.current = baseMap;
    }
  }, [baseMap]);

  useEffect(() => {
    if (!targetRef.current) return;
    disposedRef.current = false;

    const cartographicLoads = new CartographicLoadRegistry((layerIds) => cartographicLoadsCallbackRef.current(layerIds));
    cartographicLoadsRegistryRef.current = cartographicLoads;
    const sourceLoadCleanups = new Set<() => void>();
    const registerSourceLoads = (
      source: object | null,
      kind: "tile" | "image",
      getLayerIds: () => CartographicLoadId[],
    ): CartographicSourceLoadBinding => {
      const binding = trackCartographicSourceLoads(source, kind, cartographicLoads, getLayerIds);
      if (!source) return binding;
      let disposed = false;
      const cleanup = () => {
        if (disposed) return;
        disposed = true;
        binding.cleanup();
        sourceLoadCleanups.delete(cleanup);
      };
      sourceLoadCleanups.add(cleanup);
      return { cleanup, clearPending: binding.clearPending };
    };
    const registerLayerLoads = (
      layer: CartographicLoadLayer,
      kind: "tile" | "image",
      getLayerIds: () => CartographicLoadId[],
    ) => {
      let source = layer.getSource();
      let sourceBinding = registerSourceLoads(source, kind, getLayerIds);
      const replaceSource = () => {
        const nextSource = layer.getSource();
        if (nextSource === source) return;
        sourceBinding.cleanup();
        source = nextSource;
        sourceBinding = registerSourceLoads(source, kind, getLayerIds);
      };
      layer.on("change:source", replaceSource);
      return () => {
        layer.un("change:source", replaceSource);
        sourceBinding.cleanup();
      };
    };
    const externalSourceLoadBinder: CartographicSourceLoadBinder = (source, kind, getLayerIds) => registerSourceLoads(source, kind, getLayerIds);
    externalSourceLoadBinderRef.current = externalSourceLoadBinder;

    let pendingTiles = 0;
    let mapReady = false;
    let hasTileError = false;
    let qgisFailed = false;
    let qgisLoadedOnce = false;
    let initialQgisFailureTimer: ReturnType<typeof setTimeout> | undefined;
    const osmSource = new OSM();
    const osmLayer = new TileLayer({ source: osmSource, visible: false });
    const nasaObservationSource = createNasaObservationSource(satelliteImagerySourceId, satelliteObservationDate ?? "2000-01-01");
    const nasaObservationLayer = new TileLayer({ source: nasaObservationSource, visible: false, opacity: nasaOpacityRatio(satelliteImageryOpacity), zIndex: 15 });
    nasaObservationLayer.set("imagerySourceKey", `${satelliteImagerySourceId}:${satelliteObservationDate ?? "2000-01-01"}:${satelliteImageryRetryRevision}`);
    nasaObservationLayer.set("imageryInitialized", false);
    nasaObservationLayer.set("imageryLoaded", false);
    nasaObservationLayer.set("imageryStatus", "loading");
    const naturalEarthAttribution = '<a href="https://www.naturalearthdata.com/" target="_blank" rel="noreferrer">Made with Natural Earth</a>';
    const qgisSource = new ImageWMS({
      url: appPath("/qgis/ogc/world"),
      ratio: 1,
      hidpi: true,
      interpolate: true,
      params: {
        LAYERS: BASE_MAP_WMS_LAYERS.join(","),
        VERSION: "1.3.0",
        FORMAT: "image/png",
        TRANSPARENT: false,
        BGCOLOR: "0xe5edf0",
      },
      serverType: "qgis",
      attributions: naturalEarthAttribution,
    });
    const qgisLayer = new ImageLayer({ source: qgisSource, visible: false });
    const solarPlaceholderSource = new ImageWMS({
      ratio: 1,
      hidpi: true,
      interpolate: false,
      params: { LAYERS: "", VERSION: "1.3.0", FORMAT: "image/png", TRANSPARENT: true },
      serverType: "qgis",
    });
    const solarLayer = new ImageLayer({ source: solarPlaceholderSource, visible: false, opacity: solarOpacity / 100, zIndex: 16 });
    const highResolutionSource = highResolutionImagerySource === "pnoa"
      ? new TileWMS({
        url: HIGH_RESOLUTION_IMAGERY.pnoa.url,
        hidpi: true,
        interpolate: true,
        params: { LAYERS: HIGH_RESOLUTION_IMAGERY.pnoa.layer, VERSION: "1.3.0", FORMAT: "image/jpeg", TRANSPARENT: false },
        attributions: HIGH_RESOLUTION_IMAGERY.pnoa.attribution,
      })
      : new XYZ({
        url: HIGH_RESOLUTION_IMAGERY.sentinel2024.urlTemplate,
        maxZoom: HIGH_RESOLUTION_IMAGERY.sentinel2024.maxZoom,
        crossOrigin: "anonymous",
        attributions: HIGH_RESOLUTION_IMAGERY.sentinel2024.attribution,
      });
    const highResolutionLayer = new TileLayer({ source: highResolutionSource, visible: false, opacity: highResolutionImageryOpacity / 100, zIndex: 14 });
    highResolutionLayer.set("imagerySourceId", highResolutionImagerySource);
    highResolutionLayer.set("imageryLoaded", false);
    const highResolutionPendingLayer = new TileLayer({ source: highResolutionSource, visible: false, opacity: highResolutionImageryOpacity / 100, zIndex: 14.01 });
    highResolutionPendingLayer.set("imagerySourceId", null);
    const vectorBaseMapLayers = Object.fromEntries(
      Object.keys(OPEN_FREE_MAP_STYLES).map((id) => [
        id,
        new LayerGroup({ visible: false, layers: [] }),
      ]),
    ) as VectorBaseMapLayers;
    const geographicOverlayCompositeSource = new ImageWMS({
      url: appPath("/qgis/ogc/world"),
      ratio: 1,
      hidpi: true,
      interpolate: true,
      params: {
        LAYERS: "",
        VERSION: "1.3.0",
        FORMAT: "image/png",
        TRANSPARENT: true,
      },
      serverType: "qgis",
      attributions: naturalEarthAttribution,
    });
    const geographicOverlayCompositeLayer = new ImageLayer({
      source: geographicOverlayCompositeSource,
      visible: false,
      opacity: 1,
      zIndex: 20,
    });
    const overlaySources = Object.fromEntries(
      Object.entries(GEOGRAPHIC_OVERLAYS).map(([id, overlay]) => [
        id,
        new ImageWMS({
          url: appPath("/qgis/ogc/world"),
          ratio: 1,
          hidpi: true,
          interpolate: true,
          params: {
            LAYERS: overlay.layers.join(","),
            VERSION: "1.3.0",
            FORMAT: "image/png",
            TRANSPARENT: true,
          },
          serverType: "qgis",
          attributions: naturalEarthAttribution,
        }),
      ]),
    ) as Record<GeographicOverlayId, ImageWMS>;
    const overlayLayers = Object.fromEntries(
      Object.entries(overlaySources).map(([id, source]) => [
        id,
        new ImageLayer({ source, visible: ["boundaries", "localities"].includes(id), opacity: overlayOpacities[id as GeographicOverlayId] / 100, zIndex: 20 }),
      ]),
    ) as OverlayLayers;
    const contourSource = new VectorSource<Feature<Geometry>>({ wrapX: true });
    const contourLayer = new VectorLayer({
      source: contourSource,
      visible: false,
      opacity: contourSettingsRef.current.opacity / 100,
      zIndex: 22,
      style: (feature, resolution) => globalContourStyles(
        feature as Feature<Geometry>, resolution, contourSettingsRef.current,
      ),
    });
    const webglAvailable = supportsWebGL();
    const terrainDataSource = webglAvailable ? getSharedTerrariumDataTileSource() : null;
    const explorationSource: DataTileSource | null = terrainDataSource?.source ?? null;
    explorationSource?.setAttributions(
      '<a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noreferrer">Mapzen Terrain Tiles · fuentes y atribución</a>',
    );
    const topographyLayers = explorationSource
      ? Object.fromEntries((Object.keys(TOPOGRAPHIC_LAYERS) as TopographicLayerId[]).map((id) => [id, new WebGLTileLayer({
        source: explorationSource,
        style: createShadedReliefStyle(id),
        visible: topographicVisibility[id],
        opacity: topographicOpacities[id] / 100,
        minZoom: EXPLORATION_TERRAIN.mapMinimumZoom - 0.001,
        cacheSize: EXPLORATION_TERRAIN.cacheSize,
        preload: 0,
        zIndex: 10,
      })])) as Record<TopographicLayerId, WebGLTileLayer>
      : null;
    topographyLayersRef.current = topographyLayers;
    if (!topographyLayers) explorationStatusRef.current("unavailable");
    const layerLoadBindingCleanups = [
      registerLayerLoads(osmLayer as unknown as CartographicLoadLayer, "tile",
        () => osmLayer.getVisible() && activeRef.current ? ["base-map"] : []),
      registerLayerLoads(qgisLayer as unknown as CartographicLoadLayer, "image",
        () => qgisLayer.getVisible() && activeRef.current ? ["base-map"] : []),
      registerLayerLoads(nasaObservationLayer as unknown as CartographicLoadLayer, "tile",
        () => nasaObservationLayer.getVisible() && activeRef.current ? ["nasa-observation"] : []),
      registerLayerLoads(solarLayer as unknown as CartographicLoadLayer, "image",
        () => solarLayer.getVisible() && activeRef.current ? [SOLAR_CARTOGRAPHIC_LAYER_ID] : []),
      registerLayerLoads(highResolutionLayer as unknown as CartographicLoadLayer, "tile",
        () => highResolutionLayer.getVisible() && activeRef.current ? ["high-resolution-imagery"] : []),
      registerLayerLoads(highResolutionPendingLayer as unknown as CartographicLoadLayer, "tile",
        () => highResolutionPendingLayer.getVisible() && activeRef.current ? ["high-resolution-imagery"] : []),
      ...Object.entries(overlayLayers).map(([id, layer]) => registerLayerLoads(layer as unknown as CartographicLoadLayer, "image",
        () => layer.getVisible() && activeRef.current ? [`geographic:${id as GeographicOverlayId}` as CartographicLoadId] : [])),
      registerLayerLoads(geographicOverlayCompositeLayer as unknown as CartographicLoadLayer, "image",
        () => geographicOverlayCompositeLayer.getVisible() && activeRef.current
          ? overlayCompositeIdsRef.current.map((id) => `geographic:${id}` as CartographicLoadId) : []),
    ];
      registerSourceLoads(explorationSource as object | null, "tile", () => activeRef.current
      ? (Object.entries(topographyLayers ?? {}) as Array<[TopographicLayerId, WebGLTileLayer]>)
        .filter(([, layer]) => layer.getVisible()).map(([id]) => `topography:${id}` as CartographicLoadId)
      : []);
    const map = new OlMap({
      target: targetRef.current,
      pixelRatio: window.devicePixelRatio || 1,
      layers: [
        osmLayer,
        qgisLayer,
        ...Object.values(vectorBaseMapLayers),
        nasaObservationLayer,
        solarLayer,
        highResolutionLayer,
        highResolutionPendingLayer,
        ...(topographyLayers ? Object.values(topographyLayers) : []),
        overlayLayers.boundaries,
        overlayLayers.localities,
        overlayLayers.rivers,
        overlayLayers.lakes,
        geographicOverlayCompositeLayer,
        contourLayer,
        drawingsLayer,
        measurementsLayer,
        pointInspectorLayer,
        placeSearchMarkerLayer,
        elevationProfileMarkerLayer,
        geometryBufferPreviewLayer,
        geometryOperationInputLayer,
        geometryOperationPreviewLayer,
        geometrySplitPreviewLayer,
        geometrySplitCutsLayer,
        publishedAlternativesLayer,
      ],
      controls: defaultControls({
        attribution: false,
        rotate: false,
        zoom: false,
      }).extend([
        new Attribution({ collapsible: false }),
        new ScaleLine({ units: "metric", bar: true, text: true, minWidth: 112, steps: 4 }),
      ]),
      view: new View({
        center: fromLonLat([-4.6, 37.55]),
        zoom: 8.2,
        minZoom: EXPLORATION_TERRAIN.mapMinimumZoom,
        maxZoom: 19,
        enableRotation: false,
      }),
    });

    let solarSourceCurrent = solarPlaceholderSource;
    let solarSourceKey = "";
    let solarRequestIdentity = 0;
    let solarImageReceived = false;
    let solarViewKey = "";
    let solarImageLoadStarted = () => {};
    let solarImageLoadEnded = () => {};
    let solarImageLoadFailed = () => {};
    const reportSolarStatus = (status: SolarWmsStatus) => solarStatusCallbackRef.current(status);
    const detachSolarListeners = () => {
      solarSourceCurrent.un("imageloadstart", solarImageLoadStarted);
      solarSourceCurrent.un("imageloadend", solarImageLoadEnded);
      solarSourceCurrent.un("imageloaderror", solarImageLoadFailed);
    };
    const refreshSolarLayer = () => {
      const settings = solarSettingsRef.current;
      const product = settings.selectedProduct;
      solarLayer.setOpacity(settings.opacity / 100);
      if (!settings.active || !settings.visible) {
        solarLayer.setVisible(false);
        reportSolarStatus("disabled");
        return;
      }
      if (settings.catalogStatus !== "available" || !product || !shouldRequestSolarWms(true, true, product)) {
        solarLayer.setVisible(false);
        reportSolarStatus("publication-unavailable");
        return;
      }
      const size = map.getSize();
      if (!size) {
        solarLayer.setVisible(false);
        reportSolarStatus("within-extent");
        return;
      }
      const [west, south, east, north] = transformExtent(map.getView().calculateExtent(size), "EPSG:3857", "EPSG:4326") as [number, number, number, number];
      if (isOutsideSolarExtent({ west, south, east, north }, product.geographic_extent)) {
        solarLayer.setVisible(false);
        solarViewKey = "";
        reportSolarStatus("outside-extent");
        return;
      }

      const wms = product.cartographic;
      const nextSourceKey = `${product.id}:${wms.wms_service_url}:${wms.wms_layer_name}:${settings.retryRevision}`;
      if (nextSourceKey !== solarSourceKey) {
        solarLayer.setVisible(false);
        detachSolarListeners();
        solarRequestIdentity += 1;
        const requestIdentity = solarRequestIdentity;
        solarImageReceived = false;
        solarViewKey = "";
        const source = new ImageWMS({
          url: wms.wms_service_url ? appPath(wms.wms_service_url) : undefined,
          ratio: 1,
          hidpi: true,
          interpolate: false,
          params: {
            LAYERS: wms.wms_layer_name ?? "",
            STYLES: "",
            VERSION: "1.3.0",
            FORMAT: "image/png",
            TRANSPARENT: true,
          },
          serverType: "qgis",
          attributions: product.attribution,
        });
        solarSourceCurrent = source;
        solarSourceKey = nextSourceKey;
        solarImageLoadStarted = () => {
          if (solarSourceCurrent !== source || solarRequestIdentity !== requestIdentity || !solarLayer.getVisible()) return;
          solarImageReceived = false;
          reportSolarStatus("loading");
        };
        solarImageLoadEnded = () => {
          const current = solarSettingsRef.current;
          if (solarSourceCurrent !== source || solarRequestIdentity !== requestIdentity || !current.active || !current.visible || !solarLayer.getVisible()) return;
          solarImageReceived = true;
          reportSolarStatus("image-received");
        };
        solarImageLoadFailed = () => {
          const current = solarSettingsRef.current;
          if (solarSourceCurrent !== source || solarRequestIdentity !== requestIdentity || !current.active || !current.visible || !solarLayer.getVisible()) return;
          reportSolarStatus("error");
        };
        source.on("imageloadstart", solarImageLoadStarted);
        source.on("imageloadend", solarImageLoadEnded);
        source.on("imageloaderror", solarImageLoadFailed);
        solarLayer.setSource(source);
        reportSolarStatus("loading");
      } else {
        const view = map.getView();
        const center = view.getCenter() ?? [0, 0];
        const viewKey = `${center[0].toFixed(2)}:${center[1].toFixed(2)}:${(view.getResolution() ?? 0).toPrecision(5)}:${size[0]}:${size[1]}`;
        if (viewKey !== solarViewKey) {
          solarViewKey = viewKey;
          reportSolarStatus("within-extent");
        }
      }
      solarLayer.setOpacity(settings.opacity / 100);
      if (!solarLayer.getVisible()) solarLayer.setVisible(true);
      if (solarImageReceived && solarViewKey === "") reportSolarStatus("image-received");
    };
    solarRefreshRef.current = refreshSolarLayer;

    let contourController: AbortController | null = null;
    let contourRequestKey = "";
    const contourFormat = new GeoJSON();
    const reportContourStatus = (status: "disabled" | "loading" | "available" | "partial" | "no-data" | "error", resolution: string | null) => {
      contourStatusCallbackRef.current(status, resolution);
    };
    const refreshGlobalContours = () => {
      const settings = contourSettingsRef.current;
      if (!activeRef.current || !settings.visible) {
        contourController?.abort();
        contourController = null;
        contourRequestKey = "";
        contourSource.clear(true);
        contourLayer.setVisible(false);
        reportContourStatus("disabled", null);
        return;
      }
      const size = map.getSize();
      if (!size) return;
      const view = map.getView();
      const extent = view.calculateExtent(size) as [number, number, number, number];
      const { zoom: tileZoom, tiles } = visibleDemTiles(
        extent, view.getZoom() ?? 0, 36, EXPLORATION_TERRAIN.mapMinimumZoom, EXPLORATION_TERRAIN.maxDataZoom,
      );
      const intervalM = resolveGlobalContourInterval(settings.interval, view.getZoom() ?? 0);
      const requestKey = `${tileZoom}:${intervalM}:${tiles.map((tile) => `${tile.x}/${tile.y}`).join(",")}`;
      contourLayer.setVisible(true);
      contourLayer.setOpacity(settings.opacity / 100);
      contourLayer.changed();
      if (requestKey === contourRequestKey && contourController && !contourController.signal.aborted) return;
      contourController?.abort();
      contourRequestKey = requestKey;
      const controller = new AbortController();
      contourController = controller;
      reportContourStatus("loading", `${intervalM} m · DEM z${tileZoom}`);
      void loadGlobalContourCollections(tiles, intervalM, controller.signal).then(({ collection, failedTiles, effectiveIntervalM }) => {
        if (controller.signal.aborted || contourController !== controller) return;
        contourSource.clear(true);
        contourSource.addFeatures(contourFormat.readFeatures(collection, { featureProjection: "EPSG:3857" }));
        const status = failedTiles === tiles.length && tiles.length > 0 ? "error"
          : failedTiles > 0 ? "partial" : collection.features.length > 0 ? "available" : "no-data";
        const effectiveLabel = effectiveIntervalM === intervalM ? `${intervalM} m` : `${effectiveIntervalM} m (ajustada desde ${intervalM} m)`;
        reportContourStatus(status, `${effectiveLabel} · DEM z${tileZoom}`);
      }).catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        if (contourController !== controller) return;
        contourSource.clear(true);
        reportContourStatus("error", `DEM z${tileZoom}`);
      });
    };
    contourRefreshRef.current = refreshGlobalContours;
    map.on("moveend", refreshGlobalContours);
    map.on("change:size", refreshGlobalContours);

    const sampledTiles = new globalThis.Map<string, Float32Array>();
    const explorationTileStates = new globalThis.Map<string, {
      loading: boolean;
      hasData: boolean;
      degraded: boolean;
      failed: boolean;
    }>();
    const terrainTileKey = (coordinate: number[]) => {
      const [zoom, x, y] = coordinate;
      return [zoom, wrappedTileX(x, zoom), y].join("/");
    };
    const publishExplorationAvailability = (zoom: number) => {
      const view = map.getView();
      const size = map.getSize();
      const resolution = view.getResolution();
      if (!size || !resolution || !explorationSource) {
        explorationStatusRef.current?.("loading");
        return;
      }
      const grid = explorationSource.getTileGridForProjection(view.getProjection());
      const sourceZoom = effectiveTerrainSourceZoom(
        grid.getZForResolution(resolution),
        EXPLORATION_TERRAIN.maxDataZoom,
      );
      const range = grid.getTileRangeForExtentAndZ(view.calculateExtent(size), sourceZoom);
      const visibleStates: Array<{
        loading: boolean;
        hasData: boolean;
        degraded: boolean;
        failed: boolean;
      } | undefined> = [];
      for (let y = range.minY; y <= range.maxY; y += 1) {
        if (y < 0 || y >= 2 ** sourceZoom) continue;
        for (let x = range.minX; x <= range.maxX; x += 1) {
          visibleStates.push(explorationTileStates.get(terrainTileKey([sourceZoom, x, y])));
        }
      }
      if (!visibleStates.length || visibleStates.some((state) => !state || state.loading)) {
        explorationStatusRef.current?.("loading");
        return;
      }
      const loadedStates = visibleStates.flatMap((state) => state && !state.loading ? [state] : []);
      if (!loadedStates.some((state) => state.hasData)) {
        explorationStatusRef.current?.(loadedStates.some((state) => state.failed) ? "error" : "no-coverage");
        return;
      }
      if (loadedStates.some((state) => state.degraded || state.failed || !state.hasData)) {
        explorationStatusRef.current?.("partial");
        return;
      }
      explorationStatusRef.current?.(zoom > EXPLORATION_TERRAIN.maxDataZoom ? "overzoom" : "active");
    };
    let elevationScaleTimer: ReturnType<typeof setTimeout> | undefined;
    let adaptiveCalculationPending = false;
    let adaptiveCalculationDeadline = 0;
    const updateExplorationStyle = (resolution: number, latitude: number, zoom: number) => {
      const layers = topographyLayersRef.current;
      if (!layers) return;
      const scale = explorationElevationScaleRef.current;
      const tileGrid = explorationSource?.getTileGridForProjection(map.getView().getProjection());
      const tileZoom = tileGrid?.getZForResolution(resolution) ?? zoom;
      const sourceZoom = effectiveTerrainSourceZoom(tileZoom, EXPLORATION_TERRAIN.maxDataZoom);
      const sourceResolution = tileGrid?.getResolution(sourceZoom) ?? resolution;
      (Object.keys(layers) as TopographicLayerId[]).forEach((id) => {
        layers[id].updateStyleVariables({
          groundResolution: terrainPixelGroundDistanceMeters(sourceResolution, latitude),
          adaptiveScale: scale.effectiveMode === "adaptive" ? 1 : 0,
          adaptiveMin: scale.minM,
          adaptiveMax: Math.max(scale.maxM, scale.minM + EXPLORATION_TERRAIN.minimumDisplayRangeM),
        });
        layers[id].setOpacity(topographicOpacitiesRef.current[id] / 100);
      });
    };
    const publishElevationScale = (scale: ExplorationElevationScale) => {
      const current = explorationElevationScaleRef.current;
      if (current.requestedMode === scale.requestedMode
        && current.effectiveMode === scale.effectiveMode
        && current.minM === scale.minM
        && current.maxM === scale.maxM
        && current.sampleCount === scale.sampleCount) return;
      explorationElevationScaleRef.current = scale;
      const center = map.getView().getCenter();
      const latitude = center ? toLonLat(center)[1] : 0;
      updateExplorationStyle(map.getView().getResolution() ?? 1, latitude, map.getView().getZoom() ?? 0);
      if (typeof explorationScaleChangeRef.current === "function") {
        explorationScaleChangeRef.current(scale);
      }
    };
    const getVisibleElevationSamples = () => {
      if (!explorationSource) return [] as number[];
      const view = map.getView();
      const size = map.getSize();
      const resolution = view.getResolution();
      if (!size || !resolution) return [] as number[];
      const grid = explorationSource.getTileGridForProjection(view.getProjection());
      const zoom = grid.getZForResolution(resolution);
      const extent = view.calculateExtent(size);
      const range = grid.getTileRangeForExtentAndZ(extent, zoom);
      const coordinates: Array<[number, number, number]> = [];
      for (let y = range.minY; y <= range.maxY; y += 1) {
        for (let x = range.minX; x <= range.maxX; x += 1) {
          coordinates.push([zoom, wrappedTileX(x, zoom), y]);
        }
      }
      const maximumVisibleTiles = EXPLORATION_TERRAIN.sampleCacheSize;
      const stride = Math.max(1, Math.ceil(coordinates.length / maximumVisibleTiles));
      const values: number[] = [];
      for (let index = 0; index < coordinates.length && values.length < maximumVisibleTiles * EXPLORATION_TERRAIN.samplesPerTileAxis ** 2; index += stride) {
        const samples = sampledTiles.get(coordinates[index].join("/"));
        if (!samples) continue;
        for (let sample = 0; sample < samples.length; sample += 1) values.push(samples[sample]);
      }
      return values;
    };
    const scheduleAdaptiveScaleAttempt = () => {
      if (!adaptiveCalculationPending) return;
      if (elevationScaleTimer) clearTimeout(elevationScaleTimer);
      elevationScaleTimer = setTimeout(() => {
        if (!adaptiveCalculationPending) return;
        const view = map.getView();
        if (view.getAnimating() || view.getInteracting()) {
          scheduleAdaptiveScaleAttempt();
          return;
        }
        const values = getVisibleElevationSamples();
        const scale = adaptiveElevationScale(values);
        if (scale) {
          adaptiveCalculationPending = false;
          publishElevationScale(scale);
          return;
        }
        if (Date.now() < adaptiveCalculationDeadline) {
          scheduleAdaptiveScaleAttempt();
          return;
        }
        adaptiveCalculationPending = false;
        publishElevationScale(absoluteElevationScale("adaptive", values.length));
      }, EXPLORATION_TERRAIN.sampleSettleDelayMs);
    };
    const requestElevationScaleUpdate = () => {
      if (explorationElevationModeRef.current === "absolute") {
        adaptiveCalculationPending = false;
        if (elevationScaleTimer) clearTimeout(elevationScaleTimer);
        publishElevationScale(absoluteElevationScale("absolute"));
        return;
      }
      adaptiveCalculationPending = true;
      adaptiveCalculationDeadline = Date.now() + EXPLORATION_TERRAIN.adaptiveCalculationTimeoutMs;
      scheduleAdaptiveScaleAttempt();
    };
    const sampleLoadedTile = (event: TileSourceEvent) => {
      const tile = event.tile as DataTile;
      const coordinate = tile.getTileCoord();
      const samples = sampleTerrariumTile(tile);
      if (samples) {
        const key = [coordinate[0], wrappedTileX(coordinate[1], coordinate[0]), coordinate[2]].join("/");
        sampledTiles.delete(key);
        sampledTiles.set(key, samples);
        while (sampledTiles.size > EXPLORATION_TERRAIN.sampleCacheSize) {
          const oldestKey = sampledTiles.keys().next().value;
          if (oldestKey === undefined) break;
          sampledTiles.delete(oldestKey);
        }
      }
      if (adaptiveCalculationPending) scheduleAdaptiveScaleAttempt();
    };
    const scaleTileFailed = () => {
      if (adaptiveCalculationPending) scheduleAdaptiveScaleAttempt();
    };
    explorationSource?.on("tileloadend", sampleLoadedTile);
    explorationSource?.on("tileloaderror", scaleTileFailed);
    requestElevationScaleUpdate();

    const updateExplorationVisibility = (zoom: number, latitude: number, resolution: number) => {
      const layers = topographyLayersRef.current;
      const hasWebGL = layers !== null;
      const anyEnabled = Object.values(topographicVisibilityRef.current).some(Boolean);
      if (layers) {
        (Object.keys(layers) as TopographicLayerId[]).forEach((id) => {
          layers[id].setVisible(Boolean(active && topographicVisibilityRef.current[id] && zoom >= EXPLORATION_TERRAIN.mapMinimumZoom));
          layers[id].setOpacity(topographicOpacitiesRef.current[id] / 100);
        });
        updateExplorationStyle(resolution, latitude, zoom);
      }
      if (!hasWebGL) explorationStatusRef.current?.("unavailable");
      else if (!anyEnabled) explorationStatusRef.current?.("disabled");
      else publishExplorationAvailability(zoom);
    };
    updateExplorationRef.current = updateExplorationVisibility;
    scheduleElevationScaleRef.current = requestElevationScaleUpdate;
    const explorationTileStarted = (event: TileSourceEvent) => {
      const coordinate = (event.tile as DataTile).getTileCoord();
      explorationTileStates.set(terrainTileKey(coordinate), {
        loading: true,
        hasData: false,
        degraded: false,
        failed: false,
      });
      trimMapEntries(explorationTileStates, 128);
      if (Object.values(topographyLayersRef.current ?? {}).some((layer) => layer.getVisible())) publishExplorationAvailability(mapZoomRef.current ?? 0);
    };
    const explorationTileLoaded = (event: TileSourceEvent) => {
      const coordinate = (event.tile as DataTile).getTileCoord();
      const [zoom, x, y] = coordinate;
      const stats = terrainDataSource?.getTileStats(zoom, x, y);
      if (!stats) return;
      explorationTileStates.set(terrainTileKey(coordinate), {
        loading: false,
        hasData: stats.validPixels > 0,
        degraded: stats.fallbackPixels > 0 || stats.missingPixels > 0,
        failed: stats.failedRequests,
      });
      trimMapEntries(explorationTileStates, 128);
      if (Object.values(topographyLayersRef.current ?? {}).some((layer) => layer.getVisible())) publishExplorationAvailability(mapZoomRef.current ?? 0);
    };
    const explorationTileFailed = (event: TileSourceEvent) => {
      const coordinate = (event.tile as DataTile).getTileCoord();
      explorationTileStates.set(terrainTileKey(coordinate), {
        loading: false,
        hasData: false,
        degraded: true,
        failed: true,
      });
      trimMapEntries(explorationTileStates, 128);
      if (Object.values(topographyLayersRef.current ?? {}).some((layer) => layer.getVisible())) publishExplorationAvailability(mapZoomRef.current ?? 0);
    };
    explorationSource?.on("tileloadstart", explorationTileStarted);
    explorationSource?.on("tileloadend", explorationTileLoaded);
    explorationSource?.on("tileloaderror", explorationTileFailed);

    const tileStarted = () => {
      pendingTiles += 1;
      onStatusChange({ ready: mapReady, loading: true, error: hasTileError });
    };
    const tileLoaded = () => {
      pendingTiles = Math.max(0, pendingTiles - 1);
      mapReady = true;
      onStatusChange({ ready: true, loading: pendingTiles > 0, error: hasTileError });
    };
    const tileFailed = () => {
      pendingTiles = Math.max(0, pendingTiles - 1);
      mapReady = true;
      hasTileError = true;
      onStatusChange({ ready: true, loading: pendingTiles > 0, error: true });
    };
    const firstRender = () => {
      mapReady = true;
      onStatusChange({ ready: true, loading: pendingTiles > 0, error: hasTileError });
    };

    const qgisTileStarted = () => {
      if (qgisLayer.getVisible() && !qgisFailed) onQgisStatusChange("loading");
    };
    const qgisTileLoaded = () => {
      if (!qgisLayer.getVisible() || qgisFailed) return;
      qgisLoadedOnce = true;
      if (initialQgisFailureTimer) clearTimeout(initialQgisFailureTimer);
      onQgisStatusChange("available");
    };
    const qgisTileFailed = () => {
      if (!qgisLayer.getVisible() || qgisFailed) return;
      if (qgisLoadedOnce) {
        qgisFailed = true;
        onQgisStatusChange("error");
        return;
      }
      // A single failed tile may be transient. Keep OSM available while QGIS
      // tries its other visible scale tiles, then fall back if none succeeds.
      if (!initialQgisFailureTimer) {
        initialQgisFailureTimer = setTimeout(() => {
          if (!qgisLoadedOnce && qgisLayer.getVisible()) {
            qgisFailed = true;
            onQgisStatusChange("error");
          }
        }, 1200);
      }
    };
    const qgisVisibilityChanged = () => {
      if (!qgisLayer.getVisible()) return;
      qgisFailed = false;
      qgisLoadedOnce = false;
      if (initialQgisFailureTimer) clearTimeout(initialQgisFailureTimer);
      initialQgisFailureTimer = undefined;
      onQgisStatusChange("loading");
      qgisSource.refresh();
    };
    const overlayListeners = Object.entries(overlaySources).map(([id, source]) => {
      const overlayId = id as GeographicOverlayId;
      const layer = overlayLayers[overlayId];
      const onTileLoad = () => {
        if (layer.getVisible()) onOverlayAvailabilityChange(overlayId, true);
      };
      const onTileError = () => {
        if (layer.getVisible()) onOverlayAvailabilityChange(overlayId, false);
      };
      const onVisibilityChange = () => {
        if (layer.getVisible()) source.refresh();
        else if (!overlayCompositeIdsRef.current.includes(overlayId)) onOverlayAvailabilityChange(overlayId, true);
      };
      layer.on("change:visible", onVisibilityChange);
      return { id: overlayId, source, layer, onTileLoad, onTileError, onVisibilityChange };
    });
    const compositeRequestGroups = new WeakMap<ImageSourceImage, { overlayIds: GeographicOverlayId[]; viewRevision: number }>();
    const currentCompositeRequestMatches = (event: ImageSourceEvent) => {
      const request = compositeRequestGroups.get(event.image);
      return isCurrentGeographicOverlayRequest(request?.overlayIds, request?.viewRevision,
        overlayCompositeIdsRef.current, map.getView().getRevision());
    };
    const compositeImageStarted = (event: ImageSourceEvent) => {
      compositeRequestGroups.set(event.image, {
        overlayIds: [...overlayCompositeIdsRef.current],
        viewRevision: map.getView().getRevision(),
      });
    };
    const compositeImageLoaded = (event: ImageSourceEvent) => {
      if (!geographicOverlayCompositeLayer.getVisible() || !currentCompositeRequestMatches(event)) return;
      overlayCompositeIdsRef.current.forEach((id) => onOverlayAvailabilityChange(id, true));
    };
    const compositeImageFailed = (event: ImageSourceEvent) => {
      if (!geographicOverlayCompositeLayer.getVisible() || overlayCompositeIdsRef.current.length === 0
        || !currentCompositeRequestMatches(event)) return;
      const failedIds = [...(compositeRequestGroups.get(event.image)?.overlayIds ?? [])];
      overlayCompositeIdsRef.current = [];
      geographicOverlayCompositeLayer.setVisible(false);
      failedIds.forEach((id) => {
        onOverlayAvailabilityChange(id, false);
        overlayLayers[id].setVisible(activeRef.current);
      });
    };
    osmSource.on("tileloadstart", tileStarted);
    osmSource.on("tileloadend", tileLoaded);
    osmSource.on("tileloaderror", tileFailed);
    qgisSource.on("imageloadstart", qgisTileStarted);
    qgisSource.on("imageloadend", qgisTileLoaded);
    qgisSource.on("imageloaderror", qgisTileFailed);
    qgisLayer.on("change:visible", qgisVisibilityChanged);
    Object.entries(overlaySources).forEach(([id, source]) => {
      const listeners = overlayListeners.find((item) => item.id === id);
      if (!listeners) return;
      source.on("imageloadend", listeners.onTileLoad);
      source.on("imageloaderror", listeners.onTileError);
    });
    geographicOverlayCompositeSource.on("imageloadstart", compositeImageStarted);
    geographicOverlayCompositeSource.on("imageloadend", compositeImageLoaded);
    geographicOverlayCompositeSource.on("imageloaderror", compositeImageFailed);
    map.once("rendercomplete", firstRender);
    mapRef.current = map;
    baseLayersRef.current = {
      osm: osmLayer,
      qgis: qgisLayer,
      vector: vectorBaseMapLayers,
      overlays: overlayLayers,
      geographicOverlayComposite: geographicOverlayCompositeLayer,
      topography: topographyLayers,
      nasaObservation: nasaObservationLayer,
      solar: solarLayer,
      highResolutionImagery: highResolutionLayer,
      highResolutionImageryPending: highResolutionPendingLayer,
      contours: contourLayer,
    };
    setMapGeneration((generation) => generation + 1);
    const updateCenter = () => {
      const center = map.getView().getCenter();
      if (!center) return;
      const [longitude, latitude] = toLonLat(center);
      const zoom = map.getView().getZoom() ?? 0;
      const size = map.getSize();
      const extent = size
        ? transformExtent(map.getView().calculateExtent(size), "EPSG:3857", "EPSG:4326") as [number, number, number, number]
        : [longitude, latitude, longitude, latitude] as [number, number, number, number];
      const resolution = map.getView().getResolution() ?? 0;
      mapZoomRef.current = zoom;
      updateExplorationVisibility(zoom, latitude, resolution);
      onCenterChange([longitude, latitude], extent, resolution, zoom);
      refreshSolarLayer();
      if (adaptiveCalculationPending) scheduleAdaptiveScaleAttempt();
    };
    map.on("moveend", updateCenter);
    map.on("change:size", updateCenter);
    updateCenter();
    refreshGlobalContours();
    const detachDrawingTools = onMapReady(map);

    return () => {
      disposedRef.current = true;
      activeBaseMapRef.current = null;
      cancelNasaObservationSource(nasaObservationLayer.getSource());
      osmSource.un("tileloadstart", tileStarted);
      osmSource.un("tileloadend", tileLoaded);
      osmSource.un("tileloaderror", tileFailed);
      qgisSource.un("imageloadstart", qgisTileStarted);
      qgisSource.un("imageloadend", qgisTileLoaded);
      qgisSource.un("imageloaderror", qgisTileFailed);
      qgisLayer.un("change:visible", qgisVisibilityChanged);
      geographicOverlayCompositeSource.un("imageloadstart", compositeImageStarted);
      geographicOverlayCompositeSource.un("imageloadend", compositeImageLoaded);
      geographicOverlayCompositeSource.un("imageloaderror", compositeImageFailed);
      overlayCompositeIdsRef.current = [];
      if (initialQgisFailureTimer) clearTimeout(initialQgisFailureTimer);
      overlayListeners.forEach(({ source, layer, onTileLoad, onTileError, onVisibilityChange }) => {
        source.un("imageloadend", onTileLoad);
        source.un("imageloaderror", onTileError);
        layer.un("change:visible", onVisibilityChange);
      });
      explorationSource?.un("tileloadstart", explorationTileStarted);
      explorationSource?.un("tileloadend", explorationTileLoaded);
      explorationSource?.un("tileloaderror", explorationTileFailed);
      explorationSource?.un("tileloadend", sampleLoadedTile);
      explorationSource?.un("tileloaderror", scaleTileFailed);
      if (elevationScaleTimer) clearTimeout(elevationScaleTimer);
      adaptiveCalculationPending = false;
      sampledTiles.clear();
      vectorTileListenersRef.current.forEach((cleanups) => cleanups.forEach((cleanup) => cleanup()));
      vectorTileListenersRef.current.clear();
      vectorPromisesRef.current.clear();
      vectorLoadedRef.current.clear();
      map.un("rendercomplete", firstRender);
      map.un("moveend", updateCenter);
      map.un("change:size", updateCenter);
      layerLoadBindingCleanups.forEach((cleanup) => cleanup());
      Array.from(sourceLoadCleanups).forEach((cleanup) => cleanup());
      cartographicLoads.clearAll();
      if (externalSourceLoadBinderRef.current === externalSourceLoadBinder) externalSourceLoadBinderRef.current = null;
      if (cartographicLoadsRegistryRef.current === cartographicLoads) cartographicLoadsRegistryRef.current = null;
      cartographicLoadsCallbackRef.current([]);
      map.un("moveend", refreshGlobalContours);
      map.un("change:size", refreshGlobalContours);
      solarLayer.setVisible(false);
      solarRequestIdentity += 1;
      detachSolarListeners();
      solarRefreshRef.current = null;
      contourController?.abort();
      contourRefreshRef.current = null;
      detachDrawingTools?.();
      map.setTarget(undefined);
      mapRef.current = null;
      baseLayersRef.current = null;
      topographyLayersRef.current = null;
      updateExplorationRef.current = null;
      scheduleElevationScaleRef.current = null;
    };
  }, [baseLayersRef, drawingsLayer, mapRef, measurementsLayer, pointInspectorLayer, placeSearchMarkerLayer, elevationProfileMarkerLayer, geometryBufferPreviewLayer, geometryOperationInputLayer, geometryOperationPreviewLayer, geometrySplitPreviewLayer, geometrySplitCutsLayer, publishedAlternativesLayer, onCenterChange, onMapReady, onOverlayAvailabilityChange, onQgisStatusChange, onStatusChange]);

  useEffect(() => {
    drawingsLayer.setVisible(!issueView);
    pointInspectorLayer.setVisible(!issueView);
    placeSearchMarkerLayer.setVisible(!issueView);
    elevationProfileMarkerLayer.setVisible(!issueView);
    geometryBufferPreviewLayer.setVisible(!issueView);
    geometryOperationInputLayer.setVisible(!issueView);
    geometryOperationPreviewLayer.setVisible(!issueView);
    if (issueView) {
      geometrySplitPreviewLayer.setVisible(false);
      geometrySplitCutsLayer.setVisible(false);
    }
    publishedAlternativesLayer.setVisible(issueView);
  }, [drawingsLayer, pointInspectorLayer, placeSearchMarkerLayer, elevationProfileMarkerLayer, geometryBufferPreviewLayer, geometryOperationInputLayer, geometryOperationPreviewLayer, geometrySplitPreviewLayer, geometrySplitCutsLayer, publishedAlternativesLayer, issueView]);

  useEffect(() => {
    const layer = baseLayersRef.current?.nasaObservation;
    if (!layer) return;
    const sourceId = satelliteImagerySourceId;
    const sourceKey = `${sourceId}:${satelliteObservationDate ?? "2000-01-01"}:${satelliteImageryRetryRevision}`;
    if (layer.get("imagerySourceKey") !== sourceKey || layer.get("imageryInitialized") !== true) {
      cancelNasaObservationSource(layer.getSource());
      layer.setSource(createNasaObservationSource(sourceId, satelliteObservationDate ?? "2000-01-01"));
      layer.set("imagerySourceKey", sourceKey);
      layer.set("imageryInitialized", true);
      layer.set("imageryLoaded", false);
      layer.set("imageryStatus", "loading");
    }
    const source = layer.getSource();
    if (!source) return;
    const visible = active && satelliteImageryVisible && Boolean(satelliteObservationDate);
    layer.setOpacity(nasaOpacityRatio(satelliteImageryOpacity));
    layer.setVisible(visible);
    if (!visible || !satelliteObservationDate) {
      onSatelliteImageryStatusChange(active && satelliteImageryVisible ? "no-observations" : "disabled");
      return;
    }
    const map = mapRef.current;
    if (!map) {
      onSatelliteImageryStatusChange("loading");
      return;
    }
    let activeProbe: AbortController | null = null;
    let lastProbeKey = "";
    let timer: ReturnType<typeof setTimeout> | null = null;
    const probeVisibleCenter = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        const view = map.getView();
        const center = view.getCenter();
        if (!center) return;
        const [longitude, latitude] = toLonLat(center);
        const size = map.getSize();
        const extent = size
          ? transformExtent(view.calculateExtent(size), "EPSG:3857", "EPSG:4326") as [number, number, number, number]
          : [longitude, latitude, longitude, latitude] as [number, number, number, number];
        const coordinates = gibsViewportTileCoordinates([longitude, latitude], extent, view.getZoom() ?? 0);
        const probeKey = `${sourceKey}:${coordinates.map((coordinate) => `${coordinate.z}/${coordinate.x}/${coordinate.y}`).join(",")}`;
        if (probeKey === lastProbeKey) return;
        lastProbeKey = probeKey;
        activeProbe?.abort();
        const controller = new AbortController();
        activeProbe = controller;
        onSatelliteImageryStatusChange("loading", coordinates);
        void inspectNasaGibsViewport(sourceId, satelliteObservationDate, coordinates, controller.signal).then((coverage) => {
          if (controller.signal.aborted || activeProbe !== controller || layer.getSource() !== source) return;
          const status: SatelliteImageryStatus = coverage;
          layer.set("imageryStatus", status);
          layer.set("imageryLoaded", coverage === "available" || coverage === "partial" || coverage === "unverified");
          onSatelliteImageryStatusChange(status, coordinates);
        }).catch((error: unknown) => {
          if (controller.signal.aborted || activeProbe !== controller || error instanceof DOMException && error.name === "AbortError") return;
          layer.set("imageryStatus", "error");
          onSatelliteImageryStatusChange("error");
        });
      }, 450);
    };
    const moveKey = map.on("moveend", probeVisibleCenter);
    const sizeKey = map.on("change:size", probeVisibleCenter);
    probeVisibleCenter();
    return () => {
      if (timer) clearTimeout(timer);
      activeProbe?.abort();
      unByKey([moveKey, sizeKey]);
    };
  }, [active, baseLayersRef, mapRef, satelliteImageryOpacity, satelliteImageryRetryRevision, satelliteImagerySourceId, satelliteImageryVisible, satelliteObservationDate, onSatelliteImageryStatusChange]);

  useEffect(() => {
    const layers = baseLayersRef.current;
    if (!layers) return;
    let primary = layers.highResolutionImagery;
    let pending = layers.highResolutionImageryPending;
    const opacity = highResolutionImageryOpacity / 100;
    primary.setOpacity(opacity);
    pending.setOpacity(opacity);

    if (!highResolutionImageryVisible) {
      primary.setVisible(false);
      pending.setVisible(false);
      onHighResolutionImageryStatusChange("disabled");
      return;
    }
    if (!highResolutionImagerySource) {
      primary.setVisible(false);
      pending.setVisible(false);
      onHighResolutionImageryDisplayedSourceChange(null);
      onHighResolutionImageryStatusChange("no-coverage");
      return;
    }
    if (!active) {
      primary.setVisible(false);
      pending.setVisible(false);
      onHighResolutionImageryStatusChange("disabled");
      return;
    }

    const currentSourceId = primary.get("imagerySourceId") as HighResolutionImagerySourceId | null;
    if (currentSourceId === highResolutionImagerySource) {
      pending.setVisible(false);
      primary.setVisible(true);
      const source = primary.getSource();
      let loaded = primary.get("imageryLoaded") === true;
      const onLoad = () => {
        loaded = true;
        primary.set("imageryLoaded", true);
        onHighResolutionImageryDisplayedSourceChange(highResolutionImagerySource);
        onHighResolutionImageryStatusChange("available");
      };
      const onError = () => {
        if (!loaded) onHighResolutionImageryStatusChange("error");
      };
      const keys = [source?.on("tileloadend", onLoad), source?.on("tileloaderror", onError)].filter(Boolean);
      onHighResolutionImageryDisplayedSourceChange(loaded ? highResolutionImagerySource : null);
      onHighResolutionImageryStatusChange(loaded ? "available" : "loading");
      return () => unByKey(keys as never);
    }

    const candidateSource = highResolutionImagerySource === "pnoa"
      ? new TileWMS({
        url: HIGH_RESOLUTION_IMAGERY.pnoa.url,
        params: { LAYERS: HIGH_RESOLUTION_IMAGERY.pnoa.layer, VERSION: "1.3.0", FORMAT: "image/jpeg", TRANSPARENT: false },
        crossOrigin: "anonymous",
        attributions: HIGH_RESOLUTION_IMAGERY.pnoa.attribution,
      })
      : new XYZ({
        url: HIGH_RESOLUTION_IMAGERY.sentinel2024.urlTemplate,
        maxZoom: HIGH_RESOLUTION_IMAGERY.sentinel2024.maxZoom,
        crossOrigin: "anonymous",
        attributions: HIGH_RESOLUTION_IMAGERY.sentinel2024.attribution,
      });
    pending.setSource(candidateSource);
    pending.set("imagerySourceId", highResolutionImagerySource);
    pending.set("imageryLoaded", false);
    pending.setOpacity(opacity);
    pending.setVisible(true);
    primary.setVisible(primary.get("imageryLoaded") === true);
    onHighResolutionImageryStatusChange("loading");

    let inFlight = 0;
    let loadedAny = false;
    let hadError = false;
    let settleTimer: number | null = null;
    let failureTimer: number | null = window.setTimeout(() => {
      failureTimer = null;
      if (!loadedAny || inFlight > 0) {
        pending.setVisible(false);
        primary.setVisible(primary.get("imageryLoaded") === true);
        onHighResolutionImageryStatusChange("error");
      }
    }, 15_000);
    const clearTimers = () => {
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      if (failureTimer !== null) window.clearTimeout(failureTimer);
    };
    const swapIfReady = () => {
      if (inFlight > 0) return;
      if (settleTimer !== null) window.clearTimeout(settleTimer);
      settleTimer = window.setTimeout(() => {
        if (failureTimer !== null) window.clearTimeout(failureTimer);
        failureTimer = null;
        if (!loadedAny || baseLayersRef.current !== layers) {
          pending.setVisible(false);
          primary.setVisible(primary.get("imageryLoaded") === true);
          onHighResolutionImageryStatusChange("error");
          return;
        }
        pending.set("imageryLoaded", true);
        pending.setVisible(true);
        primary.setVisible(false);
        const oldPrimary = primary;
        layers.highResolutionImagery = pending;
        layers.highResolutionImageryPending = oldPrimary;
        onHighResolutionImageryDisplayedSourceChange(highResolutionImagerySource);
        onHighResolutionImageryStatusChange(highResolutionImageryLoadStatus(loadedAny, hadError));
      }, 120);
    };
    const onStart = () => {
      inFlight += 1;
      if (settleTimer !== null) window.clearTimeout(settleTimer);
    };
    const onEnd = () => {
      loadedAny = true;
      pending.set("imageryLoaded", true);
      inFlight = Math.max(0, inFlight - 1);
      swapIfReady();
    };
    const onError = () => {
      hadError = true;
      inFlight = Math.max(0, inFlight - 1);
      swapIfReady();
    };
    const keys = [
      candidateSource.on("tileloadstart", onStart),
      candidateSource.on("tileloadend", onEnd),
      candidateSource.on("tileloaderror", onError),
    ];
    return () => {
      clearTimers();
      unByKey(keys);
    };
  }, [active, baseLayersRef, highResolutionImageryVisible, highResolutionImagerySource, onHighResolutionImageryDisplayedSourceChange, onHighResolutionImageryStatusChange]);

  useEffect(() => {
    const layers = baseLayersRef.current;
    if (!layers) return;
    const opacity = highResolutionImageryOpacity / 100;
    layers.highResolutionImagery.setOpacity(opacity);
    layers.highResolutionImageryPending.setOpacity(opacity);
  }, [baseLayersRef, highResolutionImageryOpacity]);

  useEffect(() => {
    const layers = baseLayersRef.current;
    if (!layers) return;
    const visibleIds = new Set<CartographicLayerId>();
    if (active && highResolutionImageryVisible) visibleIds.add("high-resolution-imagery");
    if (active && satelliteImageryVisible) visibleIds.add("nasa-observation");
    if (active && solarVisible) visibleIds.add(SOLAR_CARTOGRAPHIC_LAYER_ID);
    if (active && layers.topography) {
      (Object.keys(topographicVisibility) as TopographicLayerId[]).forEach((id) => {
        if (topographicVisibility[id]) visibleIds.add(`topography:${id}`);
      });
    }
    if (active) {
      (Object.keys(overlayVisibility) as GeographicOverlayId[]).forEach((id) => {
        if (overlayVisibility[id]) visibleIds.add(`geographic:${id}`);
      });
      if (contoursVisible) visibleIds.add("geographic:contours");
    }
    const visibleOrder = cartographicLayerOrder.filter((id) => visibleIds.has(id));
    const compositeIds = compositableGeographicOverlayRun(visibleOrder, overlayOpacities);
    overlayCompositeIdsRef.current = compositeIds ?? [];

    const compositeLayer = layers.geographicOverlayComposite;
    const compositeSource = compositeLayer.getSource();
    if (compositeIds && compositeSource) {
      const requestedLayers = geographicOverlayWmsLayers(compositeIds);
      if (compositeSource.getParams().LAYERS !== requestedLayers) {
        compositeSource.updateParams({ LAYERS: requestedLayers });
      }
      const firstLayerId = `geographic:${compositeIds[0]}` as CartographicLayerId;
      const firstLayerIndex = cartographicLayerOrder.indexOf(firstLayerId);
      compositeLayer.setZIndex(90 - (firstLayerIndex < 0 ? cartographicLayerOrder.length : firstLayerIndex));
      compositeLayer.setVisible(true);
    } else {
      compositeLayer.setVisible(false);
    }

    const compositedIds = new Set(compositeIds ?? []);
    (Object.keys(overlayVisibility) as GeographicOverlayId[]).forEach((id) => {
      layers.overlays[id].setOpacity(overlayOpacities[id] / 100);
      layers.overlays[id].setVisible(active && overlayVisibility[id] && !compositedIds.has(id));
    });
  }, [active, baseLayersRef, cartographicLayerOrder, contoursVisible, highResolutionImageryVisible,
    overlayOpacities, overlayVisibility, satelliteImageryVisible, solarVisible, topographicVisibility, mapGeneration]);

  useEffect(() => {
    const layer = baseLayersRef.current?.contours;
    if (!layer) return;
    layer.setOpacity(contourOpacity / 100);
    layer.setVisible(active && contoursVisible);
    layer.changed();
    contourRefreshRef.current?.();
  }, [active, baseLayersRef, contoursVisible, contourInterval, contourOpacity, contourMajorLines, contourLabels,
    contourLineWidth, contourLineColor, mapGeneration]);

  useEffect(() => {
    const layers = baseLayersRef.current;
    if (!layers) return;
    const indexById = new globalThis.Map(cartographicLayerOrder.map((id, index) => [id, index] as const));
    const order = (id: CartographicLayerId) => 90 - (indexById.get(id) ?? cartographicLayerOrder.length);
    layers.highResolutionImagery.setZIndex(order("high-resolution-imagery"));
    layers.highResolutionImageryPending.setZIndex(order("high-resolution-imagery") + 0.01);
    layers.nasaObservation.setZIndex(order("nasa-observation"));
    layers.solar.setZIndex(order(SOLAR_CARTOGRAPHIC_LAYER_ID));
    layers.contours.setZIndex(order("geographic:contours"));
    (Object.keys(layers.overlays) as GeographicOverlayId[]).forEach((id) => layers.overlays[id].setZIndex(order(`geographic:${id}`)));
    const compositeFirstId = overlayCompositeIdsRef.current[0];
    if (compositeFirstId) layers.geographicOverlayComposite.setZIndex(order(`geographic:${compositeFirstId}`));
    if (layers.topography) (Object.keys(layers.topography) as TopographicLayerId[]).forEach((id) => layers.topography?.[id].setZIndex(order(`topography:${id}`)));
    // Drawings and interaction overlays always stay above cartographic layers.
    [drawingsLayer, geometrySplitPreviewLayer, geometrySplitCutsLayer, pointInspectorLayer, placeSearchMarkerLayer, elevationProfileMarkerLayer, geometryBufferPreviewLayer, geometryOperationInputLayer, geometryOperationPreviewLayer, publishedAlternativesLayer, measurementsLayer].forEach((layer, index) => layer.setZIndex(100 + index));
  }, [baseLayersRef, cartographicLayerOrder, drawingsLayer, geometrySplitPreviewLayer, geometrySplitCutsLayer, measurementsLayer, pointInspectorLayer, placeSearchMarkerLayer, elevationProfileMarkerLayer, geometryBufferPreviewLayer, geometryOperationInputLayer, geometryOperationPreviewLayer, publishedAlternativesLayer]);

  useEffect(() => {
    solarRefreshRef.current?.();
  }, [active, baseLayersRef, solarCatalogStatus, solarSelectedProduct, solarVisible, solarOpacity, solarRetryRevision, mapGeneration]);

  useEffect(() => {
    const view = mapRef.current?.getView();
    if (!view) return;
    const center = view.getCenter();
    const latitude = center ? toLonLat(center)[1] : CRETE_CENTER[1];
    updateExplorationRef.current?.(
      view.getZoom() ?? 0,
      latitude,
      view.getResolution() ?? 1,
    );
    mapRef.current?.render();
  }, [active, topographicVisibility, topographicOpacities, explorationElevationMode, mapGeneration]);

  useEffect(() => {
    scheduleElevationScaleRef.current?.();
  }, [explorationElevationMode, explorationElevationScaleRefresh, mapGeneration]);

  useEffect(() => {
    const layers = baseLayersRef.current;
    if (!layers) return;

    const activate = (id: BaseMapId) => {
      const styleId: OpenFreeMapId | null = id in OPEN_FREE_MAP_STYLES ? id as OpenFreeMapId : null;
      const useVectorStyle = Boolean(styleId && vectorLoadedRef.current.has(styleId));
      layers.osm.setVisible(id === "osm");
      layers.qgis.setVisible(id === "qgis");
      (Object.keys(layers.vector) as OpenFreeMapId[]).forEach((vectorId) => {
        layers.vector[vectorId].setVisible(vectorId === styleId && useVectorStyle);
      });
      activeBaseMapRef.current = id;
      const view = mapRef.current?.getView();
      const center = view?.getCenter();
      if (view) {
        updateExplorationRef.current?.(
          view.getZoom() ?? 0,
          center ? toLonLat(center)[1] : 0,
          view.getResolution() ?? 1,
        );
      }
      mapRef.current?.render();
    };

    if (baseMap === "osm" || baseMap === "qgis" || baseMap === "none") {
      activate(baseMap);
      return;
    }

    const styleId = baseMap as OpenFreeMapId;
    const group = layers.vector[styleId];
    if (vectorLoadedRef.current.has(styleId)) {
      activate(baseMap);
      onOpenFreeMapStatusChange(styleId, "available");
      return;
    }

    onOpenFreeMapStatusChange(styleId, "loading");
    if (vectorPromisesRef.current.has(styleId)) return;

    const vectorStyleRegistry = cartographicLoadsRegistryRef.current;
    const vectorStyleToken = {};
    vectorStyleRegistry?.begin("base-map", vectorStyleToken);
    let vectorStyleSettled = false;
    const finishVectorStyleLoad = (status: "finished" | "error" | "cancelled") => {
      if (vectorStyleSettled) return;
      vectorStyleSettled = true;
      vectorStyleRegistry?.finish("base-map", vectorStyleToken, status);
    };
    const styleUrl = OPEN_FREE_MAP_STYLES[styleId].url;
    let loadPromise: Promise<void>;
    loadPromise = import("ol-mapbox-style")
      .then(({ apply }) => apply(group, styleUrl))
      .then(() => {
        if (disposedRef.current || baseLayersRef.current?.vector[styleId] !== group) {
          finishVectorStyleLoad("cancelled");
          if (vectorPromisesRef.current.get(styleId) === loadPromise) {
            vectorPromisesRef.current.delete(styleId);
          }
          return;
        }
        vectorLoadedRef.current.add(styleId);

        const cleanups: VectorTileListenerCleanup[] = [];
        group.getLayers().forEach((layer) => {
          if (!(layer instanceof VectorTileLayer)) return;
          const source = layer.getSource();
          if (!source) return;
          source.setAttributions(OPEN_FREE_MAP_ATTRIBUTION_HTML);

          let failedTiles = 0;
          let errorTimer: ReturnType<typeof setTimeout> | undefined;
          const onLoad = () => {
            failedTiles = 0;
            if (errorTimer) clearTimeout(errorTimer);
            errorTimer = undefined;
            const isActiveBackground = activeBaseMapRef.current === styleId;
            if (isActiveBackground) {
              onOpenFreeMapStatusChange(styleId, "available");
              activate(styleId);
            }
          };
          const onError = () => {
            failedTiles += 1;
            if (errorTimer) return;
            errorTimer = setTimeout(() => {
              errorTimer = undefined;
              const isActiveBackground = activeBaseMapRef.current === styleId;
              if (failedTiles > 0 && isActiveBackground) {
                onOpenFreeMapStatusChange(styleId, "error");
                activate("osm");
              }
            }, 2500);
          };
          source.on("tileloadend", onLoad);
          source.on("tileloaderror", onError);
          const sourceBinding = externalSourceLoadBinderRef.current?.(source as object, "tile",
            () => activeBaseMapRef.current === styleId && activeRef.current ? ["base-map"] : []);
          if (sourceBinding) cleanups.push(sourceBinding.cleanup);
          cleanups.push(() => {
            if (errorTimer) clearTimeout(errorTimer);
            source.un("tileloadend", onLoad);
            source.un("tileloaderror", onError);
          });
        });
        vectorTileListenersRef.current.set(styleId, cleanups);

        onOpenFreeMapStatusChange(styleId, "available");
        finishVectorStyleLoad("finished");
        if (baseMapRef.current === baseMap) activate(baseMap);
      })
      .catch(() => {
        finishVectorStyleLoad("error");
        group.getLayers().clear();
        if (baseLayersRef.current?.vector[styleId] !== group) {
          if (vectorPromisesRef.current.get(styleId) === loadPromise) {
            vectorPromisesRef.current.delete(styleId);
          }
          return;
        }
        vectorLoadedRef.current.delete(styleId);
        vectorPromisesRef.current.delete(styleId);
        if (!disposedRef.current) {
          onOpenFreeMapStatusChange(styleId, "error");
          if (baseMapRef.current === styleId) activate("osm");
        }
      });
    vectorPromisesRef.current.set(styleId, loadPromise);
  }, [active, baseLayersRef, baseMap, mapGeneration, mapRef, onOpenFreeMapStatusChange]);


  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!active) {
      suspendedRef.current = true;
      map.setTarget(undefined);
      return;
    }

    const target = targetRef.current;
    if (target && (!map.getTargetElement() || suspendedRef.current)) map.setTarget(target);
    if (suspendedRef.current) {
      const view = map.getView();
      view.setCenter(fromLonLat(centerRef.current, view.getProjection()));
      view.setZoom(zoomRef.current);
      view.setRotation(0);
      suspendedRef.current = false;
    }

    const frame = requestAnimationFrame(() => {
      map.updateSize();
      map.render();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, mapGeneration, mapRef]);



  return (
    <>
      <div
        ref={targetRef}
        className={`map-canvas${active ? "" : " map-canvas--inactive"}`}
        role="application"
        aria-label="Mapa interactivo"
        tabIndex={0}
      />
      {active && highResolutionImageryVisible && (highResolutionImageryStatus === "loading" || highResolutionImageryStatus === "error") && (
        <div className={`map-imagery-status${highResolutionImageryStatus === "error" ? " map-imagery-status--error" : ""}`} role={highResolutionImageryStatus === "error" ? "alert" : "status"}>
          {highResolutionImageryStatus === "loading" ? "Cargando imágenes; se mantiene visible la fuente anterior…" : "No se pudo cargar la nueva fuente; se conserva la imagen disponible."}
        </div>
      )}
    </>
  );
}
