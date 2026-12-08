import { AlertCircle, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { useSolarAnalysis } from "@/hooks/useSolarAnalysis";
import type { useSolarProducts } from "@/hooks/useSolarProducts";
import type { useSolarAnalysisPersistence } from "@/hooks/useSolarAnalysisPersistence";
import type { AreaAnalysisHydration, AreaAnalysisState } from "@/lib/terrain-analysis";
import { isSolarProductAnalyticallyAvailable, type SolarAnalysisIdentity, type SolarZonalStatistics } from "@/lib/solar-zonal-analysis";
import type { SolarPlane, SolarProduct, SolarSource } from "@/lib/solar-products";

type SolarController = ReturnType<typeof useSolarAnalysis>;
type SolarPersistence = ReturnType<typeof useSolarAnalysisPersistence>;
type SolarCatalog = ReturnType<typeof useSolarProducts>;

type SolarProductComparisonProps = {
  catalog: SolarCatalog;
  identity: SolarAnalysisIdentity | null | undefined;
  analysis: SolarController;
  persistence: SolarPersistence;
  persistenceEligible?: boolean;
  geometryChangesPending?: boolean;
  onSelectProduct: (productId: string) => void;
};

type SolarCell = {
  productId?: string;
  result?: SolarZonalStatistics;
  status: string;
  isError?: boolean;
  isPartial?: boolean;
};

const sources: readonly SolarSource[] = ["ERA5", "SARAH3"];
const planes: readonly { value: SolarPlane; label: string }[] = [
  { value: "horizontal", label: "Horizontal" },
  { value: "optimal_surface_tilt", label: "Óptima" },
];
const valueFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });

function currentProduct(catalog: SolarCatalog, source: SolarSource, plane: SolarPlane): SolarProduct | undefined {
  return catalog.status === "available"
    ? catalog.products.find((product) => product.variable === "global_solar_irradiation"
      && product.source === source && product.plane === plane)
    : undefined;
}

function cellFor({ catalog, identity, analysis, persistence, persistenceEligible = false, geometryChangesPending = false }: SolarProductComparisonProps, source: SolarSource, plane: SolarPlane): SolarCell {
  const savedRevision = identity?.persistentIdentity?.geometryRevision ?? identity?.geometryRevision;
  const product = currentProduct(catalog, source, plane);
  const saved = identity && !geometryChangesPending
    ? persistence.controller.currentProductsFor(identity).find((item) => item.source === source && item.plane === plane
      && item.geometry_revision === savedRevision
      && item.current_geometry_revision === savedRevision
      && item.is_current_revision)
    : undefined;
  const productId = product?.id ?? saved?.product_id;
  const state = identity && productId ? analysis.stateFor(identity, productId) : { status: "idle" as const };
  const saveState = identity && productId ? persistence.controller.stateFor(identity, productId).save : null;

  if (state.status === "completed") {
    const snapshotMatches = Boolean(state.executionFingerprint && saved?.execution_fingerprint === state.executionFingerprint);
    const isPartial = state.result.status === "partial_data";
    const dataLabel = isPartial ? "Cobertura parcial" : state.result.status === "no_data" ? "Sin datos" : "Disponible";
    const saveFailed = saveState?.status === "error" || saveState?.status === "uncertain" || saveState?.status === "conflict";
    const missingFingerprint = persistenceEligible && !state.executionFingerprint;
    const persistenceLabel = saveFailed ? "Error al guardar" : missingFingerprint ? "Huella no válida" : snapshotMatches ? "Guardado" : "Temporal";
    return {
      productId,
      result: state.result,
      status: `${dataLabel} · ${persistenceLabel}`,
      isError: saveFailed || missingFingerprint,
      isPartial,
    };
  }

  if ((state.status === "error" || state.status === "cancelled") && state.previousResult) {
    return {
      productId,
      result: state.previousResult,
      status: `${state.status === "error" ? "Error" : "Cancelado"} · resultado anterior`,
      isError: state.status === "error",
      isPartial: state.previousResult.status === "partial_data",
    };
  }

  if (state.status === "calculating") {
    return { productId, result: saved?.result, status: saved ? "Calculando · guardado previo" : "Calculando" };
  }

  if (saved) {
    const dataLabel = saved.result.status === "partial_data" ? "Cobertura parcial"
      : saved.result.status === "no_data" ? "Sin datos" : "Disponible";
    return {
      productId,
      result: saved.result,
      status: `${dataLabel} · Guardado`,
      isPartial: saved.result.status === "partial_data",
    };
  }

  if (identity?.persistentIdentity && !geometryChangesPending) {
    const hydration = persistence.controller.stateFor(identity, productId ?? "").hydration;
    if (hydration.status === "loading" || hydration.status === "idle") return { productId, status: "Recuperando" };
    if (hydration.status === "error") return { productId, status: "Error al recuperar", isError: true };
  }

  if (state.status === "error") return { productId, status: "Error", isError: true };
  if (state.status === "cancelled") return { productId, status: "Cancelado" };
  if (saveState?.status === "error" || saveState?.status === "uncertain" || saveState?.status === "conflict") {
    return { productId, status: "Error al guardar", isError: true };
  }
  if (catalog.status === "loading") return { productId, status: "Pendiente" };
  if (catalog.status !== "available") return { productId, status: "Error de catálogo", isError: true };
  if (!product || !product.analytical_eligible || !isSolarProductAnalyticallyAvailable(product)) {
    return { productId, status: "No disponible" };
  }
  return { productId, status: "Pendiente" };
}

