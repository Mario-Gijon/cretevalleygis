import { useCallback, useEffect, useRef, useState } from "react";
import { createProject, listProjects, PersistenceApiError, type GISProject, type NewProject } from "@/lib/projects-api";

const ACTIVE_PROJECT_KEY = "crete-valley-gis.active-project";

export function useGISProjects() {
  const [projects, setProjects] = useState<GISProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [uncertainCreate, setUncertainCreate] = useState<NewProject | null>(null);
  const [activeProjectIdState, setActiveProjectIdState] = useState<string | null>(null);
  const [restoreProjectId, setRestoreProjectId] = useState<string | null>(null);
  const catalogRequestRef = useRef<AbortController | null>(null);
  const catalogGenerationRef = useRef(0);
  const creatingRef = useRef(false);
  const uncertainCreateRef = useRef<NewProject | null>(null);
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const refresh = useCallback(async () => {
    catalogRequestRef.current?.abort();
    const controller = new AbortController();
    catalogRequestRef.current = controller;
    const requestId = ++catalogGenerationRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await listProjects(controller.signal);
      if (requestId !== catalogGenerationRef.current || controller.signal.aborted) return null;
      setProjects(next);
      return next;
    } catch (reason) {
      if (requestId !== catalogGenerationRef.current || controller.signal.aborted) return null;
      const message = reason instanceof Error ? reason.message : "No se pudieron recuperar los proyectos.";
      setError(message);
      return null;
    } finally {
      if (requestId === catalogGenerationRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    let selected = "";
    try { selected = localStorage.getItem(ACTIVE_PROJECT_KEY) ?? ""; } catch { /* Storage can be disabled. */ }
    setRestoreProjectId(selected || null);
    void refresh();
    return () => {
      catalogGenerationRef.current += 1;
      catalogRequestRef.current?.abort();
    };
  }, [refresh]);

  const setActiveProjectId = useCallback((id: string | null) => {
    const matchingUncertainProjects = uncertainCreateRef.current
      ? projectsRef.current.filter((project) => project.name === uncertainCreateRef.current!.name
        && project.description === uncertainCreateRef.current!.description)
      : [];
    if (id && matchingUncertainProjects.length === 1 && matchingUncertainProjects[0].id === id) {
      uncertainCreateRef.current = null;
      setUncertainCreate(null);
      setCreateError(null);
    }
    setActiveProjectIdState(id);
    setRestoreProjectId(id);
    try {
      if (id) localStorage.setItem(ACTIVE_PROJECT_KEY, id);
      else localStorage.removeItem(ACTIVE_PROJECT_KEY);
    } catch { /* The active project remains valid for this session. */ }
  }, []);

  const performCreate = useCallback(async (payload: NewProject, explicitDuplicateRisk: boolean) => {
    if (uncertainCreateRef.current && !explicitDuplicateRisk) {
      setCreateError("Primero revisa el catálogo y abre el posible proyecto creado. El nuevo envío se ha bloqueado para evitar duplicados.");
      return null;
    }
    if (creatingRef.current) return null;
    creatingRef.current = true;
    catalogRequestRef.current?.abort();
    catalogGenerationRef.current += 1;
    setCreating(true);
    setError(null);
    try {
      const project = await createProject(payload);
      setProjects((current) => [...current, project].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)));
      uncertainCreateRef.current = null;
      setUncertainCreate(null);
      setCreateError(null);
      return project;
    } catch (reason) {
      const apiError = reason instanceof PersistenceApiError ? reason : null;
      if (apiError?.outcomeUncertain) {
        const snapshot = { name: payload.name.trim(), description: payload.description?.trim() || null };
        uncertainCreateRef.current = snapshot;
        setUncertainCreate(snapshot);
        setCreateError(`No se confirmó si «${snapshot.name}» se creó. Actualiza el catálogo y comprueba si aparece antes de reintentar.`);
        void refresh();
      } else if (explicitDuplicateRisk && uncertainCreateRef.current) {
        setCreateError(`El reintento no confirmó la creación. La solicitud original todavía podría existir. ${reason instanceof Error ? reason.message : "Consulta el catálogo antes de volver a intentarlo."}`);
      } else setCreateError(reason instanceof Error ? reason.message : "No se pudo crear el proyecto.");
      return null;
    } finally { creatingRef.current = false; setCreating(false); }
  }, [refresh]);

  const create = useCallback((payload: NewProject) => performCreate(payload, false), [performCreate]);
  const retryUncertainCreate = useCallback(() => {
    const payload = uncertainCreateRef.current;
    return payload ? performCreate(payload, true) : Promise.resolve(null);
  }, [performCreate]);

  return { projects, loading, creating, error, createError, uncertainCreate, activeProjectId: activeProjectIdState, restoreProjectId, setActiveProjectId, refresh, create, retryUncertainCreate };
}
