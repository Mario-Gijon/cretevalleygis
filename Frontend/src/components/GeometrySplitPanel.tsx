import { useEffect, useRef } from "react";
import { Scissors, LocateFixed, MapPin, Trash2, Undo2, X, Check, LoaderCircle, Eye, EyeOff, RotateCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { useGeometrySplit } from "@/hooks/useGeometrySplit";
import { formatArea, formatDistance } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType } from "@/lib/geometry-types";
import { createSplitPieceNames, maximumSplitBaseNameLength } from "@/lib/geometry-split-result";

type GeometrySplitPanelProps = {
  elements: DrawnElement[];
  split: ReturnType<typeof useGeometrySplit>;
  onConfirm: () => void;
  onCenterResult: () => void;
  onClose: () => void;
};

function elementHasSurfaceGeoJSON(element: DrawnElement): boolean {
  return isSurfaceGeometryType(element.geometryType)
    && element.geoJsonGeometry?.type === element.geometryType;
}

export function GeometrySplitPanel({ elements, split, onConfirm, onCenterResult, onClose }: GeometrySplitPanelProps) {
  const lastAutoCalculationKeyRef = useRef<string | null>(null);
  const surfaces = elements.filter(elementHasSurfaceGeoJSON);
  const selected = split.selectedSource;
  const usedVertices = split.budget.vertexCount + (split.isDrawing ? split.drawingVertexCount : 0);

  useEffect(() => {
    if (!split.canCalculate || split.requestStatus !== "idle" || split.cuts.length === 0) return;
    const cutKey = split.cuts.map((cut) => cut.id).join("|");
    if (lastAutoCalculationKeyRef.current === cutKey) return;
    lastAutoCalculationKeyRef.current = cutKey;
    void split.calculate();
  }, [split.canCalculate, split.calculate, split.cuts, split.requestStatus]);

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
          disabled={split.isDrawing || split.isCalculating}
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
          <Button type="button" variant="ghost" size="icon" className="geometry-split-center-source" aria-label={`Centrar superficie ${selected.name}`} title="Centrar superficie en el mapa" onClick={split.fitSource}>
            <LocateFixed size={14} aria-hidden="true" />
          </Button>
        </div>
      )}

      {!surfaces.length && <p className="geometry-operations-message" role="status">No hay superficies Polygon o MultiPolygon disponibles.</p>}

      {split.isCalculating ? (
        <div className="geometry-split-calculating" role="status" aria-live="polite">
          <LoaderCircle size={15} className="geometry-split-spinner" aria-hidden="true" />
          <span>Calculando división…</span>
          <Button variant="ghost" size="small" onClick={split.cancelCalculation}>Cancelar</Button>
        </div>
      ) : !split.isDrawing ? (
        <Button
          variant="outline"
          size="small"
          disabled={!split.canStartDrawing}
          onClick={split.startDrawing}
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

      {split.isDrawing && <p className="geometry-split-hint">Dibuja una línea que atraviese el área. Haz clic para añadir puntos y termina al otro lado.</p>}

      {!split.isDrawing && !split.isCalculating && (
        <Button
          variant={split.requestStatus === "preview" ? "outline" : "primary"}
          size="small"
          disabled={!split.canCalculate}
          onClick={() => { void split.calculate(); }}
          title="Envía una instantánea de la superficie y los cortes al servicio GIS. No guarda las piezas."
        >
          {split.requestStatus === "preview" || split.requestStatus === "no_split" || split.requestStatus === "error"
            ? <RotateCw size={14} aria-hidden="true" />
            : <Scissors size={14} aria-hidden="true" />}
          {split.requestStatus === "preview" || split.requestStatus === "no_split" || split.requestStatus === "error"
            ? "Recalcular"
            : "Calcular división"}
        </Button>
      )}

      <details className="geometry-split-budget-details">
        <summary>Límites de dibujo</summary>
        <div className="geometry-split-budget" aria-label="Presupuesto de cortes">
          <span>Cortes <strong>{split.budget.cutCount} / 20</strong></span>
          <span>Vértices <strong>{usedVertices.toLocaleString("es-ES")} / 10.000</strong></span>
        </div>
      </details>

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

      {split.requestStatus === "no_split" && (
        <div className="geometry-split-result" role="status">
          <strong>Sin división efectiva</strong>
          {split.result?.status === "no_split" && split.result.warnings.map((warning, index) => (
            <p key={`${index}-${warning}`}>{warning}</p>
          ))}
        </div>
      )}

      {split.requestStatus === "preview" && split.result?.status === "success" && (
        <section className="geometry-split-result" aria-label="Vista previa de piezas">
          <div className="geometry-split-result-heading">
            <strong>{split.result.pieceCount} áreas independientes</strong>
            <div className="geometry-split-result-heading__actions">
              <Button variant="ghost" size="small" onClick={onCenterResult}>
                <MapPin size={13} aria-hidden="true" /> Centrar resultado
              </Button>
              <Button
                variant="ghost"
                size="small"
                onClick={() => split.setCutsVisible(!split.showCuts)}
                title={split.showCuts ? "Ocultar cortes en el mapa" : "Mostrar cortes en el mapa"}
              >
                {split.showCuts ? <Eye size={14} aria-hidden="true" /> : <EyeOff size={14} aria-hidden="true" />}
                Cortes
              </Button>
            </div>
          </div>
          <div className="geometry-split-summary">
            <span>Superficie resultante <strong>{formatArea(split.result.totalAreaM2)}</strong></span>
            {selected?.areaM2 !== undefined && <span>Superficie original <strong>{formatArea(selected.areaM2)}</strong></span>}
            <span>Cortes <strong>{split.cuts.length}</strong></span>
          </div>
          {split.result.warnings.length > 0 && (
            <ul className="geometry-split-warnings">
              {split.result.warnings.map((warning, index) => <li key={`${index}-${warning}`}>{warning}</li>)}
            </ul>
          )}
          <label className="geometry-operations-field geometry-split-name-field" htmlFor="geometry-split-name">
            <span>Nombre base</span>
            <input
              id="geometry-split-name"
              value={split.pieceBaseName}
              maxLength={maximumSplitBaseNameLength(split.result.pieceCount)}
              disabled={split.isCalculating}
              onChange={(event) => split.setPieceBaseName(event.currentTarget.value)}
              aria-describedby="geometry-split-name-preview"
            />
            <small id="geometry-split-name-preview">{split.pieceBaseName.trim() || "Área"} — Pieza 1…{split.result.pieceCount}</small>
          </label>
          <div className="geometry-split-piece-list" aria-label="Piezas calculadas">
            {split.result.pieces.map((piece) => {
              const names = createSplitPieceNames(split.pieceBaseName, split.result!.pieceCount);
              return (
                <div className={`geometry-split-piece-row${split.highlightedPieceIndex === piece.pieceIndex ? " geometry-split-piece-row--highlighted" : ""}`} key={piece.pieceIndex}>
                  <span className={`geometry-split-piece-swatch geometry-split-piece-swatch--${(piece.pieceIndex - 1) % 10}`} aria-hidden="true" />
                  <span className="geometry-split-piece-name" title={names?.[piece.pieceIndex - 1] ?? `Pieza ${piece.pieceIndex}`}>
                    <strong>{names?.[piece.pieceIndex - 1] ?? `Pieza ${piece.pieceIndex}`}</strong>
                    <small>
                      {formatArea(piece.geometryInfo.area)} · {formatDistance(piece.geometryInfo.perimeter)} · {piece.geometryInfo.vertices.toLocaleString("es-ES")} vértices
                    </small>
                  </span>
                  <Button
                    variant="ghost"
                    size="icon"
                    aria-label={`Encuadrar pieza ${piece.pieceIndex}`}
                    title={`${piece.apiVertexCount.toLocaleString("es-ES")} posiciones contando los cierres de anillo`}
                    onClick={() => split.fitPreviewPiece(piece.pieceIndex)}
                  >
                    <LocateFixed size={14} aria-hidden="true" />
                  </Button>
                </div>
              );
            })}
          </div>
          <div className="geometry-split-confirm-actions">
            <Button variant="ghost" size="small" onClick={onClose}>
              <X size={14} aria-hidden="true" /> Cancelar división
            </Button>
            <Button variant="primary" size="small" onClick={onConfirm} disabled={!createSplitPieceNames(split.pieceBaseName, split.result.pieceCount)}>
              <Check size={14} aria-hidden="true" /> Añadir {split.result.pieceCount} áreas
            </Button>
          </div>
        </section>
      )}

      <p className={`geometry-split-readiness${split.canPrepareSnapshot ? " geometry-split-readiness--ready" : ""}`} role="status">
        {split.requestStatus === "calculating"
          ? "Calculando…"
          : split.requestStatus === "preview"
            ? "Vista previa lista; las piezas aún no se han añadido."
            : split.requestStatus === "no_split"
              ? "No hay piezas nuevas que añadir."
              : split.requestStatus === "error"
                ? "El cálculo falló; revisa el mensaje y vuelve a intentarlo."
                : split.canPrepareSnapshot
          ? "Entradas preparadas"
          : split.isDrawing
            ? "Termina o cancela el dibujo para preparar las entradas."
            : "Selecciona una superficie y completa al menos un corte."}
      </p>
    </section>
  );
}
