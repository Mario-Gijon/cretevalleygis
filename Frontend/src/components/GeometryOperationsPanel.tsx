import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Check, CircleDot, GitCompareArrows, LoaderCircle, MapPin, Sparkles, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GeometryBufferControl, type GeometryBufferFormState } from "@/components/GeometryBufferControl";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import type { GeometryBufferState } from "@/hooks/useGeometryBuffer";
import type { GeometryOperationPreview, GeometryOverlayOperation } from "@/hooks/useGeometryOperations";
import { geometryBufferIdentityIsCurrent, type BufferDirection } from "@/lib/geometry-buffer-state";
import { formatArea, formatDistance } from "@/lib/geometry-metrics";
import { isSurfaceGeometryType, type DrawingGeometryType } from "@/lib/geometry-types";
import {
  convertSimplificationToleranceValue,
  getSimplificationMetrics,
  MAX_SIMPLIFICATION_TOLERANCE_M,
  normalizeSimplificationTolerance,
  type SimplificationToleranceUnit,
} from "@/lib/geometry-simplification-state";
import {
  differenceAreaIds,
  MAX_GEOMETRY_OPERATION_AREAS,
  geometryOperationIdentityIsCurrent,
  geometryOperationInputIsSupported,
  geometryOperationSelectionCanPreviewImmediately,
  geometryOperationSelectionIsValid,
  limitGeometryOperationSelection,
  normalizeGeometryOperationSelectionState,
  normalizeGeometryOperationSelection,
  toggleGeometryOperationArea,
} from "@/lib/geometry-operation-selection";

type GeometryOperationsPanelProps = {
  areas: DrawnElement[];
  initialSelectionIds?: string[];
  contextKey: string;
  preview: GeometryOperationPreview | null;
  onGeneratePreview: (operation: GeometryOverlayOperation, areaIds: string[], toleranceM?: number) => void;
  onCenterResult: () => void;
  onConfirm: (operation: GeometryOverlayOperation, areaIds: string[], name: string, toleranceM?: number) => void;
  onClearPreview: () => void;
  bufferState: GeometryBufferState | null;
  bufferContextKey: string;
  onGenerateBuffer: (source: DrawnElement, direction: BufferDirection, distanceMeters: number) => void;
  onConfirmBuffer: (source: DrawnElement, name: string, direction: BufferDirection, distanceMeters: number) => void;
  onCenterBufferResult: () => void;
  onClearBufferPreview: () => void;
  onCancelBuffer: () => void;
  onOpenSplit: (sourceId: string | null) => void;
  canOpenSplit: boolean;
  onSpatialReviewChange: (reviewing: boolean) => void;
  onClose: () => void;
};

const operationDescriptions: Record<GeometryOverlayOperation, string> = {
  union: "Combina dos o más áreas en una sola.",
  intersection: "Conserva solo la parte común entre las áreas.",
  difference: "Resta una o varias áreas de una superficie principal.",
  symmetric_difference: "Conserva las partes que no se comparten.",
  convex_hull: "Crea el contorno convexo mínimo alrededor de las geometrías.",
  simplify: "Reduce vértices y conserva la forma general de la superficie.",
};

const operationLabels: Record<GeometryOverlayOperation, string> = {
  union: "Unión",
  intersection: "Intersección",
  difference: "Diferencia",
  symmetric_difference: "Diferencia simétrica",
  convex_hull: "Envolvente convexa",
  simplify: "Simplificación topológica",
};

const geometryLabels: Record<DrawingGeometryType, string> = {
  Point: "Punto",
  LineString: "Línea",
  Polygon: "Área",
  MultiPolygon: "Área compuesta",
};

const operations = Object.entries(operationLabels) as [GeometryOverlayOperation, string][];
const percentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2, signDisplay: "always" });
const reductionFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });

function sameAreaIds(first: string[], second: string[]): boolean {
  return first.length === second.length && first.every((id, index) => id === second[index]);
}

function elementHasGeoJSON(element: DrawnElement): boolean {
  if (element.geometryType === "Point") return element.geoJsonPoint?.type === "Point";
  if (element.geometryType === "LineString") return element.geoJsonLineString?.type === "LineString";
  return element.geoJsonGeometry?.type === element.geometryType;
}

