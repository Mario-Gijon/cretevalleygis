import { useCallback, useEffect, useRef, useState } from "react";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import LineString from "ol/geom/LineString.js";
import Polygon from "ol/geom/Polygon.js";
import Draw from "ol/interaction/Draw.js";
import type OlMap from "ol/Map.js";
import { transform } from "ol/proj.js";
import type { ProjectionLike } from "ol/proj.js";
import type { EventsKey } from "ol/events.js";
import { unByKey } from "ol/Observable.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import CircleStyle from "ol/style/Circle.js";
import Fill from "ol/style/Fill.js";
import Stroke from "ol/style/Stroke.js";
import Style from "ol/style/Style.js";
import Text from "ol/style/Text.js";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import { protectedFetch } from "@/auth/protectedFetch";
import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import {
  createSplitPieceNames,
  parseGeometrySplitResponseText,
  splitRequestCanPublish,
  validateGeometrySplitResponse,
  validateSplitApiError,
  type GeometrySplitValidatedResult,
} from "@/lib/geometry-split-result";
import {
  createGeometrySplitSnapshot,
  MAX_SPLIT_CUT_LINES,
  MAX_SPLIT_CUT_VERTICES,
  splitCutBudget,
  splitCutStartError,
  validateSplitLineString,
  type GeometrySplitSnapshot,
  type SplitCut,
  type SplitLineString,
  type SplitSurfaceSource,
} from "@/lib/geometry-split-state";
import { isSurfaceGeometryType } from "@/lib/geometry-types";

const completedCutStyle = [
  new Style({ stroke: new Stroke({ color: "rgba(255,255,255,0.96)", width: 7 }) }),
  new Style({ stroke: new Stroke({ color: "#a30d49", width: 3.5, lineDash: [11, 7], lineCap: "round" }) }),
];
const sketchStyle = [
  new Style({ stroke: new Stroke({ color: "rgba(255,255,255,0.96)", width: 8 }) }),
  new Style({ stroke: new Stroke({ color: "#c1165c", width: 4, lineDash: [10, 6], lineCap: "round" }) }),
  new Style({
    image: new CircleStyle({ radius: 5, fill: new Fill({ color: "#c1165c" }), stroke: new Stroke({ color: "#fff", width: 2 }) }),
  }),
];

const splitPiecePalette = ["#1665a8", "#b44324", "#167349", "#7951a8", "#b27912", "#087f82", "#a63472", "#5c6e1d", "#3e5a9a", "#a04f0a"];
const splitPieceStyleCache = new Map<string, Style[]>();

function stylesForSplitPiece(feature: Feature<Geometry>): Style[] {
  const index = Number(feature.get("pieceIndex"));
  const color = splitPiecePalette[(Math.max(1, index) - 1) % splitPiecePalette.length];
  const highlighted = feature.get("highlighted") === true;
  const cacheKey = `${index}:${highlighted ? "highlight" : "normal"}`;
  const cached = splitPieceStyleCache.get(cacheKey);
  if (cached) return cached;
  const geometry = feature.getGeometry();
  if (!(geometry instanceof Polygon)) return [];
  const styles = [
    new Style({
      fill: new Fill({ color: highlighted ? "rgba(255, 215, 72, 0.48)" : `${color}48` }),
      stroke: new Stroke({ color: highlighted ? "#ffd748" : color, width: highlighted ? 4 : 2.5 }),
    }),
    new Style({
      geometry: geometry.getInteriorPoint(),
      text: new Text({
        text: String(index),
        font: "700 12px Inter, sans-serif",
        fill: new Fill({ color: "#12212d" }),
        stroke: new Stroke({ color: "rgba(255,255,255,0.96)", width: 4 }),
      }),
    }),
  ];
  splitPieceStyleCache.set(cacheKey, styles);
  return styles;
}

export type GeometrySplitRequestStatus = "idle" | "calculating" | "preview" | "no_split" | "error";

