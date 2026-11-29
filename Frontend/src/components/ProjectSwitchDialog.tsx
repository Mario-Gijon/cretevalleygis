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
        <p id="project-switch-description">
          {currentName
            ? targetName
              ? `Se abrirá «${targetName}». Los elementos ya guardados de «${currentName}» permanecerán en ese proyecto; puedes guardar allí los cambios locales antes de continuar.`
              : `Se dejará «${currentName}» y el mapa quedará en modo temporal. Puedes guardar primero los cambios locales del proyecto actual o conservar el mapa como copia temporal desvinculada.`
            : targetName
              ? `Se abrirá «${targetName}». Los elementos dibujados en el espacio temporal no están guardados y solo pasarán al proyecto si eliges guardarlos allí.`
              : "El mapa ya está en modo temporal. Puedes mantener estos elementos locales o descartarlos para vaciar el espacio de trabajo."}
          {hasUnsaved ? " Hay cambios locales sin guardar." : ""}
          {hasUnsavedComparison ? " También hay selección, criterios o una previsualización de comparación sin guardar." : ""}
        </p>
        {error && <p className="project-switch-dialog__error" role="alert">{error}</p>}
        <div className="project-switch-dialog__actions">
          {(currentName || targetName) && <Button variant="outline" disabled={saving} onClick={onSaveAndContinue}><Save size={14} /> {saving ? "Guardando…" : currentName ? hasUnsavedComparison ? "Guardar áreas y comparación y continuar" : "Guardar cambios del proyecto actual y continuar" : `Guardar elementos temporales en «${targetName}»`}</Button>}
          {!targetName && currentName && <Button variant="outline" disabled={saving} onClick={onContinueTemporary}><Cloud size={14} /> {hasUnsavedComparison ? "Conservar el mapa y descartar la comparación sin guardar" : "Conservar copia temporal desvinculada"}</Button>}
          <Button variant="ghost" disabled={saving} onClick={onDiscard}><FolderOpen size={14} /> {currentName ? "Descartar cambios locales y continuar" : targetName ? "Descartar la copia temporal y abrir" : "Vaciar el espacio temporal"}</Button>
          <Button variant="ghost" disabled={saving} onClick={onCancel}>Cancelar</Button>
        </div>
      </section>
    </div>
  );
}
