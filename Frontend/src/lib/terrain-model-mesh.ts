import type { LocalPolygonGeometry, TerrainModelResponse } from "@/lib/terrain-model";
import { ShapeUtils, Vector2 } from "three";

export type TerrainGrid = TerrainModelResponse["grid"];

export type TerrainMeshData = {
  positions: Float32Array;
  uvs: Float32Array;
  sampleUvs: Float32Array;
  elevationsM: Float32Array;
  indices: Uint16Array | Uint32Array;
  validVertexCount: number;
  triangleCount: number;
  referenceElevationM: number;
  minimumElevationM: number | null;
  maximumElevationM: number | null;
  sampleCenterBounds: { west: number; south: number; east: number; north: number };
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number };
};

export type TerrainSupportMeshData = {
  positions: Float32Array;
  indices: Uint16Array | Uint32Array;
  triangleCount: number;
};

export type TerrainVolumeSupportData = {
  walls: TerrainSupportMeshData;
  base: TerrainSupportMeshData;
  boundaryEdgeCount: number;
  thicknessM: number;
  baseElevationM: number | null;
};

export type TerrainWireframeData = {
  indices: Uint16Array | Uint32Array;
  segmentCount: number;
};

export type TexturePolygon = {
  rings: Array<Array<[number, number]>>;
};

export function terrainGridFrame(grid: TerrainGrid) {
  const { columns, rows, first_sample_local_m: first, sample_spacing_m: spacing } = grid;
  const west = first.east;
  const east = first.east + (columns - 1) * spacing.east;
  const north = first.north;
  const south = first.north - (rows - 1) * spacing.north;
  return {
    west,
    south,
    east,
    north,
    centerEast: (west + east) / 2,
    centerNorth: (south + north) / 2,
  };
}

export function terrainLocalToPosition(
  grid: TerrainGrid,
  east: number,
  north: number,
  elevationM: number,
  referenceElevationM: number,
): [number, number, number] {
  const frame = terrainGridFrame(grid);
  return [east - frame.centerEast, elevationM - referenceElevationM, -(north - frame.centerNorth)];
}

export function terrainLocalToUv(grid: TerrainGrid, east: number, north: number): [number, number] {
  const frame = terrainGridFrame(grid);
  const width = frame.east - frame.west;
  const height = frame.north - frame.south;
  if (width <= 0 || height <= 0) return [0.5, 0.5];
  return [(east - frame.west) / width, (north - frame.south) / height];
}

function isElevation(value: number | null): value is number {
  return value !== null && Number.isFinite(value);
}

