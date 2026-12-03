import { protectedFetch } from "../auth/protectedFetch.ts";
import { useCallback, useRef, useState } from "react";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Polygon from "ol/geom/Polygon.js";
import GeoJSON from "ol/format/GeoJSON.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import { Fill, Stroke, Style } from "ol/style.js";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import { getGeometryInfo, type GeometryInfo } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType, type GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import {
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
  processingCrs?: string;
  warnings: string[];
  message?: string;
};

type GeometryOverlayResponse = {
  operation?: GeometryOverlayOperation;
  geometry?: GeoJSONSurfaceGeometry | null;
  result_geometry_type?: string | null;
  result_status?: "success" | "empty";
  processing_crs?: string;
  warnings?: string[];
};

type GeometryOverlayError = {
  detail?: string | { msg?: string }[] | { message?: string };
};

type GeometryOperationAreaRef = {
  geometryType: DrawnElement["geometryType"];
  geometryRevision: number;
  geoJsonGeometry?: GeoJSONSurfaceGeometry;
};

const MAX_OPERATION_AREAS = 20;
const geoJsonFormat = new GeoJSON();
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

function hasSurface(element: DrawnElement | GeometryOperationAreaRef | undefined): element is {
  geometryType: DrawnElement["geometryType"];
  geometryRevision: number;
  geoJsonGeometry: GeoJSONSurfaceGeometry;
} {
  return Boolean(element?.geoJsonGeometry && isSurfaceGeometryType(element.geometryType));
}

function currentAreaRevisions(areas: Map<string, GeometryOperationAreaRef>): Map<string, number> {
  return new Map([...areas.entries()]
    .filter(([, area]) => isSurfaceGeometryType(area.geometryType) && area.geoJsonGeometry)
    .map(([id, area]) => [id, area.geometryRevision]));
}

function selectionIsCurrent(
  identity: GeometryOperationIdentity,
  contextKey: string,
  areas: Map<string, GeometryOperationAreaRef>,
): boolean {
  if (identity.contextKey !== contextKey || identity.areaIds.length < 2 || identity.areaIds.length > MAX_OPERATION_AREAS) return false;
  if (new Set(identity.areaIds).size !== identity.areaIds.length) return false;
  return identity.areaIds.every((id, index) => {
    const area = areas.get(id);
    return Boolean(area && hasSurface(area) && area.geometryRevision === identity.areaGeometryRevisions[index]);
  });
}

export function useGeometryOperations() {
  const [previewSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [previewLayer] = useState(() => new VectorLayer({ source: previewSource, style: operationPreviewStyle, zIndex: 21 }));
  const [preview, setPreview] = useState<GeometryOperationPreview | null>(null);
  const previewRef = useRef(preview);
  const currentAreasRef = useRef(new Map<string, GeometryOperationAreaRef>());
  const currentContextRef = useRef("");
  const activeControllerRef = useRef<AbortController | null>(null);
  const requestTokenRef = useRef(0);
  previewRef.current = preview;

  const publish = useCallback((next: GeometryOperationPreview | null) => {
    previewRef.current = next;
    setPreview(next);
  }, []);

  const clearPreview = useCallback(() => {
    requestTokenRef.current += 1;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    previewSource.clear(true);
    publish(null);
  }, [previewSource, publish]);

  const syncAreas = useCallback((elements: DrawnElement[], contextKey: string) => {
    if (currentContextRef.current !== contextKey) {
      currentContextRef.current = contextKey;
      clearPreview();
    }
    currentAreasRef.current = new Map(elements.map((element) => [element.id, {
      geometryType: element.geometryType,
      geometryRevision: element.geometryRevision,
      geoJsonGeometry: element.geoJsonGeometry && isSurfaceGeometryType(element.geometryType)
        ? element.geoJsonGeometry : undefined,
    }]));

    const current = previewRef.current;
    if (!current || (current.status !== "loading" && current.status !== "preview")) return;
    if (selectionIsCurrent(current, contextKey, currentAreasRef.current)) return;

    requestTokenRef.current += 1;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    previewSource.clear(true);
    publish({
      ...current,
      status: "error",
      geometry: undefined,
      geometryInfo: undefined,
      message: current.contextKey !== contextKey
        ? "Cambió el espacio de trabajo. Genera una vista previa nueva."
        : "Un área original cambió o se eliminó. Genera una vista previa nueva.",
    });
  }, [clearPreview, previewSource, publish]);

  const generatePreview = useCallback(async (
    operation: GeometryOverlayOperation,
    areaIds: string[],
    contextKey: string,
  ) => {
    const uniqueIds = [...new Set(areaIds)];
    if (
      currentContextRef.current !== contextKey
      || !geometryOperationSelectionIsValid(operation, areaIds)
      || uniqueIds.some((id) => !hasSurface(currentAreasRef.current.get(id)))
    ) {
      previewSource.clear(true);
      publish({
        status: "error",
        operation,
        areaIds: [...areaIds],
        areaGeometryRevisions: areaIds.map((id) => currentAreasRef.current.get(id)?.geometryRevision ?? -1),
        contextKey,
        warnings: [],
        message: operation === "symmetric_difference"
          ? "La diferencia simétrica necesita exactamente dos áreas disponibles."
          : "Selecciona al menos dos áreas disponibles y distintas.",
      });
      return;
    }

    const selectedAreas = uniqueIds.map((id) => currentAreasRef.current.get(id)!);
    const identity: GeometryOperationIdentity = {
      operation,
      areaIds: [...uniqueIds],
      areaGeometryRevisions: selectedAreas.map((area) => area.geometryRevision),
      contextKey,
    };
    if (!selectionIsCurrent(identity, currentContextRef.current, currentAreasRef.current)) {
      previewSource.clear(true);
      publish({ status: "error", ...identity, warnings: [], message: "Una de las áreas cambió. Selecciónala de nuevo antes de calcular." });
      return;
    }

    activeControllerRef.current?.abort();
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
      const response = await protectedFetch("/api/geometry/overlay/multiple", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          operation,
          geometries: selectedAreas.map((area) => area.geoJsonGeometry),
        }),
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
      const resultState = geometryOperationResultState(result.result_status, result.geometry, result.result_geometry_type);
      if (resultState === "empty") {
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

      if (!requestIsCurrent()) return;
      previewSource.addFeature(new Feature<Geometry>({ geometry: projectedGeometry }));
      publish({
        status: "preview",
        ...identity,
        geometry: result.geometry,
        geometryInfo,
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
  }, [previewSource, publish]);

  const getConfirmableResult = useCallback((
    operation: GeometryOverlayOperation,
    areaIds: string[],
    contextKey: string,
  ): GeoJSONSurfaceGeometry | null => {
    const current = previewRef.current;
    const expected: GeometryOperationIdentity = {
      operation,
      areaIds: [...areaIds],
      areaGeometryRevisions: areaIds.map((id) => currentAreasRef.current.get(id)?.geometryRevision ?? -1),
      contextKey,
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

  return { previewLayer, preview, syncAreas, generatePreview, getConfirmableResult, clearPreview };
}
