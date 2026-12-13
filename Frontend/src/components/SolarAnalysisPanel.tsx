import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, ChevronDown, CircleHelp, Clock3, LoaderCircle, Play, RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { InfoTooltip } from "@/components/InfoTooltip";
import type { useSolarAnalysis } from "@/hooks/useSolarAnalysis";
import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import { formatArea } from "@/lib/geometry-metrics";
import { validateGeoJSONGeometry } from "@/lib/projects-api";
import {
  isSolarProductAnalyticallyAvailable,
  type SolarAnalysisIdentity,
  type SolarZonalStatistics,
} from "@/lib/solar-zonal-analysis";
import type { SolarCatalogState, SolarProduct } from "@/lib/solar-products";
import type { useSolarAnalysisPersistence } from "@/hooks/useSolarAnalysisPersistence";
import { solarProductSelectionFallback, type SolarAnalysisSummary } from "@/lib/solar-analysis-persistence";

type SolarCatalog = SolarCatalogState & { refresh: () => void };
type SolarAnalysisController = ReturnType<typeof useSolarAnalysis>;

type SolarAnalysisPanelProps = {
  catalog: SolarCatalog;
  identity: SolarAnalysisIdentity | null;
  geometry?: GeoJSONSurfaceGeometry;
  analysis: SolarAnalysisController;
  persistence: ReturnType<typeof useSolarAnalysisPersistence>;
  persistenceEligible: boolean;
  persistenceReason?: string;
  isIdentityCurrent: (identity: SolarAnalysisIdentity, requireEligible?: boolean) => boolean;
  editable: boolean;
  coordinatorBusy?: boolean;
  focusProductId?: string | null;
  geometryChangesPending?: boolean;
};

const numberFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
const deviationFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });
const percentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });

function formatNumber(value: number | null, formatter = numberFormat): string {
  return value === null || !Number.isFinite(value) ? "Sin datos" : formatter.format(value);
}

function formatPercent(value: number): string {
  return percentFormat.format(value) + " %";
}

function planeLabel(product: SolarProduct): string {
  return product.plane === "horizontal" ? "horizontal" : "inclinación óptima";
}

function productLabel(product: SolarProduct): string {
  return product.source + " · " + planeLabel(product);
}

function isValidSurface(geometry: GeoJSONSurfaceGeometry | undefined): geometry is GeoJSONSurfaceGeometry {
  if (!geometry) return false;
  try {
    const checked = validateGeoJSONGeometry(geometry);
    return checked.type === "Polygon" || checked.type === "MultiPolygon";
  } catch {
    return false;
  }
}

function coveragePercent(result: SolarZonalStatistics): number {
  return Math.max(0, Math.min(100, result.coverage.valid_surface_percent));
}

function SolarCoverage({ result }: { result: SolarZonalStatistics }) {
  const percentage = coveragePercent(result);
  const validCellCount = result.quality.valid_cell_count;
  const validCellLabel = validCellCount === 1 ? "celda válida" : "celdas válidas";
  return (
    <div className="solar-analysis-coverage">
      <div className="solar-analysis-coverage__heading">
        <span className="solar-analysis-coverage__label">
          <span>Cobertura efectiva · {validCellCount.toLocaleString("es-ES")} {validCellLabel}</span>
          {validCellCount === 1 && <InfoTooltip label="Información sobre la representatividad de una celda solar">
            La superficie con datos válidos está representada por una única celda solar. El resultado permite estimar la irradiación media de esa superficie, pero no distinguir pequeñas variaciones dentro del terreno.
          </InfoTooltip>}
        </span>
        <strong>{formatPercent(percentage)}</strong>
      </div>
      <div className="solar-analysis-coverage__track" role="img" aria-label={"Cobertura efectiva: " + formatPercent(percentage)}>
        <i style={{ width: percentage + "%" }} />
      </div>
      <dl className="analysis-stat-grid solar-analysis-area-grid">
        <div><dt>Superficie analizada</dt><dd>{formatArea(result.coverage.total_geometry_area_m2)}</dd></div>
        <div><dt>Con datos válidos</dt><dd>{formatArea(result.coverage.valid_surface_area_m2)}</dd></div>
        <div><dt>NoData dentro del ráster</dt><dd>{formatArea(result.coverage.nodata_area_m2)}</dd></div>
        <div><dt>Fuera de la extensión</dt><dd>{formatArea(result.coverage.outside_raster_area_m2)}</dd></div>
      </dl>
    </div>
  );
}

