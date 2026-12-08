import { useEffect, useMemo, useState } from "react";
import { GitCompareArrows, LoaderCircle, Scissors, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InfoTooltip } from "@/components/InfoTooltip";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { GeometryOperationPreview, GeometryOverlayOperation } from "@/hooks/useGeometryOperations";
import { formatArea, formatDistance } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType, type DrawingGeometryType } from "@/lib/geometry-types";
import {
  convertSimplificationToleranceValue,
  getSimplificationMetrics,
  MAX_SIMPLIFICATION_TOLERANCE_M,
  normalizeSimplificationTolerance,
  type SimplificationToleranceUnit,
} from "@/lib/geometry-simplification-state";
import {
  differenceAreaIds,
  MAX_GEOMETRY_OPERATION_AREAS,
  geometryOperationIdentityIsCurrent,
  geometryOperationSelectionIsValid,
  limitGeometryOperationSelection,
  normalizeGeometryOperationSelectionState,
  normalizeGeometryOperationSelection,
  transitionGeometryOperationSelection,
  toggleGeometryOperationArea,
} from "@/lib/geometry-operation-selection";

type GeometryOperationsPanelProps = {
  areas: DrawnElement[];
  initialSelectionIds?: string[];
  contextKey: string;
  preview: GeometryOperationPreview | null;
  onGeneratePreview: (operation: GeometryOverlayOperation, areaIds: string[], toleranceM?: number) => void;
  onConfirm: (operation: GeometryOverlayOperation, areaIds: string[], name: string, toleranceM?: number) => void;
  onClearPreview: () => void;
  onOpenSplit: () => void;
  canOpenSplit: boolean;
  onClose: () => void;
};

const operationDescriptions: Record<GeometryOverlayOperation, string> = {
  union: "Conserva toda la superficie y cuenta una sola vez las zonas compartidas.",
  intersection: "Conserva solo la superficie común a todas las áreas.",
  difference: "Conserva el área principal y resta la unión de las exclusiones.",
  symmetric_difference: "Conserva las partes exclusivas y elimina la superficie compartida.",
  convex_hull: "Crea el polígono convexo mínimo; puede cubrir zonas adicionales y elimina huecos y concavidades.",
  simplify: "Reduce vértices con preservación topológica; la tolerancia se mide en el plano EPSG:3857 del mapa.",
};

const operationLabels: Record<GeometryOverlayOperation, string> = {
  union: "Unión",
  intersection: "Intersección",
  difference: "Diferencia",
  symmetric_difference: "Diferencia simétrica",
  convex_hull: "Envolvente convexa",
  simplify: "Simplificación topológica",
};

const geometryLabels: Record<DrawingGeometryType, string> = {
  Point: "Punto",
  LineString: "Línea",
  Polygon: "Área",
  MultiPolygon: "Área compuesta",
};

const operations = Object.entries(operationLabels) as [GeometryOverlayOperation, string][];
const percentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2, signDisplay: "always" });
const reductionFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });

function sameAreaIds(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((id, index) => id === second[index]);
}

function elementHasGeoJSON(element: DrawnElement): boolean {
  if (element.geometryType === "Point") return element.geoJsonPoint?.type === "Point";
  if (element.geometryType === "LineString") return element.geoJsonLineString?.type === "LineString";
  return element.geoJsonGeometry?.type === element.geometryType;
}

