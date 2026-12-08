import { protectedFetch } from "../auth/protectedFetch.ts";
import type { GeoJSONDrawingGeometry } from "./geometry-types.js";

export type GISProject = {
  id: string;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
  geometry_count: number;
  version: string;
};

export type StoredGeometry = {
  id: string;
  project_id: string;
  name: string;
  geometry: GeoJSONDrawingGeometry;
  geometry_revision: number;
  created_at: string;
  updated_at: string;
  version: string;
};

export type LoadedProject = {
  project: GISProject;
  geometries: StoredGeometry[];
};

export type NewProject = Pick<GISProject, "name" | "description">;
export type ProjectPatch = Partial<Pick<GISProject, "name" | "description">>;
export type NewGeometry = Pick<StoredGeometry, "name" | "geometry">;
export type GeometryPatch = Partial<NewGeometry>;

export class PersistenceApiError extends Error {
  readonly status: number | null;
  readonly code: "http" | "network" | "invalid-response";
  readonly outcomeUncertain: boolean;

  constructor(
    message: string,
    options: { status?: number | null; code?: PersistenceApiError["code"]; outcomeUncertain?: boolean } = {},
  ) {
    super(message);
    this.name = "PersistenceApiError";
    this.status = options.status ?? null;
    this.code = options.code ?? "http";
    this.outcomeUncertain = options.outcomeUncertain ?? false;
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_PATTERN = /^[A-Za-z0-9_-]{64}$/;
const GEOMETRY_LIMIT = 50_000;
const GEOMETRY_BYTES_LIMIT = 6 * 1024 * 1024;
const GEOMETRY_PAGE_SIZE = 25;
const PROJECT_PAGE_SIZE = 100;
const MAX_PAGE_OFFSET = 2_147_483_647;
const geoMercatorLatitudeLimit = 85.0511287798066;

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertUuid(value: string): void {
  if (!UUID_PATTERN.test(value)) throw new PersistenceApiError("El identificador de proyecto o geometría no es válido.", { code: "invalid-response" });
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function assertName(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 120) {
    throw new PersistenceApiError("La respuesta contiene un nombre de proyecto o geometría no válido.", { code: "invalid-response" });
  }
}

export function validateGeoJSONGeometry(value: unknown): GeoJSONDrawingGeometry {
  if (!object(value) || Object.keys(value).length !== 2 || !("type" in value) || !("coordinates" in value)) {
    throw new PersistenceApiError("La geometría no es un objeto GeoJSON compatible.", { code: "invalid-response" });
  }
  const type = value.type;
  const coordinates = value.coordinates;
  if (type !== "Point" && type !== "LineString" && type !== "Polygon" && type !== "MultiPolygon") {
    throw new PersistenceApiError("El proyecto contiene un tipo geométrico no compatible.", { code: "invalid-response" });
  }

  let count = 0;
  const position = (candidate: unknown): [number, number] => {
    if (!Array.isArray(candidate) || candidate.length !== 2) {
      throw new PersistenceApiError("El GeoJSON debe usar coordenadas 2D WGS84.", { code: "invalid-response" });
    }
    const [longitude, latitude] = candidate;
    if (
      typeof longitude !== "number" || typeof latitude !== "number"
      || !Number.isFinite(longitude) || !Number.isFinite(latitude)
      || longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90
    ) {
      throw new PersistenceApiError("El GeoJSON contiene coordenadas fuera de WGS84.", { code: "invalid-response" });
    }
    count += 1;
    if (count > GEOMETRY_LIMIT) {
      throw new PersistenceApiError("La geometría supera el límite de posiciones admitido.", { code: "invalid-response" });
    }
    return [longitude, latitude];
  };
  const line = (candidate: unknown, minimum: number): [number, number][] => {
    if (!Array.isArray(candidate) || candidate.length < minimum) {
      throw new PersistenceApiError("La geometría contiene una secuencia de coordenadas incompleta.", { code: "invalid-response" });
    }
    return candidate.map(position);
  };
  if (type === "Point") {
    position(coordinates);
  } else if (type === "LineString") {
    line(coordinates, 2);
  } else {
    const validateRings = (rings: unknown) => {
      if (!Array.isArray(rings) || rings.length === 0) {
        throw new PersistenceApiError("El polígono recibido no contiene anillos.", { code: "invalid-response" });
      }
      for (const ring of rings) {
        const positions = line(ring, 4);
        const first = positions[0];
        const last = positions.at(-1);
        if (!last || first[0] !== last[0] || first[1] !== last[1]) {
          throw new PersistenceApiError("El GeoJSON recibido contiene un anillo abierto.", { code: "invalid-response" });
        }
      }
    };
    if (type === "Polygon") {
      validateRings(coordinates);
    } else {
      if (!Array.isArray(coordinates) || coordinates.length === 0) {
        throw new PersistenceApiError("El multipolígono recibido está vacío.", { code: "invalid-response" });
      }
      for (const polygon of coordinates) validateRings(polygon);
    }
  }
  const encoded = new TextEncoder().encode(JSON.stringify(value));
  if (encoded.byteLength > GEOMETRY_BYTES_LIMIT) {
    throw new PersistenceApiError("La geometría recibida supera el límite de tamaño.", { code: "invalid-response" });
  }
  return value as unknown as GeoJSONDrawingGeometry;
}

function parseProject(value: unknown): GISProject {
  if (!object(value) || !UUID_PATTERN.test(String(value.id)) || typeof value.name !== "string" || !value.name.trim()
    || value.name.length > 120 || !(value.description === null || (typeof value.description === "string" && value.description.length <= 2000))
    || !validTimestamp(value.created_at) || !validTimestamp(value.updated_at)
    || !Number.isSafeInteger(value.geometry_count) || Number(value.geometry_count) < 0
    || !VERSION_PATTERN.test(String(value.version))) {
    throw new PersistenceApiError("La respuesta del servidor contiene un proyecto no válido.", { code: "invalid-response" });
  }
  return value as GISProject;
}

function parseStoredGeometry(value: unknown, projectId: string, expectedGeometryId?: string): StoredGeometry {
  if (!object(value) || !UUID_PATTERN.test(String(value.id)) || value.project_id !== projectId) {
    throw new PersistenceApiError("El servidor devolvió una geometría asociada a otro proyecto.", { code: "invalid-response" });
  }
  if (expectedGeometryId !== undefined && value.id !== expectedGeometryId) {
    throw new PersistenceApiError("El servidor devolvió otro identificador de geometría.", { code: "invalid-response" });
  }
  assertName(value.name);
  if (!Number.isSafeInteger(value.geometry_revision) || Number(value.geometry_revision) < 1
    || !VERSION_PATTERN.test(String(value.version)) || !validTimestamp(value.created_at) || !validTimestamp(value.updated_at)) {
    throw new PersistenceApiError("La respuesta del servidor contiene metadatos geométricos no válidos.", { code: "invalid-response" });
  }
  return {
    id: String(value.id),
    project_id: projectId,
    name: value.name,
    geometry: validateGeoJSONGeometry(value.geometry),
    geometry_revision: Number(value.geometry_revision),
    created_at: String(value.created_at),
    updated_at: String(value.updated_at),
    version: String(value.version),
  };
}

function parsePage<T>(value: unknown, expectedLimit: number, expectedOffset: number, parseItem: (item: unknown) => T): {
  items: T[];
  hasMore: boolean;
  nextOffset: number | null;
} {
  if (!object(value) || !Array.isArray(value.items) || value.limit !== expectedLimit || value.offset !== expectedOffset
    || typeof value.has_more !== "boolean") {
    throw new PersistenceApiError("El servidor devolvió una página incompleta o incoherente.", { code: "invalid-response" });
  }
  const hasMore = value.has_more;
  const nextOffset = value.next_offset;
  if ((hasMore && (!Number.isSafeInteger(nextOffset) || Number(nextOffset) !== expectedOffset + expectedLimit || Number(nextOffset) > MAX_PAGE_OFFSET))
    || (!hasMore && nextOffset !== null)) {
    throw new PersistenceApiError("El servidor devolvió una continuación de página no válida.", { code: "invalid-response" });
  }
  return { items: value.items.map(parseItem), hasMore, nextOffset: hasMore ? Number(nextOffset) : null };
}

async function fetchJson(path: string, signal?: AbortSignal): Promise<unknown> {
  let response: Response;
  try {
    response = await protectedFetch(path, { headers: { Accept: "application/json" }, signal });
  } catch (error) {
    if (signal?.aborted || (error instanceof DOMException && error.name === "AbortError")) throw error;
    throw new PersistenceApiError("No se pudo conectar con la persistencia GIS.", { code: "network" });
  }
  if (!response.ok) throw await responseError(response, false);
  try {
    return await response.json() as unknown;
  } catch {
    throw new PersistenceApiError("El servidor devolvió una respuesta ilegible.", { code: "invalid-response" });
  }
}

async function responseError(response: Response, write: boolean): Promise<PersistenceApiError> {
  let message = `La persistencia GIS respondió con el estado ${response.status}.`;
  try {
    const body = await response.json() as unknown;
    if (object(body) && typeof body.detail === "string" && body.detail.length <= 300) message = body.detail;
  } catch {
    // Keep the generic status message if the error response is not JSON.
  }
  return new PersistenceApiError(message, {
    status: response.status,
    code: "http",
    outcomeUncertain: write && response.status >= 500,
  });
}

async function sendWrite(path: string, method: "POST" | "PATCH" | "DELETE", payload?: unknown, version?: string): Promise<unknown> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (payload !== undefined) headers["Content-Type"] = "application/json";
  if (version !== undefined) headers["If-Match"] = `"${version}"`;
  let response: Response;
  try {
    response = await protectedFetch(path, {
      method,
      headers,
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    });
  } catch {
    throw new PersistenceApiError("No se recibió confirmación del servidor. El resultado podría haberse guardado.", {
      code: "network",
      outcomeUncertain: true,
    });
  }
  if (!response.ok) throw await responseError(response, true);
  if (method === "DELETE") {
    if (response.status !== 204) throw new PersistenceApiError("La respuesta de eliminación fue incoherente.", { code: "invalid-response", outcomeUncertain: true });
    return null;
  }
  try {
    return await response.json() as unknown;
  } catch {
    throw new PersistenceApiError("El servidor pudo confirmar la escritura, pero no se pudo leer su respuesta.", {
      code: "invalid-response",
      outcomeUncertain: true,
    });
  }
}

export async function listProjects(signal?: AbortSignal): Promise<GISProject[]> {
  const projects: GISProject[] = [];
  const ids = new Set<string>();
  let offset = 0;
  while (true) {
    const raw = await fetchJson(`/api/projects?limit=${PROJECT_PAGE_SIZE}&offset=${offset}`, signal);
    const page = parsePage(raw, PROJECT_PAGE_SIZE, offset, parseProject);
    for (const project of page.items) {
      if (ids.has(project.id)) throw new PersistenceApiError("El listado repite un identificador de proyecto.", { code: "invalid-response" });
      ids.add(project.id);
      projects.push(project);
    }
    if (!page.hasMore) return projects;
    if (page.items.length === 0) throw new PersistenceApiError("La paginación de proyectos no avanzó.", { code: "invalid-response" });
    offset = page.nextOffset!;
  }
}

export async function getProject(projectId: string, signal?: AbortSignal): Promise<GISProject> {
  assertUuid(projectId);
  const project = parseProject(await fetchJson(`/api/projects/${encodeURIComponent(projectId)}`, signal));
  if (project.id !== projectId) throw new PersistenceApiError("El servidor devolvió otro proyecto.", { code: "invalid-response" });
  return project;
}

export async function listProjectGeometries(projectId: string, signal?: AbortSignal): Promise<StoredGeometry[]> {
  assertUuid(projectId);
  const items: StoredGeometry[] = [];
  const ids = new Set<string>();
  let offset = 0;
  while (true) {
    const raw = await fetchJson(
      `/api/projects/${encodeURIComponent(projectId)}/geometries?limit=${GEOMETRY_PAGE_SIZE}&offset=${offset}`,
      signal,
    );
    const page = parsePage(raw, GEOMETRY_PAGE_SIZE, offset, (item) => parseStoredGeometry(item, projectId));
    for (const geometry of page.items) {
      if (ids.has(geometry.id)) throw new PersistenceApiError("La paginación repite una geometría; no se cargó el proyecto.", { code: "invalid-response" });
      ids.add(geometry.id);
      items.push(geometry);
    }
    if (!page.hasMore) return items;
    if (page.items.length === 0 || page.nextOffset! < offset + page.items.length) {
      throw new PersistenceApiError("La paginación no avanzó de forma segura; no se cargó el proyecto.", { code: "invalid-response" });
    }
    offset = page.nextOffset!;
  }
}

export async function loadProject(projectId: string, signal?: AbortSignal): Promise<LoadedProject> {
  const project = await getProject(projectId, signal);
  if (project.id !== projectId) throw new PersistenceApiError("El servidor devolvió otro proyecto.", { code: "invalid-response" });
  const geometries = await listProjectGeometries(projectId, signal);
  return { project, geometries };
}

export function isGeometryRepresentableInWebMercator(geometry: GeoJSONDrawingGeometry): boolean {
  const visit = (value: unknown): boolean => {
    if (!Array.isArray(value)) return false;
    if (value.length === 2 && value.every((coordinate) => typeof coordinate === "number")) {
      return Math.abs(value[1] as number) <= geoMercatorLatitudeLimit;
    }
    return value.length > 0 && value.every(visit);
  };
  return visit(geometry.coordinates);
}

export async function createProject(payload: NewProject): Promise<GISProject> {
  const name = payload.name.trim();
  if (!name || name.length > 120 || (payload.description?.length ?? 0) > 2000) {
    throw new PersistenceApiError("Revisa el nombre y la descripción del proyecto.", { status: 422 });
  }
  const description = payload.description?.trim() || null;
  const response = await sendWrite("/api/projects", "POST", { name, description });
  try {
    const project = parseProject(response);
    if (project.name !== name || project.description !== description) {
      throw new PersistenceApiError("La respuesta no corresponde al proyecto solicitado.", { code: "invalid-response" });
    }
    return project;
  } catch (error) {
    throw uncertainConfirmedWrite(error);
  }
}

export async function patchProject(projectId: string, version: string, patch: ProjectPatch): Promise<GISProject> {
  assertUuid(projectId);
  if (!VERSION_PATTERN.test(version) || Object.keys(patch).length === 0
    || Object.keys(patch).some((key) => key !== "name" && key !== "description")) {
    throw new PersistenceApiError("No se pudo preparar una actualización segura del proyecto.", { code: "invalid-response" });
  }
  const payload: ProjectPatch = {};
  if (Object.hasOwn(patch, "name")) {
    if (typeof patch.name !== "string") throw new PersistenceApiError("El nombre del proyecto debe ser texto.", { status: 422 });
    const name = patch.name.trim();
    if (!name || name.length > 120) throw new PersistenceApiError("El nombre debe contener entre 1 y 120 caracteres.", { status: 422 });
    payload.name = name;
  }
  if (Object.hasOwn(patch, "description")) {
    if (patch.description !== null && typeof patch.description !== "string") {
      throw new PersistenceApiError("La descripción debe ser texto o estar vacía.", { status: 422 });
    }
    const description = patch.description?.trim() ?? null;
    if ((description?.length ?? 0) > 2000) {
      throw new PersistenceApiError("La descripción no puede superar 2000 caracteres.", { status: 422 });
    }
    payload.description = description || null;
  }
  const response = await sendWrite(`/api/projects/${encodeURIComponent(projectId)}`, "PATCH", payload, version);
  try {
    const project = parseProject(response);
    if (project.id !== projectId
      || (payload.name !== undefined && project.name !== payload.name)
      || (Object.hasOwn(payload, "description") && project.description !== payload.description)) {
      throw new PersistenceApiError("La respuesta no corresponde al proyecto solicitado.", { code: "invalid-response" });
    }
    return project;
  } catch (error) {
    throw uncertainConfirmedWrite(error);
  }
}

export async function deleteProject(projectId: string, version: string): Promise<void> {
  assertUuid(projectId);
  if (!VERSION_PATTERN.test(version)) {
    throw new PersistenceApiError("No se pudo preparar una eliminación segura del proyecto.", { code: "invalid-response" });
  }
  await sendWrite(`/api/projects/${encodeURIComponent(projectId)}`, "DELETE", undefined, version);
}

export async function createGeometry(projectId: string, payload: NewGeometry): Promise<StoredGeometry> {
  assertUuid(projectId);
  assertName(payload.name);
  const name = payload.name.trim();
  const geometry = validateGeoJSONGeometry(payload.geometry);
  const response = await sendWrite(`/api/projects/${encodeURIComponent(projectId)}/geometries`, "POST", { name, geometry });
  try {
    const stored = parseStoredGeometry(response, projectId);
    // PostGIS may serialize a drawn EPSG:3857 -> WGS84 round trip with tiny
    // binary64 differences. The server geometry becomes canonical after save.
    if (stored.name !== name || !geometriesEquivalent(stored.geometry, geometry)) {
      throw new PersistenceApiError("La respuesta no corresponde a la geometría solicitada.", { code: "invalid-response" });
    }
    return stored;
  } catch (error) {
    throw uncertainConfirmedWrite(error);
  }
}

export async function getStoredGeometry(projectId: string, geometryId: string, signal?: AbortSignal): Promise<StoredGeometry> {
  assertUuid(projectId);
  assertUuid(geometryId);
  return parseStoredGeometry(
    await fetchJson(`/api/projects/${encodeURIComponent(projectId)}/geometries/${encodeURIComponent(geometryId)}`, signal),
    projectId,
    geometryId,
  );
}

export async function patchGeometry(
  projectId: string,
  geometryId: string,
  version: string,
  patch: GeometryPatch,
): Promise<StoredGeometry> {
  assertUuid(projectId);
  assertUuid(geometryId);
  if (!VERSION_PATTERN.test(version) || Object.keys(patch).length === 0 || Object.keys(patch).some((key) => key !== "name" && key !== "geometry")) {
    throw new PersistenceApiError("No se pudo preparar una actualización segura.", { code: "invalid-response" });
  }
  if (patch.name !== undefined) assertName(patch.name);
  if (patch.geometry !== undefined) validateGeoJSONGeometry(patch.geometry);
  const response = await sendWrite(
      `/api/projects/${encodeURIComponent(projectId)}/geometries/${encodeURIComponent(geometryId)}`,
      "PATCH",
      patch,
      version,
    );
  try {
    const stored = parseStoredGeometry(response, projectId, geometryId);
    if ((patch.name !== undefined && stored.name !== patch.name)
      || (patch.geometry !== undefined && !geometriesMatchGeoJSONSerialization(stored.geometry, patch.geometry))) {
      throw new PersistenceApiError("La respuesta no corresponde a la actualización solicitada.", { code: "invalid-response" });
    }
    return stored;
  } catch (error) {
    throw uncertainConfirmedWrite(error);
  }
}

/** Compare geographic coordinate structures while ignoring Web Mercator round-trip noise (< about 1 cm). */
export function geometriesEquivalent(a: GeoJSONDrawingGeometry, b: GeoJSONDrawingGeometry, tolerance = 1e-7): boolean {
  const compare = (left: unknown, right: unknown): boolean => {
    if (typeof left === "number" && typeof right === "number") return Math.abs(left - right) <= tolerance;
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((value, index) => compare(value, right[index]));
    }
    return left === right;
  };
  return a.type === b.type && compare(a.coordinates, b.coordinates);
}