function SolarResults({ result }: { result: SolarZonalStatistics }) {
  const unit = "kWh/m²/año";
  const representative = result.representativeness.state;
  const cellDimensions = result.representativeness.approximate_cell_dimensions_at_intersection_centroid_m;
  const [detailsOpen, setDetailsOpen] = useState(false);
  const detailsDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = detailsDialog.current;
    if (!dialog) return;
    if (detailsOpen && !dialog.open) dialog.showModal();
    else if (!detailsOpen && dialog.open) dialog.close();
  }, [detailsOpen]);
  return (
    <div className="analysis-result solar-analysis-result">
      {result.status === "partial_data" && (
        <div className="analysis-notice analysis-notice--warning" role="status">
          <AlertCircle size={15} aria-hidden="true" />
          <span>Las estadísticas corresponden únicamente a la superficie con datos válidos.</span>
        </div>
      )}
      {result.status === "no_data" && (
        <div className="analysis-notice analysis-notice--muted" role="status">
          <CircleHelp size={15} aria-hidden="true" />
          <span>No se encontraron datos solares válidos para esta geometría y producto. Puedes elegir otra fuente o plano de forma explícita.</span>
        </div>
      )}
      {representative === "multiple_cells" && (
        <p className="area-analysis-hint">El resultado incluye varias celdas nativas; su tamaño no garantiza detalle suficiente para evaluar una instalación real.</p>
      )}
      {result.status !== "no_data" && (
        <div className="analysis-primary-metrics solar-analysis-primary-metrics">
          <article className="analysis-primary-metric">
            <span>Irradiación media anual ponderada</span>
            <strong>{formatNumber(result.statistics.weighted_mean)} <small>{unit}</small></strong>
          </article>
          <article className="analysis-primary-metric">
            <span>Desviación estándar ponderada</span>
            <strong>{formatNumber(result.statistics.population_weighted_standard_deviation, deviationFormat)} <small>{unit}</small></strong>
          </article>
          <article className="analysis-primary-metric">
            <span>Mínimo</span>
            <strong>{formatNumber(result.statistics.minimum)} <small>{unit}</small></strong>
          </article>
          <article className="analysis-primary-metric">
            <span>Máximo</span>
            <strong>{formatNumber(result.statistics.maximum)} <small>{unit}</small></strong>
          </article>
        </div>
      )}
      <SolarCoverage result={result} />

      <Button variant="ghost" size="small" className="analysis-details-trigger" onClick={() => setDetailsOpen(true)}>
        <CircleHelp size={14} aria-hidden="true" /> Información del análisis
      </Button>
      <dialog ref={detailsDialog} className="analysis-detail-dialog" aria-labelledby="solar-analysis-details-title" onClose={() => setDetailsOpen(false)}>
        <div className="analysis-detail-dialog__shell">
          <header className="analysis-detail-dialog__header">
            <div><span className="project-manager-eyebrow">PVGIS</span><h2 id="solar-analysis-details-title">Información del análisis solar</h2></div>
            <Button variant="ghost" size="small" aria-label="Cerrar información del análisis" onClick={() => setDetailsOpen(false)}><X size={16} aria-hidden="true" /></Button>
          </header>
          <div className="analysis-detail-dialog__content">
            <h3>Fuente y resultado</h3>
            <dl className="analysis-data-list solar-analysis-data-list">
              <div><dt>Proveedor</dt><dd>{result.product.provider} · PVGIS</dd></div>
              <div><dt>Producto</dt><dd>{result.product.source} · Irradiación solar global · {result.product.plane === "horizontal" ? "horizontal" : "inclinación óptima"}</dd></div>
              <div><dt>Periodo</dt><dd>{result.product.period}</dd></div>
              <div><dt>Unidad de origen</dt><dd>{result.product.unit}</dd></div>
              <div><dt>Resolución publicada</dt><dd>{result.representativeness.native_grid_resolution_degrees}°{cellDimensions ? ` · celda de unos ${numberFormat.format(cellDimensions.east_west_m)} × ${numberFormat.format(cellDimensions.north_south_m)} m` : ""}</dd></div>
              <div><dt>Método</dt><dd>La irradiación media y su variación se ponderan según la superficie que representa cada celda válida.</dd></div>
              <div><dt>Licencia</dt><dd>{result.product.license}</dd></div>
              <div><dt>Créditos</dt><dd>{result.product.attribution}</dd></div>
              <div><dt>Fuente oficial</dt><dd><a href={result.product.provenance_url} target="_blank" rel="noreferrer">Consultar procedencia</a></dd></div>
            </dl>
            <details className="analysis-results-section analysis-detail-dialog__advanced">
              <summary><span>Datos técnicos y verificación</span><ChevronDown size={14} aria-hidden="true" /></summary>
              <dl className="analysis-data-list solar-analysis-data-list">
                <div><dt>Versión PVGIS</dt><dd>{result.product.provider_version}</dd></div>
                <div><dt>Edición del conjunto</dt><dd>{result.product.dataset_release}</dd></div>
                <div><dt>Definición del producto</dt><dd>{result.product.variable} · {result.product.plane}</dd></div>
                <div><dt>Ponderación</dt><dd>{result.method.weighting}</dd></div>
                <div><dt>Método de áreas</dt><dd>{result.method.area}</dd></div>
                <div><dt>Lectura ráster</dt><dd>{result.method.raster_read}</dd></div>
                <div><dt>Reconciliación de áreas</dt><dd>{result.method.area_reconciliation_tolerance.formula}</dd></div>
                <div><dt>Versión del algoritmo</dt><dd>{result.algorithm_version}</dd></div>
                <div><dt>Celdas válidas</dt><dd>{result.quality.valid_cell_count.toLocaleString("es-ES")}</dd></div>
                <div><dt>Celdas candidatas</dt><dd>{result.quality.candidate_cell_count.toLocaleString("es-ES")}</dd></div>
                <div><dt>Varianza ponderada poblacional</dt><dd>{formatNumber(result.statistics.population_weighted_variance)} {result.product.unit}²</dd></div>
                <div><dt>Archivo de origen</dt><dd>{result.source_file_identity.filename} · SHA-256 {result.source_file_identity.sha256}</dd></div>
                <div><dt>Manifiesto</dt><dd>SHA-256 {result.source_file_identity.catalog_manifest_sha256}</dd></div>
                <div><dt>Verificación</dt><dd>{result.source_file_identity.verification}</dd></div>
                {result.product.assumptions.length > 0 && <div className="analysis-warnings"><dt>Supuestos</dt>{result.product.assumptions.map((item) => <dd key={item}>{item}</dd>)}</div>}
                {result.warnings.length > 0 && <div className="analysis-warnings"><dt>Advertencias</dt>{result.warnings.map((item) => <dd key={item}>{item}</dd>)}</div>}
              </dl>
            </details>
          </div>
        </div>
      </dialog>
    </div>
  );
}

