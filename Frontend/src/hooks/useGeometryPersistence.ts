import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { GeoJSONDrawingGeometry } from "@/lib/geometry-types";
import { canAssociateCandidate, PersistenceOperationGate, type PersistenceOperationToken, type WorkspaceIdentity } from "@/lib/persistence-operation-gate";
import {
  createGeometry,
  deleteGeometry,
  getStoredGeometry,
  listProjectGeometries,
  patchGeometry,
  PersistenceApiError,
  geometriesEquivalent,
  geometriesExactlyEqual,
  geometriesMatchGeoJSONSerialization,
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
  snapshot?: { name: string; geometry: GeoJSONDrawingGeometry; localRevision: number; geometryPatched?: boolean };
  remote?: StoredGeometry | null;
  candidates?: StoredGeometry[];
};

export type PersistenceView = {
  label: string;
  busy: boolean;
  dirty: boolean;
  issue?: Issue;
};

type OperationKind = "saving" | "deleting" | "reconciling";

export type PersistentGeometryAnalysisIdentity = {
  projectId: string;
  geometryId: string;
  geometryRevision: number;
  localGeometryRevision: number;
  savedLocalGeometryRevision: number;
  canonicalGeometry: GeoJSONDrawingGeometry;
  geometryChangesPending: boolean;
  nameChangesPending: boolean;
  eligible: boolean;
  reason?: string;
  workspace: WorkspaceIdentity;
};

function elementGeometry(element: DrawnElement): GeoJSONDrawingGeometry | null {
  return element.geoJsonPoint ?? element.geoJsonLineString ?? element.geoJsonGeometry ?? null;
}

