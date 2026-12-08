import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { AlertTriangle, Check, Clock3, FilePlus2, FolderOpen, LoaderCircle, Pencil, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { InfoTooltip } from "@/components/InfoTooltip";
import { DssIssuesList } from "@/components/DssIssuesList";
import { Button } from "@/components/ui/button";
import { PersistenceApiError, type GISProject, type ProjectPatch } from "@/lib/projects-api";

type ProjectManagerDialogProps = {
  projects: GISProject[];
  activeProjectId: string | null;
  open: boolean;
  loading: boolean;
  error: string | null;
  creating: boolean;
  createError?: string | null;
  uncertainCreateName?: string | null;
  onRetryUncertainCreate?: () => void;
  onConfirmAction: (message: string, options?: { title?: string; confirmLabel?: string; danger?: boolean }) => Promise<boolean>;
  onClose: () => void;
  onRefresh: () => Promise<unknown> | void;
  onCreate: (name: string, description: string) => Promise<GISProject | null>;
  onUpdate: (project: GISProject, patch: ProjectPatch) => Promise<GISProject>;
  onGet: (id: string) => Promise<GISProject>;
  onDelete: (project: GISProject) => Promise<void>;
  onOpen: (id: string) => void;
  onObserved: (project: GISProject) => void;
  onMissing: (id: string) => void;
  canDeleteActive: boolean;
  closeBlocked?: boolean;
  required?: boolean;
  onPrepareIssue?: () => void;
  continueDraft?: boolean;
  onOpenIssue?: (id: string, status: "active" | "finished") => void;
};

function displayDate(value: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat("es-ES", { dateStyle: "medium", timeStyle: "short" }).format(date)
    : "Fecha no disponible";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "No se pudo completar la operación.";
}

function patchMatches(project: GISProject, patch: ProjectPatch): boolean {
  return (patch.name === undefined || project.name === patch.name.trim())
    && (!Object.hasOwn(patch, "description") || project.description === (patch.description?.trim() || null));
}

export function ProjectManagerDialog({
  projects, activeProjectId, open, loading, error, creating, createError = null, uncertainCreateName = null, onRetryUncertainCreate, onConfirmAction, onClose, onRefresh, onCreate,
  onUpdate, onGet, onDelete, onOpen, onObserved, onMissing, canDeleteActive, closeBlocked = false, required = false, onPrepareIssue, continueDraft = false, onOpenIssue,
}: ProjectManagerDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [workspaceTab, setWorkspaceTab] = useState<"projects" | "issues">("projects");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<"updated" | "name">("updated");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [formMode, setFormMode] = useState<"view" | "edit" | "create">("view");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [conflictProject, setConflictProject] = useState<GISProject | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<GISProject | null>(null);
  const [deleteArmedVersion, setDeleteArmedVersion] = useState<string | null>(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    else if (!open && dialog.open) dialog.close();
  }, [open]);

  const sortedProjects = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase("es");
    return [...projects]
      .filter((project) => !needle || `${project.name}\n${project.description ?? ""}`.toLocaleLowerCase("es").includes(needle))
      .sort((a, b) => sort === "name"
        ? a.name.localeCompare(b.name, "es") || a.id.localeCompare(b.id)
        : b.updated_at.localeCompare(a.updated_at) || a.name.localeCompare(b.name, "es"));
  }, [projects, query, sort]);
  const selected = projects.find((project) => project.id === selectedId) ?? null;

  useEffect(() => {
    if (formMode !== "view") return;
    if (selectedId && sortedProjects.some((project) => project.id === selectedId)) return;
    setSelectedId(sortedProjects.find((project) => project.id === activeProjectId)?.id ?? sortedProjects[0]?.id ?? null);
  }, [activeProjectId, selectedId, sortedProjects, formMode]);

  const startEdit = (project: GISProject) => {
    setSelectedId(project.id);
    setName(project.name);
    setDescription(project.description ?? "");
    setFormMode("edit");
    setFormError(null);
    setNotice(null);
    setConflictProject(null);
    setDeleteTarget(null);
  };

  const startCreate = () => {
    setFormMode("create");
    setName("");
    setDescription("");
    setFormError(null);
    setNotice(null);
    setConflictProject(null);
    setDeleteTarget(null);
  };

  const cancelForm = () => {
    setFormMode("view");
    setFormError(null);
    setConflictProject(null);
  };

  const saveMetadata = async (project: GISProject, version: string, patch: ProjectPatch) => {
    setWorking(true);
    setFormError(null);
    setNotice(null);
    try {
      const updated = await onUpdate({ ...project, version }, patch);
      onObserved(updated);
      setName(updated.name);
      setDescription(updated.description ?? "");
      setFormMode("view");
      setConflictProject(null);
      setNotice("Metadatos actualizados. El mapa y sus geometrías permanecen abiertos.");
    } catch (caught) {
      const writeError = caught instanceof PersistenceApiError ? caught : null;
      if (writeError?.status === 404) {
        onMissing(project.id);
        setFormMode("view");
        setFormError("Este proyecto ya no existe en el servidor.");
      } else if (writeError?.status === 412 || writeError?.outcomeUncertain) {
        try {
          const remote = await onGet(project.id);
          onObserved(remote);
          if (writeError.outcomeUncertain && patchMatches(remote, patch)) {
            setName(remote.name);
            setDescription(remote.description ?? "");
            setFormMode("view");
            setNotice("El servidor confirmó que los metadatos solicitados ya están guardados.");
            setConflictProject(null);
          } else {
            setConflictProject(remote);
            setFormError(writeError.status === 412
              ? "Otra sesión modificó este proyecto. Tus cambios siguen en el formulario."
              : "No se pudo confirmar la escritura. Se consultó el estado actual; tus cambios siguen en el formulario.");
          }
        } catch (readError) {
          if (readError instanceof PersistenceApiError && readError.status === 404) {
            onMissing(project.id);
            setFormMode("view");
            setFormError("Este proyecto ya no existe en el servidor.");
          } else {
            setFormError(`${writeError.message} No se pudo consultar la versión actual; conserva el formulario y vuelve a intentarlo cuando el servidor responda.`);
          }
        }
      } else {
        setFormError(errorMessage(caught));
      }
    } finally {
      setWorking(false);
    }
  };

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const normalizedName = name.trim();
    const normalizedDescription = description.trim() || null;
    if (!normalizedName || normalizedName.length > 120 || (normalizedDescription?.length ?? 0) > 2000) {
      setFormError("Revisa el nombre (hasta 120 caracteres) y la descripción (hasta 2000). ");
      return;
    }
    if (formMode === "create") {
      setWorking(true);
      setFormError(null);
      setNotice(null);
      try {
        const created = await onCreate(normalizedName, description);
        if (created) {
          onObserved(created);
          setSelectedId(created.id);
          setName(created.name);
          setDescription(created.description ?? "");
          setFormMode("view");
          onOpen(created.id);
        }
      } catch (caught) {
        setFormError(errorMessage(caught));
      } finally {
        setWorking(false);
      }
      return;
    }
    if (!selected) return;
    const patch: ProjectPatch = { name: normalizedName, description: normalizedDescription };
    await saveMetadata(conflictProject ?? selected, conflictProject?.version ?? selected.version, patch);
  };

  const reapplyLocalChanges = () => {
    if (!conflictProject) return;
    void saveMetadata(conflictProject, conflictProject.version, { name: name.trim(), description: description.trim() || null });
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteTarget.geometry_count > 0 || (deleteTarget.id === activeProjectId && !canDeleteActive)) return;
    if (deleteArmedVersion !== deleteTarget.version) {
      setDeleteArmedVersion(deleteTarget.version);
      setFormError(`Confirma de nuevo la eliminación de «${deleteTarget.name}».`);
      return;
    }
    setWorking(true);
    setFormError(null);
    setNotice(null);
    try {
      await onDelete(deleteTarget);
      onMissing(deleteTarget.id);
      setDeleteTarget(null);
      setDeleteArmedVersion(null);
      setFormMode("view");
      setFormError(null);
      setNotice(`Se eliminó «${deleteTarget.name}».`);
    } catch (caught) {
      const deleteError = caught instanceof PersistenceApiError ? caught : null;
      if (deleteError?.status === 404) {
        onMissing(deleteTarget.id);
        setDeleteTarget(null);
        setDeleteArmedVersion(null);
        setFormError("El proyecto ya se había eliminado desde otra sesión.");
      } else if (deleteError?.status === 412 || deleteError?.status === 409 || deleteError?.outcomeUncertain) {
        setDeleteArmedVersion(null);
        try {
          const current = await onGet(deleteTarget.id);
          onObserved(current);
          setDeleteTarget(current);
          setFormError(deleteError.status === 412
            ? "El proyecto cambió desde que se cargó. Revisa los datos y confirma de nuevo."
            : deleteError.status === 409
              ? "El servidor encontró elementos geográficos. Se actualizó el recuento y el proyecto se conserva."
              : "No se pudo confirmar la eliminación. Se consultó el estado; no se volverá a enviar automáticamente.");
        } catch (readError) {
          if (readError instanceof PersistenceApiError && readError.status === 404) {
            onMissing(deleteTarget.id);
            setDeleteTarget(null);
            setFormError("El servidor confirmó que el proyecto ya no existe.");
          } else {
            setFormError(`${deleteError.message} No se pudo comprobar si el proyecto se eliminó. Actualiza el catálogo antes de volver a intentarlo.`);
          }
        }
      } else {
        setDeleteArmedVersion(null);
        setFormError(errorMessage(caught));
      }
    } finally {
      setWorking(false);
    }
  };

  const beginDelete = (project: GISProject) => {
    setSelectedId(project.id);
    setFormMode("view");
    setConflictProject(null);
    setDeleteTarget(project);
    setDeleteArmedVersion(null);
    setFormError(null);
    setNotice(null);
  };

  const close = () => {
    if (working || closeBlocked || required) return;
    onClose();
  };

  return (
    <dialog
      ref={dialogRef}
      className="project-manager-dialog"
      aria-labelledby="project-manager-title"
      onCancel={(event) => { event.preventDefault(); close(); }}
      closedby={required ? "none" : "closerequest"}
      onClose={(event) => {
        if (required && open) event.currentTarget.showModal();
        else if (open) onClose();
      }}
    >
      <div className="project-manager-dialog__shell" aria-busy={working}>
        <header className="project-manager-dialog__header">
          <div>
            <h2 id="project-manager-title">{required ? "Elegir espacio de trabajo" : "Gestionar proyectos"}</h2>
            <p>{projects.find((project) => project.id === activeProjectId)?.name
              ? `Activo · ${projects.find((project) => project.id === activeProjectId)?.name}`
              : "Espacio temporal"}</p>
          </div>
          <div className="workspace-manager-actions">
            {onPrepareIssue && <Button variant="outline" size="small" disabled={working || closeBlocked} onClick={onPrepareIssue}>
              <FilePlus2 size={14} /> {continueDraft ? "Continuar creación del Issue" : "Crear Issue"}
            </Button>}
            {!required && <Button variant="ghost" size="icon" aria-label="Cerrar gestor de proyectos" title="Cerrar" disabled={working || closeBlocked} onClick={close}><X size={18} /></Button>}
          </div>
        </header>

        {onOpenIssue && <div className="workspace-manager-tabs" role="group" aria-label="Tipo de espacio">
          <Button size="small" variant={workspaceTab === "projects" ? "primary" : "ghost"} aria-pressed={workspaceTab === "projects"}
            onClick={() => setWorkspaceTab("projects")} disabled={working}>Mis proyectos</Button>
          <Button size="small" variant={workspaceTab === "issues" ? "primary" : "ghost"} aria-pressed={workspaceTab === "issues"}
            onClick={() => setWorkspaceTab("issues")} disabled={working}>Mis Issues</Button>
        </div>}

        {workspaceTab === "issues" && onOpenIssue ? (open && <DssIssuesList onOpenIssue={onOpenIssue} />) : <>
        <div className="project-manager-toolbar">
          <label className="project-manager-search">
            <Search size={16} aria-hidden="true" />
            <span className="sr-only">Buscar por nombre o descripción</span>
            <input value={query} onChange={(event) => setQuery(event.currentTarget.value)} placeholder="Buscar proyectos…" />
          </label>
          <label className="project-manager-sort">
            <span>Ordenar</span>
            <select value={sort} onChange={(event) => setSort(event.currentTarget.value as "updated" | "name")}>
              <option value="updated">Última edición</option>
              <option value="name">Nombre</option>
            </select>
          </label>
          <Button variant="outline" size="small" disabled={loading || working} onClick={() => { void onRefresh(); }}><RefreshCw size={14} /> Actualizar</Button>
          <Button size="small" disabled={loading || working} onClick={startCreate}><Plus size={14} /> Nuevo proyecto</Button>
        </div>

        {(error || formError || (formMode === "create" && createError)) && <p className="project-manager-message project-manager-message--error" role="alert"><AlertTriangle size={15} /> {formError ?? (formMode === "create" ? createError : null) ?? error}</p>}
        {formMode === "create" && uncertainCreateName && onRetryUncertainCreate && <div className="project-manager-message project-manager-message--error" role="alert"><AlertTriangle size={15} /> La solicitud para «{uncertainCreateName}» pudo confirmarse en el servidor. Consultar el catálogo no permite identificarla de forma segura porque los nombres no son únicos.
          <Button variant="outline" size="small" disabled={creating || working} onClick={() => {
            void onConfirmAction(`La solicitud original para «${uncertainCreateName}» pudo haberse confirmado. Repetirla puede crear un duplicado.`, { title: "Reintentar creación", confirmLabel: "Enviar otra vez" }).then((confirmed) => { if (confirmed) onRetryUncertainCreate(); });
          }}>Reintentar creación con riesgo de duplicado</Button>
        </div>}
        {notice && <p className="project-manager-message project-manager-message--success" role="status"><Check size={15} /> {notice}</p>}

        <div className="project-manager-content">
          <section className="project-manager-list" aria-label="Proyectos disponibles">
            {loading && projects.length === 0 ? <p className="project-manager-empty" role="status"><LoaderCircle size={17} className="spinner" /> Cargando proyectos…</p>
              : sortedProjects.length === 0 ? <div className="project-manager-empty">
                <FolderOpen size={22} aria-hidden="true" />
                <strong>{projects.length ? "No hay resultados" : "Aún no hay proyectos"}</strong>
                <span>{projects.length ? "Prueba otra búsqueda." : "Crea un proyecto para guardar elementos geográficos."}</span>
              </div>
                : sortedProjects.map((project) => (
                  <article className={`project-manager-card${selectedId === project.id ? " is-selected" : ""}${project.id === activeProjectId ? " is-active" : ""}`} key={project.id}>
                    <button className="project-manager-card__select" onClick={() => { setSelectedId(project.id); setFormMode("view"); setDeleteTarget(null); setFormError(null); setNotice(null); }} aria-pressed={selectedId === project.id}>
                      <span className="project-manager-card__title">{project.name}</span>
                      {project.id === activeProjectId && <span className="project-manager-active">Activo</span>}
                      {project.description && <span className="project-manager-card__description">{project.description}</span>}
                      <span className="project-manager-card__meta">{project.geometry_count} {project.geometry_count === 1 ? "elemento" : "elementos"} · {displayDate(project.updated_at)}</span>
                    </button>
                    <div className="project-manager-card__actions">
                      <Button variant="ghost" size="small" title={`Abrir ${project.name}`} onClick={() => onOpen(project.id)} disabled={working || closeBlocked}><FolderOpen size={14} /> Abrir</Button>
                      <Button variant="ghost" size="icon" title={`Editar ${project.name}`} aria-label={`Editar ${project.name}`} onClick={() => startEdit(project)} disabled={working}><Pencil size={14} /></Button>
                    </div>
                  </article>
                ))}
          </section>

          <aside className="project-manager-detail" aria-label="Detalle del proyecto">
            {formMode === "create" || (formMode === "edit" && selected) ? <form className="project-manager-form" onSubmit={(event) => { void handleSave(event); }}>
              <div className="project-manager-detail-heading"><span className="project-manager-detail-icon"><FolderOpen size={17} /></span><div><span className="project-manager-eyebrow">{formMode === "create" ? "Proyecto nuevo" : "Editar metadatos"}</span><h3>{formMode === "create" ? "Crear proyecto" : selected?.name}</h3></div></div>
              <label htmlFor="project-manager-name">Nombre</label>
              <input id="project-manager-name" autoFocus value={name} onChange={(event) => setName(event.currentTarget.value)} maxLength={120} required />
              <label htmlFor="project-manager-description">Descripción <span>(opcional)</span></label>
              <textarea id="project-manager-description" value={description} onChange={(event) => setDescription(event.currentTarget.value)} maxLength={2000} rows={5} />
              <div className="project-manager-form__count">{description.length}/2000</div>
              {conflictProject && <div className="project-manager-conflict">
                <strong>Versión actual del servidor</strong>
                <span>{conflictProject.name}</span>
                <span>{conflictProject.description || "Sin descripción"}</span>
                <div><Button variant="outline" size="small" disabled={working} onClick={() => { setName(conflictProject.name); setDescription(conflictProject.description ?? ""); setFormMode("view"); setConflictProject(null); setFormError(null); }}>Cargar versión actual</Button>
                  <Button variant="outline" size="small" disabled={working} onClick={reapplyLocalChanges}>Volver a aplicar mis cambios</Button></div>
              </div>}
              <div className="project-manager-form__actions">
                <Button type="button" variant="ghost" size="small" disabled={working} onClick={cancelForm}>Cancelar</Button>
                <Button type="submit" size="small" disabled={working || !name.trim()}>{working ? <LoaderCircle size={14} className="spinner" /> : <Check size={14} />} {formMode === "create" ? (creating ? "Creando…" : "Crear proyecto") : "Guardar cambios"}</Button>
              </div>
            </form> : deleteTarget ? <section className="project-manager-delete" aria-labelledby="project-delete-title">
              <div className="project-manager-detail-heading"><span className="project-manager-detail-icon project-manager-detail-icon--danger"><Trash2 size={17} /></span><div><span className="project-manager-eyebrow">Eliminar proyecto</span><h3 id="project-delete-title">{deleteTarget.name}</h3></div></div>
              <p>Esta acción no se puede deshacer. El servidor solo permite eliminar proyectos sin elementos geográficos guardados.</p>
              {deleteTarget.geometry_count > 0 ? <div className="project-manager-blocked"><AlertTriangle size={16} /> Contiene {deleteTarget.geometry_count} {deleteTarget.geometry_count === 1 ? "elemento" : "elementos"}. Elimínalos primero desde el mapa.</div>
                : deleteTarget.id === activeProjectId && !canDeleteActive ? <div className="project-manager-blocked"><AlertTriangle size={16} /> Cierra el trazado activo y resuelve o retira los elementos del mapa antes de eliminar el proyecto activo.</div>
                  : <div className="project-manager-delete-confirm"><strong>¿Eliminar «{deleteTarget.name}»?</strong><span>Confirma una vez para habilitar el borrado y otra vez para enviarlo.</span></div>}
              <div className="project-manager-form__actions"><Button variant="ghost" size="small" disabled={working} onClick={() => { setDeleteTarget(null); setDeleteArmedVersion(null); setFormError(null); }}>Volver</Button><Button type="button" variant="outline" size="small" className="project-manager-delete-confirm-button" disabled={working || deleteTarget.geometry_count > 0 || (deleteTarget.id === activeProjectId && !canDeleteActive)} onClick={() => { void confirmDelete(); }}><Trash2 size={14} /> {working ? "Eliminando…" : deleteArmedVersion === deleteTarget.version ? "Confirmar eliminación" : "Preparar eliminación"}</Button></div>
            </section> : selected ? <section className="project-manager-details">
              <div className="project-manager-detail-heading"><span className="project-manager-detail-icon"><FolderOpen size={17} /></span><div><span className="project-manager-eyebrow">{selected.id === activeProjectId ? "Proyecto activo" : "Proyecto GIS"}</span><h3>{selected.name}</h3></div></div>
              <p className="project-manager-full-description">{selected.description || "Sin descripción."}</p>
              <dl>
                <div><dt>Elementos guardados</dt><dd>{selected.geometry_count}</dd></div>
                <div><dt>Creado</dt><dd><Clock3 size={13} /> {displayDate(selected.created_at)}</dd></div>
                <div><dt>Última edición <InfoTooltip label="Qué indica la fecha de edición">La fecha corresponde al nombre o a la descripción del proyecto.</InfoTooltip></dt><dd><Clock3 size={13} /> {displayDate(selected.updated_at)}</dd></div>
              </dl>
              <div className="project-manager-detail-actions"><Button size="small" onClick={() => onOpen(selected.id)} disabled={working || closeBlocked}><FolderOpen size={14} /> Abrir proyecto</Button><Button variant="outline" size="small" onClick={() => startEdit(selected)} disabled={working}><Pencil size={14} /> Editar</Button><Button variant="ghost" size="small" className="project-manager-delete-action" onClick={() => beginDelete(selected)} disabled={working}><Trash2 size={14} /> Eliminar</Button></div>
            </section> : <div className="project-manager-empty project-manager-empty--detail"><FolderOpen size={22} /><span>Selecciona un proyecto para consultar sus detalles.</span></div>}
          </aside>
        </div>

        </>}

        <footer className="project-manager-dialog__footer">
          {workspaceTab === "projects" && <span>{projects.length} {projects.length === 1 ? "proyecto" : "proyectos"}</span>}
          {!required && <Button variant="outline" size="small" disabled={working || closeBlocked} onClick={close}>Cerrar</Button>}
        </footer>
      </div>
    </dialog>
  );
}
