import { AlertCircle, Check, CheckCircle2, ChevronDown, CircleHelp, Ellipsis, LoaderCircle, Play, RotateCw, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { surfaceAnalysisRunLabel, type SurfaceAnalysisProgress, type SurfaceAnalysisTaskPhase } from "@/lib/surface-analysis-coordinator";

type SurfaceAnalysisActionProps = {
  surfaceId: string;
  identityKey: string;
  geometryRevision: number;
  state: SurfaceAnalysisProgress | null;
  busy: boolean;
  resultsReady?: boolean;
  hasExistingResults?: boolean;
  disabled?: boolean;
  compact?: boolean;
  saveBeforeAnalyze?: boolean;
  onAnalyze: () => void;
  onSaveAndAnalyze?: () => void;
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
    case "coverage-unverified": return "Cobertura no verificada";
    case "no-data": return "Sin datos";
    case "unavailable": return "No disponible";
    case "error": return "Error";
    case "cancelled": return "Cancelado";
  }
}

function completedTaskLabel(task: SurfaceAnalysisProgress["tasks"][number]): string {
  const label = task.label.toLocaleLowerCase("es-ES");
  if (task.id === "terrain" || label.includes("topograf")) return "Topografía";
  const product = label.includes("sarah3") ? "SARAH3" : label.includes("era5") ? "ERA5" : null;
  if (product) return `${product} · ${label.includes("horizontal") ? "Horizontal" : "Óptima"}`;
  return task.label;
}

function taskMessageLabel(message: string): string {
  switch (message) {
    case "Guardado · cobertura parcial.":
    case "Guardado · sin datos válidos.":
    case "Snapshot guardado · cobertura parcial.":
    case "Snapshot guardado · sin datos.":
      return "";
    case "Cobertura parcial · resultado temporal.":
    case "Sin datos válidos · resultado temporal.":
    case "Sin datos · resultado temporal.":
    case "Disponible temporalmente · no se guardó.":
      return "Resultado temporal.";
    case "Snapshot guardado para esta revisión.":
      return "";
    default:
      return message;
  }
}

