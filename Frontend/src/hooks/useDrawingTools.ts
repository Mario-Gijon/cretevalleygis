import { useCallback, useRef, useState } from "react";
import Collection from "ol/Collection.js";
import Feature from "ol/Feature.js";
import type { FeatureLike } from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import LineString from "ol/geom/LineString.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Polygon from "ol/geom/Polygon.js";
import Draw from "ol/interaction/Draw.js";
import Interaction from "ol/interaction/Interaction.js";
import Modify from "ol/interaction/Modify.js";
import Select from "ol/interaction/Select.js";
import Point from "ol/geom/Point.js";
import type OlMap from "ol/Map.js";
import MapBrowserEventType from "ol/MapBrowserEventType.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import { transformExtent } from "ol/proj.js";
import type { ProjectionLike } from "ol/proj.js";
import { unByKey } from "ol/Observable.js";
import { noModifierKeys, primaryAction } from "ol/events/condition.js";
import type { EventsKey } from "ol/events.js";
import CircleStyle from "ol/style/Circle.js";
import Fill from "ol/style/Fill.js";
import Stroke from "ol/style/Stroke.js";
import Style from "ol/style/Style.js";
import Text from "ol/style/Text.js";
import GeoJSON, { type GeoJSONLineString, type GeoJSONPoint } from "ol/format/GeoJSON.js";
import { formatArea, formatCoordinate, formatDistance, getGeometryInfo, getMeasurementResult, type GeometryInfo, type MeasurementResult } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType, type DrawingGeometryType, type GeoJSONDrawingGeometry, type GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import { insertPreparedSurfaceGeometryBatch, prepareSurfaceGeometryBatch, type SurfaceGeometryBatchItem } from "@/lib/geometry-split-batch";

export type DrawingTool = "navigate" | "point" | "line" | "polygon" | "select" | "modify";
export type MeasurementTool = "measure-distance" | "measure-area";
export type MapTool = DrawingTool | MeasurementTool;
export type DrawingGeometry = DrawingGeometryType;

export type DrawnElement = {
  id: string;
  name: string;
  geometryType: DrawingGeometry;
  geometryRevision: number;
  geometryInfo?: GeometryInfo;
  geoJsonPoint?: GeoJSONPoint;
  geoJsonGeometry?: GeoJSONSurfaceGeometry;
  geoJsonLineString?: GeoJSONLineString;
  bboxWgs84?: [number, number, number, number];
};

export type FocusedElementInfo = {
  id: string;
  name: string;
  geometryType: DrawingGeometry;
  geometry: GeometryInfo;
  geometryRevision: number;
  geoJsonPoint?: GeoJSONPoint;
  geoJsonGeometry?: GeoJSONSurfaceGeometry;
  geoJsonLineString?: GeoJSONLineString;
  bboxWgs84?: [number, number, number, number];
} | null;

type DrawInteractions = Partial<Record<Extract<DrawingTool, "point" | "line" | "polygon">, Draw>>;
type MeasurementInteractions = Partial<Record<MeasurementTool, Draw>>;
type MapCleanup = () => void;

const TOOL_TYPES: Record<Extract<DrawingTool, "point" | "line" | "polygon">, DrawingGeometry> = {
  point: "Point",
  line: "LineString",
  polygon: "Polygon",
};

const MEASUREMENT_TYPES: Record<MeasurementTool, { type: "LineString" | "Polygon"; kind: MeasurementResult["kind"] }> = {
  "measure-distance": { type: "LineString", kind: "distance" },
  "measure-area": { type: "Polygon", kind: "area" },
};

const geometryNames: Record<DrawingGeometry, string> = {
  Point: "Punto",
  LineString: "Línea",
  Polygon: "Área",
  MultiPolygon: "Área",
};

const geoJsonFormat = new GeoJSON();

function geometryAsWgs84GeoJson(
  geometry: Geometry | undefined,
  projection: ProjectionLike,
): { geoJsonPoint?: GeoJSONPoint; geoJsonGeometry?: GeoJSONSurfaceGeometry; geoJsonLineString?: GeoJSONLineString } {
  if (!(geometry instanceof Point) && !(geometry instanceof Polygon) && !(geometry instanceof MultiPolygon) && !(geometry instanceof LineString)) return {};
  const geoJson = geoJsonFormat.writeGeometryObject(geometry, {
    featureProjection: projection,
    dataProjection: "EPSG:4326",
  });
  if (geoJson.type === "Point") return { geoJsonPoint: geoJson };
  if (geoJson.type === "Polygon" || geoJson.type === "MultiPolygon") return { geoJsonGeometry: geoJson };
  if (geoJson.type === "LineString" && geoJson.coordinates.length >= 2) return { geoJsonLineString: geoJson };
  return {};
}

function focusedElementInfoForFeature(feature: Feature<Geometry>, projection: ProjectionLike): FocusedElementInfo {
  const geometry = feature.getGeometry();
  if (!geometry) return null;
  const geometryInfo = getGeometryInfo(geometry, projection);
  if (!geometryInfo) return null;
  const geometryType = geometry.getType() as DrawingGeometry;
  const bboxWgs84 = isSurfaceGeometryType(geometryType)
    ? transformExtent(geometry.getExtent(), projection, "EPSG:4326", 8) as [number, number, number, number]
    : undefined;
  return {
    id: String(feature.getId() ?? ""),
    name: String(feature.get("name") ?? "Elemento"),
    geometryType,
    geometry: geometryInfo,
    geometryRevision: geometry.getRevision(),
    ...geometryAsWgs84GeoJson(geometry, projection),
    ...(bboxWgs84 ? { bboxWgs84 } : {}),
  };
}