export function buildTerrainMesh(grid: TerrainGrid): TerrainMeshData {
  const { columns, rows, values_m: values } = grid;
  const vertexCount = columns * rows;
  let validVertexCount = 0;
  let minimumElevationM: number | null = null;
  let maximumElevationM: number | null = null;
  for (const row of values) {
    for (const value of row) {
      if (!isElevation(value)) continue;
      validVertexCount += 1;
      minimumElevationM = minimumElevationM === null ? value : Math.min(minimumElevationM, value);
      maximumElevationM = maximumElevationM === null ? value : Math.max(maximumElevationM, value);
    }
  }
  const referenceElevationM = minimumElevationM === null || maximumElevationM === null
    ? 0
    : (minimumElevationM + maximumElevationM) / 2;
  const positions = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const sampleUvs = new Float32Array(vertexCount * 2);
  const elevationsM = new Float32Array(vertexCount);
  const valid = new Uint8Array(vertexCount);
  const frame = terrainGridFrame(grid);

  for (let row = 0; row < rows; row += 1) {
    const north = grid.first_sample_local_m.north - row * grid.sample_spacing_m.north;
    const v = 1 - row / (rows - 1);
    for (let column = 0; column < columns; column += 1) {
      const east = grid.first_sample_local_m.east + column * grid.sample_spacing_m.east;
      const index = row * columns + column;
      const elevation = values[row][column];
      elevationsM[index] = isElevation(elevation) ? elevation : 0;
      const positionOffset = index * 3;
      positions[positionOffset] = east - frame.centerEast;
      positions[positionOffset + 1] = isElevation(elevation) ? elevation - referenceElevationM : 0;
      positions[positionOffset + 2] = -(north - frame.centerNorth);
      // CanvasTexture's default flipY maps its top row to v=1; row 0 is grid north.
      const uvOffset = index * 2;
      uvs[uvOffset] = column / (columns - 1);
      uvs[uvOffset + 1] = v;
      sampleUvs[uvOffset] = (column + 0.5) / columns;
      sampleUvs[uvOffset + 1] = 1 - (row + 0.5) / rows;
      if (isElevation(elevation)) valid[index] = 1;
    }
  }

  const indices: number[] = [];
  const addTriangle = (a: number, b: number, c: number) => indices.push(a, b, c);
  for (let row = 0; row < rows - 1; row += 1) {
    for (let column = 0; column < columns - 1; column += 1) {
      const a = row * columns + column; // north-west
      const b = a + 1; // north-east
      const c = a + columns; // south-west
      const d = c + 1; // south-east
      const validCount = valid[a] + valid[b] + valid[c] + valid[d];
      if (validCount === 4) {
        // X points east, Z points south; this winding keeps normals facing +Y.
        addTriangle(a, c, d);
        addTriangle(a, d, b);
      } else if (validCount === 3) {
        if (!valid[a]) addTriangle(b, c, d);
        else if (!valid[b]) addTriangle(a, c, d);
        else if (!valid[c]) addTriangle(a, d, b);
        else addTriangle(a, c, b);
      }
    }
  }
  const IndexArray = vertexCount > 65_536 ? Uint32Array : Uint16Array;
  return {
    positions,
    uvs,
    sampleUvs,
    elevationsM,
    indices: new IndexArray(indices),
    validVertexCount,
    triangleCount: indices.length / 3,
    referenceElevationM,
    minimumElevationM,
    maximumElevationM,
    sampleCenterBounds: { west: frame.west, south: frame.south, east: frame.east, north: frame.north },
    bounds: {
      minX: -((frame.east - frame.west) / 2),
      maxX: (frame.east - frame.west) / 2,
      minZ: -((frame.north - frame.south) / 2),
      maxZ: (frame.north - frame.south) / 2,
    },
  };
}

type LocalPoint = { east: number; north: number };
type TerrainTriangle = { vertices: [number, number, number]; points: [LocalPoint, LocalPoint, LocalPoint]; elevations: [number, number, number] };

function signedArea(ring: LocalPoint[]): number {
  let area = 0;
  for (let index = 0; index < ring.length; index += 1) {
    const current = ring[index];
    const next = ring[(index + 1) % ring.length];
    area += current.east * next.north - next.east * current.north;
  }
  return area / 2;
}

function geometryTriangles(geometry: LocalPolygonGeometry): Array<[LocalPoint, LocalPoint, LocalPoint]> {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const triangles: Array<[LocalPoint, LocalPoint, LocalPoint]> = [];
  for (const polygon of polygons) {
    const rings = polygon.map((ring) => {
      const open = ring.slice(0, -1).map(([east, north]) => ({ east, north }));
      const deduplicated = open.filter((point, index) => index === 0
        || Math.hypot(point.east - open[index - 1].east, point.north - open[index - 1].north) > 1e-8);
      return deduplicated;
    }).filter((ring) => ring.length >= 3);
    const contour = rings[0];
    if (!contour) continue;
    const holes = rings.slice(1);
    const faces = ShapeUtils.triangulateShape(
      contour.map(({ east, north }) => new Vector2(east, north)),
      holes.map((ring) => ring.map(({ east, north }) => new Vector2(east, north))),
    );
    const vertices = rings.flat();
    for (const face of faces) {
      const triangle = face.map((index) => vertices[index]) as [LocalPoint, LocalPoint, LocalPoint];
      const area = (triangle[1].east - triangle[0].east) * (triangle[2].north - triangle[0].north)
        - (triangle[1].north - triangle[0].north) * (triangle[2].east - triangle[0].east);
      if (Math.abs(area) <= 1e-9) continue;
      triangles.push(area > 0 ? triangle : [triangle[0], triangle[2], triangle[1]]);
    }
  }
  return triangles;
}

function pointInsideEdge(point: LocalPoint, a: LocalPoint, b: LocalPoint, orientation: number): number {
  return orientation * ((b.east - a.east) * (point.north - a.north)
    - (b.north - a.north) * (point.east - a.east));
}

function intersectSegmentWithEdge(start: LocalPoint, end: LocalPoint, startDistance: number, endDistance: number): LocalPoint {
  const denominator = startDistance - endDistance;
  const fraction = Math.abs(denominator) > 1e-16 ? startDistance / denominator : 0;
  return {
    east: start.east + (end.east - start.east) * fraction,
    north: start.north + (end.north - start.north) * fraction,
  };
}

