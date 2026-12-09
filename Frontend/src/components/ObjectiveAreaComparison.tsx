import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ArrowDown, ArrowUp, ArrowUpRight, BookOpenCheck, Check, Cloud, Database, Download, FilePlus2, Info, LoaderCircle, Play, RefreshCw, Save, Square, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatTerrainAnalysisWarning } from "@/components/TerrainAnalysisPanel";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { AreaAnalysisState, TerrainAnalysisBatchState, TerrainVariableAnalysis } from "@/lib/terrain-analysis";
import {
  analysisStatusLabel,
  buildObjectiveCriterionCell,
  hasCompatibleObjectiveAnalysis,
  OBJECTIVE_CRITERION_CATEGORIES,
  OBJECTIVE_CRITERIA,
  type ObjectiveCellStatus,
  type ObjectiveCriterion,
} from "@/lib/objective-criteria";
import {
  getObjectiveCriteria,
  createObjectiveComparisonPublication,
  getObjectiveComparisonPublication,
  listObjectiveComparisonPublications,
  getSavedObjectiveComparison,
  ObjectiveComparisonApiError,
  previewObjectiveComparison,
  saveObjectiveComparison,
  type ObjectiveCriteriaCatalog,
  type ObjectiveComparison,
  type ObjectiveComparisonPublication,
  type ObjectiveComparisonPublicationSummary,
  type ObjectiveComparisonRequest,
  type ObjectiveComparisonCell as ServerComparisonCell,
  type SavedObjectiveComparison,
  OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS,
} from "@/lib/objective-comparisons-api";
import { listPersistentAnalyses, type PersistentAnalysisSummary } from "@/lib/persistent-analyses-api";

type ObjectiveAreaComparisonProps = {
  open: boolean;
  projectId: string | null;
  areaPersistence: Record<string, {
    geometryId: string;
    geometryRevision: number;
    geometryChangesPending: boolean;
    nameChangesPending: boolean;
    eligible: boolean;
    reason?: string;
  } | null>;
  areas: DrawnElement[];
  analyses: Record<string, AreaAnalysisState>;
  batchState: TerrainAnalysisBatchState | null;
  selectedAreaIds: string[];
  onSelectedAreaIdsChange: (ids: string[]) => void;
  selectedCriterionIds: string[];
  onSelectedCriterionIdsChange: (ids: string[]) => void;
  onClose: () => void;
  onOpenArea: (areaId: string) => void;
  onCalculate: (areas: DrawnElement[], criterionIds: string[], needsTerrainAnalysis: boolean) => void;
  onStopCalculation: () => void;
  dssImportMode?: boolean;
  onImportToDss?: (publicationId: string) => void;
  onUnsavedChange: (dirty: boolean) => void;
  onBusyChange: (busy: boolean) => void;
  onRegisterSaveHandler: (handler: (() => Promise<boolean>) | null) => void;
};

const valueFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
const COVERAGE_WARNING_THRESHOLD = 90;

const cellStatusLabels: Record<ObjectiveCellStatus | ServerComparisonCell["status"], string> = {
  available: "Disponible",
  partial_data: "Cobertura parcial",
  incompatible: "Análisis incompatible",
  pending: "Pendiente de analizar",
  running: "Análisis en curso",
  invalidated: "Resultado invalidado",
  insufficient_data: "Datos insuficientes",
  error: "Error de procesamiento",
};

function formatCellValue(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "";
  return valueFormat.format(value);
}

function variableQualityNotes(areaName: string, label: string, variable: TerrainVariableAnalysis): string[] {
  if (variable.status === "no_data") return [`${areaName} · ${label}: no hay datos válidos.`];
  if (variable.quality.valid_coverage_percent >= COVERAGE_WARNING_THRESHOLD) return [];
  return [
    `${areaName} · ${label}: cobertura válida baja (${percentFormat.format(variable.quality.valid_coverage_percent)} %). Tenlo en cuenta al interpretar los valores.`,
  ];
}

function collectQualityNotes(
  areas: DrawnElement[],
  analyses: Record<string, AreaAnalysisState>,
): string[] {
  const notes = new Set<string>();
  for (const area of areas) {
    const analysis = analyses[area.id];
    if (analysis?.state !== "completed" || analysis.geometryRevision !== area.geometryRevision || !analysis.result) continue;
    const statistics = analysis.result.result;
    for (const warning of [
      ...statistics.warnings,
      ...statistics.elevation.warnings,
      ...statistics.slope.warnings,
      ...statistics.aspect.warnings,
    ]) {
      // Coverage is rendered once per variable below, including its measured percent.
      // Suppress the backend's equivalent English warnings here to avoid duplicates.
      if (/valid (?:elevation|slope|aspect) coverage of the polygon area/i.test(warning)) continue;
      notes.add(`${area.name}: ${formatTerrainAnalysisWarning(warning)}`);
    }
    for (const [label, variable] of [
      ["elevación", statistics.elevation],
      ["pendiente", statistics.slope],
      ["orientación", statistics.aspect],
    ] as const) {
      variableQualityNotes(area.name, label, variable).forEach((note) => notes.add(note));
    }
  }
  return [...notes];
}

function AnalysisStatus({ area, analysis }: { area: DrawnElement; analysis?: AreaAnalysisState }) {
  const status = analysisStatusLabel(area, analysis);
  return (
    <span className={`comparison-status comparison-status--${status.status}`}>
      {status.status === "running" ? <LoaderCircle className="spinner" size={12} aria-hidden="true" /> : null}
      {status.label}
    </span>
  );
}

function analysisStageLabel(stage: string | undefined): string {
  if (!stage) return "En curso";
  const stages: Record<string, string> = {
    queued: "En cola",
    checking_data: "Comprobando datos",
    preparing_elevation: "Preparando elevación",
    generating_derivatives: "Preparando pendientes y orientación",
    calculating_statistics: "Calculando estadísticas",
    completed: "Completado",
  };
  return stages[stage] ?? stage;
}

