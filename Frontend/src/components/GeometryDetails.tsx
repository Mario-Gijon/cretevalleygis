import { useEffect, useState } from "react";
import { Activity, ArrowLeft, Box, LoaderCircle, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { SelectedElementInfo } from "@/hooks/useDrawingTools";
import type { ElevationProfileState } from "@/hooks/useElevationProfiles";
import type { BufferInputGeometry, GeometryBufferState } from "@/hooks/useGeometryBuffer";
import { GeometryBufferControl } from "@/components/GeometryBufferControl";
import type { BufferDirection } from "@/lib/geometry-buffer-state";
import { TerrainAnalysisPanel } from "@/components/TerrainAnalysisPanel";
import { SolarAnalysisPanel } from "@/components/SolarAnalysisPanel";
import { SurfaceAnalysisAction } from "@/components/SurfaceAnalysisAction";
import type { useSolarAnalysis } from "@/hooks/useSolarAnalysis";
import type { useSolarProducts } from "@/hooks/useSolarProducts";
import type { SolarAnalysisIdentity } from "@/lib/solar-zonal-analysis";
import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import type { useSolarAnalysisPersistence } from "@/hooks/useSolarAnalysisPersistence";
import type { AreaAnalysisHydration, AreaAnalysisState } from "@/lib/terrain-analysis";
import type { SurfaceAnalysisProgress } from "@/lib/surface-analysis-coordinator";
import { formatArea, formatCoordinate, formatDistance } from "@/lib/geometry-metrics";
import type { ReactNode } from "react";

type GeometryDetailsProps = {
  element: SelectedElementInfo;
  analysis?: AreaAnalysisState;
  analysisHydration?: AreaAnalysisHydration;
  analysisPersistenceContext?: { projectId: string; geometryId: string; geometryRevision: number } | null;
  analysisPersistenceHint?: string;
  solarCatalog: ReturnType<typeof useSolarProducts>;
  solarIdentity?: SolarAnalysisIdentity | null;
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
  bufferState?: GeometryBufferState | null;
  bufferGeometry?: BufferInputGeometry;
  sourceAreaSquareMeters?: number;
  previewActionsAvailable?: boolean;
  onBackToList: () => void;
  onAnalyzeArea: () => void;
  onAnalyzeSurface: () => void;
  onRecalculateSurface: () => void;
  onRetryFailedSurfaceAnalysis: () => void;
  onCancelSurfaceAnalysis: () => void;
  onResumeAnalysis: () => void;
  onRetryAnalysisHydration?: () => void;
  onRetryAnalysisPersistence?: (action: "retry" | "check") => void;
  onViewTerrainModel: (trigger: HTMLButtonElement) => void;
  onRename: (id: string, name: string) => void;
  onGenerateProfile: () => void;
  onCancelProfile: () => void;
  onGenerateBuffer: (direction: BufferDirection, distanceMeters: number) => void;
  onConfirmBuffer: (name: string, direction: BufferDirection, distanceMeters: number) => void;
  onCancelBuffer: () => void;
  persistenceActions?: ReactNode;
};

export function GeometryDetails({ element, analysis, analysisHydration, analysisPersistenceContext, analysisPersistenceHint, solarCatalog, solarIdentity, solarGeometry, solarAnalysis, solarPersistence, solarPersistenceEligible, solarPersistenceReason, isSolarIdentityCurrent, solarEditable = true, batchBusy = false, surfaceAnalysisState = null, surfaceAnalysisBusy = false, elevationProfile, bufferState, bufferGeometry, sourceAreaSquareMeters, previewActionsAvailable = true, onBackToList, onAnalyzeArea, onAnalyzeSurface, onRecalculateSurface, onRetryFailedSurfaceAnalysis, onCancelSurfaceAnalysis, onResumeAnalysis, onRetryAnalysisHydration, onRetryAnalysisPersistence, onViewTerrainModel, onRename, onGenerateProfile, onCancelProfile, onGenerateBuffer, onConfirmBuffer, onCancelBuffer, persistenceActions }: GeometryDetailsProps) {
  const [name, setName] = useState(element?.name ?? "");

  useEffect(() => setName(element?.name ?? ""), [element?.id, element?.name]);

  if (!element) return null;

  const rename = () => onRename(element.id, name);
  const value = element.geometry;
  const geometryLabel = value.kind === "Point"
    ? "Punto"
    : value.kind === "LineString"
      ? "Línea"
      : element.geometryType === "MultiPolygon"
        ? `Área compuesta · ${value.polygonCount} polígonos`
        : "Área";
  const currentAnalysis = analysis?.geometryRevision === element.geometryRevision
    && analysis.state === "completed"
    && Boolean(analysis.analysisId && analysis.result?.analysis_id === analysis.analysisId);
  const hasCurrentSolarResult = Boolean(solarIdentity && (
    solarPersistence.controller.currentProductsFor(solarIdentity).length > 0
    || (solarCatalog.status === "available" && solarCatalog.products.some((product) => {
      if (product.variable !== "global_solar_irradiation" || !product.analytical_eligible) return false;
      const state = solarAnalysis.stateFor(solarIdentity, product.id);
      return state.status === "completed"
        || ((state.status === "error" || state.status === "cancelled") && Boolean(state.previousResult));
    }))
  ));
  const modelUnavailable = analysis?.persistence?.modelAvailability
    ? analysis.persistence.modelAvailability === "incompatible" || analysis.persistence.modelAvailability === "no_valid_data"
    : analysis?.mode === "persistent" && analysis.persistence?.state !== "saved" && analysis.persistence?.state !== "recovered";
  const terrainModelHint = analysis?.geometryRevision === element.geometryRevision && ["submitting", "running", "tracking-error"].includes(analysis.state)
    ? "Espera a que termine el análisis para abrir el modelo."
    : "Analiza esta área primero para habilitar el terreno 3D.";

  return (
    <section className="geometry-details" aria-labelledby="geometry-details-title">
      <div className="geometry-details-heading">
        <Button variant="ghost" size="small" className="geometry-back-button" onClick={onBackToList}>
          <ArrowLeft size={15} aria-hidden="true" /> Volver a áreas
        </Button>
        <span className="geometry-type-badge">{geometryLabel}</span>
      </div>
      <h2 className="eyebrow" id="geometry-details-title">PROPIEDADES DEL ELEMENTO</h2>
      <label className="sr-only" htmlFor="geometry-element-name">Nombre del elemento</label>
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
      {persistenceActions}

      <dl className="geometry-metrics-list">
        {value.kind === "Point" && (
          <>
            <div><dt>Latitud</dt><dd>{formatCoordinate(value.latitude, "N", "S")}</dd></div>
            <div><dt>Longitud</dt><dd>{formatCoordinate(value.longitude, "E", "O")}</dd></div>
          </>
        )}
        {value.kind === "LineString" && (
          <>
            <div><dt>Longitud</dt><dd>{formatDistance(value.length)}</dd></div>
            <div><dt>Vértices</dt><dd>{value.vertices}</dd></div>
          </>
        )}
        {value.kind === "Area" && (
          <>
            <div><dt>Superficie</dt><dd>{formatArea(value.area)}</dd></div>
            <div><dt>Perímetro</dt><dd>{formatDistance(value.perimeter)}</dd></div>
            <div><dt>Vértices</dt><dd>{value.vertices}</dd></div>
            {value.geometryType === "MultiPolygon" && <div><dt>Polígonos</dt><dd>{value.polygonCount}</dd></div>}
          </>
        )}
      </dl>
      {value.kind === "Area" && (
        <SurfaceAnalysisAction
          surfaceId={element.id}
          geometryRevision={element.geometryRevision}
          state={surfaceAnalysisState}
          busy={surfaceAnalysisBusy}
          hasExistingResults={Boolean(currentAnalysis || hasCurrentSolarResult)}
          disabled={!solarEditable}
          onAnalyze={onAnalyzeSurface}
          onRecalculate={onRecalculateSurface}
          onRetryFailed={onRetryFailedSurfaceAnalysis}
          onCancel={onCancelSurfaceAnalysis}
        />
      )}
      {!previewActionsAvailable && (bufferGeometry || (value.kind === "LineString" && element.geoJsonLineString)) && (
        <p className="geometry-preview-availability">Vuelve a 2D para previsualizar buffers y perfiles.</p>
      )}
      {previewActionsAvailable && bufferGeometry && (
        <GeometryBufferControl
          key={`${element.id}-${element.geometryRevision}`}
          sourceName={element.name}
          sourceGeometryType={element.geometryType}
          sourceAreaSquareMeters={sourceAreaSquareMeters}
          state={bufferState}
          onGenerate={onGenerateBuffer}
          onConfirm={onConfirmBuffer}
          onCancel={onCancelBuffer}
        />
      )}
      {value.kind === "Area" && element.geoJsonGeometry && (
        <section className="geometry-terrain-3d-action" aria-label="Modelo de terreno tridimensional">
          <Button
            variant="outline"
            size="small"
              disabled={!currentAnalysis || modelUnavailable}
            onClick={(event) => onViewTerrainModel(event.currentTarget)}
          >
            <Box size={15} aria-hidden="true" /> Ver terreno en 3D
          </Button>
          {!currentAnalysis && <p>{terrainModelHint}</p>}
          {currentAnalysis && modelUnavailable && <p>{analysis?.persistence?.modelUnavailableReason ?? (analysis?.mode === "persistent" ? "El modelo 3D no está disponible para este resultado persistido." : "")}</p>}
        </section>
      )}
      {previewActionsAvailable && value.kind === "LineString" && element.geoJsonLineString && (
        <section className="geometry-profile-action" aria-label="Perfil de elevación">
          <Button
            variant="outline"
            size="small"
            onClick={onGenerateProfile}
            disabled={elevationProfile?.status === "loading"}
          >
            {elevationProfile?.status === "loading"
              ? <LoaderCircle size={14} className="spinner" aria-hidden="true" />
              : <Activity size={14} aria-hidden="true" />}
            {elevationProfile?.result
              ? elevationProfile.status === "partial" ? "Ver perfil parcial" : "Ver perfil de elevación"
              : elevationProfile?.status === "loading" ? "Generando perfil…" : "Generar perfil de elevación"}
          </Button>
          {elevationProfile?.status === "loading" && (
            <Button variant="ghost" size="small" onClick={onCancelProfile} aria-label="Detener consulta del perfil">
              <X size={14} aria-hidden="true" /> Detener
            </Button>
          )}
          {elevationProfile?.status === "error" && <p className="geometry-profile-message geometry-profile-message--error" role="alert">{elevationProfile.message}</p>}
          {elevationProfile?.status === "cancelled" && <p className="geometry-profile-message">{elevationProfile.message}</p>}
          {elevationProfile?.status === "partial" && !elevationProfile.result && <p className="geometry-profile-message">{elevationProfile.message}</p>}
        </section>
      )}
      {value.kind === "Area" && element.geoJsonGeometry && (
        <SolarAnalysisPanel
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
        />
      )}
      {value.kind === "Area" && element.geoJsonGeometry && (
        <TerrainAnalysisPanel
          analysis={analysis?.geometryRevision === element.geometryRevision ? analysis : analysis ? {
            geometryRevision: element.geometryRevision,
            state: "idle",
            message: "La geometría ha cambiado. Analiza de nuevo esta área para actualizar sus resultados.",
          } : undefined}
          hydration={analysisHydration?.geometryRevision === element.geometryRevision ? analysisHydration : undefined}
          persistenceContext={analysisPersistenceContext}
          persistenceHint={analysisPersistenceHint}
          batchBusy={batchBusy}
          coordinatorBusy={surfaceAnalysisBusy}
          onAnalyze={onAnalyzeArea}
          onResume={onResumeAnalysis}
          onRetryHydration={onRetryAnalysisHydration}
          onRetryPersistence={onRetryAnalysisPersistence}
        />
      )}
    </section>
  );
}