export function useGeometryPersistence(elements: DrawnElement[] = []) {
  const [bindings, setBindings] = useState<Record<string, Binding>>({});
  const [issues, setIssues] = useState<Record<string, Issue>>({});
  const [busy, setBusy] = useState<Record<string, OperationKind | undefined>>({});
  const [inFlightCount, setInFlightCount] = useState(0);
  const [identityVersion, setIdentityVersion] = useState(0);
  const gateRef = useRef<PersistenceOperationGate | null>(null);
  if (!gateRef.current) gateRef.current = new PersistenceOperationGate();
  const gate = gateRef.current;
  const elementsRef = useRef(elements);
  elementsRef.current = elements;
  const bindingsRef = useRef(bindings);
  bindingsRef.current = bindings;
  const issuesRef = useRef(issues);
  issuesRef.current = issues;
  const readControllersRef = useRef(new Map<string, AbortController>());

  const updateBindings = useCallback((update: (current: Record<string, Binding>) => Record<string, Binding>) => {
    const next = update(bindingsRef.current);
    bindingsRef.current = next;
    setBindings(next);
    setIdentityVersion((version) => version + 1);
  }, []);
  const updateIssues = useCallback((update: (current: Record<string, Issue>) => Record<string, Issue>) => {
    const next = update(issuesRef.current);
    issuesRef.current = next;
    setIssues(next);
  }, []);

  useEffect(() => () => {
    for (const controller of readControllersRef.current.values()) controller.abort();
    readControllersRef.current.clear();
  }, []);

  const beginOperation = useCallback((localId: string, projectId: string, kind: OperationKind) => {
    const token = gate.begin(localId, projectId);
    if (!token) return null;
    setInFlightCount(gate.activeCount);
    setBusy((current) => ({ ...current, [localId]: kind }));
    return token;
  }, [gate]);

  const finishOperation = useCallback((token: PersistenceOperationToken) => {
    gate.finish(token);
    setInFlightCount(gate.activeCount);
    setBusy((current) => {
      if (!gate.canApply(token)) return current;
      const next = { ...current };
      delete next[token.localId];
      return next;
    });
    const controller = readControllersRef.current.get(token.localId);
    if (controller) readControllersRef.current.delete(token.localId);
  }, [gate]);

  const bindLoaded = useCallback((
    projectId: string,
    localRefs: Array<{ localId: string; geometryRevision: number }>,
    stored: StoredGeometry[],
  ) => {
    if (localRefs.length !== stored.length) throw new Error("El proyecto no se pudo asociar por completo.");
    if (new Set(localRefs.map((item) => item.localId)).size !== localRefs.length
      || new Set(stored.map((item) => item.id)).size !== stored.length) {
      throw new Error("La asociación del proyecto no es uno a uno.");
    }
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
    if (gate.captureWorkspace().projectId !== projectId && !gate.setWorkspace(projectId)) {
      throw new Error("Espera a que terminen las operaciones GIS antes de abrir el proyecto.");
    }
    bindingsRef.current = next;
    issuesRef.current = {};
    setBindings(next);
    setIssues({});
    setIdentityVersion((version) => version + 1);
  }, [gate]);

  const activateWorkspace = useCallback((projectId: string | null) => {
    if (!gate.setWorkspace(projectId)) return false;
    for (const controller of readControllersRef.current.values()) controller.abort();
    readControllersRef.current.clear();
    setBusy({});
    return true;
  }, [gate]);

  const detachAll = useCallback(() => {
    if (!gate.setWorkspace(null)) return false;
    for (const controller of readControllersRef.current.values()) controller.abort();
    readControllersRef.current.clear();
    setBusy({});
    bindingsRef.current = {};
    issuesRef.current = {};
    setBindings({});
    setIssues({});
    setIdentityVersion((version) => version + 1);
    return true;
  }, [gate]);

  const beginWorkspaceTransition = useCallback(() => gate.beginTransition(), [gate]);
  const cancelWorkspaceTransition = useCallback(() => gate.cancelTransition(), [gate]);
  const captureWorkspace = useCallback(() => gate.captureWorkspace(), [gate]);
  const isWorkspaceCurrent = useCallback((identity: WorkspaceIdentity) => gate.isWorkspaceCurrent(identity), [gate]);

  const analysisIdentityFor = useCallback((localId: string, activeProjectId: string | null): PersistentGeometryAnalysisIdentity | null => {
    if (!activeProjectId) return null;
    const element = elementsRef.current.find((item) => item.id === localId);
    const binding = bindingsRef.current[localId];
    if (!element || !binding || binding.projectId !== activeProjectId) return null;
    const currentGeometry = elementGeometry(element);
    // OpenLayers revisions change on geometry edits. Comparing the projected
    // WGS84 coordinates byte-for-byte here would mark an unchanged persisted
    // geometry dirty after its EPSG:4326 -> EPSG:3857 -> EPSG:4326 round trip.
    const geometryChangesPending = !currentGeometry
      || element.geometryRevision !== binding.baselineLocalGeometryRevision;
    const issue = issuesRef.current[localId];
    const workspace = gate.captureWorkspace();
    const operationBusy = gate.isBusy(localId);
    const conflict = issue?.kind === "conflict" || issue?.kind === "delete-conflict"
      || issue?.kind === "remote-missing" || issue?.kind.startsWith("uncertain-");
    const eligible = workspace.projectId === activeProjectId && !gate.isTransitioning && !operationBusy
      && !geometryChangesPending && !conflict;
    const reason = eligible ? undefined
      : geometryChangesPending ? "La geometría tiene cambios sin guardar. Guarda el área antes de vincular el análisis."
        : conflict ? "Resuelve el conflicto de persistencia antes de vincular el análisis."
          : operationBusy || gate.isTransitioning ? "Hay una operación de persistencia en curso."
            : "La geometría ya no pertenece al espacio de trabajo activo.";
    return {
      projectId: binding.projectId,
      geometryId: binding.geometryId,
      geometryRevision: binding.serverGeometryRevision,
      localGeometryRevision: element.geometryRevision,
      savedLocalGeometryRevision: binding.baselineLocalGeometryRevision,
      canonicalGeometry: JSON.parse(JSON.stringify(binding.savedGeometry)) as GeoJSONDrawingGeometry,
      geometryChangesPending,
      nameChangesPending: element.name !== binding.savedName,
      eligible,
      ...(reason ? { reason } : {}),
      workspace,
    };
  }, [gate]);

  const isAnalysisIdentityCurrent = useCallback((localId: string, activeProjectId: string, expected: PersistentGeometryAnalysisIdentity) => {
    if (!gate.isWorkspaceCurrent(expected.workspace) || gate.isTransitioning) return false;
    const current = analysisIdentityFor(localId, activeProjectId);
    const identityStillBound = current?.eligible || (gate.isBusy(localId)
      && current?.reason === "Hay una operación de persistencia en curso."
      && !current.geometryChangesPending);
    return Boolean(identityStillBound
      && current
      && current.projectId === expected.projectId
      && current.geometryId === expected.geometryId
      && current.geometryRevision === expected.geometryRevision
      && current.localGeometryRevision === expected.localGeometryRevision
      && geometriesExactlyEqual(current.canonicalGeometry, expected.canonicalGeometry));
  }, [analysisIdentityFor, gate]);

  const viewFor = useCallback((element: DrawnElement, activeProjectId: string | null): PersistenceView => {
    const operation = busy[element.id];
    const issue = issuesRef.current[element.id];
    const binding = bindingsRef.current[element.id];
    if (operation) return { label: operation === "saving" ? "Guardando" : operation === "deleting" ? "Eliminando" : "Consultando servidor", busy: true, dirty: true, ...(issue ? { issue } : {}) };
    if (!activeProjectId) return { label: "Temporal", busy: false, dirty: false };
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
  }, [busy]);

  const saveElement = useCallback(async (element: DrawnElement, projectId: string | null, forceNew = false): Promise<boolean> => {
    const currentElement = elementsRef.current.find((item) => item.id === element.id);
    if (!projectId || !currentElement || gate.isTransitioning || gate.isBusy(element.id)) return false;
    const geometry = elementGeometry(currentElement);
    if (!geometry) {
      updateIssues((current) => ({ ...current, [element.id]: { kind: "error", message: "La geometría no está disponible para guardar." } }));
      return false;
    }
    const currentIssue = issuesRef.current[element.id];
    if (!forceNew && ["uncertain-create", "uncertain-update", "uncertain-delete", "conflict", "remote-missing"].includes(currentIssue?.kind ?? "")) return false;

    const snapshotBase = { name: currentElement.name.trim(), geometry, localRevision: currentElement.geometryRevision };
    const binding = forceNew ? undefined : bindingsRef.current[element.id];
    const isBound = binding?.projectId === projectId;
    const patch: { name?: string; geometry?: GeoJSONDrawingGeometry } = {};
    if (isBound && snapshotBase.name !== binding.savedName) patch.name = snapshotBase.name;
    const geometryWasExplicitlyEdited = isBound
      && currentElement.geometryRevision !== binding.baselineLocalGeometryRevision;
    const snapshot = { ...snapshotBase, geometryPatched: geometryWasExplicitlyEdited };
    if (geometryWasExplicitlyEdited) patch.geometry = snapshot.geometry;
    if (isBound && Object.keys(patch).length === 0) {
      const latest = bindingsRef.current[element.id];
      if (!latest || latest.projectId !== projectId || latest.geometryId !== binding.geometryId) return false;
      const next = { ...bindingsRef.current, [element.id]: { ...latest, baselineLocalGeometryRevision: snapshot.localRevision } };
      updateBindings(() => next);
      return true;
    }

    const operation = beginOperation(element.id, projectId, "saving");
    if (!operation) return false;
    updateIssues((current) => { if (!gate.canApply(operation)) return current; const next = { ...current }; delete next[element.id]; return next; });
    try {
      const saved = isBound
        ? await patchGeometry(projectId, binding.geometryId, binding.version, patch)
        : await createGeometry(projectId, { name: snapshot.name, geometry: snapshot.geometry });
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      if (!gate.canApply(operation)) return false;
      const nextBindings = { ...bindingsRef.current, [element.id]: {
          projectId,
          geometryId: saved.id,
          version: saved.version,
          serverGeometryRevision: saved.geometry_revision,
          savedName: saved.name,
          savedGeometry: saved.geometry,
          baselineLocalGeometryRevision: snapshot.localRevision,
        } };
      updateBindings(() => nextBindings);
      const nextIssues = { ...issuesRef.current };
      delete nextIssues[element.id];
      issuesRef.current = nextIssues;
      setIssues(nextIssues);
      return true;
    } catch (error) {
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudo guardar el elemento.");
      if (apiError.status === 412) {
        let remote: StoredGeometry | null = null;
        try { if (isBound) remote = await getStoredGeometry(projectId, binding.geometryId); } catch { /* Local edits remain untouched. */ }
        if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "conflict", message: apiError.message, snapshot, remote } }) : current);
      } else if (apiError.outcomeUncertain) {
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: {
          kind: isBound ? "uncertain-update" : "uncertain-create",
          message: apiError.message,
          snapshot,
        } }) : current);
      } else if (isBound && apiError.status === 404) {
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "remote-missing", message: "La geometría ya no existe en el servidor." } }) : current);
      } else {
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "error", message: apiError.message } }) : current);
      }
      return false;
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, gate, updateBindings]);

  const reconcile = useCallback(async (element: DrawnElement, projectId: string | null, removeLocal?: () => void) => {
    const currentElement = elementsRef.current.find((item) => item.id === element.id);
    if (!projectId || !currentElement || gate.isTransitioning || gate.isBusy(element.id)) return;
    const issue = issuesRef.current[element.id];
    const binding = bindingsRef.current[element.id];
    if (!issue) return;
    const operation = beginOperation(element.id, projectId, "reconciling");
    if (!operation) return;
    const controller = new AbortController();
    readControllersRef.current.set(element.id, controller);
    try {
      if (issue.kind === "uncertain-create" && issue.snapshot) {
        const candidates = (await listProjectGeometries(projectId, controller.signal)).filter((item) =>
          item.name === issue.snapshot!.name && geometriesEquivalent(item.geometry, issue.snapshot!.geometry)
          && canAssociateCandidate(bindingsRef.current, element.id, projectId, item));
        if (gate.isCurrent(operation) && elementsRef.current.some((item) => item.id === element.id)
          && issuesRef.current[element.id] === issue) {
          updateIssues((current) => gate.canApply(operation) && current[element.id] === issue
            ? { ...current, [element.id]: { ...issue, candidates } } : current);
        }
      } else if ((issue.kind === "uncertain-update" || issue.kind === "uncertain-delete") && binding) {
        try {
          const remote = await getStoredGeometry(projectId, binding.geometryId, controller.signal);
          if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)
            || issuesRef.current[element.id] !== issue) return;
          if (issue.kind === "uncertain-update" && issue.snapshot) {
            const geometryWasPatched = issue.snapshot.geometryPatched
              ?? issue.snapshot.localRevision !== binding.baselineLocalGeometryRevision;
            const expectedGeometry = geometryWasPatched ? issue.snapshot.geometry : binding.savedGeometry;
            const expectedName = issue.snapshot.name;
            const geometryMatches = geometryWasPatched
              ? geometriesMatchGeoJSONSerialization(remote.geometry, expectedGeometry)
              : geometriesExactlyEqual(remote.geometry, expectedGeometry);
            if (remote.name === expectedName && geometryMatches) {
              updateBindings((current) => gate.canApply(operation) ? ({ ...current, [element.id]: {
                ...binding, version: remote.version, serverGeometryRevision: remote.geometry_revision,
                savedName: remote.name, savedGeometry: remote.geometry,
                baselineLocalGeometryRevision: issue.snapshot!.localRevision,
              } }) : current);
              updateIssues((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
            } else updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "conflict", message: "El servidor conserva una versión distinta.", snapshot: issue.snapshot, remote } }) : current);
          } else updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { ...issue, message: "La geometría sigue en el servidor; puedes volver a intentar eliminarla explícitamente." } }) : current);
        } catch (error) {
          if (error instanceof PersistenceApiError && error.status === 404) {
            if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)
              || issuesRef.current[element.id] !== issue) return;
            if (issue.kind === "uncertain-delete") {
              removeLocal?.();
              updateBindings((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
              updateIssues((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
            }
            else updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "remote-missing", message: "La geometría ya no existe en el servidor; puedes guardarla como un elemento nuevo." } }) : current);
          } else throw error;
        }
      } else if ((issue.kind === "conflict" || issue.kind === "delete-conflict") && binding) {
        const remote = await getStoredGeometry(projectId, binding.geometryId, controller.signal);
        if (gate.isCurrent(operation) && elementsRef.current.some((item) => item.id === element.id)
          && issuesRef.current[element.id] === issue) {
          updateIssues((current) => gate.canApply(operation) && current[element.id] === issue
            ? { ...current, [element.id]: { ...issue, remote } } : current);
        }
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)
        || issuesRef.current[element.id] !== issue) return;
      const message = error instanceof Error ? error.message : "No se pudo consultar el estado remoto.";
      updateIssues((current) => gate.canApply(operation) && current[element.id] === issue
        ? { ...current, [element.id]: { ...issue, message: `${issue.message} ${message}` } } : current);
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, gate, updateBindings]);

  const associateCandidate = useCallback(async (element: DrawnElement, projectId: string | null, candidate: StoredGeometry) => {
    const issue = issuesRef.current[element.id];
    if (!projectId || !elementsRef.current.some((item) => item.id === element.id)
      || issue?.kind !== "uncertain-create" || !issue.snapshot
      || !canAssociateCandidate(bindingsRef.current, element.id, projectId, candidate)
      || gate.isTransitioning || gate.isBusy(element.id)) return;
    if (!gate.reserveCandidate(element.id, candidate.id)) return;
    const operation = beginOperation(element.id, projectId, "reconciling");
    if (!operation) { gate.releaseCandidate(element.id, candidate.id); return; }
    const controller = new AbortController();
    readControllersRef.current.set(element.id, controller);
    try {
      const liveCandidate = await getStoredGeometry(projectId, candidate.id, controller.signal);
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)
        || issuesRef.current[element.id] !== issue
        || !canAssociateCandidate(bindingsRef.current, element.id, projectId, liveCandidate)) return;
      const matchesSnapshot = liveCandidate.name === issue.snapshot.name
        && geometriesExactlyEqual(liveCandidate.geometry, issue.snapshot.geometry);
      updateBindings((current) => gate.canApply(operation) && canAssociateCandidate(current, element.id, projectId, liveCandidate)
        ? { ...current, [element.id]: {
          projectId, geometryId: liveCandidate.id, version: liveCandidate.version,
          serverGeometryRevision: liveCandidate.geometry_revision, savedName: liveCandidate.name,
          savedGeometry: liveCandidate.geometry,
          baselineLocalGeometryRevision: matchesSnapshot ? issue.snapshot!.localRevision : -1,
        } } : current);
      if (matchesSnapshot) {
        updateIssues((current) => gate.canApply(operation) && current[element.id] === issue
          ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
      } else {
        updateIssues((current) => gate.canApply(operation) && current[element.id] === issue ? ({
          ...current,
          [element.id]: {
            kind: "conflict",
            message: "El candidato cambió desde la consulta. Se vinculó explícitamente la versión actual; revisa el conflicto antes de guardar.",
            snapshot: issue.snapshot,
            remote: liveCandidate,
          },
        }) : current);
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!gate.isCurrent(operation) || issuesRef.current[element.id] !== issue) return;
      const message = error instanceof Error ? error.message : "No se pudo comprobar el candidato en el servidor.";
      updateIssues((current) => gate.canApply(operation) && current[element.id] === issue
        ? { ...current, [element.id]: { ...issue, message: `${issue.message} ${message}` } } : current);
    } finally {
      gate.releaseCandidate(element.id, candidate.id);
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, gate]);

  const useRemoteVersion = useCallback((elementId: string,
    replaceGeometry: (id: string, geometry: GeoJSONDrawingGeometry, name: string) => number | false,
    renameOnly?: (id: string, name: string) => void) => {
    const issue = issuesRef.current[elementId];
    const binding = bindingsRef.current[elementId];
    const element = elementsRef.current.find((item) => item.id === elementId);
    if (gate.isTransitioning || gate.isBusy(elementId) || !element
      || (issue?.kind !== "conflict" && issue?.kind !== "delete-conflict") || !issue.remote || !binding
      || binding.projectId !== issue.remote.project_id || binding.geometryId !== issue.remote.id) return false;
    const currentGeometry = elementGeometry(element);
    const localGeometryWasEdited = element.geometryRevision !== binding.baselineLocalGeometryRevision;
    const remoteGeometryWasEdited = !geometriesExactlyEqual(issue.remote.geometry, binding.savedGeometry);
    const mustReplaceGeometry = currentGeometry === null || localGeometryWasEdited || remoteGeometryWasEdited;
    const nextRevision = mustReplaceGeometry ? replaceGeometry(elementId, issue.remote.geometry, issue.remote.name) : element.geometryRevision;
    if (nextRevision === false) return false;
    if (!mustReplaceGeometry && element.name !== issue.remote.name) renameOnly?.(elementId, issue.remote.name);
    updateBindings((current) => ({ ...current, [elementId]: {
      ...binding, version: issue.remote!.version, serverGeometryRevision: issue.remote!.geometry_revision,
      savedName: issue.remote!.name, savedGeometry: issue.remote!.geometry,
      baselineLocalGeometryRevision: nextRevision,
    } }));
    updateIssues((current) => { const next = { ...current }; delete next[elementId]; return next; });
    return true;
  }, [gate]);

  const keepLocalAndReapply = useCallback(async (element: DrawnElement, projectId: string | null) => {
    const currentElement = elementsRef.current.find((item) => item.id === element.id);
    const issue = issuesRef.current[element.id];
    const binding = bindingsRef.current[element.id];
    if (!projectId || !currentElement || gate.isTransitioning || gate.isBusy(element.id)
      || issue?.kind !== "conflict" || !issue.remote || !binding || binding.projectId !== projectId) return;
    const geometry = elementGeometry(currentElement);
    if (!geometry) return;
    const patch: { name?: string; geometry?: GeoJSONDrawingGeometry } = {};
    if (currentElement.name !== issue.remote.name) patch.name = currentElement.name;
    const geometryWasExplicitlyEdited = currentElement.geometryRevision !== binding.baselineLocalGeometryRevision;
    const remoteGeometryWasEdited = !geometriesExactlyEqual(issue.remote.geometry, binding.savedGeometry);
    if (geometryWasExplicitlyEdited || remoteGeometryWasEdited) patch.geometry = geometry;
    if (!Object.keys(patch).length) {
      updateBindings((current) => ({ ...current, [element.id]: { ...binding, version: issue.remote!.version,
        savedName: issue.remote!.name, savedGeometry: issue.remote!.geometry,
        serverGeometryRevision: issue.remote!.geometry_revision, baselineLocalGeometryRevision: currentElement.geometryRevision } }));
      updateIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
      return;
    }
    const snapshot = { name: currentElement.name, geometry, localRevision: currentElement.geometryRevision, geometryPatched: patch.geometry !== undefined };
    const operation = beginOperation(element.id, projectId, "saving");
    if (!operation) return;
    try {
      const saved = await patchGeometry(projectId, binding.geometryId, issue.remote.version, patch);
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return;
      updateBindings((current) => gate.canApply(operation) ? ({ ...current, [element.id]: {
        ...binding, version: saved.version, savedName: saved.name,
        savedGeometry: saved.geometry, serverGeometryRevision: saved.geometry_revision,
        baselineLocalGeometryRevision: snapshot.localRevision,
      } }) : current);
      updateIssues((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
    } catch (error) {
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return;
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudieron conservar los cambios.");
      if (apiError.status === 412) {
        let remote: StoredGeometry | null = null;
        try { remote = await getStoredGeometry(projectId, binding.geometryId); } catch { /* Keep the local copy and the known remote version. */ }
        if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return;
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "conflict", message: apiError.message, snapshot, remote } }) : current);
      } else if (apiError.outcomeUncertain) {
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "uncertain-update", message: apiError.message, snapshot } }) : current);
      } else updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "conflict", message: apiError.message, snapshot, remote: issue.remote } }) : current);
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, gate]);

  const saveMissingAsNew = useCallback((elementId: string) => {
    if (gate.isTransitioning || gate.isBusy(elementId) || !elementsRef.current.some((item) => item.id === elementId)
      || issuesRef.current[elementId]?.kind !== "remote-missing") return;
    updateBindings((current) => { const next = { ...current }; delete next[elementId]; return next; });
    updateIssues((current) => { const next = { ...current }; delete next[elementId]; return next; });
  }, [gate]);

  const removeMissingLocal = useCallback((elementId: string, removeLocal: () => void) => {
    if (gate.isTransitioning || gate.isBusy(elementId) || !elementsRef.current.some((item) => item.id === elementId)
      || issuesRef.current[elementId]?.kind !== "remote-missing") return;
    removeLocal();
    updateBindings((current) => { const next = { ...current }; delete next[elementId]; return next; });
    updateIssues((current) => { const next = { ...current }; delete next[elementId]; return next; });
  }, [gate]);

  const deleteElement = useCallback(async (element: DrawnElement, projectId: string | null, removeLocal: () => void): Promise<boolean> => {
    if (gate.isTransitioning || gate.isBusy(element.id) || !elementsRef.current.some((item) => item.id === element.id)) return false;
    const binding = bindingsRef.current[element.id];
    const issue = issuesRef.current[element.id];
    if (!binding && issue?.kind === "uncertain-create") {
      updateIssues((current) => ({ ...current, [element.id]: {
        ...issue,
        message: `${issue.message} Resuelve el resultado antes de quitar la copia local para evitar perder la referencia a un registro creado.`,
      } }));
      return false;
    }
    if (!projectId || !binding || binding.projectId !== projectId) {
      removeLocal();
      updateIssues((current) => { const next = { ...current }; delete next[element.id]; return next; });
      return true;
    }
    const operation = beginOperation(element.id, projectId, "deleting");
    if (!operation) return false;
    try {
      await deleteGeometry(projectId, binding.geometryId, binding.version);
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      removeLocal();
      updateBindings((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
      updateIssues((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
      return true;
    } catch (error) {
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudo eliminar el elemento.");
      if (apiError.status === 412) {
        let remote: StoredGeometry | null = null;
        try { remote = await getStoredGeometry(projectId, binding.geometryId); } catch { /* Preserve feature and report conflict. */ }
        if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "delete-conflict", message: "La geometría cambió en el servidor y no se eliminó.", remote } }) : current);
      } else if (apiError.outcomeUncertain) {
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "uncertain-delete", message: apiError.message } }) : current);
      } else if (apiError.status === 404) {
        updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "remote-missing", message: "La geometría ya no existe en el servidor; permanece en el mapa hasta que decidas qué hacer." } }) : current);
      } else updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: { kind: "error", message: apiError.message } }) : current);
      return false;
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, gate]);

  const deleteRemoteVersion = useCallback(async (element: DrawnElement, projectId: string | null, removeLocal: () => void): Promise<boolean> => {
    const issue = issuesRef.current[element.id];
    const binding = bindingsRef.current[element.id];
    if (!projectId || gate.isTransitioning || gate.isBusy(element.id)
      || !elementsRef.current.some((item) => item.id === element.id)
      || issue?.kind !== "delete-conflict" || !issue.remote || !binding || binding.projectId !== projectId) return false;
    const operation = beginOperation(element.id, projectId, "deleting");
    if (!operation) return false;
    try {
      await deleteGeometry(projectId, binding.geometryId, issue.remote.version);
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      removeLocal();
      updateBindings((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
      updateIssues((current) => gate.canApply(operation) ? (() => { const next = { ...current }; delete next[element.id]; return next; })() : current);
      return true;
    } catch (error) {
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      const apiError = error instanceof PersistenceApiError ? error : new PersistenceApiError("No se pudo eliminar el elemento.");
      let remote: StoredGeometry | null = issue.remote;
      if (apiError.status === 412) {
        try { remote = await getStoredGeometry(projectId, binding.geometryId); } catch { remote = null; }
      }
      if (!gate.isCurrent(operation) || !elementsRef.current.some((item) => item.id === element.id)) return false;
      updateIssues((current) => gate.canApply(operation) ? ({ ...current, [element.id]: apiError.status === 404
        ? { kind: "remote-missing", message: "La geometría ya no existe en el servidor. Puedes quitar la copia local o guardarla como nueva." }
        : apiError.outcomeUncertain
          ? { kind: "uncertain-delete", message: apiError.message }
          : { kind: "delete-conflict", message: apiError.message, remote } }) : current);
      return false;
    } finally {
      finishOperation(operation);
    }
  }, [beginOperation, finishOperation, gate]);

  const hasPendingFor = useCallback((currentElements: DrawnElement[], projectId: string | null) =>
    Boolean(projectId && currentElements.some((element) => {
      if (gate.isBusy(element.id) || issuesRef.current[element.id]) return true;
      const binding = bindingsRef.current[element.id];
      if (!binding || binding.projectId !== projectId) return true;
      const geometry = elementGeometry(element);
      return element.name !== binding.savedName || !geometry
        || element.geometryRevision !== binding.baselineLocalGeometryRevision;
    })), [gate]);

  const allBusy = useMemo(() => inFlightCount > 0, [inFlightCount]);

  return {
    viewFor, bindLoaded, detachAll, saveElement, reconcile, associateCandidate,
    useRemoteVersion, keepLocalAndReapply, saveMissingAsNew, removeMissingLocal, deleteElement, deleteRemoteVersion,
    hasPendingFor, hasInFlightWrites: inFlightCount > 0, hasInFlightOperations: inFlightCount > 0,
    beginWorkspaceTransition, cancelWorkspaceTransition, activateWorkspace, captureWorkspace, isWorkspaceCurrent, allBusy,
    analysisIdentityFor, isAnalysisIdentityCurrent, identityVersion,
  };
}
