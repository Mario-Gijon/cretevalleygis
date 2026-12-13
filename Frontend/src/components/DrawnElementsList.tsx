import { useEffect, useMemo, useState } from "react";
import { Check, Ellipsis, Focus, GitCompareArrows, MapPin, Pencil, Pentagon, Route, Scale, Trash2, X } from "lucide-react";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import { formatArea, formatCoordinate, formatDistance } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType } from "@/lib/geometry-types";
import type { PersistenceView } from "@/hooks/useGeometryPersistence";
import type { StoredGeometry } from "@/lib/projects-api";
import { GeometryPersistenceActions } from "@/components/GeometryPersistenceActions";

type DrawnElementsListProps = {
  elements: DrawnElement[];
  selectedIds: string[];
  previewsAvailable?: boolean;
  onFitElements: () => void;
  onFocus: (id: string) => void;
  onEditGeometry?: (id: string) => void;
  onRename: (id: string, name: string) => void;
  onDelete: (id: string) => void;
  onCompare: (areaIds?: string[]) => void;
  onGeometryOperations: (elementIds?: string[]) => void;
  activeProjectId?: string | null;
  persistenceFor?: (element: DrawnElement) => PersistenceView;
  onSave?: (element: DrawnElement) => void;
  onReconcile?: (element: DrawnElement) => void;
  onUseRemote?: (element: DrawnElement) => void;
  onKeepLocal?: (element: DrawnElement) => void;
  onSaveAsNew?: (element: DrawnElement) => void;
  onRetryUncertain?: (element: DrawnElement) => void;
  onRetryDelete?: (element: DrawnElement) => void;
  onConfirmRemoteDelete?: (element: DrawnElement) => void;
  onAssociateCandidate?: (element: DrawnElement, candidate: StoredGeometry) => void;
  onRemoveLocal?: (element: DrawnElement) => void;
};

const geometryLabels = {
  Point: "Punto",
  LineString: "Línea",
  Polygon: "Área",
  MultiPolygon: "Área compuesta",
} as const;