function intersectConvexTriangles(subject: LocalPoint[], clip: [LocalPoint, LocalPoint, LocalPoint]): LocalPoint[] {
  let output = subject;
  const clipOrientation = signedArea(clip) >= 0 ? 1 : -1;
  for (let edgeIndex = 0; edgeIndex < 3 && output.length > 0; edgeIndex += 1) {
    const edgeA = clip[edgeIndex];
    const edgeB = clip[(edgeIndex + 1) % 3];
    const input = output;
    output = [];
    let start = input[input.length - 1];
    let startDistance = pointInsideEdge(start, edgeA, edgeB, clipOrientation);
    for (const end of input) {
      const endDistance = pointInsideEdge(end, edgeA, edgeB, clipOrientation);
      const startInside = startDistance >= -1e-7;
      const endInside = endDistance >= -1e-7;
      if (endInside) {
        if (!startInside) output.push(intersectSegmentWithEdge(start, end, startDistance, endDistance));
        output.push(end);
      } else if (startInside) {
        output.push(intersectSegmentWithEdge(start, end, startDistance, endDistance));
      }
      start = end;
      startDistance = endDistance;
    }
    const cleaned: LocalPoint[] = [];
    for (const point of output) {
      const previous = cleaned[cleaned.length - 1];
      if (!previous || Math.hypot(point.east - previous.east, point.north - previous.north) > 1e-7) cleaned.push(point);
    }
    if (cleaned.length > 1 && Math.hypot(
      cleaned[0].east - cleaned[cleaned.length - 1].east,
      cleaned[0].north - cleaned[cleaned.length - 1].north,
    ) <= 1e-7) cleaned.pop();
    output = cleaned;
  }
  if (output.length >= 3 && signedArea(output) < 0) output.reverse();
  return output;
}

function terrainTriangleForCell(grid: TerrainGrid, row: number, column: number): TerrainTriangle[] {
  const { columns, values_m: values } = grid;
  const a = row * columns + column;
  const b = a + 1;
  const c = a + columns;
  const d = c + 1;
  const indexed = [a, b, c, d];
  const isValid = indexed.map((index) => isElevation(values[Math.floor(index / columns)]?.[index % columns] ?? null));
  const validCount = isValid.filter(Boolean).length;
  let faces: Array<[number, number, number]> = [];
  if (validCount === 4) faces = [[a, c, d], [a, d, b]];
  else if (validCount === 3) {
    if (!isValid[0]) faces = [[b, c, d]];
    else if (!isValid[1]) faces = [[a, c, d]];
    else if (!isValid[2]) faces = [[a, d, b]];
    else faces = [[a, c, b]];
  }
  const spacing = grid.sample_spacing_m;
  return faces.map((vertices) => {
    const points = vertices.map((vertex): LocalPoint => {
      const vertexRow = Math.floor(vertex / columns);
      const vertexColumn = vertex - vertexRow * columns;
      return {
        east: grid.first_sample_local_m.east + vertexColumn * spacing.east,
        north: grid.first_sample_local_m.north - vertexRow * spacing.north,
      };
    }) as [LocalPoint, LocalPoint, LocalPoint];
    const elevations = vertices.map((vertex) => {
      const value = values[Math.floor(vertex / columns)]?.[vertex % columns];
      return isElevation(value ?? null) ? value : 0;
    }) as [number, number, number];
    return { vertices, points, elevations };
  });
}

function interpolateElevation(point: LocalPoint, triangle: TerrainTriangle): number {
  const [a, b, c] = triangle.points;
  const denominator = (b.north - c.north) * (a.east - c.east)
    + (c.east - b.east) * (a.north - c.north);
  if (Math.abs(denominator) <= 1e-16) return triangle.elevations[0];
  const firstWeight = ((b.north - c.north) * (point.east - c.east)
    + (c.east - b.east) * (point.north - c.north)) / denominator;
  const secondWeight = ((c.north - a.north) * (point.east - c.east)
    + (a.east - c.east) * (point.north - c.north)) / denominator;
  const thirdWeight = 1 - firstWeight - secondWeight;
  return firstWeight * triangle.elevations[0]
    + secondWeight * triangle.elevations[1]
    + thirdWeight * triangle.elevations[2];
}

