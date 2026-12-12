import { useEffect, useMemo, useRef, useState } from "react";
import { Compass, LoaderCircle, Mountain } from "lucide-react";
import {
  Map as MapLibreMap,
  NavigationControl,
  ScaleControl,
  setWorkerUrl,
  type GeoJSONSource,
  type MapMouseEvent,
  type ErrorEvent as MapLibreErrorEvent,
} from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";
import "maplibre-gl/dist/maplibre-gl.css";
import { OPEN_FREE_MAP_STYLES, type OpenFreeMapId } from "@/lib/base-maps";
import {
  HIGH_RESOLUTION_IMAGERY,
  highResolutionImageryLoadStatus,
  SOLAR_CARTOGRAPHIC_LAYER_ID,
  type HighResolutionImagerySourceId,
  type HighResolutionImageryStatus,
  type SatelliteImageryStatus,
} from "@/lib/cartographic-layers";
import type { CartographicLayerId } from "@/lib/cartographic-layers";
import { gibsViewportTileCoordinates, inspectNasaGibsViewport, nasaOpacityRatio, NASA_GIBS_PRODUCTS, type NasaGibsProductId, type NasaGibsTileCoordinate, type NasaGibsTileCoverage } from "@/lib/nasa-gibs";
import { nasaGibsMaskedTileTemplate } from "@/lib/nasa-gibs-protocol";
import { subscribeTerrariumDemTiles, TERRARIUM_DEM_TILE_TEMPLATE, type TerrariumDemTileEvent } from "@/lib/terrarium-dem-protocol";
import { EXPLORATION_TERRAIN } from "@/lib/exploration-terrain";
import type { TopographicOpacity, TopographicVisibility } from "@/lib/topographic-layers";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { Feature, FeatureCollection, Geometry } from "geojson";
import { loadGlobalContourCollections } from "@/lib/global-terrain-contour-source";
import { lonLatBoundsToWebMercatorExtent, resolveGlobalContourInterval, visibleDemTiles, type GlobalContourInterval } from "@/lib/global-terrain-contours";
import { buildSolarWmsTileTemplate, isOutsideSolarExtent, shouldRequestSolarWms, type SolarCatalogState, type SolarProduct, type SolarWmsStatus } from "@/lib/solar-products";
import { CARTOGRAPHIC_LOADING_TIMING, CartographicLoadRegistry, type CartographicLoadId, type CartographicLoadSnapshot } from "@/lib/cartographic-loading";

export type Terrain3DCamera = {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
};

type Terrain3DViewProps = {
  center: [number, number];
  zoom: number;
  bearing: number;
  pitch: number;
  styleId: OpenFreeMapId;
  cartographicLayerOrder: CartographicLayerId[];
  topographicVisibility: TopographicVisibility;
  topographicOpacities: TopographicOpacity;
  contoursVisible: boolean;
  contourInterval: GlobalContourInterval;
  contourOpacity: number;
  contourMajorLines: boolean;
  contourLabels: boolean;
  contourLineWidth: number;
  contourLineColor: string;
  onContourStatusChange: (status: "disabled" | "loading" | "available" | "partial" | "no-data" | "error", resolution: string | null) => void;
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
  onSolarWmsStatusChange: (status: SolarWmsStatus) => void;
  onCartographicLoadsChange: (loads: CartographicLoadSnapshot[]) => void;
  highResolutionImageryVisible: boolean;
  highResolutionImageryOpacity: number;
  highResolutionImagerySource: HighResolutionImagerySourceId | null;
  onHighResolutionImageryDisplayedSourceChange: (source: HighResolutionImagerySourceId | null) => void;
  onHighResolutionImageryStatusChange: (status: HighResolutionImageryStatus) => void;
  onSatelliteImageryStatusChange: (status: SatelliteImageryStatus, coordinates?: NasaGibsTileCoordinate[]) => void;
  exaggeration: number;
  theme: "light" | "dark";
  navigationRevision: number;
  onCameraChange: (camera: Terrain3DCamera) => void;
  onCameraReaderChange: (reader: (() => Terrain3DCamera) | null) => void;
  onLocateElementReaderChange: (reader: ((element: DrawnElement) => void) | null) => void;
  elements: DrawnElement[];
  selectedIds: string[];
  onSelectElement: (id: string) => void;
  onStyleChange: (style: OpenFreeMapId) => void;
  onExaggerationChange: (value: number) => void;
};

const TERRAIN_SOURCE_ID = "crete-valley-terrain";
const HILLSHADE_LAYER_ID = "crete-valley-hillshade";
const GEOMETRIES_SOURCE_ID = "crete-valley-user-geometries";
const GEOMETRY_FILL_LAYER_ID = "crete-valley-user-geometry-fill";
const GEOMETRY_OUTLINE_LAYER_ID = "crete-valley-user-geometry-outline";
const GEOMETRY_LINE_LAYER_ID = "crete-valley-user-lines";
const GEOMETRY_POINT_LAYER_ID = "crete-valley-user-points";
const GEOMETRY_LAYER_IDS = [GEOMETRY_FILL_LAYER_ID, GEOMETRY_OUTLINE_LAYER_ID, GEOMETRY_LINE_LAYER_ID, GEOMETRY_POINT_LAYER_ID];
const SATELLITE_SOURCE_ID = "crete-valley-nasa-gibs";
const SATELLITE_LAYER_ID = "crete-valley-nasa-gibs-imagery";
const SOLAR_SOURCE_ID = "crete-valley-solar-wms";
const SOLAR_LAYER_ID = "crete-valley-solar-wms-imagery";
const HIGH_RES_SOURCE_ID = "crete-valley-high-resolution-imagery";
const HIGH_RES_LAYER_ID = "crete-valley-high-resolution-layer";
const CONTOUR_SOURCE_ID = "crete-valley-global-contours";
const CONTOUR_LINE_LAYER_ID = "crete-valley-global-contour-lines";
const CONTOUR_LABEL_LAYER_ID = "crete-valley-global-contour-labels";
const MAX_MAP_ZOOM = 18;
const MIN_MAP_ZOOM = 1;
const MAX_MAP_PITCH = 82;
const MIN_MAP_PITCH = 0;

type GeometryProperties = {
  elementId: string;
  name: string;
  geometryKind: "surface" | "line" | "point";
  selected: boolean;
};

type GeometryFeature = Feature<Geometry, GeometryProperties>;
type GeometryCollection = FeatureCollection<Geometry, GeometryProperties>;

function createGeometryCollection(elements: DrawnElement[], selectedIds: string[]): GeometryCollection {
  const selected = new Set(selectedIds);
  const features: GeometryFeature[] = [];
  for (const element of elements) {
    const geometry = element.geoJsonGeometry ?? element.geoJsonLineString ?? element.geoJsonPoint;
    if (!geometry) continue;
    const geometryKind: GeometryProperties["geometryKind"] = element.geoJsonGeometry
      ? "surface"
      : element.geoJsonLineString ? "line" : "point";
    features.push({
      type: "Feature",
      id: element.id,
      properties: {
        elementId: element.id,
        name: element.name,
        geometryKind,
        selected: selected.has(element.id),
      },
      geometry: geometry as Geometry,
    });
  }
  return { type: "FeatureCollection", features };
}

