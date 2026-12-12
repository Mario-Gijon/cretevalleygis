import { protectedFetch } from "../auth/protectedFetch.ts";
import { useCallback, useRef, useState } from "react";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Polygon from "ol/geom/Polygon.js";
import GeoJSON from "ol/format/GeoJSON.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import CircleStyle from "ol/style/Circle.js";
import { Fill, Stroke, Style } from "ol/style.js";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import { getGeometryInfo, type GeometryInfo } from "@/lib/geometry-metrics";
import { invalidateGeometryOperationRequest } from "@/lib/geometry-operation-request";
import {
  isSurfaceGeometryType,
  type DrawingGeometryType,
  type GeoJSONDrawingGeometry,
  type GeoJSONSurfaceGeometry,
} from "@/lib/geometry-types";
import {
  geometryOperationInputIsSupported,
  geometryOperationRequestIsCurrent,
  geometryOperationResultState,
  geometryOperationSelectionIsValid,
  type GeometryOperationIdentity,
  type GeometryOperationName,
} from "@/lib/geometry-operation-selection";

export type GeometryOverlayOperation = GeometryOperationName;
export type GeometryOperationPreviewStatus = "loading" | "preview" | "empty" | "error";

export type GeometryOperationPreview = GeometryOperationIdentity & {
  status: GeometryOperationPreviewStatus;
  geometry?: GeoJSONSurfaceGeometry;
  geometryInfo?: Extract<GeometryInfo, { kind: "Area" }>;
  inputGeometryInfo?: Extract<GeometryInfo, { kind: "Area" }>;
  inputVertexCount?: number;
  resultVertexCount?: number;
  toleranceM?: number;
  processingCrs?: string;
  warnings: string[];
  message?: string;
};

type GeometryOverlayResponse = {
  operation?: GeometryOverlayOperation;
  geometry?: GeoJSONSurfaceGeometry | null;
  result_geometry_type?: string | null;
  result_status?: "success" | "empty";
  result_vertex_count?: number;
  input_vertex_count?: number;
  tolerance_m?: number;
  processing_crs?: string;
  warnings?: string[];
};

type GeometryOverlayError = {
  detail?: string | { msg?: string }[] | { message?: string };
};

type GeometryOperationInputRef = {
  geometryType: DrawingGeometryType;
  geometryRevision: number;
  geometry?: GeoJSONDrawingGeometry;
};

const geoJsonFormat = new GeoJSON();
const operationInputPreviewStyle = new Style({
  fill: new Fill({ color: "rgba(19, 129, 166, 0.13)" }),
  stroke: new Stroke({ color: "#087da6", width: 3 }),
  image: new CircleStyle({
    radius: 5,
    fill: new Fill({ color: "#1381a6" }),
    stroke: new Stroke({ color: "#ffffff", width: 1.5 }),
  }),
});
const operationPreviewStyle = new Style({
  fill: new Fill({ color: "rgba(194, 232, 18, 0.22)" }),
  stroke: new Stroke({ color: "#05294C", width: 3, lineDash: [9, 6] }),
});

function responseMessage(body: GeometryOverlayError | null, fallback: string): string {
  const detail = body?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((item) => item.msg ?? "").filter(Boolean).join(" ") || fallback;
  return detail?.message || fallback;
}

async function parseResponse(response: Response): Promise<GeometryOverlayResponse | GeometryOverlayError | null> {
  try {
    return await response.json() as GeometryOverlayResponse | GeometryOverlayError;
  } catch {
    return null;
  }
}

function hasGeometry(element: GeometryOperationInputRef | undefined): element is GeometryOperationInputRef & {
  geometry: GeoJSONDrawingGeometry;
} {
  return Boolean(element?.geometry && element.geometry.type === element.geometryType);
}

function hasSurface(element: GeometryOperationInputRef | undefined): element is GeometryOperationInputRef & {
  geometryRevision: number;
  geometryType: "Polygon" | "MultiPolygon";
  geometry: GeoJSONSurfaceGeometry;
} {
  return Boolean(hasGeometry(element) && isSurfaceGeometryType(element.geometryType));
}

function geometryForElement(element: DrawnElement): GeoJSONDrawingGeometry | undefined {
  switch (element.geometryType) {
    case "Point": return element.geoJsonPoint?.type === "Point" ? element.geoJsonPoint : undefined;
    case "LineString": return element.geoJsonLineString?.type === "LineString" ? element.geoJsonLineString : undefined;
    case "Polygon": return element.geoJsonGeometry?.type === "Polygon" ? element.geoJsonGeometry : undefined;
    case "MultiPolygon": return element.geoJsonGeometry?.type === "MultiPolygon" ? element.geoJsonGeometry : undefined;
  }
}