export function DrawnElementsList({ elements, selectedIds, previewsAvailable = true, onFitElements, onFocus, onEditGeometry, onRename, onDelete, onCompare, onGeometryOperations, activeProjectId = null, persistenceFor, onSave, onReconcile, onUseRemote, onKeepLocal, onSaveAsNew, onRetryUncertain, onRetryDelete, onConfirmRemoteDelete, onAssociateCandidate, onRemoveLocal }: DrawnElementsListProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [actionSelectedIds, setActionSelectedIds] = useState<string[]>([]);
  const selectedActionAreas = useMemo(() => elements.filter((element) => actionSelectedIds.includes(element.id)
    && isSurfaceGeometryType(element.geometryType)), [actionSelectedIds, elements]);
  const actionSelectionSummary = `${actionSelectedIds.length} seleccionados`;
  useEffect(() => {
    const availableIds = new Set(elements.map((element) => element.id));
    setActionSelectedIds((current) => current.filter((id) => availableIds.has(id)));
  }, [elements]);

  useEffect(() => {
    setActionSelectedIds([]);
  }, [activeProjectId]);

  return (
    <section className="drawn-elements-section" aria-labelledby="drawn-elements-title">
      <div className="drawn-elements-heading">
        <div className="drawn-elements-heading-title">
          <h2 className="eyebrow" id="drawn-elements-title">ÁREAS Y ELEMENTOS</h2>
          {elements.length > 0 && <span className="drawn-elements-count" aria-label={`${elements.length} elementos`}>{elements.length}</span>}
        </div>
        {elements.length > 0 && <button type="button" className="drawn-elements-fit" title="Encuadrar todas las geometrías" aria-label="Encuadrar todas las geometrías" onClick={onFitElements}><Focus size={16} aria-hidden="true" /></button>}
      </div>
      {actionSelectedIds.length > 0 && elements.length > 0 && (
        <div className="drawn-elements-action-footer" aria-label="Acciones para la selección">
          <span>{actionSelectionSummary}</span>
          {selectedActionAreas.length >= 2 && <button type="button" className="drawn-elements-action-button"
            onClick={() => onCompare(selectedActionAreas.map((element) => element.id))}>
            <Scale size={13} aria-hidden="true" /> Comparar
          </button>}
          <button type="button" className="drawn-elements-action-button" disabled={!previewsAvailable || elements.length === 0}
            title={!previewsAvailable ? "Vuelve a 2D para previsualizar operaciones geométricas." : undefined}
            onClick={() => onGeometryOperations(actionSelectedIds)}>
            <GitCompareArrows size={13} aria-hidden="true" /> Operaciones
          </button>
          <button type="button" className="drawn-elements-clear-selection" title="Limpiar selección" aria-label="Limpiar selección" onClick={() => setActionSelectedIds([])}><X size={15} aria-hidden="true" /></button>
        </div>
      )}
      {elements.length >= 1 && !previewsAvailable && (
        <p className="geometry-preview-availability">Vuelve a 2D para previsualizar operaciones geométricas.</p>
      )}
      {elements.length === 0 ? (
        <p className="drawn-elements-empty">Dibuja un punto, una línea o un área para empezar.</p>
      ) : (
        <ul className="drawn-elements-list">
          {elements.map((element) => {
            const Icon = element.geometryType === "Point" ? MapPin : element.geometryType === "LineString" ? Route : Pentagon;
            const measure = element.geometryInfo?.kind === "Point"
              ? `${formatCoordinate(element.geometryInfo.latitude, "N", "S")} · ${formatCoordinate(element.geometryInfo.longitude, "E", "O")}`
              : element.geometryInfo?.kind === "LineString"
                ? formatDistance(element.geometryInfo.length)
                : element.geometryInfo?.kind === "Area"
                  ? formatArea(element.geometryInfo.area)
                  : null;
            return (
              <li className="drawn-element-card" key={element.id}>
                {editingId === element.id ? (
                  <form
                    className="drawn-element-rename"
                    onSubmit={(event) => {
                      event.preventDefault();
                      onRename(element.id, draftName);
                      setEditingId(null);
                    }}
                  >
                    <label className="sr-only" htmlFor={`rename-${element.id}`}>Nombre del elemento</label>
                    <input id={`rename-${element.id}`} autoFocus value={draftName} maxLength={80} onChange={(event) => setDraftName(event.currentTarget.value)} />
                    <button type="submit" aria-label="Guardar nombre"><Check size={15} /></button>
                    <button type="button" aria-label="Cancelar" onClick={() => setEditingId(null)}><X size={15} /></button>
                  </form>
                ) : (
                  <div className="drawn-element-row">
                    <input
                      className="drawn-element-select-checkbox"
                      type="checkbox"
                      checked={actionSelectedIds.includes(element.id)}
                      aria-label={`Seleccionar ${geometryLabels[element.geometryType].toLocaleLowerCase("es")} ${element.name}`}
                      onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setActionSelectedIds((current) => checked ? [...current, element.id] : current.filter((id) => id !== element.id));
                      }}
                    />
                    <button
                      type="button"
                      className="drawn-element-button"
                      aria-pressed={selectedIds.includes(element.id)}
                      aria-label={`Abrir propiedades de ${element.name}`}
                      onClick={() => onFocus(element.id)}
                    >
                      <span className="drawn-element-icon" aria-hidden="true"><Icon size={16} /></span>
                      <span className="drawn-element-copy">
                        <span className="drawn-element-name">{element.name}</span>
                        <span className="drawn-element-meta">
                          <span className="drawn-element-type">{geometryLabels[element.geometryType]}</span>
                          {element.geometryInfo?.kind === "Area" && element.geometryType === "MultiPolygon" && (
                            <span className="drawn-element-measure">{element.geometryInfo.polygonCount} polígonos</span>
                          )}
                          {measure && <span className="drawn-element-measure">{measure}</span>}
                        </span>
                      </span>
                    </button>
                    {persistenceFor && (
                      <GeometryPersistenceActions
                        compact
                        state={persistenceFor(element)}
                        persistent={Boolean(activeProjectId)}
                        onSave={() => onSave?.(element)}
                        onReconcile={() => onReconcile?.(element)}
                        onUseRemote={() => onUseRemote?.(element)}
                        onKeepLocal={() => onKeepLocal?.(element)}
                        onSaveAsNew={() => onSaveAsNew?.(element)}
                        onRetryUncertain={() => onRetryUncertain?.(element)}
                        onRetryDelete={() => onRetryDelete?.(element)}
                        onConfirmRemoteDelete={() => onConfirmRemoteDelete?.(element)}
                        onAssociateCandidate={(candidate) => onAssociateCandidate?.(element, candidate)}
                        onRemoveLocal={() => onRemoveLocal?.(element)}
                      />
                    )}
                    <details className="drawn-element-menu">
                      <summary aria-label={`Acciones de ${element.name}`} title="Más acciones"><Ellipsis size={17} aria-hidden="true" /></summary>
                      <div className="drawn-element-menu-actions">
                        {previewsAvailable && onEditGeometry && <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onEditGeometry(element.id); }}>
                          <Pencil size={14} /> Editar geometría
                        </button>}
                        <button type="button" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); setDraftName(element.name); setEditingId(element.id); }}>
                          <Pencil size={14} /> Renombrar
                        </button>
                        <button type="button" className="drawn-element-delete" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onDelete(element.id); }}>
                          <Trash2 size={14} /> Eliminar
                        </button>
                      </div>
                    </details>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