/**
 * Clips the actual terrain triangles to the selected Polygon/MultiPolygon.
 * This creates real mesh boundaries (including holes), rather than hiding the
 * surrounding raster with an alpha texture. Only triangles made from valid
 * elevation samples are considered, so NoData is never interpolated across.
 */
export function buildTerrainMeshForGeometry(grid: TerrainGrid, geometry: LocalPolygonGeometry): TerrainMeshData {
  const frame = terrainGridFrame(grid);
  const polygonTriangles = geometryTriangles(geometry);
  const rawPositions: number[] = [];
  const rawUvs: number[] = [];
  const rawSampleUvs: number[] = [];
  const rawElevations: number[] = [];
  const rawIndices: number[] = [];
  const vertexLookup = new Map<string, number>();
  const gridVertexCount = grid.rows * grid.columns;
  let validVertexCount = 0;
  let minimumElevationM: number | null = null;
  let maximumElevationM: number | null = null;
  const quantize = (value: number) => Math.round(value * 10_000) / 10_000;
  const vertexIndex = (point: LocalPoint, elevationM: number): number => {
    const east = quantize(point.east);
    const north = quantize(point.north);
    const key = `${east}:${north}`;
    const existing = vertexLookup.get(key);
    if (existing !== undefined) return existing;
    const index = rawElevations.length;
    const u = (east - frame.west) / (frame.east - frame.west);
    const v = (north - frame.south) / (frame.north - frame.south);
    const column = (east - grid.first_sample_local_m.east) / grid.sample_spacing_m.east;
    const row = (grid.first_sample_local_m.north - north) / grid.sample_spacing_m.north;
    rawPositions.push(east - frame.centerEast, elevationM, -(north - frame.centerNorth));
    rawUvs.push(u, v);
    rawSampleUvs.push((column + 0.5) / grid.columns, 1 - (row + 0.5) / grid.rows);
    rawElevations.push(elevationM);
    vertexLookup.set(key, index);
    validVertexCount += 1;
    minimumElevationM = minimumElevationM === null ? elevationM : Math.min(minimumElevationM, elevationM);
    maximumElevationM = maximumElevationM === null ? elevationM : Math.max(maximumElevationM, elevationM);
    return index;
  };
  const clampIndex = (value: number, maximum: number) => Math.max(0, Math.min(maximum, value));
  let intersectionChecks = 0;
  const maxIntersectionChecks = 8_000_000;

  for (const polygonTriangle of polygonTriangles) {
    const minEast = Math.min(...polygonTriangle.map((point) => point.east));
    const maxEast = Math.max(...polygonTriangle.map((point) => point.east));
    const minNorth = Math.min(...polygonTriangle.map((point) => point.north));
    const maxNorth = Math.max(...polygonTriangle.map((point) => point.north));
    if (maxEast < frame.west || minEast > frame.east || maxNorth < frame.south || minNorth > frame.north) continue;
    const minColumn = clampIndex(Math.floor((minEast - grid.first_sample_local_m.east) / grid.sample_spacing_m.east), grid.columns - 2);
    const maxColumn = clampIndex(Math.floor((maxEast - grid.first_sample_local_m.east) / grid.sample_spacing_m.east), grid.columns - 2);
    const minRow = clampIndex(Math.floor((grid.first_sample_local_m.north - maxNorth) / grid.sample_spacing_m.north), grid.rows - 2);
    const maxRow = clampIndex(Math.floor((grid.first_sample_local_m.north - minNorth) / grid.sample_spacing_m.north), grid.rows - 2);
    for (let row = minRow; row <= maxRow; row += 1) {
      for (let column = minColumn; column <= maxColumn; column += 1) {
        for (const terrainTriangle of terrainTriangleForCell(grid, row, column)) {
          intersectionChecks += 1;
          if (intersectionChecks > maxIntersectionChecks) {
            throw new Error("La geometría es demasiado compleja para recortar el modelo 3D en el navegador.");
          }
          const clipped = intersectConvexTriangles([...polygonTriangle], terrainTriangle.points);
          if (clipped.length < 3 || Math.abs(signedArea(clipped)) <= 1e-8) continue;
          const first = vertexIndex(clipped[0], interpolateElevation(clipped[0], terrainTriangle));
          for (let index = 1; index < clipped.length - 1; index += 1) {
            const second = vertexIndex(clipped[index], interpolateElevation(clipped[index], terrainTriangle));
            const third = vertexIndex(clipped[index + 1], interpolateElevation(clipped[index + 1], terrainTriangle));
            if (first === second || second === third || third === first) continue;
            const ax = rawPositions[first * 3];
            const az = -rawPositions[first * 3 + 2];
            const bx = rawPositions[second * 3];
            const bz = -rawPositions[second * 3 + 2];
            const cx = rawPositions[third * 3];
            const cz = -rawPositions[third * 3 + 2];
            const area = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
            if (Math.abs(area) <= 1e-8) continue;
            if (area > 0) rawIndices.push(first, second, third);
            else rawIndices.push(first, third, second);
          }
        }
      }
    }
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < rawPositions.length; index += 3) {
    minX = Math.min(minX, rawPositions[index]);
    maxX = Math.max(maxX, rawPositions[index]);
    minZ = Math.min(minZ, rawPositions[index + 2]);
    maxZ = Math.max(maxZ, rawPositions[index + 2]);
  }
  const referenceElevationM = minimumElevationM === null || maximumElevationM === null
    ? 0
    : (minimumElevationM + maximumElevationM) / 2;
  for (let index = 1; index < rawPositions.length; index += 3) rawPositions[index] -= referenceElevationM;
  const IndexArray = gridVertexCount > 65_536 || rawElevations.length > 65_536 ? Uint32Array : Uint16Array;
  return {
    positions: new Float32Array(rawPositions),
    uvs: new Float32Array(rawUvs),
    sampleUvs: new Float32Array(rawSampleUvs),
    elevationsM: new Float32Array(rawElevations),
    indices: new IndexArray(rawIndices),
    validVertexCount,
    triangleCount: rawIndices.length / 3,
    referenceElevationM,
    minimumElevationM,
    maximumElevationM,
    sampleCenterBounds: { west: frame.west, south: frame.south, east: frame.east, north: frame.north },
    bounds: Number.isFinite(minX) ? { minX, maxX, minZ, maxZ } : { minX: 0, maxX: 0, minZ: 0, maxZ: 0 },
  };
}