function SolarValue({ cell, productLabel, onSelect }: { cell: SolarCell; productLabel: string; onSelect: () => void }) {
  const hasValue = cell.result?.status !== "no_data" && cell.result?.statistics.weighted_mean !== null
    && cell.result?.statistics.weighted_mean !== undefined;
  const value = hasValue ? valueFormat.format(cell.result!.statistics.weighted_mean!) : cell.result?.status === "no_data" ? "Sin datos" : "—";
  return (
    <button
      type="button"
      className={`surface-solar-comparison__cell${cell.isError ? " is-error" : ""}${cell.isPartial ? " is-partial" : ""}`}
      aria-label={`${productLabel}: ${value}; ${cell.status}. Abrir detalle.`}
      disabled={!cell.productId}
      onClick={onSelect}
    >
      <strong>{value}</strong>
      <span>{cell.status}</span>
      {cell.productId && <ChevronRight size={12} aria-hidden="true" />}
    </button>
  );
}

export function SolarProductComparison({ catalog, identity, analysis, persistence, persistenceEligible, geometryChangesPending, onSelectProduct }: SolarProductComparisonProps) {
  const props = { catalog, identity, analysis, persistence, persistenceEligible, geometryChangesPending, onSelectProduct };
  const savedRevision = identity?.persistentIdentity?.geometryRevision ?? identity?.geometryRevision;
  const hasSaved = Boolean(identity && !props.geometryChangesPending
    && persistence.controller.currentProductsFor(identity).some((item) => item.geometry_revision === savedRevision
      && item.current_geometry_revision === savedRevision && item.is_current_revision));
  const catalogError = catalog.status !== "available" && catalog.status !== "loading";
  return (
    <section className="surface-summary-section" aria-labelledby="surface-solar-summary-title">
      <div className="surface-summary-heading">
        <h3 id="surface-solar-summary-title">Irradiación solar</h3>
        <span>kWh/m²/año</span>
      </div>
      {catalogError && !hasSaved && (
        <div className="analysis-notice analysis-notice--warning" role="status">
          <AlertCircle size={14} aria-hidden="true" /><span>{catalog.message}</span>
        </div>
      )}
      {catalog.status === "loading" && !hasSaved && <p className="area-analysis-message" role="status">Recuperando el catálogo PVGIS…</p>}
      <div className="surface-solar-comparison-wrap">
        <table className="surface-solar-comparison">
          <thead><tr><th scope="col">Fuente</th>{planes.map((plane) => <th scope="col" key={plane.value}>{plane.label}</th>)}</tr></thead>
          <tbody>{sources.map((source) => (
            <tr key={source}>
              <th scope="row">{source}</th>
              {planes.map(({ value: plane, label }) => {
                const cell = cellFor(props, source, plane);
                const productLabel = `PVGIS ${source} ${label.toLowerCase()}`;
                return <td key={plane}><SolarValue cell={cell} productLabel={productLabel} onSelect={() => cell.productId && onSelectProduct(cell.productId)} /></td>;
              })}
            </tr>
          ))}</tbody>
        </table>
      </div>
    </section>
  );
}

