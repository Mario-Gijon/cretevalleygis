import { AlertTriangle, Check, CheckCircle2, Cloud, LoaderCircle, RefreshCw, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PersistenceView } from "@/hooks/useGeometryPersistence";
import type { StoredGeometry } from "@/lib/projects-api";

function candidateLabel(candidate: StoredGeometry): string {
  const created = new Intl.DateTimeFormat("es-ES", { dateStyle: "medium", timeStyle: "short" }).format(new Date(candidate.created_at));
  return `Asociar «${candidate.name}» · ${created} · ${candidate.id.slice(0, 8)}`;
}

type GeometryPersistenceActionsProps = {
  state: PersistenceView;
  persistent: boolean;
  compact?: boolean;
  onSave: () => void;
  onReconcile: () => void;
  onUseRemote: () => void;
  onKeepLocal: () => void;
  onSaveAsNew: () => void;
  onRetryUncertain: () => void;
  onRetryDelete: () => void;
  onConfirmRemoteDelete: () => void;
  onAssociateCandidate: (candidate: StoredGeometry) => void;
  onRemoveLocal: () => void;
};

export function GeometryPersistenceActions({ state, persistent, compact = false, onSave, onReconcile, onUseRemote, onKeepLocal, onSaveAsNew, onRetryUncertain, onRetryDelete, onConfirmRemoteDelete, onAssociateCandidate, onRemoveLocal }: GeometryPersistenceActionsProps) {
  const issue = state.issue;
  const StatusIcon = state.busy ? LoaderCircle : issue ? AlertTriangle : state.dirty ? Cloud : persistent ? CheckCircle2 : Cloud;
  return (
    <div className={`geometry-persistence${compact ? " geometry-persistence--compact" : ""} geometry-persistence--${state.busy ? "busy" : issue ? "pending" : state.dirty ? "pending" : "saved"}`}>
      <div className="geometry-persistence-status" role="status" aria-label={state.label} title={state.label}>
        <StatusIcon size={compact ? 15 : 13} className={state.busy ? "spinner" : undefined} aria-hidden="true" />
        <span className={compact ? "sr-only" : undefined}>{state.label}</span>
      </div>
      {persistent && !state.busy && state.dirty && !issue && (
        compact
          ? <button type="button" className="geometry-persistence-save" title="Guardar cambios" aria-label="Guardar cambios" onClick={onSave}><Save size={15} aria-hidden="true" /></button>
          : <Button variant="outline" size="small" onClick={onSave}><Save size={13} /> Guardar</Button>
      )}
      {issue && <p className="geometry-persistence-message" role="alert"><AlertTriangle size={13} /> {issue.message}</p>}
      {issue?.kind === "error" && persistent && <Button variant="outline" size="small" disabled={state.busy} onClick={onSave}><RefreshCw size={13} /> Reintentar</Button>}
      {(issue?.kind === "uncertain-create" || issue?.kind === "uncertain-update" || issue?.kind === "uncertain-delete") && (
        <div className="geometry-persistence-actions">
          <Button variant="outline" size="small" disabled={state.busy} onClick={onReconcile}><RefreshCw size={13} /> Consultar servidor</Button>
          {issue.kind === "uncertain-create" && <Button variant="ghost" size="small" disabled={state.busy} onClick={onRetryUncertain}><AlertTriangle size={13} /> Reintentar con posible duplicado</Button>}
          {issue.kind === "uncertain-delete" && <Button variant="ghost" size="small" disabled={state.busy} onClick={onRetryDelete}><AlertTriangle size={13} /> Reintentar eliminación</Button>}
          {issue.kind === "uncertain-create" && issue.candidates?.map((candidate) => (
            <Button key={candidate.id} variant="ghost" size="small" disabled={state.busy} title={`UUID ${candidate.id}`} onClick={() => onAssociateCandidate(candidate)}><Check size={13} /> {candidateLabel(candidate)}</Button>
          ))}
        </div>
      )}
      {issue?.kind === "conflict" && issue.remote && (
        <div className="geometry-persistence-actions">
          <Button variant="outline" size="small" disabled={state.busy} onClick={onUseRemote}><RefreshCw size={13} /> Cargar versión del servidor</Button>
          <Button variant="ghost" size="small" disabled={state.busy} onClick={onKeepLocal}><Save size={13} /> Conservar mis cambios y volver a guardar</Button>
        </div>
      )}
      {issue?.kind === "conflict" && !issue.remote && <Button variant="outline" size="small" disabled={state.busy} onClick={onReconcile}><RefreshCw size={13} /> Consultar versión actual</Button>}
      {issue?.kind === "delete-conflict" && issue.remote && <div className="geometry-persistence-actions">
        <Button variant="outline" size="small" disabled={state.busy} onClick={onConfirmRemoteDelete}><X size={13} /> Eliminar versión actual</Button>
        <Button variant="ghost" size="small" disabled={state.busy} onClick={onUseRemote}><RefreshCw size={13} /> Cargar y conservar la versión del servidor</Button>
      </div>}
      {issue?.kind === "delete-conflict" && !issue.remote && <Button variant="outline" size="small" disabled={state.busy} onClick={onReconcile}><RefreshCw size={13} /> Consultar versión actual</Button>}
      {issue?.kind === "remote-missing" && persistent && <div className="geometry-persistence-actions">
        <Button variant="outline" size="small" disabled={state.busy} onClick={onSaveAsNew}><Save size={13} /> Guardar como nuevo elemento</Button>
        <Button variant="ghost" size="small" disabled={state.busy} onClick={onRemoveLocal}><X size={13} /> Quitar del mapa</Button>
      </div>}
    </div>
  );
}