export function SolarAnalysisPanel({ catalog, identity, geometry, analysis, persistence, persistenceEligible, persistenceReason, isIdentityCurrent, editable, coordinatorBusy = false, focusProductId, geometryChangesPending = false }: SolarAnalysisPanelProps) {
  const irradiationProducts = catalog.status === "available"
    ? catalog.products.filter((product) => product.variable === "global_solar_irradiation")
    : [];
  const availableProducts = irradiationProducts.filter(isSolarProductAnalyticallyAvailable);
  const initialProductId = availableProducts[0]?.id ?? irradiationProducts[0]?.id ?? "";
  const [selectedProductId, setSelectedProductId] = useState(initialProductId);
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyDialog = useRef<HTMLDialogElement>(null);
  const [historyScope, setHistoryScope] = useState<"all" | "current">("all");
  const [historyProductFilter, setHistoryProductFilter] = useState("");
  const [historyRevisionFilter, setHistoryRevisionFilter] = useState("");
  const persistenceVersion = persistence.controller.getSnapshot();
  useEffect(() => {
    const dialog = historyDialog.current;
    if (!dialog) return;
    if (historyOpen && !dialog.open) dialog.showModal();
    else if (!historyOpen && dialog.open) dialog.close();
  }, [historyOpen]);
  useEffect(() => {
    if (!focusProductId) return;
    setSelectedProductId(focusProductId);
  }, [focusProductId]);
  useEffect(() => {
    if (selectedProductId) return;
    const recoveredProductIds = identity
      ? persistence.controller.currentProductsFor(identity).map((item) => item.product_id)
      : [];
    const fallback = solarProductSelectionFallback(initialProductId, recoveredProductIds);
    if (fallback) setSelectedProductId(fallback);
  }, [identity, initialProductId, persistence.controller, persistenceVersion, selectedProductId]);
  useEffect(() => {
    if (identity && persistence.stateFor(identity, selectedProductId).selectedHistoryId) return;
    const savedProducts = identity ? persistence.controller.currentProductsFor(identity) : [];
    const historyProducts = identity ? persistence.stateFor(identity, selectedProductId).history.page?.items ?? [] : [];
    const known = irradiationProducts.some((item) => item.id === selectedProductId)
      || savedProducts.some((item) => item.product_id === selectedProductId)
      || historyProducts.some((item) => item.product_id === selectedProductId);
    if (!known && initialProductId) setSelectedProductId(initialProductId);
  }, [initialProductId, irradiationProducts, identity, persistence.controller, persistenceVersion, selectedProductId]);

  useEffect(() => {
    if (!identity?.persistentIdentity || !persistenceEligible || !editable) return;
    void persistence.controller.hydrate(identity, () => isIdentityCurrent(identity, false));
  }, [identity, identity?.key, persistenceEligible, editable, persistence.controller, isIdentityCurrent]);

  const product = irradiationProducts.find((item) => item.id === selectedProductId) ?? null;
  const productAvailable = Boolean(product && isSolarProductAnalyticallyAvailable(product));
  const state = identity && product ? analysis.stateFor(identity, product.id) : { status: "idle" as const };
  const persistenceState = identity && selectedProductId ? persistence.stateFor(identity, selectedProductId) : null;
  const storedRevision = identity?.persistentIdentity?.geometryRevision ?? identity?.geometryRevision;
  const storedProducts = identity && !geometryChangesPending
    ? persistence.controller.currentProductsFor(identity).filter((item) => item.geometry_revision === storedRevision
      && item.current_geometry_revision === storedRevision && item.is_current_revision)
    : [];
  const savedForProduct = storedProducts.find((item) => item.product_id === selectedProductId) ?? null;
  const historical = persistenceState?.historicalDetail.status === "loaded" ? persistenceState.historicalDetail.detail ?? null : null;
  useEffect(() => {
    if (historical && selectedProductId !== historical.product_id) setSelectedProductId(historical.product_id);
  }, [historical, selectedProductId]);
  const displayResult = historical?.result
    ?? (state.status === "completed" ? state.result
      : state.status === "error" || state.status === "cancelled" ? state.previousResult ?? savedForProduct?.result ?? null
        : savedForProduct?.result ?? null);
  const activeRequest = analysis.activeRequest;
  const requestForCurrent = Boolean(identity && product && activeRequest
    && activeRequest.surfaceId === identity.surfaceId && activeRequest.identityKey === identity.key
    && activeRequest.productId === product.id);
  const otherRequestActive = Boolean(activeRequest && !requestForCurrent);
  const geometryValid = useMemo(() => isValidSurface(geometry), [geometry]);
  const canAnalyze = Boolean(editable && !coordinatorBusy && identity && geometryValid && product && productAvailable
    && catalog.status === "available" && !activeRequest && state.status !== "calculating");

  const loadHistory = useCallback((offset = 0) => {
    if (!identity || !isIdentityCurrent(identity, false)) return;
    const revision = Number(historyRevisionFilter);
    const filters = {
      limit: 20,
      offset,
      ...(historyScope === "current" ? { currentOnly: true } : {}),
      ...(historyProductFilter ? { productId: historyProductFilter } : {}),
      ...(Number.isSafeInteger(revision) && revision >= 1 ? { geometryRevision: revision } : {}),
    };
    void persistence.controller.loadHistory(identity, filters, () => isIdentityCurrent(identity, false));
  }, [identity, historyScope, historyProductFilter, historyRevisionFilter, persistence.controller, isIdentityCurrent]);

  useEffect(() => {
    if (historyOpen && persistenceState?.save.status !== "saving") loadHistory(0);
  }, [historyOpen, historyScope, historyProductFilter, historyRevisionFilter, identity?.key, persistenceState?.save.analysisId, persistenceState?.save.status]);

  const analyze = async () => {
    if (!identity || !geometryValid || !geometry || !product || !productAvailable) return;
    persistence.controller.clearConflictForRecalculation(identity, product.id);
    const force = state.status === "completed" || Boolean(state.status === "error" && state.previousResult);
    const started = analysis.analyze(identity, geometry, product, force);
    const active = analysis.getActiveRequest();
    if (!started && (!active || active.identityKey !== identity.key || active.productId !== product.id)) return;
    const completed = await analysis.waitForCompletion(identity, product.id);
    if (completed.status !== "completed" || !editable || !persistenceEligible || !identity.persistentIdentity
      || !completed.executionFingerprint || !/^[a-f\d]{64}$/.test(completed.executionFingerprint)
      || completed.result.product.id !== product.id || !isIdentityCurrent(identity, true)) return;
    if (persistence.controller.hasActiveSave()) {
      await persistence.controller.waitForSave(identity, product.id);
      if (!isIdentityCurrent(identity, true) || persistence.controller.hasActiveSave()) return;
    }
    const saved = persistence.controller.currentProductsFor(identity).find((item) => item.product_id === product.id
      && item.execution_fingerprint === completed.executionFingerprint
      && item.geometry_revision === identity.persistentIdentity?.geometryRevision
      && item.current_geometry_revision === identity.persistentIdentity?.geometryRevision
      && item.is_current_revision);
    if (saved) return;
    await persistence.controller.save(identity, product.id, completed.result, completed.executionFingerprint,
      () => isIdentityCurrent(identity, true));
  };

  const save = () => {
    if (!identity || state.status !== "completed" || !state.executionFingerprint || !persistenceEligible
      || !editable || activeRequest || persistence.hasActiveSave() || !isIdentityCurrent(identity, true)
      || state.result.product.id !== selectedProductId) return;
    void persistence.controller.save(identity, selectedProductId, state.result, state.executionFingerprint,
      () => isIdentityCurrent(identity, true));
  };

  const historyState = persistenceState?.history ?? { status: "idle" as const };
  const historyPage = historyState.page;
  const historyPlaneLabel = (plane: string) => plane === "horizontal" ? "horizontal" : "inclinación óptima";
  const knownProducts = new Map<string, string>();
  irradiationProducts.forEach((item) => knownProducts.set(item.id, item.source + " · " + planeLabel(item)));
  storedProducts.forEach((item) => knownProducts.set(item.product_id, item.source + " · " + historyPlaneLabel(item.plane)));
  historyPage?.items.forEach((item) => {
    if (!knownProducts.has(item.product_id)) knownProducts.set(item.product_id, item.source + " · " + historyPlaneLabel(item.plane));
  });
  if (historical && historical.product_id === selectedProductId) {
    knownProducts.set(historical.product_id, historical.source + " · " + historyPlaneLabel(historical.plane));
  }
  if (selectedProductId && !knownProducts.has(selectedProductId)) knownProducts.set(selectedProductId, "Producto histórico");

  const historyRevisionLabel = (item: SolarAnalysisSummary) => item.is_current_revision
    ? item.is_latest_for_revision_and_product ? `Revisión actual ${item.geometry_revision} · último` : `Revisión actual ${item.geometry_revision} · anterior del producto`
    : `Revisión ${item.geometry_revision} · actual ${item.current_geometry_revision}`;
  const historyDataLabel = (status: string) => status === "partial_data" ? "Cobertura parcial"
    : status === "no_data" ? "Sin datos" : status === "no_valid_data" ? "Sin datos válidos" : "Disponible";
  const sourceAvailabilityLabel = (availability: string) => {
    if (availability === "installed_verified") return "La fuente está disponible; el resultado conserva la versión utilizada al calcularse.";
    if (availability === "not_installed" || availability === "no_longer_in_catalog") return "La fuente ya no está disponible en el catálogo; el resultado guardado se puede consultar.";
    return "No se pudo verificar la fuente actual; el resultado guardado se puede consultar.";
  };
  const resultContextMessage = historical
    ? `${historical.is_current_revision
      ? historical.is_latest_for_revision_and_product
        ? `Este resultado corresponde a la revisión actual ${historical.geometry_revision}.`
        : `Este resultado es anterior para la revisión ${historical.geometry_revision}; hay uno posterior del mismo producto.`
      : `Este resultado pertenece a la revisión ${historical.geometry_revision}; la actual es la ${historical.current_geometry_revision}.`} ${sourceAvailabilityLabel(historical.source_availability)} Calculado el ${new Date(historical.calculated_at).toLocaleString("es-ES")}.`
    : savedForProduct ? `Resultado guardado en la revisión ${savedForProduct.geometry_revision}. ${sourceAvailabilityLabel(savedForProduct.source_availability)}` : "";

  return (
    <section className="area-analysis-panel solar-analysis-panel" aria-labelledby="solar-analysis-title">
      <div className="area-analysis-heading">
        <h2 className="eyebrow" id="solar-analysis-title">ANÁLISIS SOLAR</h2>
        {displayResult && state.status === "completed" && state.result.status === "partial_data" && <span className="solar-analysis-state">Cobertura parcial</span>}
        {historical && <span className="solar-analysis-state">Resultado histórico</span>}
        {state.status === "error" && <span className="solar-analysis-state">No se pudo completar</span>}
      </div>
      {catalog.status === "loading" && <p className="area-analysis-message" role="status">{catalog.message}</p>}
      {catalog.status !== "available" && catalog.status !== "loading" && (
        <div className="analysis-notice analysis-notice--warning" role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{catalog.message}</span>
          <Button variant="ghost" size="small" onClick={catalog.refresh}>Actualizar catálogo</Button>
        </div>
      )}
      {catalog.status === "available" && irradiationProducts.length === 0 && (
        <div className="analysis-notice analysis-notice--muted" role="status">
          <CircleHelp size={15} aria-hidden="true" />
          <span>El catálogo no ofrece productos de irradiación para análisis.</span>
          <Button variant="ghost" size="small" onClick={catalog.refresh}>Actualizar catálogo</Button>
        </div>
      )}

      {product && !productAvailable && (
        <p className="area-analysis-message" role="status">
          {product.availability.message || "El producto no está instalado, verificado y habilitado para análisis."}
        </p>
      )}
      {product?.analytical_eligible && !product.cartographic.available && (
        <p className="area-analysis-hint">Análisis disponible. La publicación WMS no está disponible y no es necesaria para este cálculo.</p>
      )}
      {!identity && editable && <p className="area-analysis-message">No se pudo asociar el análisis con la revisión actual de la superficie.</p>}
      {!geometryValid && <p className="area-analysis-message">El análisis solar requiere un GeoJSON Polygon o MultiPolygon válido.</p>}

      {!product && savedForProduct && !historical && (
        <p className="area-analysis-message" role="status">Este producto ya no está en el catálogo actual. El resultado guardado y su procedencia histórica siguen disponibles.</p>
      )}
      {persistenceState?.hydration.status === "loading" && <p className="area-analysis-message" role="status">Recuperando los análisis guardados de esta revisión…</p>}
      {persistenceState?.hydration.status === "error" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{persistenceState.hydration.message}</span><Button variant="ghost" size="small" onClick={() => identity && void persistence.controller.hydrate(identity, () => isIdentityCurrent(identity, false))}>Reintentar</Button></div>}
      {product && identity && state.status === "calculating" && (
        <div className="area-analysis-status" role="status" aria-live="polite">
          <LoaderCircle size={15} className="spinner" aria-hidden="true" />
          <span>{productLabel(product)} · sin porcentaje de progreso</span>
          {!coordinatorBusy && <Button variant="ghost" size="small" onClick={analysis.cancel}><X size={14} aria-hidden="true" />Cancelar espera</Button>}
        </div>
      )}
      {product && identity && state.status === "completed" && persistenceState?.save.status === "saving" && (
        <div className="area-analysis-status" role="status" aria-live="polite"><LoaderCircle size={15} className="spinner" aria-hidden="true" /><span>Guardando el resultado de este producto…</span></div>
      )}
      {otherRequestActive && activeRequest && (
        <div className="area-analysis-status" role="status" aria-live="polite">
          <LoaderCircle size={15} className="spinner" aria-hidden="true" />
          <span>El motor está calculando {activeRequest.productTitle}. Puedes esperar o cancelar esta espera.</span>
          <Button variant="ghost" size="small" onClick={analysis.cancel}><X size={14} aria-hidden="true" />Cancelar espera</Button>
        </div>
      )}
      {product && state.status === "error" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{state.message}</span></div>}
      {product && state.status === "cancelled" && <p className="area-analysis-message" role="status">{state.message}</p>}

      {product && identity && !historical && state.status !== "calculating" && (
        <details className="analysis-secondary-actions">
          <summary>Solo este producto</summary>
          <Button variant="ghost" size="small" disabled={!canAnalyze} onClick={analyze}>
            {state.status === "completed" || (state.status === "error" && state.previousResult) ? <RefreshCw size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            {state.status === "completed" || (state.status === "error" && state.previousResult) ? "Recalcular producto" : state.status === "error" ? "Reintentar producto" : "Calcular este producto"}
          </Button>
        </details>
      )}

      {state.status === "completed" && !state.executionFingerprint && (
        <div className="analysis-notice analysis-notice--warning" role="status"><AlertCircle size={15} aria-hidden="true" /><span>El cálculo es válido, pero el servidor no devolvió un fingerprint de ejecución válido. Este resultado no se puede guardar.</span></div>
      )}
      {state.status === "completed" && !persistenceEligible && !historical && (
        <p className="area-analysis-hint" role="status">{identity?.persistentIdentity
          ? persistenceReason || "Hay cambios geométricos pendientes. Guarda la superficie antes de vincular este resultado."
          : "Resultado temporal. Guarda la superficie y vuelve a analizar para asociarlo al proyecto."}</p>
      )}
      {displayResult && resultContextMessage && <InfoTooltip label={historical ? "Contexto del resultado histórico" : "Estado del resultado guardado"}>{resultContextMessage}</InfoTooltip>}
      {state.status === "completed" && identity && persistenceEligible && state.executionFingerprint && !historical
        && (persistenceState?.save.status === "error" || persistenceState?.save.status === "uncertain" || persistenceState?.save.status === "conflict") && (
        <div className="solar-analysis-save-row">
          <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={14} aria-hidden="true" /><span>{persistenceState.save.message || "El resultado está calculado, pero falta confirmar su guardado."}</span></div>
          <Button variant="outline" size="small" disabled={!editable || coordinatorBusy || !isIdentityCurrent(identity, true) || persistence.hasActiveSave() || Boolean(activeRequest)} onClick={save}>
            <RefreshCw size={14} aria-hidden="true" /> {persistenceState.save.status === "uncertain" ? "Comprobar o reintentar guardado" : "Reintentar guardado"}
          </Button>
        </div>
      )}
      {state.status === "completed" && persistenceEligible && state.executionFingerprint && !historical
        && persistenceState?.save.status === "idle"
        && (!savedForProduct || savedForProduct.execution_fingerprint !== state.executionFingerprint)
        && <p className="area-analysis-hint" role="status">El resultado está disponible. Su guardado se completará al finalizar el análisis individual.</p>}

      {historical && (
        <div className="analysis-notice analysis-notice--warning" role="status">
          <Clock3 size={15} aria-hidden="true" />
          <span>{historical.is_current_revision
            ? historical.is_latest_for_revision_and_product
              ? `Resultado de la revisión actual ${historical.geometry_revision}. Consultarlo no cambia la geometría ni el análisis guardado actual.`
              : `Este análisis es anterior para la revisión ${historical.geometry_revision}; hay un resultado posterior para el mismo producto.`
            : `Este análisis pertenece a la revisión ${historical.geometry_revision} de «${historical.geometry_name}». La revisión actual es la ${historical.current_geometry_revision}.`}</span>
        </div>
      )}
      {persistenceState?.selectedHistoryId && persistenceState.historicalDetail.status === "error" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{persistenceState.historicalDetail.message} El resultado se conserva en el servidor.</span></div>}
      {persistenceState?.selectedHistoryId && <Button variant="ghost" size="small" onClick={() => identity && persistence.controller.returnToCurrent(identity)}>Volver a la revisión actual</Button>}
      {displayResult && <SolarResults result={displayResult} />}

      {identity?.persistentIdentity && <Button variant="ghost" size="small" className="analysis-history-trigger" onClick={() => setHistoryOpen(true)}>
        <Clock3 size={14} aria-hidden="true" /> Historial de análisis
      </Button>}
      {identity?.persistentIdentity && (
        <dialog ref={historyDialog} className="analysis-detail-dialog" aria-labelledby="solar-analysis-history-title" onClose={() => setHistoryOpen(false)}>
          <div className="analysis-detail-dialog__shell">
            <header className="analysis-detail-dialog__header">
              <div><span className="project-manager-eyebrow">ÁREA · SOLAR</span><h2 id="solar-analysis-history-title">Historial de análisis</h2></div>
              <Button variant="ghost" size="small" aria-label="Cerrar historial" onClick={() => setHistoryOpen(false)}><X size={16} aria-hidden="true" /></Button>
            </header>
            <div className="analysis-detail-dialog__content solar-analysis-history">
            <div className="solar-analysis-history__controls">
            <label><span>Ámbito</span><select value={historyScope} onChange={(event) => setHistoryScope(event.currentTarget.value as "all" | "current")}><option value="all">Todas las revisiones</option><option value="current">Revisión guardada actual</option></select></label>
            <label><span>Producto</span><select value={historyProductFilter} onChange={(event) => setHistoryProductFilter(event.currentTarget.value)}><option value="">Todos</option>{[...knownProducts].map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
            <label><span>Revisión</span><input type="number" min="1" step="1" inputMode="numeric" placeholder="Todas" value={historyRevisionFilter} onChange={(event) => setHistoryRevisionFilter(event.currentTarget.value)} /></label>
          </div>
          {historyState.status === "loading" && <p className="area-analysis-message" role="status">Consultando historial…</p>}
          {historyState.status === "error" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{historyState.message}</span><Button variant="ghost" size="small" onClick={() => loadHistory(historyPage?.offset ?? 0)}>Reintentar</Button></div>}
          {historyPage && historyPage.items.length === 0 && historyState.status === "loaded" && <p className="area-analysis-message" role="status">No hay resultados guardados para este filtro.</p>}
          {historyPage && historyPage.items.length > 0 && <ul className="solar-analysis-history__list">
            {historyPage.items.map((item) => <li key={item.id}>
              <button type="button" className="solar-analysis-history__item" aria-current={persistenceState?.selectedHistoryId === item.id ? "true" : undefined} onClick={() => {
                setSelectedProductId(item.product_id);
                if (identity) void persistence.controller.selectHistory(identity, item.id, () => isIdentityCurrent(identity, false));
                setHistoryOpen(false);
              }}>
                <strong>{item.source} · {historyPlaneLabel(item.plane)}</strong>
                <span>{historyRevisionLabel(item)}</span>
                <span>{new Date(item.calculated_at).toLocaleString("es-ES")} · {historyDataLabel(item.data_status)} · {formatPercent(item.coverage.valid_surface_percent)}</span>
              </button>
              <details className="solar-analysis-history__technical"><summary>Datos técnicos</summary><span>Identificador: {item.id} · Algoritmo: {item.algorithm_version}</span></details>
            </li>)}
          </ul>}
          {historyPage && <div className="solar-analysis-history__pagination">
            <span>{historyPage.offset + 1}–{historyPage.offset + historyPage.items.length}</span>
            <Button variant="ghost" size="small" disabled={historyPage.offset === 0 || historyState.status === "loading"} onClick={() => loadHistory(Math.max(0, historyPage.offset - historyPage.limit))}>Anterior</Button>
            <Button variant="ghost" size="small" disabled={!historyPage.has_more || historyState.status === "loading" || historyPage.next_offset === null} onClick={() => historyPage.next_offset !== null && loadHistory(historyPage.next_offset)}>Siguiente</Button>
          </div>}
            </div>
          </div>
        </dialog>
      )}
    </section>
  );
}
