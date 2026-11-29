import { useCallback, useMemo, useRef, useState } from "react";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { GeoJSONDrawingGeometry } from "@/lib/geometry-types";
import {
  createGeometry,
  deleteGeometry,
  getStoredGeometry,
  listProjectGeometries,
  patchGeometry,
  PersistenceApiError,
  type StoredGeometry,
} from "@/lib/projects-api";

type Binding = {
  projectId: string;
  geometryId: string;
  version: string;
  serverGeometryRevision: number;
  savedName: string;
  savedGeometry: GeoJSONDrawingGeometry;
  baselineLocalGeometryRevision: number;
};

type Issue = {
  kind: "error" | "conflict" | "delete-conflict" | "uncertain-create" | "uncertain-update" | "uncertain-delete" | "remote-missing";
  message: string;
  snapshot?: { name: string; geometry: GeoJSONDrawingGeometry; localRevision: number };
  remote?: StoredGeometry | null;
  candidates?: StoredGeometry[];
};

export type PersistenceView = {
  label: string;
  busy: boolean;
  dirty: boolean;
  issue?: Issue;
};

function elementGeometry(element: DrawnElement): GeoJSONDrawingGeometry | null {
  return element.geoJsonPoint ?? element.geoJsonLineString ?? element.geoJsonGeometry ?? null;
}