/** Exact comparison for canonical GeoJSON sent to and returned by persistence. */
export function geometriesExactlyEqual(a: GeoJSONDrawingGeometry, b: GeoJSONDrawingGeometry): boolean {
  const compare = (left: unknown, right: unknown): boolean => {
    if (typeof left === "number" && typeof right === "number") return left === right;
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((value, index) => compare(value, right[index]));
    }
    return left === right;
  };
  return a.type === b.type && compare(a.coordinates, b.coordinates);
}

/**
 * Compare the exact coordinate structure represented by the project API's
 * ST_AsGeoJSON(geometry, 17, 0) response. This only accounts for that fixed
 * decimal serialization; it is not a spatial tolerance and is not used for
 * terrain-analysis EWKB identity.
 */
export function geometriesMatchGeoJSONSerialization(a: GeoJSONDrawingGeometry, b: GeoJSONDrawingGeometry): boolean {
  const compare = (left: unknown, right: unknown): boolean => {
    if (typeof left === "number" && typeof right === "number") {
      return left.toFixed(17) === right.toFixed(17);
    }
    if (Array.isArray(left) && Array.isArray(right)) {
      return left.length === right.length && left.every((value, index) => compare(value, right[index]));
    }
    return left === right;
  };
  return a.type === b.type && compare(a.coordinates, b.coordinates);
}

function uncertainConfirmedWrite(error: unknown): PersistenceApiError {
  const detail = error instanceof Error ? error.message : "La respuesta del servidor no es válida.";
  return new PersistenceApiError(
    `${detail} El servidor respondió con éxito, pero no se pudo confirmar qué registro quedó guardado. Consulta el servidor antes de reintentar.`,
    { code: "invalid-response", outcomeUncertain: true },
  );
}

export async function deleteGeometry(projectId: string, geometryId: string, version: string): Promise<void> {
  assertUuid(projectId);
  assertUuid(geometryId);
  if (!VERSION_PATTERN.test(version)) throw new PersistenceApiError("No se pudo preparar una eliminación segura.", { code: "invalid-response" });
  await sendWrite(
    `/api/projects/${encodeURIComponent(projectId)}/geometries/${encodeURIComponent(geometryId)}`,
    "DELETE",
    undefined,
    version,
  );
}