function GeometryOperationIllustration({ operation }: { operation: GeometryOverlayOperation }) {
  const maskId = `geometry-operation-mask-${operation}`;
  if (operation === "convex_hull") return (
    <svg viewBox="0 0 64 48" aria-hidden="true" focusable="false">
      <path className="geometry-operation-illustration__hull" d="M8 34 15 10 39 7 56 24 48 39 20 41Z" />
      <g className="geometry-operation-illustration__points"><circle cx="14" cy="18" r="2.5" /><circle cx="28" cy="11" r="2.5" /><circle cx="43" cy="17" r="2.5" /><circle cx="48" cy="32" r="2.5" /><circle cx="25" cy="35" r="2.5" /><circle cx="18" cy="26" r="2.5" /></g>
    </svg>
  );
  if (operation === "simplify") return (
    <svg viewBox="0 0 64 48" aria-hidden="true" focusable="false">
      <path className="geometry-operation-illustration__before" d="M7 35 12 19 18 21 24 8 30 17 38 12 45 22 54 18 58 34Z" />
      <path className="geometry-operation-illustration__after" d="M7 35 15 17 28 11 42 17 57 21 58 34Z" />
    </svg>
  );
  return (
    <svg viewBox="0 0 64 48" aria-hidden="true" focusable="false">
      <defs>
        {operation === "difference" && <mask id={maskId}><rect width="64" height="48" fill="white" /><circle cx="36" cy="24" r="15" fill="black" /></mask>}
        {operation === "intersection" && <clipPath id={maskId}><circle cx="24" cy="24" r="15" /></clipPath>}
      </defs>
      {operation === "union" && <><circle className="geometry-operation-illustration__shape" cx="25" cy="24" r="15" /><circle className="geometry-operation-illustration__shape geometry-operation-illustration__shape--second" cx="39" cy="24" r="15" /></>}
      {operation === "intersection" && <>
        <circle className="geometry-operation-illustration__outline" cx="24" cy="24" r="15" />
        <circle className="geometry-operation-illustration__outline" cx="40" cy="24" r="15" />
        <circle className="geometry-operation-illustration__shape" cx="24" cy="24" r="15" />
        <circle className="geometry-operation-illustration__intersection" cx="40" cy="24" r="15" clipPath={"url(#" + maskId + ")"} />
      </>}
      {operation === "difference" && <>
        <circle className="geometry-operation-illustration__shape" cx="25" cy="24" r="15" mask={`url(#${maskId})`} />
        <circle className="geometry-operation-illustration__outline" cx="36" cy="24" r="15" />
      </>}
      {operation === "symmetric_difference" && <>
        <path className="geometry-operation-illustration__shape" d="M25 9a15 15 0 0 0 0 30c5.4 0 9-3.1 11-7.5-4-1.6-6.5-5.7-6.5-7.5S32 18.1 36 16.5C34 12.1 30.4 9 25 9Z" />
        <path className="geometry-operation-illustration__shape geometry-operation-illustration__shape--second" d="M39 9a15 15 0 0 1 0 30c-5.4 0-9-3.1-11-7.5 4-1.6 6.5-5.7 6.5-7.5S32 18.1 28 16.5C30 12.1 33.6 9 39 9Z" />
        <path className="geometry-operation-illustration__gap" d="M32 17c-2 2-3 5-3 7s1 5 3 7c2-2 3-5 3-7s-1-5-3-7Z" />
      </>}
    </svg>
  );
}