function geometryBounds(element: DrawnElement): [[number, number], [number, number]] | null {
  if (element.bboxWgs84) {
    const [west, south, east, north] = element.bboxWgs84;
    return [[west, south], [east, north]];
  }

  const coordinates = element.geoJsonPoint?.coordinates
    ?? element.geoJsonLineString?.coordinates
    ?? element.geoJsonGeometry?.coordinates;
  if (!coordinates) return null;
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  const visit = (value: unknown) => {
    if (!Array.isArray(value)) return;
    if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number") {
      west = Math.min(west, value[0]);
      east = Math.max(east, value[0]);
      south = Math.min(south, value[1]);
      north = Math.max(north, value[1]);
      return;
    }
    value.forEach(visit);
  };
  visit(coordinates);
  if (![west, south, east, north].every(Number.isFinite)) return null;
  const minimumSpan = 0.002;
  const spanX = east - west;
  if (spanX < minimumSpan) {
    const padding = (minimumSpan - spanX) / 2;
    west -= padding;
    east += padding;
  }
  const spanY = north - south;
  if (spanY < minimumSpan) {
    const padding = (minimumSpan - spanY) / 2;
    south -= padding;
    north += padding;
  }
  return [[west, south], [east, north]];
}

function isOpenFreeMapId(value: string): value is OpenFreeMapId {
  return value in OPEN_FREE_MAP_STYLES;
}

function terrainStyleUrl(styleId: OpenFreeMapId): string {
  return OPEN_FREE_MAP_STYLES[styleId].url;
}

function tileIntersectsBounds(
  key: string,
  bounds: ReturnType<MapLibreMap["getBounds"]>,
  centerLongitude: number,
): boolean {
  const [zoom, rawX, y] = key.split("/").map(Number);
  const count = 2 ** zoom;
  if (![zoom, rawX, y].every(Number.isFinite) || zoom < 0 || y < 0 || y >= count) return false;
  const x = ((rawX % count) + count) % count;
  const west = x / count * 360 - 180;
  const east = (x + 1) / count * 360 - 180;
  const south = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y + 1) / count))) * 180 / Math.PI;
  const north = Math.atan(Math.sinh(Math.PI * (1 - 2 * y / count))) * 180 / Math.PI;
  if (north < bounds.getSouth() || south > bounds.getNorth()) return false;
  if (bounds.getEast() - bounds.getWest() >= 360) return true;
  const shift = Math.round((centerLongitude - (west + east) / 2) / 360) * 360;
  return east + shift >= bounds.getWest() && west + shift <= bounds.getEast();
}