const featureStyle = new Style({
  fill: new Fill({ color: "rgba(69, 197, 197, 0.22)" }),
  stroke: new Stroke({ color: "#134F8A", width: 3 }),
  image: new CircleStyle({
    radius: 7,
    fill: new Fill({ color: "#134F8A" }),
    stroke: new Stroke({ color: "#ffffff", width: 2 }),
  }),
});

const selectedStyle = [
  new Style({
    fill: new Fill({ color: "rgba(255, 190, 60, 0.2)" }),
    stroke: new Stroke({ color: "#ffffff", width: 8 }),
    image: new CircleStyle({
      radius: 11,
      fill: new Fill({ color: "#ffffff" }),
      stroke: new Stroke({ color: "#05294c", width: 2 }),
    }),
  }),
  new Style({
    fill: new Fill({ color: "rgba(255, 190, 60, 0.1)" }),
    stroke: new Stroke({ color: "#ffb000", width: 3 }),
    image: new CircleStyle({
      radius: 7,
      fill: new Fill({ color: "#ffb000" }),
      stroke: new Stroke({ color: "#05294c", width: 2 }),
    }),
  }),
];

const measurementStyle = new Style({
  fill: new Fill({ color: "rgba(69, 197, 197, 0.15)" }),
  stroke: new Stroke({ color: "#087f82", width: 3, lineDash: [8, 7] }),
  image: new CircleStyle({
    radius: 5,
    fill: new Fill({ color: "#ffffff" }),
    stroke: new Stroke({ color: "#087f82", width: 2 }),
  }),
});

const completedMeasurementStyle = new Style({
  fill: new Fill({ color: "rgba(69, 197, 197, 0.16)" }),
  stroke: new Stroke({ color: "#087f82", width: 3 }),
  image: new CircleStyle({
    radius: 5,
    fill: new Fill({ color: "#ffffff" }),
    stroke: new Stroke({ color: "#087f82", width: 2 }),
  }),
});

const polygonSketchFillStyle = new Style({
  fill: new Fill({ color: "rgba(69, 197, 197, 0.13)" }),
});

const sketchPointStyle = new Style({
  image: new CircleStyle({
    radius: 5,
    fill: new Fill({ color: "#ffffff" }),
    stroke: new Stroke({ color: "#134F8A", width: 2 }),
  }),
});

function createSketchStyle(confirmedColor: string, provisionalColor: string) {
  const confirmedStroke = new Stroke({ color: confirmedColor, width: 3 });
  const provisionalStroke = new Stroke({ color: provisionalColor, width: 3, lineDash: [7, 6] });

  return (feature: FeatureLike) => {
    const geometry = feature.getGeometry();
    if (geometry instanceof LineString) {
      const coordinates = geometry.getCoordinates();
      const styles: Style[] = [];
      if (coordinates.length > 2) {
        styles.push(new Style({ geometry: new LineString(coordinates.slice(0, -1)), stroke: confirmedStroke }));
      }
      if (coordinates.length >= 2) {
        styles.push(new Style({ geometry: new LineString(coordinates.slice(-2)), stroke: provisionalStroke }));
      }
      return styles;
    }
    if (geometry instanceof Polygon) return [polygonSketchFillStyle];
    if (geometry?.getType() === "Point") return [sketchPointStyle];
    return [];
  };
}

const measurementVertexImage = new CircleStyle({
  radius: 5,
  fill: new Fill({ color: "#ffffff" }),
  stroke: new Stroke({ color: "#087f82", width: 2 }),
});

function measurementLabelStyle(coordinate: number[], label: string, offsetY = -16): Style {
  return new Style({
    geometry: new Point(coordinate),
    text: new Text({
      text: label,
      font: "600 12px Inter, sans-serif",
      fill: new Fill({ color: "#ffffff" }),
      stroke: new Stroke({ color: "rgba(4, 28, 47, 0.9)", width: 3 }),
      backgroundFill: new Fill({ color: "rgba(4, 28, 47, 0.82)" }),
      padding: [3, 6, 3, 6],
      textAlign: "center",
      textBaseline: "middle",
      offsetY,
    }),
  });
}

