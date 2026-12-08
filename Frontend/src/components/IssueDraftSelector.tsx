import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, ChevronRight, Folder, MapPin, Pentagon, Route, X } from "lucide-react";
import { IssueCriteriaStep, IssueCriteriaSummary, supportsSelection } from "@/components/IssueCriteriaStep";
import {
  createIssuePreparationIdentity, getIssuePreparationCatalog, isCurrentIssuePreparationIdentity,
  isSolarIssueCriterion, previewIssuePreparation,
  type IssueCoverage, type IssuePreparationCatalog,
} from "@/lib/issue-preparation-api";
import { Button } from "@/components/ui/button";
import {
  discardSharedIssueDraft, generateSharedIssueDraft, getActiveIssueDraft, getSharedIssueDraft, hasExactSolarPreparation, IssueDraftApiError, saveSharedIssueSelection,
  reviewSharedIssuePreparation, startSharedIssueDraft, type DraftGeometry, type DraftSelection, type SharedIssueDraft,
} from "@/lib/issue-drafts-api";
import { asDraftGeometry, draftGeometryKey, toggleDraftGeometry } from "@/lib/issue-selection";
import {
  getStoredGeometry, listProjectGeometries, PersistenceApiError, type GISProject, type StoredGeometry,
} from "@/lib/projects-api";

const geometryLabels = { Point: "Punto", LineString: "Línea", Polygon: "Área", MultiPolygon: "Área múltiple" };
const geometryIcons = { Point: MapPin, LineString: Route, Polygon: Pentagon, MultiPolygon: Pentagon };

type SelectionProblem = { previous: DraftGeometry; replacement: DraftGeometry | null };

async function inspectSelection(selection: DraftGeometry[], signal: AbortSignal): Promise<SelectionProblem[]> {
  const problems = await Promise.all(selection.map(async (previous) => {
    try {
      const current = asDraftGeometry(await getStoredGeometry(previous.projectId, previous.geometryId, signal));
      return current.version === previous.version ? null : { previous, replacement: current };
    } catch (error) {
      if (error instanceof PersistenceApiError && error.status === 404) return { previous, replacement: null };
      throw error;
    }
  }));
  return problems.filter((item): item is SelectionProblem => item !== null);
}

type ProjectFolderProps = {
  project: GISProject;
  query: string;
  busy: boolean;
  selected: Set<string>;
  onToggle: (item: DraftGeometry) => void;
  onVisit: (projectId: string) => void;
};

function ProjectFolder({ project, query, busy, selected, onToggle, onVisit }: ProjectFolderProps) {
  const [expanded, setExpanded] = useState(false);
  const [rows, setRows] = useState<StoredGeometry[] | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const open = expanded || Boolean(query);
  useEffect(() => {
    if (!open || rows) return;
    const controller = new AbortController();
    setError("");
    void listProjectGeometries(project.id, controller.signal).then(setRows).catch((reason) => {
      if (!controller.signal.aborted) setError(reason.message || "No se pudieron cargar las geometrías.");
    });
    return () => controller.abort();
  }, [open, project.id, retry, rows]);
  const projectMatches = project.name.toLocaleLowerCase("es").includes(query);
  const visible = rows?.filter((item) => projectMatches || item.name.toLocaleLowerCase("es").includes(query));
  if (query && rows && !projectMatches && !visible?.length) return null;
  return <section className="issue-selector-folder">
    <div className="issue-selector-folder__header">
      <button type="button" className="issue-selector-folder__toggle" aria-expanded={open} aria-disabled={Boolean(query)} onClick={() => { if (!query) setExpanded((value) => !value); }}>
        <ChevronRight className={open ? "is-expanded" : ""} size={16} aria-hidden="true" />
        <Folder size={16} aria-hidden="true" />
        <span>{project.name}</span>
        <span className="issue-selector-count">{project.geometry_count}</span>
      </button>
      <Button variant="ghost" size="small" disabled={busy} onClick={() => onVisit(project.id)}>Ver proyecto</Button>
    </div>
    {open && <div className="issue-selector-folder__items">
      {error ? <div role="alert" className="issue-selector-row">{error} <Button size="small" variant="ghost" onClick={() => setRetry((value) => value + 1)}>Reintentar</Button></div>
        : !visible ? <p role="status">Cargando geometrías…</p>
        : visible.length === 0 ? <p>Sin geometrías guardadas</p>
        : visible.map((item) => {
          const geometry = asDraftGeometry(item);
          const Icon = geometryIcons[geometry.type];
          return <label className="issue-selector-row" key={item.id}>
            <input type="checkbox" checked={selected.has(draftGeometryKey(geometry))} disabled={busy} onChange={() => onToggle(geometry)} />
            <Icon size={16} aria-hidden="true" />
            <span>{item.name}</span>
            <small>{geometryLabels[geometry.type]}</small>
          </label>;
        })}
    </div>}
  </section>;
}

