import { useEffect } from "react";
import { AlertTriangle, Cloud, FolderOpen, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";

type ProjectSwitchDialogProps = {
  targetName: string | null;
  currentName: string | null;
  hasUnsaved: boolean;
  saving: boolean;
  error: string | null;
  onSaveAndContinue: () => void;
  onContinueTemporary: () => void;
  onDiscard: () => void;
  onCancel: () => void;
};

export function ProjectSwitchDialog({ targetName, currentName, hasUnsaved, saving, error, onSaveAndContinue, onContinueTemporary, onDiscard, onCancel }: ProjectSwitchDialogProps) {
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
          {targetName
            ? `Se abrirá «${targetName}». ${currentName ? `El contenido actual de «${currentName}» seguirá guardado en el servidor.` : "El contenido temporal actual no está guardado en el servidor."}`
            : `Se dejará «${currentName ?? "el proyecto actual"}» y el mapa quedará en exploración temporal. Las geometrías locales serán copias desvinculadas de los registros guardados.`}
          {hasUnsaved ? " Hay cambios locales sin guardar." : ""}
        </p>
        {error && <p className="project-switch-dialog__error" role="alert">{error}</p>}
        <div className="project-switch-dialog__actions">
          <Button variant="outline" disabled={saving} onClick={onSaveAndContinue}><Save size={14} /> {saving ? "Guardando…" : targetName ? `Guardar en «${targetName}» y continuar` : "Guardar cambios y continuar"}</Button>
          {!targetName && <Button variant="outline" disabled={saving} onClick={onContinueTemporary}><Cloud size={14} /> Continuar en modo temporal</Button>}
          <Button variant="ghost" disabled={saving} onClick={onDiscard}><FolderOpen size={14} /> Descartar cambios y continuar</Button>
          <Button variant="ghost" disabled={saving} onClick={onCancel}>Cancelar</Button>
        </div>
      </section>
    </div>
  );
}