export default function Terrain3DView({
  center,
  zoom,
  bearing,
  pitch,
  styleId,
  cartographicLayerOrder,
  topographicVisibility,
  topographicOpacities,
  contoursVisible,
  contourInterval,
  contourOpacity,
  contourMajorLines,
  contourLabels,
  contourLineWidth,
  contourLineColor,
  onContourStatusChange,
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
  onSolarWmsStatusChange,
  onCartographicLoadsChange,
  highResolutionImageryVisible,
  highResolutionImageryOpacity,
  highResolutionImagerySource,
  onHighResolutionImageryDisplayedSourceChange,
  onHighResolutionImageryStatusChange,
  onSatelliteImageryStatusChange,
  exaggeration,
  theme,
  navigationRevision,
  onCameraChange,
  onCameraReaderChange,
  onLocateElementReaderChange,
  elements,
  selectedIds,
  onSelectElement,
  onStyleChange,
  onExaggerationChange,
}: Terrain3DViewProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const cartographicLoadsCallbackRef = useRef(onCartographicLoadsChange);
  const cartographicLoadsRegistryRef = useRef<CartographicLoadRegistry | null>(null);
  const exaggerationRef = useRef(exaggeration);
  const themeRef = useRef(theme);
  const currentStyleRef = useRef(styleId);
  const cartographicLayerOrderRef = useRef(cartographicLayerOrder);
  const contourSettingsRef = useRef({ visible: contoursVisible, interval: contourInterval, opacity: contourOpacity,
    majorLines: contourMajorLines, labels: contourLabels, width: contourLineWidth, color: contourLineColor });
  const contourStatusRef = useRef(onContourStatusChange);
  const topographicVisibilityRef = useRef(topographicVisibility);
  const topographicOpacitiesRef = useRef(topographicOpacities);
  const refreshContoursRef = useRef<(() => void) | null>(null);
  const satelliteImageryVisibleRef = useRef(satelliteImageryVisible);
  const satelliteImageryOpacityRef = useRef(satelliteImageryOpacity);
  const satelliteImagerySourceRef = useRef(satelliteImagerySourceId);
  const satelliteObservationDateRef = useRef(satelliteObservationDate);
  const satelliteImageryRetryRevisionRef = useRef(satelliteImageryRetryRevision);
  const solarSettingsRef = useRef({ catalogStatus: solarCatalogStatus, product: solarSelectedProduct, visible: solarVisible, opacity: solarOpacity, retryRevision: solarRetryRevision });
  const solarStatusRef = useRef(onSolarWmsStatusChange);
  const updateSolarImageryRef = useRef<(() => void) | null>(null);
  const highResolutionVisibleRef = useRef(highResolutionImageryVisible);
  const highResolutionOpacityRef = useRef(highResolutionImageryOpacity);
  const highResolutionSourceRef = useRef(highResolutionImagerySource);
  const highResolutionDisplayedSourceRef = useRef(onHighResolutionImageryDisplayedSourceChange);
  const satelliteImageryStatusRef = useRef(onSatelliteImageryStatusChange);
  const highResolutionStatusRef = useRef(onHighResolutionImageryStatusChange);
  const updateSatelliteImageryRef = useRef<(() => void) | null>(null);
  const navigationRef = useRef({ center, zoom, bearing, pitch });
  const elementsRef = useRef(elements);
  const onSelectElementRef = useRef(onSelectElement);
  const geometryCollection = useMemo(() => createGeometryCollection(elements, selectedIds), [elements, selectedIds]);
  const geometryCollectionRef = useRef<GeometryCollection>(geometryCollection);
  const [terrainTiles, setTerrainTiles] = useState({ available: 0, missing: 0 });
  const [loadError, setLoadError] = useState<string | null>(null);

  exaggerationRef.current = exaggeration;
  themeRef.current = theme;
  navigationRef.current = { center, zoom, bearing, pitch };
  elementsRef.current = elements;
  onSelectElementRef.current = onSelectElement;
  geometryCollectionRef.current = geometryCollection;
  cartographicLayerOrderRef.current = cartographicLayerOrder;
  topographicVisibilityRef.current = topographicVisibility;
  topographicOpacitiesRef.current = topographicOpacities;
  contourSettingsRef.current = { visible: contoursVisible, interval: contourInterval, opacity: contourOpacity,
    majorLines: contourMajorLines, labels: contourLabels, width: contourLineWidth, color: contourLineColor };
  contourStatusRef.current = onContourStatusChange;
  satelliteImageryVisibleRef.current = satelliteImageryVisible;
  satelliteImageryOpacityRef.current = satelliteImageryOpacity;
  satelliteImagerySourceRef.current = satelliteImagerySourceId;
  satelliteObservationDateRef.current = satelliteObservationDate;
  highResolutionVisibleRef.current = highResolutionImageryVisible;
  highResolutionOpacityRef.current = highResolutionImageryOpacity;
  highResolutionSourceRef.current = highResolutionImagerySource;
  highResolutionDisplayedSourceRef.current = onHighResolutionImageryDisplayedSourceChange;
  satelliteImageryStatusRef.current = onSatelliteImageryStatusChange;
  satelliteImageryRetryRevisionRef.current = satelliteImageryRetryRevision;
  highResolutionStatusRef.current = onHighResolutionImageryStatusChange;
  solarSettingsRef.current = { catalogStatus: solarCatalogStatus, product: solarSelectedProduct, visible: solarVisible, opacity: solarOpacity, retryRevision: solarRetryRevision };
  solarStatusRef.current = onSolarWmsStatusChange;
  cartographicLoadsCallbackRef.current = onCartographicLoadsChange;

  useEffect(() => {
    if (!containerRef.current) return;
    setWorkerUrl(workerUrl);

    setLoadError(null);
    setTerrainTiles({ available: 0, missing: 0 });
    const cartographicLoads = new CartographicLoadRegistry((layerIds) => cartographicLoadsCallbackRef.current(layerIds));
    cartographicLoadsRegistryRef.current = cartographicLoads;
    const initialStyleToken = {};
    cartographicLoads.begin("base-map", initialStyleToken);
    let map: MapLibreMap;
    try {
      map = new MapLibreMap({
        container: containerRef.current,
        style: terrainStyleUrl(styleId),
        center,
        zoom: Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, zoom)),
        bearing,
        pitch: Math.max(MIN_MAP_PITCH, Math.min(MAX_MAP_PITCH, pitch)),
        minZoom: MIN_MAP_ZOOM,
        maxZoom: MAX_MAP_ZOOM,
        maxPitch: 82,
        attributionControl: { compact: true },
        canvasContextAttributes: { antialias: false, powerPreference: "low-power" },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Este navegador no dispone de WebGL compatible.";
      setLoadError(message);
      cartographicLoads.finish("base-map", initialStyleToken, "error");
      cartographicLoadsCallbackRef.current([]);
      if (cartographicLoadsRegistryRef.current === cartographicLoads) cartographicLoadsRegistryRef.current = null;
      return;
    }
    mapRef.current = map;
    let styleSourceRevision = 0;
    let satelliteSourceGeneration = 0;
    let satelliteSourceId = `${SATELLITE_SOURCE_ID}-${styleSourceRevision}-0`;
    let satelliteSourceKey = "";
    let solarSourceGeneration = 0;
    let solarSourceId = `${SOLAR_SOURCE_ID}-${styleSourceRevision}-0`;
    let solarSourceKey = "";
    let highResolutionSourceGeneration = 0;
    let highResolutionSourceId = `${HIGH_RES_SOURCE_ID}-${styleSourceRevision}-0`;
    let highResolutionSourceKey = "";
    let styleWatchdog: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      styleWatchdog = null;
      cartographicLoads.markUncertain("base-map", initialStyleToken);
    }, CARTOGRAPHIC_LOADING_TIMING.requestWatchdogMs);
    const finishInitialStyleLoad = () => {
      cartographicLoads.finish("base-map", initialStyleToken);
      if (styleWatchdog) clearTimeout(styleWatchdog);
      styleWatchdog = null;
    };
    type TrackedSourceRequest = {
      token: object;
      layerIds: CartographicLoadId[];
      status: "active" | "uncertain";
      watchdog: ReturnType<typeof setTimeout> | null;
    };
    const sourceRequests = new Map<string, TrackedSourceRequest[]>();
    const finishTrackedSource = (sourceId: string, status: "finished" | "error" | "cancelled" = "finished") => {
      const requests = sourceRequests.get(sourceId);
      if (!requests) return;
      sourceRequests.delete(sourceId);
      requests.forEach((request) => {
        if (request.watchdog !== null) clearTimeout(request.watchdog);
        request.layerIds.forEach((id) => cartographicLoads.finish(id, request.token, status));
      });
    };
    const clearTrackedSources = () => [...sourceRequests.keys()].forEach((sourceId) => finishTrackedSource(sourceId, "cancelled"));
    const sourceLayerIds = (sourceId: string): CartographicLoadId[] => {
      if (sourceId === satelliteSourceId) return map.getLayer(SATELLITE_LAYER_ID)
        && map.getLayoutProperty(SATELLITE_LAYER_ID, "visibility") === "visible" ? ["nasa-observation"] : [];
      if (sourceId === solarSourceId) return map.getLayer(SOLAR_LAYER_ID)
        && map.getLayoutProperty(SOLAR_LAYER_ID, "visibility") === "visible" ? [SOLAR_CARTOGRAPHIC_LAYER_ID] : [];
      if (sourceId === highResolutionSourceId) return map.getLayer(HIGH_RES_LAYER_ID)
        && map.getLayoutProperty(HIGH_RES_LAYER_ID, "visibility") === "visible" ? ["high-resolution-imagery"] : [];
      if (sourceId === TERRAIN_SOURCE_ID) return ["topography:elevation"];
      const customSourceIds = new Set([GEOMETRIES_SOURCE_ID, CONTOUR_SOURCE_ID]);
      return !customSourceIds.has(sourceId) && Object.hasOwn(map.getStyle()?.sources ?? {}, sourceId) ? ["base-map"] : [];
    };
    const handleSourceLoading = (event: { sourceId?: string; isSourceLoaded?: boolean }) => {
      if (!event.sourceId || event.isSourceLoaded) return;
      const requests = sourceRequests.get(event.sourceId) ?? [];
      if (requests.some(({ status }) => status === "active")) return;
      const layerIds = [...new Set(sourceLayerIds(event.sourceId))];
      if (!layerIds.length) return;
      const token = {};
      const request: TrackedSourceRequest = { token, layerIds, status: "active", watchdog: null };
      request.watchdog = setTimeout(() => {
        request.watchdog = null;
        request.status = "uncertain";
        layerIds.forEach((id) => cartographicLoads.markUncertain(id, token));
      }, CARTOGRAPHIC_LOADING_TIMING.requestWatchdogMs);
      requests.push(request);
      sourceRequests.set(event.sourceId, requests);
      layerIds.forEach((id) => cartographicLoads.begin(id, token));
    };
    const handleSourceData = (event: { sourceId?: string; isSourceLoaded?: boolean }) => {
      if (event.sourceId && event.isSourceLoaded) finishTrackedSource(event.sourceId);
    };
    const handleIdle = () => {
      sourceRequests.forEach((_request, sourceId) => {
        if (map.getSource(sourceId) && map.isSourceLoaded(sourceId)) finishTrackedSource(sourceId);
      });
    };
    map.on("sourcedataloading", handleSourceLoading);
    map.on("sourcedata", handleSourceData);
    map.on("idle", handleIdle);
    map.once("load", finishInitialStyleLoad);
    const navigation = new NavigationControl({ showCompass: true, showZoom: true, visualizePitch: true });
    const scale = new ScaleControl({ unit: "metric" });
    map.addControl(navigation, "top-right");
    map.addControl(scale, "bottom-left");

    const tileStates = new Map<string, TerrariumDemTileEvent["status"]>();
    const updateVisibleTerrain = () => {
      if (!map.isStyleLoaded()) return;
      const bounds = map.getBounds();
      const longitude = map.getCenter().lng;
      const visibleStates = Array.from(tileStates.entries())
        .filter(([key]) => tileIntersectsBounds(key, bounds, longitude))
        .map(([, status]) => status);
      const available = visibleStates.filter((status) => status === "available").length;
      const missing = visibleStates.filter((status) => status === "no-data").length;
      const errored = visibleStates.filter((status) => status === "error").length;
      setTerrainTiles({ available, missing });
      if (errored > 0) {
        setLoadError("Algunas elevaciones no están disponibles; el resto del terreno se conserva.");
      } else if (available > 0 && missing > 0) {
        setLoadError(null);
      } else if (available > 0) {
        setLoadError(null);
      } else if (missing > 0) {
        setLoadError("Sin elevación válida en esta vista; no se asignan alturas ficticias.");
      } else {
        setLoadError(null);
      }
    };
    const unsubscribeTerrainTiles = subscribeTerrariumDemTiles((event) => {
      tileStates.delete(event.key);
      tileStates.set(event.key, event.status);
      while (tileStates.size > 128) {
        const first = tileStates.keys().next().value;
        if (first === undefined) break;
        tileStates.delete(first);
      }
      updateVisibleTerrain();
    });

    let contourController: AbortController | null = null;
    let contourRequestKey = "";
    const emptyContours: FeatureCollection = { type: "FeatureCollection", features: [] };
    const reportContourStatus = (status: "disabled" | "loading" | "available" | "partial" | "no-data" | "error", resolution: string | null) => {
      contourStatusRef.current(status, resolution);
    };
    const applyHillshadeSettings = () => {
      if (!map.isStyleLoaded() || !map.getLayer(HILLSHADE_LAYER_ID)) return;
      const opacity = topographicOpacitiesRef.current.hillshade;
      const shadow = themeRef.current === "dark" ? "#17212c" : "#394637";
      const highlight = themeRef.current === "dark" ? "#d4d2c2" : "#f4f1df";
      map.setLayoutProperty(HILLSHADE_LAYER_ID, "visibility", topographicVisibilityRef.current.hillshade ? "visible" : "none");
      map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-exaggeration", opacity / 100);
      map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-shadow-color", shadow);
      map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-highlight-color", highlight);
      map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-accent-color", shadow);
    };
    const applyContourSettings = () => {
      if (!map.isStyleLoaded() || !map.getLayer(CONTOUR_LINE_LAYER_ID)) return;
      const settings = contourSettingsRef.current;
      map.setLayoutProperty(CONTOUR_LINE_LAYER_ID, "visibility", settings.visible ? "visible" : "none");
      map.setPaintProperty(CONTOUR_LINE_LAYER_ID, "line-color", settings.color);
      map.setPaintProperty(CONTOUR_LINE_LAYER_ID, "line-width", settings.majorLines
        ? ["case", ["==", ["get", "major"], true], settings.width * 1.65, settings.width]
        : settings.width);
      map.setPaintProperty(CONTOUR_LINE_LAYER_ID, "line-opacity", settings.opacity / 100);
      if (map.getLayer(CONTOUR_LABEL_LAYER_ID)) {
        map.setLayoutProperty(CONTOUR_LABEL_LAYER_ID, "visibility", settings.visible && settings.labels ? "visible" : "none");
        map.setPaintProperty(CONTOUR_LABEL_LAYER_ID, "text-color", settings.color);
        map.setPaintProperty(CONTOUR_LABEL_LAYER_ID, "text-halo-color", themeRef.current === "dark" ? "#17212c" : "#ffffff");
        map.setPaintProperty(CONTOUR_LABEL_LAYER_ID, "text-opacity", settings.opacity / 100);
      }
    };
    const refreshGlobalContours = () => {
      if (!map.isStyleLoaded()) return;
      const source = map.getSource(CONTOUR_SOURCE_ID) as GeoJSONSource | undefined;
      if (!source) return;
      const settings = contourSettingsRef.current;
      if (!settings.visible) {
        contourController?.abort();
        contourController = null;
        contourRequestKey = "";
        source.setData(emptyContours);
        applyContourSettings();
        reportContourStatus("disabled", null);
        return;
      }
      applyContourSettings();
      const bounds = map.getBounds();
      const extent = lonLatBoundsToWebMercatorExtent([bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()]);
      const { zoom: tileZoom, tiles } = visibleDemTiles(
        extent, map.getZoom(), 36, EXPLORATION_TERRAIN.mapMinimumZoom, EXPLORATION_TERRAIN.maxDataZoom,
      );
      const intervalM = resolveGlobalContourInterval(settings.interval, map.getZoom());
      const key = `${tileZoom}:${intervalM}:${tiles.map((tile) => `${tile.x}/${tile.y}`).join(",")}`;
      if (key === contourRequestKey && contourController && !contourController.signal.aborted) return;
      contourController?.abort();
      contourRequestKey = key;
      const controller = new AbortController();
      contourController = controller;
      reportContourStatus("loading", `${intervalM} m · DEM z${tileZoom}`);
      void loadGlobalContourCollections(tiles, intervalM, controller.signal).then(({ collection, failedTiles, effectiveIntervalM }) => {
        if (controller.signal.aborted || contourController !== controller) return;
        source.setData(collection as FeatureCollection);
        const status = failedTiles === tiles.length && tiles.length > 0 ? "error"
          : failedTiles > 0 ? "partial" : collection.features.length > 0 ? "available" : "no-data";
        const effectiveLabel = effectiveIntervalM === intervalM ? `${intervalM} m` : `${effectiveIntervalM} m (ajustada desde ${intervalM} m)`;
        reportContourStatus(status, `${effectiveLabel} · DEM z${tileZoom}`);
      }).catch((error: unknown) => {
        if (controller.signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
        if (contourController !== controller) return;
        source.setData(emptyContours);
        reportContourStatus("error", `DEM z${tileZoom}`);
      });
    };
    refreshContoursRef.current = refreshGlobalContours;

    let satelliteProbeStatus: NasaGibsTileCoverage | null = null;
    let satelliteProbeKey = "";
    let satelliteProbeController: AbortController | null = null;
    let satelliteProbeMoveTimer: ReturnType<typeof setTimeout> | null = null;
    let solarLoadedOnce = false;
    let solarHadError = false;
    let highResolutionLoadedOnce = false;
    let highResolutionHadError = false;
    const applyImageryOrder = () => {
      const anchor = map.getLayer(GEOMETRY_FILL_LAYER_ID)?.id
        ?? map.getStyle().layers.find((layer) => layer.type === "symbol")?.id;
      if (!anchor) return;
      const order = cartographicLayerOrderRef.current;
      const overlays = [
        { id: "topography:hillshade" as CartographicLayerId, layerIds: [HILLSHADE_LAYER_ID] },
        { id: "nasa-observation" as const, layerIds: [SATELLITE_LAYER_ID] },
        { id: SOLAR_CARTOGRAPHIC_LAYER_ID, layerIds: [SOLAR_LAYER_ID] },
        { id: "high-resolution-imagery" as const, layerIds: [HIGH_RES_LAYER_ID] },
        { id: "geographic:contours" as CartographicLayerId, layerIds: [CONTOUR_LINE_LAYER_ID, CONTOUR_LABEL_LAYER_ID] },
      ].sort((left, right) => order.indexOf(right.id) - order.indexOf(left.id));
      overlays.forEach(({ layerIds }) => {
        layerIds.forEach((layerId) => { if (map.getLayer(layerId)) map.moveLayer(layerId, anchor); });
      });
    };
    const updateSolarImagery = () => {
      if (!map.isStyleLoaded()) {
        map.once("idle", updateSolarImagery);
        return;
      }
      const settings = solarSettingsRef.current;
      const product = settings.product;
      const report = (status: SolarWmsStatus) => solarStatusRef.current(status);
      const hideSolarLayer = () => {
        if (map.getLayer(SOLAR_LAYER_ID)) map.setLayoutProperty(SOLAR_LAYER_ID, "visibility", "none");
      };

      if (!settings.visible) {
        hideSolarLayer();
        report("disabled");
        applyImageryOrder();
        return;
      }
      if (settings.catalogStatus !== "available" || !product || !shouldRequestSolarWms(true, true, product)) {
        hideSolarLayer();
        report("publication-unavailable");
        return;
      }
      const tileTemplate = buildSolarWmsTileTemplate(product, window.location.origin);
      if (!tileTemplate) {
        hideSolarLayer();
        report("publication-unavailable");
        return;
      }
      const bounds = map.getBounds();
      if (isOutsideSolarExtent({ west: bounds.getWest(), south: bounds.getSouth(), east: bounds.getEast(), north: bounds.getNorth() }, product.geographic_extent)) {
        hideSolarLayer();
        report("outside-extent");
        return;
      }

      const nextSourceKey = `${styleSourceRevision}:${product.id}:${product.cartographic.wms_service_url}:${product.cartographic.wms_layer_name}:${settings.retryRevision}`;
      if (solarSourceKey !== nextSourceKey) {
        finishTrackedSource(solarSourceId, "cancelled");
        if (map.getLayer(SOLAR_LAYER_ID)) map.removeLayer(SOLAR_LAYER_ID);
        if (map.getSource(solarSourceId)) map.removeSource(solarSourceId);
        solarSourceId = `${SOLAR_SOURCE_ID}-${styleSourceRevision}-${++solarSourceGeneration}`;
        solarSourceKey = nextSourceKey;
        solarLoadedOnce = false;
        solarHadError = false;
      }
      if (!map.getSource(solarSourceId)) {
        map.addSource(solarSourceId, {
          type: "raster",
          tiles: [tileTemplate],
          tileSize: 256,
          minzoom: 0,
          maxzoom: MAX_MAP_ZOOM,
          bounds: [product.geographic_extent.west, product.geographic_extent.south, product.geographic_extent.east, product.geographic_extent.north],
          attribution: product.attribution,
        });
        solarLoadedOnce = false;
        solarHadError = false;
      }
      if (!map.getLayer(SOLAR_LAYER_ID)) {
        const firstSymbolLayer = map.getStyle().layers.find((layer) => layer.type === "symbol");
        const beforeId = map.getLayer(GEOMETRY_FILL_LAYER_ID)?.id ?? firstSymbolLayer?.id;
        map.addLayer({
          id: SOLAR_LAYER_ID,
          type: "raster",
          source: solarSourceId,
          minzoom: 0,
          maxzoom: MAX_MAP_ZOOM,
          paint: { "raster-opacity": settings.opacity / 100 },
        }, beforeId);
      }
      map.setLayoutProperty(SOLAR_LAYER_ID, "visibility", "visible");
      map.setPaintProperty(SOLAR_LAYER_ID, "raster-opacity", settings.opacity / 100);
      report(solarHadError ? "error" : solarLoadedOnce ? "image-received" : "loading");
      applyImageryOrder();
    };
    updateSolarImageryRef.current = updateSolarImagery;
    const updateSatelliteImagery = () => {
      if (!map.isStyleLoaded()) {
        map.once("idle", updateSatelliteImagery);
        return;
      }
      const productId = satelliteImagerySourceRef.current;
      const date = satelliteObservationDateRef.current;
      const nextSatelliteKey = `${styleSourceRevision}:${productId}:${date ?? "unavailable"}:${satelliteImageryRetryRevisionRef.current}`;
      if (satelliteSourceKey !== nextSatelliteKey) {
        finishTrackedSource(satelliteSourceId, "cancelled");
        satelliteProbeController?.abort();
        satelliteProbeController = null;
        satelliteProbeKey = "";
        satelliteProbeStatus = null;
        if (map.getLayer(SATELLITE_LAYER_ID)) map.removeLayer(SATELLITE_LAYER_ID);
        if (map.getSource(satelliteSourceId)) map.removeSource(satelliteSourceId);
        satelliteSourceId = `${SATELLITE_SOURCE_ID}-${styleSourceRevision}-${++satelliteSourceGeneration}`;
        satelliteSourceKey = nextSatelliteKey;
      }
      if (!map.getSource(satelliteSourceId)) {
        map.addSource(satelliteSourceId, {
          type: "raster",
          tiles: [nasaGibsMaskedTileTemplate(productId, date ?? "2000-01-01")],
          tileSize: 256,
          minzoom: 0,
          maxzoom: NASA_GIBS_PRODUCTS[productId].maxZoom,
          attribution: '<a href="https://earthdata.nasa.gov/gibs" target="_blank" rel="noreferrer">NASA GIBS · ESDIS</a>',
        });
      }
      if (!map.getLayer(SATELLITE_LAYER_ID)) {
        const firstSymbolLayer = map.getStyle().layers.find((layer) => layer.type === "symbol");
        const beforeId = map.getLayer(HILLSHADE_LAYER_ID)?.id
          ?? map.getLayer(GEOMETRY_FILL_LAYER_ID)?.id
          ?? firstSymbolLayer?.id;
        map.addLayer({
          id: SATELLITE_LAYER_ID,
          type: "raster",
          source: satelliteSourceId,
          minzoom: 0,
          // Keep the layer visible to the map zoom cap; the source itself
          // supplies and overzooms its last native raster tiles.
          maxzoom: MAX_MAP_ZOOM,
          paint: { "raster-opacity": nasaOpacityRatio(satelliteImageryOpacityRef.current) },
        }, beforeId);
      }
      const nasaVisible = satelliteImageryVisibleRef.current && Boolean(date);
      map.setLayoutProperty(SATELLITE_LAYER_ID, "visibility", nasaVisible ? "visible" : "none");
      map.setPaintProperty(SATELLITE_LAYER_ID, "raster-opacity", nasaOpacityRatio(satelliteImageryOpacityRef.current));
      if (!nasaVisible) {
        satelliteProbeController?.abort();
        satelliteProbeController = null;
        satelliteProbeKey = "";
        satelliteProbeStatus = null;
        satelliteImageryStatusRef.current(satelliteImageryVisibleRef.current ? "no-observations" : "disabled");
      } else {
        const center = map.getCenter();
        const bounds = map.getBounds();
        const coordinates = gibsViewportTileCoordinates([center.lng, center.lat], [bounds.getWest(), bounds.getSouth(), bounds.getEast(), bounds.getNorth()], map.getZoom());
        const probeKey = `${nextSatelliteKey}:${coordinates.map((coordinate) => `${coordinate.z}/${coordinate.x}/${coordinate.y}`).join(",")}`;
        if (probeKey !== satelliteProbeKey) {
          satelliteProbeController?.abort();
          const controller = new AbortController();
          satelliteProbeController = controller;
          satelliteProbeKey = probeKey;
          satelliteProbeStatus = null;
          satelliteImageryStatusRef.current("loading", coordinates);
          void inspectNasaGibsViewport(productId, date as string, coordinates, controller.signal).then((coverage) => {
            if (controller.signal.aborted || satelliteProbeController !== controller) return;
            satelliteProbeStatus = coverage;
            satelliteImageryStatusRef.current(coverage, coordinates);
          }).catch(() => {
            if (controller.signal.aborted || satelliteProbeController !== controller) return;
            satelliteProbeStatus = "error";
            satelliteImageryStatusRef.current("error");
          });
        } else if (satelliteProbeStatus) {
          satelliteImageryStatusRef.current(satelliteProbeStatus);
        }
      }

      applyImageryOrder();

      const highResolutionId = highResolutionSourceRef.current;
      const nextHighResolutionKey = `${styleSourceRevision}:${highResolutionId ?? "none"}:${highResolutionVisibleRef.current}`;
      if (highResolutionSourceKey !== nextHighResolutionKey) {
        finishTrackedSource(highResolutionSourceId, "cancelled");
        if (map.getLayer(HIGH_RES_LAYER_ID)) map.removeLayer(HIGH_RES_LAYER_ID);
        if (map.getSource(highResolutionSourceId)) map.removeSource(highResolutionSourceId);
        highResolutionSourceId = `${HIGH_RES_SOURCE_ID}-${styleSourceRevision}-${++highResolutionSourceGeneration}`;
        highResolutionSourceKey = nextHighResolutionKey;
        highResolutionLoadedOnce = false;
        highResolutionHadError = false;
        highResolutionDisplayedSourceRef.current(null);
      }
      if (!highResolutionVisibleRef.current || !highResolutionId) {
        highResolutionDisplayedSourceRef.current(null);
        highResolutionStatusRef.current(!highResolutionVisibleRef.current ? "disabled" : "no-coverage");
        return;
      }
      if (!map.getSource(highResolutionSourceId)) {
        const tiles = highResolutionId === "pnoa"
          ? [`${HIGH_RESOLUTION_IMAGERY.pnoa.url}?SERVICE=WMS&REQUEST=GetMap&VERSION=1.1.1&LAYERS=${HIGH_RESOLUTION_IMAGERY.pnoa.layer}&STYLES=&FORMAT=image/jpeg&TRANSPARENT=false&SRS=EPSG:3857&WIDTH=256&HEIGHT=256&BBOX={bbox-epsg-3857}`]
          : [HIGH_RESOLUTION_IMAGERY.sentinel2024.urlTemplate];
        const image = HIGH_RESOLUTION_IMAGERY[highResolutionId];
        map.addSource(highResolutionSourceId, { type: "raster", tiles, tileSize: 256, minzoom: 0, maxzoom: image.maxZoom, attribution: image.attribution });
      }
      if (!map.getLayer(HIGH_RES_LAYER_ID)) {
        const firstSymbolLayer = map.getStyle().layers.find((layer) => layer.type === "symbol");
        const beforeId = map.getLayer(HILLSHADE_LAYER_ID)?.id ?? firstSymbolLayer?.id;
        map.addLayer({ id: HIGH_RES_LAYER_ID, type: "raster", source: highResolutionSourceId, minzoom: 0, maxzoom: MAX_MAP_ZOOM, paint: { "raster-opacity": highResolutionOpacityRef.current / 100 } }, beforeId);
      }
      map.setLayoutProperty(HIGH_RES_LAYER_ID, "visibility", "visible");
      map.setPaintProperty(HIGH_RES_LAYER_ID, "raster-opacity", highResolutionOpacityRef.current / 100);
      highResolutionStatusRef.current(highResolutionLoadedOnce ? "available" : "loading");
      applyImageryOrder();
    };
    updateSatelliteImageryRef.current = updateSatelliteImagery;

    const applyTerrain = () => {
      try {
        if (!map.getSource(TERRAIN_SOURCE_ID)) {
          map.addSource(TERRAIN_SOURCE_ID, {
            type: "raster-dem",
            tiles: [TERRARIUM_DEM_TILE_TEMPLATE],
            tileSize: 256,
            minzoom: EXPLORATION_TERRAIN.mapMinimumZoom,
            maxzoom: EXPLORATION_TERRAIN.maxDataZoom,
            encoding: "terrarium",
            attribution: '<a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noreferrer">Mapzen Terrain Tiles · fuentes y atribución</a>',
          });
        }
        map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration: exaggerationRef.current });
        if (!map.getSource(GEOMETRIES_SOURCE_ID)) {
          map.addSource(GEOMETRIES_SOURCE_ID, {
            type: "geojson",
            data: geometryCollectionRef.current,
            promoteId: "elementId",
          });
        } else {
          (map.getSource(GEOMETRIES_SOURCE_ID) as GeoJSONSource).setData(geometryCollectionRef.current);
        }
        const firstSymbolLayer = map.getStyle().layers.find((layer) => layer.type === "symbol");
        if (!map.getLayer(GEOMETRY_FILL_LAYER_ID)) {
          map.addLayer({
            id: GEOMETRY_FILL_LAYER_ID,
            type: "fill",
            source: GEOMETRIES_SOURCE_ID,
            filter: ["==", ["get", "geometryKind"], "surface"],
            paint: {
              "fill-color": ["case", ["boolean", ["get", "selected"], false], "#45C5C5", "#45C5C5"],
              "fill-opacity": ["case", ["boolean", ["get", "selected"], false], 0.38, 0.23],
              "fill-antialias": true,
            },
          }, firstSymbolLayer?.id);
        }
        if (!map.getLayer(GEOMETRY_OUTLINE_LAYER_ID)) {
          map.addLayer({
            id: GEOMETRY_OUTLINE_LAYER_ID,
            type: "line",
            source: GEOMETRIES_SOURCE_ID,
            filter: ["==", ["get", "geometryKind"], "surface"],
            paint: {
              "line-color": ["case", ["boolean", ["get", "selected"], false], "#C2E812", "#134F8A"],
              "line-width": ["case", ["boolean", ["get", "selected"], false], 4, 2.5],
              "line-opacity": 0.98,
            },
          }, firstSymbolLayer?.id);
        }
        if (!map.getLayer(GEOMETRY_LINE_LAYER_ID)) {
          map.addLayer({
            id: GEOMETRY_LINE_LAYER_ID,
            type: "line",
            source: GEOMETRIES_SOURCE_ID,
            filter: ["==", ["get", "geometryKind"], "line"],
            paint: {
              "line-color": ["case", ["boolean", ["get", "selected"], false], "#C2E812", "#134F8A"],
              "line-width": ["case", ["boolean", ["get", "selected"], false], 4, 3],
              "line-opacity": 0.98,
            },
          }, firstSymbolLayer?.id);
        }
        if (!map.getLayer(GEOMETRY_POINT_LAYER_ID)) {
          map.addLayer({
            id: GEOMETRY_POINT_LAYER_ID,
            type: "circle",
            source: GEOMETRIES_SOURCE_ID,
            filter: ["==", ["get", "geometryKind"], "point"],
            paint: {
              "circle-radius": ["case", ["boolean", ["get", "selected"], false], 8, 6],
              "circle-color": ["case", ["boolean", ["get", "selected"], false], "#C2E812", "#134F8A"],
              "circle-stroke-color": ["case", ["boolean", ["get", "selected"], false], "#05294C", "#ffffff"],
              "circle-stroke-width": 2,
            },
          }, firstSymbolLayer?.id);
        }
        if (!map.getLayer(HILLSHADE_LAYER_ID)) {
          map.addLayer({
            id: HILLSHADE_LAYER_ID,
            type: "hillshade",
            source: TERRAIN_SOURCE_ID,
            layout: { visibility: topographicVisibilityRef.current.hillshade ? "visible" : "none" },
            paint: {
              "hillshade-exaggeration": topographicOpacitiesRef.current.hillshade / 100,
              "hillshade-shadow-color": themeRef.current === "dark" ? "#17212c" : "#394637",
              "hillshade-highlight-color": themeRef.current === "dark" ? "#d4d2c2" : "#f4f1df",
              "hillshade-accent-color": themeRef.current === "dark" ? "#17212c" : "#394637",
              "hillshade-illumination-direction": EXPLORATION_TERRAIN.sunAzimuthDegrees,
              "hillshade-illumination-anchor": "map",
            },
          }, map.getLayer(GEOMETRY_FILL_LAYER_ID)?.id ?? firstSymbolLayer?.id);
        }
        applyHillshadeSettings();
        if (!map.getSource(CONTOUR_SOURCE_ID)) {
          map.addSource(CONTOUR_SOURCE_ID, {
            type: "geojson",
            data: { type: "FeatureCollection", features: [] },
            attribution: '<a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md" target="_blank" rel="noreferrer">Mapzen Terrain Tiles · DEM</a>',
          });
        }
        if (!map.getLayer(CONTOUR_LINE_LAYER_ID)) {
          map.addLayer({
            id: CONTOUR_LINE_LAYER_ID,
            type: "line",
            source: CONTOUR_SOURCE_ID,
            layout: { visibility: contourSettingsRef.current.visible ? "visible" : "none", "line-join": "round", "line-cap": "round" },
            paint: {
              "line-color": contourSettingsRef.current.color,
              "line-width": contourSettingsRef.current.majorLines
                ? ["case", ["==", ["get", "major"], true], contourSettingsRef.current.width * 1.65, contourSettingsRef.current.width]
                : contourSettingsRef.current.width,
              "line-opacity": contourSettingsRef.current.opacity / 100,
            },
          }, GEOMETRY_FILL_LAYER_ID);
        }
        if (!map.getLayer(CONTOUR_LABEL_LAYER_ID)) {
          map.addLayer({
            id: CONTOUR_LABEL_LAYER_ID,
            type: "symbol",
            source: CONTOUR_SOURCE_ID,
            filter: ["==", ["get", "major"], true],
            layout: {
              visibility: contourSettingsRef.current.visible && contourSettingsRef.current.labels ? "visible" : "none",
              "symbol-placement": "line",
              "symbol-spacing": 220,
              "text-field": ["get", "label"],
              "text-font": ["Open Sans Regular"],
              "text-size": 11,
              "text-allow-overlap": false,
              "text-ignore-placement": false,
            },
            paint: {
              "text-color": contourSettingsRef.current.color,
              "text-halo-color": themeRef.current === "dark" ? "#17212c" : "#ffffff",
              "text-halo-width": 1.5,
              "text-opacity": contourSettingsRef.current.opacity / 100,
            },
          }, GEOMETRY_FILL_LAYER_ID);
        }
        applyContourSettings();
        refreshGlobalContours();
        updateSatelliteImagery();
        updateSolarImagery();
        map.resize();
        setLoadError(null);
      } catch (error) {
        const message = error instanceof Error ? error.message : "No se pudo activar el terreno 3D.";
        setLoadError(message);
      }
    };

    const readCamera = (): Terrain3DCamera => {
      const mapCenter = map.getCenter();
      return {
        center: [mapCenter.lng, mapCenter.lat],
        zoom: map.getZoom(),
        bearing: map.getBearing(),
        pitch: map.getPitch(),
      };
    };
    const locateElement = (element: DrawnElement) => {
      const bounds = geometryBounds(element);
      if (!bounds) return;
      const currentBearing = map.getBearing();
      const currentPitch = map.getPitch();
      if (element.geometryType === "Point" && element.geoJsonPoint) {
        map.flyTo({
          center: element.geoJsonPoint.coordinates as [number, number],
          zoom: Math.min(14, Math.max(11, map.getZoom())),
          bearing: currentBearing,
          pitch: currentPitch,
          duration: 650,
        });
        return;
      }
      map.fitBounds(bounds, {
        padding: 92,
        maxZoom: 14,
        bearing: currentBearing,
        pitch: currentPitch,
        duration: 650,
      });
    };
    const handleGeometryClick = (event: MapMouseEvent) => {
      if (GEOMETRY_LAYER_IDS.some((id) => !map.getLayer(id))) return;
      const hits = map.queryRenderedFeatures(event.point, { layers: GEOMETRY_LAYER_IDS });
      const hitIds = new Set(hits.map((feature) => String(feature.properties?.elementId ?? feature.id ?? "")));
      if (hitIds.size === 0) return;
      const priority = (element: DrawnElement) => element.geometryType === "Point" ? 0 : element.geometryType === "LineString" ? 1 : 2;
      const order = new Map(elementsRef.current.map((element, index) => [element.id, index]));
      const target = elementsRef.current
        .filter((element) => hitIds.has(element.id))
        .sort((a, b) => priority(a) - priority(b) || (order.get(b.id) ?? 0) - (order.get(a.id) ?? 0))[0];
      if (target) onSelectElementRef.current(target.id);
    };
    onCameraReaderChange(readCamera);
    onLocateElementReaderChange(locateElement);

    const handleMoveEnd = () => {
      updateVisibleTerrain();
      if (satelliteProbeMoveTimer) clearTimeout(satelliteProbeMoveTimer);
      satelliteProbeMoveTimer = setTimeout(() => {
        satelliteProbeMoveTimer = null;
        updateSatelliteImageryRef.current?.();
      }, 450);
      updateSolarImageryRef.current?.();
      onCameraChange(readCamera());
    };
    const handleError = (event: MapLibreErrorEvent) => {
      const message = event.error.message || "No se pudo cargar la cartografía o el relieve 3D.";
      const sourceId = (event as MapLibreErrorEvent & { sourceId?: string }).sourceId;
      // MapLibre aborts requests that are no longer visible after a pan, zoom, or style change.
      // Those cancellations are expected and should not be shown as terrain failures.
      if ((event.error as Error & { name?: string }).name === "AbortError" || /signal is aborted|aborterror/i.test(message)) return;
      if (sourceId && map.getSource(sourceId) && map.isSourceLoaded(sourceId)) finishTrackedSource(sourceId, "error");
      if (sourceId === solarSourceId) {
        solarHadError = true;
        if (solarSettingsRef.current.visible) solarStatusRef.current("error");
        return;
      }
      if (sourceId === satelliteSourceId) {
        if (satelliteProbeStatus === "available") satelliteImageryStatusRef.current("partial");
        else if (satelliteProbeStatus !== "no-coverage") satelliteImageryStatusRef.current("error");
        return;
      }
      if (sourceId === highResolutionSourceId) {
        highResolutionHadError = true;
        highResolutionStatusRef.current(highResolutionImageryLoadStatus(highResolutionLoadedOnce, highResolutionHadError));
        return;
      }
      if (sourceId === TERRAIN_SOURCE_ID || /webgl|context/i.test(message)) {
        setLoadError(message);
      }
    };
    const handleSatelliteSourceData = (event: { sourceId?: string; isSourceLoaded?: boolean }) => {
      if (!event.isSourceLoaded) return;
      if (event.sourceId === solarSourceId && solarSettingsRef.current.visible
        && map.getLayer(SOLAR_LAYER_ID) && map.getLayoutProperty(SOLAR_LAYER_ID, "visibility") === "visible") {
        solarLoadedOnce = true;
        solarStatusRef.current(solarHadError ? "error" : "image-received");
      }
      if (event.sourceId === highResolutionSourceId && highResolutionVisibleRef.current) {
        highResolutionLoadedOnce = true;
        highResolutionDisplayedSourceRef.current(highResolutionSourceRef.current);
        highResolutionStatusRef.current(highResolutionImageryLoadStatus(highResolutionLoadedOnce, highResolutionHadError));
      }
    };
    const handleContextLost = (event: Event) => {
      event.preventDefault();
      const message = "Se perdió el contexto gráfico WebGL. Vuelve a 2D y prueba de nuevo.";
      setLoadError(message);
    };
    const resizeObserver = new ResizeObserver(() => map.resize());
    resizeObserver.observe(containerRef.current);
    const handleStyleLoad = () => {
      clearTrackedSources();
      styleSourceRevision += 1;
      satelliteSourceKey = "";
      solarSourceKey = "";
      highResolutionSourceKey = "";
      applyTerrain();
      updateSolarImagery();
      updateSatelliteImagery();
    };
    map.on("style.load", handleStyleLoad);
    map.on("click", handleGeometryClick);
    map.on("moveend", handleMoveEnd);
    map.on("moveend", refreshGlobalContours);
    map.on("error", handleError);
    map.on("sourcedata", handleSatelliteSourceData);
    map.getCanvas().addEventListener("webglcontextlost", handleContextLost);
    map.once("load", handleMoveEnd);

    return () => {
      resizeObserver.disconnect();
      unsubscribeTerrainTiles();
      map.off("style.load", handleStyleLoad);
      map.off("click", handleGeometryClick);
      map.off("moveend", handleMoveEnd);
      map.off("moveend", refreshGlobalContours);
      map.off("error", handleError);
      map.off("sourcedataloading", handleSourceLoading);
      map.off("sourcedata", handleSourceData);
      map.off("idle", handleIdle);
      map.off("sourcedata", handleSatelliteSourceData);
      map.off("load", finishInitialStyleLoad);
      if (styleWatchdog) clearTimeout(styleWatchdog);
      clearTrackedSources();
      cartographicLoads.clearAll();
      cartographicLoadsCallbackRef.current([]);
      if (cartographicLoadsRegistryRef.current === cartographicLoads) cartographicLoadsRegistryRef.current = null;
      map.getCanvas().removeEventListener("webglcontextlost", handleContextLost);
      satelliteProbeController?.abort();
      if (satelliteProbeMoveTimer) clearTimeout(satelliteProbeMoveTimer);
      onCameraReaderChange(null);
      onLocateElementReaderChange(null);
      map.remove();
      if (mapRef.current === map) mapRef.current = null;
      updateSatelliteImageryRef.current = null;
      updateSolarImageryRef.current = null;
      refreshContoursRef.current = null;
      contourController?.abort();
    };
  }, [onCameraChange, onCameraReaderChange, onLocateElementReaderChange]);

  useEffect(() => {
    updateSatelliteImageryRef.current?.();
    updateSolarImageryRef.current?.();
    refreshContoursRef.current?.();
  }, [cartographicLayerOrder, satelliteImageryOpacity, satelliteImageryRetryRevision, satelliteImagerySourceId, satelliteImageryVisible, satelliteObservationDate,
    solarCatalogStatus, solarSelectedProduct, solarVisible, solarOpacity, solarRetryRevision,
    highResolutionImageryVisible, highResolutionImageryOpacity, highResolutionImagerySource,
    contoursVisible, contourInterval, contourOpacity, contourMajorLines, contourLabels, contourLineWidth, contourLineColor,
    topographicVisibility, topographicOpacities, theme]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const source = map.getSource(GEOMETRIES_SOURCE_ID) as GeoJSONSource | undefined;
    if (!source) return;
    source.setData(geometryCollectionRef.current);
  }, [geometryCollection]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map?.getSource(TERRAIN_SOURCE_ID)) return;
    try {
      map.setTerrain({ source: TERRAIN_SOURCE_ID, exaggeration });
    } catch (error) {
      // A style swap can remove the source between the existence check and setTerrain.
      // style.load reapplies the latest exaggeration from exaggerationRef in that case.
      if (error instanceof Error && error.message === "Style is not done loading.") return;
      const message = error instanceof Error ? error.message : "No se pudo ajustar la exageración vertical.";
      setLoadError(message);
    }
  }, [exaggeration]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map?.getLayer(HILLSHADE_LAYER_ID)) return;
    const opacity = topographicOpacities.hillshade;
    const shadow = theme === "dark" ? "#17212c" : "#394637";
    const highlight = theme === "dark" ? "#d4d2c2" : "#f4f1df";
    map.setLayoutProperty(HILLSHADE_LAYER_ID, "visibility", topographicVisibility.hillshade ? "visible" : "none");
    map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-exaggeration", opacity / 100);
    map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-shadow-color", shadow);
    map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-highlight-color", highlight);
    map.setPaintProperty(HILLSHADE_LAYER_ID, "hillshade-accent-color", shadow);
  }, [theme, topographicOpacities.hillshade, topographicVisibility.hillshade]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || currentStyleRef.current === styleId) return;
    currentStyleRef.current = styleId;
    const registry = cartographicLoadsRegistryRef.current;
    const styleToken = {};
    registry?.begin("base-map", styleToken);
    let styleWatchdog: ReturnType<typeof setTimeout> | null = setTimeout(() => {
      styleWatchdog = null;
      registry?.markUncertain("base-map", styleToken);
    }, CARTOGRAPHIC_LOADING_TIMING.requestWatchdogMs);
    const finishStyleLoad = () => {
      registry?.finish("base-map", styleToken);
      if (styleWatchdog) clearTimeout(styleWatchdog);
      styleWatchdog = null;
      map.off("style.load", finishStyleLoad);
    };
    map.on("style.load", finishStyleLoad);
    map.setStyle(terrainStyleUrl(styleId));
    return () => {
      if (styleWatchdog) clearTimeout(styleWatchdog);
      registry?.finish("base-map", styleToken, "cancelled");
      map.off("style.load", finishStyleLoad);
    };
  }, [styleId]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || navigationRevision === 0) return;
    const target = navigationRef.current;
    map.flyTo({
      center: target.center,
      zoom: Math.max(MIN_MAP_ZOOM, Math.min(MAX_MAP_ZOOM, target.zoom)),
      bearing: target.bearing,
      pitch: Math.max(MIN_MAP_PITCH, Math.min(MAX_MAP_PITCH, target.pitch)),
      essential: true,
    });
  }, [navigationRevision]);

  const resetCamera = () => {
    mapRef.current?.easeTo({ bearing: 0, pitch: 58, duration: 500 });
  };

  return (
    <>
      <div ref={containerRef} className="terrain-3d-canvas" role="application" aria-label="Terreno 3D interactivo" />
      <div className="terrain-3d-toolbar" data-theme={theme}>
        <label className="terrain-3d-style-control">
          <span>Mapa 3D</span>
          <select value={styleId} onChange={(event) => {
            const nextStyle = event.currentTarget.value;
            if (isOpenFreeMapId(nextStyle)) onStyleChange(nextStyle);
          }} aria-label="Estilo cartográfico 3D">
            <option value="positron">Minimalista</option>
            <option value="liberty">Detallado</option>
            <option value="dark">Oscuro</option>
          </select>
        </label>
        <details className="terrain-3d-settings">
          <summary>Ajustes</summary>
          <label htmlFor="terrain-3d-exaggeration">Exageración vertical · {exaggeration.toFixed(1)}×</label>
          <input
            id="terrain-3d-exaggeration"
            type="range"
            min="0.5"
            max="2.5"
            step="0.1"
            value={exaggeration}
            onChange={(event) => onExaggerationChange(Number(event.currentTarget.value))}
          />
          <span>Solo cambia la representación visual.</span>
        </details>
        <button type="button" className="terrain-3d-reset" onClick={resetCamera} title="Restablecer norte y perspectiva">
          <Compass size={15} aria-hidden="true" /> Norte y perspectiva
        </button>
      </div>
      <div className={`terrain-3d-status${loadError ? " terrain-3d-status--warning" : ""}`} role={loadError ? "status" : "status"} aria-live="polite">
        {terrainTiles.available === 0 && !loadError && <LoaderCircle size={14} className="spinner" aria-hidden="true" />}
        {loadError ? <span>{loadError}</span> : terrainTiles.available > 0 ? (
          <span><Mountain size={14} aria-hidden="true" /> Relieve 3D activo{terrainTiles.missing > 0 ? " · cobertura parcial" : ""}</span>
        ) : <span><Mountain size={14} aria-hidden="true" /> Cargando relieve…</span>}
      </div>
    </>
  );
}