function sameValues(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function ComparisonCell({ cell }: { cell: ReturnType<typeof buildObjectiveCriterionCell> }) {
  return (
    <td className={`objective-matrix-cell objective-matrix-cell--${cell.status}`}>
      <span className="objective-matrix-value">
        {cell.status === "available" ? cell.value === null ? "Sin datos" : formatCellValue(cell.value) : cellStatusLabels[cell.status]}
      </span>
      {cell.quality && (
        <span className={`objective-matrix-quality${cell.quality.validCoveragePercent < COVERAGE_WARNING_THRESHOLD ? " objective-matrix-quality--low" : ""}`}>
          {cell.quality.validCoveragePercent < COVERAGE_WARNING_THRESHOLD && <AlertCircle size={11} aria-hidden="true" />}
          Cobertura válida {percentFormat.format(cell.quality.validCoveragePercent)} %
        </span>
      )}
    </td>
  );
}

function ServerComparisonCell({ cell, freshness }: { cell: ServerComparisonCell; freshness: string }) {
  const stale = freshness === "invalidated" || freshness === "incompatible" || freshness === "unknown";
  const hasValue = typeof cell.value === "number" && Number.isFinite(cell.value);
  const valueIsCurrent = !stale && (cell.status === "available" || cell.status === "partial_data") && hasValue;
  const valueIsHistorical = stale && (cell.status === "available" || cell.status === "partial_data") && hasValue;
  const status = stale ? freshness === "invalidated" ? "Obsoleto" : freshness === "unknown" ? "Vigencia sin comprobar" : "Incompatible"
    : cell.status === "available" ? "Disponible"
      : cell.status === "partial_data" ? "Cobertura parcial"
      : cell.status === "insufficient_data" ? "Datos insuficientes"
        : cell.status === "incompatible" ? "Análisis incompatible" : "Pendiente de análisis";
  const source = typeof cell.provenance.source === "string" ? cell.provenance.source : null;
  const quality = cell.quality;
  return (
    <td className={`objective-matrix-cell objective-matrix-cell--${stale ? "invalidated" : cell.status}`}>
      <span className="objective-matrix-value">
        {valueIsCurrent ? valueFormat.format(cell.value!) : valueIsHistorical
          ? `Valor anterior: ${valueFormat.format(cell.value!)}` : (cell.status === "available" || cell.status === "partial_data") && cell.value === null ? "Sin datos" : status}
      </span>
      {!stale && cell.status === "partial_data" && hasValue && (
        <span className="objective-matrix-cell-status">Cobertura parcial · valor informativo</span>
      )}
      {quality && typeof quality.valid_coverage_percent === "number" && (
        <span className={`objective-matrix-quality${quality.valid_coverage_percent < COVERAGE_WARNING_THRESHOLD ? " objective-matrix-quality--low" : ""}`}>
          Cobertura válida {percentFormat.format(quality.valid_coverage_percent)} %
        </span>
      )}
      <details className="objective-cell-provenance">
        <summary><Info size={11} aria-hidden="true" /> Procedencia</summary>
        <dl>
          <dt>Fuente</dt><dd>{source ?? "Solo geometría / sin análisis"}</dd>
          <dt>Resolución</dt><dd>{typeof cell.provenance.resolution_m === "number" ? `${cell.provenance.resolution_m} m` : "No aplica"}</dd>
          <dt>CRS</dt><dd>{typeof cell.provenance.crs === "string" ? cell.provenance.crs : "No aplica"}</dd>
          <dt>Método</dt><dd>{String(cell.provenance.method)}</dd>
          <dt>Criterio</dt><dd>{String(cell.provenance.criterion_definition_version)}</dd>
          <dt>Revisión</dt><dd>{String(cell.provenance.geometry_revision)}</dd>
          {typeof cell.provenance.analysis_uuid === "string" && <><dt>UUID de análisis</dt><dd>{cell.provenance.analysis_uuid}</dd></>}
          {typeof quality?.valid_coverage_percent === "number" && <><dt>Cobertura</dt><dd>{percentFormat.format(quality.valid_coverage_percent)} %</dd></>}
          {Array.isArray(cell.provenance.warnings) && cell.provenance.warnings.length > 0 && <><dt>Avisos</dt><dd>{cell.provenance.warnings.filter((item): item is string => typeof item === "string").join(" · ")}</dd></>}
        </dl>
      </details>
    </td>
  );
}

export function ObjectiveAreaComparison({
  open,
  projectId,
  areaPersistence,
  areas,
  analyses,
  batchState,
  selectedAreaIds,
  onSelectedAreaIdsChange,
  selectedCriterionIds,
  onSelectedCriterionIdsChange,
  onClose,
  onOpenArea,
  onCalculate,
  onStopCalculation,
  dssImportMode = false,
  onImportToDss,
  onUnsavedChange,
  onBusyChange,
  onRegisterSaveHandler,
}: ObjectiveAreaComparisonProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const [mode, setMode] = useState<"temporary" | "persistent">("temporary");
  const [catalog, setCatalog] = useState<ObjectiveCriteriaCatalog | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [saved, setSaved] = useState<SavedObjectiveComparison | null>(null);
  const [savedState, setSavedState] = useState<"loading" | "none" | "saved" | "error">("none");
  const [savedError, setSavedError] = useState<string | null>(null);
  const [savedFreshnessCheck, setSavedFreshnessCheck] = useState<"checking" | "confirmed" | "unknown">("unknown");
  const [preview, setPreview] = useState<ObjectiveComparison | null>(null);
  const [previewSelectionKey, setPreviewSelectionKey] = useState<string | null>(null);
  const [analysisOptions, setAnalysisOptions] = useState<Record<string, PersistentAnalysisSummary[]>>({});
  const [analysisSelections, setAnalysisSelections] = useState<Record<string, string | null>>({});
  const [analysisOptionsError, setAnalysisOptionsError] = useState<string | null>(null);
  const [actionState, setActionState] = useState<"idle" | "loading-preview" | "saving" | "refreshing">("idle");
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [remoteConflict, setRemoteConflict] = useState<SavedObjectiveComparison | null>(null);
  const [selectionTouched, setSelectionTouched] = useState(false);
  const [analysisRefreshVersion, setAnalysisRefreshVersion] = useState(0);
  const [publications, setPublications] = useState<ObjectiveComparisonPublicationSummary[]>([]);
  const [publicationsState, setPublicationsState] = useState<"idle" | "loading" | "error">("idle");
  const [publicationsError, setPublicationsError] = useState<string | null>(null);
  const [showPublications, setShowPublications] = useState(false);
  const [selectedPublication, setSelectedPublication] = useState<ObjectiveComparisonPublication | null>(null);
  const [publicationBusy, setPublicationBusy] = useState(false);
  const [publicationRefreshVersion, setPublicationRefreshVersion] = useState(0);
  const [publicationError, setPublicationError] = useState<string | null>(null);
  const [publicationMessage, setPublicationMessage] = useState<string | null>(null);
  const catalogControllerRef = useRef<AbortController | null>(null);
  const savedControllerRef = useRef<AbortController | null>(null);
  const analysisControllerRef = useRef<AbortController | null>(null);
  const publicationControllerRef = useRef<AbortController | null>(null);
  const publicationListControllerRef = useRef<AbortController | null>(null);

  const actionControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);
  const actionStateRef = useRef<"idle" | "loading-preview" | "saving" | "refreshing">("idle");
  const actionWriteRef = useRef(false);
  const selectionTouchedRef = useRef(false);
  const savedRef = useRef<SavedObjectiveComparison | null>(null);
  const previewRef = useRef<ObjectiveComparison | null>(null);
  const currentProjectRef = useRef(projectId);
  const previousBatchPhaseRef = useRef(batchState?.phase);
  const areasRef = useRef(areas);
  areasRef.current = areas;
  const areaPersistenceRef = useRef(areaPersistence);
  areaPersistenceRef.current = areaPersistence;
  const localPersistentGeometryIdsRef = useRef<Record<string, string>>({});
  for (const [localId, binding] of Object.entries(areaPersistence)) {
    if (binding) localPersistentGeometryIdsRef.current[localId] = binding.geometryId;
  }
  const selectedAreas = useMemo(() => {
    const byId = new Map(areas.map((area) => [area.id, area]));
    return selectedAreaIds.map((id) => byId.get(id)).filter((area): area is DrawnElement => Boolean(area));
  }, [areas, selectedAreaIds]);
  const selectedCriteria = useMemo(
    () => selectedCriterionIds.map((id) => OBJECTIVE_CRITERIA.find((criterion) => criterion.id === id)).filter((criterion): criterion is ObjectiveCriterion => Boolean(criterion)),
    [selectedCriterionIds],
  );
  const selectedCatalogCriteria = useMemo(() => {
    if (mode !== "persistent" || !catalog) return null;
    const selected = new Set(selectedCriterionIds);
    return catalog.criteria.filter((criterion) => selected.has(criterion.id));
  }, [catalog, mode, selectedCriterionIds]);
  const qualityNotes = useMemo(() => collectQualityNotes(selectedAreas, analyses), [selectedAreas, analyses]);
  const persistentCriteria = selectedCatalogCriteria ?? [];
  const activeCriteria = mode === "persistent" ? persistentCriteria : selectedCriteria;
  const needsTerrainAnalysis = (mode === "persistent" ? persistentCriteria : selectedCriteria).some((criterion) => criterion.dependencies.length > 0);
  const reusableCount = needsTerrainAnalysis ? selectedAreas.filter((area) => {
    const analysis = analyses[area.id];
    return analysis?.geometryRevision === area.geometryRevision && hasCompatibleObjectiveAnalysis(analysis)
      && (mode !== "persistent" || Boolean(analysis.persistence?.analysisUuid));
  }).length : 0;
  const trackedCount = needsTerrainAnalysis ? selectedAreas.filter((area) => {
    const analysis = analyses[area.id];
    return analysis?.geometryRevision === area.geometryRevision && (
      analysis.state === "submitting"
      || analysis.state === "running"
      || (analysis.state === "tracking-error" && analysis.analysisId !== undefined)
    );
  }).length : 0;
  const pendingCount = Math.max(0, selectedAreas.length - reusableCount - trackedCount);
  const terrainWorkCount = Math.max(0, selectedAreas.length - reusableCount);
  const batchActive = batchState?.phase === "running" || batchState?.phase === "stopping";
  const batchMatchesSelection = Boolean(batchState
    && sameValues(batchState.areaIds, selectedAreaIds)
    && sameValues(batchState.criterionIds, selectedCriterionIds));
  const showBatchState = Boolean(batchState && (batchActive || batchMatchesSelection));
  const selectedGeometryKey = JSON.stringify(selectedAreas.map((area) => {
    const binding = areaPersistence[area.id];
    return binding ? `${binding.geometryId}:${binding.geometryRevision}` : `${area.id}:local`;
  }));
  const persistentSelectionReady = Boolean(projectId && selectedAreaIds.length > 0
    && selectedAreas.length === selectedAreaIds.length
    && selectedAreas.every((area) => {
      const binding = areaPersistence[area.id];
      return Boolean(binding && binding.eligible && !binding.geometryChangesPending);
    }));
  const selectedGeometrySnapshotPending = selectedAreas.some((area) => {
    const binding = areaPersistence[area.id];
    return !binding || binding.geometryChangesPending || !binding.eligible;
  });
  const unknownSelectedCriteria = mode === "persistent" && catalog
    ? selectedCriterionIds.filter((id) => !catalog.criteria.some((criterion) => criterion.id === id))
    : [];
  const persistentCriteriaToSubmit = mode === "persistent" && catalog
    ? selectedCriterionIds.filter((id) => catalog.criteria.some((criterion) => criterion.id === id))
    : [];
  const activeSelectionKey = JSON.stringify({
    projectId,
    alternatives: selectedAreas.map((area) => {
      const binding = areaPersistence[area.id];
      return [binding?.geometryId ?? area.id, binding?.geometryRevision ?? area.geometryRevision,
        area.geometryRevision, Boolean(binding?.geometryChangesPending), Boolean(binding?.eligible),
        binding ? analysisSelections[binding.geometryId] ?? null : null];
    }),
    criteria: selectedCriterionIds,
  });
  const previewMatchesSelection = Boolean(preview && mode === "persistent" && persistentSelectionReady
    && previewSelectionKey === activeSelectionKey);
  const savedMatchesSelection = Boolean(saved
    && sameValues(saved.selection.alternatives.map((item) => item.geometry_id), selectedAreaIds.map((id) => {
      const area = areas.find((item) => item.id === id);
      return area ? areaPersistence[area.id]?.geometryId ?? id : localPersistentGeometryIdsRef.current[id] ?? id;
    }))
    && saved.selection.alternatives.every((item, index) => {
      const localId = selectedAreaIds[index];
      const area = areas.find((candidate) => candidate.id === localId);
      const binding = area ? areaPersistence[area.id] : undefined;
      return (binding?.geometryRevision ?? item.geometry_revision) === item.geometry_revision
        && (!area || !binding?.geometryChangesPending)
        && (analysisSelections[item.geometry_id] ?? null) === item.analysis_id;
    })
    && sameValues(saved.selection.criteria, selectedCriterionIds));
  const locallyDirty = mode === "persistent"
    ? (saved ? !savedMatchesSelection : selectionTouched) || (preview !== null && preview.content_fingerprint !== saved?.content_fingerprint)
    : selectionTouched;
  const persistedDirty = locallyDirty || (preview !== null && preview.content_fingerprint !== saved?.content_fingerprint);
  const matrixCellCount = selectedAreaIds.length * selectedCriterionIds.length;
  const matrixExceedsTechnicalLimit = matrixCellCount > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS;
  const canPublish = Boolean(mode === "persistent" && projectId && saved && savedMatchesSelection
    && persistentSelectionReady && savedFreshnessCheck === "confirmed" && !persistedDirty && !remoteConflict
    && actionState === "idle" && !publicationBusy && !matrixExceedsTechnicalLimit);
  const displayedServerComparison = preview ?? saved;
  const displayedServerKind = preview ? "preview" : saved ? "saved" : "none";
  const calculationButtonLabel = !needsTerrainAnalysis
    ? "Solo geometría"
    : terrainWorkCount === 0
      ? "Resultados vigentes"
      : batchState?.phase === "stopped"
        ? "Continuar cálculo"
        : batchState?.phase === "blocked"
          ? "Reanudar cálculo"
          : batchState?.phase === "completed" && batchState.errors.length > 0
            ? "Reintentar pendientes"
            : "Calcular criterios";

  const setSavedComparison = useCallback((comparison: SavedObjectiveComparison | null) => {
    savedRef.current = comparison;
    setSaved(comparison);
  }, []);
  const setPreviewComparison = useCallback((comparison: ObjectiveComparison | null) => {
    previewRef.current = comparison;
    setPreview(comparison);
  }, []);
  const markSelectionTouched = useCallback(() => {
    if (actionWriteRef.current) return;
    if (actionControllerRef.current && actionStateRef.current === "loading-preview") actionControllerRef.current.abort();
    requestGenerationRef.current += 1;
    selectionTouchedRef.current = true;
    setSelectionTouched(true);
    setActionError(null);
    setActionMessage(null);
  }, []);
  const setAction = useCallback((next: "idle" | "loading-preview" | "saving" | "refreshing") => {
    actionStateRef.current = next;
    actionWriteRef.current = next === "saving";
    setActionState(next);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      requestAnimationFrame(() => closeButtonRef.current?.focus());
    } else if (!open && dialog.open) dialog.close();
  }, [open]);

  useEffect(() => {
    if (open && dssImportMode) setMode("persistent");
  }, [open, dssImportMode]);

  useEffect(() => {
    const controller = new AbortController();
    catalogControllerRef.current?.abort();
    catalogControllerRef.current = controller;
    setCatalogLoading(true);
    void getObjectiveCriteria(controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      setCatalog(next);
      setCatalogError(null);
    }).catch((error) => {
      if (!controller.signal.aborted) setCatalogError(error instanceof Error ? error.message : "El catálogo backend no está disponible.");
    }).finally(() => {
      if (!controller.signal.aborted) setCatalogLoading(false);
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (currentProjectRef.current !== projectId) {
      currentProjectRef.current = projectId;
      savedControllerRef.current?.abort();
      analysisControllerRef.current?.abort();
      publicationControllerRef.current?.abort();
      publicationListControllerRef.current?.abort();
      if (actionStateRef.current === "loading-preview" || actionStateRef.current === "refreshing") actionControllerRef.current?.abort();
      requestGenerationRef.current += 1;
      setSavedComparison(null);
      setPreviewComparison(null);
      setPreviewSelectionKey(null);
      setSavedState(projectId ? "loading" : "none");
      setSavedError(null);
      setSavedFreshnessCheck("unknown");
      setPublications([]);
      setPublicationsState("idle");
      setPublicationsError(null);
      setShowPublications(false);
      setSelectedPublication(null);
      setPublicationError(null);
      setPublicationMessage(null);
      setAnalysisOptions({});
      setAnalysisSelections({});
      setRemoteConflict(null);
      setActionError(null);
      setActionMessage(null);
      setAction("idle");
      selectionTouchedRef.current = false;
      setSelectionTouched(false);
      setMode("temporary");
    }
    if (!projectId) {
      setSavedState("none");
      return;
    }
    const controller = new AbortController();
    savedControllerRef.current?.abort();
    savedControllerRef.current = controller;
    const requestId = ++requestGenerationRef.current;
    setSavedState("loading");
    setSavedError(null);
    setSavedFreshnessCheck("checking");
    void getSavedObjectiveComparison(projectId, catalog ?? undefined, controller.signal).then((comparison) => {
      if (controller.signal.aborted || requestId !== requestGenerationRef.current || currentProjectRef.current !== projectId) return;
      setSavedComparison(comparison);
      setSavedState(comparison ? "saved" : "none");
      setSavedFreshnessCheck(comparison ? "confirmed" : "unknown");
      if (comparison && !selectionTouchedRef.current) {
        setMode("persistent");
        onSelectedAreaIdsChange(comparison.selection.alternatives.map((item) => areasRef.current.find((area) => areaPersistenceRef.current[area.id]?.geometryId === item.geometry_id)?.id ?? item.geometry_id));
        onSelectedCriterionIdsChange(comparison.selection.criteria);
        setAnalysisSelections(Object.fromEntries(comparison.selection.alternatives.map((item) => [item.geometry_id, item.analysis_id])));
      }
    }).catch((error) => {
      if (controller.signal.aborted || requestId !== requestGenerationRef.current) return;
      setSavedState("error");
      setSavedError(error instanceof Error ? error.message : "No se pudo recuperar la comparación del proyecto.");
      setSavedFreshnessCheck("unknown");
    });
    return () => controller.abort();
  }, [catalog, onSelectedAreaIdsChange, onSelectedCriterionIdsChange, projectId, setAction, setPreviewComparison, setSavedComparison]);

  useEffect(() => {
    if (!saved || selectionTouchedRef.current) return;
    const mapped = saved.selection.alternatives.map((item) => areas.find((area) => areaPersistence[area.id]?.geometryId === item.geometry_id)?.id ?? item.geometry_id);
    if (!sameValues(mapped, selectedAreaIds)) onSelectedAreaIdsChange(mapped);
  }, [areas, areaPersistence, onSelectedAreaIdsChange, saved, selectedAreaIds]);

  const savedGeometryValidityKey = saved ? JSON.stringify(saved.selection.alternatives.map((item) => {
    const area = areas.find((candidate) => areaPersistence[candidate.id]?.geometryId === item.geometry_id);
    const binding = area ? areaPersistence[area.id] : null;
    return [item.geometry_id, item.geometry_revision, binding?.geometryRevision ?? null, Boolean(area)];
  })) : "";
  useEffect(() => {
    if (!projectId || !saved || !savedGeometryValidityKey) return;
    const controller = new AbortController();
    const expectedVersion = saved.version;
    const expectedFingerprint = saved.content_fingerprint;
    setSavedFreshnessCheck("checking");
    void getSavedObjectiveComparison(projectId, catalog ?? undefined, controller.signal).then((remote) => {
      if (controller.signal.aborted || currentProjectRef.current !== projectId) return;
      if (!remote) {
        setSavedFreshnessCheck("unknown");
        return;
      }
      if (remote.version === expectedVersion && remote.content_fingerprint === expectedFingerprint) {
        setSavedComparison(remote);
        setSavedFreshnessCheck("confirmed");
      } else if (remote) {
        setRemoteConflict(remote);
        setSavedFreshnessCheck("unknown");
      }
    }).catch(() => {
      if (!controller.signal.aborted && currentProjectRef.current === projectId) setSavedFreshnessCheck("unknown");
    });
    return () => controller.abort();
  }, [areas, areaPersistence, catalog, projectId, saved?.content_fingerprint, saved?.version, savedGeometryValidityKey, setSavedComparison]);

  useEffect(() => {
    if (!open || !projectId || mode !== "persistent") return;
    const controller = new AbortController();
    publicationListControllerRef.current?.abort();
    publicationListControllerRef.current = controller;
    const requestedProjectId = projectId;
    setPublicationsState("loading");
    setPublicationsError(null);
    void listObjectiveComparisonPublications(projectId, { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted || currentProjectRef.current !== requestedProjectId) return;
      setPublications(result.items);
      setPublicationsState("idle");
    }).catch((error) => {
      if (controller.signal.aborted || currentProjectRef.current !== requestedProjectId) return;
      setPublicationsState("error");
      setPublicationsError(error instanceof Error ? error.message : "No se pudieron consultar las publicaciones.");
    });
    return () => controller.abort();
  }, [mode, open, projectId, publicationRefreshVersion]);

  const analysisRequestKey = JSON.stringify({ projectId, open, mode, selectedGeometryKey, analysisRefreshVersion });
  useEffect(() => {
    if (!open || !projectId || mode !== "persistent" || selectedAreas.length === 0) {
      setAnalysisOptions({});
      return;
    }
    const controller = new AbortController();
    analysisControllerRef.current?.abort();
    analysisControllerRef.current = controller;
    setAnalysisOptionsError(null);
    const ids = selectedAreas.map((area) => ({
      geometryId: areaPersistence[area.id]?.geometryId,
      areaId: area.id,
      revision: areaPersistence[area.id]?.geometryRevision,
      eligible: areaPersistence[area.id]?.eligible && !areaPersistence[area.id]?.geometryChangesPending,
    })).filter((item): item is { geometryId: string; areaId: string; revision: number; eligible: true } =>
      Boolean(item.geometryId && item.revision && item.eligible));
    let current = true;
    void Promise.all(ids.map(async (item) => {
      let offset = 0;
      const summaries: PersistentAnalysisSummary[] = [];
      do {
        const page = await listPersistentAnalyses({ projectId, geometryId: item.geometryId }, { currentOnly: true, offset, signal: controller.signal });
        summaries.push(...page.items);
        if (!page.has_more || page.next_offset === null) break;
        offset = page.next_offset;
      } while (offset <= 2_147_483_647 && !controller.signal.aborted);
      return [item.geometryId, summaries.filter((summary) => summary.is_current)] as const;
    })).then((entries) => {
      if (!current || controller.signal.aborted || currentProjectRef.current !== projectId) return;
      const options = Object.fromEntries(entries);
      setAnalysisOptions(options);
      setAnalysisOptionsError(null);
      setAnalysisSelections((previous) => {
        const next = { ...previous };
        for (const [geometryId, items] of entries) {
          if (Object.hasOwn(next, geometryId)) continue;
          const latest = items.find((item) => item.compatible_with_current_analysis);
          next[geometryId] = latest?.id ?? null;
        }
        return next;
      });
    }).catch((error) => {
      if (!controller.signal.aborted && current) setAnalysisOptionsError(error instanceof Error ? error.message : "No se pudieron consultar los análisis persistentes.");
    });
    return () => { current = false; controller.abort(); };
  }, [analysisRequestKey, areaPersistence, open, projectId, selectedAreas]);

  useEffect(() => {
    const previous = previousBatchPhaseRef.current;
    previousBatchPhaseRef.current = batchState?.phase;
    if (previous && previous !== batchState?.phase && ["completed", "stopped", "blocked"].includes(batchState?.phase ?? "")) {
      setAnalysisRefreshVersion((value) => value + 1);
    }
  }, [batchState?.phase]);

  useEffect(() => {
    onUnsavedChange(persistedDirty || (mode === "temporary" && selectionTouched));
  }, [mode, onUnsavedChange, persistedDirty, selectionTouched]);

  useEffect(() => {
    onBusyChange(actionState === "saving");
  }, [actionState, onBusyChange]);

  const toggleArea = (id: string) => {
    if (batchActive) return;
    const adding = !selectedAreaIds.includes(id);
    const next = adding ? [...selectedAreaIds, id] : selectedAreaIds.filter((selectedId) => selectedId !== id);
    if (adding && next.length * selectedCriterionIds.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS) {
      setActionError("La matriz supera el límite técnico de celdas. Reduce el número de áreas o criterios.");
      return;
    }
    if (sameValues(next, selectedAreaIds)) return;
    markSelectionTouched();
    onSelectedAreaIdsChange(next);
  };

  const toggleCriterion = (id: string) => {
    if (batchActive) return;
    const adding = !selectedCriterionIds.includes(id);
    const next = adding ? [...selectedCriterionIds, id] : selectedCriterionIds.filter((selectedId) => selectedId !== id);
    if (adding && next.length * selectedAreaIds.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS) {
      setActionError("La matriz supera el límite técnico de celdas. Reduce el número de áreas o criterios.");
      return;
    }
    if (sameValues(next, selectedCriterionIds)) return;
    markSelectionTouched();
    onSelectedCriterionIdsChange(next);
  };

  const toggleCategory = (criterionIds: string[], checked: boolean) => {
    if (batchActive) return;
    const selected = new Set(selectedCriterionIds);
    criterionIds.forEach((id) => checked ? selected.add(id) : selected.delete(id));
    const next = [...selected];
    if (next.length * selectedAreaIds.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS) {
      setActionError("La matriz supera el límite técnico de celdas. Reduce el número de áreas o criterios.");
      return;
    }
    if (sameValues(next, selectedCriterionIds)) return;
    markSelectionTouched();
    onSelectedCriterionIdsChange(next);
  };

  const allCriterionIds = mode === "persistent" && catalog
    ? catalog.criteria.map((criterion) => criterion.id)
    : OBJECTIVE_CRITERIA.map((criterion) => criterion.id);

  const currentRequest = useCallback((): ObjectiveComparisonRequest | null => {
    if (!projectId || !catalog || !persistentSelectionReady || selectedAreas.length !== selectedAreaIds.length
      || selectedCriterionIds.length === 0 || unknownSelectedCriteria.length > 0) return null;
    const alternatives: ObjectiveComparisonRequest["alternatives"] = [];
    for (const area of selectedAreas) {
      const binding = areaPersistence[area.id];
      if (!binding || !binding.eligible || binding.geometryChangesPending) return null;
      const analysisSelection = analysisSelections[binding.geometryId];
      if (analysisSelection) alternatives.push({ geometry_id: binding.geometryId, geometry_revision: binding.geometryRevision, analysis_id: analysisSelection });
      else alternatives.push({ geometry_id: binding.geometryId, geometry_revision: binding.geometryRevision, analysis_selection: "none" });
    }
    return { alternatives, criteria: persistentCriteriaToSubmit };
  }, [analysisSelections, areaPersistence, catalog, persistentCriteriaToSubmit, persistentSelectionReady, projectId, selectedAreaIds.length, selectedAreas, selectedCriterionIds.length, unknownSelectedCriteria.length]);

  const previewServerMatrix = useCallback(async () => {
    const input = currentRequest();
    if (!input || !catalog || !projectId) {
      setActionError(unknownSelectedCriteria.length ? "Quita de la selección los criterios antiguos que ya no están disponibles." : "Guarda las áreas seleccionadas y espera a que sus revisiones persistentes estén confirmadas antes de previsualizar.");
      return false;
    }
    if (input.criteria.length === 0) {
      setActionError("Selecciona al menos un criterio disponible en el catálogo backend.");
      return false;
    }
    actionControllerRef.current?.abort();
    const controller = new AbortController();
    actionControllerRef.current = controller;
    const requestId = ++requestGenerationRef.current;
    const selectionKey = activeSelectionKey;
    setAction("loading-preview");
    setActionError(null);
    setActionMessage(null);
    try {
      const matrix = await previewObjectiveComparison(projectId, input, catalog, controller.signal);
      if (controller.signal.aborted || requestId !== requestGenerationRef.current || currentProjectRef.current !== projectId) return false;
      setPreviewComparison(matrix);
      setPreviewSelectionKey(selectionKey);
      setActionMessage("Previsualización calculada por el servidor. Todavía no está guardada.");
      return true;
    } catch (error) {
      if (controller.signal.aborted) return false;
      setActionError(error instanceof Error ? error.message : "No se pudo previsualizar la matriz.");
      return false;
    } finally {
      if (requestId === requestGenerationRef.current) setAction("idle");
    }
  }, [activeSelectionKey, catalog, currentRequest, projectId, setAction, setPreviewComparison, unknownSelectedCriteria.length]);

  const restoreFromSaved = useCallback((comparison: SavedObjectiveComparison) => {
    setSavedComparison(comparison);
    setSavedState("saved");
    setPreviewComparison(null);
    setPreviewSelectionKey(null);
    setAnalysisSelections(Object.fromEntries(comparison.selection.alternatives.map((item) => [item.geometry_id, item.analysis_id])));
    onSelectedAreaIdsChange(comparison.selection.alternatives.map((item) => areasRef.current.find((area) => areaPersistenceRef.current[area.id]?.geometryId === item.geometry_id)?.id ?? item.geometry_id));
    onSelectedCriterionIdsChange(comparison.selection.criteria);
    selectionTouchedRef.current = false;
    setSelectionTouched(false);
    setRemoteConflict(null);
    setActionMessage("Se recuperó la matriz guardada sin volver a calcularla.");
    setActionError(null);
  }, [onSelectedAreaIdsChange, onSelectedCriterionIdsChange, setPreviewComparison, setSavedComparison]);

  const refreshSavedComparison = useCallback(async () => {
    if (!projectId) return null;
    const controller = new AbortController();
    actionControllerRef.current?.abort();
    actionControllerRef.current = controller;
    const requestId = ++requestGenerationRef.current;
    setAction("refreshing");
    setActionError(null);
    try {
      const remote = await getSavedObjectiveComparison(projectId, catalog ?? undefined, controller.signal);
      if (controller.signal.aborted || requestId !== requestGenerationRef.current || currentProjectRef.current !== projectId) return null;
      if (!remote) {
        setSavedState("none");
        setSavedError("El proyecto todavía no tiene una comparación guardada.");
        setRemoteConflict(null);
        return null;
      }
      const locallyKnown = savedRef.current;
      if (locallyKnown && locallyKnown.version === remote.version && locallyKnown.content_fingerprint === remote.content_fingerprint) {
        setSavedComparison(remote);
        setRemoteConflict(null);
        setActionMessage("La comparación guardada coincide con la versión del servidor.");
      } else {
        setRemoteConflict(remote);
        setActionMessage("Se consultó una versión distinta del servidor. El borrador local sigue intacto.");
      }
      return remote;
    } catch (error) {
      if (!controller.signal.aborted && requestId === requestGenerationRef.current) setActionError(error instanceof Error ? error.message : "No se pudo consultar la comparación guardada.");
      return null;
    } finally {
      if (requestId === requestGenerationRef.current) setAction("idle");
    }
  }, [catalog, projectId, setAction, setSavedComparison]);

  const saveServerMatrix = useCallback(async (): Promise<boolean> => {
    const input = currentRequest();
    const reviewed = previewRef.current;
    const currentSaved = savedRef.current;
    if (!projectId || !catalog || !input || !reviewed || !previewMatchesSelection || reviewed.project_id !== projectId) {
      setActionError("Previsualiza la selección persistente actual y revisa sus valores antes de guardar.");
      return false;
    }
    const reviewedInput: ObjectiveComparisonRequest = {
      alternatives: reviewed.selection.alternatives.map((alternative) => alternative.analysis_id
        ? { geometry_id: alternative.geometry_id, geometry_revision: alternative.geometry_revision, analysis_id: alternative.analysis_id }
        : { geometry_id: alternative.geometry_id, geometry_revision: alternative.geometry_revision, analysis_selection: "none" }),
      criteria: [...reviewed.selection.criteria],
    };
    const controller = new AbortController();
    actionControllerRef.current = controller;
    const requestId = ++requestGenerationRef.current;
    setAction("saving");
    setActionError(null);
    setActionMessage(null);
    try {
      const result = await saveObjectiveComparison(projectId, reviewedInput, catalog, currentSaved?.etag ?? null, reviewed.content_fingerprint, controller.signal);
      if (requestId !== requestGenerationRef.current || currentProjectRef.current !== projectId) return false;
      setSavedComparison(result.comparison);
      setSavedState("saved");
      setAnalysisSelections(Object.fromEntries(result.comparison.selection.alternatives.map((item) => [item.geometry_id, item.analysis_id])));
      setPreviewComparison(null);
      setPreviewSelectionKey(null);
      selectionTouchedRef.current = false;
      setSelectionTouched(false);
      setRemoteConflict(null);
      setActionMessage(result.created ? "Comparación guardada." : "Comparación actualizada con la versión revisada.");
      return true;
    } catch (error) {
      if (error instanceof ObjectiveComparisonApiError && error.code === "preview_changed") {
        // Ask the server for a fresh calculation and show it for review; never save the conflict response.
        await previewServerMatrix();
        setActionError("Los datos cambiaron entre la previsualización y el guardado. Revisa la matriz actualizada antes de volver a guardar.");
        return false;
      }
      if (error instanceof ObjectiveComparisonApiError && error.status === 412) {
        await refreshSavedComparison();
        setActionError("Otra sesión modificó la comparación. Carga esa versión o conserva tus cambios y prepara una actualización.");
        return false;
      }
      if (error instanceof ObjectiveComparisonApiError && error.outcomeUncertain) {
        try {
          const remote = await getSavedObjectiveComparison(projectId, catalog);
          if (remote && remote.content_fingerprint === reviewed.content_fingerprint
            && JSON.stringify(remote.selection) === JSON.stringify(reviewed.selection)) {
            setSavedComparison(remote);
            setSavedState("saved");
            setAnalysisSelections(Object.fromEntries(remote.selection.alternatives.map((item) => [item.geometry_id, item.analysis_id])));
            setPreviewComparison(null);
            setPreviewSelectionKey(null);
            selectionTouchedRef.current = false;
            setSelectionTouched(false);
            setActionMessage("La escritura se confirmó al consultar el recurso guardado.");
            return true;
          }
          if (remote) setRemoteConflict(remote);
        } catch { /* Preserve uncertain state; a future explicit refresh can reconcile it. */ }
        setActionError("No se pudo confirmar el guardado. Consulta el servidor antes de volver a intentarlo.");
        return false;
      }
      setActionError(error instanceof Error ? error.message : "No se pudo guardar la comparación.");
      return false;
    } finally {
      if (requestId === requestGenerationRef.current) setAction("idle");
    }
  }, [catalog, currentRequest, previewMatchesSelection, previewServerMatrix, projectId, refreshSavedComparison, setAction, setPreviewComparison, setSavedComparison]);

  useEffect(() => {
    onRegisterSaveHandler(saveServerMatrix);
    return () => onRegisterSaveHandler(null);
  }, [onRegisterSaveHandler, saveServerMatrix]);

  const loadRemoteVersion = () => {
    if (!remoteConflict) return;
    restoreFromSaved(remoteConflict);
  };

  const keepLocalAndPrepareUpdate = () => {
    if (!remoteConflict) return;
    setSavedComparison(remoteConflict);
    setSavedState("saved");
    setRemoteConflict(null);
    setPreviewComparison(null);
    setPreviewSelectionKey(null);
    selectionTouchedRef.current = true;
    setSelectionTouched(true);
    setActionError(null);
    setActionMessage("Se conservó tu selección. Calcula una nueva previsualización antes de actualizar el borrador remoto.");
  };

  const changeAnalysisSelection = (geometryId: string, value: string) => {
    markSelectionTouched();
    setAnalysisSelections((current) => ({ ...current, [geometryId]: value || null }));
  };

  const publishSavedComparison = async (): Promise<ObjectiveComparisonPublication | null> => {
    if (!canPublish || !projectId || !saved) {
      setPublicationError("Guarda y confirma la comparación actual antes de publicarla.");
      return null;
    }
    const requestedProjectId = projectId;
    setPublicationBusy(true);
    setPublicationError(null);
    setPublicationMessage(null);
    const controller = new AbortController();
    publicationControllerRef.current?.abort();
    publicationControllerRef.current = controller;
    try {
      const publication = await createObjectiveComparisonPublication(projectId, saved.etag, controller.signal);
      if (controller.signal.aborted || currentProjectRef.current !== requestedProjectId) return null;
      setSelectedPublication(publication);
      setShowPublications(true);
      setPublicationMessage("Publicación inmutable creada.");
      setPublicationRefreshVersion((value) => value + 1);
      return publication;
    } catch (error) {
      if (controller.signal.aborted) return null;
      if (error instanceof ObjectiveComparisonApiError && error.outcomeUncertain) {
        try {
          const result = await listObjectiveComparisonPublications(requestedProjectId);
          if (currentProjectRef.current !== requestedProjectId) return null;
          setPublications(result.items);
          const existing = result.items.find((item) => item.source.comparison_id === saved.id
            && item.source.comparison_version === saved.version
            && item.source.comparison_fingerprint === saved.content_fingerprint);
          if (existing) {
            const confirmed = await getObjectiveComparisonPublication(existing.id);
            if (currentProjectRef.current !== requestedProjectId) return null;
            setSelectedPublication(confirmed);
            setShowPublications(true);
            setPublicationMessage("La publicación se confirmó al consultar el listado.");
            return confirmed;
          }
        } catch { /* Keep the explicit uncertain result below. */ }
        setPublicationError("No se pudo confirmar la publicación. Consulta el listado antes de volver a intentarlo.");
      } else {
        setPublicationError(error instanceof Error ? error.message : "No se pudo crear la publicación.");
      }
      return null;
    } finally {
      setPublicationBusy(false);
    }
  };

  const importToDss = async () => {
    if (!dssImportMode || !onImportToDss || publicationBusy) return;
    const publication = selectedPublication ?? await publishSavedComparison();
    if (publication) onImportToDss(publication.id);
  };

  const openPublication = async (publicationId: string) => {
    setPublicationBusy(true);
    setPublicationError(null);
    setPublicationMessage(null);
    const requestedProjectId = projectId;
    const controller = new AbortController();
    publicationControllerRef.current?.abort();
    publicationControllerRef.current = controller;
    try {
      const publication = await getObjectiveComparisonPublication(publicationId, controller.signal);
      if (!controller.signal.aborted && currentProjectRef.current === requestedProjectId) setSelectedPublication(publication);
    } catch (error) {
      if (!controller.signal.aborted && currentProjectRef.current === requestedProjectId) setPublicationError(error instanceof Error ? error.message : "No se pudo recuperar la publicación.");
    } finally {
      setPublicationBusy(false);
    }
  };

  const orderedServerMatrix = displayedServerComparison;
  const criteriaById = new Map((catalog?.criteria ?? []).map((criterion) => [criterion.id, criterion]));
  const validityByCell = new Map((orderedServerMatrix?.validity?.cells ?? []).map((cell) => [`${cell.geometry_id}:${cell.criterion_id}`, cell]));
  const serverMatrixIsCurrent = displayedServerKind === "preview" ? previewMatchesSelection
    : saved?.validity?.state === "current" && savedFreshnessCheck === "confirmed" && savedMatchesSelection;
  const uiCategories = mode === "persistent"
    ? catalog?.categories ?? []
    : OBJECTIVE_CRITERION_CATEGORIES;
  const uiCriteria = mode === "persistent"
    ? catalog?.criteria ?? []
    : OBJECTIVE_CRITERIA;
  const moveSelectedValue = (values: string[], index: number, delta: -1 | 1, onChange: (next: string[]) => void) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= values.length || actionWriteRef.current) return;
    const next = [...values];
    [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
    markSelectionTouched();
    onChange(next);
  };

  return (
    <dialog
      ref={dialogRef}
      className="objective-comparison-dialog"
      aria-labelledby="objective-comparison-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    >
      <div className="objective-comparison-shell">
        <header className="objective-comparison-header">
          <div>
            <p className="eyebrow">ÁREAS</p>
            <h2 id="objective-comparison-title">Comparación de áreas</h2>
            <p>Compara criterios geográficos y revisa su procedencia.</p>
          </div>
          <Button ref={closeButtonRef} variant="ghost" size="icon" aria-label="Cerrar comparación" onClick={onClose}>
            <X size={18} aria-hidden="true" />
          </Button>
        </header>

        <div className="objective-comparison-mode-switch" role="tablist" aria-label="Modalidad de comparación">
          <button type="button" role="tab" aria-selected={mode === "temporary"} className={mode === "temporary" ? "is-active" : ""}
            disabled={actionState === "saving"} onClick={() => setMode("temporary")}>
            <Cloud size={14} aria-hidden="true" /> Temporal
          </button>
          <button type="button" role="tab" aria-selected={mode === "persistent"} className={mode === "persistent" ? "is-active" : ""}
            disabled={actionState === "saving"} onClick={() => setMode("persistent")}>
            <Database size={14} aria-hidden="true" /> Persistente
          </button>
          <span>{mode === "temporary" ? "Cálculo temporal · no se guarda" : "Resultados del proyecto"}</span>
        </div>

        {mode === "temporary" ? (
          <div className="comparison-mode-note" role="status">La matriz temporal es orientativa y no modifica el proyecto ni equivale a una comparación verificada.</div>
        ) : (
          (catalogLoading || catalogError || savedState === "loading" || savedState === "none" || savedState === "error" || (saved && savedFreshnessCheck === "unknown") || !projectId) && (
            <div className="comparison-mode-note comparison-mode-note--server" role={catalogError || savedState === "error" ? "alert" : "status"}>
              {catalogLoading && <span>Consultando criterios disponibles…</span>}
              {catalogError && <span>El catálogo de criterios no está disponible. El modo temporal sigue funcionando. {catalogError}</span>}
              {savedState === "loading" && <span>Recuperando la comparación guardada…</span>}
              {savedState === "none" && projectId && <span>Este proyecto todavía no tiene una comparación guardada.</span>}
              {savedState === "error" && savedError && <span>No se pudo recuperar: {savedError}</span>}
              {saved && savedFreshnessCheck === "unknown" && <span>No se ha podido comprobar la vigencia de la comparación guardada.</span>}
              {!projectId && <span>Selecciona un proyecto para guardar una matriz.</span>}
            </div>
          )
        )}

        <div className="objective-comparison-content">
          <aside className="objective-comparison-controls" aria-label="Selección de áreas y criterios">
            <details className="objective-comparison-config">
              <summary>
                <span className="objective-comparison-config__title">Configuración</span>
                <span className="objective-comparison-config__counts">{selectedAreaIds.length} áreas · {selectedCriterionIds.length} criterios</span>
                <span className="objective-comparison-config__active" aria-label="Selección activa">
                  <span>{selectedAreas.slice(0, 3).map((area) => area.name).join(" · ") || "Sin áreas seleccionadas"}{selectedAreas.length > 3 ? ` · +${selectedAreas.length - 3}` : ""}</span>
                  <span>{activeCriteria.slice(0, 3).map((criterion) => criterion.name).join(" · ") || "Sin criterios seleccionados"}{activeCriteria.length > 3 ? ` · +${activeCriteria.length - 3}` : ""}</span>
                </span>
              </summary>
              <div className="objective-comparison-config__body">
            <section className="comparison-control-section" aria-labelledby="comparison-areas-title">
              <div className="comparison-control-heading">
                <div>
                  <h3 id="comparison-areas-title">Áreas incluidas</h3>
                  <p>El orden de selección define las columnas.</p>
                </div>
                <span>{selectedAreaIds.length} áreas</span>
              </div>
              <ul className="comparison-area-list">
                {areas.map((area) => {
                  const order = selectedAreaIds.indexOf(area.id);
                  const status = analysisStatusLabel(area, analyses[area.id]);
                  const binding = areaPersistence[area.id];
                  const options = binding ? analysisOptions[binding.geometryId] ?? [] : [];
                  const chosenAnalysis = binding ? analysisSelections[binding.geometryId] : undefined;
                  const chosenMissing = Boolean(chosenAnalysis && !options.some((item) => item.id === chosenAnalysis));
                  return (
                    <li className="comparison-area-option comparison-area-option--ordered" key={area.id}>
                      <div className="comparison-area-option__main">
                        <label>
                          <input type="checkbox" checked={order >= 0} disabled={batchActive || actionState === "saving" || (order < 0 && (selectedAreaIds.length + 1) * selectedCriterionIds.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS)} onChange={() => toggleArea(area.id)} />
                          <span className="comparison-area-option__copy">
                            <strong>{area.name}</strong>
                            <AnalysisStatus area={area} analysis={analyses[area.id]} />
                          </span>
                        </label>
                        {order >= 0 && (
                          <span className="comparison-order-controls" aria-label={`Orden ${order + 1}`}>
                            <span>{order + 1}</span>
                            <button type="button" aria-label={`Mover ${area.name} arriba`} disabled={order === 0 || batchActive || actionState === "saving"}
                              onClick={() => moveSelectedValue(selectedAreaIds, order, -1, onSelectedAreaIdsChange)}><ArrowUp size={12} /></button>
                            <button type="button" aria-label={`Mover ${area.name} abajo`} disabled={order === selectedAreaIds.length - 1 || batchActive || actionState === "saving"}
                              onClick={() => moveSelectedValue(selectedAreaIds, order, 1, onSelectedAreaIdsChange)}><ArrowDown size={12} /></button>
                          </span>
                        )}
                        {status.status !== "available" && (
                          <button type="button" className="comparison-area-open" onClick={() => onOpenArea(area.id)} aria-label={`Abrir ficha de ${area.name}`} title="Abrir ficha del área">
                            <ArrowUpRight size={14} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {mode === "persistent" && projectId && (
                        <div className="comparison-persistent-area">
                          {!binding ? <span>Sin guardar en el proyecto. Puedes compararla temporalmente o guardarla primero.</span>
                            : binding.geometryChangesPending || !binding.eligible
                              ? <span>Geometría pendiente de guardar: la revisión anterior no se utilizará.</span>
                              : binding.nameChangesPending
                                ? <span>Nombre local pendiente; el servidor usa el nombre confirmado.</span>
                                : <span>Revisión persistente {binding.geometryRevision} confirmada.</span>}
                          {binding?.eligible && !binding.geometryChangesPending && (
                            <div className="comparison-persistent-analysis-picker">
                              <label htmlFor={`comparison-analysis-${binding.geometryId}`}>Análisis topográfico persistente</label>
                              <select id={`comparison-analysis-${binding.geometryId}`} value={chosenAnalysis ?? ""} disabled={!needsTerrainAnalysis || actionState === "saving" || batchActive} onChange={(event) => changeAnalysisSelection(binding.geometryId, event.target.value)}>
                                {chosenMissing && <option value={chosenAnalysis ?? ""}>Análisis seleccionado fuera de la lista actual</option>}
                                <option value="">No usar análisis · valores topográficos pendientes</option>
                                {options.map((item) => (
                                  <option key={item.id} value={item.id} disabled={!item.compatible_with_current_analysis}>
                                    {new Date(item.calculated_at).toLocaleString("es-ES")} · {item.source} · {item.resolution_m} m{item.compatible_with_current_analysis ? "" : " · incompatible"}
                                  </option>
                                ))}
                              </select>
                              {options.some((item) => item.compatible_with_current_analysis) && (
                                <button type="button" className="comparison-use-latest" disabled={!needsTerrainAnalysis || actionState === "saving" || batchActive}
                                  onClick={() => { const latest = options.find((item) => item.compatible_with_current_analysis); if (latest) changeAnalysisSelection(binding.geometryId, latest.id); }}>
                                  Usar análisis más reciente
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
                {mode === "persistent" && saved && saved.selection.alternatives.filter((item) => !areas.some((area) => areaPersistence[area.id]?.geometryId === item.geometry_id)).map((item) => (
                  <li className="comparison-area-option comparison-area-option--historical" key={`missing:${item.geometry_id}`}>
                    <span><strong>{saved.alternatives.find((alternative) => alternative.geometry_id === item.geometry_id)?.name ?? "Área eliminada"}</strong><small>Ya no existe en el proyecto · la fila guardada se conserva como histórico.</small></span>
                    <button type="button" className="comparison-area-remove-historical" disabled={actionState === "saving"}
                      onClick={() => { markSelectionTouched(); onSelectedAreaIdsChange(selectedAreaIds.filter((id) => (localPersistentGeometryIdsRef.current[id] ?? id) !== item.geometry_id)); }}>Excluir de la nueva matriz</button>
                  </li>
                ))}
              </ul>
              {analysisOptionsError && mode === "persistent" && <p className="comparison-inline-error" role="status">{analysisOptionsError}</p>}
            </section>

            <section className="comparison-control-section comparison-criteria-section" aria-labelledby="comparison-criteria-title">
              <div className="comparison-control-heading">
                <div>
                  <h3 id="comparison-criteria-title">Criterios</h3>
                  <p>El orden de selección define las filas.</p>
                </div>
                <span>{selectedCriterionIds.length} criterios</span>
              </div>
              <div className="comparison-criteria-actions">
                <button type="button" disabled={batchActive || actionState === "saving" || allCriterionIds.length === 0} onClick={() => { markSelectionTouched(); onSelectedCriterionIdsChange(allCriterionIds); }}>Seleccionar todos</button>
                <button type="button" disabled={batchActive || actionState === "saving"} onClick={() => { markSelectionTouched(); onSelectedCriterionIdsChange([]); }}>Limpiar</button>
              </div>
              {selectedCriterionIds.length > 0 && (
                <ol className="comparison-selected-order" aria-label="Orden de criterios seleccionados">
                  {selectedCriterionIds.map((id, index) => {
                    const criterion = uiCriteria.find((item) => item.id === id);
                    return (
                      <li key={`selected:${id}`}>
                        <span>{index + 1}. {criterion?.name ?? `Criterio antiguo · ${id}`}</span>
                        <span>
                          <button type="button" aria-label={`Mover ${criterion?.name ?? id} arriba`} disabled={index === 0 || batchActive || actionState === "saving"} onClick={() => moveSelectedValue(selectedCriterionIds, index, -1, onSelectedCriterionIdsChange)}><ArrowUp size={12} /></button>
                          <button type="button" aria-label={`Mover ${criterion?.name ?? id} abajo`} disabled={index === selectedCriterionIds.length - 1 || batchActive || actionState === "saving"} onClick={() => moveSelectedValue(selectedCriterionIds, index, 1, onSelectedCriterionIdsChange)}><ArrowDown size={12} /></button>
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
              {unknownSelectedCriteria.length > 0 && (
                <div className="comparison-archived-criteria" role="status">
                  <strong>Criterios guardados no disponibles</strong>
                  <p>No se omiten automáticamente. Desmárcalos para preparar una matriz con el catálogo actual.</p>
                  {unknownSelectedCriteria.map((id) => <label key={id}><input type="checkbox" checked disabled={actionState === "saving"} onChange={() => toggleCriterion(id)} /> {id}</label>)}
                </div>
              )}
              {mode === "persistent" && !catalog && <p className="comparison-limit-note">La selección de criterios backend no está disponible; puedes seguir usando la comparación temporal.</p>}
              <div className="comparison-criteria-groups">
                {uiCategories.map((category) => {
                  const categoryCriteria = uiCriteria.filter((criterion) => criterion.category === category.id);
                  const categoryIds = categoryCriteria.map((criterion) => criterion.id);
                  const categorySelectedCount = categoryIds.filter((id) => selectedCriterionIds.includes(id)).length;
                  return (
                    <details className="comparison-criterion-group" key={category.id} open>
                      <summary><span>{category.name}</span><small>{categorySelectedCount}/{categoryCriteria.length}</small></summary>
                      <div className="comparison-criterion-group__actions">
                        <button type="button" disabled={batchActive || actionState === "saving"} onClick={() => toggleCategory(categoryIds, true)}>Todos</button>
                        <button type="button" disabled={batchActive || actionState === "saving"} onClick={() => toggleCategory(categoryIds, false)}>Ninguno</button>
                      </div>
                      {categoryCriteria.map((criterion) => (
                        <label className="comparison-criterion-option" key={criterion.id} title={criterion.description}>
                          <input type="checkbox" checked={selectedCriterionIds.includes(criterion.id)} disabled={batchActive || actionState === "saving" || (!selectedCriterionIds.includes(criterion.id) && (selectedCriterionIds.length + 1) * selectedAreaIds.length > OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS)} onChange={() => toggleCriterion(criterion.id)} />
                          <span>{criterion.name}<small>{criterion.unit}</small></span>
                        </label>
                      ))}
                    </details>
                  );
                })}
              </div>
            </section>
              </div>
            </details>
          </aside>

          <main className="objective-comparison-matrix" aria-label="Matriz de criterios objetivos">
            <div className="objective-matrix-heading">
              <div>
                <h3>Matriz comparativa</h3>
                <p>{selectedAreaIds.length} {selectedAreaIds.length === 1 ? "área" : "áreas"} · {selectedCriterionIds.length} {selectedCriterionIds.length === 1 ? "criterio" : "criterios"}</p>
              </div>
              <div className="objective-matrix-actions">
                {batchActive ? (
                  <Button variant="outline" size="small" disabled={batchState?.phase === "stopping" || actionState === "saving"} onClick={onStopCalculation}>
                    <Square size={13} aria-hidden="true" /> {batchState?.phase === "stopping" ? "Deteniendo…" : "Detener análisis"}
                  </Button>
                ) : mode === "temporary" ? (
                  needsTerrainAnalysis && <Button variant="primary" size="small" disabled={selectedAreas.length === 0 || terrainWorkCount === 0} onClick={() => onCalculate(selectedAreas, selectedCriterionIds, true)}>
                    <Play size={13} aria-hidden="true" /> {calculationButtonLabel}
                  </Button>
                ) : (
                  <>
                    {needsTerrainAnalysis && <Button variant="outline" size="small" disabled={!persistentSelectionReady || selectedAreas.length === 0 || terrainWorkCount === 0 || actionState === "saving"} onClick={() => onCalculate(selectedAreas, selectedCriterionIds, true)}>
                      <Play size={13} aria-hidden="true" /> {calculationButtonLabel === "Solo geometría" ? "Calcular análisis" : calculationButtonLabel}
                    </Button>}
                    <Button variant="primary" size="small" disabled={!currentRequest() || actionState !== "idle" || catalogLoading || !catalog || unknownSelectedCriteria.length > 0} onClick={() => { void previewServerMatrix(); }}>
                      {actionState === "loading-preview" ? <LoaderCircle size={13} className="spinner" /> : <RefreshCw size={13} />}
                      {preview || saved ? "Actualizar matriz" : "Previsualizar matriz"}
                    </Button>
                    <Button variant="outline" size="small" disabled={!previewMatchesSelection || !preview || actionState !== "idle" || !persistedDirty} onClick={() => { void saveServerMatrix(); }}>
                      <Save size={13} aria-hidden="true" /> {saved ? "Guardar actualización" : "Guardar comparación"}
                    </Button>
                    {dssImportMode && <Button variant="primary" size="small" disabled={publicationBusy || (!selectedPublication && !canPublish)} title={selectedPublication ? "Importar la publicación inmutable seleccionada" : canPublish ? "Publicar una instantánea inmutable e importarla en el DSS" : "Guarda y confirma la comparación actual antes de importarla"} onClick={() => { void importToDss(); }}>
                      {publicationBusy ? <LoaderCircle size={13} className="spinner" aria-hidden="true" /> : <Download size={13} aria-hidden="true" />} Importar al DSS
                    </Button>}
                    {!dssImportMode && saved && <Button variant="outline" size="small" disabled={!canPublish} title={canPublish ? "Crear una publicación inmutable" : "Guarda y confirma la comparación seleccionada antes de publicarla"} onClick={() => { void publishSavedComparison(); }}>
                      {publicationBusy ? <LoaderCircle size={13} className="spinner" aria-hidden="true" /> : <FilePlus2 size={13} aria-hidden="true" />} Publicar
                    </Button>}
                    {projectId && <Button variant="ghost" size="small" disabled={publicationsState === "loading"} onClick={() => { setShowPublications((current) => !current); setPublicationRefreshVersion((value) => value + 1); }}>
                      <BookOpenCheck size={13} aria-hidden="true" /> Publicaciones ({publications.length})
                    </Button>}
                    <Button variant="ghost" size="icon" aria-label="Consultar la comparación guardada" title="Consultar versión guardada" disabled={!projectId || actionState === "saving" || actionState === "loading-preview"} onClick={() => { void refreshSavedComparison(); }}>
                      <RefreshCw size={14} aria-hidden="true" />
                    </Button>
                    {saved && (preview || !savedMatchesSelection) && <Button variant="ghost" size="small" disabled={actionState === "saving"} onClick={() => restoreFromSaved(saved)}>Ver guardada</Button>}
                  </>
                )}
              </div>
            </div>

            <div className="objective-comparison-statusbar" aria-live="polite">
              {mode === "temporary" ? <span className="comparison-state-pill"><Cloud size={12} /> Comparación temporal orientativa</span>
                : displayedServerKind === "preview" ? <span className={`comparison-state-pill${previewMatchesSelection ? "" : " comparison-state-pill--stale"}`}><Check size={12} /> {previewMatchesSelection ? "Previsualizada por servidor · no guardada" : "Previsualización desactualizada"}</span>
                  : saved ? <span className={`comparison-state-pill${serverMatrixIsCurrent ? "" : " comparison-state-pill--stale"}`}><Database size={12} /> Guardada · {savedFreshnessCheck === "checking" ? "comprobando vigencia" : savedFreshnessCheck === "unknown" ? "vigencia sin comprobar" : saved.validity.state === "current" ? "vigente" : saved.validity.state === "pending" ? "pendiente" : saved.validity.state === "invalidated" ? "desactualizada" : "incompatible"}</span>
                    : <span className="comparison-state-pill"><Database size={12} /> Sin matriz guardada</span>}
              {mode === "persistent" && persistedDirty && <span className="comparison-state-pill comparison-state-pill--stale">Cambios pendientes</span>}
              {matrixExceedsTechnicalLimit && <span className="comparison-state-pill comparison-state-pill--stale">La matriz supera el límite técnico de {OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS.toLocaleString("es-ES")} celdas</span>}
              {saved && savedFreshnessCheck === "unknown" && <span>La vigencia no se ha podido comprobar; los valores guardados son históricos.</span>}
              {actionState === "saving" && <span><LoaderCircle size={12} className="spinner" /> Guardando comparación…</span>}
              {actionMessage && <span role="status">{actionMessage}</span>}
              {actionError && <span className="comparison-inline-error" role="alert">{actionError}</span>}
              {publicationMessage && <span role="status">{publicationMessage}</span>}
              {publicationError && <span className="comparison-inline-error" role="alert">{publicationError}</span>}
              {needsTerrainAnalysis && <span>{selectedAreas.length} áreas · {reusableCount} análisis disponibles · {trackedCount} en curso · {pendingCount} pendientes</span>}
            </div>

            {remoteConflict && (
              <section className="comparison-conflict-panel" role="alert">
                <strong>Conflicto de versión: otro cliente guardó la comparación.</strong>
                <p>Tu selección y previsualización se han conservado. La versión remota es la {remoteConflict.etag}.</p>
                <div>
                  <Button variant="outline" size="small" onClick={loadRemoteVersion}>Cargar versión remota</Button>
                  <Button variant="ghost" size="small" onClick={keepLocalAndPrepareUpdate}>Conservar mis cambios y preparar actualización</Button>
                </div>
              </section>
            )}

            {mode === "persistent" && selectedGeometrySnapshotPending && selectedAreaIds.length > 0 && (
              <section className="comparison-persistence-hint" role="status">
                Guarda primero las geometrías seleccionadas. Las modificaciones locales no se asociarán a revisiones persistentes anteriores.
              </section>
            )}
            {mode === "persistent" && projectId && selectedAreas.some((area) => areaPersistence[area.id]?.nameChangesPending) && (
              <section className="comparison-persistence-hint" role="status">Hay cambios de nombre sin guardar. Los valores pueden previsualizarse con el nombre confirmado que conserva PostgreSQL.</section>
            )}
            {matrixExceedsTechnicalLimit && <section className="comparison-persistence-hint" role="alert">La matriz supera el límite técnico de {OBJECTIVE_COMPARISON_MAX_MATRIX_CELLS.toLocaleString("es-ES")} celdas. Reduce el número de áreas o criterios.</section>}
            {mode === "persistent" && (catalogError || savedError) && <section className="comparison-persistence-hint" role="status">{catalogError ?? savedError}</section>}

            {showBatchState && batchState && (
              <section className={`comparison-batch-status comparison-batch-status--${batchState.phase}`} role="status" aria-live="polite">
                <div className="comparison-batch-status__heading">
                  <strong>{batchState.message}</strong>
                  {(batchState.phase === "running" || batchState.phase === "stopping") && <span>{batchState.finishedCount} de {batchState.totalWorkCount} análisis terminados · {batchState.reusableCount} análisis disponibles</span>}
                </div>
                {batchState.currentAreaName && <p><LoaderCircle size={13} className="spinner" aria-hidden="true" /> {batchState.currentAreaName} · {analysisStageLabel(batchState.currentStage)}</p>}
                {batchState.errors.length > 0 && <ul>{batchState.errors.map((error) => <li key={error.areaId}><strong>{error.areaName}:</strong> {error.message}</li>)}</ul>}
              </section>
            )}

            {mode === "temporary" && qualityNotes.length > 0 && (
              <aside className="comparison-quality-alerts" aria-label="Advertencias de calidad de los datos">
                <AlertCircle size={15} aria-hidden="true" />
                <ul>{qualityNotes.map((note) => <li key={note}>{note}</li>)}</ul>
              </aside>
            )}

            <div className="objective-matrix-scroll">
              {mode === "temporary" ? (
                selectedAreas.length === 0 || selectedCriteria.length === 0 ? (
                  <div className="objective-comparison-empty"><p>{selectedAreas.length === 0 ? "Selecciona al menos un polígono." : "Selecciona al menos un criterio para mostrar la matriz."}</p></div>
                ) : (
                  <table className="objective-matrix-table">
                    <thead><tr><th scope="col">Criterio</th>{selectedAreas.map((area, index) => <th scope="col" key={area.id}><span className="objective-matrix-area-name">{index + 1}. {area.name}</span><AnalysisStatus area={area} analysis={analyses[area.id]} /></th>)}</tr></thead>
                    <tbody>{selectedCriterionIds.map((criterionId) => {
                      const criterion = OBJECTIVE_CRITERIA.find((item) => item.id === criterionId);
                      if (!criterion) return <tr key={criterionId}><th scope="row">Criterio no disponible · {criterionId}</th>{selectedAreas.map((area) => <td key={area.id}>No calculado</td>)}</tr>;
                      return <tr key={criterion.id}><th scope="row" title={criterion.description}><span>{criterion.name}</span><small>{criterion.unit}</small></th>{selectedAreas.map((area) => <ComparisonCell key={`${area.id}:${criterion.id}`} cell={buildObjectiveCriterionCell(area, criterion, analyses[area.id])} />)}</tr>;
                    })}</tbody>
                  </table>
                )
              ) : orderedServerMatrix ? (
                <table className="objective-matrix-table objective-matrix-table--persistent">
                  <thead><tr><th scope="col">Criterio</th>{orderedServerMatrix.alternatives.map((alternative, index) => {
                    const currentArea = areas.find((area) => areaPersistence[area.id]?.geometryId === alternative.geometry_id);
                    const isMissing = orderedServerMatrix.validity?.geometries?.[alternative.geometry_id]?.state === "missing" || !currentArea;
                    const displayName = currentArea && !areaPersistence[currentArea.id]?.nameChangesPending ? currentArea.name : alternative.name;
                    return <th scope="col" key={alternative.geometry_id}><span className="objective-matrix-area-name">{index + 1}. {displayName}</span><span className="comparison-snapshot-revision">Revisión {alternative.geometry_revision}{isMissing ? " · eliminada" : ""}</span>{isMissing && <small>Instantánea histórica conservada</small>}</th>;
                  })}</tr></thead>
                  <tbody>{orderedServerMatrix.selection.criteria.map((criterionId) => {
                    const criterion = criteriaById.get(criterionId);
                    const cellExample = orderedServerMatrix.alternatives[0]?.cells.find((cell) => cell.criterion_id === criterionId);
                    const category = criterion?.category ?? "histórico";
                    return (
                      <tr key={criterionId}>
                        <th scope="row" title={criterion?.description ?? "Este criterio ya no forma parte del catálogo actual."}><span>{criterion?.name ?? `Criterio antiguo · ${criterionId}`}</span><small>{cellExample?.unit ?? "unidad desconocida"} · {category}</small></th>
                        {orderedServerMatrix.alternatives.map((alternative) => {
                          const cell = alternative.cells.find((item) => item.criterion_id === criterionId);
                          if (!cell) return <td key={alternative.geometry_id}>Celda no disponible</td>;
                          const freshness = displayedServerKind === "preview"
                            ? previewMatchesSelection ? validityByCell.get(`${alternative.geometry_id}:${criterionId}`)?.state ?? "current" : "invalidated"
                            : savedMatchesSelection && savedFreshnessCheck === "confirmed"
                              ? validityByCell.get(`${alternative.geometry_id}:${criterionId}`)?.state ?? "pending"
                              : savedMatchesSelection ? "unknown" : "invalidated";
                          return <ServerComparisonCell key={`${alternative.geometry_id}:${criterionId}`} cell={cell} freshness={freshness} />;
                        })}
                      </tr>
                    );
                  })}</tbody>
                </table>
              ) : (
                <div className="objective-comparison-empty">
                  <p>{selectedAreaIds.length === 0 ? "Selecciona áreas persistidas para preparar una previsualización." : "Calcula una previsualización del servidor o recupera la matriz guardada."}</p>
                  {mode === "persistent" && savedState === "loading" && <span><LoaderCircle size={13} className="spinner" /> Consultando el borrador del proyecto…</span>}
                </div>
              )}
            </div>

            <p className="objective-comparison-footnote">
              Los porcentajes de pendiente y orientación usan la superficie válida analizada. Cero es un valor; null indica ausencia de datos. Los valores persistidos conservan su precisión y solo se formatean en pantalla. La matriz no asigna preferencias ni determina qué alternativa es mejor.
            </p>

            {mode === "persistent" && showPublications && (
              <section className="objective-publications" aria-labelledby="objective-publications-title">
                <div className="objective-publications__heading">
                  <div><h3 id="objective-publications-title">Publicaciones inmutables</h3><p>Instantáneas independientes del borrador editable.</p></div>
                  <Button variant="ghost" size="icon" aria-label="Actualizar publicaciones" title="Actualizar publicaciones" disabled={publicationsState === "loading"} onClick={() => setPublicationRefreshVersion((value) => value + 1)}>
                    {publicationsState === "loading" ? <LoaderCircle size={14} className="spinner" /> : <RefreshCw size={14} />}
                  </Button>
                </div>
                {publicationsError && <p className="comparison-inline-error" role="status">{publicationsError}</p>}
                {publicationsState !== "loading" && publications.length === 0 && <p className="objective-publications__empty">Todavía no hay publicaciones para este proyecto.</p>}
                {publications.length > 0 && (
                  <ul className="objective-publications__list">
                    {publications.map((item) => (
                      <li key={item.id}>
                        <button type="button" aria-pressed={selectedPublication?.id === item.id} disabled={publicationBusy} onClick={() => { void openPublication(item.id); }}>
                          <span><strong>{new Date(item.created_at).toLocaleString("es-ES")}</strong><small>Comparación v{item.source.comparison_version} · {item.completeness.alternative_count} áreas · {item.completeness.criterion_count} criterios</small></span>
                          <span>{item.completeness.partial ? "Parcial" : "Completa"}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                {publicationBusy && <p className="objective-publications__loading" role="status"><LoaderCircle size={13} className="spinner" /> Consultando publicación…</p>}
                {publicationError && <p className="comparison-inline-error" role="alert">{publicationError}</p>}
                {selectedPublication && (
                  <div className="objective-publication-detail">
                    <div className="objective-publication-detail__meta">
                      <strong>{selectedPublication.completeness.partial ? "Publicación parcial" : "Publicación completa"}</strong>
                      <span>{new Date(selectedPublication.created_at).toLocaleString("es-ES")} · comparación v{selectedPublication.source.comparison_version}</span>
                      <span>{selectedPublication.completeness.partial_value_count !== undefined
                        ? `${selectedPublication.completeness.partial_value_count} mediciones parciales · `
                        : ""}{selectedPublication.completeness.null_value_count} celdas sin valor · {selectedPublication.analyses.length} resultados analíticos archivados</span>
                      <code>{selectedPublication.id}</code>
                    </div>
                    <div className="objective-publication-table-scroll">
                      <table className="objective-matrix-table objective-matrix-table--persistent">
                        <thead><tr><th scope="col">Criterio</th>{selectedPublication.comparison.alternatives.map((alternative, index) => <th scope="col" key={alternative.geometry_id}><span className="objective-matrix-area-name">{index + 1}. {alternative.name}</span><small>Revisión {alternative.geometry_revision}</small></th>)}</tr></thead>
                        <tbody>{selectedPublication.criteria.map((criterion) => (
                          <tr key={criterion.id}>
                            <th scope="row" title={criterion.description}><span>{criterion.name}</span><small>{criterion.unit}</small></th>
                            {selectedPublication.comparison.alternatives.map((alternative) => {
                              const cell = alternative.cells.find((item) => item.criterion_id === criterion.id);
                              return <td key={alternative.geometry_id}>{!cell || cell.value === null ? <span className="objective-publication-null">{cell?.status === "pending" ? "Pendiente" : "Sin datos"}</span> : <span>{valueFormat.format(cell.value)} {cell.unit}</span>}</td>;
                            })}
                          </tr>
                        ))}</tbody>
                      </table>
                    </div>
                  </div>
                )}
              </section>
            )}
          </main>
        </div>
      </div>
    </dialog>
  );
}