function currentAreaRevisions(areas: Map<string, GeometryOperationInputRef>): Map<string, number> {
  return new Map([...areas.entries()]
    .filter(([, area]) => hasGeometry(area))
    .map(([id, area]) => [id, area.geometryRevision]));
}

function selectionIsCurrent(
  identity: GeometryOperationIdentity,
  contextKey: string,
  areas: Map<string, GeometryOperationInputRef>,
): boolean {
  if (
    identity.contextKey !== contextKey
    || !geometryOperationSelectionIsValid(identity.operation, identity.areaIds)
    || identity.areaGeometryTypes.length !== identity.areaIds.length
    || identity.areaGeometryRevisions.length !== identity.areaIds.length
  ) return false;
  if (new Set(identity.areaIds).size !== identity.areaIds.length) return false;
  return identity.areaIds.every((id, index) => {
    const area = areas.get(id);
    return Boolean(area && hasGeometry(area)
      && geometryOperationInputIsSupported(identity.operation, area.geometryType)
      && area.geometryType === identity.areaGeometryTypes[index]
      && area.geometryRevision === identity.areaGeometryRevisions[index]
      && area.geometry.type === identity.areaGeometryTypes[index]
      && (identity.operation === "convex_hull" || hasSurface(area)));
  });
}

export function useGeometryOperations() {
  const [inputPreviewSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [inputPreviewLayer] = useState(() => new VectorLayer({ source: inputPreviewSource, style: operationInputPreviewStyle, zIndex: 20 }));
  const [previewSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [previewLayer] = useState(() => new VectorLayer({ source: previewSource, style: operationPreviewStyle, zIndex: 21 }));
  const [preview, setPreview] = useState<GeometryOperationPreview | null>(null);
  const previewRef = useRef(preview);
  const currentAreasRef = useRef(new Map<string, GeometryOperationInputRef>());
  const currentContextRef = useRef("");
  const activeControllerRef = useRef<AbortController | null>(null);
  const requestTokenRef = useRef(0);
  previewRef.current = preview;

  const publish = useCallback((next: GeometryOperationPreview | null) => {
    previewRef.current = next;
    setPreview(next);
  }, []);

  const clearPreview = useCallback(() => {
    invalidateGeometryOperationRequest(requestTokenRef, activeControllerRef);
    inputPreviewSource.clear(true);
    previewSource.clear(true);
    publish(null);
  }, [inputPreviewSource, previewSource, publish]);

  const syncAreas = useCallback((elements: DrawnElement[], contextKey: string) => {
    if (currentContextRef.current !== contextKey) {
      currentContextRef.current = contextKey;
      clearPreview();
    }
    currentAreasRef.current = new Map(elements.map((element) => [element.id, {
      geometryType: element.geometryType,
      geometryRevision: element.geometryRevision,
      geometry: geometryForElement(element),
    }]));

    const current = previewRef.current;
    if (!current || (current.status !== "loading" && current.status !== "preview")) return;
    if (selectionIsCurrent(current, contextKey, currentAreasRef.current)) return;

    invalidateGeometryOperationRequest(requestTokenRef, activeControllerRef);
    previewSource.clear(true);
    publish({
      ...current,
      status: "error",
      geometry: undefined,
      geometryInfo: undefined,
      message: current.contextKey !== contextKey
        ? "Cambió el espacio de trabajo. Genera una vista previa nueva."
        : "Un elemento original cambió o se eliminó. Genera una vista previa nueva.",
    });
  }, [clearPreview, inputPreviewSource, previewSource, publish]);

  const generatePreview = useCallback(async (
    operation: GeometryOverlayOperation,
    areaIds: string[],
    contextKey: string,
    toleranceM?: number,
  ) => {
    const uniqueIds = [...new Set(areaIds)];
    const selectedAreas = uniqueIds.map((id) => currentAreasRef.current.get(id));
    if (
      currentContextRef.current !== contextKey
      || !geometryOperationSelectionIsValid(operation, areaIds)
      || selectedAreas.some((area) => !hasGeometry(area)
        || !geometryOperationInputIsSupported(operation, area.geometryType)
        || (operation !== "convex_hull" && !hasSurface(area)))
      || (operation === "simplify" && (!Number.isFinite(toleranceM) || (toleranceM ?? 0) <= 0 || (toleranceM ?? Infinity) > 50_000))
    ) {
      invalidateGeometryOperationRequest(requestTokenRef, activeControllerRef);
      inputPreviewSource.clear(true);
      previewSource.clear(true);
      const currentInputs = areaIds.map((id) => currentAreasRef.current.get(id));
      publish({
        status: "error",
        operation,
        areaIds: [...areaIds],
        areaGeometryRevisions: currentInputs.map((area) => area?.geometryRevision ?? -1),
        areaGeometryTypes: currentInputs.map((area) => area?.geometryType ?? "Point"),
        contextKey,
        warnings: [],
        message: operation === "convex_hull"
          ? "Selecciona entre 1 y 20 geometrías disponibles para calcular la envolvente convexa."
          : operation === "simplify"
          ? "Selecciona exactamente una superficie y una tolerancia válida para simplificarla."
          : operation === "symmetric_difference"
          ? "La diferencia simétrica necesita exactamente dos áreas disponibles."
          : "Selecciona al menos dos áreas disponibles y distintas.",
      });
      return;
    }

    const validAreas = selectedAreas as GeometryOperationInputRef[];
    const identity: GeometryOperationIdentity = {
      operation,
      areaIds: [...uniqueIds],
      areaGeometryRevisions: validAreas.map((area) => area.geometryRevision),
      areaGeometryTypes: validAreas.map((area) => area.geometryType),
      contextKey,
      ...(operation === "simplify" ? { toleranceM } : {}),
    };
    if (!selectionIsCurrent(identity, currentContextRef.current, currentAreasRef.current)) {
      invalidateGeometryOperationRequest(requestTokenRef, activeControllerRef);
      inputPreviewSource.clear(true);
      previewSource.clear(true);
      publish({ status: "error", ...identity, warnings: [], message: "Uno de los elementos cambió. Selecciónalo de nuevo antes de calcular." });
      return;
    }

    activeControllerRef.current?.abort();
    inputPreviewSource.clear(true);
    previewSource.clear(true);
    const controller = new AbortController();
    activeControllerRef.current = controller;
    const token = ++requestTokenRef.current;
    const requestIsCurrent = () => requestTokenRef.current === token
      && !controller.signal.aborted
      && currentContextRef.current === contextKey
      && selectionIsCurrent(identity, contextKey, currentAreasRef.current)
      && geometryOperationRequestIsCurrent(
        token,
        requestTokenRef.current,
        controller.signal.aborted,
        identity,
        identity,
        currentAreaRevisions(currentAreasRef.current),
      );
    publish({ status: "loading", ...identity, warnings: [] });

    try {
      const geometries = validAreas.map((area) => area.geometry!);
      const path = operation === "convex_hull"
        ? "/api/geometry/convex-hull"
        : operation === "simplify"
          ? "/api/geometry/simplify"
          : "/api/geometry/overlay/multiple";
      const requestBody = operation === "convex_hull"
        ? { geometries }
        : operation === "simplify"
          ? { geometry: geometries[0], tolerance_m: toleranceM }
          : { operation, geometries };
      const response = await protectedFetch(path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      const body = await parseResponse(response);
      if (!requestIsCurrent()) return;
      if (!response.ok || !body) {
        publish({
          status: "error",
          ...identity,
          warnings: [],
          message: responseMessage(body as GeometryOverlayError | null, "No se pudo calcular la operación geométrica."),
        });
        return;
      }

      const result = body as GeometryOverlayResponse;
      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      if (result.operation !== operation) {
        publish({ status: "error", ...identity, warnings, message: "El backend devolvió otra operación. Inténtalo de nuevo." });
        return;
      }
      if (operation === "simplify" && result.tolerance_m !== toleranceM) {
        publish({ status: "error", ...identity, warnings, message: "El backend devolvió otra tolerancia. Genera una vista previa nueva." });
        return;
      }
      const resultState = geometryOperationResultState(result.result_status, result.geometry, result.result_geometry_type);
      if (resultState === "empty") {
        inputPreviewSource.clear(true);
        previewSource.clear(true);
        publish({
          status: "empty",
          ...identity,
          processingCrs: result.processing_crs,
          warnings,
          message: warnings[0] ?? "La operación no produce una superficie con área.",
        });
        return;
      }
      if (
        resultState !== "success"
        || !result.geometry
        || !isSurfaceGeometryType(result.geometry.type)
        || (operation === "convex_hull" && result.geometry.type !== "Polygon")
        || result.result_geometry_type !== result.geometry.type
      ) {
        publish({
          status: "error",
          ...identity,
          processingCrs: result.processing_crs,
          warnings,
          message: "El backend devolvió una geometría vacía o no compatible.",
        });
        return;
      }

      const projectedGeometry = geoJsonFormat.readGeometry(result.geometry, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      });
      if (
        (!(projectedGeometry instanceof Polygon) && !(projectedGeometry instanceof MultiPolygon))
        || projectedGeometry.getType() !== result.geometry.type
        || projectedGeometry.getCoordinates().length === 0
      ) {
        publish({
          status: "error",
          ...identity,
          processingCrs: result.processing_crs,
          warnings,
          message: "No se puede representar la superficie devuelta por el backend.",
        });
        return;
      }

      const geometryInfo = getGeometryInfo(projectedGeometry, "EPSG:3857");
      if (!geometryInfo || geometryInfo.kind !== "Area" || !Number.isFinite(geometryInfo.area) || geometryInfo.area <= 0) {
        publish({
          status: "error",
          ...identity,
          processingCrs: result.processing_crs,
          warnings,
          message: "La operación no produjo una superficie válida.",
        });
        return;
      }
      if (operation === "convex_hull"
        && (!Number.isInteger(result.result_vertex_count) || (result.result_vertex_count ?? 0) < 4)) {
        publish({
          status: "error",
          ...identity,
          processingCrs: result.processing_crs,
          warnings,
          message: "El backend no devolvió el recuento válido de vértices de la envolvente.",
        });
        return;
      }
      if (operation === "simplify" && (
        !Number.isInteger(result.input_vertex_count)
        || !Number.isInteger(result.result_vertex_count)
        || (result.input_vertex_count ?? 0) < 1
        || (result.result_vertex_count ?? 0) < 1
        || (result.result_vertex_count ?? Infinity) > (result.input_vertex_count ?? 0)
      )) {
        publish({ status: "error", ...identity, processingCrs: result.processing_crs, warnings, message: "El backend no devolvió recuentos válidos de vértices." });
        return;
      }

      let inputGeometryInfo: Extract<GeometryInfo, { kind: "Area" }> | undefined;
      if (operation === "simplify") {
        const inputProjectedGeometry = geoJsonFormat.readGeometry(geometries[0], {
          dataProjection: "EPSG:4326",
          featureProjection: "EPSG:3857",
        });
        if (!inputProjectedGeometry) {
          publish({ status: "error", ...identity, processingCrs: result.processing_crs, warnings, message: "No se pudo representar la geometría original." });
          return;
        }
        const info = getGeometryInfo(inputProjectedGeometry, "EPSG:3857");
        if (!info || info.kind !== "Area" || !Number.isFinite(info.area) || info.area <= 0) {
          publish({ status: "error", ...identity, processingCrs: result.processing_crs, warnings, message: "No se pudieron medir la superficie original." });
          return;
        }
        inputGeometryInfo = info;
      }

      if (!requestIsCurrent()) return;
      const inputFeatures = validAreas.flatMap((area) => {
        const geometry = geoJsonFormat.readGeometry(area.geometry!, {
          dataProjection: "EPSG:4326",
          featureProjection: "EPSG:3857",
        });
        return geometry ? [new Feature<Geometry>({ geometry })] : [];
      });
      if (inputFeatures.length !== validAreas.length) {
        publish({ status: "error", ...identity, processingCrs: result.processing_crs, warnings, message: "No se pudieron representar todas las áreas de entrada." });
        return;
      }
      inputPreviewSource.addFeatures(inputFeatures);
      previewSource.addFeature(new Feature<Geometry>({ geometry: projectedGeometry }));
      publish({
        status: "preview",
        ...identity,
        geometry: result.geometry,
        geometryInfo,
        inputGeometryInfo,
        inputVertexCount: result.input_vertex_count,
        resultVertexCount: result.result_vertex_count,
        toleranceM: result.tolerance_m,
        processingCrs: result.processing_crs,
        warnings,
      });
    } catch (error) {
      if (controller.signal.aborted || !requestIsCurrent()) return;
      publish({
        status: "error",
        ...identity,
        warnings: [],
        message: error instanceof Error && error.name === "AbortError"
          ? "La solicitud se canceló."
          : "No se pudo conectar con el servicio de operaciones geométricas.",
      });
    } finally {
      if (requestTokenRef.current === token) activeControllerRef.current = null;
    }
  }, [inputPreviewSource, previewSource, publish]);

  const getConfirmableResult = useCallback((
    operation: GeometryOverlayOperation,
    areaIds: string[],
    contextKey: string,
    toleranceM?: number,
  ): GeoJSONSurfaceGeometry | null => {
    const current = previewRef.current;
    const expected: GeometryOperationIdentity = {
      operation,
      areaIds: [...areaIds],
      areaGeometryRevisions: areaIds.map((id) => currentAreasRef.current.get(id)?.geometryRevision ?? -1),
      areaGeometryTypes: areaIds.map((id) => currentAreasRef.current.get(id)?.geometryType ?? "Point"),
      contextKey,
      ...(operation === "simplify" ? { toleranceM } : {}),
    };
    if (
      current?.status !== "preview"
      || !current.geometry
      || !geometryOperationRequestIsCurrent(
        requestTokenRef.current,
        requestTokenRef.current,
        false,
        current,
        expected,
        currentAreaRevisions(currentAreasRef.current),
      )
      || !selectionIsCurrent(current, contextKey, currentAreasRef.current)
    ) return null;
    return current.geometry;
  }, []);

  return { inputPreviewLayer, previewLayer, preview, syncAreas, generatePreview, getConfirmableResult, clearPreview };
}