type IssueDraftSelectorProps = {
  draftId: string | null;
  projects: GISProject[];
  projectStatus: { loading: boolean; error: string | null };
  onRefreshProjects: () => void;
  onClose: () => void;
  onVisitProject: (id: string) => void;
  onReturnToDss: (id: string) => void;
  returnError?: string | null;
};

export function IssueDraftSelector({
  draftId, projects, projectStatus, onRefreshProjects, onClose, onVisitProject, onReturnToDss, returnError,
}: IssueDraftSelectorProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const abort = useRef<AbortController | null>(null);
  const remote = useRef<SharedIssueDraft | null>(null);
  const pending = useRef<{ selection: DraftSelection; operationId: string } | null>(null);
  const previewIdentity = useRef("");
  const writing = useRef(false);
  const [draft, setDraft] = useState<SharedIssueDraft | null>(null);
  const [selection, setSelection] = useState<DraftSelection>({ step: 0, alternatives: [], criteria: [] });
  const [problems, setProblems] = useState<SelectionProblem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [query, setQuery] = useState("");
  const [confirmReplacement, setConfirmReplacement] = useState(false);
  const [generateMode, setGenerateMode] = useState<"append" | "replace">("append");
  const [catalog, setCatalog] = useState<IssuePreparationCatalog | null>(null);
  const [coverage, setCoverage] = useState<IssueCoverage | null>(null);
  const [coverageError, setCoverageError] = useState("");
  const [coverageRetry, setCoverageRetry] = useState(0);
  const [exactReviewing, setExactReviewing] = useState(false);
  const alternatives = selection.alternatives ?? [];
  const alternativesKey = JSON.stringify(alternatives);
  const selectedCriteria = selection.criteria ?? [];
  const usableCriteria = new Set(catalog?.criteria.filter((criterion) => supportsSelection(criterion, alternatives)).map((item) => item.id));
  const incompatibleCriteria = selectedCriteria.filter((id) => !usableCriteria.has(id));
  const solarSelected = selectedCriteria.some((id) => id.startsWith("solar-irradiation-mean-pvgis6-"));
  const solarCriterionIds = new Set(catalog?.criteria.filter(isSolarIssueCriterion).map(({ id }) => id) ?? []);
  const persistedSolarSelected = (draft?.gis.criteria ?? []).some((id) => solarCriterionIds.has(id));
  const selected = new Set(alternatives.map(draftGeometryKey));
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const step = selection.step ?? 0;
  const showCoverage = step > 0;

  const reload = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError("");
    setConflict(false);
    try {
      const current = draftId ? await getSharedIssueDraft(draftId, signal) : await getActiveIssueDraft(signal);
      if (current && current.state !== "active") throw new Error("Este borrador ya no está disponible.");
      if (signal.aborted) return;
      pending.current = null;
      remote.current = current;
      setDraft(current);
      setSelection(current?.gis ?? { step: 0, alternatives: [], criteria: [] });
      setProblems(await inspectSelection(current?.gis.alternatives ?? [], signal));
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : "No se pudo cargar el borrador.");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [draftId]);

  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    dialog.current?.showModal();
    void reload(controller.signal);
    return () => controller.abort();
  }, [reload]);

  useEffect(() => {
    if (!showCoverage || problems.length) return;
    const controller = new AbortController();
    const references = JSON.parse(alternativesKey) as DraftGeometry[];
    const identity = createIssuePreparationIdentity({
      draftId: draft?.id ?? null,
      draftVersion: draft?.version ?? null,
      alternatives,
      criteria: step === 2 ? selectedCriteria : [],
      step,
    });
    previewIdentity.current = identity;
    setCoverage(null);
    setCoverageError("");
    setExactReviewing(step === 2);
    void (async () => {
      try {
        const data = await getIssuePreparationCatalog(controller.signal);
        if (controller.signal.aborted || !isCurrentIssuePreparationIdentity(previewIdentity.current, identity)) return;
        setCatalog(data);
        if (!references.length) return;
        if (step === 2) {
          if (!draft) return;
          const reviewed = await reviewSharedIssuePreparation(draft, data, controller.signal);
          if (controller.signal.aborted || !isCurrentIssuePreparationIdentity(previewIdentity.current, identity)) return;
          remote.current = reviewed.draft;
          setDraft(reviewed.draft);
          setCoverage(reviewed.coverage);
        } else {
          const matrix = await previewIssuePreparation(references, data.criteria.map(({ id }) => id), data, controller.signal);
          if (!controller.signal.aborted && isCurrentIssuePreparationIdentity(previewIdentity.current, identity)) setCoverage(matrix);
        }
      } catch (reason) {
        if (!controller.signal.aborted && isCurrentIssuePreparationIdentity(previewIdentity.current, identity)) setCoverageError(reason instanceof Error ? reason.message : "No se pudieron consultar los criterios.");
      } finally {
        if (!controller.signal.aborted && isCurrentIssuePreparationIdentity(previewIdentity.current, identity)) setExactReviewing(false);
      }
    })();
    return () => {
      controller.abort();
      if (isCurrentIssuePreparationIdentity(previewIdentity.current, identity)) setExactReviewing(false);
    };
  }, [alternativesKey, showCoverage, problems.length, coverageRetry, draftId, draft?.id, draft?.version, step, JSON.stringify(selectedCriteria)]);

  const save = async (next: DraftSelection) => {
    if (writing.current || conflict || !abort.current) return false;
    const { signal } = abort.current;
    const persistedSelection = { ...next, criteria: [...(next.criteria ?? [])] };
    writing.current = true;
    setBusy(true);
    setError("");
    try {
      const operation = pending.current ?? { selection: persistedSelection, operationId: crypto.randomUUID() };
      pending.current = operation;
      if (!remote.current) {
        const started = await startSharedIssueDraft(signal);
        if (started.version !== 1 || Object.keys(started.gis).length) {
          throw new IssueDraftApiError("Ya hay un borrador activo. Recupera la versión guardada para continuar.", 409, "DRAFT_CONFLICT");
        }
        remote.current = started;
      }
      const updated = await saveSharedIssueSelection(remote.current, operation.selection, operation.operationId, signal);
      pending.current = null;
      remote.current = updated;
      if (!signal.aborted) {
        setDraft(updated);
        setSelection(updated.gis);
      }
      return true;
    } catch (reason) {
      if (!signal.aborted) {
        setConflict(reason instanceof IssueDraftApiError && reason.status === 409);
        setError(reason instanceof Error ? reason.message : "No se pudo guardar la selección.");
      }
      return false;
    } finally {
      writing.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const recover = () => {
    if (abort.current && !writing.current) void reload(abort.current.signal);
  };
  const close = () => {
    if (!writing.current && !pending.current) onClose();
  };
  const visit = (id: string) => {
    if (writing.current || pending.current) return;
    onVisitProject(id);
  };
  const goToCriteria = async () => {
    if (!abort.current || writing.current || selection.alternatives?.length === 0) return;
    setBusy(true);
    writing.current = true;
    try {
      const found = await inspectSelection(alternatives, abort.current.signal);
      setProblems(found);
      if (found.length) return;
    } catch (reason) {
      if (!abort.current.signal.aborted) setError(reason instanceof Error ? reason.message : "No se pudieron verificar las geometrías.");
      return;
    } finally {
      writing.current = false;
      setBusy(false);
    }
    await save({ ...selection, step: 1 });
  };
  const replace = async ({ previous, replacement }: SelectionProblem) => {
    const key = draftGeometryKey(previous);
    const next = alternatives.flatMap((item) => draftGeometryKey(item) !== key ? [item] : replacement ? [replacement] : []);
    if (await save({ ...selection, alternatives: next })) {
      setProblems((current) => current.filter((entry) => draftGeometryKey(entry.previous) !== key));
    }
  };

  const replaceDraft = async () => {
    if (!draft || draftId || writing.current || pending.current || !abort.current) return;
    const { signal } = abort.current;
    writing.current = true;
    setBusy(true);
    setError("");
    try {
      await discardSharedIssueDraft(draft, signal);
      if (signal.aborted) return;
      remote.current = null;
      setDraft(null);
      setSelection({ step: 0, alternatives: [], criteria: [] });
      setProblems([]);
      setConfirmReplacement(false);
      setGenerateMode("append");
    } catch (reason) {
      if (!signal.aborted) {
        setConfirmReplacement(false);
        setError(reason instanceof Error ? reason.message : "No se pudo descartar el borrador.");
      }
    } finally {
      writing.current = false;
      if (!signal.aborted) setBusy(false);
    }
  };

  const generate = async () => {
    if (!draft || writing.current || !abort.current) return;
    if (!hasExactSolarPreparation({
      solarSelected,
      preparationReviewed: draft.preparationReviewed === true,
      solarEligible: coverage?.solar_publication_eligibility.eligible === true,
      preparationFingerprint: coverage?.preparation_fingerprint,
    })) {
      setError("Actualiza y confirma un preview solar exacto, completo y compatible antes de generar la selección.");
      return;
    }
    if (draft.generatedSelectionCurrent) {
      onReturnToDss(draft.id);
      return;
    }
    writing.current = true;
    setBusy(true);
    setError("");
    try {
      const updated = await generateSharedIssueDraft(
        draft, generateMode, abort.current.signal, solarSelected ? coverage?.preparation_fingerprint : undefined,
      );
      if (abort.current.signal.aborted) return;
      remote.current = updated;
      setDraft(updated);
      setSelection(updated.gis);
      onReturnToDss(updated.id);
    } catch (reason) {
      if (!abort.current.signal.aborted) {
        setConflict(reason instanceof IssueDraftApiError && reason.status === 409);
        setError(reason instanceof Error ? reason.message : "No se pudo generar la selección.");
        if (reason instanceof IssueDraftApiError && [404, 412].includes(reason.status)) {
          try { setProblems(await inspectSelection(alternatives, abort.current.signal)); } catch { /* The original error remains visible. */ }
        }
      }
    } finally {
      writing.current = false;
      setBusy(false);
    }
  };

  const savePending = Boolean(pending.current);
  const editBlocked = busy || loading || savePending || exactReviewing;
  return <dialog ref={dialog} className="project-manager-dialog issue-selector" aria-labelledby="issue-selector-title"
    closedby="none" onCancel={(event) => { event.preventDefault(); close(); }}
    onClose={(event) => { if (pending.current) event.currentTarget.showModal(); else onClose(); }}>
    <div className="project-manager-dialog__shell" aria-busy={loading || busy}>
      <header className="project-manager-dialog__header">
        <h2 id="issue-selector-title">{draft || draftId ? "Continuar creación del Issue" : "Crear Issue"}</h2>
        <Button size="icon" variant="ghost" onClick={close} disabled={busy || savePending} aria-label="Cerrar preparación"><X size={18} /></Button>
      </header>
      <div className="issue-selector-body">
        <ol className="issue-stepper" aria-label="Pasos de preparación">
          {["Alternativas", "Criterios", "Revisión"].map((label, index) => <li key={label} aria-current={step === index ? "step" : undefined} data-complete={step > index || undefined}>
            <span>{index + 1}</span><strong>{label}</strong>
          </li>)}
        </ol>
        <div className="issue-selector-heading">
          <h3>{["Alternativas", "Criterios", "Revisión"][step]}</h3>
          <span className="issue-selector-count" aria-live="polite">{alternatives.length} seleccionadas</span>
        </div>
        {draft && !draftId && !confirmReplacement && <Button variant="ghost" size="small" className="issue-new-draft"
          disabled={editBlocked} onClick={() => setConfirmReplacement(true)}>Empezar otro borrador</Button>}
        {confirmReplacement && <section className="issue-replace-draft" aria-label="Confirmar nuevo borrador">
          <p>Se descartarán el borrador activo y su selección GIS.</p>
          <Button size="small" variant="ghost" disabled={busy} onClick={() => setConfirmReplacement(false)}>Cancelar</Button>
          <Button size="small" variant="outline" disabled={editBlocked} onClick={() => { void replaceDraft(); }}>Descartar y empezar</Button>
        </section>}
        {returnError && <p className="project-manager-message project-manager-message--error" role="alert">{returnError}</p>}

        {(error || projectStatus.error) && <div className="project-manager-message project-manager-message--error" role="alert">
          <AlertTriangle size={16} /> {error || projectStatus.error}
          {savePending && !conflict && <Button variant="ghost" size="small" disabled={busy || loading} onClick={recover}>Recuperar guardado</Button>}
          {error ? <Button variant="ghost" size="small" disabled={busy || loading} onClick={() => {
            if (pending.current && !conflict) void save(pending.current.selection);
            else recover();
          }}>{conflict ? "Recuperar borrador" : "Reintentar"}</Button> :
            <Button variant="ghost" size="small" onClick={onRefreshProjects}>Actualizar proyectos</Button>}
        </div>}
        {problems.length > 0 && <ul className="issue-selector-problems" aria-label="Geometrías que requieren revisión">
          {problems.map((problem) => <li key={draftGeometryKey(problem.previous)}>
            <span>{problem.previous.name} · {projectNames.get(problem.previous.projectId) ?? "Proyecto no disponible"} · {problem.replacement ? "Cambió" : "No disponible"}</span>
            <Button variant="outline" size="small" disabled={editBlocked} onClick={() => { void replace(problem); }}>
              {problem.replacement ? "Usar versión actual" : "Quitar"}
            </Button>
          </li>)}
        </ul>}
        {step === 0 && alternatives.length > 0 && <ul className="issue-selected-alternatives" aria-label="Alternativas seleccionadas">
          {alternatives.map((item) => {
            const problem = problems.find(({ previous }) => draftGeometryKey(previous) === draftGeometryKey(item));
            return <li key={draftGeometryKey(item)}>
              <strong>{item.name}</strong>
              <small>{projectNames.get(item.projectId) ?? "Proyecto no disponible"} · {geometryLabels[item.type]}</small>
              {problem && <span role="status">{problem.replacement ? "Los datos han cambiado" : "Geometría no disponible"}</span>}
            </li>;
          })}
        </ul>}
        {step > 0 && coverageError && <div className="project-manager-message project-manager-message--error" role="alert">
          <AlertTriangle size={16} /> {coverageError}
          <Button size="small" variant="ghost" onClick={() => setCoverageRetry((value) => value + 1)}>Reintentar cobertura</Button>
        </div>}
        {step > 0 && catalog && incompatibleCriteria.length > 0 && <div className="project-manager-message project-manager-message--error" role="alert">
          <AlertTriangle size={16} /> Criterios incompatibles con la selección actual.
          <Button size="small" variant="ghost" disabled={editBlocked} onClick={() => {
            const remaining = selectedCriteria.filter((id) => usableCriteria.has(id));
            void save({ ...selection, criteria: remaining });
          }}>Quitar incompatibles</Button>
        </div>}
        {loading || projectStatus.loading ? <p role="status">Cargando…</p> : step === 2 ? <>
          {catalog && <Button variant="ghost" size="small" className="issue-refresh-review" disabled={editBlocked || !alternatives.length}
            onClick={() => setCoverageRetry((value) => value + 1)}>{exactReviewing ? "Revisando resultados…" : "Actualizar revisión"}</Button>}
          <ol className="issue-selector-summary">
            {alternatives.map((item) => <li key={draftGeometryKey(item)}>{item.name} <small>{projectNames.get(item.projectId) ?? "Proyecto no disponible"}</small></li>)}
          </ol>
          {catalog && <IssueCriteriaSummary catalog={catalog} coverage={coverage} alternatives={alternatives} selected={selectedCriteria}
            projectNames={projectNames} persistedSolarSelected={persistedSolarSelected} />}
          {draft?.hasGeneratedSelection && !draft.generatedSelectionCurrent && <fieldset className="issue-merge-mode">
            <legend>Alternativas y criterios GIS existentes</legend>
            <label><input type="radio" name="issue-merge" checked={generateMode === "append"} onChange={() => setGenerateMode("append")} disabled={editBlocked} /> Añadir a la selección</label>
            <label><input type="radio" name="issue-merge" checked={generateMode === "replace"} onChange={() => setGenerateMode("replace")} disabled={editBlocked} /> Reemplazar selección GIS</label>
            <small>Reemplazar solo retira los elementos GIS; las alternativas y criterios manuales del Issue se conservan.</small>
          </fieldset>}
        </> : step === 1 ? (catalog ? <IssueCriteriaStep catalog={catalog} coverage={coverage} alternatives={alternatives} selected={selectedCriteria} disabled={editBlocked}
          onSelect={(criteria) => { void save({ ...selection, criteria }); }} /> : !coverageError && <p role="status">Cargando criterios…</p>) : <>
          <input type="search" aria-label="Buscar proyectos o geometrías" placeholder="Buscar proyectos o geometrías…" value={query} onChange={(event) => setQuery(event.target.value)} />
          {projects.length === 0 && !projectStatus.error && <p>No hay proyectos disponibles.</p>}
          <div className="issue-selector-tree">
            {projects.map((project) => <ProjectFolder key={project.id} project={project} query={query.trim().toLocaleLowerCase("es")} selected={selected}
              busy={editBlocked} onVisit={visit} onToggle={(item) => {
                if (alternatives.length >= 200 && !selected.has(draftGeometryKey(item))) {
                  setError("Puedes seleccionar hasta 200 geometrías.");
                  return;
                }
                void save({ ...selection, alternatives: toggleDraftGeometry(alternatives, item) });
              }} />)}
          </div>
        </>}
      </div>
      <footer className="project-manager-dialog__footer">
        {step === 2 ? <>
          <Button size="small" variant="outline" disabled={editBlocked} onClick={() => { void save({ ...selection, step: 1 }); }}>Atrás</Button>
          <Button size="small" disabled={editBlocked || conflict || problems.length > 0 || !alternatives.length
            || incompatibleCriteria.length > 0 || (selectedCriteria.length > 0 && !coverage)
            || (solarSelected && (!draft?.preparationReviewed || coverage?.solar_publication_eligibility.eligible !== true)) || !draft}
            onClick={() => { void generate(); }}>{busy ? "Generando…" : draft?.generatedSelectionCurrent ? "Abrir borrador en DSS" : "Generar y abrir DSS"}</Button>
          {solarSelected && <small className="issue-solar-blocked">{coverage?.solar_publication_eligibility.eligible === true && draft?.preparationReviewed
            ? "La revisión está confirmada para esta versión del borrador."
            : coverage?.solar_publication_eligibility.eligible === false
              ? "La cobertura o compatibilidad solar no permite publicar esta selección."
              : "Revisa los resultados de esta selección antes de publicar."}</small>}
        </> : step === 1 ? <>
          <Button size="small" variant="outline" disabled={editBlocked} onClick={() => { void save({ ...selection, step: 0 }); }}>Atrás</Button>
          <Button size="small" disabled={editBlocked || !catalog || problems.length > 0 || incompatibleCriteria.length > 0}
            onClick={() => { void save({ ...selection, step: 2 }); }}>Continuar</Button>
        </> : <>
          <Button size="small" variant="outline" disabled={busy || savePending} onClick={close}>Cerrar</Button>
          <Button size="small" disabled={editBlocked || !alternatives.length || problems.length > 0} onClick={() => { void goToCriteria(); }}>Continuar</Button>
        </>}
      </footer>
    </div>
  </dialog>;
}
