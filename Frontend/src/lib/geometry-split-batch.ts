import Collection from "ol/Collection.js";
import Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import MultiPolygon from "ol/geom/MultiPolygon.js";
import Polygon from "ol/geom/Polygon.js";
import GeoJSON from "ol/format/GeoJSON.js";
import type { ProjectionLike } from "ol/proj.js";
import VectorSource from "ol/source/Vector.js";
import { validateGeoJSONGeometry } from "./projects-api.ts";
import { MAX_SPLIT_AREA_NAME_LENGTH, MAX_SPLIT_RESULT_PIECES } from "./geometry-split-result.ts";
import type { GeoJSONSurfaceGeometry } from "./geometry-types.ts";

export type SurfaceGeometryBatchItem = {
  name: string;
  geometry: GeoJSONSurfaceGeometry;
};

export type PreparedSurfaceGeometryBatch = {
  features: Feature<Geometry>[];
  geometryTypes: Array<"Polygon" | "MultiPolygon">;
  nextId: number;
};

const geoJsonFormat = new GeoJSON();

export function prepareSurfaceGeometryBatch(
  items: SurfaceGeometryBatchItem[],
  projection: ProjectionLike,
  firstId: number,
): PreparedSurfaceGeometryBatch | null {
  if (!Array.isArray(items) || items.length < 1 || items.length > MAX_SPLIT_RESULT_PIECES
    || !Number.isSafeInteger(firstId) || firstId < 1) return null;

  try {
    const features: Feature<Geometry>[] = [];
    const geometryTypes: Array<"Polygon" | "MultiPolygon"> = [];
    items.forEach((item, index) => {
      if (!item || typeof item.name !== "string" || !item.name.trim()
        || Array.from(item.name.trim()).length > MAX_SPLIT_AREA_NAME_LENGTH) {
        throw new Error("invalid-name");
      }
      const geometryJson = validateGeoJSONGeometry(item.geometry);
      if (geometryJson.type !== "Polygon" && geometryJson.type !== "MultiPolygon") {
        throw new Error("invalid-type");
      }
      const geometry = geoJsonFormat.readGeometry(geometryJson, {
        dataProjection: "EPSG:4326",
        featureProjection: projection,
      });
      if (!(geometry instanceof Polygon) && !(geometry instanceof MultiPolygon)) throw new Error("invalid-geometry");
      if (geometry.getType() !== geometryJson.type || geometry.getCoordinates().length < 1
        || geometry.getExtent().some((coordinate) => !Number.isFinite(coordinate))) throw new Error("invalid-geometry");

      const feature = new Feature<Geometry>({ geometry });
      feature.setId(`drawing-${firstId + index}`);
      feature.set("name", item.name.trim());
      features.push(feature);
      geometryTypes.push(geometryJson.type);
    });
    return { features, geometryTypes, nextId: firstId + items.length };
  } catch {
    return null;
  }
}

/** Adds a prepared batch as one local transaction, restoring selection and inserted features on failure. */
export function insertPreparedSurfaceGeometryBatch(
  source: VectorSource<Feature<Geometry>>,
  selectedFeatures: Collection<Feature<Geometry>> | null,
  prepared: PreparedSurfaceGeometryBatch,
): string[] | null {
  const previousSelection = selectedFeatures?.getArray().slice() ?? [];
  try {
    if (prepared.features.some((feature) => source.getFeatureById(String(feature.getId())))) return null;
    source.addFeatures(prepared.features);
    const inserted = prepared.features.every((feature) => source.getFeatureById(String(feature.getId())) === feature);
    if (!inserted) throw new Error("batch-not-inserted");
    selectedFeatures?.clear();
    prepared.features.forEach((feature) => selectedFeatures?.push(feature));
    return prepared.features.map((feature) => String(feature.getId()));
  } catch {
    prepared.features.forEach((feature) => {
      const existing = source.getFeatureById(String(feature.getId()));
      if (existing === feature) source.removeFeature(feature);
    });
    selectedFeatures?.clear();
    previousSelection.forEach((feature) => {
      if (source.getFeatureById(String(feature.getId())) === feature) selectedFeatures?.push(feature);
    });
    return null;
  }
}
