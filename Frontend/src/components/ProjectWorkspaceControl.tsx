import { useState } from "react";
import { FolderOpen, LoaderCircle, Plus, RefreshCw, Save } from "lucide-react";
import type { GISProject } from "@/lib/projects-api";
import { Button } from "@/components/ui/button";

type ProjectWorkspaceControlProps = {
  projects: GISProject[];
  activeProjectId: string | null;
  loading: boolean;
  creating?: boolean;
  switching?: boolean;
  error: string | null;
  missingProject?: boolean;
  onChoose: (id: string | null) => void;
  onCreate: (name: string, description: string) => Promise<GISProject | null>;
  onRetry: () => void;
};

export function ProjectWorkspaceControl({ projects, activeProjectId, loading, creating = false, switching = false, error, missingProject = false, onChoose, onCreate, onRetry }: ProjectWorkspaceControlProps) {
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
      </div>
      {loading && <p className="project-workspace-note" role="status"><LoaderCircle size={13} className="spinner" /> Recuperando proyectos…</p>}
      {switching && <p className="project-workspace-note" role="status"><LoaderCircle size={13} className="spinner" /> Cargando el proyecto completo…</p>}
      {missingProject && <p className="project-workspace-note" role="status">El último proyecto seleccionado ya no está disponible. Continúa en modo temporal o elige otro.</p>}
      {error && <div className="project-workspace-error" role="alert"><span>{error}</span><Button variant="ghost" size="small" onClick={onRetry}><RefreshCw size={13} /> Reintentar</Button></div>}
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
            <Button type="submit" size="small" disabled={!name.trim() || creating}><Save size={13} /> {creating ? "Creando…" : "Crear proyecto"}</Button>
          </div>
        </form>
      )}
    </section>
  );
}