type SurfaceAnalysisSummaryProps = SolarProductComparisonProps & {
  terrain?: AreaAnalysisState;
  terrainHydration?: AreaAnalysisHydration;
  onOpenTerrainDetails: () => void;
};

export function SurfaceAnalysisSummary({ terrain, terrainHydration, onOpenTerrainDetails, ...solarProps }: SurfaceAnalysisSummaryProps) {
  const result = terrain?.state === "completed" ? terrain.result : undefined;
  const terrainVariables = result ? [result.result.elevation, result.result.slope, result.result.aspect] : [];
  const noTerrainData = terrainVariables.length > 0 && terrainVariables.every((variable) => variable.status === "no_data");
  const partialTerrainData = terrainVariables.some((variable) => variable.status === "no_data"
    || variable.quality.valid_coverage_percent < 100);
  const persistenceLabel = terrain?.persistence?.state === "saved" ? "Guardado"
    : terrain?.persistence?.state === "recovered" ? "Recuperado"
      : terrain?.persistence?.state === "saving" ? "Guardando"
        : terrain?.persistence?.state === "pending" ? "Pendiente de guardar"
          : terrain?.persistence?.state === "error" ? "Error de guardado"
            : terrain?.persistence?.state === "uncertain" ? "Guardado sin confirmar"
              : terrain?.mode === "temporary" ? "Temporal" : null;
  const terrainPersistenceError = terrain?.persistence?.state === "error" || terrain?.persistence?.state === "uncertain"
    ? terrain.persistence.errorMessage ?? terrain.message : null;
  const elevationMean = result?.result.elevation.statistics?.mean;
  const slopeMean = result?.result.slope.statistics?.mean;
  const relief = result?.result.elevation.statistics?.maximum_relief_m ?? result?.result.elevation.statistics?.range;
  const number = (value: number | null | undefined) => value === null || value === undefined || !Number.isFinite(value)
    ? "Sin datos" : valueFormat.format(value);
  return (
    <div className="surface-summary">
      <section className="surface-summary-section" aria-labelledby="surface-terrain-summary-title">
        <div className="surface-summary-heading">
          <h3 id="surface-terrain-summary-title">Terreno</h3>
          <div className="surface-summary-statuses" aria-label="Estado del análisis topográfico">
            {noTerrainData && <span className="surface-summary-status surface-summary-status--warning">Sin datos</span>}
            {!noTerrainData && partialTerrainData && <span className="surface-summary-status surface-summary-status--warning">Cobertura parcial</span>}
            {persistenceLabel && <span className={`surface-summary-status${terrainPersistenceError ? " surface-summary-status--error" : ""}`}>{persistenceLabel}</span>}
            {!result && terrain?.state === "error" && <span className="surface-summary-status surface-summary-status--error">Error</span>}
          </div>
        </div>
        {result ? (
          <div className="surface-terrain-summary-metrics">
            <article><span>Elevación media</span><strong>{number(elevationMean)}{elevationMean != null ? " m" : ""}</strong></article>
            <article><span>Pendiente media</span><strong>{number(slopeMean)}{slopeMean != null ? " %" : ""}</strong></article>
            {relief !== undefined && <article><span>Desnivel máximo</span><strong>{number(relief)}{relief != null ? " m" : ""}</strong></article>}
          </div>
        ) : terrainHydration?.state === "loading" ? (
          <p className="area-analysis-message" role="status">Recuperando el análisis topográfico…</p>
        ) : terrainHydration?.state === "error" ? (
          <div className="analysis-notice analysis-notice--warning" role="status"><AlertCircle size={14} aria-hidden="true" /><span>{terrainHydration.message ?? "No se pudo recuperar el resultado del terreno."}</span></div>
        ) : terrain?.state === "error" ? (
          <div className="analysis-notice analysis-notice--warning" role="status"><AlertCircle size={14} aria-hidden="true" /><span>{terrain.message}</span></div>
        ) : <p className="area-analysis-message">Sin análisis topográfico para esta revisión.</p>}
        {result && terrainPersistenceError && <div className="surface-summary-persistence-error" role="status">
          <span>{terrainPersistenceError}</span>
        </div>}
        <Button variant="ghost" size="small" className="surface-summary-terrain-link" onClick={onOpenTerrainDetails}>
          {terrainPersistenceError ? "Revisar guardado" : "Ver detalles del terreno"}
        </Button>
      </section>
      <SolarProductComparison {...solarProps} />
    </div>
  );
}
