import { useEffect, useMemo, useState } from "react";
import { GitCompareArrows, LoaderCircle, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { GeometryOperationPreview, GeometryOverlayOperation } from "@/hooks/useGeometryOperations";
import { formatArea, formatDistance } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType } from "@/lib/geometry-types";
import {
  differenceAreaIds,
  geometryOperationIdentityIsCurrent,
  geometryOperationSelectionIsValid,
  normalizeGeometryOperationSelectionState,
  normalizeGeometryOperationSelection,
  transitionGeometryOperationSelection,
  toggleGeometryOperationArea,
} from "@/lib/geometry-operation-selection";

type GeometryOperationsPanelProps = {
  areas: DrawnElement[];
  contextKey: string;
  preview: GeometryOperationPreview | null;
  onGeneratePreview: (operation: GeometryOverlayOperation, areaIds: string[]) => void;
  onConfirm: (operation: GeometryOverlayOperation, areaIds: string[], name: string) => void;
  onClearPreview: () => void;
  onClose: () => void;
};

const operationDescriptions: Record<GeometryOverlayOperation, string> = {
  union: "Conserva toda la superficie y cuenta una sola vez las zonas compartidas.",
  intersection: "Conserva solo la superficie común a todas las áreas.",
  difference: "Conserva el área principal y resta la unión de las exclusiones.",
  symmetric_difference: "Conserva las partes exclusivas y elimina la superficie compartida.",
};

const operationLabels: Record<GeometryOverlayOperation, string> = {
  union: "Unión",
  intersection: "Intersección",
  difference: "Diferencia",
  symmetric_difference: "Diferencia simétrica",
};

const operations = Object.entries(operationLabels) as [GeometryOverlayOperation, string][];

function sameAreaIds(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((id, index) => id === second[index]);
}

