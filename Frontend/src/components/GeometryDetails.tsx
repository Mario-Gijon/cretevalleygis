import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Activity, ArrowLeft, Box, Ellipsis, LoaderCircle, Trash2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { FocusedElementInfo } from "@/hooks/useDrawingTools";
import type { ElevationProfileState } from "@/hooks/useElevationProfiles";
import { TerrainAnalysisPanel } from "@/components/TerrainAnalysisPanel";
import { SolarAnalysisPanel } from "@/components/SolarAnalysisPanel";
import { SurfaceAnalysisAction } from "@/components/SurfaceAnalysisAction";
import { InfoTooltip } from "@/components/InfoTooltip";
import { SolarProductComparison, SurfaceAnalysisSummary } from "@/components/SurfaceAnalysisSummary";
import type { useSolarAnalysis } from "@/hooks/useSolarAnalysis";
import type { useSolarProducts } from "@/hooks/useSolarProducts";
import type { SolarAnalysisIdentity } from "@/lib/solar-zonal-analysis";
import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import type { useSolarAnalysisPersistence } from "@/hooks/useSolarAnalysisPersistence";
import type { AreaAnalysisHydration, AreaAnalysisState } from "@/lib/terrain-analysis";
import type { SurfaceAnalysisProgress } from "@/lib/surface-analysis-coordinator";
import { formatArea, formatCoordinate, formatDistance } from "@/lib/geometry-metrics";
import { PERSISTED_TERRAIN_GEOMETRY_MISMATCH } from "@/lib/terrain-analysis-geometry";

type SurfaceTab = "summary" | "terrain" | "solar";
const SURFACE_TABS: readonly { id: SurfaceTab; label: string }[] = [
  { id: "summary", label: "Resumen" },
  { id: "terrain", label: "Terreno" },
  { id: "solar", label: "Solar" },
];

const profileNumberFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 0 });
const profilePercentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });

function formatElevation(value: number | null): string {
  return value === null ? "—" : `${profileNumberFormat.format(value)} m`;
}

type GeometryDetailsProps = {
  element: FocusedElementInfo;
  analysis?: AreaAnalysisState;
  analysisHydration?: AreaAnalysisHydration;
  analysisPersistenceContext?: { projectId: string; geometryId: string; geometryRevision: number } | null;
  analysisPersistenceHint?: string;
  solarCatalog: ReturnType<typeof useSolarProducts>;
  solarIdentity?: SolarAnalysisIdentity | null;
  solarGeometryChangesPending?: boolean;
  solarGeometry?: GeoJSONSurfaceGeometry;
  solarAnalysis: ReturnType<typeof useSolarAnalysis>;
  solarPersistence: ReturnType<typeof useSolarAnalysisPersistence>;
  solarPersistenceEligible: boolean;
  solarPersistenceReason?: string;
  isSolarIdentityCurrent: (identity: SolarAnalysisIdentity, requireEligible?: boolean) => boolean;
  solarEditable?: boolean;
  batchBusy?: boolean;
  surfaceAnalysisState?: SurfaceAnalysisProgress | null;
  surfaceAnalysisBusy?: boolean;
  elevationProfile?: ElevationProfileState;
  previewActionsAvailable?: boolean;
  onBackToList: () => void;
  onAnalyzeArea: () => void;
  onAnalyzeSurface: () => void;
  onSaveAndAnalyzeSurface?: () => void;
  saveBeforeAnalyze?: boolean;
  onRecalculateSurface: () => void;
  onRetryFailedSurfaceAnalysis: () => void;
  onCancelSurfaceAnalysis: () => void;
  onResumeAnalysis: () => void;
  onRetryAnalysisHydration?: () => void;
  onRetryAnalysisPersistence?: (action: "retry" | "check") => void;
  onViewTerrainModel: (trigger: HTMLButtonElement) => void;
  onRename: (id: string, name: string) => void;
  onDeleteElement: (id: string) => void;
  onGenerateProfile: () => void;
  onCancelProfile: () => void;
  persistenceActions?: ReactNode;
};

