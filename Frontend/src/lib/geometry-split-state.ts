export const MAX_SPLIT_CUT_LINES = 20;
export const MAX_SPLIT_CUT_VERTICES = 10_000;
export const MAX_SPLIT_LATITUDE = 85.0511287798066;

export type SplitSurfaceType = "Polygon" | "MultiPolygon";
export type SplitSurfaceGeometry =
  | { type: "Polygon"; coordinates: number[][][] }
  | { type: "MultiPolygon"; coordinates: number[][][][] };
export type SplitLineString = { type: "LineString"; coordinates: [number, number][] };
export type SplitCut = { id: string; name: string; geometry: SplitLineString };

export type SplitSurfaceSource = {
  id: string;
  name: string;
  geometryType: SplitSurfaceType;
  geometryRevision: number;
  geometry: SplitSurfaceGeometry;
  areaM2?: number;
};

export type GeometrySplitIdentityInput = {
  sourceId: string;
  sourceType: SplitSurfaceType;
  sourceRevision: number;
  projectId: string | null;
  contextKey: string;
  sessionGeneration: string;
  cutCollectionRevision: number;
  cuts: Pick<SplitCut, "id" | "geometry">[];
};

export type GeometrySplitIdentity = Omit<GeometrySplitIdentityInput, "cuts"> & {
  cutIds: string[];
  key: string;
};

export type GeometrySplitSnapshot = GeometrySplitIdentity & {
  geometry: SplitSurfaceGeometry;
  cut_lines: SplitLineString[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function splitCutVertexCount(cuts: Pick<SplitCut, "geometry">[]): number {
  return cuts.reduce((count, cut) => count + cut.geometry.coordinates.length, 0);
}

export function splitCutBudget(cuts: Pick<SplitCut, "geometry">[]) {
  const vertexCount = splitCutVertexCount(cuts);
  return {
    cutCount: cuts.length,
    vertexCount,
    remainingCuts: Math.max(0, MAX_SPLIT_CUT_LINES - cuts.length),
    remainingVertices: Math.max(0, MAX_SPLIT_CUT_VERTICES - vertexCount),
  };
}

export function splitCutStartError(cuts: Pick<SplitCut, "geometry">[]): string | null {
  const budget = splitCutBudget(cuts);
  if (budget.remainingCuts < 1) return `Se alcanzó el máximo de ${MAX_SPLIT_CUT_LINES} cortes.`;
  if (budget.remainingVertices < 2) return "No quedan dos vértices disponibles para empezar otro corte.";
  return null;
}

export function validateSplitLineString(
  value: unknown,
  options: { allowIncomplete?: boolean; maximumVertices?: number } = {},
): string | null {
  const { allowIncomplete = false, maximumVertices = MAX_SPLIT_CUT_VERTICES } = options;
  if (!isRecord(value) || value.type !== "LineString" || !Array.isArray(value.coordinates)
    || Object.keys(value).length !== 2) {
    return "El corte debe ser una línea GeoJSON válida.";
  }
  const coordinates = value.coordinates;
  if (coordinates.length < (allowIncomplete ? 1 : 2)) return "La línea necesita al menos dos vértices.";
  if (coordinates.length > maximumVertices) return "El corte supera el límite de vértices disponible.";

  const distinct = new Set<string>();
  let previousLongitude: number | null = null;
  for (const position of coordinates) {
    if (!Array.isArray(position) || position.length !== 2) return "Los cortes deben usar coordenadas 2D.";
    const [longitude, latitude] = position;
    if (typeof longitude !== "number" || typeof latitude !== "number"
      || !Number.isFinite(longitude) || !Number.isFinite(latitude)) {
      return "El corte contiene coordenadas no finitas.";
    }
    if (longitude < -180 || longitude > 180 || Math.abs(latitude) >= MAX_SPLIT_LATITUDE) {
      return "El corte queda fuera del dominio WGS84 compatible con EPSG:3857.";
    }
    if (previousLongitude !== null && Math.abs(longitude - previousLongitude) > 180) {
      return "El corte cruza el antimeridiano y no se puede dividir de forma segura.";
    }
    distinct.add(`${longitude},${latitude}`);
    previousLongitude = longitude;
  }
  if (!allowIncomplete && distinct.size < 2) return "La línea necesita al menos dos posiciones distintas.";
  return null;
}

export function geometrySplitIdentityKey(input: GeometrySplitIdentityInput): string {
  return JSON.stringify({
    source: [input.sourceId, input.sourceType, input.sourceRevision],
    projectId: input.projectId,
    contextKey: input.contextKey,
    sessionGeneration: input.sessionGeneration,
    cutCollectionRevision: input.cutCollectionRevision,
    cuts: input.cuts.map((cut) => [cut.id, cut.geometry]),
  });
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function createGeometrySplitSnapshot(
  source: SplitSurfaceSource,
  cuts: SplitCut[],
  identityInput: GeometrySplitIdentityInput,
): GeometrySplitSnapshot | null {
  if (!source.id || source.id !== identityInput.sourceId
    || source.geometryType !== identityInput.sourceType
    || source.geometryRevision !== identityInput.sourceRevision
    || source.geometry.type !== source.geometryType
    || cuts.length < 1 || cuts.length > MAX_SPLIT_CUT_LINES
    || splitCutVertexCount(cuts) > MAX_SPLIT_CUT_VERTICES
    || cuts.some((cut) => validateSplitLineString(cut.geometry) !== null)) return null;

  const key = geometrySplitIdentityKey({
    ...identityInput,
    cuts: cuts.map(({ id, geometry }) => ({ id, geometry })),
  });
  const identity = {
    sourceId: identityInput.sourceId,
    sourceType: identityInput.sourceType,
    sourceRevision: identityInput.sourceRevision,
    projectId: identityInput.projectId,
    contextKey: identityInput.contextKey,
    sessionGeneration: identityInput.sessionGeneration,
    cutCollectionRevision: identityInput.cutCollectionRevision,
  };
  return {
    ...identity,
    cutIds: cuts.map((cut) => cut.id),
    key,
    geometry: cloneJson(source.geometry),
    cut_lines: cuts.map((cut) => cloneJson(cut.geometry)),
  };
}