/** Returns each unique edge used by an actual valid surface triangle once. */
export function buildTerrainWireframeIndices(surface: TerrainMeshData): TerrainWireframeData {
  const edges = new Map<string, [number, number]>();
  for (let offset = 0; offset + 2 < surface.indices.length; offset += 3) {
    const triangle = [surface.indices[offset], surface.indices[offset + 1], surface.indices[offset + 2]];
    for (const [a, b] of [[triangle[0], triangle[1]], [triangle[1], triangle[2]], [triangle[2], triangle[0]]] as const) {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      if (!edges.has(key)) edges.set(key, [a, b]);
    }
  }
  const indices = Array.from(edges.values()).flat();
  return {
    indices: toIndexArray(indices, surface.positions.length / 3),
    segmentCount: indices.length / 2,
  };
}

function toIndexArray(indices: number[], vertexCount: number): Uint16Array | Uint32Array {
  const IndexArray = vertexCount > 65_536 ? Uint32Array : Uint16Array;
  return new IndexArray(indices);
}

function triangleAreaSquared(positions: Float32Array, a: number, b: number, c: number): number {
  const ax = positions[a * 3];
  const ay = positions[a * 3 + 1];
  const az = positions[a * 3 + 2];
  const abx = positions[b * 3] - ax;
  const aby = positions[b * 3 + 1] - ay;
  const abz = positions[b * 3 + 2] - az;
  const acx = positions[c * 3] - ax;
  const acy = positions[c * 3 + 1] - ay;
  const acz = positions[c * 3 + 2] - az;
  const crossX = aby * acz - abz * acy;
  const crossY = abz * acx - abx * acz;
  const crossZ = abx * acy - aby * acx;
  return crossX * crossX + crossY * crossY + crossZ * crossZ;
}

/**
 * Creates a flat underside and vertical boundary walls from the valid surface
 * triangles only. Open edges around NoData become their own boundaries, so
 * disconnected valid regions are never bridged by a rectangular box.
 */
