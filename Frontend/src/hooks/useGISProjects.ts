import { useCallback, useEffect, useRef, useState } from "react";
import {
  createProject,
  deleteProject,
  listProjects,
  patchProject,
  PersistenceApiError,
  type GISProject,
  type NewProject,
  type ProjectPatch,
} from "@/lib/projects-api";

const ACTIVE_PROJECT_KEY = "crete-valley-gis.active-project";

export function useGISProjects(enabled = true) {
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
  const projectMutationsRef = useRef(new Set<string>());
  const projectsRef = useRef(projects);
  projectsRef.current = projects;

  const supersedeCatalogRequest = useCallback(() => {
    catalogRequestRef.current?.abort();
    catalogRequestRef.current = null;
    catalogGenerationRef.current += 1;
    setLoading(false);
  }, []);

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
    if (!enabled) {
      catalogGenerationRef.current += 1;
      catalogRequestRef.current?.abort();
      catalogRequestRef.current = null;
      setProjects([]);
      setLoading(false);
      setError(null);
      setRestoreProjectId(null);
      return;
    }
    let selected = "";
    try { selected = localStorage.getItem(ACTIVE_PROJECT_KEY) ?? ""; } catch { /* Storage can be disabled. */ }
    setRestoreProjectId(selected || null);
    void refresh();
    return () => {
      catalogGenerationRef.current += 1;
      catalogRequestRef.current?.abort();
    };
  }, [enabled, refresh]);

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
    supersedeCatalogRequest();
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
  }, [refresh, supersedeCatalogRequest]);

  const create = useCallback((payload: NewProject) => performCreate(payload, false), [performCreate]);
  const retryUncertainCreate = useCallback(() => {
    const payload = uncertainCreateRef.current;
    return payload ? performCreate(payload, true) : Promise.resolve(null);
  }, [performCreate]);

  const update = useCallback(async (id: string, version: string, patch: ProjectPatch) => {
    if (projectMutationsRef.current.has(id)) throw new PersistenceApiError("Ya hay una operación en curso sobre este proyecto.", { status: 409 });
    projectMutationsRef.current.add(id);
    supersedeCatalogRequest();
    try {
      const updated = await patchProject(id, version, patch);
      setProjects((current) => current.map((project) => project.id === id ? updated : project));
      return updated;
    } finally {
      projectMutationsRef.current.delete(id);
    }
  }, [supersedeCatalogRequest]);

  const remove = useCallback(async (id: string, version: string) => {
    if (projectMutationsRef.current.has(id)) throw new PersistenceApiError("Ya hay una operación en curso sobre este proyecto.", { status: 409 });
    projectMutationsRef.current.add(id);
    supersedeCatalogRequest();
    try {
      await deleteProject(id, version);
      setProjects((current) => current.filter((project) => project.id !== id));
    } finally {
      projectMutationsRef.current.delete(id);
    }
  }, [supersedeCatalogRequest]);

  const upsert = useCallback((project: GISProject) => {
    setProjects((current) => {
      const exists = current.some((item) => item.id === project.id);
      return (exists ? current.map((item) => item.id === project.id ? project : item) : [...current, project])
        .sort((a, b) => a.name.localeCompare(b.name, "es") || a.id.localeCompare(b.id));
    });
  }, []);

  const forget = useCallback((id: string) => {
    setProjects((current) => current.filter((project) => project.id !== id));
  }, []);

  return {
    projects, loading, creating, error, createError, uncertainCreate,
    activeProjectId: activeProjectIdState, restoreProjectId, setActiveProjectId,
    refresh, create, retryUncertainCreate, update, remove, upsert, forget,
  };
}