export function SurfaceAnalysisAction({ surfaceId, identityKey, geometryRevision, state, busy, resultsReady = false, hasExistingResults = false, disabled = false, compact = false, saveBeforeAnalyze = false, onAnalyze, onSaveAndAnalyze, onRecalculate, onRetryFailed, onCancel }: SurfaceAnalysisActionProps) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [runDetailsOpen, setRunDetailsOpen] = useState(false);
  const active = Boolean(state && (state.phase === "running" || state.phase === "stopping"));
  const currentRun = Boolean(state && state.surfaceId === surfaceId && state.identityKey === identityKey
    && state.geometryRevision === geometryRevision);
  const currentState = currentRun ? state : null;
  const retryable = Boolean(currentState?.tasks.some((task) => task.phase === "error"));
  const issueTasks = currentState?.tasks.filter((task) => task.phase === "partial" || task.phase === "no-data"
    || task.phase === "coverage-unverified" || task.phase === "unavailable" || task.phase === "error") ?? [];
  const activeTask = currentState?.tasks.find((task) => task.id === currentState.currentTaskId);
  const completed = Boolean(currentState && (currentState.phase === "completed" || currentState.phase === "completed-with-issues"));
  const completedCleanly = currentState?.phase === "completed" && issueTasks.length === 0;
  const completedWithIssues = currentState?.phase === "completed-with-issues" || (completed && issueTasks.length > 0);
  const allTasksSaved = Boolean(currentState && currentState.tasks.length > 0
    && currentState.tasks.every((task) => task.phase === "saved"));

  useEffect(() => {
    if (active) {
      setDetailsOpen(true);
      setRunDetailsOpen(false);
    }
    else if (currentState && (currentState.phase === "completed" || currentState.phase === "completed-with-issues" || currentState.phase === "cancelled")) {
      setDetailsOpen(false);
      setRunDetailsOpen(false);
    }
  }, [active, currentState?.phase]);

  const completedRunDetails = currentState && completed ? (
    <details className="surface-analysis-run-details" open={runDetailsOpen} onToggle={(event) => setRunDetailsOpen(event.currentTarget.open)}>
      <summary><span>Detalles</span><ChevronDown size={13} aria-hidden="true" /></summary>
      <ul className="surface-analysis-progress__tasks">
        {currentState.tasks.map((task) => {
          const label = completedTaskLabel(task);
          const message = task.phase === "saved" ? "" : task.message ? taskMessageLabel(task.message) : "";
          return (
            <li key={task.id} data-phase={task.phase}>
              <span className="surface-analysis-progress__task-icon" aria-hidden="true">
                {task.phase === "saved" ? <Check size={13} /> : task.phase === "coverage-unverified" ? <CircleHelp size={13} /> : task.phase === "error" || task.phase === "unavailable" || task.phase === "partial" || task.phase === "no-data" ? <AlertCircle size={13} /> : null}
              </span>
              <span className="surface-analysis-progress__task-name">{label}</span>
              {task.phase !== "saved" && <span className="surface-analysis-progress__task-phase">{phaseLabel(task.phase)}</span>}
              {message && <small>{message}</small>}
            </li>
          );
        })}
      </ul>
    </details>
  ) : null;

  return (
    <section className={`surface-analysis-action${compact ? " surface-analysis-action--compact" : ""}`} aria-label="Análisis completo de la superficie">
      <div className="surface-analysis-action__controls">
        <Button
          variant="primary"
          size="small"
          className="surface-analysis-action__primary"
          disabled={disabled || busy}
          onClick={saveBeforeAnalyze ? (onSaveAndAnalyze ?? onAnalyze) : onAnalyze}
          aria-label={busy ? "Analizando superficie" : saveBeforeAnalyze ? "Guardar y analizar superficie" : "Analizar superficie"}
        >
          {busy ? <LoaderCircle size={15} className="spinner" aria-hidden="true" /> : <Play size={15} aria-hidden="true" />}
          {busy ? compact ? "Analizando…" : "Analizando superficie…" : saveBeforeAnalyze ? "Guardar y analizar" : compact ? "Analizar" : "Analizar superficie"}
        </Button>
        {active && currentRun && (
          <Button variant="ghost" size="small" onClick={onCancel} disabled={state?.phase === "stopping"}>
            <Square size={13} aria-hidden="true" /> Detener secuencia
          </Button>
        )}
        {((currentRun && !active) || hasExistingResults || saveBeforeAnalyze) && (
          <details className="surface-analysis-action__secondary">
            <summary aria-label="Opciones de análisis" title="Opciones de análisis"><Ellipsis size={17} aria-hidden="true" /></summary>
            <div>
              {saveBeforeAnalyze && <Button variant="ghost" size="small" disabled={busy || disabled} onClick={onAnalyze}><Play size={13} aria-hidden="true" />Analizar sin guardar</Button>}
              {retryable && <Button variant="ghost" size="small" disabled={busy || disabled} onClick={onRetryFailed}><RotateCw size={13} aria-hidden="true" />Reintentar solo fallidos</Button>}
              <Button variant="ghost" size="small" disabled={busy || disabled} onClick={onRecalculate}><RotateCw size={13} aria-hidden="true" />Recalcular análisis</Button>
            </div>
          </details>
        )}
      </div>

      {(completedCleanly || (resultsReady && !currentState)) && <div className="surface-analysis-current-results" role="status">
        <span className="surface-analysis-current-results__message"><CheckCircle2 size={14} aria-hidden="true" /> Análisis actualizado.</span>
        {completedCleanly && allTasksSaved && <span className="surface-analysis-saved-confirmation" title="Todos los resultados de esta ejecución están guardados."><Check size={12} aria-hidden="true" /> Todo guardado</span>}
        {completedRunDetails}
      </div>}

      {completedWithIssues && <div className="analysis-notice analysis-notice--warning surface-analysis-run-issue" role="status">
        <div className="surface-analysis-run-issue__summary">
          <AlertCircle size={15} aria-hidden="true" />
          <span>El análisis terminó con incidencias en {issueTasks.length} {issueTasks.length === 1 ? "resultado" : "resultados"}.</span>
          {retryable && <Button variant="ghost" size="small" disabled={busy || disabled} onClick={onRetryFailed}><RotateCw size={13} aria-hidden="true" />Reintentar fallidos</Button>}
          {completedRunDetails}
        </div>
      </div>}

      {currentState?.phase === "cancelled" && <p className="area-analysis-message" role="status">Análisis cancelado. Los resultados válidos se conservan.</p>}

      {busy && !currentRun && (
        <p className="surface-analysis-action__elsewhere" role="status">
          <LoaderCircle size={14} className="spinner" aria-hidden="true" /> Otra secuencia está terminando.
        </p>
      )}

      {active && currentState && (
        <div className="surface-analysis-progress" role="status" aria-live="polite">
          <div className="surface-analysis-progress__heading">
            <strong>{surfaceAnalysisRunLabel(currentState.phase, currentState.tasks)}</strong>
            <span>{currentState.completedTasks} de {currentState.totalTasks} tareas</span>
          </div>
          {currentState.totalTasks > 0 && <progress value={currentState.completedTasks} max={currentState.totalTasks} aria-label="Tareas completadas" />}
          {activeTask && currentState.phase !== "stopping" && <p className="surface-analysis-progress__current">{activeTask.label} · {phaseLabel(activeTask.phase)}</p>}
          {currentState.message && <p className="surface-analysis-progress__message">{currentState.message}</p>}
          <details className="surface-analysis-progress__details" open={detailsOpen} onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
            <summary><span>{detailsOpen ? "Ocultar tareas" : "Ver tareas"}</span><ChevronDown size={13} aria-hidden="true" /></summary>
            <ul className="surface-analysis-progress__tasks">
              {currentState.tasks.map((task) => (
                <li key={task.id} data-phase={task.phase}>
                  <span className="surface-analysis-progress__task-icon" aria-hidden="true">
                    {task.phase === "saved" ? <Check size={13} /> : task.phase === "coverage-unverified" ? <CircleHelp size={13} /> : task.phase === "error" || task.phase === "unavailable" ? <AlertCircle size={13} /> : task.phase === "calculating" || task.phase === "saving" || task.phase === "recovering" ? <LoaderCircle size={13} className="spinner" /> : null}
                  </span>
                  <span className="surface-analysis-progress__task-name">{completedTaskLabel(task)}</span>
                  {task.phase !== "saved" && <span className="surface-analysis-progress__task-phase">
                    {phaseLabel(task.phase)}{task.reused && <small> · Reutilizado</small>}
                  </span>}
                  {task.message && task.phase !== "saved" && taskMessageLabel(task.message) && <small>{taskMessageLabel(task.message)}</small>}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}

    </section>
  );
}