export function GeometryOperationsPanel({
  areas,
  initialSelectionIds = [],
  contextKey,
  preview,
  onGeneratePreview,
  onConfirm,
  onClearPreview,
  onOpenSplit,
  canOpenSplit,
  onClose,
}: GeometryOperationsPanelProps) {
  const geometryElements = useMemo(() => areas.filter(elementHasGeoJSON), [areas]);
  const surfaceElements = useMemo(() => geometryElements.filter((element) => isSurfaceGeometryType(element.geometryType)), [geometryElements]);
  const selectedSeed = geometryElements.filter((element) => initialSelectionIds.includes(element.id));
  const seedUsesHull = selectedSeed.some((element) => !isSurfaceGeometryType(element.geometryType)) || selectedSeed.length < 2;
  const initialOperation: GeometryOverlayOperation = selectedSeed.length > 0
    ? seedUsesHull ? "convex_hull" : "union"
    : surfaceElements.length >= 2 ? "union" : "convex_hull";
  const initialAreaSeed = selectedSeed.length > 0
    ? selectedSeed.filter((element) => initialOperation === "convex_hull" || isSurfaceGeometryType(element.geometryType))
    : initialOperation === "convex_hull" ? geometryElements.slice(0, 1) : surfaceElements.slice(0, 2);
  const limitedInitialSelection = limitGeometryOperationSelection(initialAreaSeed.map((element) => element.id));
  const [selectedIds, setSelectedIds] = useState(() => limitedInitialSelection.selectedIds);
  const [mainAreaId, setMainAreaId] = useState(() => selectedSeed.find((element) => isSurfaceGeometryType(element.geometryType))?.id ?? surfaceElements[0]?.id ?? "");
  const [exclusionIds, setExclusionIds] = useState(() => {
    const mainId = selectedSeed.find((element) => isSurfaceGeometryType(element.geometryType))?.id ?? surfaceElements[0]?.id;
    return selectedSeed.filter((element) => isSurfaceGeometryType(element.geometryType) && element.id !== mainId).slice(0, 19).map((element) => element.id);
  });
  const [operation, setOperation] = useState<GeometryOverlayOperation>(initialOperation);
  const [toleranceValue, setToleranceValue] = useState("100");
  const [toleranceUnit, setToleranceUnit] = useState<SimplificationToleranceUnit>("m");
  const [name, setName] = useState("Resultado geométrico");
  const [selectionNotice, setSelectionNotice] = useState(() => limitedInitialSelection.omittedCount > 0
    ? `La selección incluye más de ${MAX_GEOMETRY_OPERATION_AREAS} elementos. Se han incluido ${MAX_GEOMETRY_OPERATION_AREAS}; cambia la selección para elegir otros.`
    : "");

  const availableElements = useMemo(() => operation === "convex_hull" ? geometryElements : surfaceElements, [geometryElements, operation, surfaceElements]);
  const availableIds = useMemo(() => new Set(availableElements.map((element) => element.id)), [availableElements]);
  const surfaceIds = useMemo(() => new Set(surfaceElements.map((element) => element.id)), [surfaceElements]);
  const selectionState = useMemo(
    () => normalizeGeometryOperationSelectionState({ selectedIds, mainAreaId, exclusionIds }, availableIds),
    [selectedIds, mainAreaId, exclusionIds, availableIds],
  );
  const activeSelection = operation === "difference"
    ? differenceAreaIds(selectionState.mainAreaId, selectionState.exclusionIds)
    : selectionState.selectedIds;
  const selectedAreas = activeSelection.map((id) => availableElements.find((element) => element.id === id)).filter((element): element is DrawnElement => Boolean(element));
  const toleranceM = normalizeSimplificationTolerance(toleranceValue, toleranceUnit);
  const currentIdentity = preview && preview.operation === operation && preview.contextKey === contextKey
    ? geometryOperationIdentityIsCurrent(preview, {
      operation,
      areaIds: activeSelection,
      areaGeometryRevisions: selectedAreas.map((area) => area.geometryRevision),
      areaGeometryTypes: selectedAreas.map((area) => area.geometryType),
      contextKey,
      ...(operation === "simplify" && toleranceM !== null ? { toleranceM } : {}),
    }, new Map(availableElements.map((area) => [area.id, area.geometryRevision])))
    : false;
  const currentPreview = currentIdentity && preview?.status === "preview" ? preview : null;
  const currentEmpty = currentIdentity && preview?.status === "empty" ? preview : null;
  const currentError = currentIdentity && preview?.status === "error" ? preview : null;
  const loading = currentIdentity && preview?.status === "loading";
  const resultWarnings = currentPreview?.warnings
    ?? currentEmpty?.warnings.filter((warning) => warning !== currentEmpty.message)
    ?? [];
  const selectionReady = geometryOperationSelectionIsValid(operation, activeSelection)
    && (operation !== "simplify" || toleranceM !== null);
  const simplificationMetrics = operation === "simplify" && currentPreview?.inputGeometryInfo && currentPreview.geometryInfo
    && Number.isInteger(currentPreview.inputVertexCount) && Number.isInteger(currentPreview.resultVertexCount)
    ? getSimplificationMetrics(
      currentPreview.inputVertexCount!,
      currentPreview.resultVertexCount!,
      currentPreview.inputGeometryInfo.area,
      currentPreview.geometryInfo.area,
    )
    : null;
  const hasVertexReduction = Boolean(simplificationMetrics && simplificationMetrics.removedVertices > 0);

  useEffect(() => {
    const changed = !sameAreaIds(selectedIds, selectionState.selectedIds)
      || mainAreaId !== selectionState.mainAreaId
      || !sameAreaIds(exclusionIds, selectionState.exclusionIds);
    if (!changed) return;
    setSelectedIds(selectionState.selectedIds);
    setMainAreaId(selectionState.mainAreaId);
    setExclusionIds(selectionState.exclusionIds);
    onClearPreview();
  }, [availableIds, selectedIds, mainAreaId, exclusionIds, selectionState, onClearPreview]);

  const updateOperation = (next: GeometryOverlayOperation) => {
    if (next === operation) return;
    const nextAvailableIds = new Set((next === "convex_hull" ? geometryElements : surfaceElements).map((element) => element.id));
    const removedCount = operation === "convex_hull" && next !== "convex_hull"
      ? selectionState.selectedIds.filter((id) => !surfaceIds.has(id)).length
      : 0;
    const nextState = transitionGeometryOperationSelection(operation, next, selectionState, nextAvailableIds);
    setSelectedIds(nextState.selectedIds);
    setMainAreaId(nextState.mainAreaId);
    setExclusionIds(nextState.exclusionIds);
    setOperation(next);
    setSelectionNotice(removedCount
      ? `Se retiraron ${removedCount} ${removedCount === 1 ? "punto o línea" : "puntos o líneas"}; esta operación solo admite áreas.`
      : "");
    onClearPreview();
  };

  const toggle = (id: string, difference = false) => {
    if (difference) {
      if (id === selectionState.mainAreaId) return;
      setExclusionIds((current) => toggleGeometryOperationArea(
        normalizeGeometryOperationSelection(current, availableIds, 19).filter((candidate) => candidate !== selectionState.mainAreaId),
        id,
        19,
      ));
    } else {
      setSelectedIds((current) => toggleGeometryOperationArea(normalizeGeometryOperationSelection(current, availableIds), id));
    }
    setSelectionNotice("");
    onClearPreview();
  };

  const chooseMainArea = (id: string) => {
    setMainAreaId(id);
    setExclusionIds((current) => normalizeGeometryOperationSelection(current, availableIds, 19).filter((candidate) => candidate !== id));
    setSelectionNotice("");
    onClearPreview();
  };

  const mainArea = surfaceElements.find((area) => area.id === selectionState.mainAreaId);

  return (
    <section className="geometry-operations-panel" aria-labelledby="geometry-operations-title">
      <div className="geometry-operations-heading">
        <div>
          <h3 id="geometry-operations-title"><GitCompareArrows size={15} aria-hidden="true" /> Operaciones geométricas</h3>
          <p>Vista previa temporal · resultado independiente</p>
        </div>
        <Button variant="ghost" size="icon" aria-label="Cerrar operaciones geométricas" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </Button>
      </div>

      {canOpenSplit && surfaceElements.length > 0 && (
        <Button variant="outline" size="small" onClick={onOpenSplit} title="Dibuja líneas temporales para preparar una división de superficie.">
          <Scissors size={14} aria-hidden="true" /> Dividir superficie
        </Button>
      )}

      <label className="geometry-operations-field" htmlFor="geometry-operation-type">
        <span>Operación</span>
        <select
          id="geometry-operation-type"
          value={operation}
          disabled={loading}
          onChange={(event) => updateOperation(event.currentTarget.value as GeometryOverlayOperation)}
        >
          {operations.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      <div className="geometry-operations-selection-summary">
        <span>{operation === "difference" && mainArea
          ? `Principal: ${mainArea.name} · ${selectionState.exclusionIds.length} exclusiones`
          : `${activeSelection.length} ${activeSelection.length === 1 ? "elemento seleccionado" : "elementos seleccionados"}`}</span>
        <InfoTooltip label={`Información sobre ${operationLabels[operation]}`}>
          {operationDescriptions[operation]}
        </InfoTooltip>
      </div>

      {operation === "simplify" && (
        <label className="geometry-operations-field" htmlFor="geometry-simplification-tolerance">
          <span>Tolerancia · máximo 50 km</span>
          <span className="geometry-operations-tolerance-row">
            <input
              id="geometry-simplification-tolerance"
              type="number"
              min={toleranceUnit === "km" ? "0.000001" : "0.001"}
              max={toleranceUnit === "km" ? MAX_SIMPLIFICATION_TOLERANCE_M / 1000 : MAX_SIMPLIFICATION_TOLERANCE_M}
              step="any"
              value={toleranceValue}
              aria-invalid={toleranceM === null}
              onChange={(event) => {
                setToleranceValue(event.currentTarget.value);
                onClearPreview();
              }}
            />
            <select
              aria-label="Unidad de tolerancia"
              value={toleranceUnit}
              onChange={(event) => {
                const nextUnit = event.currentTarget.value as SimplificationToleranceUnit;
                setToleranceValue((value) => convertSimplificationToleranceValue(value, toleranceUnit, nextUnit));
                setToleranceUnit(nextUnit);
                onClearPreview();
              }}
            >
              <option value="m">m</option>
              <option value="km">km</option>
            </select>
          </span>
          <small className="geometry-operations-tolerance-hint" title="EPSG:3857 es el plano proyectado del mapa; su escala y distorsión varían con la latitud.">
            Metros proyectados · distorsión según la latitud
          </small>
        </label>
      )}
      {operation === "simplify" && toleranceM === null && (
        <p className="geometry-operations-message geometry-operations-message--error" role="alert">
          Introduce una tolerancia mayor que 0 y hasta 50 km.
        </p>
      )}

      {operation === "difference" ? (
        <>
          <div className="geometry-operations-area-row">
            <label htmlFor="geometry-operation-main-area">Área principal</label>
            <select
              id="geometry-operation-main-area"
              value={selectionState.mainAreaId}
              disabled={loading}
              onChange={(event) => chooseMainArea(event.currentTarget.value)}
            >
              <option value="" disabled>Selecciona un área principal</option>
              {surfaceElements.map((area) => <option key={area.id} value={area.id}>{area.name}</option>)}
            </select>
          </div>
          <fieldset className="geometry-operations-area-picker" disabled={loading || !selectionState.mainAreaId}>
            <legend>Exclusiones · {selectionState.exclusionIds.length}/19</legend>
            <div className="geometry-operations-area-list">
              {surfaceElements.filter((area) => area.id !== selectionState.mainAreaId).map((area) => (
                <label key={area.id} className="geometry-operations-area-option">
                  <input
                    type="checkbox"
                    checked={selectionState.exclusionIds.includes(area.id)}
                    disabled={selectionState.exclusionIds.length >= 19 && !selectionState.exclusionIds.includes(area.id)}
                    onChange={() => toggle(area.id, true)}
                  />
                  <span className="geometry-operation-option-copy">
                    <span className="geometry-operation-option-name">{area.name}</span>
                    <small className="geometry-operation-option-type">{geometryLabels[area.geometryType]}</small>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </>
      ) : operation !== "convex_hull" && operation !== "simplify" && surfaceElements.length < 2 ? (
        <p className="geometry-operations-message">Se necesitan dos áreas disponibles.</p>
      ) : availableElements.length === 0 ? (
        <p className="geometry-operations-message">No hay geometrías válidas disponibles.</p>
      ) : (
        <fieldset className="geometry-operations-area-picker" disabled={loading}>
          <legend>
            {operation === "convex_hull" ? "Elementos" : operation === "simplify" ? "Superficies · elige una" : "Áreas"} · {activeSelection.length}/{operation === "symmetric_difference" ? "2" : operation === "simplify" ? "1" : "20"}
          </legend>
          <div className="geometry-operations-area-list">
            {availableElements.map((area) => (
              <label key={area.id} className="geometry-operations-area-option" title={`${area.name} · ${geometryLabels[area.geometryType]}`}>
                <input
                  type="checkbox"
                  checked={activeSelection.includes(area.id)}
                  disabled={
                    (!activeSelection.includes(area.id) && activeSelection.length >= 20)
                    || (operation === "symmetric_difference" && !activeSelection.includes(area.id) && activeSelection.length >= 2)
                  }
                  onChange={() => toggle(area.id)}
                />
                <span className="geometry-operation-option-copy">
                  <span className="geometry-operation-option-name">{area.name}</span>
                  <small className="geometry-operation-option-type">{geometryLabels[area.geometryType]}</small>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {selectionNotice && <p className="geometry-operations-message" role="status">{selectionNotice}</p>}

      <label className="geometry-operations-field" htmlFor="geometry-operation-result-name">
        <span>Nombre del área resultante</span>
        <input
          id="geometry-operation-result-name"
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </label>

      {currentError && <p className="geometry-operations-message geometry-operations-message--error" role="alert">{currentError.message}</p>}
      {currentEmpty && (
        <p className="geometry-operations-message geometry-operations-message--empty" role="status">{currentEmpty.message}</p>
      )}
      {loading && <p className="geometry-operations-message" role="status">Calculando la vista previa…</p>}
      {currentPreview?.geometryInfo && (
        <div className="geometry-operations-result" role="status">
          <strong>Vista previa · {operationLabels[operation]} · {activeSelection.length} {operation === "convex_hull" ? "elementos" : operation === "simplify" ? "superficie" : "áreas"}</strong>
          {operation === "simplify" && simplificationMetrics && currentPreview.inputGeometryInfo ? (
            <>
              <span>{simplificationMetrics.removedVertices > 0
                ? `${simplificationMetrics.inputVertices} → ${simplificationMetrics.resultVertices} vértices · ${simplificationMetrics.removedVertices} menos (${reductionFormat.format(simplificationMetrics.reductionPercent)}% de reducción)`
                : `${simplificationMetrics.inputVertices} vértices · sin reducción`}</span>
              <span>Superficie original {formatArea(currentPreview.inputGeometryInfo.area)} · resultante {formatArea(currentPreview.geometryInfo.area)}</span>
              <span>Variación de superficie {simplificationMetrics.areaDelta > 0 ? "aumento" : simplificationMetrics.areaDelta < 0 ? "reducción" : "sin cambio"} · {formatArea(Math.abs(simplificationMetrics.areaDelta))} ({percentFormat.format(simplificationMetrics.areaDeltaPercent)}%)</span>
              <span>Perímetro {formatDistance(currentPreview.inputGeometryInfo.perimeter)} → {formatDistance(currentPreview.geometryInfo.perimeter)}</span>
              <span>{currentPreview.geometryInfo.polygonCount} {currentPreview.geometryInfo.polygonCount === 1 ? "componente" : "componentes"} · tolerancia {formatDistance(currentPreview.toleranceM ?? toleranceM ?? 0)}</span>
            </>
          ) : (
            <>
              <span>Superficie {formatArea(currentPreview.geometryInfo.area)}</span>
              <span>Perímetro {formatDistance(currentPreview.geometryInfo.perimeter)}</span>
              <span>{currentPreview.geometryInfo.polygonCount} {currentPreview.geometryInfo.polygonCount === 1 ? "polígono" : "polígonos"}</span>
            </>
          )}
          {operation === "convex_hull" && currentPreview.resultVertexCount !== undefined && (
            <span>{currentPreview.resultVertexCount} vértices (incluye el cierre de anillos)</span>
          )}
          {currentPreview.processingCrs && (
            <span title="La topología se calcula en el plano EPSG:3857 del mapa; superficie y perímetro se estiman con una esfera.">
              Plano del mapa · {currentPreview.processingCrs}
            </span>
          )}
        </div>
      )}
      {resultWarnings.map((warning, index) => (
        <p className="geometry-operations-message" key={`${warning}-${index}`}>{warning}</p>
      ))}

      <div className="geometry-operations-actions">
        <Button
          variant="outline"
          size="small"
          disabled={!selectionReady || loading}
          onClick={() => onGeneratePreview(operation, activeSelection, operation === "simplify" ? toleranceM ?? undefined : undefined)}
        >
          {loading ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : <GitCompareArrows size={14} aria-hidden="true" />}
          {loading ? "Calculando…" : "Generar vista previa"}
        </Button>
        {currentPreview ? (
          <Button
            variant="primary"
            size="small"
            disabled={!name.trim() || (operation === "simplify" && !hasVertexReduction)}
            onClick={() => onConfirm(operation, activeSelection, name.trim(), operation === "simplify" ? toleranceM ?? undefined : undefined)}
          >
            <Sparkles size={14} aria-hidden="true" /> {operation === "simplify" && !hasVertexReduction ? "Sin reducción" : "Añadir área"}
          </Button>
        ) : loading ? (
          <Button variant="ghost" size="small" onClick={onClearPreview}><X size={14} aria-hidden="true" /> Cancelar</Button>
        ) : null}
      </div>
      {currentPreview && <Button variant="ghost" size="small" className="geometry-operations-clear" onClick={onClearPreview}>Cancelar vista previa</Button>}
    </section>
  );
}
