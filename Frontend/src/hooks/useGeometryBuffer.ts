import { protectedFetch } from "../auth/protectedFetch.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Polygon from "ol/geom/Polygon.js";
import GeoJSON, { type GeoJSONLineString, type GeoJSONPoint } from "ol/format/GeoJSON.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import { Fill, Stroke, Style } from "ol/style.js";
import type { DrawingGeometry } from "@/hooks/useDrawingTools";
import { getGeometryInfo } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType, type GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import {
  geometryBufferDirectionIsSupported,
  geometryBufferIdentityIsCurrent,
  geometryBufferRequestIsCurrent,
  geometryBufferResultState,
  type BufferDirection,
  type GeometryBufferIdentity,
} from "@/lib/geometry-buffer-state";

export type BufferInputGeometry = GeoJSONPoint | GeoJSONLineString | GeoJSONSurfaceGeometry;

export type GeometryBufferState = GeometryBufferIdentity & {
  status: "loading" | "preview" | "empty" | "error";
  geometry?: GeoJSONSurfaceGeometry;
  resultAreaSquareMeters?: number;
  resultPerimeterMeters?: number;
  resultPolygonCount?: number;
  processingCrs?: string;
  warnings: string[];
  message?: string;
};

export type GeometryBufferElementRef = {
  id: string;
  geometryType: DrawingGeometry;
  geometryRevision: number;
};

type BufferApiResponse = {
  operation?: string;
  result_geometry_type?: string | null;
  result_status?: "success" | "empty";
  direction?: BufferDirection;
  distance_m?: number;
  processing_crs?: string;
  geometry?: GeoJSONSurfaceGeometry | { type: string; coordinates: unknown } | null;
  warnings?: string[];
};

type BufferApiError = {
  detail?: string | { msg?: string; message?: string }[] | { message?: string };
};

const geoJsonFormat = new GeoJSON();
const previewStyle = new Style({
  fill: new Fill({ color: "rgba(194, 232, 18, 0.17)" }),
  stroke: new Stroke({ color: "#b76812", width: 3, lineDash: [10, 7] }),
});

function responseMessage(body: BufferApiError | null, fallback: string): string {
  const detail = body?.detail;
  if (typeof detail === "string") return detail;
  if (Array.isArray(detail)) return detail.map((item) => item.msg ?? "").filter(Boolean).join(" ") || fallback;
  return detail?.message || fallback;
}

async function parseResponse(response: Response): Promise<BufferApiResponse | BufferApiError | null> {
  try {
    return await response.json() as BufferApiResponse | BufferApiError;
  } catch {
    return null;
  }
}

