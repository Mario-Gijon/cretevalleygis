import type Geometry from "ol/geom/Geometry.js";
import Polygon from "ol/geom/Polygon.js";
import GeoJSON from "ol/format/GeoJSON.js";
import { getGeometryInfo, type GeometryInfo } from "./geometry-metrics.ts";
import { PersistenceApiError, validateGeoJSONGeometry } from "./projects-api.ts";
import {
  MAX_SPLIT_LATITUDE,
  type GeometrySplitSnapshot,
  type SplitSurfaceGeometry,
} from "./geometry-split-state.ts";
import type { GeoJSONPolygon } from "ol/format/GeoJSON.js";

export const MAX_SPLIT_RESULT_PIECES = 100;
export const MAX_SPLIT_RESULT_VERTICES = 50_000;
export const MAX_SPLIT_RESULT_BYTES = 6 * 1024 * 1024;
export const MAX_SPLIT_AREA_NAME_LENGTH = 120;

export type GeometrySplitPreviewPiece = {
  pieceIndex: number;
  geometry: GeoJSONPolygon;
  projectedGeometry: Polygon;
  geometryInfo: Extract<GeometryInfo, { kind: "Area" }>;
  apiVertexCount: number;
};

export type GeometrySplitValidatedResult =
  | {
      status: "no_split";
      sourceComponentCount: number;
      processingCrs: "EPSG:3857";
      pieceCount: 0;
      totalVertexCount: 0;
      warnings: string[];
    }
  | {
      status: "success";
      sourceComponentCount: number;
      processingCrs: "EPSG:3857";
      pieceCount: number;
      totalVertexCount: number;
      totalAreaM2: number;
      warnings: string[];
      pieces: GeometrySplitPreviewPiece[];
    };

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  throw new GeometrySplitResponseError(message);
}

export class GeometrySplitResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeometrySplitResponseError";
  }
}

export function splitSourceComponentCount(geometry: SplitSurfaceGeometry): number {
  return geometry.type === "Polygon" ? 1 : geometry.coordinates.length;
}

export function countPolygonPositions(geometry: GeoJSONPolygon): number {
  return geometry.coordinates.reduce((polygonCount, ring) => polygonCount + ring.length, 0);
}

function validatePolygonDomain(geometry: GeoJSONPolygon): void {
  for (const ring of geometry.coordinates) {
    let previousLongitude: number | null = null;
    for (const [longitude, latitude] of ring) {
      if (Math.abs(latitude) >= MAX_SPLIT_LATITUDE) {
        fail("Una pieza alcanza el límite de latitud de EPSG:3857.");
      }
      if (previousLongitude !== null && Math.abs(longitude - previousLongitude) > 180) {
        fail("Una pieza cruza el antimeridiano y no se puede representar con seguridad.");
      }
      previousLongitude = longitude;
    }
  }
}

function warningsFrom(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) fail("El backend devolvió advertencias no válidas.");
  if (value.some((warning) => typeof warning !== "string" || warning.length > 500)) {
    fail("El backend devolvió advertencias no válidas.");
  }
  return value.map((warning) => warning.trim()).filter(Boolean);
}

function responseSize(value: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(value)).byteLength;
  } catch {
    return Infinity;
  }
}