function sameGeometry(a: GeoJSONDrawingGeometry, b: GeoJSONDrawingGeometry): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function useGeometryPersistence() {
  const [bindings, setBindings] = useState<Record<string, Binding>>({});
  const [issues, setIssues] = useState<Record<string, Issue>>({});
  const [busy, setBusy] = useState<Record<string, "saving" | "deleting" | undefined>>({});
  const [inFlightCount, setInFlightCount] = useState(0);
  const inFlight = useRef(new Set<string>());

  const bindLoaded = useCallback((
    projectId: string,
    localRefs: Array<{ localId: string; geometryRevision: number }>,
    stored: StoredGeometry[],
  ) => {
    if (localRefs.length !== stored.length) throw new Error("El proyecto no se pudo asociar por completo.");
    const next: Record<string, Binding> = {};
    localRefs.forEach((local, index) => {
      const remote = stored[index];
      if (remote.project_id !== projectId) throw new Error("Una geometría pertenece a otro proyecto.");
      next[local.localId] = {
        projectId,
        geometryId: remote.id,
        version: remote.version,
        serverGeometryRevision: remote.geometry_revision,
        savedName: remote.name,
        savedGeometry: remote.geometry,
        baselineLocalGeometryRevision: local.geometryRevision,
      };
    });
    setBindings(next);
    setIssues({});
  }, []);

  const detachAll = useCallback(() => {
    setBindings({});
    setIssues({});
  }, []);

  const viewFor = useCallback((element: DrawnElement, activeProjectId: string | null): PersistenceView => {
    if (!activeProjectId) return { label: "Temporal", busy: false, dirty: false };
    const operation = busy[element.id];
    const issue = issues[element.id];
    const binding = bindings[element.id];
    if (operation) return { label: operation === "saving" ? "Guardando" : "Eliminando", busy: true, dirty: true, ...(issue ? { issue } : {}) };
    if (issue?.kind === "conflict" || issue?.kind === "delete-conflict") return { label: "Conflicto", busy: false, dirty: true, issue };
    if (issue?.kind === "uncertain-create" || issue?.kind === "uncertain-update" || issue?.kind === "uncertain-delete") {
      return { label: "Resultado incierto", busy: false, dirty: true, issue };
    }
    if (issue?.kind === "remote-missing") return { label: "No existe en servidor", busy: false, dirty: true, issue };
    if (issue) return { label: "Error de guardado", busy: false, dirty: true, issue };
    if (!binding || binding.projectId !== activeProjectId) return { label: "Sin guardar", busy: false, dirty: true };
    const geometryDirty = element.geometryRevision !== binding.baselineLocalGeometryRevision;
    const nameDirty = element.name !== binding.savedName;
    return { label: geometryDirty || nameDirty ? "Cambios sin guardar" : "Guardado", busy: false, dirty: geometryDirty || nameDirty };
  }, [bindings, busy, issues]);

  const saveElement = useCallback(async (element: DrawnElement, projectId: string | null, forceNew = false): Promise<boolean> => {
    if (!projectId || inFlight.current.has(element.id)) return false;
    const geometry = elementGeometry(element);
    if (!geometry) {
      setIssues((current) => ({ ...current, [element.id]: { kind: "error", message: "La geometría no está disponible para guardar." } }));
      return false;
    }
    if (!forceNew && ["uncertain-create", "uncertain-update", "uncertain-delete", "conflict", "remote-missing"].includes(issues[element.id]?.kind ?? "")) return false;

    const snapshot = { name: element.name.trim(), geometry, localRevision: element.geometryRevision };
    const binding = forceNew ? undefined : bindings[element.id];
    const isBound = binding?.projectId === projectId;
    const patch: { name?: string; geometry?: GeoJSONDrawingGeometry } = {};
    if (isBound && snapshot.name !== binding.savedName) patch.name = snapshot.name;
    if (isBound && snapshot.localRevision !== binding.baselineLocalGeometryRevision) patch.geometry = snapshot.geometry;
    if (isBound && Object.keys(patch).length === 0) return true;

    inFlight.current.add(element.id);
    setInFlightCount((count) => count + 1);
    setBusy((current) => ({ ...current, [element.id]: "saving" }));
    setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
    try {
      const saved = isBound
        ? await patchGeometry(projectId, binding.geometryId, binding.version, patch)
        : await createGeometry(projectId, { name: snapshot.name, geometry: snapshot.geometry });
      setBindings((current) => ({
        ...current,
        [element.id]: {
          projectId,
          geometryId: saved.id,
          version: saved.version,
          serverGeometryRevision: saved.geometry_revision,
          savedName: snapshot.name,
          savedGeometry: snapshot.geometry,
          baselineLocalGeometryRevision: snapshot.localRevision,
        },
      }));
      return true;
    } catch (error) {
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudo guardar el elemento.");
      if (apiError.status === 412) {
        let remote: StoredGeometry | null = null;
        try { if (isBound) remote = await getStoredGeometry(projectId, binding.geometryId); } catch { /* Local edits remain untouched. */ }
        setIssues((current) => ({ ...current, [element.id]: { kind: "conflict", message: apiError.message, snapshot, remote } }));
      } else if (apiError.outcomeUncertain) {
        setIssues((current) => ({ ...current, [element.id]: {
          kind: isBound ? "uncertain-update" : "uncertain-create",
          message: apiError.message,
          snapshot,
        } }));
      } else if (isBound && apiError.status === 404) {
        setIssues((current) => ({ ...current, [element.id]: { kind: "remote-missing", message: "La geometría ya no existe en el servidor." } }));
      } else {
        setIssues((current) => ({ ...current, [element.id]: { kind: "error", message: apiError.message } }));
      }
      return false;
    } finally {
      inFlight.current.delete(element.id);
      setInFlightCount((count) => Math.max(0, count - 1));
      setBusy((current) => { const next = { ...current }; delete next[element.id]; return next; });
    }
  }, [bindings, issues]);

  const reconcile = useCallback(async (element: DrawnElement, projectId: string | null, removeLocal?: () => void) => {
    if (!projectId) return;
    const issue = issues[element.id];
    const binding = bindings[element.id];
    if (!issue) return;
    try {
      if (issue.kind === "uncertain-create" && issue.snapshot) {
        const candidates = (await listProjectGeometries(projectId)).filter((item) =>
          item.name === issue.snapshot!.name && sameGeometry(item.geometry, issue.snapshot!.geometry));
        setIssues((current) => ({ ...current, [element.id]: { ...issue, candidates } }));
      } else if ((issue.kind === "uncertain-update" || issue.kind === "uncertain-delete") && binding) {
        try {
          const remote = await getStoredGeometry(projectId, binding.geometryId);
          if (issue.kind === "uncertain-update" && issue.snapshot) {
            const expectedGeometry = issue.snapshot.localRevision !== binding.baselineLocalGeometryRevision
              ? issue.snapshot.geometry : binding.savedGeometry;
            const expectedName = issue.snapshot.name;
            if (remote.name === expectedName && sameGeometry(remote.geometry, expectedGeometry)) {
              setBindings((current) => ({ ...current, [element.id]: {
                ...binding, version: remote.version, serverGeometryRevision: remote.geometry_revision,
                savedName: issue.snapshot!.name, savedGeometry: expectedGeometry,
                baselineLocalGeometryRevision: issue.snapshot!.localRevision,
              } }));
              setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
            } else setIssues((current) => ({ ...current, [element.id]: { kind: "conflict", message: "El servidor conserva una versión distinta.", remote } }));
          } else setIssues((current) => ({ ...current, [element.id]: { ...issue, message: "La geometría sigue en el servidor; puedes volver a intentar eliminarla explícitamente." } }));
        } catch (error) {
          if (error instanceof PersistenceApiError && error.status === 404) {
            if (issue.kind === "uncertain-delete") {
              removeLocal?.();
              setBindings((current) => { const next = { ...current }; delete next[element.id]; return next; });
              setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
            }
            else setIssues((current) => ({ ...current, [element.id]: { kind: "remote-missing", message: "La geometría ya no existe en el servidor; puedes guardarla como un elemento nuevo." } }));
          } else throw error;
        }
      } else if ((issue.kind === "conflict" || issue.kind === "delete-conflict") && binding) {
        const remote = await getStoredGeometry(projectId, binding.geometryId);
        setIssues((current) => ({ ...current, [element.id]: { ...issue, remote } }));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudo consultar el estado remoto.";
      setIssues((current) => ({ ...current, [element.id]: { ...issue, message: `${issue.message} ${message}` } }));
    }
  }, [bindings, issues]);

  const associateCandidate = useCallback(async (element: DrawnElement, projectId: string | null, candidate: StoredGeometry) => {
    const issue = issues[element.id];
    if (!projectId || issue?.kind !== "uncertain-create" || !issue.snapshot || candidate.project_id !== projectId) return;
    setBindings((current) => ({ ...current, [element.id]: {
      projectId, geometryId: candidate.id, version: candidate.version,
      serverGeometryRevision: candidate.geometry_revision, savedName: issue.snapshot!.name,
      savedGeometry: issue.snapshot!.geometry, baselineLocalGeometryRevision: issue.snapshot!.localRevision,
    } }));
    setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
  }, [issues]);

  const useRemoteVersion = useCallback((elementId: string, replaceGeometry: (id: string, geometry: GeoJSONDrawingGeometry, name: string) => number | false) => {
    const issue = issues[elementId];
    const binding = bindings[elementId];
    if ((issue?.kind !== "conflict" && issue?.kind !== "delete-conflict") || !issue.remote || !binding) return false;
    const nextRevision = replaceGeometry(elementId, issue.remote.geometry, issue.remote.name);
    if (nextRevision === false) return false;
    setBindings((current) => ({ ...current, [elementId]: {
      ...binding, version: issue.remote!.version, serverGeometryRevision: issue.remote!.geometry_revision,
      savedName: issue.remote!.name, savedGeometry: issue.remote!.geometry,
      baselineLocalGeometryRevision: nextRevision,
    } }));
    setIssues((current) => { const next = { ...current }; delete next[elementId]; return next; });
    return true;
  }, [bindings, issues]);

  const keepLocalAndReapply = useCallback(async (element: DrawnElement, projectId: string | null) => {
    const issue = issues[element.id];
    const binding = bindings[element.id];
    if (!projectId || issue?.kind !== "conflict" || !issue.remote || !binding) return;
    if (inFlight.current.has(element.id)) return;
    const geometry = elementGeometry(element);
    if (!geometry) return;
    const patch: { name?: string; geometry?: GeoJSONDrawingGeometry } = {};
    if (element.name !== issue.remote.name) patch.name = element.name;
    if (element.geometryRevision !== issue.snapshot?.localRevision || !sameGeometry(geometry, issue.remote.geometry)) patch.geometry = geometry;
    if (!Object.keys(patch).length) {
      setBindings((current) => ({ ...current, [element.id]: { ...binding, version: issue.remote!.version,
        savedName: issue.remote!.name, savedGeometry: issue.remote!.geometry,
        serverGeometryRevision: issue.remote!.geometry_revision, baselineLocalGeometryRevision: element.geometryRevision } }));
      setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
      return;
    }
    inFlight.current.add(element.id);
    setInFlightCount((count) => count + 1);
    setBusy((current) => ({ ...current, [element.id]: "saving" }));
    try {
      const remote = await patchGeometry(projectId, binding.geometryId, issue.remote.version, patch);
      setBindings((current) => ({ ...current, [element.id]: {
        ...binding, version: remote.version, savedName: element.name,
        savedGeometry: geometry, serverGeometryRevision: remote.geometry_revision,
        baselineLocalGeometryRevision: element.geometryRevision,
      } }));
      setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
    } catch (error) {
      const message = error instanceof Error ? error.message : "No se pudieron conservar los cambios.";
      setIssues((current) => ({ ...current, [element.id]: { kind: "conflict", message, remote: issue.remote } }));
    } finally {
      inFlight.current.delete(element.id);
      setInFlightCount((count) => Math.max(0, count - 1));
      setBusy((current) => { const next = { ...current }; delete next[element.id]; return next; });
    }
  }, [bindings, issues, saveElement]);

  const saveMissingAsNew = useCallback((elementId: string) => {
    setBindings((current) => { const next = { ...current }; delete next[elementId]; return next; });
    setIssues((current) => { const next = { ...current }; delete next[elementId]; return next; });
  }, []);

  const removeMissingLocal = useCallback((elementId: string, removeLocal: () => void) => {
    if (issues[elementId]?.kind !== "remote-missing") return;
    removeLocal();
    setBindings((current) => { const next = { ...current }; delete next[elementId]; return next; });
    setIssues((current) => { const next = { ...current }; delete next[elementId]; return next; });
  }, [issues]);

  const deleteElement = useCallback(async (element: DrawnElement, projectId: string | null, removeLocal: () => void): Promise<boolean> => {
    const binding = bindings[element.id];
    if (!projectId || !binding || binding.projectId !== projectId) {
      removeLocal();
      setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
      return true;
    }
    if (inFlight.current.has(element.id)) return false;
    inFlight.current.add(element.id);
    setInFlightCount((count) => count + 1);
    setBusy((current) => ({ ...current, [element.id]: "deleting" }));
    try {
      await deleteGeometry(projectId, binding.geometryId, binding.version);
      removeLocal();
      setBindings((current) => { const next = { ...current }; delete next[element.id]; return next; });
      setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
      return true;
    } catch (error) {
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudo eliminar el elemento.");
      if (apiError.status === 412) {
        let remote: StoredGeometry | null = null;
        try { remote = await getStoredGeometry(projectId, binding.geometryId); } catch { /* Preserve feature and report conflict. */ }
        setIssues((current) => ({ ...current, [element.id]: { kind: "delete-conflict", message: "La geometría cambió en el servidor y no se eliminó.", remote } }));
      } else if (apiError.outcomeUncertain) {
        setIssues((current) => ({ ...current, [element.id]: { kind: "uncertain-delete", message: apiError.message } }));
      } else if (apiError.status === 404) {
        setIssues((current) => ({ ...current, [element.id]: { kind: "remote-missing", message: "La geometría ya no existe en el servidor; permanece en el mapa hasta que decidas qué hacer." } }));
      } else setIssues((current) => ({ ...current, [element.id]: { kind: "error", message: apiError.message } }));
      return false;
    } finally {
      inFlight.current.delete(element.id);
      setInFlightCount((count) => Math.max(0, count - 1));
      setBusy((current) => { const next = { ...current }; delete next[element.id]; return next; });
    }
  }, [bindings]);

  const deleteRemoteVersion = useCallback(async (element: DrawnElement, projectId: string | null, removeLocal: () => void): Promise<boolean> => {
    const issue = issues[element.id];
    const binding = bindings[element.id];
    if (!projectId || issue?.kind !== "delete-conflict" || !issue.remote || !binding || inFlight.current.has(element.id)) return false;
    inFlight.current.add(element.id);
    setInFlightCount((count) => count + 1);
    setBusy((current) => ({ ...current, [element.id]: "deleting" }));
    try {
      await deleteGeometry(projectId, binding.geometryId, issue.remote.version);
      removeLocal();
      setBindings((current) => { const next = { ...current }; delete next[element.id]; return next; });
      setIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
      return true;
    } catch (error) {
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudo eliminar el elemento.");
      let remote: StoredGeometry | null = issue.remote;
      if (apiError.status === 412) {
        try { remote = await getStoredGeometry(projectId, binding.geometryId); } catch { remote = null; }
      }
      setIssues((current) => ({ ...current, [element.id]: apiError.status === 404
        ? { kind: "remote-missing", message: "La geometría ya no existe en el servidor. Puedes quitar la copia local o guardarla como nueva." }
        : apiError.outcomeUncertain
          ? { kind: "uncertain-delete", message: apiError.message }
          : { kind: "delete-conflict", message: apiError.message, remote } }));
      return false;
    } finally {
      inFlight.current.delete(element.id);
      setInFlightCount((count) => Math.max(0, count - 1));
      setBusy((current) => { const next = { ...current }; delete next[element.id]; return next; });
    }
  }, [bindings, issues]);

  const hasPendingFor = useCallback((elements: DrawnElement[], projectId: string | null) =>
    Boolean(projectId && elements.some((element) => viewFor(element, projectId).dirty)), [viewFor]);

  const allBusy = useMemo(() => Object.values(busy).some(Boolean), [busy]);

  return {
    viewFor, bindLoaded, detachAll, saveElement, reconcile, associateCandidate,
    useRemoteVersion, keepLocalAndReapply, saveMissingAsNew, removeMissingLocal, deleteElement, deleteRemoteVersion,
    hasPendingFor, hasInFlightWrites: inFlightCount > 0, allBusy,
  };
}