function measurementLabelStyles(feature: FeatureLike, map: OlMap, kind: MeasurementResult["kind"]): Style[] {
  const geometry = feature.getGeometry();
  const projection = map.getView().getProjection();
  if (!(geometry instanceof LineString) && !(geometry instanceof Polygon)) return [];
  const result = getMeasurementResult(geometry, kind, projection);
  if (!result) return [];

  const isFinal = feature.get("measurementFinal") === true;
  const confirmedVertexCount = Math.max(0, result.vertices - (isFinal ? 0 : 1));
  const styles: Style[] = [];
  let coordinates: number[][] = [];
  if (geometry instanceof LineString) {
    coordinates = geometry.getCoordinates();
    const confirmedCoordinates = isFinal ? coordinates : coordinates.slice(0, -1);
    confirmedCoordinates.forEach((coordinate) => styles.push(new Style({
      geometry: new Point(coordinate),
      image: measurementVertexImage,
    })));

    if (confirmedCoordinates.length >= 3) {
      const occupiedLabelPixels: number[][] = [];
      for (let index = 1; index < confirmedCoordinates.length; index += 1) {
        const from = confirmedCoordinates[index - 1];
        const to = confirmedCoordinates[index];
        const fromPixel = map.getPixelFromCoordinate(from);
        const toPixel = map.getPixelFromCoordinate(to);
        if (!fromPixel || !toPixel || Math.hypot(toPixel[0] - fromPixel[0], toPixel[1] - fromPixel[1]) < 64) continue;
        const labelPixel = [(fromPixel[0] + toPixel[0]) / 2, (fromPixel[1] + toPixel[1]) / 2];
        if (occupiedLabelPixels.some((pixel) => Math.hypot(pixel[0] - labelPixel[0], pixel[1] - labelPixel[1]) < 72)) continue;
        const segment = getMeasurementResult(new LineString([from, to]), "distance", projection);
        if (!segment) continue;
        occupiedLabelPixels.push(labelPixel);
        styles.push(measurementLabelStyle([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], formatDistance(segment.value), 14));
      }
    }

    if (confirmedVertexCount >= 1 && coordinates.length > 0) {
      styles.push(measurementLabelStyle(coordinates[coordinates.length - 1], `Total · ${formatDistance(result.value)}`, -20));
    }
  } else if (geometry instanceof Polygon) {
    const ring = geometry.getCoordinates()[0] ?? [];
    const markerCoordinates = ring.slice(0, -1);
    markerCoordinates.forEach((coordinate) => styles.push(new Style({
      geometry: new Point(coordinate),
      image: measurementVertexImage,
    })));
    if (confirmedVertexCount >= 3) {
      const interior = geometry.getInteriorPoint().getCoordinates();
      const info = getGeometryInfo(geometry, projection);
      if (info?.kind === "Area") styles.push(measurementLabelStyle(interior, `${formatArea(result.value)} · ${formatDistance(info.perimeter)}`));
    }
  }
  return styles;
}

function createMeasurementSketchStyle(map: OlMap, kind: MeasurementResult["kind"]) {
  const sketchStyle = createSketchStyle("#087f82", "#d28a00");
  return (feature: FeatureLike) => [...sketchStyle(feature), ...measurementLabelStyles(feature, map, kind)];
}

export type TraceContextMenu = { x: number; y: number; measurement: boolean } | null;
export type OverlapSelectionCandidate = { id: string; name: string; description: string };
export type OverlapSelectionMenu = { x: number; y: number; candidates: OverlapSelectionCandidate[] } | null;

function isDrawTool(tool: MapTool): tool is "point" | "line" | "polygon" {
  return tool === "point" || tool === "line" || tool === "polygon";
}

function isMeasurementTool(tool: MapTool): tool is MeasurementTool {
  return tool === "measure-distance" || tool === "measure-area";
}

function overlapSelectionCandidateForFeature(
  feature: Feature<Geometry>,
  projection: ProjectionLike,
): OverlapSelectionCandidate | null {
  const geometry = feature.getGeometry();
  if (!geometry) return null;
  const geometryType = geometry.getType() as DrawingGeometry;
  const info = getGeometryInfo(geometry, projection);
  if (!info) return null;

  let description = geometryNames[geometryType];
  if (info.kind === "Area") {
    description = `${geometryType === "MultiPolygon" ? "Área compuesta" : "Área"} · ${formatArea(info.area)}`;
  } else if (info.kind === "LineString") {
    description = `Línea · ${formatDistance(info.length)}`;
  } else {
    description = `Punto · ${formatCoordinate(info.latitude, "N", "S")} · ${formatCoordinate(info.longitude, "E", "O")}`;
  }

  return {
    id: String(feature.getId() ?? ""),
    name: String(feature.get("name") ?? "Elemento"),
    description,
  };
}

function toggleSelectedFeature(
  selectedFeatures: Collection<Feature<Geometry>>,
  feature: Feature<Geometry>,
) {
  if (selectedFeatures.getArray().includes(feature)) selectedFeatures.remove(feature);
  else selectedFeatures.push(feature);
}