export function validateGeometrySplitResponse(
  value: unknown,
  snapshot: GeometrySplitSnapshot,
): GeometrySplitValidatedResult {
  if (!isRecord(value) || value.operation !== "split") fail("El backend devolvió una respuesta de operación inesperada.");
  if (value.processing_crs !== "EPSG:3857") fail("El backend devolvió un CRS de cálculo inesperado.");
  if (value.source_geometry_type !== snapshot.sourceType) fail("La respuesta corresponde a otro tipo de superficie fuente.");

  const expectedComponents = splitSourceComponentCount(snapshot.geometry);
  if (!Number.isInteger(value.source_component_count) || value.source_component_count !== expectedComponents) {
    fail("El backend devolvió un recuento incoherente de componentes fuente.");
  }
  const warnings = warningsFrom(value.warnings);

  if (value.result_status === "no_split") {
    if (value.piece_count !== 0 || value.total_vertex_count !== 0 || !Array.isArray(value.pieces) || value.pieces.length !== 0) {
      fail("La respuesta sin división contiene piezas o recuentos incompatibles.");
    }
    return {
      status: "no_split",
      sourceComponentCount: expectedComponents,
      processingCrs: "EPSG:3857",
      pieceCount: 0,
      totalVertexCount: 0,
      warnings,
    };
  }

  if (value.result_status !== "success" || !Array.isArray(value.pieces)) {
    fail("El backend devolvió un estado de división no compatible.");
  }
  if (!Number.isSafeInteger(value.piece_count) || value.piece_count !== value.pieces.length
    || value.piece_count <= expectedComponents || value.piece_count > MAX_SPLIT_RESULT_PIECES) {
    fail("El backend devolvió un número de piezas incoherente.");
  }
  if (typeof value.total_vertex_count !== "number" || !Number.isSafeInteger(value.total_vertex_count)
    || value.total_vertex_count < 1 || value.total_vertex_count > MAX_SPLIT_RESULT_VERTICES) {
    fail("Las piezas superan el presupuesto de vértices admitido.");
  }
  if (responseSize(value) > MAX_SPLIT_RESULT_BYTES) fail("La respuesta de división supera el tamaño admitido.");

  const geoJsonFormat = new GeoJSON();
  const pieces: GeometrySplitPreviewPiece[] = [];
  const indices = new Set<number>();
  let totalVertexCount = 0;
  let totalAreaM2 = 0;
  for (let index = 0; index < value.pieces.length; index += 1) {
    const rawPiece = value.pieces[index];
    if (!isRecord(rawPiece) || !Number.isSafeInteger(rawPiece.piece_index)
      || rawPiece.piece_index !== index + 1 || indices.has(rawPiece.piece_index)) {
      fail("La respuesta contiene índices de pieza duplicados o desordenados.");
    }
    indices.add(rawPiece.piece_index as number);
    if (rawPiece.result_geometry_type !== "Polygon") fail("Una pieza no es Polygon.");

    let geometry: GeoJSONPolygon;
    try {
      const validated = validateGeoJSONGeometry(rawPiece.geometry);
      if (validated.type !== "Polygon") fail("Una pieza no es Polygon.");
      geometry = validated;
    } catch (error) {
      if (error instanceof GeometrySplitResponseError) throw error;
      if (error instanceof PersistenceApiError) fail("El backend devolvió una geometría de pieza inválida.");
      fail("El backend devolvió una geometría de pieza que no se pudo validar.");
    }
    validatePolygonDomain(geometry);

    const positionCount = countPolygonPositions(geometry);
    if (!Number.isSafeInteger(rawPiece.vertex_count) || rawPiece.vertex_count !== positionCount || positionCount < 4) {
      fail("El recuento de posiciones de una pieza no coincide con sus anillos cerrados.");
    }
    totalVertexCount += positionCount;
    if (totalVertexCount > MAX_SPLIT_RESULT_VERTICES) fail("Las piezas superan el límite agregado de 50.000 posiciones.");

    let projectedGeometry: Geometry | null;
    try {
      projectedGeometry = geoJsonFormat.readGeometry(geometry, {
        dataProjection: "EPSG:4326",
        featureProjection: "EPSG:3857",
      });
    } catch {
      fail("Una pieza no se puede convertir a una geometría del mapa.");
    }
    if (!(projectedGeometry instanceof Polygon) || projectedGeometry.getCoordinates().length < 1) {
      fail("Una pieza no se puede representar como Polygon en el mapa.");
    }
    const geometryInfo = getGeometryInfo(projectedGeometry, "EPSG:3857");
    if (!geometryInfo || geometryInfo.kind !== "Area" || geometryInfo.geometryType !== "Polygon"
      || !Number.isFinite(geometryInfo.area) || geometryInfo.area <= 0
      || !Number.isFinite(geometryInfo.perimeter) || geometryInfo.perimeter <= 0) {
      fail("Una pieza no tiene métricas finitas y de superficie positiva.");
    }
    totalAreaM2 += geometryInfo.area;
    if (!Number.isFinite(totalAreaM2)) fail("La suma de superficies de las piezas no es finita.");
    pieces.push({
      pieceIndex: rawPiece.piece_index as number,
      geometry,
      projectedGeometry,
      geometryInfo,
      apiVertexCount: positionCount,
    });
  }

  if (totalVertexCount !== value.total_vertex_count) fail("El recuento agregado de posiciones no coincide con las piezas.");
  if (responseSize(value) > MAX_SPLIT_RESULT_BYTES) fail("La respuesta de división supera el tamaño admitido.");

  return {
    status: "success",
    sourceComponentCount: expectedComponents,
    processingCrs: "EPSG:3857",
    pieceCount: pieces.length,
    totalVertexCount,
    totalAreaM2,
    warnings,
    pieces,
  };
}

