import { Scissors, LocateFixed, Trash2, Undo2, X, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { useGeometrySplit } from "@/hooks/useGeometrySplit";
import { formatArea } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType } from "@/lib/geometry-types";

type GeometrySplitPanelProps = {
  elements: DrawnElement[];
  split: ReturnType<typeof useGeometrySplit>;
  onClose: () => void;
};

function elementHasSurfaceGeoJSON(element: DrawnElement): boolean {
  return isSurfaceGeometryType(element.geometryType)
    && element.geoJsonGeometry?.type === element.geometryType;
}

export function GeometrySplitPanel({ elements, split, onClose }: GeometrySplitPanelProps) {
  const surfaces = elements.filter(elementHasSurfaceGeoJSON);
  const selected = split.selectedSource;
  const usedVertices = split.budget.vertexCount + (split.isDrawing ? split.drawingVertexCount : 0);

  return (
    <section className="geometry-operations-panel geometry-split-panel" aria-labelledby="geometry-split-title">
      <div className="geometry-operations-heading">
        <div>
          <h3 id="geometry-split-title"><Scissors size={15} aria-hidden="true" /> Dividir superficie</h3>
          <p>Cortes temporales · no se guardan</p>
        </div>
        <Button variant="ghost" size="icon" aria-label="Cerrar división de superficie" onClick={onClose}>
          <X size={16} aria-hidden="true" />
        </Button>
      </div>

      <label className="geometry-operations-field" htmlFor="geometry-split-source">
        <span>Superficie fuente</span>
        <select
          id="geometry-split-source"
          value={selected?.id ?? ""}
          onChange={(event) => split.selectSource(event.currentTarget.value)}
          disabled={split.isDrawing}
        >
          <option value="">Seleccionar superficie</option>
          {surfaces.map((element) => (
            <option key={element.id} value={element.id}>
              {element.name} · {element.geometryType === "Polygon" ? "Polygon" : "MultiPolygon"}
            </option>
          ))}
        </select>
      </label>

      {selected && (
        <div className="geometry-split-source-info" title={`${selected.name} · ${selected.geometryType} · revisión ${selected.geometryRevision}`}>
          <span>{selected.name}</span>
          <span>{selected.geometryType === "Polygon" ? "Polygon" : "MultiPolygon"}</span>
          {selected.areaM2 !== undefined && <span>{formatArea(selected.areaM2)}</span>}
        </div>
      )}

      {!surfaces.length && <p className="geometry-operations-message" role="status">No hay superficies Polygon o MultiPolygon disponibles.</p>}

      {!split.isDrawing ? (
        <Button
          variant="outline"
          size="small"
          disabled={!split.canStartDrawing}
          onClick={split.startDrawing}
          title="Dibuja una línea abierta, quebrada o cerrada; no se recorta al contorno."
        >
          <Scissors size={14} aria-hidden="true" /> Dibujar línea de corte
        </Button>
      ) : (
        <div className="geometry-split-drawing-actions">
          <Button variant="primary" size="small" disabled={!split.canFinish} onClick={split.finishDrawing}>
            <Check size={14} aria-hidden="true" /> Terminar línea
          </Button>
          <Button variant="ghost" size="small" disabled={!split.canUndoVertex} onClick={split.undoLastVertex}>
            <Undo2 size={14} aria-hidden="true" /> Deshacer vértice
          </Button>
          <Button variant="ghost" size="small" onClick={split.cancelDrawing}>
            <X size={14} aria-hidden="true" /> Cancelar dibujo
          </Button>
        </div>
      )}

      <div className="geometry-split-budget" aria-label="Presupuesto de cortes">
        <span>Cortes <strong>{split.budget.cutCount} / 20</strong></span>
        <span>Vértices <strong>{usedVertices.toLocaleString("es-ES")} / 10.000</strong></span>
      </div>

      {!split.isDrawing && split.budget.remainingCuts === 0 && (
        <p className="geometry-operations-message" role="status">Elimina un corte para dibujar otro.</p>
      )}
      {!split.isDrawing && split.budget.remainingCuts > 0 && split.budget.remainingVertices < 2 && (
        <p className="geometry-operations-message" role="status">Elimina cortes para liberar al menos dos vértices.</p>
      )}

      {split.error && <p className="geometry-operations-message geometry-operations-message--error" role="alert">{split.error}</p>}
      {split.notice && <p className="geometry-operations-message" role="status">{split.notice}</p>}

      {split.cuts.length > 0 && (
        <div className="geometry-split-list" aria-label="Líneas de corte completadas">
          {split.cuts.map((cut) => (
            <div className="geometry-split-cut-row" key={cut.id}>
              <span className="geometry-split-cut-swatch" aria-hidden="true" />
              <span className="geometry-split-cut-name" title={cut.name}>
                <strong>{cut.name}</strong>
                <small>{cut.geometry.coordinates.length.toLocaleString("es-ES")} vértices</small>
              </span>
              <Button variant="ghost" size="icon" aria-label={`Encuadrar ${cut.name}`} title="Encuadrar en el mapa" onClick={() => split.fitCut(cut.id)}>
                <LocateFixed size={14} aria-hidden="true" />
              </Button>
              <Button variant="ghost" size="icon" aria-label={`Eliminar ${cut.name}`} title="Eliminar corte" onClick={() => split.removeCut(cut.id)}>
                <Trash2 size={14} aria-hidden="true" />
              </Button>
            </div>
          ))}
          <Button variant="ghost" size="small" className="geometry-operations-clear" onClick={split.clearCuts}>
            <Trash2 size={14} aria-hidden="true" /> Eliminar todos los cortes
          </Button>
        </div>
      )}

      <p className={`geometry-split-readiness${split.canPrepareSnapshot ? " geometry-split-readiness--ready" : ""}`} role="status">
        {split.canPrepareSnapshot
          ? "Entradas preparadas"
          : split.isDrawing
            ? "Termina o cancela el dibujo para preparar las entradas."
            : "Selecciona una superficie y completa al menos un corte."}
      </p>
    </section>
  );
}
