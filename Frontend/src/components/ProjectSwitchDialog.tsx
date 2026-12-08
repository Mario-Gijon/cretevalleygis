import { useEffect } from "react";
import { AlertTriangle, Cloud, FolderOpen, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";

type ProjectSwitchDialogProps = {
  targetName: string | null;
  currentName: string | null;
  hasUnsaved: boolean;
  hasUnsavedComparison?: boolean;
  saving: boolean;
  error: string | null;
  onSaveAndContinue: () => void;
  onContinueTemporary: () => void;
  onDiscard: () => void;
  onCancel: () => void;
};

export function ProjectSwitchDialog({ targetName, currentName, hasUnsaved, hasUnsavedComparison = false, saving, error, onSaveAndContinue, onContinueTemporary, onDiscard, onCancel }: ProjectSwitchDialogProps) {
  useEffect(() => {
    if (saving) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCancel();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onCancel, saving]);

  return (
    <div className="project-switch-scrim" role="presentation">
      <section className="project-switch-dialog" role="dialog" aria-modal="true" aria-labelledby="project-switch-title" aria-describedby="project-switch-description">
        <div className="project-switch-dialog__heading">
          <span><AlertTriangle size={18} aria-hidden="true" /></span>
          <Button variant="ghost" size="icon" aria-label="Cancelar cambio de proyecto" disabled={saving} onClick={onCancel}><X size={16} /></Button>
        </div>
        <h2 id="project-switch-title">Cambiar espacio de trabajo</h2>
        <div className="project-switch-context" id="project-switch-description">
          <span><small>Actual</small><strong>{currentName ?? "Espacio temporal"}</strong></span>
          <span><small>Destino</small><strong>{targetName ?? "Espacio temporal"}</strong></span>
        </div>
        <p>{currentName ? "Los elementos guardados permanecen en su proyecto." : "Los elementos temporales solo se guardan si eliges guardarlos en el destino."}</p>
        {hasUnsaved && <p className="project-switch-warning"><AlertTriangle size={14} /> Hay cambios locales sin guardar.</p>}
        {hasUnsavedComparison && <p className="project-switch-warning"><AlertTriangle size={14} />
          {currentName && !targetName
            ? "La selección o previsualización de la comparación se descartará al conservar la copia temporal."
            : "La selección o previsualización de la comparación no está guardada."}
        </p>}
        {error && <p className="project-switch-dialog__error" role="alert">{error}</p>}
        <div className="project-switch-dialog__actions">
          {(currentName || targetName) && <Button variant="outline" disabled={saving} onClick={onSaveAndContinue}><Save size={14} /> {saving ? "Guardando…" : currentName ? "Guardar cambios y continuar" : "Guardar elementos y abrir destino"}</Button>}
          {!targetName && currentName && <Button variant="outline" disabled={saving} onClick={onContinueTemporary}><Cloud size={14} /> {hasUnsavedComparison ? "Conservar copia y descartar comparación" : "Mantener copia temporal"}</Button>}
          <Button variant="ghost" disabled={saving} onClick={onDiscard}><FolderOpen size={14} /> {currentName ? "Descartar cambios y continuar" : targetName ? "Descartar copia y abrir" : "Vaciar espacio temporal"}</Button>
          <Button variant="ghost" disabled={saving} onClick={onCancel}>Cancelar</Button>
        </div>
      </section>
    </div>
  );
}