export function GeometryOperationsPanel({
  areas,
  contextKey,
  preview,
  onGeneratePreview,
  onConfirm,
  onClearPreview,
  onClose,
}: GeometryOperationsPanelProps) {
  const eligibleAreas = areas.filter((area) => isSurfaceGeometryType(area.geometryType) && area.geoJsonGeometry);
  const availableIds = useMemo(
    () => new Set(areas.filter((area) => isSurfaceGeometryType(area.geometryType) && area.geoJsonGeometry).map((area) => area.id)),
    [areas],
  );
  const [selectedIds, setSelectedIds] = useState(eligibleAreas.slice(0, 2).map((area) => area.id));
  const [mainAreaId, setMainAreaId] = useState(eligibleAreas[0]?.id ?? "");
  const [exclusionIds, setExclusionIds] = useState(eligibleAreas.filter((area) => area.id !== eligibleAreas[0]?.id).slice(0, 1).map((area) => area.id));
  const [operation, setOperation] = useState<GeometryOverlayOperation>("union");
  const [name, setName] = useState("Resultado geométrico");

  const selectionState = useMemo(
    () => normalizeGeometryOperationSelectionState({ selectedIds, mainAreaId, exclusionIds }, availableIds),
    [selectedIds, mainAreaId, exclusionIds, availableIds],
  );
  const activeSelection = operation === "difference"
    ? differenceAreaIds(selectionState.mainAreaId, selectionState.exclusionIds)
    : selectionState.selectedIds;
  const selectedAreas = activeSelection.map((id) => eligibleAreas.find((area) => area.id === id)).filter((area): area is DrawnElement => Boolean(area));
  const currentIdentity = preview && preview.operation === operation && preview.contextKey === contextKey
    ? geometryOperationIdentityIsCurrent(preview, {
      operation,
      areaIds: activeSelection,
      areaGeometryRevisions: selectedAreas.map((area) => area.geometryRevision),
      contextKey,
    }, new Map(eligibleAreas.map((area) => [area.id, area.geometryRevision])))
    : false;
  const currentPreview = currentIdentity && preview?.status === "preview" ? preview : null;
  const currentEmpty = currentIdentity && preview?.status === "empty" ? preview : null;
  const loading = currentIdentity && preview?.status === "loading";
  const selectionReady = geometryOperationSelectionIsValid(operation, activeSelection);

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
    const nextState = transitionGeometryOperationSelection(operation, next, selectionState, availableIds);
    setSelectedIds(nextState.selectedIds);
    setMainAreaId(nextState.mainAreaId);
    setExclusionIds(nextState.exclusionIds);
    setOperation(next);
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
    onClearPreview();
  };

  const chooseMainArea = (id: string) => {
    setMainAreaId(id);
    setExclusionIds((current) => normalizeGeometryOperationSelection(current, availableIds, 19).filter((candidate) => candidate !== id));
    onClearPreview();
  };

  const mainArea = eligibleAreas.find((area) => area.id === selectionState.mainAreaId);
  const exactDescription = operation !== "difference"
    ? operationDescriptions[operation]
    : !mainArea
      ? "Elige un área principal para definir la diferencia."
      : selectionState.exclusionIds.length === 0
        ? `Área principal: «${mainArea.name}». Elige al menos una exclusión.`
        : `Conserva «${mainArea.name}» y resta ${selectionState.exclusionIds.length} ${selectionState.exclusionIds.length === 1 ? "exclusión" : "exclusiones"}.`;

  return (
    <section className="geometry-operations-panel" aria-labelledby="geometry-operations-title">
      <div className="geometry-operations-heading">
        <div>
          <h3 id="geometry-operations-title"><GitCompareArrows size={15} aria-hidden="true" /> Operaciones geométricas</h3>
          <p>Resultado independiente · máximo 20 áreas</p>
        </div>
        <Button variant="ghost" size="icon" aria-label="Cerrar operaciones geométricas" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </Button>
      </div>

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
      <p className="geometry-operations-description" title={operationDescriptions[operation]}>{exactDescription}</p>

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
              {eligibleAreas.map((area) => <option key={area.id} value={area.id}>{area.name}</option>)}
            </select>
          </div>
          <fieldset className="geometry-operations-area-picker" disabled={loading || !selectionState.mainAreaId}>
            <legend>Exclusiones · {selectionState.exclusionIds.length}/19</legend>
            <div className="geometry-operations-area-list">
              {eligibleAreas.filter((area) => area.id !== selectionState.mainAreaId).map((area) => (
                <label key={area.id} className="geometry-operations-area-option">
                  <input
                    type="checkbox"
                    checked={selectionState.exclusionIds.includes(area.id)}
                    disabled={selectionState.exclusionIds.length >= 19 && !selectionState.exclusionIds.includes(area.id)}
                    onChange={() => toggle(area.id, true)}
                  />
                  <span>{area.name}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </>
      ) : eligibleAreas.length < 2 ? (
        <p className="geometry-operations-message">Se necesitan dos áreas disponibles.</p>
      ) : (
        <fieldset className="geometry-operations-area-picker" disabled={loading}>
          <legend>
            Áreas · {activeSelection.length}{operation === "symmetric_difference" ? "/2" : "/20"}
          </legend>
          <div className="geometry-operations-area-list">
            {eligibleAreas.map((area) => (
              <label key={area.id} className="geometry-operations-area-option">
                <input
                  type="checkbox"
                  checked={activeSelection.includes(area.id)}
                  disabled={
                    (!activeSelection.includes(area.id) && activeSelection.length >= 20)
                    || (operation === "symmetric_difference" && !activeSelection.includes(area.id) && activeSelection.length >= 2)
                  }
                  onChange={() => toggle(area.id)}
                />
                <span>{area.name}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <label className="geometry-operations-field" htmlFor="geometry-operation-result-name">
        <span>Nombre del área resultante</span>
        <input
          id="geometry-operation-result-name"
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </label>

      {preview?.status === "error" && <p className="geometry-operations-message geometry-operations-message--error" role="alert">{preview.message}</p>}
      {currentEmpty && (
        <p className="geometry-operations-message geometry-operations-message--empty" role="status">{currentEmpty.message}</p>
      )}
      {loading && <p className="geometry-operations-message" role="status">Calculando la vista previa…</p>}
      {currentPreview?.geometryInfo && (
        <div className="geometry-operations-result" role="status">
          <strong>Vista previa · {operationLabels[operation]} · {activeSelection.length} áreas</strong>
          <span>Superficie {formatArea(currentPreview.geometryInfo.area)}</span>
          <span>Perímetro {formatDistance(currentPreview.geometryInfo.perimeter)}</span>
          <span>{currentPreview.geometryInfo.polygonCount} {currentPreview.geometryInfo.polygonCount === 1 ? "polígono" : "polígonos"}</span>
          {currentPreview.processingCrs && (
            <span title="La topología se calcula en el plano EPSG:3857 del mapa; superficie y perímetro se estiman con una esfera.">
              Plano del mapa · {currentPreview.processingCrs}
            </span>
          )}
        </div>
      )}
      {(currentPreview?.warnings ?? currentEmpty?.warnings ?? []).map((warning, index) => (
        <p className="geometry-operations-message" key={`${warning}-${index}`}>{warning}</p>
      ))}

      <div className="geometry-operations-actions">
        <Button
          variant="outline"
          size="small"
          disabled={!selectionReady || loading}
          onClick={() => onGeneratePreview(operation, activeSelection)}
        >
          {loading ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : <GitCompareArrows size={14} aria-hidden="true" />}
          {loading ? "Calculando…" : "Generar vista previa"}
        </Button>
        {currentPreview ? (
          <Button
            variant="primary"
            size="small"
            disabled={!name.trim()}
            onClick={() => onConfirm(operation, activeSelection, name.trim())}
          >
            <Sparkles size={14} aria-hidden="true" /> Añadir área
          </Button>
        ) : loading ? (
          <Button variant="ghost" size="small" onClick={onClearPreview}><X size={14} aria-hidden="true" /> Cancelar</Button>
        ) : null}
      </div>
      {currentPreview && <Button variant="ghost" size="small" className="geometry-operations-clear" onClick={onClearPreview}>Cancelar vista previa</Button>}
    </section>
  );
}
