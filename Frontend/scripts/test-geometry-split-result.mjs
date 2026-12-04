import assert from "node:assert/strict";
import { test } from "node:test";
import Collection from "ol/Collection.js";
import Feature from "ol/Feature.js";
import Polygon from "ol/geom/Polygon.js";
import Point from "ol/geom/Point.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import {
  createSplitPieceNames,
  maximumSplitBaseNameLength,
  parseGeometrySplitResponseText,
  splitRequestCanPublish,
  splitRequestIsCurrent,
  validateGeometrySplitResponse,
  validateSplitApiError,
} from "../src/lib/geometry-split-result.ts";
import { createGeometrySplitSnapshot } from "../src/lib/geometry-split-state.ts";
import {
  insertPreparedSurfaceGeometryBatch,
  prepareSurfaceGeometryBatch,
} from "../src/lib/geometry-split-batch.ts";
import { splitPieceStyles } from "../src/lib/geometry-split-style.ts";
import { synchronizeSplitCutVisibility } from "../src/lib/geometry-split-visibility.ts";
import { publishSplitPreviewFeatures } from "../src/lib/geometry-split-preview.ts";

const sourceGeometry = {
  type: "Polygon",
  coordinates: [[[25, 35], [25.01, 35], [25.01, 35.01], [25, 35.01], [25, 35]]],
};
const leftPiece = {
  type: "Polygon",
  coordinates: [[[25, 35], [25.005, 35], [25.005, 35.01], [25, 35.01], [25, 35]]],
};
const rightPiece = {
  type: "Polygon",
  coordinates: [[[25.005, 35], [25.01, 35], [25.01, 35.01], [25.005, 35.01], [25.005, 35]]],
};
const snapshot = createGeometrySplitSnapshot(
  { id: "source-1", name: "Área QA", geometryType: "Polygon", geometryRevision: 7, geometry: sourceGeometry },
  [{ id: "cut-1", name: "Corte 1", geometry: { type: "LineString", coordinates: [[25.005, 34.99], [25.005, 35.02]] } }],
  {
    sourceId: "source-1", sourceType: "Polygon", sourceRevision: 7, projectId: "project-1",
    contextKey: "project:project-1:workspace", sessionGeneration: "session-1", cutCollectionRevision: 1,
    cuts: [{ id: "cut-1", geometry: { type: "LineString", coordinates: [[25.005, 34.99], [25.005, 35.02]] } }],
  },
);
assert.ok(snapshot);

const success = () => ({
  operation: "split",
  result_status: "success",
  source_geometry_type: "Polygon",
  source_component_count: 1,
  processing_crs: "EPSG:3857",
  piece_count: 2,
  total_vertex_count: 10,
  pieces: [
    { piece_index: 1, geometry: structuredClone(leftPiece), result_geometry_type: "Polygon", vertex_count: 5 },
    { piece_index: 2, geometry: structuredClone(rightPiece), result_geometry_type: "Polygon", vertex_count: 5 },
  ],
  warnings: [],
});

test("validates ordered Polygon pieces, closed-ring API positions, and spherical metrics", () => {
  const result = validateGeometrySplitResponse(success(), snapshot);
  assert.equal(result.status, "success");
  assert.equal(result.pieceCount, 2);
  assert.equal(result.totalVertexCount, 10);
  assert.ok(result.totalAreaM2 > 0);
  assert.equal(result.pieces[0].apiVertexCount, 5);
  assert.equal(result.pieces[0].geometryInfo.vertices, 4);
  assert.equal(result.pieces[0].geometryInfo.geometryType, "Polygon");
});

test("accepts only a coherent empty no_split response and preserves readable warnings", () => {
  const response = {
    operation: "split", result_status: "no_split", source_geometry_type: "Polygon", source_component_count: 1,
    processing_crs: "EPSG:3857", piece_count: 0, total_vertex_count: 0, pieces: [], warnings: ["El corte queda fuera."],
  };
  const result = validateGeometrySplitResponse(response, snapshot);
  assert.equal(result.status, "no_split");
  assert.deepEqual(result.warnings, ["El corte queda fuera."]);
  assert.throws(() => validateGeometrySplitResponse({ ...response, piece_count: 1 }, snapshot), /incompatibles/);
  assert.throws(() => validateGeometrySplitResponse({ ...response, pieces: [{}] }, snapshot), /incompatibles/);
});