export function buildTerrainVolumeSupports(
  surface: TerrainMeshData,
  thicknessRatio = 0.12,
): TerrainVolumeSupportData {
  const emptySupport = (): TerrainSupportMeshData => ({
    positions: new Float32Array(0),
    indices: new Uint16Array(0),
    triangleCount: 0,
  });
  if (!Number.isFinite(thicknessRatio) || thicknessRatio <= 0 || thicknessRatio >= 1) {
    throw new RangeError("The terrain volume thickness ratio must be between 0 and 1.");
  }
  if (surface.triangleCount === 0 || surface.minimumElevationM === null) {
    return { walls: emptySupport(), base: emptySupport(), boundaryEdgeCount: 0, thicknessM: 0, baseElevationM: null };
  }

  const horizontalSpan = Math.min(
    surface.bounds.maxX - surface.bounds.minX,
    surface.bounds.maxZ - surface.bounds.minZ,
  );
  if (!Number.isFinite(horizontalSpan) || horizontalSpan <= 0) {
    return { walls: emptySupport(), base: emptySupport(), boundaryEdgeCount: 0, thicknessM: 0, baseElevationM: null };
  }

  const thicknessM = horizontalSpan * thicknessRatio;
  const baseElevationM = surface.minimumElevationM - thicknessM;
  const baseY = baseElevationM - surface.referenceElevationM;
  const vertexCount = surface.positions.length / 3;
  const basePositions = new Float32Array(surface.positions.length);
  for (let vertex = 0; vertex < vertexCount; vertex += 1) {
    const offset = vertex * 3;
    basePositions[offset] = surface.positions[offset];
    basePositions[offset + 1] = baseY;
    basePositions[offset + 2] = surface.positions[offset + 2];
  }

  const baseIndices: number[] = [];
  const edges = new Map<string, { a: number; b: number; count: number }>();
  const addEdge = (a: number, b: number) => {
    const key = a < b ? `${a}:${b}` : `${b}:${a}`;
    const edge = edges.get(key);
    if (edge) edge.count += 1;
    else edges.set(key, { a, b, count: 1 });
  };

  for (let offset = 0; offset + 2 < surface.indices.length; offset += 3) {
    const a = surface.indices[offset];
    const b = surface.indices[offset + 1];
    const c = surface.indices[offset + 2];
    if (a >= vertexCount || b >= vertexCount || c >= vertexCount || a === b || b === c || c === a) continue;
    if (triangleAreaSquared(surface.positions, a, b, c) <= 1e-10) continue;

    baseIndices.push(a, c, b);
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }

  const wallPositions: number[] = [];
  const wallIndices: number[] = [];
  let boundaryEdgeCount = 0;
  for (const edge of edges.values()) {
    if (edge.count !== 1) continue;
    const topA = edge.a;
    const topB = edge.b;
    const ax = surface.positions[topA * 3];
    const ay = surface.positions[topA * 3 + 1];
    const az = surface.positions[topA * 3 + 2];
    const bx = surface.positions[topB * 3];
    const by = surface.positions[topB * 3 + 1];
    const bz = surface.positions[topB * 3 + 2];
    const horizontalLengthSquared = (bx - ax) ** 2 + (bz - az) ** 2;
    if (!Number.isFinite(horizontalLengthSquared) || horizontalLengthSquared <= 1e-10) continue;

    const firstVertex = wallPositions.length / 3;
    wallPositions.push(ax, ay, az, bx, by, bz, ax, baseY, az, bx, baseY, bz);
    // Reverse the upward-facing triangle boundary so the side normal points out.
    wallIndices.push(firstVertex + 1, firstVertex, firstVertex + 2, firstVertex + 1, firstVertex + 2, firstVertex + 3);
    boundaryEdgeCount += 1;
  }

  return {
    walls: {
      positions: new Float32Array(wallPositions),
      indices: toIndexArray(wallIndices, wallPositions.length / 3),
      triangleCount: wallIndices.length / 3,
    },
    base: {
      positions: basePositions,
      indices: toIndexArray(baseIndices, vertexCount),
      triangleCount: baseIndices.length / 3,
    },
    boundaryEdgeCount,
    thicknessM,
    baseElevationM,
  };
}

export function projectGeometryToTexture(
  geometry: LocalPolygonGeometry,
  grid: TerrainGrid,
  width: number,
  height: number,
): TexturePolygon[] {
  const frame = terrainGridFrame(grid);
  const spanEast = frame.east - frame.west;
  const spanNorth = frame.north - frame.south;
  if (spanEast <= 0 || spanNorth <= 0 || width < 2 || height < 2) return [];
  const projectRing = (ring: Array<[number, number, ...number[]]>) => ring.map(([east, north]) => [
    (east - frame.west) / spanEast * (width - 1),
    (frame.north - north) / spanNorth * (height - 1),
  ] as [number, number]);
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  return polygons.map((polygon) => ({ rings: polygon.map(projectRing) }));
}
