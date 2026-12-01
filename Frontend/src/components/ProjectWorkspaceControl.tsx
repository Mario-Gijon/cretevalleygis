import { useState } from "react";
import { AlertTriangle, FolderOpen, LoaderCircle, Plus, RefreshCw, RotateCw, Save, ScanLine } from "lucide-react";
import type { GISProject } from "@/lib/projects-api";
import { Button } from "@/components/ui/button";

type ProjectWorkspaceControlProps = {
  projects: GISProject[];
  activeProjectId: string | null;
  loading: boolean;
  creating?: boolean;
  switching?: boolean;
  error: string | null;
  createError?: string | null;
  uncertainCreateName?: string | null;
  missingProject?: boolean;
  failedProjectOpenId?: string | null;
  onChoose: (id: string | null) => void;
  onCreate: (name: string, description: string) => Promise<GISProject | null>;
  onRefreshCatalog: () => void;
  onRetryOpen?: () => void;
  onReloadActive?: () => void;
  onRetryUncertainCreate?: () => void;
  onConfirmAction: (message: string, options?: { title?: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
  onManage: () => void;
  elementCount: number;
  onFitWorkspace?: () => void;
  fitMessage?: string | null;
};

export function ProjectWorkspaceControl({ projects, activeProjectId, loading, creating = false, switching = false, error, createError = null, uncertainCreateName = null, missingProject = false, failedProjectOpenId = null, onChoose, onCreate, onRefreshCatalog, onRetryOpen, onReloadActive, onRetryUncertainCreate, onConfirmAction, onManage, elementCount, onFitWorkspace, fitMessage }: ProjectWorkspaceControlProps) {
  const [creatingProject, setCreatingProject] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");

  return (
    <section className="project-workspace-control" aria-label="Proyecto GIS">
      <div className="project-workspace-heading">
        <span className="project-workspace-icon" aria-hidden="true"><FolderOpen size={15} /></span>
        <label htmlFor="active-gis-project">Proyecto</label>
      </div>
      <div className="project-workspace-select-row">
        <select
          id="active-gis-project"
          value={activeProjectId ?? ""}
          disabled={loading || switching || creating}
          onChange={(event) => onChoose(event.currentTarget.value || null)}
          aria-label="Seleccionar proyecto GIS"
        >
          <option value="">Exploración temporal</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
        </select>
        <Button variant="outline" size="icon" disabled={loading || switching || creating} aria-label="Crear proyecto" title="Crear proyecto" onClick={() => setCreatingProject((open) => !open)}>
          <Plus size={15} />
        </Button>
        <Button variant="ghost" size="icon" disabled={loading || switching || creating} aria-label="Actualizar catálogo de proyectos" title="Actualizar lista" onClick={onRefreshCatalog}>
          <RefreshCw size={14} />
        </Button>
      </div>
      <div className="project-workspace-actions">
        <Button variant="outline" size="small" disabled={loading || switching || creating} onClick={onManage}><FolderOpen size={13} /> Gestionar proyectos</Button>
        {elementCount > 0 && onFitWorkspace && <Button variant="ghost" size="small" disabled={switching} onClick={onFitWorkspace}><ScanLine size={13} /> Ver todas las geometrías</Button>}
      </div>
      {fitMessage && <p className="project-workspace-note" role="status">{fitMessage}</p>}
      {activeProjectId && onReloadActive && <Button className="project-workspace-reload" variant="ghost" size="small" disabled={loading || switching || creating} onClick={onReloadActive}>
        <RotateCw size={13} /> Recargar proyecto desde el servidor
      </Button>}
      {loading && <p className="project-workspace-note" role="status"><LoaderCircle size={13} className="spinner" /> Recuperando proyectos…</p>}
      {switching && <p className="project-workspace-note" role="status"><LoaderCircle size={13} className="spinner" /> Cargando el proyecto completo…</p>}
      {missingProject && <p className="project-workspace-note" role="status">El último proyecto seleccionado ya no está disponible. Continúa en modo temporal o elige otro.</p>}
      {error && <div className="project-workspace-error" role="alert"><span>{error}</span>
        {failedProjectOpenId && onRetryOpen && <Button variant="outline" size="small" disabled={loading || switching} onClick={onRetryOpen}><RotateCw size={13} /> Reintentar apertura</Button>}
        <Button variant="ghost" size="small" disabled={loading || switching} onClick={onRefreshCatalog}><RefreshCw size={13} /> Actualizar catálogo</Button>
      </div>}
      {creatingProject && (
        <form className="project-create-form" onSubmit={async (event) => {
          event.preventDefault();
          if (!name.trim()) return;
          const createdProject = await onCreate(name, description);
          if (!createdProject) return;
          setName(""); setDescription(""); setCreatingProject(false);
        }}>
          <label htmlFor="new-project-name">Nombre del proyecto</label>
          <input id="new-project-name" value={name} maxLength={120} required onChange={(event) => setName(event.currentTarget.value)} />
          <label htmlFor="new-project-description">Descripción <span>(opcional)</span></label>
          <textarea id="new-project-description" value={description} maxLength={2000} rows={2} onChange={(event) => setDescription(event.currentTarget.value)} />
          <div className="project-create-actions">
            <Button type="button" variant="ghost" size="small" onClick={() => setCreatingProject(false)}>Cancelar</Button>
            <Button type="submit" size="small" disabled={!name.trim() || creating || Boolean(uncertainCreateName)}><Save size={13} /> {creating ? "Creando…" : "Crear proyecto"}</Button>
          </div>
          {createError && <p className="project-workspace-error" role="alert">{createError}</p>}
          {uncertainCreateName && onRetryUncertainCreate && <Button type="button" variant="ghost" size="small" disabled={creating || loading} onClick={() => {
            void onConfirmAction(`La solicitud original para «${uncertainCreateName}» pudo haberse confirmado. Repetirla puede crear un duplicado.`, { title: "Reintentar creación", confirmLabel: "Enviar otra vez" }).then((confirmed) => { if (confirmed) onRetryUncertainCreate(); });
          }}><AlertTriangle size={13} /> Reintentar con riesgo de duplicado</Button>}
        </form>
      )}
    </section>
  );
}