type ActiveSplitRequest = {
  token: number;
  identityKey: string;
  snapshot: GeometrySplitSnapshot;
  controller: AbortController;
};

function newSessionGeneration(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint32Array(4);
    crypto.getRandomValues(bytes);
    return [...bytes].map((value) => value.toString(16).padStart(8, "0")).join("");
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function sourceFromElement(element: DrawnElement): SplitSurfaceSource | null {
  if (!isSurfaceGeometryType(element.geometryType) || !element.geoJsonGeometry
    || element.geoJsonGeometry.type !== element.geometryType) return null;
  return {
    id: element.id,
    name: element.name,
    geometryType: element.geometryType,
    geometryRevision: element.geometryRevision,
    geometry: element.geoJsonGeometry,
    ...(element.geometryInfo?.kind === "Area" ? { areaM2: element.geometryInfo.area } : {}),
  };
}

function lineAsWgs84(geometry: LineString, projection: ProjectionLike): SplitLineString {
  const coordinates = geometry.getCoordinates().map((coordinate) => {
    const [longitude, latitude] = transform(coordinate, projection, "EPSG:4326");
    return [longitude, latitude] as [number, number];
  });
  return { type: "LineString", coordinates };
}

export function useGeometrySplit() {
  const [cutSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [previewSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [layer] = useState(() => new VectorLayer({
    source: cutSource,
    style: completedCutStyle,
    visible: false,
    zIndex: 102,
  }));
  const [previewLayer] = useState(() => new VectorLayer({
    source: previewSource,
    visible: false,
    zIndex: 101,
  }));
  const [cuts, setCuts] = useState<SplitCut[]>([]);
  const [selectedSource, setSelectedSource] = useState<SplitSurfaceSource | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [isDrawing, setIsDrawing] = useState(false);
  const [drawingVertexCount, setDrawingVertexCount] = useState(0);
  const [canFinish, setCanFinish] = useState(false);
  const [canUndoVertex, setCanUndoVertex] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [requestStatus, setRequestStatus] = useState<GeometrySplitRequestStatus>("idle");
  const [result, setResult] = useState<GeometrySplitValidatedResult | null>(null);
  const [pieceBaseName, setPieceBaseName] = useState("");
  const [highlightedPieceIndex, setHighlightedPieceIndex] = useState<number | null>(null);
  const [showCuts, setShowCuts] = useState(true);
  const [sessionGeneration] = useState(newSessionGeneration);

  const cutsRef = useRef(cuts);
  const selectedSourceRef = useRef(selectedSource);
  const isOpenRef = useRef(false);
  const compatibleRef = useRef(false);
  const contextKeyRef = useRef("");
  const projectIdRef = useRef<string | null>(null);
  const sourcesRef = useRef(new Map<string, SplitSurfaceSource>());
  const mapRef = useRef<OlMap | null>(null);
  const drawRef = useRef<Draw | null>(null);
  const drawKeysRef = useRef<EventsKey[]>([]);
  const geometryKeyRef = useRef<EventsKey | null>(null);
  const cutRevisionRef = useRef(0);
  const nextCutIdRef = useRef(0);
  const drawingVertexCountRef = useRef(0);
  const requestTokenRef = useRef(0);
  const activeRequestRef = useRef<ActiveSplitRequest | null>(null);
  const resultRef = useRef<GeometrySplitValidatedResult | null>(null);
  const resultIdentityKeyRef = useRef<string | null>(null);
  const requestStatusRef = useRef<GeometrySplitRequestStatus>("idle");
  const showCutsRef = useRef(true);
  const confirmingRef = useRef(false);
  const stopDrawingRef = useRef<(abort: boolean) => void>(() => undefined);
  const closeRef = useRef<() => void>(() => undefined);

  const publishRequestStatus = useCallback((status: GeometrySplitRequestStatus) => {
    requestStatusRef.current = status;
    setRequestStatus(status);
  }, []);

  const invalidateResult = useCallback(() => {
    requestTokenRef.current += 1;
    activeRequestRef.current?.controller.abort();
    activeRequestRef.current = null;
    confirmingRef.current = false;
    previewSource.clear(true);
    resultRef.current = null;
    resultIdentityKeyRef.current = null;
    setResult(null);
    setPieceBaseName("");
    setHighlightedPieceIndex(null);
    publishRequestStatus("idle");
  }, [previewSource, publishRequestStatus]);

  useEffect(() => () => {
    requestTokenRef.current += 1;
    activeRequestRef.current?.controller.abort();
    activeRequestRef.current = null;
    previewSource.clear(true);
    cutSource.clear(true);
  }, [cutSource, previewSource]);

  const publishCuts = useCallback((next: SplitCut[]) => {
    cutsRef.current = next;
    setCuts(next);
  }, []);

  const clearCompletedCuts = useCallback(() => {
    invalidateResult();
    cutSource.clear(true);
    publishCuts([]);
    cutRevisionRef.current += 1;
  }, [cutSource, invalidateResult, publishCuts]);

  const stopDrawing = useCallback((abort: boolean) => {
    const interaction = drawRef.current;
    drawRef.current = null;
    if (geometryKeyRef.current) unByKey(geometryKeyRef.current);
    geometryKeyRef.current = null;
    if (drawKeysRef.current.length) unByKey(drawKeysRef.current);
    drawKeysRef.current = [];
    if (interaction) {
      if (abort) interaction.abortDrawing();
      mapRef.current?.removeInteraction(interaction);
    }
    drawingVertexCountRef.current = 0;
    setIsDrawing(false);
    setDrawingVertexCount(0);
    setCanFinish(false);
    setCanUndoVertex(false);
  }, []);
  stopDrawingRef.current = stopDrawing;

  const invalidateSelectedSource = useCallback((message: string) => {
    stopDrawing(true);
    clearCompletedCuts();
    selectedSourceRef.current = null;
    setSelectedSource(null);
    setNotice(message);
    setError("");
  }, [clearCompletedCuts, stopDrawing]);

  const close = useCallback(() => {
    stopDrawing(true);
    clearCompletedCuts();
    selectedSourceRef.current = null;
    setSelectedSource(null);
    isOpenRef.current = false;
    setIsOpen(false);
    layer.setVisible(false);
    previewLayer.setVisible(false);
    showCutsRef.current = true;
    setShowCuts(true);
    setDrawingVertexCount(0);
    setNotice("");
    setError("");
  }, [clearCompletedCuts, layer, previewLayer, stopDrawing]);
  closeRef.current = close;

  const connectMap = useCallback((map: OlMap) => {
    if (mapRef.current && mapRef.current !== map) closeRef.current();
    mapRef.current = map;
    layer.setVisible(isOpenRef.current && compatibleRef.current && showCutsRef.current);
    previewLayer.setVisible(isOpenRef.current && compatibleRef.current && resultRef.current?.status === "success");
    return () => {
      if (mapRef.current !== map) return;
      closeRef.current();
      mapRef.current = null;
    };
  }, [layer, previewLayer]);

  const syncWorkspace = useCallback((elements: DrawnElement[], contextKey: string, projectId: string | null, compatible: boolean) => {
    const sources = new Map<string, SplitSurfaceSource>();
    elements.forEach((element) => {
      const source = sourceFromElement(element);
      if (source) sources.set(source.id, source);
    });

    const previousContextKey = contextKeyRef.current;
    sourcesRef.current = sources;
    projectIdRef.current = projectId;
    compatibleRef.current = compatible;

    if (previousContextKey && previousContextKey !== contextKey) {
      contextKeyRef.current = contextKey;
      closeRef.current();
      setNotice("Cambió el espacio de trabajo; se descartaron los cortes temporales.");
      return;
    }
    contextKeyRef.current = contextKey;

    if (!compatible) {
      if (isOpenRef.current || cutsRef.current.length || selectedSourceRef.current) closeRef.current();
      return;
    }

    const currentSelection = selectedSourceRef.current;
    if (currentSelection) {
      const next = sources.get(currentSelection.id);
      if (!next || next.geometryType !== currentSelection.geometryType
        || next.geometryRevision !== currentSelection.geometryRevision) {
        invalidateSelectedSource("La superficie fuente cambió o se eliminó. Selecciona de nuevo una superficie; sus cortes anteriores se descartaron.");
      } else {
        selectedSourceRef.current = next;
        setSelectedSource(next);
      }
    }
  }, [invalidateSelectedSource]);

  const selectSource = useCallback((id: string) => {
    if (!isOpenRef.current || !compatibleRef.current) return false;
    if (!id) {
      stopDrawingRef.current(true);
      clearCompletedCuts();
      selectedSourceRef.current = null;
      setSelectedSource(null);
      setNotice("Selecciona una superficie Polygon o MultiPolygon disponible.");
      setError("");
      return true;
    }
    const next = sourcesRef.current.get(id);
    if (!next) {
      setError("Selecciona una superficie Polygon o MultiPolygon disponible.");
      return false;
    }
    const current = selectedSourceRef.current;
    if (current && current.id === next.id && current.geometryType === next.geometryType
      && current.geometryRevision === next.geometryRevision) {
      selectedSourceRef.current = next;
      setSelectedSource(next);
      setError("");
      return true;
    }
    stopDrawingRef.current(true);
    clearCompletedCuts();
    selectedSourceRef.current = next;
    setSelectedSource(next);
    setNotice(current ? "Cambió la superficie; se descartaron sus cortes." : "");
    setError("");
    return true;
  }, [clearCompletedCuts]);

  const open = useCallback((preferredSourceId?: string | null) => {
    if (!compatibleRef.current || !mapRef.current) return false;
    isOpenRef.current = true;
    setIsOpen(true);
    layer.setVisible(showCutsRef.current);
    if (preferredSourceId) selectSource(preferredSourceId);
    return true;
  }, [layer, selectSource]);

  const startDrawing = useCallback(() => {
    const source = selectedSourceRef.current;
    const map = mapRef.current;
    if (!isOpenRef.current || !compatibleRef.current || !map || !source) {
      setError("Selecciona una superficie válida antes de dibujar.");
      return false;
    }
    const currentSource = sourcesRef.current.get(source.id);
    if (!currentSource || currentSource.geometryRevision !== source.geometryRevision
      || currentSource.geometryType !== source.geometryType) {
      invalidateSelectedSource("La superficie fuente cambió o se eliminó. Selecciona una superficie de nuevo.");
      return false;
    }
    const budgetError = splitCutStartError(cutsRef.current);
    if (budgetError) {
      setError(budgetError);
      return false;
    }
    if (drawRef.current) stopDrawing(true);
    invalidateResult();

    const remainingVertices = splitCutBudget(cutsRef.current).remainingVertices;
    const draw = new Draw({
      type: "LineString",
      minPoints: 2,
      maxPoints: remainingVertices,
      stopClick: true,
      style: sketchStyle,
    });
    drawRef.current = draw;
    draw.setActive(true);
    map.addInteraction(draw);
    setIsDrawing(true);
    setDrawingVertexCount(0);
    setCanFinish(false);
    setCanUndoVertex(false);
    setNotice("Haz clic para añadir vértices; termina con doble clic, Enter o el botón.");
    setError("");

    const onStart = ({ feature }: { feature: Feature<Geometry> }) => {
      const geometry = feature.getGeometry();
      if (!(geometry instanceof LineString)) {
        setError("OpenLayers no produjo una línea de corte válida.");
        stopDrawing(true);
        return;
      }
      const update = () => {
        const liveDraw = drawRef.current;
        if (!liveDraw || liveDraw !== draw) return;
        const currentLine = lineAsWgs84(geometry, map.getView().getProjection());
        const coordinates = currentLine.coordinates;
        const fixedCoordinates = coordinates.slice(0, -1);
        const fixedLine: SplitLineString = { type: "LineString", coordinates: fixedCoordinates };
        drawingVertexCountRef.current = fixedCoordinates.length;
        setDrawingVertexCount(fixedCoordinates.length);
        setCanUndoVertex(fixedCoordinates.length >= 2);
        const incompleteError = validateSplitLineString(currentLine, {
          allowIncomplete: true,
          maximumVertices: remainingVertices + 1,
        });
        if (incompleteError) {
          setError(incompleteError);
          stopDrawing(true);
          return;
        }
        setCanFinish(validateSplitLineString(fixedLine, { maximumVertices: remainingVertices }) === null);
      };
      geometryKeyRef.current = geometry.on("change", update);
      update();
    };

    const onEnd = ({ feature }: { feature: Feature<Geometry> }) => {
      const geometry = feature.getGeometry();
      const currentMap = mapRef.current;
      const line = geometry instanceof LineString && currentMap
        ? lineAsWgs84(geometry, currentMap.getView().getProjection())
        : null;
      const currentBudget = splitCutBudget(cutsRef.current);
      const validation = line
        ? validateSplitLineString(line, {
          maximumVertices: Math.min(remainingVertices, MAX_SPLIT_CUT_VERTICES - currentBudget.vertexCount),
        })
        : "No se pudo completar una línea de corte.";
      const total = (line?.coordinates.length ?? 0) + currentBudget.vertexCount;
      const overLimit = cutsRef.current.length >= MAX_SPLIT_CUT_LINES || total > MAX_SPLIT_CUT_VERTICES;

      finishCleanup();
      if (!line || validation || overLimit || !geometry) {
        setError(validation ?? `Los cortes superan los límites de ${MAX_SPLIT_CUT_LINES} líneas o ${MAX_SPLIT_CUT_VERTICES.toLocaleString("es-ES")} vértices.`);
        return;
      }

      nextCutIdRef.current += 1;
      const id = `temporary-cut-${nextCutIdRef.current}`;
      const name = `Corte ${nextCutIdRef.current}`;
      const completed = { id, name, geometry: line };
      const rendered = new Feature<Geometry>(geometry.clone());
      rendered.setId(id);
      rendered.set("name", name);
      cutSource.addFeature(rendered);
      invalidateResult();
      publishCuts([...cutsRef.current, completed]);
      cutRevisionRef.current += 1;
      const lineLimitReached = cutsRef.current.length >= MAX_SPLIT_CUT_LINES;
      const vertexLimitReached = total >= MAX_SPLIT_CUT_VERTICES;
      setNotice(lineLimitReached || vertexLimitReached
        ? `${name} añadido; se alcanzó el límite de ${lineLimitReached ? MAX_SPLIT_CUT_LINES : MAX_SPLIT_CUT_VERTICES.toLocaleString("es-ES")} ${lineLimitReached ? "cortes" : "vértices"}.`
        : `${name} añadido.`);
      setError("");
    };

    const onAbort = () => {
      if (drawRef.current !== draw) return;
      finishCleanup();
    };

    function finishCleanup() {
      if (geometryKeyRef.current) unByKey(geometryKeyRef.current);
      geometryKeyRef.current = null;
      if (drawKeysRef.current.length) unByKey(drawKeysRef.current);
      drawKeysRef.current = [];
      if (drawRef.current === draw) drawRef.current = null;
      map?.removeInteraction(draw);
      drawingVertexCountRef.current = 0;
      setIsDrawing(false);
      setDrawingVertexCount(0);
      setCanFinish(false);
      setCanUndoVertex(false);
    }

    drawKeysRef.current = [draw.on("drawstart", onStart), draw.on("drawend", onEnd), draw.on("drawabort", onAbort)];
    return true;
  }, [cutSource, invalidateResult, invalidateSelectedSource, publishCuts]);

  const cancelDrawing = useCallback(() => {
    if (!drawRef.current) return;
    stopDrawing(true);
    setNotice("Dibujo cancelado; se conservaron los cortes completados.");
    setError("");
  }, [stopDrawing]);

  const finishDrawing = useCallback(() => {
    if (!drawRef.current || !canFinish) return false;
    drawRef.current.finishDrawing();
    return true;
  }, [canFinish]);

  const undoLastVertex = useCallback(() => {
    if (!drawRef.current || !canUndoVertex) return false;
    drawRef.current.removeLastPoint();
    return true;
  }, [canUndoVertex]);

  const removeCut = useCallback((id: string) => {
    const feature = cutSource.getFeatureById(id);
    if (feature) cutSource.removeFeature(feature);
    const next = cutsRef.current.filter((cut) => cut.id !== id);
    if (next.length === cutsRef.current.length) return false;
    invalidateResult();
    publishCuts(next);
    cutRevisionRef.current += 1;
    setNotice("Corte eliminado.");
    setError("");
    return true;
  }, [cutSource, invalidateResult, publishCuts]);

  const clearCuts = useCallback(() => {
    stopDrawingRef.current(true);
    clearCompletedCuts();
    setNotice("Se eliminaron todos los cortes.");
    setError("");
  }, [clearCompletedCuts, invalidateResult]);

  const fitCut = useCallback((id: string) => {
    const map = mapRef.current;
    const feature = cutSource.getFeatureById(id);
    const geometry = feature?.getGeometry();
    if (!map || !geometry) return false;
    map.getView().fit(geometry.getExtent(), { padding: [48, 48, 48, 48], maxZoom: 16, duration: 220 });
    return true;
  }, [cutSource]);

  const getSnapshot = useCallback((): GeometrySplitSnapshot | null => {
    const selected = selectedSourceRef.current;
    if (!isOpenRef.current || !compatibleRef.current || drawRef.current || !selected) return null;
    const current = sourcesRef.current.get(selected.id);
    if (!current || current.geometryRevision !== selected.geometryRevision || current.geometryType !== selected.geometryType) return null;
    const liveCuts = cutsRef.current;
    const identityInput = {
      sourceId: selected.id,
      sourceType: selected.geometryType,
      sourceRevision: selected.geometryRevision,
      projectId: projectIdRef.current,
      contextKey: contextKeyRef.current,
      sessionGeneration,
      cutCollectionRevision: cutRevisionRef.current,
      cuts: liveCuts.map(({ id, geometry }) => ({ id, geometry })),
    };
    return createGeometrySplitSnapshot(current, liveCuts, identityInput);
  }, [sessionGeneration]);

  const isRequestCurrent = useCallback((request: ActiveSplitRequest) => {
    const active = activeRequestRef.current;
    return active === request
      && splitRequestCanPublish(request, active, request.controller.signal.aborted, getSnapshot()?.key ?? null);
  }, [getSnapshot]);

  const calculate = useCallback(async () => {
    if (activeRequestRef.current || confirmingRef.current || requestStatusRef.current === "calculating") return false;
    const snapshot = getSnapshot();
    if (!snapshot) {
      setError("Completa una superficie y al menos un corte antes de calcular.");
      return false;
    }

    invalidateResult();
    const controller = new AbortController();
    const request: ActiveSplitRequest = {
      token: ++requestTokenRef.current,
      identityKey: snapshot.key,
      snapshot,
      controller,
    };
    activeRequestRef.current = request;
    previewLayer.setVisible(false);
    publishRequestStatus("calculating");
    setNotice("");
    setError("");

    try {
      const response = await protectedFetch("/api/geometry/split", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ geometry: snapshot.geometry, cut_lines: snapshot.cut_lines }),
        signal: controller.signal,
      });
      if (!isRequestCurrent(request)) return false;

      const responseText = await response.text();
      if (!isRequestCurrent(request)) return false;

      if (!response.ok) {
        let body: unknown = null;
        if (new TextEncoder().encode(responseText).byteLength <= 65_536) {
          try { body = JSON.parse(responseText) as unknown; } catch { body = null; }
        }
        throw new Error(validateSplitApiError(response.status, body));
      }

      const rawResult = parseGeometrySplitResponseText(responseText);
      if (!isRequestCurrent(request)) return false;
      const validated = validateGeometrySplitResponse(rawResult, snapshot);
      if (!isRequestCurrent(request)) return false;

      resultRef.current = validated;
      resultIdentityKeyRef.current = request.identityKey;
      setResult(validated);
      if (validated.status === "no_split") {
        previewSource.clear(true);
        previewLayer.setVisible(false);
        setPieceBaseName("");
        setHighlightedPieceIndex(null);
        publishRequestStatus("no_split");
        setNotice(validated.warnings[0] ?? "Las líneas de corte no dividen la superficie.");
        return true;
      }

      const previewFeatures = validated.pieces.map((piece) => {
        const feature = new Feature<Geometry>({ geometry: piece.projectedGeometry.clone() });
        feature.setId(`split-preview-${piece.pieceIndex}`);
        feature.set("pieceIndex", piece.pieceIndex);
        feature.setStyle((candidate) => candidate instanceof Feature ? stylesForSplitPiece(candidate) : []);
        return feature;
      });
      if (!isRequestCurrent(request)) return false;
      previewSource.clear(true);
      previewSource.addFeatures(previewFeatures);
      previewLayer.setVisible(true);
      setPieceBaseName(selectedSourceRef.current?.name ?? "Área dividida");
      setHighlightedPieceIndex(null);
      publishRequestStatus("preview");
      setNotice(validated.warnings.length ? "Vista previa disponible; revisa las advertencias." : "Vista previa disponible.");
      return true;
    } catch (requestError) {
      if (!isRequestCurrent(request)) return false;
      const message = requestError instanceof Error
        ? requestError.message
        : "No se pudo contactar con el servicio de división.";
      setError(message || "No se pudo contactar con el servicio de división.");
      setNotice("");
      publishRequestStatus("error");
      return false;
    } finally {
      if (activeRequestRef.current === request) activeRequestRef.current = null;
    }
  }, [getSnapshot, invalidateResult, isRequestCurrent, previewLayer, previewSource, publishRequestStatus]);

  const cancelCalculation = useCallback(() => {
    const request = activeRequestRef.current;
    if (!request) return false;
    requestTokenRef.current += 1;
    request.controller.abort();
    activeRequestRef.current = null;
    previewSource.clear(true);
    resultRef.current = null;
    resultIdentityKeyRef.current = null;
    setResult(null);
    setPieceBaseName("");
    setHighlightedPieceIndex(null);
    previewLayer.setVisible(false);
    publishRequestStatus("idle");
    setNotice("Cálculo cancelado; se conservaron la superficie y los cortes.");
    setError("");
    return true;
  }, [previewLayer, previewSource, publishRequestStatus]);

  const discardPreview = useCallback(() => {
    if (requestStatusRef.current === "calculating" || confirmingRef.current) return false;
    invalidateResult();
    setNotice("Vista previa descartada; se conservaron la superficie y los cortes.");
    setError("");
    return true;
  }, [invalidateResult]);

  const setCutsVisible = useCallback((visible: boolean) => {
    showCutsRef.current = visible;
    setShowCuts(visible);
    layer.setVisible(isOpenRef.current && compatibleRef.current && visible);
  }, [layer]);

  const fitPreviewPiece = useCallback((pieceIndex: number) => {
    const map = mapRef.current;
    const feature = previewSource.getFeatureById(`split-preview-${pieceIndex}`);
    const geometry = feature?.getGeometry();
    if (!map || !geometry || requestStatusRef.current !== "preview") return false;
    previewSource.getFeatures().forEach((candidate) => {
      const wasHighlighted = candidate.get("highlighted") === true;
      const isTarget = candidate === feature;
      if (wasHighlighted !== isTarget) {
        candidate.set("highlighted", isTarget);
        candidate.changed();
      }
    });
    setHighlightedPieceIndex(pieceIndex);
    map.getView().fit(geometry.getExtent(), { padding: [64, 64, 64, 64], maxZoom: 17, duration: 240 });
    return true;
  }, [previewSource]);

  const confirmPreview = useCallback((
    insertBatch: (items: Array<{ name: string; geometry: GeoJSONSurfaceGeometry }>) => string[] | null,
  ) => {
    if (confirmingRef.current || requestStatusRef.current !== "preview") return { ok: false as const, ids: [] as string[] };
    const snapshot = getSnapshot();
    const validated = resultRef.current;
    if (!snapshot || resultIdentityKeyRef.current !== snapshot.key
      || !validated || validated.status !== "success" || validated.pieces.length < 1) {
      setError("La vista previa cambió; vuelve a calcular antes de añadir las áreas.");
      return { ok: false as const, ids: [] as string[] };
    }
    const names = createSplitPieceNames(pieceBaseName, validated.pieceCount);
    if (!names) {
      setError("El nombre base está vacío o es demasiado largo para los nombres de las piezas.");
      return { ok: false as const, ids: [] as string[] };
    }
    if (getSnapshot()?.key !== snapshot.key || resultRef.current !== validated || requestStatusRef.current !== "preview") {
      setError("La superficie o los cortes cambiaron; vuelve a calcular antes de añadir las áreas.");
      return { ok: false as const, ids: [] as string[] };
    }

    confirmingRef.current = true;
    try {
      const items = validated.pieces.map((piece, index) => ({ name: names[index], geometry: piece.geometry }));
      const ids = insertBatch(items);
      if (!ids || ids.length !== validated.pieceCount) {
        setError("No se pudieron añadir todas las áreas. La vista previa se conserva para reintentar.");
        return { ok: false as const, ids: [] as string[] };
      }
      closeRef.current();
      return { ok: true as const, ids };
    } catch {
      setError("No se pudieron añadir las áreas. La vista previa se conserva para reintentar.");
      return { ok: false as const, ids: [] as string[] };
    } finally {
      confirmingRef.current = false;
    }
  }, [getSnapshot, pieceBaseName]);

  const currentSource = selectedSource && sourcesRef.current.get(selectedSource.id);
  const sourceIsCurrent = Boolean(currentSource
    && currentSource.geometryType === selectedSource?.geometryType
    && currentSource.geometryRevision === selectedSource?.geometryRevision);
  const canPrepareSnapshot = Boolean(isOpen && compatibleRef.current && !isDrawing && sourceIsCurrent && cuts.length > 0);
  const budget = splitCutBudget(cuts);

  return {
    layer,
    previewLayer,
    cuts,
    selectedSource: sourceIsCurrent ? currentSource ?? selectedSource : null,
    isOpen,
    isDrawing,
    drawingVertexCount,
    canFinish,
    canUndoVertex,
    notice,
    error,
    requestStatus,
    result,
    pieceBaseName,
    setPieceBaseName,
    highlightedPieceIndex,
    showCuts,
    budget,
    canStartDrawing: isOpen && sourceIsCurrent && splitCutStartError(cuts) === null && !isDrawing && requestStatus !== "calculating",
    canPrepareSnapshot,
    canCalculate: canPrepareSnapshot && requestStatus !== "calculating",
    isCalculating: requestStatus === "calculating",
    sessionGeneration,
    connectMap,
    syncWorkspace,
    open,
    close,
    selectSource,
    startDrawing,
    cancelDrawing,
    finishDrawing,
    undoLastVertex,
    removeCut,
    clearCuts,
    fitCut,
    fitPreviewPiece,
    getSnapshot,
    calculate,
    cancelCalculation,
    discardPreview,
    setCutsVisible,
    confirmPreview,
  };
}