export function maximumSplitBaseNameLength(pieceCount: number): number {
  return MAX_SPLIT_AREA_NAME_LENGTH - Array.from(` — Pieza ${Math.max(1, pieceCount)}`).length;
}

export function createSplitPieceNames(baseName: string, pieceCount: number): string[] | null {
  const normalized = baseName.trim();
  if (!normalized || !Number.isInteger(pieceCount) || pieceCount < 1 || pieceCount > MAX_SPLIT_RESULT_PIECES
    || Array.from(normalized).length > maximumSplitBaseNameLength(pieceCount)) return null;
  return Array.from({ length: pieceCount }, (_, index) => `${normalized} — Pieza ${index + 1}`);
}

export function parseGeometrySplitResponseText(text: string): unknown {
  if (new TextEncoder().encode(text).byteLength > MAX_SPLIT_RESULT_BYTES) {
    fail("La respuesta de división supera el tamaño admitido.");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    fail("El backend devolvió una respuesta JSON no válida.");
  }
}

export function validateSplitApiError(status: number, body: unknown): string {
  const fallbackByStatus: Record<number, string> = {
    401: "La sesión GIS caducó. Se comprobará de nuevo antes de continuar.",
    403: "El servidor rechazó el acceso a la operación de división.",
    413: "La solicitud supera el tamaño admitido para la división.",
    422: "El servidor no pudo dividir esta geometría con las entradas actuales.",
    503: "El motor de división está ocupado o no disponible. Puedes reintentarlo explícitamente.",
  };
  const detail = isRecord(body) ? body.detail : undefined;
  const detailText = typeof detail === "string"
    ? detail
    : isRecord(detail) && typeof detail.message === "string"
      ? detail.message
      : Array.isArray(detail)
        ? detail.map((item) => isRecord(item) && typeof item.msg === "string" ? item.msg : "").filter(Boolean).join(" ")
        : "";
  const safeDetail = detailText.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return safeDetail.length > 0 && safeDetail.length <= 300
    ? safeDetail
    : fallbackByStatus[status] ?? `El servicio de división respondió con el estado ${status}.`;
}

export function splitRequestIsCurrent(
  request: { token: number; identityKey: string },
  active: { token: number; identityKey: string } | null,
): boolean {
  return Boolean(active && request.token === active.token && request.identityKey === active.identityKey);
}

export function splitRequestCanPublish(
  request: { token: number; identityKey: string },
  active: { token: number; identityKey: string } | null,
  signalAborted: boolean,
  currentIdentityKey: string | null,
): boolean {
  return !signalAborted && request.identityKey === currentIdentityKey && splitRequestIsCurrent(request, active);
}
