import { AlertCircle, Check, CheckCircle2, ChevronDown, LoaderCircle, Play, RotateCw, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import type { SurfaceAnalysisProgress, SurfaceAnalysisTaskPhase } from "@/lib/surface-analysis-coordinator";

type SurfaceAnalysisActionProps = {
  surfaceId: string;
  identityKey: string;
  geometryRevision: number;
  state: SurfaceAnalysisProgress | null;
  busy: boolean;
  resultsReady?: boolean;
  hasExistingResults?: boolean;
  disabled?: boolean;
  onAnalyze: () => void;
  onRecalculate: () => void;
  onRetryFailed: () => void;
  onCancel: () => void;
};

function phaseLabel(phase: SurfaceAnalysisTaskPhase): string {
  switch (phase) {
    case "pending": return "Pendiente";
    case "recovering": return "Recuperando";
    case "calculating": return "Calculando";
    case "saving": return "Guardando";
    case "saved": return "Guardado";
    case "temporary": return "Temporal";
    case "partial": return "Cobertura parcial";
    case "no-data": return "Sin datos";
    case "unavailable": return "No disponible";
    case "error": return "Error";
    case "cancelled": return "Cancelado";
  }
}

function taskMessageLabel(message: string): string {
  switch (message) {
    case "Guardado · cobertura parcial.":
    case "Guardado · sin datos válidos.":
    case "Snapshot guardado · cobertura parcial.":
    case "Snapshot guardado · sin datos.":
      return "Resultado guardado.";
    case "Cobertura parcial · resultado temporal.":
    case "Sin datos válidos · resultado temporal.":
    case "Sin datos · resultado temporal.":
    case "Disponible temporalmente · no se guardó.":
      return "Resultado temporal.";
    case "Snapshot guardado para esta revisión.":
      return "Resultado guardado para esta revisión.";
    default:
      return message;
  }
}

function runLabel(phase: SurfaceAnalysisProgress["phase"], tasks: SurfaceAnalysisProgress["tasks"]): string {
  switch (phase) {
    case "running": return "Análisis en curso";
    case "stopping": return "Deteniendo tras la tarea actual";
    case "completed": return tasks.length > 0 && tasks.every((task) => task.phase === "temporary")
      ? "Análisis temporal completado"
      : "Análisis completado";
    case "completed-with-issues": return "Análisis completado";
    case "cancelled": return "Secuencia detenida";
  }
}

export function SurfaceAnalysisAction({ surfaceId, identityKey, geometryRevision, state, busy, resultsReady = false, hasExistingResults = false, disabled = false, onAnalyze, onRecalculate, onRetryFailed, onCancel }: SurfaceAnalysisActionProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const active = Boolean(state && (state.phase === "running" || state.phase === "stopping"));
  const currentRun = Boolean(state && state.surfaceId === surfaceId && state.identityKey === identityKey
    && state.geometryRevision === geometryRevision);
  const currentState = currentRun ? state : null;
  const retryable = Boolean(currentState?.tasks.some((task) => task.phase === "error"));
  const issueTasks = currentState?.tasks.filter((task) => task.phase === "partial" || task.phase === "no-data"
    || task.phase === "unavailable" || task.phase === "error") ?? [];
  const activeTask = currentState?.tasks.find((task) => task.id === currentState.currentTaskId);

  useEffect(() => {
    if (active) setDetailsOpen(true);
    else if (currentState && (currentState.phase === "completed" || currentState.phase === "completed-with-issues" || currentState.phase === "cancelled")) {
      setDetailsOpen(false);
    }
  }, [active, currentState?.phase]);

  return (
    <section className="surface-analysis-action" aria-label="Análisis completo de la superficie">
      <div className="surface-analysis-action__controls">
        <Button
          variant="primary"
          size="small"
          className="surface-analysis-action__primary"
          disabled={disabled || busy}
          onClick={onAnalyze}
        >
          {busy ? <LoaderCircle size={15} className="spinner" aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
          {busy ? "Analizando superficie…" : "Analizar superficie"}
        </Button>
        {active && currentRun && (
          <Button variant="ghost" size="small" onClick={onCancel} disabled={state?.phase === "stopping"}>
            <Square size={13} aria-hidden="true" /> Detener secuencia
          </Button>
        )}
        {((currentRun && !active) || hasExistingResults) && (
          <details className="surface-analysis-action__secondary">
            <summary>Más opciones</summary>
            <div>
              {retryable && <Button variant="ghost" size="small" disabled={busy || disabled} onClick={onRetryFailed}><RotateCw size={13} aria-hidden="true" />Reintentar solo fallidos</Button>}
              <Button variant="ghost" size="small" disabled={busy || disabled} onClick={onRecalculate}><RotateCw size={13} aria-hidden="true" />Recalcular análisis</Button>
            </div>
          </details>
        )}
      </div>

      {resultsReady && !currentState && <p className="surface-analysis-current-results" role="status">
        <CheckCircle2 size={14} aria-hidden="true" /> Resultados disponibles para esta revisión.
      </p>}

      {busy && !currentRun && (
        <p className="surface-analysis-action__elsewhere" role="status">
          <LoaderCircle size={14} className="spinner" aria-hidden="true" /> Otra secuencia está terminando.
        </p>
      )}

      {currentState && (
        <div className="surface-analysis-progress" role="status" aria-live="polite">
          <div className="surface-analysis-progress__heading">
            <strong>{runLabel(currentState.phase, currentState.tasks)}</strong>
            <span>{currentState.completedTasks} de {currentState.totalTasks} tareas</span>
          </div>
          {currentState.totalTasks > 0 && <progress value={currentState.completedTasks} max={currentState.totalTasks} aria-label="Tareas completadas" />}
          {activeTask && currentState.phase !== "stopping" && <p className="surface-analysis-progress__current">{activeTask.label} · {phaseLabel(activeTask.phase)}</p>}
          {currentState.message && <p className="surface-analysis-progress__message">{currentState.message}</p>}
          {!active && issueTasks.length > 0 && (
            <ul className="surface-analysis-progress__issues" aria-label="Incidencias del análisis">
              {issueTasks.map((task) => (
                <li key={task.id} data-phase={task.phase}>
                  <span>{task.label}</span>
                  <strong>{phaseLabel(task.phase)}</strong>
                  {task.message && <small>{taskMessageLabel(task.message)}</small>}
                </li>
              ))}
            </ul>
          )}
          <details className="surface-analysis-progress__details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
            <summary><span>{detailsOpen ? "Ocultar tareas" : "Ver tareas"}</span><ChevronDown size={13} aria-hidden="true" /></summary>
            <ul className="surface-analysis-progress__tasks">
              {currentState.tasks.map((task) => (
                <li key={task.id} data-phase={task.phase}>
                  <span className="surface-analysis-progress__task-icon" aria-hidden="true">
                    {task.phase === "saved" ? <Check size={13} /> : task.phase === "error" || task.phase === "unavailable" ? <AlertCircle size={13} /> : task.phase === "calculating" || task.phase === "saving" || task.phase === "recovering" ? <LoaderCircle size={13} className="spinner" /> : null}
                  </span>
                  <span className="surface-analysis-progress__task-name">{task.label}</span>
                  <span className="surface-analysis-progress__task-phase">
                    {phaseLabel(task.phase)}{task.reused && <small> · Reutilizado</small>}
                  </span>
                  {task.message && task.phase !== "saved" && <small>{taskMessageLabel(task.message)}</small>}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </section>
  );
}