test("rejects malformed, unordered, oversized, or unrepresentable result payloads as a whole", () => {
  const wrongOperation = success(); wrongOperation.operation = "buffer";
  assert.throws(() => validateGeometrySplitResponse(wrongOperation, snapshot), /inesperada/);

  const unordered = success(); unordered.pieces[1].piece_index = 1;
  assert.throws(() => validateGeometrySplitResponse(unordered, snapshot), /índices/);

  const wrongVertexCount = success(); wrongVertexCount.pieces[0].vertex_count = 4;
  assert.throws(() => validateGeometrySplitResponse(wrongVertexCount, snapshot), /recuento de posiciones/);

  const openRing = success(); openRing.pieces[0].geometry.coordinates[0].pop();
  assert.throws(() => validateGeometrySplitResponse(openRing, snapshot), /inválida/);

  const highLatitude = success();
  highLatitude.pieces[0].geometry.coordinates[0] = [[25, 85.0511287798066], [25.1, 85], [25.1, 85.01], [25, 85.0511287798066]];
  assert.throws(() => validateGeometrySplitResponse(highLatitude, snapshot), /latitud/);

  const overCount = success(); overCount.piece_count = 101; overCount.pieces = Array.from({ length: 101 }, (_, index) => ({
    piece_index: index + 1, geometry: structuredClone(leftPiece), result_geometry_type: "Polygon", vertex_count: 5,
  }));
  assert.throws(() => validateGeometrySplitResponse(overCount, snapshot), /número de piezas/);

  const overVertices = success(); overVertices.total_vertex_count = 50_001;
  assert.throws(() => validateGeometrySplitResponse(overVertices, snapshot), /presupuesto de vértices/);
});

test("bounds response text, names, status errors, and request generations", () => {
  assert.deepEqual(parseGeometrySplitResponseText('{"operation":"split"}'), { operation: "split" });
  assert.throws(() => parseGeometrySplitResponseText("{"), /JSON no válida/);
  assert.throws(() => parseGeometrySplitResponseText(" ".repeat(6 * 1024 * 1024 + 1)), /tamaño admitido/);

  const maxBase = maximumSplitBaseNameLength(100);
  assert.equal(createSplitPieceNames("A".repeat(maxBase), 100).at(-1), `${"A".repeat(maxBase)} — Pieza 100`);
  assert.equal(createSplitPieceNames("😀".repeat(maxBase + 1), 100), null);
  assert.equal(createSplitPieceNames("  ", 2), null);

  assert.match(validateSplitApiError(422, null), /no pudo dividir/);
  assert.match(validateSplitApiError(403, null), /rechazó el acceso/);
  assert.match(validateSplitApiError(413, null), /tamaño admitido/);
  assert.equal(validateSplitApiError(503, { detail: "El motor no está disponible." }), "El motor no está disponible.");
  assert.equal(validateSplitApiError(401, { detail: "x".repeat(301) }), "La sesión GIS caducó. Se comprobará de nuevo antes de continuar.");

  assert.equal(splitRequestIsCurrent({ token: 8, identityKey: "same" }, { token: 8, identityKey: "same" }), true);
  assert.equal(splitRequestIsCurrent({ token: 8, identityKey: "old" }, { token: 9, identityKey: "new" }), false);
  const pending = { token: 10, identityKey: "project-a:source-1:cuts-2" };
  assert.equal(splitRequestCanPublish(pending, pending, false, pending.identityKey), true);
  assert.equal(splitRequestCanPublish(pending, null, false, pending.identityKey), false);
  assert.equal(splitRequestCanPublish(pending, { token: 11, identityKey: pending.identityKey }, false, pending.identityKey), false);
  assert.equal(splitRequestCanPublish(pending, pending, true, pending.identityKey), false);
  assert.equal(splitRequestCanPublish(pending, pending, false, "project-b:source-1:cuts-2"), false);
  assert.equal(splitRequestCanPublish(pending, pending, false, "project-a:source-1:cuts-3"), false);
});

test("prepares and inserts a complete local batch while preserving existing features and selecting all pieces", () => {
  const source = new VectorSource();
  const manual = new Feature({ geometry: new Point([0, 0]) });
  manual.setId("drawing-1");
  source.addFeature(manual);
  const selected = new Collection([manual]);
  const prepared = prepareSurfaceGeometryBatch([
    { name: "Área QA — Pieza 1", geometry: leftPiece },
    { name: "Área QA — Pieza 2", geometry: rightPiece },
  ], "EPSG:3857", 2);
  assert.ok(prepared);
  assert.deepEqual(prepared.geometryTypes, ["Polygon", "Polygon"]);
  assert.equal(prepared.nextId, 4);
  assert.deepEqual(insertPreparedSurfaceGeometryBatch(source, selected, prepared), ["drawing-2", "drawing-3"]);
  assert.equal(source.getFeatures().length, 3);
  assert.equal(source.getFeatureById("drawing-1"), manual);
  assert.deepEqual(selected.getArray().map((feature) => feature.getId()), ["drawing-2", "drawing-3"]);
});