export function useGeometryBuffer() {
  const [previewSource] = useState(() => new VectorSource<Feature<Geometry>>({ wrapX: false }));
  const [previewLayer] = useState(() => new VectorLayer({ source: previewSource, style: previewStyle, zIndex: 20 }));
  const [bufferState, setBufferState] = useState<GeometryBufferState | null>(null);
  const bufferStateRef = useRef(bufferState);
  const currentElementsRef = useRef(new Map<string, { geometryType: DrawingGeometry; geometryRevision: number }>());
  const currentContextKeyRef = useRef("");
  const currentIdentityRef = useRef<GeometryBufferIdentity | null>(null);
  const activeControllerRef = useRef<AbortController | null>(null);
  const requestTokenRef = useRef(0);
  bufferStateRef.current = bufferState;

  const publish = useCallback((state: GeometryBufferState | null) => {
    bufferStateRef.current = state;
    setBufferState(state);
  }, []);

  const clearPreview = useCallback(() => {
    requestTokenRef.current += 1;
    activeControllerRef.current?.abort();
    activeControllerRef.current = null;
    currentIdentityRef.current = null;
    previewSource.clear(true);
    publish(null);
  }, [previewSource, publish]);

  const syncElements = useCallback((elements: GeometryBufferElementRef[], contextKey: string, selectedSourceId: string | null) => {
    const next = new Map(elements.map((element) => [element.id, {
      geometryType: element.geometryType,
      geometryRevision: element.geometryRevision,
    }]));
    currentElementsRef.current = next;
    currentContextKeyRef.current = contextKey;
    const currentState = bufferStateRef.current;
    if (!currentState) return;
    const currentSource = next.get(currentState.sourceId);
    if (currentState.contextKey !== contextKey || currentState.sourceId !== selectedSourceId || !currentSource
      || currentSource.geometryRevision !== currentState.geometryRevision
      || currentSource.geometryType !== currentState.inputGeometryType) clearPreview();
  }, [clearPreview]);

  const generatePreview = useCallback(async (
    sourceId: string,
    geometryRevision: number,
    geometry: BufferInputGeometry,
    direction: BufferDirection,
    distanceMeters: number,
    contextKey: string,
  ) => {
    const identity: GeometryBufferIdentity = {
      sourceId,
      geometryRevision,
      inputGeometryType: geometry.type,
      direction,
      distanceMeters,
      contextKey,
    };
    const getCurrentElementIdentity = () => {
      const current = currentElementsRef.current.get(sourceId);
      return current ? {
        sourceId,
        geometryRevision: current.geometryRevision,
        inputGeometryType: current.geometryType,
      } : null;
    };

    if (!geometryBufferDirectionIsSupported(geometry.type, direction)) {
      clearPreview();
      publish({
        ...identity,
        status: "error",
        warnings: [],
        message: "El buffer interior solo está disponible para Polygon y MultiPolygon.",
      });
      return;
    }
    if (contextKey !== currentContextKeyRef.current
      || !geometryBufferIdentityIsCurrent(identity, identity, getCurrentElementIdentity(), currentContextKeyRef.current)) {
      clearPreview();
      publish({
        ...identity,
        status: "error",
        warnings: [],
        message: "El elemento o el contexto han cambiado. Selecciona de nuevo la geometría antes de calcular.",
      });
      return;
    }

    activeControllerRef.current?.abort();
    previewSource.clear(true);
    const controller = new AbortController();
    activeControllerRef.current = controller;
    currentIdentityRef.current = identity;
    const token = ++requestTokenRef.current;
    const requestIsCurrent = () => geometryBufferRequestIsCurrent(
      token,
      requestTokenRef.current,
      controller.signal.aborted,
      identity,
      currentIdentityRef.current,
      getCurrentElementIdentity(),
      currentContextKeyRef.current,
    );
    publish({ ...identity, status: "loading", warnings: [] });

    try {
      const response = await protectedFetch("/api/geometry/buffer", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ geometry, distance_m: distanceMeters, direction }),
        signal: controller.signal,
      });
      const body = await parseResponse(response);
      if (!requestIsCurrent()) return;
      if (!response.ok || !body) {
        publish({
          ...identity,
          status: "error",
          warnings: [],
          message: responseMessage(body as BufferApiError | null, "No se pudo calcular la zona de influencia."),
        });
        return;
      }

      const result = body as BufferApiResponse;
      const warnings = Array.isArray(result.warnings) ? result.warnings : [];
      const resultState = geometryBufferResultState({
        resultStatus: result.result_status,
        geometry: result.geometry,
        resultGeometryType: result.result_geometry_type,
      });
      if (resultState === "empty") {
        publish({
          ...identity,
          status: "empty",
          processingCrs: result.processing_crs,
          warnings,
          message: warnings[0] ?? "La reducción interior eliminó toda la superficie.",
        });
        return;
      }
      if (resultState !== "success" || !result.geometry || !isSurfaceGeometryType(result.geometry.type)) {
        publish({
          ...identity,
          status: "error",
          processingCrs: result.processing_crs,
          warnings,
          message: "El backend devolvió una geometría vacía o no compatible con la incorporación actual.",
        });
        return;
      }

      // The API payload is validated at runtime above; its generic GeoJSON shape
      // does not preserve the Polygon/MultiPolygon discriminator through json().
      const surfaceGeometry = result.geometry as GeoJSONSurfaceGeometry;
      const projectedGeometry = geoJsonFormat.readGeometry(surfaceGeometry, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      });
      if (!(projectedGeometry instanceof Polygon) && !(projectedGeometry instanceof MultiPolygon)) {
        publish({
          ...identity,
          status: "error",
          processingCrs: result.processing_crs,
          warnings,
          message: "El backend devolvió una geometría de superficie que no se puede mostrar en el mapa.",
        });
        return;
      }
      if (projectedGeometry.getType() !== surfaceGeometry.type || projectedGeometry.getCoordinates().length === 0) {
        publish({
          ...identity,
          status: "error",
          processingCrs: result.processing_crs,
          warnings,
          message: "El backend devolvió una geometría de superficie vacía o incompatible.",
        });
        return;
      }
      const info = getGeometryInfo(projectedGeometry, "EPSG:3857");
      if (info?.kind !== "Area") {
        publish({
          ...identity,
          status: "error",
          processingCrs: result.processing_crs,
          warnings,
          message: "No se pudieron calcular las métricas de la superficie resultante.",
        });
        return;
      }
      if (!requestIsCurrent()) return;

      previewSource.addFeature(new Feature<Geometry>({ geometry: projectedGeometry }));
      publish({
        ...identity,
        status: "preview",
        geometry: surfaceGeometry,
        resultAreaSquareMeters: info.area,
        resultPerimeterMeters: info.perimeter,
        resultPolygonCount: info.polygonCount,
        processingCrs: result.processing_crs,
        warnings,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      publish({
        ...identity,
        status: "error",
        warnings: [],
        message: error instanceof Error && error.name === "AbortError"
          ? "La vista previa se canceló."
          : "No se pudo conectar con el servicio de operaciones geométricas.",
      });
    } finally {
      if (activeControllerRef.current === controller) activeControllerRef.current = null;
    }
  }, [clearPreview, previewSource, publish]);

  const getConfirmableSurfaceGeometry = useCallback((identity: GeometryBufferIdentity): GeoJSONSurfaceGeometry | null => {
    const current = bufferStateRef.current;
    const sourceElement = currentElementsRef.current.get(identity.sourceId);
    const elementIdentity = sourceElement ? {
      sourceId: identity.sourceId,
      geometryRevision: sourceElement.geometryRevision,
      inputGeometryType: sourceElement.geometryType,
    } : null;
    if (current?.status !== "preview" || !current.geometry
      || !geometryBufferIdentityIsCurrent(identity, current, elementIdentity, currentContextKeyRef.current)) return null;
    return current.geometry;
  }, []);

  useEffect(() => () => {
    activeControllerRef.current?.abort();
    previewSource.clear(true);
  }, [previewSource]);

  return {
    bufferState,
    previewLayer,
    syncElements,
    generatePreview,
    getConfirmableSurfaceGeometry,
    clearPreview,
  };
}
