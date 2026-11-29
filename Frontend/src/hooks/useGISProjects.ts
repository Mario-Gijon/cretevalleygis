import { useCallback, useEffect, useState } from "react";
import { createProject, listProjects, PersistenceApiError, type GISProject, type NewProject } from "@/lib/projects-api";

const ACTIVE_PROJECT_KEY = "crete-valley-gis.active-project";

export function useGISProjects() {
  const [projects, setProjects] = useState<GISProject[]>([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [activeProjectIdState, setActiveProjectIdState] = useState<string | null>(null);
  const [restoreProjectId, setRestoreProjectId] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let selected = "";
    try { selected = localStorage.getItem(ACTIVE_PROJECT_KEY) ?? ""; } catch { /* Storage can be disabled. */ }
    setRestoreProjectId(selected || null);
    void listProjects(controller.signal).then(setProjects).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "No se pudieron recuperar los proyectos.");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const next = await listProjects();
      setProjects(next);
      return next;
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "No se pudieron recuperar los proyectos.";
      setError(message);
      return null;
    } finally { setLoading(false); }
  }, []);

  const setActiveProjectId = useCallback((id: string | null) => {
    setActiveProjectIdState(id);
    setRestoreProjectId(id);
    try {
      if (id) localStorage.setItem(ACTIVE_PROJECT_KEY, id);
      else localStorage.removeItem(ACTIVE_PROJECT_KEY);
    } catch { /* The active project remains valid for this session. */ }
  }, []);

  const create = useCallback(async (payload: NewProject) => {
    if (creating) return null;
    setCreating(true);
    setError(null);
    try {
      const project = await createProject(payload);
      setProjects((current) => [...current, project].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)));
      return project;
    } catch (reason) {
      const apiError = reason instanceof PersistenceApiError ? reason : null;
      setError(apiError?.outcomeUncertain
        ? "No se recibió confirmación al crear el proyecto. Actualiza la lista antes de volver a intentarlo."
        : reason instanceof Error ? reason.message : "No se pudo crear el proyecto.");
      if (apiError?.outcomeUncertain) void refresh();
      return null;
    } finally { setCreating(false); }
  }, [creating, refresh]);

  return { projects, loading, creating, error, activeProjectId: activeProjectIdState, restoreProjectId, setActiveProjectId, refresh, create };
}