test("rejects a preparation atomically and rolls back a partially inserted batch with selection restored", () => {
  const manual = new Feature({ geometry: new Point([0, 0]) });
  manual.setId("drawing-1");
  const invalid = prepareSurfaceGeometryBatch([
    { name: "Área QA — Pieza 1", geometry: leftPiece },
    { name: " ", geometry: rightPiece },
  ], "EPSG:3857", 2);
  assert.equal(invalid, null);

  class PartialFailureSource extends VectorSource {
    addFeatures(features) {
      super.addFeatures(features.slice(0, 1));
      throw new Error("fixture insertion failure");
    }
  }
  const source = new PartialFailureSource();
  source.addFeature(manual);
  const selected = new Collection([manual]);
  const prepared = prepareSurfaceGeometryBatch([
    { name: "Área QA — Pieza 1", geometry: leftPiece },
    { name: "Área QA — Pieza 2", geometry: rightPiece },
  ], "EPSG:3857", 2);
  assert.ok(prepared);
  assert.equal(insertPreparedSurfaceGeometryBatch(source, selected, prepared), null);
  assert.deepEqual(source.getFeatures(), [manual]);
  assert.deepEqual(selected.getArray(), [manual]);
});

test("cached piece labels resolve against each current preview feature and preserve highlight styling", () => {
  const firstPolygon = new Polygon([[[0, 0], [8, 0], [8, 8], [0, 8], [0, 0]]]);
  const secondPolygon = new Polygon([[[100, 50], [102, 50], [102, 52], [100, 52], [100, 50]]]);
  const firstFeature = new Feature({ geometry: firstPolygon });
  const secondFeature = new Feature({ geometry: secondPolygon });
  firstFeature.set("pieceIndex", 1);
  secondFeature.set("pieceIndex", 1);

  const firstStyles = splitPieceStyles(firstFeature);
  const secondStyles = splitPieceStyles(secondFeature);
  assert.strictEqual(secondStyles, firstStyles, "the cache may reuse style objects, but not a previous geometry");
  const labelPoint = secondStyles[1].getGeometryFunction()(secondFeature);
  assert.ok(labelPoint instanceof Point);
  assert.deepEqual(labelPoint.getCoordinates(), secondPolygon.getInteriorPoint().getCoordinates());
  assert.notDeepEqual(labelPoint.getCoordinates(), firstPolygon.getInteriorPoint().getCoordinates());
  assert.equal(secondStyles[1].getText()?.getText(), "1");

  secondFeature.set("highlighted", true);
  const highlightedStyles = splitPieceStyles(secondFeature);
  assert.notStrictEqual(highlightedStyles, secondStyles);
  assert.equal(highlightedStyles[0].getFill()?.getColor(), "rgba(255, 215, 72, 0.48)");
  assert.equal(highlightedStyles[0].getStroke()?.getColor(), "#ffd748");
  const highlightedLabelPoint = highlightedStyles[1].getGeometryFunction()(secondFeature);
  assert.ok(highlightedLabelPoint instanceof Point);
  assert.deepEqual(highlightedLabelPoint.getCoordinates(), secondPolygon.getInteriorPoint().getCoordinates());
});

test("restoring split preparation synchronizes React visibility and the OpenLayers cut layer", () => {
  const layer = new VectorLayer({ source: new VectorSource(), visible: true });
  let stateVisible = true;
  let refVisible = true;
  const publish = (visible, displayAllowed = true) => {
    refVisible = visible;
    synchronizeSplitCutVisibility(layer, visible, displayAllowed, (next) => { stateVisible = next; });
    assert.equal(stateVisible, refVisible);
    assert.equal(layer.getVisible(), displayAllowed && refVisible);
  };

  publish(false);
  for (const transition of ["discard preview", "start new cut", "remove cut", "invalidate result", "cancel request", "no_split", "error"]) {
    assert.ok(transition);
    publish(true);
  }
  publish(true, false); // a closed or incompatible workspace remembers visibility without showing the layer
  assert.equal(stateVisible, true);
  assert.equal(layer.getVisible(), false);
});

test("a partial preview feature insertion is rolled back before result publication", () => {
  const source = new VectorSource();
  const layer = new VectorLayer({ source, visible: false });
  const first = new Feature({ geometry: new Polygon([[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]) });
  const second = new Feature({ geometry: new Polygon([[[2, 0], [3, 0], [3, 1], [2, 1], [2, 0]]]) });
  const addFeatures = source.addFeatures.bind(source);
  source.addFeatures = (features) => {
    addFeatures([features[0]]);
    throw new Error("controlled partial insertion failure");
  };
  let resultPublished = false;

  assert.throws(() => publishSplitPreviewFeatures(source, layer, [first, second], () => { resultPublished = true; }), /controlled partial insertion failure/);
  assert.equal(source.getFeatures().length, 0);
  assert.equal(layer.getVisible(), false);
  assert.equal(resultPublished, false);
});