export function GeometryDetails({ element, analysis, analysisHydration, analysisPersistenceContext, analysisPersistenceHint, solarCatalog, solarIdentity, solarGeometryChangesPending = false, solarGeometry, solarAnalysis, solarPersistence, solarPersistenceEligible, solarPersistenceReason, isSolarIdentityCurrent, solarEditable = true, batchBusy = false, surfaceAnalysisState = null, surfaceAnalysisBusy = false, elevationProfile, previewActionsAvailable = true, onBackToList, onAnalyzeArea, onAnalyzeSurface, onSaveAndAnalyzeSurface, saveBeforeAnalyze = false, onRecalculateSurface, onRetryFailedSurfaceAnalysis, onCancelSurfaceAnalysis, onResumeAnalysis, onRetryAnalysisHydration, onRetryAnalysisPersistence, onViewTerrainModel, onRename, onDeleteElement, onGenerateProfile, onCancelProfile, persistenceActions }: GeometryDetailsProps) {
  const [name, setName] = useState(element?.name ?? "");
  const [activeTab, setActiveTab] = useState<SurfaceTab>("summary");
  const [focusSolarProductId, setFocusSolarProductId] = useState<string | null>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => setName(element?.name ?? ""), [element?.id, element?.name]);
  useEffect(() => {
    setActiveTab("summary");
    setFocusSolarProductId(null);
  }, [element?.id, element?.geometryRevision]);

  if (!element) return null;

  const rename = () => onRename(element.id, name);
  const value = element.geometry;
  const isArea = value.kind === "Area";
  const profileStats = elevationProfile?.result?.statistics;
  const geometryLabel = value.kind === "Point"
    ? "Punto"
    : value.kind === "LineString"
      ? "Línea"
      : element.geometryType === "MultiPolygon"
        ? `Área compuesta · ${value.polygonCount} polígonos`
        : "Área";
  const visibleAnalysis = analysis?.geometryRevision === element.geometryRevision ? analysis : undefined;
  const visibleHydration = analysisHydration?.geometryRevision === element.geometryRevision ? analysisHydration : undefined;
  const currentAnalysis = visibleAnalysis?.state === "completed"
    && Boolean(visibleAnalysis.analysisId && visibleAnalysis.result?.analysis_id === visibleAnalysis.analysisId)
    && visibleAnalysis.persistence?.errorCode !== PERSISTED_TERRAIN_GEOMETRY_MISMATCH
    && visibleAnalysis.persistence?.compatible !== false;
  const solarSavedRevision = solarIdentity?.persistentIdentity?.geometryRevision ?? solarIdentity?.geometryRevision;
  const currentSolarSnapshots = solarIdentity && !solarGeometryChangesPending
    ? solarPersistence.controller.currentProductsFor(solarIdentity).filter((item) => item.geometry_revision === solarSavedRevision
      && item.current_geometry_revision === solarSavedRevision && item.is_current_revision)
    : [];
  const solarProducts = solarCatalog.status === "available"
    ? solarCatalog.products.filter((product) => product.variable === "global_solar_irradiation" && product.analytical_eligible)
    : [];
  const hasCurrentSolarResult = Boolean(solarIdentity && (
    currentSolarSnapshots.length > 0
    || (solarCatalog.status === "available" && solarCatalog.products.some((product) => {
      if (product.variable !== "global_solar_irradiation" || !product.analytical_eligible) return false;
      const state = solarAnalysis.stateFor(solarIdentity, product.id);
      return state.status === "completed"
        || ((state.status === "error" || state.status === "cancelled") && Boolean(state.previousResult));
    }))
  ));
  const allCurrentSolarResultsAvailable = Boolean(solarIdentity && solarProducts.length > 0
    && solarProducts.every((product) => {
      const saved = currentSolarSnapshots.some((item) => item.product_id === product.id
        && item.geometry_revision === solarSavedRevision
        && item.current_geometry_revision === solarSavedRevision
        && item.is_current_revision);
      if (saved) return true;
      return !solarPersistenceEligible && solarAnalysis.stateFor(solarIdentity, product.id).status === "completed";
    }));
  const allCurrentResultsAvailable = Boolean(currentAnalysis && allCurrentSolarResultsAvailable);
  const analysisStatusSummary = [
    analysisPersistenceContext
      ? analysisPersistenceHint ?? `Geometría guardada en la revisión ${analysisPersistenceContext.geometryRevision}.`
      : "Geometría sin guardar o temporal.",
    currentAnalysis ? "El análisis topográfico de esta revisión está disponible."
      : visibleAnalysis?.persistence?.state === "error" || visibleAnalysis?.persistence?.state === "uncertain"
        ? "El resultado topográfico está calculado, pero su guardado requiere atención."
        : "No hay un análisis topográfico vigente.",
    solarCatalog.status === "available"
      ? `${currentSolarSnapshots.length} de ${solarProducts.length} productos solares vigentes están guardados.`
      : "La disponibilidad de los productos solares todavía se está comprobando.",
  ].join(" ");
  const modelUnavailable = visibleAnalysis?.persistence?.modelAvailability
    ? visibleAnalysis.persistence.modelAvailability === "incompatible" || visibleAnalysis.persistence.modelAvailability === "no_valid_data"
    : visibleAnalysis?.mode === "persistent" && visibleAnalysis.persistence?.state !== "saved" && visibleAnalysis.persistence?.state !== "recovered";
  const terrainModelHint = visibleAnalysis && ["submitting", "running", "tracking-error"].includes(visibleAnalysis.state)
    ? "Espera a que termine el análisis para abrir el modelo."
    : "Analiza esta área primero para habilitar el terreno 3D.";

  const selectTab = (tab: SurfaceTab) => {
    setActiveTab(tab);
    if (tab !== "solar") setFocusSolarProductId(null);
  };
  const openSolarProduct = (productId: string) => {
    if (solarIdentity) solarPersistence.controller.returnToCurrent(solarIdentity);
    setFocusSolarProductId(productId);
    setActiveTab("solar");
  };
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    const last = SURFACE_TABS.length - 1;
    const nextIndex = event.key === "ArrowRight" ? (index + 1) % SURFACE_TABS.length
      : event.key === "ArrowLeft" ? (index + last) % SURFACE_TABS.length
        : event.key === "Home" ? 0
          : event.key === "End" ? last : null;
    if (nextIndex === null) return;
    event.preventDefault();
    selectTab(SURFACE_TABS[nextIndex].id);
    tabRefs.current[nextIndex]?.focus();
  };

  const nameInput = (
    <>
      <label className="sr-only" htmlFor="geometry-element-name">{isArea ? "Nombre de la superficie" : "Nombre del elemento"}</label>
      <input
        id="geometry-element-name"
        className="geometry-name-input"
        value={name}
        maxLength={80}
        onChange={(event) => setName(event.target.value)}
        onBlur={rename}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") setName(element.name);
        }}
      />
    </>
  );

  return (
    <section className={`geometry-details${isArea ? " geometry-details--surface" : ""}`} aria-labelledby="geometry-details-title">
      {isArea ? (
        <>
          <div className="geometry-detail-heading-row">
            <Button variant="ghost" size="small" className="geometry-back-button" title="Volver a áreas" aria-label="Volver a áreas" onClick={onBackToList}>
              <ArrowLeft size={15} aria-hidden="true" />
            </Button>
            {nameInput}
            {persistenceActions}
            <InfoTooltip label="Estado de guardado y análisis">{analysisStatusSummary}</InfoTooltip>
            <details className="geometry-detail-menu">
              <summary aria-label={`Más opciones para ${element.name}`} title="Más opciones"><Ellipsis size={17} aria-hidden="true" /></summary>
              <div className="drawn-element-menu-actions">
                <button type="button" className="drawn-element-delete" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onDeleteElement(element.id); }}>
                  <Trash2 size={14} aria-hidden="true" /> Eliminar superficie
                </button>
              </div>
            </details>
          </div>
          <h2 className="sr-only" id="geometry-details-title">Superficie {element.name}</h2>
          <dl className="geometry-metrics-list geometry-metrics-list--surface">
            <div><dt>Superficie</dt><dd>{formatArea(value.area)}</dd></div>
            <div><dt>Perímetro</dt><dd>{formatDistance(value.perimeter)}</dd></div>
          </dl>
          <details className="geometry-metrics-note surface-detail-properties">
            <summary>Detalles geométricos</summary>
            <dl>
              <div><dt>Tipo de geometría</dt><dd>{geometryLabel}</dd></div>
              <div><dt>Vértices</dt><dd>{value.vertices.toLocaleString("es-ES")}</dd></div>
              {value.geometryType === "MultiPolygon" && <div><dt>Polígonos</dt><dd>{value.polygonCount.toLocaleString("es-ES")}</dd></div>}
            </dl>
          </details>
          <div className="surface-detail-actions" role="group" aria-label="Acciones de análisis de la superficie">
            <SurfaceAnalysisAction
              surfaceId={element.id}
              identityKey={solarIdentity?.key ?? ""}
              geometryRevision={element.geometryRevision}
              state={surfaceAnalysisState}
              busy={surfaceAnalysisBusy}
              resultsReady={allCurrentResultsAvailable}
              hasExistingResults={Boolean(currentAnalysis || hasCurrentSolarResult)}
              disabled={!solarEditable || !solarIdentity}
              saveBeforeAnalyze={saveBeforeAnalyze}
              onAnalyze={onAnalyzeSurface}
              onSaveAndAnalyze={onSaveAndAnalyzeSurface}
              onRecalculate={onRecalculateSurface}
              onRetryFailed={onRetryFailedSurfaceAnalysis}
              onCancel={onCancelSurfaceAnalysis}
              compact
            />
            <Button
              variant="outline"
              size="small"
              className="surface-detail-toolbar-button"
              title={!currentAnalysis ? terrainModelHint : undefined}
              disabled={!currentAnalysis || modelUnavailable}
              onClick={(event) => onViewTerrainModel(event.currentTarget)}
            ><Box size={15} aria-hidden="true" /> Terreno 3D</Button>
          </div>
          {currentAnalysis && modelUnavailable && <p className="surface-detail-model-message" role="status">{visibleAnalysis?.persistence?.modelUnavailableReason ?? (visibleAnalysis?.mode === "persistent" ? "El modelo 3D no está disponible para este resultado persistido." : "")}</p>}
          <div
            className="surface-detail-tabs"
            role="tablist"
            aria-label="Secciones de la superficie"
            onKeyDown={(event) => {
              const target = event.target as HTMLButtonElement;
              const index = Number(target.dataset.tabIndex);
              if (Number.isInteger(index)) onTabKeyDown(event, index);
            }}
          >
            {SURFACE_TABS.map((tab, index) => (
              <button
                type="button"
                role="tab"
                id={`surface-tab-${tab.id}`}
                aria-controls={`surface-panel-${tab.id}`}
                aria-selected={activeTab === tab.id}
                tabIndex={activeTab === tab.id ? 0 : -1}
                data-tab-index={index}
                key={tab.id}
                ref={(node) => { tabRefs.current[index] = node; }}
                onClick={() => selectTab(tab.id)}
              >{tab.label}</button>
            ))}
          </div>
          <div className="surface-detail-panels">
            <section role="tabpanel" id="surface-panel-summary" aria-labelledby="surface-tab-summary" hidden={activeTab !== "summary"}>
              <SurfaceAnalysisSummary
                terrain={visibleAnalysis}
                terrainHydration={visibleHydration}
                catalog={solarCatalog}
                identity={solarIdentity}
                analysis={solarAnalysis}
                persistence={solarPersistence}
                persistenceEligible={solarPersistenceEligible}
                geometryChangesPending={solarGeometryChangesPending}
                onOpenTerrainDetails={() => setActiveTab("terrain")}
                onSelectProduct={openSolarProduct}
              />
            </section>
            <section role="tabpanel" id="surface-panel-terrain" aria-labelledby="surface-tab-terrain" hidden={activeTab !== "terrain"}>
              <TerrainAnalysisPanel
                analysis={visibleAnalysis}
                hydration={visibleHydration}
                persistenceContext={analysisPersistenceContext}
                persistenceHint={analysisPersistenceHint}
                batchBusy={batchBusy}
                coordinatorBusy={surfaceAnalysisBusy}
                onAnalyze={onAnalyzeArea}
                onResume={onResumeAnalysis}
                onRetryHydration={onRetryAnalysisHydration}
                onRetryPersistence={onRetryAnalysisPersistence}
              />
            </section>
            <section role="tabpanel" id="surface-panel-solar" aria-labelledby="surface-tab-solar" hidden={activeTab !== "solar"}>
              <SolarProductComparison
                catalog={solarCatalog}
                identity={solarIdentity}
                analysis={solarAnalysis}
                persistence={solarPersistence}
                persistenceEligible={solarPersistenceEligible}
                geometryChangesPending={solarGeometryChangesPending}
                onSelectProduct={openSolarProduct}
              />
              {element.geoJsonGeometry && <SolarAnalysisPanel
                catalog={solarCatalog}
                identity={solarIdentity ?? null}
                geometry={solarGeometry ?? element.geoJsonGeometry}
                analysis={solarAnalysis}
                persistence={solarPersistence}
                persistenceEligible={solarPersistenceEligible}
                persistenceReason={solarPersistenceReason}
                isIdentityCurrent={isSolarIdentityCurrent}
                editable={solarEditable}
                coordinatorBusy={surfaceAnalysisBusy}
                focusProductId={focusSolarProductId}
                geometryChangesPending={solarGeometryChangesPending}
              />}
            </section>
          </div>
        </>
      ) : (
        <>
          <div className="geometry-detail-heading-row">
            <Button variant="ghost" size="small" className="geometry-back-button" title="Volver a áreas" aria-label="Volver a áreas" onClick={onBackToList}>
              <ArrowLeft size={15} aria-hidden="true" />
            </Button>
            {nameInput}
            {persistenceActions}
            <details className="geometry-detail-menu">
              <summary aria-label={`Más opciones para ${element.name}`} title="Más opciones"><Ellipsis size={17} aria-hidden="true" /></summary>
              <div className="drawn-element-menu-actions">
                <button type="button" className="drawn-element-delete" onClick={(event) => { event.currentTarget.closest("details")?.removeAttribute("open"); onDeleteElement(element.id); }}>
                  <Trash2 size={14} aria-hidden="true" /> Eliminar {geometryLabel.toLocaleLowerCase("es-ES")}
                </button>
              </div>
            </details>
          </div>
          <h2 className="sr-only" id="geometry-details-title">{geometryLabel} {element.name}</h2>
          <dl className="geometry-metrics-list">
            {value.kind === "Point" && <>
              <div><dt>Latitud</dt><dd>{formatCoordinate(value.latitude, "N", "S")}</dd></div>
              <div><dt>Longitud</dt><dd>{formatCoordinate(value.longitude, "E", "O")}</dd></div>
            </>}
            {value.kind === "LineString" && <>
              <div><dt>Longitud</dt><dd>{formatDistance(value.length)}</dd></div>
              <div><dt>Vértices</dt><dd>{value.vertices.toLocaleString("es-ES")}</dd></div>
            </>}
          </dl>
          {!previewActionsAvailable && value.kind === "LineString" && element.geoJsonLineString && (
            <p className="geometry-preview-availability">Vuelve a 2D para generar perfiles de elevación.</p>
          )}
          {previewActionsAvailable && value.kind === "LineString" && element.geoJsonLineString && (
            <section className="geometry-profile-action" aria-label="Perfil de elevación">
              <Button variant="outline" size="small" className="geometry-profile-button" onClick={onGenerateProfile} disabled={elevationProfile?.status === "loading"}>
                {elevationProfile?.status === "loading" ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : <Activity size={14} aria-hidden="true" />}
                Perfil de elevación
              </Button>
              {elevationProfile?.status === "loading" && <Button variant="ghost" size="small" onClick={onCancelProfile} aria-label="Detener consulta del perfil"><X size={14} aria-hidden="true" /> Detener</Button>}
              {elevationProfile?.status === "error" && <p className="geometry-profile-message geometry-profile-message--error" role="alert">{elevationProfile.message}</p>}
              {elevationProfile?.status === "cancelled" && <p className="geometry-profile-message">{elevationProfile.message}</p>}
              {elevationProfile?.status === "partial" && elevationProfile.message && <p className="geometry-profile-message">{elevationProfile.message}</p>}
            </section>
          )}
          {profileStats && (
            <section className="geometry-profile-summary" aria-label="Estadísticas del perfil de elevación">
              <header className="geometry-profile-summary__header">
                <h3>Estadísticas</h3>
                <InfoTooltip label="Procedencia y muestreo del perfil">
                  <div className="geometry-profile-method-info">
                    <p>Perfil exploratorio: los valores dependen del muestreo. El píxel nominal no garantiza la resolución nativa del modelo y los huecos sin datos no se interpolan.</p>
                    <p>Fuente: Mapzen Terrain Tiles · Terrarium. Niveles z{profileStats.minimumSourceZoom ?? "—"}–{profileStats.maximumSourceZoom ?? "—"}.</p>
                    <p>{profileStats.minimumPixelGroundDistanceMeters !== null && profileStats.maximumPixelGroundDistanceMeters !== null
                      ? `Resolución nominal de píxel: ${formatDistance(profileStats.minimumPixelGroundDistanceMeters)}–${formatDistance(profileStats.maximumPixelGroundDistanceMeters)}.`
                      : "Resolución nominal de píxel no disponible."} Paso medio: {formatDistance(profileStats.meanSampleSpacingMeters)}; {profileStats.requestedTileCount} peticiones nuevas.</p>
                  </div>
                </InfoTooltip>
              </header>
              <div className="geometry-profile-summary__groups">
                <section>
                  <h4>Elevación</h4>
                  <dl>
                    <div><dt>Inicio · final</dt><dd>{formatElevation(profileStats.initialElevationMeters)} · {formatElevation(profileStats.finalElevationMeters)}</dd></div>
                    <div><dt>Mínima · máxima</dt><dd>{formatElevation(profileStats.minimumElevationMeters)} · {formatElevation(profileStats.maximumElevationMeters)}</dd></div>
                    <div><dt>Media · relieve</dt><dd>{formatElevation(profileStats.meanElevationMeters)} · {formatElevation(profileStats.maximumReliefMeters)}</dd></div>
                  </dl>
                </section>
                <section>
                  <h4>Recorrido</h4>
                  <dl>
                    <div><dt>Longitud</dt><dd>{formatDistance(profileStats.totalDistanceMeters)}</dd></div>
                    <div><dt>Ascenso · descenso</dt><dd>{profileStats.cumulativeAscentMeters === null ? "—" : `+${formatDistance(profileStats.cumulativeAscentMeters)}`} · {profileStats.cumulativeDescentMeters === null ? "—" : `−${formatDistance(profileStats.cumulativeDescentMeters)}`}</dd></div>
                  </dl>
                </section>
                <section>
                  <h4>Cobertura</h4>
                  <dl>
                    <div><dt>Muestras válidas</dt><dd>{profileNumberFormat.format(profileStats.validSampleCount)} / {profileNumberFormat.format(profileStats.totalSampleCount)}</dd></div>
                    <div><dt>Datos disponibles</dt><dd>{profilePercentFormat.format(profileStats.coveragePercent)} %</dd></div>
                  </dl>
                </section>
              </div>
            </section>
          )}
        </>
      )}
    </section>
  );
}