export function GeometryOperationsPanel({
  areas,
  initialSelectionIds = [],
  contextKey,
  preview,
  onGeneratePreview,
  onCenterResult,
  onConfirm,
  onClearPreview,
  bufferState,
  bufferContextKey,
  onGenerateBuffer,
  onConfirmBuffer,
  onCenterBufferResult,
  onClearBufferPreview,
  onCancelBuffer,
  onOpenSplit,
  canOpenSplit,
  onSpatialReviewChange,
  onClose,
}: GeometryOperationsPanelProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const geometryElements = useMemo(() => areas.filter(elementHasGeoJSON), [areas]);
  const surfaceElements = useMemo(() => geometryElements.filter((element) => isSurfaceGeometryType(element.geometryType)), [geometryElements]);
  const selectedSeed = geometryElements.filter((element) => initialSelectionIds.includes(element.id));
  const seedUsesHull = selectedSeed.some((element) => !isSurfaceGeometryType(element.geometryType)) || selectedSeed.length < 2;
  const initialOperation: GeometryOverlayOperation = selectedSeed.length > 0
    ? seedUsesHull ? "convex_hull" : "union"
    : surfaceElements.length >= 2 ? "union" : "convex_hull";
  const initialAreaSeed = selectedSeed;
  const limitedInitialSelection = limitGeometryOperationSelection(initialAreaSeed.map((element) => element.id));
  const [selectedIds, setSelectedIds] = useState(() => limitedInitialSelection.selectedIds);
  const [mainAreaId, setMainAreaId] = useState("");
  const [exclusionIds, setExclusionIds] = useState<string[]>([]);
  const [operation, setOperation] = useState<GeometryOverlayOperation>(initialOperation);
  const [bufferMode, setBufferMode] = useState(false);
  const [bufferSourceId, setBufferSourceId] = useState(() => initialSelectionIds.length === 1 ? initialSelectionIds[0] : "");
  const [bufferFormState, setBufferFormState] = useState<{ sourceKey: string; values: GeometryBufferFormState } | null>(null);
  const [toleranceValue, setToleranceValue] = useState("100");
  const [toleranceUnit, setToleranceUnit] = useState<SimplificationToleranceUnit>("m");
  const [name, setName] = useState("Resultado geométrico");
  const [selectionNotice, setSelectionNotice] = useState(() => limitedInitialSelection.omittedCount > 0
    ? `La selección incluye más de ${MAX_GEOMETRY_OPERATION_AREAS} elementos. Se han incluido ${MAX_GEOMETRY_OPERATION_AREAS}; cambia la selección para elegir otros.`
    : "");

  const availableElements = useMemo(() => operation === "convex_hull" ? geometryElements : surfaceElements, [geometryElements, operation, surfaceElements]);
  const availableIds = useMemo(() => new Set(geometryElements.map((element) => element.id)), [geometryElements]);
  const surfaceIds = useMemo(() => new Set(surfaceElements.map((element) => element.id)), [surfaceElements]);
  const selectionState = useMemo(
    () => normalizeGeometryOperationSelectionState({ selectedIds, mainAreaId, exclusionIds }, availableIds),
    [selectedIds, mainAreaId, exclusionIds, availableIds],
  );
  const activeSelection = operation === "difference"
    ? differenceAreaIds(selectionState.mainAreaId, selectionState.exclusionIds)
    : selectionState.selectedIds;
  const selectedAreas = activeSelection.map((id) => geometryElements.find((element) => element.id === id)).filter((element): element is DrawnElement => Boolean(element));
  const unsupportedSelection = operation !== "convex_hull" && selectedAreas.some((area) => !isSurfaceGeometryType(area.geometryType));
  const toleranceM = normalizeSimplificationTolerance(toleranceValue, toleranceUnit);
  const currentIdentity = preview && preview.operation === operation && preview.contextKey === contextKey
    ? geometryOperationIdentityIsCurrent(preview, {
      operation,
      areaIds: activeSelection,
      areaGeometryRevisions: selectedAreas.map((area) => area.geometryRevision),
      areaGeometryTypes: selectedAreas.map((area) => area.geometryType),
      contextKey,
      ...(operation === "simplify" && toleranceM !== null ? { toleranceM } : {}),
    }, new Map(availableElements.map((area) => [area.id, area.geometryRevision])))
    : false;
  const currentPreview = currentIdentity && preview?.status === "preview" ? preview : null;
  const currentEmpty = currentIdentity && preview?.status === "empty" ? preview : null;
  const currentError = currentIdentity && preview?.status === "error" ? preview : null;
  const loading = currentIdentity && preview?.status === "loading";
  const resultWarnings = currentPreview?.warnings
    ?? currentEmpty?.warnings.filter((warning) => warning !== currentEmpty.message)
    ?? [];
  const selectionCountReady = geometryOperationSelectionIsValid(operation, activeSelection) && !unsupportedSelection;
  const selectionReady = selectionCountReady && (operation !== "simplify" || toleranceM !== null);
  const selectionGuidance = selectionCountReady
    ? operation === "simplify" && toleranceM === null ? "Revisa la tolerancia antes de continuar." : "Selección lista para previsualizar."
    : unsupportedSelection
      ? "Quita los puntos o líneas seleccionados; esta operación requiere superficies."
      : operation === "simplify"
        ? activeSelection.length > 1 ? "Selecciona una sola superficie para simplificar." : "Selecciona una superficie para simplificar."
      : operation === "symmetric_difference"
        ? `Selecciona exactamente dos áreas (${activeSelection.length}/2).`
        : operation === "convex_hull"
          ? "Selecciona al menos un elemento (hasta 20)."
          : operation === "difference"
            ? "Elige un área principal y marca al menos una para restar."
            : `Selecciona al menos dos áreas (${activeSelection.length}/2 o más).`;
  const simplificationMetrics = operation === "simplify" && currentPreview?.inputGeometryInfo && currentPreview.geometryInfo
    && Number.isInteger(currentPreview.inputVertexCount) && Number.isInteger(currentPreview.resultVertexCount)
    ? getSimplificationMetrics(
      currentPreview.inputVertexCount!,
      currentPreview.resultVertexCount!,
      currentPreview.inputGeometryInfo.area,
      currentPreview.geometryInfo.area,
    )
    : null;
  const hasVertexReduction = Boolean(simplificationMetrics && simplificationMetrics.removedVertices > 0);
  const bufferSource = geometryElements.find((element) => element.id === bufferSourceId) ?? null;
  const bufferFormSourceKey = bufferSource ? `${bufferSource.id}-${bufferSource.geometryRevision}` : null;
  const defaultBufferFormState: GeometryBufferFormState = {
    distanceValue: "500",
    unit: "m",
    direction: "outward",
    areaName: `Buffer de ${bufferSource?.name ?? ""}`.slice(0, 80),
  };
  const currentBufferFormState = bufferFormSourceKey && bufferFormState?.sourceKey === bufferFormSourceKey
    ? bufferFormState.values
    : defaultBufferFormState;
  const bufferStateIsCurrent = Boolean(bufferSource && bufferState && geometryBufferIdentityIsCurrent(
    bufferState,
    bufferState,
    {
      sourceId: bufferSource.id,
      geometryRevision: bufferSource.geometryRevision,
      inputGeometryType: bufferSource.geometryType,
    },
    bufferContextKey,
  ));
  const bufferPreviewReady = bufferStateIsCurrent && bufferState?.status === "preview";
  const spatialReview = step === 3 || Boolean(bufferMode && bufferPreviewReady);

  useEffect(() => {
    const changed = !sameAreaIds(selectedIds, selectionState.selectedIds)
      || mainAreaId !== selectionState.mainAreaId
      || !sameAreaIds(exclusionIds, selectionState.exclusionIds);
    if (!changed) return;
    setSelectedIds(selectionState.selectedIds);
    setMainAreaId(selectionState.mainAreaId);
    setExclusionIds(selectionState.exclusionIds);
    onClearPreview();
  }, [availableIds, selectedIds, mainAreaId, exclusionIds, selectionState, onClearPreview]);

  const updateOperation = (next: GeometryOverlayOperation) => {
    const previousSelection = operation === "difference"
      ? differenceAreaIds(selectionState.mainAreaId, selectionState.exclusionIds)
      : selectionState.selectedIds;
    if (operation === "difference" && previousSelection.length > 0) setSelectedIds(previousSelection);
    setBufferMode(false);
    setMainAreaId("");
    setExclusionIds([]);
    setOperation(next);
    onClearBufferPreview();
    onClearPreview();

    const selectedTypes = previousSelection
      .map((id) => geometryElements.find((candidate) => candidate.id === id)?.geometryType)
      .filter((geometryType): geometryType is DrawingGeometryType => Boolean(geometryType));
    const selectionHasUnsupportedElements = selectedTypes.length !== previousSelection.length
      || selectedTypes.some((geometryType) => !geometryOperationInputIsSupported(next, geometryType));
    setSelectionNotice(selectionHasUnsupportedElements
      ? "Esta operación requiere superficies. Desmarca los puntos o líneas incompatibles para continuar."
      : next === "difference" ? "Elige el área principal y marca las áreas que quieres restar." : "");
    const canPreviewImmediately = ["union", "intersection", "symmetric_difference", "convex_hull"].includes(next)
      && geometryOperationSelectionCanPreviewImmediately(next, previousSelection, selectedTypes);
    if (canPreviewImmediately) {
      onGeneratePreview(next, previousSelection);
      setStep(3);
    } else {
      setStep(2);
    }
  };

  const chooseBuffer = () => {
    setBufferMode(true);
    setStep(2);
    setBufferSourceId(initialSelectionIds.length === 1 && geometryElements.some((element) => element.id === initialSelectionIds[0])
      ? initialSelectionIds[0]
      : "");
    onClearPreview();
    onClearBufferPreview();
  };

  const toggle = (id: string, difference = false) => {
    if (difference) {
      if (id === selectionState.mainAreaId) return;
      setExclusionIds((current) => toggleGeometryOperationArea(
        normalizeGeometryOperationSelection(current, availableIds, 19).filter((candidate) => candidate !== selectionState.mainAreaId),
        id,
        19,
      ));
    } else {
      setSelectedIds((current) => toggleGeometryOperationArea(normalizeGeometryOperationSelection(current, availableIds), id));
    }
    setSelectionNotice("");
    onClearPreview();
  };

  const chooseMainArea = (id: string) => {
    setMainAreaId(id);
    setExclusionIds((current) => normalizeGeometryOperationSelection(current, availableIds, 19).filter((candidate) => candidate !== id));
    setSelectionNotice("");
    onClearPreview();
  };

  const mainArea = surfaceElements.find((area) => area.id === selectionState.mainAreaId);
  const selectionEditorElements = operation === "convex_hull"
    ? geometryElements
    : [...surfaceElements, ...geometryElements.filter((element) => selectionState.selectedIds.includes(element.id) && !surfaceIds.has(element.id))];
  const selectionSummary = operation === "difference"
    ? mainArea ? `${mainArea.name} · ${selectionState.exclusionIds.length} para restar` : "Define el área principal y las áreas que vas a restar"
    : activeSelection.length > 0
      ? operation === "convex_hull"
        ? `${activeSelection.length} ${activeSelection.length === 1 ? "elemento seleccionado" : "elementos seleccionados"}`
        : `${activeSelection.length} ${activeSelection.length === 1 ? "área seleccionada" : "áreas seleccionadas"}`
      : "No hay elementos seleccionados";
  const selectionNames = activeSelection.map((id) => geometryElements.find((element) => element.id === id)?.name).filter(Boolean).join(", ");
  const stepItems = step === 2
    ? [{ label: "Operación", value: 1 }, { label: bufferMode ? "Parámetros" : "Áreas", value: 2 }, { label: "Resultado", value: 3 }]
    : [{ label: "Operación", value: 1 }, { label: "Resultado", value: 3 }];

  useEffect(() => {
    onSpatialReviewChange(spatialReview);
  }, [onSpatialReviewChange, spatialReview]);

  useEffect(() => {
    if (spatialReview) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
  }, [spatialReview]);

  const panelContent = (
    <section className={`geometry-operations-panel${spatialReview ? " geometry-operations-panel--review" : ""}`} aria-labelledby="geometry-operations-title">
        <div className="geometry-operations-heading">
          <div>
            <h3 id="geometry-operations-title"><GitCompareArrows size={17} aria-hidden="true" /> Operaciones geométricas</h3>
            <p>Previsualiza el resultado antes de añadirlo al mapa.</p>
          </div>
          <Button variant="ghost" size="icon" aria-label="Cerrar operaciones geométricas" onClick={onClose}><X size={17} aria-hidden="true" /></Button>
        </div>
        <ol className="geometry-operations-steps" aria-label="Pasos de la operación">
          {stepItems.map(({ label, value }) => (
            <li className={step === value ? "is-current" : step > value ? "is-complete" : ""} key={label} aria-current={step === value ? "step" : undefined}>
              <span>{step > value ? <Check size={12} aria-hidden="true" /> : step === 2 ? value : value === 3 ? 2 : 1}</span>{label}
            </li>
          ))}
        </ol>

        {step === 1 && (
          <div className="geometry-operations-stage">
            <div className="geometry-operations-stage-heading"><div><h4>¿Qué quieres hacer?</h4><p>Elige una operación para ver sus opciones.</p></div></div>
            <div className="geometry-operation-cards" role="radiogroup" aria-label="Operación geométrica">
              {operations.map(([value, label]) => (
                <button type="button" className={`geometry-operation-card${!bufferMode && operation === value ? " is-selected" : ""}`} role="radio" aria-checked={!bufferMode && operation === value} key={value} onClick={() => updateOperation(value)}>
                  <GeometryOperationIllustration operation={value} />
                  <span className="geometry-operation-card__copy"><strong>{label}</strong><small>{operationDescriptions[value]}</small></span>
                </button>
              ))}
              <button type="button" className={`geometry-operation-card${bufferMode ? " is-selected" : ""}`} role="radio" aria-checked={bufferMode} onClick={chooseBuffer}>
                <span className="geometry-operation-card__illustration" aria-hidden="true"><CircleDot size={30} /></span>
                <span className="geometry-operation-card__copy"><strong>Zona de influencia</strong><small>Amplía o reduce una geometría con una distancia definida.</small></span>
              </button>
              {canOpenSplit && surfaceElements.length > 0 && (
                <button type="button" className="geometry-operation-card geometry-operation-card--split" onClick={() => {
                  const preferredSourceId = initialSelectionIds.length === 1
                    && surfaceElements.some((element) => element.id === initialSelectionIds[0])
                    ? initialSelectionIds[0]
                    : null;
                  onOpenSplit(preferredSourceId);
                }}>
                  <span className="geometry-operation-card__illustration" aria-hidden="true">
                    <svg viewBox="0 0 64 48" focusable="false"><path className="geometry-operation-illustration__split-area" d="M10 11h44v26H10z" /><path className="geometry-operation-illustration__split-line" d="M17 33 46 14" /></svg>
                  </span>
                  <span className="geometry-operation-card__copy"><strong>Dividir superficie</strong><small>Corta una superficie con una línea dibujada en el mapa.</small></span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              )}
            </div>
            <div className="geometry-operations-selection-summary">
              <span title={selectionNames || selectionSummary}>{selectionSummary}</span>
              <button type="button" className="geometry-operations-change" onClick={() => setStep(2)}>Editar selección</button>
              <small role="status">{selectionGuidance}</small>
            </div>
            {operation === "simplify" && (
              <label className="geometry-operations-field" htmlFor="geometry-simplification-tolerance">
                <span>Detalle de simplificación · máximo 50 km</span>
                <span className="geometry-operations-tolerance-row">
                  <input id="geometry-simplification-tolerance" type="number" min={toleranceUnit === "km" ? "0.000001" : "0.001"} max={toleranceUnit === "km" ? MAX_SIMPLIFICATION_TOLERANCE_M / 1000 : MAX_SIMPLIFICATION_TOLERANCE_M} step="any" value={toleranceValue} aria-invalid={toleranceM === null} onChange={(event) => { setToleranceValue(event.currentTarget.value); onClearPreview(); }} />
                  <select aria-label="Unidad de tolerancia" value={toleranceUnit} onChange={(event) => { const nextUnit = event.currentTarget.value as SimplificationToleranceUnit; setToleranceValue((value) => convertSimplificationToleranceValue(value, toleranceUnit, nextUnit)); setToleranceUnit(nextUnit); onClearPreview(); }}><option value="m">m</option><option value="km">km</option></select>
                </span>
              </label>
            )}
            {operation === "simplify" && toleranceM === null && <p className="geometry-operations-message geometry-operations-message--error" role="alert">Introduce una tolerancia mayor que 0 y hasta 50 km.</p>}
            <div className="geometry-operations-stage-actions">
              <Button variant="ghost" size="small" onClick={onClose}>Cancelar</Button>
              <Button variant="primary" size="small" disabled={!selectionReady || loading} onClick={() => { onGeneratePreview(operation, activeSelection, operation === "simplify" ? toleranceM ?? undefined : undefined); setStep(3); }}>
                {loading ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : <GitCompareArrows size={14} aria-hidden="true" />}{loading ? "Calculando…" : "Ver resultado"}
              </Button>
            </div>
          </div>
        )}

        {step === 2 && bufferMode && (
          <div className="geometry-operations-stage geometry-buffer-operation-stage">
            <div className="geometry-operations-stage-heading">
              <div><h4>Zona de influencia</h4><p>Elige una geometría y define la distancia.</p></div>
              <button type="button" className="geometry-operations-change" onClick={() => { onClearBufferPreview(); setStep(1); }}><ArrowLeft size={13} /> Cambiar operación</button>
            </div>
            <label className="geometry-operations-area-row" htmlFor="geometry-buffer-source">
              <span>Geometría</span>
              <select id="geometry-buffer-source" value={bufferSourceId} onChange={(event) => {
                setBufferSourceId(event.currentTarget.value);
                onClearBufferPreview();
              }}>
                <option value="">Seleccionar geometría</option>
                {geometryElements.map((element) => <option key={element.id} value={element.id}>{element.name} · {geometryLabels[element.geometryType]}</option>)}
              </select>
            </label>
            {bufferSource ? (
              <GeometryBufferControl
                key={`${bufferSource.id}-${bufferSource.geometryRevision}`}
                embedded
                startExpanded
                sourceGeometryType={bufferSource.geometryType}
                sourceAreaSquareMeters={bufferSource.geometryInfo?.kind === "Area" ? bufferSource.geometryInfo.area : undefined}
                state={bufferStateIsCurrent ? bufferState : null}
                formState={currentBufferFormState}
                onFormStateChange={(patch) => {
                  if (!bufferFormSourceKey) return;
                  setBufferFormState((current) => ({
                    sourceKey: bufferFormSourceKey,
                    values: {
                      ...(current?.sourceKey === bufferFormSourceKey ? current.values : defaultBufferFormState),
                      ...patch,
                    },
                  }));
                }}
                onGenerate={(direction, distanceMeters) => onGenerateBuffer(bufferSource, direction, distanceMeters)}
                onConfirm={(name, direction, distanceMeters) => onConfirmBuffer(bufferSource, name, direction, distanceMeters)}
                onCenterResult={onCenterBufferResult}
                onCancel={onCancelBuffer}
                onInvalidatePreview={onClearBufferPreview}
              />
            ) : <p className="geometry-operations-message" role="status">Selecciona una geometría para continuar.</p>}
            <div className="geometry-operations-stage-actions">
              <Button variant="ghost" size="small" onClick={() => { onClearBufferPreview(); setStep(1); }}><ArrowLeft size={14} /> Atrás</Button>
              <Button variant="ghost" size="small" onClick={onClose}>Cancelar</Button>
            </div>
          </div>
        )}

        {step === 2 && !bufferMode && (
          <div className="geometry-operations-stage">
            <div className="geometry-operations-stage-heading">
              <div><h4>{operationLabels[operation]}</h4><p>{operationDescriptions[operation]}</p></div>
              <button type="button" className="geometry-operations-change" onClick={() => setStep(1)}><ArrowLeft size={13} /> Cambiar operación</button>
            </div>
            <div className="geometry-operations-step-content">
              {operation === "difference" ? (
                <>
                  {surfaceElements.length < 2 && <p className="geometry-operations-message">Se necesitan al menos dos superficies para realizar una diferencia.</p>}
                  <div className="geometry-operations-area-row">
                    <label htmlFor="geometry-operation-main-area">Área principal</label>
                    <select id="geometry-operation-main-area" value={selectionState.mainAreaId} disabled={loading} onChange={(event) => chooseMainArea(event.currentTarget.value)}>
                      <option value="" disabled>Selecciona un área principal</option>
                      {surfaceElements.map((area) => <option key={area.id} value={area.id}>{area.name}</option>)}
                    </select>
                  </div>
                  <fieldset className="geometry-operations-area-picker" disabled={loading || !selectionState.mainAreaId}>
                    <legend>Áreas que quieres restar · {selectionState.exclusionIds.length}</legend>
                    <div className="geometry-operations-area-list">
                      {surfaceElements.filter((area) => area.id !== selectionState.mainAreaId).map((area) => (
                        <label key={area.id} className="geometry-operations-area-option">
                          <input type="checkbox" checked={selectionState.exclusionIds.includes(area.id)} disabled={selectionState.exclusionIds.length >= 19 && !selectionState.exclusionIds.includes(area.id)} onChange={() => toggle(area.id, true)} />
                          <span className="geometry-operation-option-copy"><span className="geometry-operation-option-name">{area.name}</span><small className="geometry-operation-option-type">{geometryLabels[area.geometryType]}</small></span>
                        </label>
                      ))}
                    </div>
                  </fieldset>
                </>
              ) : operation !== "convex_hull" && operation !== "simplify" && surfaceElements.length < 2 ? (
                <p className="geometry-operations-message">Se necesitan al menos dos áreas.</p>
              ) : availableElements.length === 0 ? (
                <p className="geometry-operations-message">No hay geometrías válidas para esta operación.</p>
              ) : (
                <fieldset className="geometry-operations-area-picker" disabled={loading}>
                  <legend>{operation === "convex_hull" ? "Elementos" : operation === "simplify" ? "Superficie" : "Áreas"} · {activeSelection.length}/{operation === "symmetric_difference" ? "2" : operation === "simplify" ? "1" : "20"}</legend>
                  <div className="geometry-operations-area-list">
                    {selectionEditorElements.map((area) => (
                      <label key={area.id} className="geometry-operations-area-option" title={`${area.name} · ${geometryLabels[area.geometryType]}`}>
                        <input type="checkbox" checked={activeSelection.includes(area.id)} disabled={(!activeSelection.includes(area.id) && operation !== "convex_hull" && !surfaceIds.has(area.id)) || (!activeSelection.includes(area.id) && activeSelection.length >= 20) || (operation === "symmetric_difference" && !activeSelection.includes(area.id) && activeSelection.length >= 2) || (operation === "simplify" && !activeSelection.includes(area.id) && activeSelection.length >= 1)} onChange={() => toggle(area.id)} />
                        <span className="geometry-operation-option-copy"><span className="geometry-operation-option-name">{area.name}</span><small className="geometry-operation-option-type">{geometryLabels[area.geometryType]}</small></span>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              {operation === "simplify" && (
                <label className="geometry-operations-field" htmlFor="geometry-simplification-tolerance">
                  <span>Detalle de simplificación · máximo 50 km</span>
                  <span className="geometry-operations-tolerance-row">
                    <input id="geometry-simplification-tolerance" type="number" min={toleranceUnit === "km" ? "0.000001" : "0.001"} max={toleranceUnit === "km" ? MAX_SIMPLIFICATION_TOLERANCE_M / 1000 : MAX_SIMPLIFICATION_TOLERANCE_M} step="any" value={toleranceValue} aria-invalid={toleranceM === null} onChange={(event) => { setToleranceValue(event.currentTarget.value); onClearPreview(); }} />
                    <select aria-label="Unidad de tolerancia" value={toleranceUnit} onChange={(event) => { const nextUnit = event.currentTarget.value as SimplificationToleranceUnit; setToleranceValue((value) => convertSimplificationToleranceValue(value, toleranceUnit, nextUnit)); setToleranceUnit(nextUnit); onClearPreview(); }}><option value="m">m</option><option value="km">km</option></select>
                  </span>
                </label>
              )}
              {selectionNotice && <p className="geometry-operations-message" role="status">{selectionNotice}</p>}
              {operation === "simplify" && toleranceM === null && <p className="geometry-operations-message geometry-operations-message--error" role="alert">Introduce una tolerancia mayor que 0 y hasta 50 km.</p>}
              <div className="geometry-operations-selection-summary">
                <span>{operation === "difference" && mainArea ? `${mainArea.name} · ${selectionState.exclusionIds.length} para restar` : `${activeSelection.length} seleccionados`}</span>
                <small>{selectionGuidance}</small>
              </div>
            </div>
            <div className="geometry-operations-stage-actions">
              <Button variant="ghost" size="small" onClick={() => setStep(1)}><ArrowLeft size={14} /> Atrás</Button>
              <Button variant="primary" size="small" disabled={!selectionReady || loading} onClick={() => { onGeneratePreview(operation, activeSelection, operation === "simplify" ? toleranceM ?? undefined : undefined); setStep(3); }}>
                {loading ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : <GitCompareArrows size={14} aria-hidden="true" />}{loading ? "Calculando…" : "Ver resultado"}
              </Button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="geometry-operations-stage">
            <div className="geometry-operations-stage-heading"><div><h4>Resultado de {operationLabels[operation].toLocaleLowerCase("es")}</h4><p>Revisa el área resaltada en el mapa antes de añadirla.</p></div></div>
            {loading && <div className="geometry-operations-loading" role="status"><LoaderCircle size={17} className="spinner" aria-hidden="true" /> Calculando la vista previa… <Button variant="ghost" size="small" onClick={() => { onClearPreview(); setStep(2); }}>Cancelar</Button></div>}
            {currentError && <p className="geometry-operations-message geometry-operations-message--error" role="alert">{currentError.message}</p>}
            {currentEmpty && <p className="geometry-operations-message geometry-operations-message--empty" role="status">{currentEmpty.message}</p>}
            {!loading && !currentPreview && !currentError && !currentEmpty && <p className="geometry-operations-message" role="status">La vista previa ya no está disponible. Revisa la selección y vuelve a calcularla.</p>}
            {currentPreview?.geometryInfo && (
              <>
                <div className="geometry-operations-result-legend" aria-label="Capas de la vista previa">
                  <span><i className="geometry-operations-result-legend__input" aria-hidden="true" /> Áreas de entrada</span>
                  <span><i className="geometry-operations-result-legend__result" aria-hidden="true" /> Resultado resaltado</span>
                </div>
                <Button type="button" variant="outline" size="small" className="geometry-operations-center-result" onClick={onCenterResult}>
                  <MapPin size={14} aria-hidden="true" /> Centrar resultado
                </Button>
                <div className="geometry-operations-result" role="status">
                  <strong>{formatArea(currentPreview.geometryInfo.area)} · {currentPreview.geometryInfo.polygonCount} {currentPreview.geometryInfo.polygonCount === 1 ? "parte" : "partes"}</strong>
                  <span>{operation === "simplify" && simplificationMetrics
                    ? simplificationMetrics.removedVertices > 0 ? `${simplificationMetrics.removedVertices} vértices menos (${reductionFormat.format(simplificationMetrics.reductionPercent)} %)` : "La forma no se ha simplificado con esta tolerancia."
                    : `Perímetro ${formatDistance(currentPreview.geometryInfo.perimeter)}`}</span>
                </div>
                <details className="geometry-operations-result-details">
                  <summary>Ver detalles</summary>
                  {operation === "simplify" && simplificationMetrics && currentPreview.inputGeometryInfo ? (
                    <div className="geometry-operations-result-detail-list">
                      <span>{simplificationMetrics.inputVertices} → {simplificationMetrics.resultVertices} vértices</span>
                      <span>Superficie original {formatArea(currentPreview.inputGeometryInfo.area)} · resultante {formatArea(currentPreview.geometryInfo.area)}</span>
                      <span>Variación {formatArea(Math.abs(simplificationMetrics.areaDelta))} ({percentFormat.format(simplificationMetrics.areaDeltaPercent)} %)</span>
                      <span>Perímetro {formatDistance(currentPreview.inputGeometryInfo.perimeter)} → {formatDistance(currentPreview.geometryInfo.perimeter)}</span>
                      <span>Tolerancia {formatDistance(currentPreview.toleranceM ?? toleranceM ?? 0)}</span>
                    </div>
                  ) : <div className="geometry-operations-result-detail-list"><span>Superficie {formatArea(currentPreview.geometryInfo.area)}</span><span>Perímetro {formatDistance(currentPreview.geometryInfo.perimeter)}</span><span>{currentPreview.resultVertexCount ?? currentPreview.geometryInfo.vertices} vértices</span></div>}
                  {currentPreview.processingCrs && <small className="geometry-operations-technical-note">Cálculo topológico · {currentPreview.processingCrs}</small>}
                </details>
              </>
            )}
            {resultWarnings.map((warning, index) => <p className="geometry-operations-message" key={`${warning}-${index}`}>{warning}</p>)}
            {currentPreview && <label className="geometry-operations-field" htmlFor="geometry-operation-result-name"><span>Nombre del área</span><input id="geometry-operation-result-name" value={name} maxLength={80} onChange={(event) => setName(event.currentTarget.value)} /></label>}
            <div className="geometry-operations-stage-actions">
              <Button variant="ghost" size="small" disabled={loading} onClick={() => setStep(2)}><ArrowLeft size={14} /> Editar selección</Button>
              <Button variant="ghost" size="small" onClick={onClose}>Cancelar</Button>
              {currentError && <Button variant="outline" size="small" onClick={() => { onGeneratePreview(operation, activeSelection, operation === "simplify" ? toleranceM ?? undefined : undefined); }}><GitCompareArrows size={14} /> Reintentar</Button>}
              {currentPreview && <Button variant="primary" size="small" disabled={!name.trim() || (operation === "simplify" && !hasVertexReduction)} onClick={() => onConfirm(operation, activeSelection, name.trim(), operation === "simplify" ? toleranceM ?? undefined : undefined)}><Sparkles size={14} aria-hidden="true" /> {operation === "simplify" && !hasVertexReduction ? "Sin reducción" : "Añadir al mapa"}</Button>}
            </div>
          </div>
        )}
    </section>
  );

  if (spatialReview) return panelContent;
  return (
    <dialog
      ref={dialogRef}
      className="geometry-operations-dialog"
      aria-labelledby="geometry-operations-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
    >
      {panelContent}
    </dialog>
  );
}
