import { useEffect, useMemo, useState } from "react";
import { Check, Ellipsis, GitCompareArrows, ListChecks, MapPin, Pencil, Pentagon, Route, Scale, Search, Trash2, X } from "lucide-react";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import { formatArea, formatCoordinate, formatDistance } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType } from "@/lib/geometry-types";
import type { PersistenceView } from "@/hooks/useGeometryPersistence";
import type { StoredGeometry } from "@/lib/projects-api";
import { GeometryPersistenceActions } from "@/components/GeometryPersistenceActions";
import { Button } from "@/components/ui/button";

type DrawnElementsListProps = {
  elements: DrawnElement[];
  selectedIds: string[];
  previewsAvailable?: boolean;
  onFocus: (id: string) => void;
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

export function DrawnElementsList({ elements, selectedIds, previewsAvailable = true, onFocus, onRename, onDelete, onCompare, onGeometryOperations, activeProjectId = null, persistenceFor, onSave, onReconcile, onUseRemote, onKeepLocal, onSaveAsNew, onRetryUncertain, onRetryDelete, onConfirmRemoteDelete, onAssociateCandidate, onRemoveLocal }: DrawnElementsListProps) {
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [actionSelectionOpen, setActionSelectionOpen] = useState(false);
  const [actionSelectionQuery, setActionSelectionQuery] = useState("");
  const [actionSelectedIds, setActionSelectedIds] = useState<string[]>([]);
  const polygonCount = elements.filter((element) => isSurfaceGeometryType(element.geometryType)).length;
  const selectedActionAreas = useMemo(() => elements.filter((element) => actionSelectedIds.includes(element.id)
    && isSurfaceGeometryType(element.geometryType)), [actionSelectedIds, elements]);
  const selectionSearch = actionSelectionQuery.trim().toLocaleLowerCase("es");
  const actionSelectionElements = elements.filter((element) => !selectionSearch
    || `${element.name} ${geometryLabels[element.geometryType]}`.toLocaleLowerCase("es").includes(selectionSearch));

  useEffect(() => {
    const availableIds = new Set(elements.map((element) => element.id));
    setActionSelectedIds((current) => current.filter((id) => availableIds.has(id)));
    if (elements.length === 0) {
      setActionSelectionOpen(false);
      setActionSelectionQuery("");
    }
  }, [elements]);

  useEffect(() => {
    setActionSelectionOpen(false);
    setActionSelectedIds([]);
    setActionSelectionQuery("");
  }, [activeProjectId]);

  return (
    <section className="drawn-elements-section" aria-labelledby="drawn-elements-title">
      <div className="drawn-elements-heading">
        <div>
          <h2 className="eyebrow" id="drawn-elements-title">ÁREAS Y ELEMENTOS</h2>
        </div>
        {elements.length > 0 && (
          <div className="drawn-elements-heading-actions">
            {polygonCount >= 2 && (
              <button type="button" className="drawn-elements-compare" onClick={() => onCompare()}>
                <Scale size={14} aria-hidden="true" /> Comparar áreas
              </button>
            )}
            <button type="button" className={`drawn-elements-select${actionSelectionOpen ? " is-active" : ""}`} aria-pressed={actionSelectionOpen}
              onClick={() => setActionSelectionOpen((current) => !current)}>
              <ListChecks size={14} aria-hidden="true" /> {actionSelectionOpen ? "Cerrar selección" : "Seleccionar"}
            </button>
            <span className="drawn-elements-count" aria-label={`${elements.length} elementos`}>{elements.length}</span>
          </div>
        )}
      </div>
      {actionSelectionOpen && elements.length > 0 && (
        <div className="drawn-elements-action-selection" aria-label="Selección para comparar u operar">
          <p>Selecciona elementos para comparar u operar. Esta selección no cambia el elemento enfocado en el mapa.</p>
          <label className="drawn-elements-search">
            <Search size={14} aria-hidden="true" />
            <span className="sr-only">Buscar elementos</span>
            <input value={actionSelectionQuery} onChange={(event) => setActionSelectionQuery(event.currentTarget.value)} placeholder="Buscar elementos…" />
          </label>
          <div className="drawn-elements-action-list">
            {actionSelectionElements.map((element) => {
              const Icon = element.geometryType === "Point" ? MapPin : element.geometryType === "LineString" ? Route : Pentagon;
              const measure = element.geometryInfo?.kind === "Area" ? formatArea(element.geometryInfo.area)
                : element.geometryInfo?.kind === "LineString" ? formatDistance(element.geometryInfo.length) : null;
              return <label className="drawn-elements-action-option" key={element.id}>
                <input type="checkbox" checked={actionSelectedIds.includes(element.id)} onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setActionSelectedIds((current) => checked ? [...current, element.id] : current.filter((id) => id !== element.id));
                }} />
                <span className="drawn-element-icon" aria-hidden="true"><Icon size={15} /></span>
                <span><strong>{element.name}</strong><small>{geometryLabels[element.geometryType]}{measure ? ` · ${measure}` : ""}</small></span>
              </label>;
            })}
            {actionSelectionElements.length === 0 && <span className="drawn-elements-action-empty">No hay coincidencias.</span>}
          </div>
          <div className="drawn-elements-action-footer">
            <span>{actionSelectedIds.length} seleccionados{selectedActionAreas.length !== actionSelectedIds.length ? ` · ${selectedActionAreas.length} áreas` : ""}</span>
            <Button type="button" variant="outline" size="small" disabled={selectedActionAreas.length < 2}
              onClick={() => onCompare(selectedActionAreas.map((element) => element.id))}>
              <Scale size={13} aria-hidden="true" /> Comparar áreas
            </Button>
            <Button type="button" variant="primary" size="small" disabled={!previewsAvailable || actionSelectedIds.length === 0}
              title={!previewsAvailable ? "Vuelve a 2D para previsualizar operaciones geométricas." : undefined}
              onClick={() => onGeometryOperations(actionSelectedIds)}>
              <GitCompareArrows size={13} aria-hidden="true" /> Operar elementos
            </Button>
            {actionSelectedIds.length > 0 && <button type="button" className="drawn-elements-clear-selection" onClick={() => setActionSelectedIds([])}>Limpiar</button>}
          </div>
        </div>
      )}
      {elements.length >= 1 && previewsAvailable && (
        <button
          type="button"
          className="drawn-elements-operations"
          aria-label="Operaciones geométricas"
          onClick={() => onGeometryOperations()}
        >
          <GitCompareArrows size={14} aria-hidden="true" /> Operaciones geométricas
        </button>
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
                    <details className="drawn-element-menu">
                      <summary aria-label={`Acciones de ${element.name}`} title="Más acciones"><Ellipsis size={17} aria-hidden="true" /></summary>
                      <div className="drawn-element-menu-actions">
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
                {persistenceFor && (
                  <GeometryPersistenceActions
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
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