export function useDrawingTools() {
  const mapRef = useRef<OlMap | null>(null);
  const [source] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [layer] = useState(() => new VectorLayer({
    source,
    style: featureStyle,
    zIndex: 10,
  }));
  const [measurementSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [measurementLayer] = useState(() => new VectorLayer({
    source: measurementSource,
    style: (feature) => {
      const map = mapRef.current;
      const kind = feature.get("measurementKind") as MeasurementResult["kind"] | undefined;
      const base = feature.get("measurementFinal") ? completedMeasurementStyle : measurementStyle;
      return map && (kind === "distance" || kind === "area")
        ? [base, ...measurementLabelStyles(feature, map, kind)]
        : base;
    },
    zIndex: 11,
  }));
  const [activeToolState, setActiveToolState] = useState<MapTool>("navigate");
  const [elements, setElements] = useState<DrawnElement[]>([]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [focusedElementInfo, setFocusedElementInfo] = useState<FocusedElementInfo>(null);
  const [drawingInProgress, setDrawingInProgress] = useState(false);
  const [drawingCanFinish, setDrawingCanFinish] = useState(false);
  const [drawingCanUndo, setDrawingCanUndo] = useState(false);
  const [measurementResult, setMeasurementResult] = useState<MeasurementResult | null>(null);
  const [traceContextMenu, setTraceContextMenu] = useState<TraceContextMenu>(null);
  const [overlapSelectionMenu, setOverlapSelectionMenu] = useState<OverlapSelectionMenu>(null);
  const activeToolRef = useRef<MapTool>("navigate");
  const drawInteractionsRef = useRef<DrawInteractions>({});
  const measurementInteractionsRef = useRef<MeasurementInteractions>({});
  const selectedFeaturesRef = useRef<Collection<Feature<Geometry>> | null>(null);
  const editingFeaturesRef = useRef<Collection<Feature<Geometry>> | null>(null);
  const focusedElementIdRef = useRef<string | null>(null);
  const selectInteractionRef = useRef<Select | null>(null);
  const modifyInteractionRef = useRef<Modify | null>(null);
  const measurementOnlyRef = useRef(false);
  const tracePausedRef = useRef(false);
  const nextIdRef = useRef(1);
  const countsRef = useRef<Record<DrawingGeometry, number>>({ Point: 0, LineString: 0, Polygon: 0, MultiPolygon: 0 });
  const sourceBatchDepthRef = useRef(0);

  const refreshElements = useCallback(() => {
    const features = source.getFeatures();
    const liveFeatures = new Set(features);
    const selectedFeatures = selectedFeaturesRef.current;
    selectedFeatures?.getArray().slice().forEach((feature) => {
      if (!liveFeatures.has(feature)) selectedFeatures.remove(feature);
    });
    const editingFeatures = editingFeaturesRef.current;
    editingFeatures?.getArray().slice().forEach((feature) => {
      if (!liveFeatures.has(feature)) editingFeatures.remove(feature);
    });
    const focusedId = focusedElementIdRef.current;
    const focusedFeature = focusedId ? source.getFeatureById(focusedId) as Feature<Geometry> | null : null;
    if (focusedFeature) {
      const nextFocusedElement = focusedElementInfoForFeature(
        focusedFeature,
        mapRef.current?.getView().getProjection() ?? "EPSG:3857",
      );
      setFocusedElementInfo((current) => current && nextFocusedElement
        && current.id === nextFocusedElement.id
        && current.geometryRevision === nextFocusedElement.geometryRevision
        && current.name === nextFocusedElement.name
        ? current
        : nextFocusedElement);
    } else if (focusedId) {
      focusedElementIdRef.current = null;
      setFocusedElementInfo(null);
    }
    setElements(
      features.map((feature) => {
        const geometry = feature.getGeometry();
        const geometryType = geometry?.getType() as DrawingGeometry | undefined;
        const id = feature.getId();
        const projection = mapRef.current?.getView().getProjection();
        const geometryInfo = geometry && projection ? getGeometryInfo(geometry, projection) : null;
        const geoJson = geometryAsWgs84GeoJson(geometry, projection ?? "EPSG:3857");
        const geometryRevision = geometry?.getRevision() ?? 0;
        const bboxWgs84 = geometry && isSurfaceGeometryType(geometryType) && projection
          ? transformExtent(geometry.getExtent(), projection, "EPSG:4326", 8) as [number, number, number, number]
          : undefined;
        return {
          id: String(id ?? ""),
          name: String(feature.get("name") ?? "Elemento"),
          geometryType: geometryType ?? "Point",
          geometryRevision,
          ...(geometryInfo ? { geometryInfo } : {}),
          ...geoJson,
          ...(bboxWgs84 ? { bboxWgs84 } : {}),
        };
      }),
    );
  }, [source]);

  const refreshSelection = useCallback(() => {
    const selectedFeatures = selectedFeaturesRef.current;
    const selected = selectedFeatures?.getArray() ?? [];
    setSelectedIds(selected.map((feature) => String(feature.getId() ?? "")));
  }, []);

  const setActiveTool = useCallback((nextTool: MapTool) => {
    if (measurementOnlyRef.current && nextTool !== "navigate" && !isMeasurementTool(nextTool)) return;
    const previousTool = activeToolRef.current;
    if (previousTool === nextTool) return;
    if (nextTool !== "modify") editingFeaturesRef.current?.clear();
    if (nextTool !== "select") setOverlapSelectionMenu(null);

    if (isDrawTool(previousTool)) drawInteractionsRef.current[previousTool]?.abortDrawing();
    if (isMeasurementTool(previousTool)) measurementInteractionsRef.current[previousTool]?.abortDrawing();
    if (isMeasurementTool(nextTool)) {
      measurementSource.clear();
      setMeasurementResult(null);
    }

    for (const [tool, draw] of Object.entries(drawInteractionsRef.current)) {
      draw?.setActive(tool === nextTool);
    }
    for (const [tool, draw] of Object.entries(measurementInteractionsRef.current)) {
      draw?.setActive(tool === nextTool);
    }
    selectInteractionRef.current?.setActive(nextTool === "select");
    modifyInteractionRef.current?.setActive(nextTool === "modify");
    activeToolRef.current = nextTool;
    setActiveToolState(nextTool);
    setDrawingInProgress(false);
    setDrawingCanFinish(false);
    setDrawingCanUndo(false);
    setTraceContextMenu(null);
    tracePausedRef.current = false;
  }, [measurementSource]);

  const connectMap = useCallback((map: OlMap, measurementOnly = false): MapCleanup => {
    mapRef.current = map;
    measurementOnlyRef.current = measurementOnly;
    const selectedFeatures = new Collection<Feature<Geometry>>();
    const editingFeatures = new Collection<Feature<Geometry>>();
    const select = measurementOnly ? null : new Select({
      features: selectedFeatures,
      layers: [layer],
      hitTolerance: 8,
      condition: () => false,
      style: selectedStyle,
    });
    const modify = measurementOnly ? null : new Modify({ features: editingFeatures, pixelTolerance: 12 });
    const traceGuard = new Interaction({
      handleEvent: (event) => {
        if (tracePausedRef.current) return false;
        if (
          (event.type === MapBrowserEventType.POINTERDOWN || event.type === MapBrowserEventType.POINTERUP) &&
          (event.originalEvent as PointerEvent).button === 2
        ) return false;
        return true;
      },
    });
    const draws: DrawInteractions = {};
    const measurementDraws: MeasurementInteractions = {};

    const editableTools = measurementOnly ? [] : Object.entries(TOOL_TYPES) as ["point" | "line" | "polygon", DrawingGeometry][];
    for (const [tool, type] of editableTools) {
      const draw = new Draw({
        source,
        type,
        stopClick: true,
        condition: (event) => primaryAction(event) && noModifierKeys(event),
        style: createSketchStyle("#134F8A", "#d28a00"),
      });
      let geometryKey: EventsKey | undefined;
      const stopTracking = () => {
        if (geometryKey) unByKey(geometryKey);
        geometryKey = undefined;
      };
      draw.on("drawstart", ({ feature }) => {
        setDrawingInProgress(true);
        setDrawingCanFinish(false);
        setDrawingCanUndo(false);
        const geometry = feature.getGeometry();
        if (!geometry) return;
        const updateCanFinish = () => {
          const canFinish = tool === "line"
            ? geometry instanceof LineString && geometry.getCoordinates().length >= 3
            : tool === "polygon" && geometry instanceof Polygon && (geometry.getCoordinates()[0]?.length ?? 0) >= 5;
          setDrawingCanFinish(canFinish);
          const canUndo = tool === "line"
            ? geometry instanceof LineString && geometry.getCoordinates().length >= 3
            : tool === "polygon" && geometry instanceof Polygon && (geometry.getCoordinates()[0]?.length ?? 0) >= 4;
          setDrawingCanUndo(canUndo);
        };
        geometryKey = geometry.on("change", updateCanFinish);
        updateCanFinish();
      });
      draw.on("drawabort", () => {
        stopTracking();
        setDrawingInProgress(false);
        setDrawingCanFinish(false);
        setDrawingCanUndo(false);
      });
      draw.on("drawend", ({ feature }) => {
        stopTracking();
        countsRef.current[type] += 1;
        feature.setId(`drawing-${nextIdRef.current++}`);
        feature.set("name", `${geometryNames[type]} ${countsRef.current[type]}`);
        setDrawingInProgress(false);
        setDrawingCanFinish(false);
        setDrawingCanUndo(false);
        refreshElements();
        setActiveTool("navigate");
      });
      draws[tool] = draw;
      map.addInteraction(draw);
    }

    for (const [tool, { type, kind }] of Object.entries(MEASUREMENT_TYPES) as [MeasurementTool, (typeof MEASUREMENT_TYPES)[MeasurementTool]][]) {
      const draw = new Draw({
        source: measurementSource,
        type,
        stopClick: true,
        condition: (event) => primaryAction(event) && noModifierKeys(event),
        style: createMeasurementSketchStyle(map, kind),
      });
      let geometryKey: EventsKey | undefined;
      const stopTracking = () => {
        if (geometryKey) unByKey(geometryKey);
        geometryKey = undefined;
      };
      draw.on("drawstart", ({ feature }) => {
        feature.set("measurementKind", kind);
        measurementSource.clear();
        setMeasurementResult(null);
        setDrawingInProgress(true);
        setDrawingCanUndo(false);
        const geometry = feature.getGeometry();
        if (!geometry) return;
        const updateResult = () => {
          const result = getMeasurementResult(geometry, kind, map.getView().getProjection());
          if (!result) return;
          const currentResult = { ...result, vertices: Math.max(1, result.vertices - 1) };
          setMeasurementResult(currentResult);
          setDrawingCanUndo(currentResult.vertices >= 2);
        };
        geometryKey = geometry.on("change", updateResult);
        updateResult();
      });
      draw.on("drawend", ({ feature }) => {
        stopTracking();
        const geometry = feature.getGeometry();
        const result = geometry && getMeasurementResult(geometry, kind, map.getView().getProjection());
        if (result) setMeasurementResult(result);
        setDrawingInProgress(false);
        setDrawingCanFinish(false);
        setDrawingCanUndo(false);
        feature.set("measurementFinal", true);
        setActiveTool("navigate");
      });
      draw.on("drawabort", () => {
        stopTracking();
        setDrawingInProgress(false);
        setDrawingCanFinish(false);
        setDrawingCanUndo(false);
        setMeasurementResult(null);
        measurementSource.clear();
      });
      measurementDraws[tool] = draw;
      map.addInteraction(draw);
    }

    if (select) map.addInteraction(select);
    if (modify) map.addInteraction(modify);
    map.addInteraction(traceGuard);
    drawInteractionsRef.current = draws;
    measurementInteractionsRef.current = measurementDraws;
    selectedFeaturesRef.current = measurementOnly ? null : selectedFeatures;
    editingFeaturesRef.current = measurementOnly ? null : editingFeatures;
    selectInteractionRef.current = select;
    modifyInteractionRef.current = modify;

    for (const [tool, draw] of Object.entries(draws)) draw?.setActive(tool === activeToolRef.current);
    for (const [tool, draw] of Object.entries(measurementDraws)) draw?.setActive(tool === activeToolRef.current);
    select?.setActive(activeToolRef.current === "select");
    modify?.setActive(activeToolRef.current === "modify");

    const updateSelection = () => {
      if (sourceBatchDepthRef.current > 0) return;
      refreshSelection();
    };
    const updateElements = () => {
      if (sourceBatchDepthRef.current > 0) return;
      refreshElements();
      refreshSelection();
    };
    selectedFeatures.on("change:length", updateSelection);
    source.on("addfeature", updateElements);
    source.on("removefeature", updateElements);
    source.on("changefeature", updateElements);
    const selectionClick = measurementOnly ? null : map.on("singleclick", (event) => {
      if (activeToolRef.current !== "select") {
        setOverlapSelectionMenu(null);
        return;
      }

      const hits: Feature<Geometry>[] = [];
      map.forEachFeatureAtPixel(
        event.pixel,
        (candidate, candidateLayer) => {
          if (candidate instanceof Feature && candidateLayer === layer && !hits.includes(candidate as Feature<Geometry>)) {
            hits.push(candidate as Feature<Geometry>);
          }
        },
        { layerFilter: (candidateLayer) => candidateLayer === layer, hitTolerance: 8 },
      );

      if (hits.length === 0) {
        setOverlapSelectionMenu(null);
        return;
      }
      if (hits.length === 1) {
        setOverlapSelectionMenu(null);
        toggleSelectedFeature(selectedFeatures, hits[0]);
        return;
      }

      const projection = map.getView().getProjection();
      setOverlapSelectionMenu({
        x: event.pixel[0] + 12,
        y: event.pixel[1] + 12,
        candidates: hits
          .map((feature) => overlapSelectionCandidateForFeature(feature, projection))
          .filter((candidate): candidate is OverlapSelectionCandidate => candidate !== null),
      });
    });
    refreshElements();
    refreshSelection();

    return () => {
      selectedFeatures.un("change:length", updateSelection);
      source.un("addfeature", updateElements);
      source.un("removefeature", updateElements);
      source.un("changefeature", updateElements);
      if (selectionClick) unByKey(selectionClick);
      setActiveTool("navigate");
      for (const draw of [...Object.values(draws), ...Object.values(measurementDraws)]) {
        draw?.abortDrawing();
      }
      for (const interaction of [...Object.values(draws), ...Object.values(measurementDraws), select, modify, traceGuard]) {
        if (interaction) map.removeInteraction(interaction);
      }
      drawInteractionsRef.current = {};
      measurementInteractionsRef.current = {};
      measurementSource.clear();
      setMeasurementResult(null);
      selectedFeaturesRef.current = null;
      editingFeatures.clear();
      editingFeaturesRef.current = null;
      selectInteractionRef.current = null;
      modifyInteractionRef.current = null;
      mapRef.current = null;
      setDrawingInProgress(false);
      setDrawingCanFinish(false);
      setDrawingCanUndo(false);
      setTraceContextMenu(null);
      setOverlapSelectionMenu(null);
      tracePausedRef.current = false;
    };
  }, [layer, measurementSource, refreshElements, refreshSelection, setActiveTool, source]);

  const cancelDrawing = useCallback(() => {
    const activeTool = activeToolRef.current;
    if (isDrawTool(activeTool)) drawInteractionsRef.current[activeTool]?.abortDrawing();
    if (isMeasurementTool(activeTool)) {
      measurementInteractionsRef.current[activeTool]?.abortDrawing();
      measurementSource.clear();
      setMeasurementResult(null);
    }
    setActiveTool("navigate");
  }, [measurementSource, setActiveTool]);

  const clearMeasurements = useCallback(() => {
    if (isMeasurementTool(activeToolRef.current)) {
      measurementInteractionsRef.current[activeToolRef.current]?.abortDrawing();
      setActiveTool("navigate");
    }
    measurementSource.clear();
    setMeasurementResult(null);
  }, [measurementSource, setActiveTool]);

  const canFinishMeasurement = measurementResult !== null && (
    measurementResult.kind === "distance" ? measurementResult.vertices >= 2 : measurementResult.vertices >= 3
  );

  const canFinishTrace = isMeasurementTool(activeToolState)
    ? canFinishMeasurement
    : (activeToolState === "line" || activeToolState === "polygon") && drawingCanFinish;

  const finishTrace = useCallback(() => {
    const activeTool = activeToolRef.current;
    if (!canFinishTrace) return;
    if (isMeasurementTool(activeTool)) {
      measurementInteractionsRef.current[activeTool]?.finishDrawing();
    } else if (activeTool === "line" || activeTool === "polygon") {
      drawInteractionsRef.current[activeTool]?.finishDrawing();
    }
    tracePausedRef.current = false;
    setTraceContextMenu(null);
  }, [canFinishTrace]);

  const undoLastVertex = useCallback(() => {
    if (!drawingCanUndo) return;
    const activeTool = activeToolRef.current;
    if (isMeasurementTool(activeTool)) {
      measurementInteractionsRef.current[activeTool]?.removeLastPoint();
    } else if (activeTool === "line" || activeTool === "polygon") {
      drawInteractionsRef.current[activeTool]?.removeLastPoint();
    }
    tracePausedRef.current = false;
    setTraceContextMenu(null);
  }, [drawingCanUndo]);

  const openTraceContextMenu = useCallback((position: { x: number; y: number }) => {
    const activeTool = activeToolRef.current;
    if ((!isDrawTool(activeTool) && !isMeasurementTool(activeTool)) || !drawingInProgress) return false;
    tracePausedRef.current = true;
    setTraceContextMenu({ ...position, measurement: isMeasurementTool(activeTool) });
    return true;
  }, [drawingInProgress]);

  const continueTrace = useCallback(() => {
    tracePausedRef.current = false;
    setTraceContextMenu(null);
  }, []);

  const focusElement = useCallback((id: string) => {
    const feature = source.getFeatureById(id);
    if (!feature) return;
    focusedElementIdRef.current = id;
    setFocusedElementInfo(focusedElementInfoForFeature(
      feature as Feature<Geometry>,
      mapRef.current?.getView().getProjection() ?? "EPSG:3857",
    ));
  }, [source]);

  const setElementSelected = useCallback((id: string, selected: boolean) => {
    const feature = source.getFeatureById(id) as Feature<Geometry> | null;
    const selectedFeatures = selectedFeaturesRef.current;
    if (!feature || !selectedFeatures) return;
    const isSelected = selectedFeatures.getArray().includes(feature);
    if (selected === isSelected) return;
    if (selected) selectedFeatures.push(feature);
    else selectedFeatures.remove(feature);
  }, [source]);

  const toggleOverlapSelection = useCallback((id: string) => {
    const feature = source.getFeatureById(id) as Feature<Geometry> | null;
    const selectedFeatures = selectedFeaturesRef.current;
    if (!feature || !selectedFeatures) return;
    toggleSelectedFeature(selectedFeatures, feature);
    setOverlapSelectionMenu(null);
  }, [source]);

  const dismissOverlapSelectionMenu = useCallback(() => setOverlapSelectionMenu(null), []);

  const clearSelection = useCallback(() => {
    selectedFeaturesRef.current?.clear();
  }, []);

  const setEditingElement = useCallback((id: string) => {
    const feature = source.getFeatureById(id) as Feature<Geometry> | null;
    const editingFeatures = editingFeaturesRef.current;
    if (!feature || !editingFeatures) return false;
    editingFeatures.clear();
    editingFeatures.push(feature);
    return true;
  }, [source]);

  const clearFocusedElement = useCallback(() => {
    focusedElementIdRef.current = null;
    setFocusedElementInfo(null);
  }, []);

  const centerElement = useCallback((id: string) => {
    const feature = source.getFeatureById(id);
    const geometry = feature?.getGeometry();
    const map = mapRef.current;
    if (!geometry || !map) return;

    const view = map.getView();
    if (geometry.getType() === "Point") {
      view.animate({ center: geometry.getClosestPoint(view.getCenter() ?? [0, 0]), zoom: Math.max(view.getZoom() ?? 0, 15), duration: 260 });
      return;
    }
    view.fit(geometry.getExtent(), { duration: 260, maxZoom: 16, padding: [100, 70, 80, 70] });
  }, [source]);

  const deleteSelected = useCallback(() => {
    const selectedFeatures = selectedFeaturesRef.current;
    if (!selectedFeatures) return;
    for (const feature of selectedFeatures.getArray().slice()) source.removeFeature(feature);
    selectedFeatures.clear();
    refreshSelection();
  }, [refreshSelection, source]);

  const deleteElement = useCallback((id: string) => {
    const feature = source.getFeatureById(id);
    if (!feature) return;
    selectedFeaturesRef.current?.remove(feature as Feature<Geometry>);
    source.removeFeature(feature);
    refreshSelection();
  }, [refreshSelection, source]);

  const renameElement = useCallback((id: string, name: string) => {
    const feature = source.getFeatureById(id);
    if (!feature) return;
    feature.set("name", name.trim() || "Elemento");
    refreshElements();
    refreshSelection();
  }, [refreshElements, refreshSelection, source]);

  const addSurfaceGeometryFromGeoJSON = useCallback((geoJson: GeoJSONSurfaceGeometry, name: string): string | null => {
    const projection = mapRef.current?.getView().getProjection();
    if (!projection || !isSurfaceGeometryType(geoJson.type)) return null;
    const geometry = geoJsonFormat.readGeometry(geoJson, {
      dataProjection: "EPSG:4326",
      featureProjection: projection,
    });
    if (!(geometry instanceof Polygon) && !(geometry instanceof MultiPolygon)) return null;
    const geometryType = geometry.getType() as DrawingGeometry;
    if (geometryType !== geoJson.type || geometry.getCoordinates().length === 0) return null;

    const feature = new Feature<Geometry>({ geometry });
    const id = `drawing-${nextIdRef.current++}`;
    feature.setId(id);
    feature.set("name", name.trim() || "Zona de influencia");
    source.addFeature(feature);
    countsRef.current[geometryType] += 1;

    const selectedFeatures = selectedFeaturesRef.current;
    selectedFeatures?.clear();
    selectedFeatures?.push(feature);
    refreshElements();
    refreshSelection();
    return id;
  }, [refreshElements, refreshSelection, source]);

  const addSurfaceGeometriesFromGeoJSON = useCallback((items: SurfaceGeometryBatchItem[]): string[] | null => {
    const projection = mapRef.current?.getView().getProjection();
    if (!projection || measurementOnlyRef.current || !selectedFeaturesRef.current) return null;
    const prepared = prepareSurfaceGeometryBatch(items, projection, nextIdRef.current);
    if (!prepared) return null;

    sourceBatchDepthRef.current += 1;
    let ids: string[] | null;
    try {
      ids = insertPreparedSurfaceGeometryBatch(source, selectedFeaturesRef.current, prepared);
    } finally {
      sourceBatchDepthRef.current -= 1;
    }
    if (!ids) {
      refreshElements();
      refreshSelection();
      return null;
    }

    prepared.geometryTypes.forEach((type) => { countsRef.current[type] += 1; });
    nextIdRef.current = prepared.nextId;
    refreshElements();
    refreshSelection();
    return ids;
  }, [refreshElements, refreshSelection, source]);

  const clearWorkspace = useCallback(() => {
    const activeTool = activeToolRef.current;
    if (isDrawTool(activeTool)) drawInteractionsRef.current[activeTool]?.abortDrawing();
    if (isMeasurementTool(activeTool)) measurementInteractionsRef.current[activeTool]?.abortDrawing();
    setActiveTool("navigate");
    selectedFeaturesRef.current?.clear();
    editingFeaturesRef.current?.clear();
    source.clear();
    measurementSource.clear();
    setMeasurementResult(null);
    setTraceContextMenu(null);
    setOverlapSelectionMenu(null);
    refreshElements();
    refreshSelection();
  }, [measurementSource, refreshElements, refreshSelection, setActiveTool, source]);

  const replaceElementsFromGeoJSON = useCallback((items: Array<{ name: string; geometry: GeoJSONDrawingGeometry }>) => {
    const projection = mapRef.current?.getView().getProjection() ?? "EPSG:3857";
    const features: Feature<Geometry>[] = items.map(({ name, geometry: geoJson }) => {
      const geometry = geoJsonFormat.readGeometry(geoJson, {
        dataProjection: "EPSG:4326",
        featureProjection: projection,
      });
      if (!geometry) throw new Error("El proyecto contiene una geometría vacía.");
      const geometryType = geometry.getType() as DrawingGeometry;
      if (!["Point", "LineString", "Polygon", "MultiPolygon"].includes(geometryType)) {
        throw new Error("El proyecto contiene una geometría no compatible.");
      }
      const feature = new Feature<Geometry>({ geometry });
      feature.setId(`drawing-${nextIdRef.current++}`);
      feature.set("name", name);
      countsRef.current[geometryType] += 1;
      return feature;
    });

    selectedFeaturesRef.current?.clear();
    source.clear();
    source.addFeatures(features);
    measurementSource.clear();
    setMeasurementResult(null);
    setActiveTool("navigate");
    refreshElements();
    refreshSelection();
    return features.map((feature) => ({
      localId: String(feature.getId()),
      geometryRevision: feature.getGeometry()?.getRevision() ?? 0,
    }));
  }, [measurementSource, refreshElements, refreshSelection, setActiveTool, source]);

  const replaceElementFromGeoJSON = useCallback((localId: string, geoJson: GeoJSONDrawingGeometry, name?: string): number | false => {
    const feature = source.getFeatureById(localId) as Feature<Geometry> | null;
    if (!feature) return false;
    const projection = mapRef.current?.getView().getProjection() ?? "EPSG:3857";
    const previousRevision = feature.getGeometry()?.getRevision() ?? 0;
    const geometry = geoJsonFormat.readGeometry(geoJson, {
      dataProjection: "EPSG:4326",
      featureProjection: projection,
    });
    if (!geometry) return false;
    while (geometry.getRevision() <= previousRevision) geometry.changed();
    feature.setGeometry(geometry);
    if (name !== undefined) feature.set("name", name);
    refreshElements();
    refreshSelection();
    return geometry.getRevision();
  }, [refreshElements, refreshSelection, source]);

  return {
    layer,
    measurementLayer,
    elements,
    selectedIds,
    focusedElementInfo,
    activeTool: activeToolState,
    drawingInProgress,
    canFinishTrace,
    canUndoVertex: drawingCanUndo,
    measurementResult,
    canFinishMeasurement,
    traceContextMenu,
    overlapSelectionMenu,
    connectMap,
    setActiveTool,
    cancelDrawing,
    clearMeasurements,
    finishTrace,
    undoLastVertex,
    openTraceContextMenu,
    continueTrace,
    focusElement,
    setElementSelected,
    toggleOverlapSelection,
    dismissOverlapSelectionMenu,
    clearSelection,
    setEditingElement,
    clearFocusedElement,
    centerElement,
    deleteSelected,
    deleteElement,
    renameElement,
    addSurfaceGeometryFromGeoJSON,
    addSurfaceGeometriesFromGeoJSON,
    clearWorkspace,
    replaceElementsFromGeoJSON,
    replaceElementFromGeoJSON,
  };
}
