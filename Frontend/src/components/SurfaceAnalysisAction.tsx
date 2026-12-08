import { AlertCircle, Check, LoaderCircle, Play, RotateCw, Square } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SurfaceAnalysisProgress, SurfaceAnalysisTaskPhase } from "@/lib/surface-analysis-coordinator";

type SurfaceAnalysisActionProps = {
  surfaceId: string;
  geometryRevision: number;
  state: SurfaceAnalysisProgress | null;
  busy: boolean;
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
    case "temporary": return "Disponible temporalmente";
    case "partial": return "Cobertura parcial";
    case "no-data": return "Sin datos";
    case "unavailable": return "No disponible";
    case "error": return "Error";
    case "cancelled": return "Cancelado";
  }
}

function runLabel(phase: SurfaceAnalysisProgress["phase"]): string {
  switch (phase) {
    case "running": return "Análisis en curso";
    case "stopping": return "Deteniendo tras la tarea actual";
    case "completed": return "Análisis completo";
    case "completed-with-issues": return "Análisis finalizado con incidencias";
    case "cancelled": return "Secuencia detenida";
  }
}

export function SurfaceAnalysisAction({ surfaceId, geometryRevision, state, busy, hasExistingResults = false, disabled = false, onAnalyze, onRecalculate, onRetryFailed, onCancel }: SurfaceAnalysisActionProps) {
  const active = Boolean(state && (state.phase === "running" || state.phase === "stopping"));
  const currentRun = Boolean(state && state.surfaceId === surfaceId && state.geometryRevision === geometryRevision);
  const currentState = currentRun ? state : null;
  const retryable = Boolean(currentState?.tasks.some((task) => task.phase === "error"));
  const activeTask = currentState?.tasks.find((task) => task.id === currentState.currentTaskId);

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

      {active && !currentRun && state && (
        <p className="surface-analysis-action__elsewhere" role="status">
          <LoaderCircle size={14} className="spinner" aria-hidden="true" /> Análisis en curso para {state.surfaceName}.
        </p>
      )}

      {currentState && (
        <div className="surface-analysis-progress" role="status" aria-live="polite">
          <div className="surface-analysis-progress__heading">
            <strong>{runLabel(currentState.phase)}</strong>
            <span>{currentState.completedTasks} de {currentState.totalTasks} tareas</span>
          </div>
          {currentState.totalTasks > 0 && <progress value={currentState.completedTasks} max={currentState.totalTasks} aria-label="Tareas completadas" />}
          {activeTask && currentState.phase !== "stopping" && <p className="surface-analysis-progress__current">{activeTask.label} · {phaseLabel(activeTask.phase)}</p>}
          {currentState.message && <p className="surface-analysis-progress__message">{currentState.message}</p>}
          <ul className="surface-analysis-progress__tasks">
            {currentState.tasks.map((task) => (
              <li key={task.id} data-phase={task.phase}>
                <span className="surface-analysis-progress__task-icon" aria-hidden="true">
                  {task.phase === "saved" ? <Check size={13} /> : task.phase === "error" ? <AlertCircle size={13} /> : task.phase === "calculating" || task.phase === "saving" || task.phase === "recovering" ? <LoaderCircle size={13} className="spinner" /> : null}
                </span>
                <span className="surface-analysis-progress__task-name">{task.label}</span>
                <span className="surface-analysis-progress__task-phase">{task.reused ? "Reutilizado" : phaseLabel(task.phase)}</span>
                {task.message && <small>{task.message}</small>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
