import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertCircle, Check, ChevronDown, CircleHelp, Clock3, LoaderCircle, Play, RefreshCw, Save, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { useSolarAnalysis } from "@/hooks/useSolarAnalysis";
import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import { formatArea } from "@/lib/geometry-metrics";
import { validateGeoJSONGeometry } from "@/lib/projects-api";
import {
  isSolarProductAnalyticallyAvailable,
  type SolarAnalysisIdentity,
  type SolarAnalysisState,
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
  return (
    <div className="solar-analysis-coverage">
      <div className="solar-analysis-coverage__heading">
        <span>Cobertura efectiva · {result.quality.valid_cell_count.toLocaleString("es-ES")} celdas válidas</span>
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
      {representative === "single_cell" && (
        <div className="analysis-notice analysis-notice--warning" role="status">
          <AlertCircle size={15} aria-hidden="true" />
          <span>Una única celda representa la superficie válida. La cobertura completa y la desviación cero no describen variaciones dentro del píxel.</span>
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

      <details className="analysis-results-section">
        <summary><span>Procedencia y método</span><ChevronDown size={14} aria-hidden="true" /></summary>
        <dl className="analysis-data-list solar-analysis-data-list">
          <div><dt>Proveedor</dt><dd>{result.product.provider} · PVGIS {result.product.provider_version}</dd></div>
          <div><dt>Edición</dt><dd>{result.product.dataset_release}</dd></div>
          <div><dt>Producto</dt><dd>{result.product.source} · {result.product.variable} · {result.product.plane}</dd></div>
          <div><dt>Periodo</dt><dd>{result.product.period}</dd></div>
          <div><dt>Unidad original</dt><dd>{result.product.unit}</dd></div>
          <div><dt>Cuadrícula publicada</dt><dd>{result.representativeness.native_grid_resolution_degrees}°</dd></div>
          <div><dt>Dimensión aproximada de celda</dt><dd>{cellDimensions
            ? numberFormat.format(cellDimensions.east_west_m) + " × " + numberFormat.format(cellDimensions.north_south_m) + " m"
            : "No disponible"}</dd></div>
          <div><dt>Ponderación</dt><dd>{result.method.weighting}</dd></div>
          <div><dt>Método de áreas</dt><dd>{result.method.area}. Puede diferir de la superficie mostrada en la ficha.</dd></div>
          <div><dt>Lectura raster</dt><dd>{result.method.raster_read}</dd></div>
          <div><dt>Reconciliación de áreas</dt><dd>{result.method.area_reconciliation_tolerance.formula}</dd></div>
          <div><dt>Versión del algoritmo</dt><dd>{result.algorithm_version}</dd></div>
          <div><dt>Celdas válidas</dt><dd>{result.quality.valid_cell_count.toLocaleString("es-ES")}</dd></div>
          <div><dt>Candidatas examinadas</dt><dd>{result.quality.candidate_cell_count.toLocaleString("es-ES")}</dd></div>
          <div><dt>Varianza ponderada poblacional</dt><dd>{formatNumber(result.statistics.population_weighted_variance)} {result.product.unit}²</dd></div>
          <div><dt>Archivo de origen</dt><dd>{result.source_file_identity.filename} · SHA-256 {result.source_file_identity.sha256}</dd></div>
          <div><dt>Identidad del manifiesto</dt><dd>SHA-256 {result.source_file_identity.catalog_manifest_sha256}</dd></div>
          <div><dt>Verificación</dt><dd>{result.source_file_identity.verification}</dd></div>
          <div><dt>Licencia</dt><dd>{result.product.license}</dd></div>
          <div><dt>Atribución</dt><dd>{result.product.attribution}</dd></div>
          <div><dt>Procedencia</dt><dd><a href={result.product.provenance_url} target="_blank" rel="noreferrer">Fuente oficial</a></dd></div>
          {result.product.assumptions.length > 0 && <div className="analysis-warnings"><dt>Supuestos</dt>{result.product.assumptions.map((item) => <dd key={item}>{item}</dd>)}</div>}
          {result.warnings.length > 0 && <div className="analysis-warnings"><dt>Advertencias</dt>{result.warnings.map((item) => <dd key={item}>{item}</dd>)}</div>}
        </dl>
      </details>
    </div>
  );
}

function resultTitle(state: SolarAnalysisState): string {
  switch (state.status) {
    case "idle": return "";
    case "calculating": return "Calculando…";
    case "completed": return state.result.status === "no_data" ? "Sin datos" : state.result.status === "partial_data" ? "Cobertura parcial" : "Resultado disponible";
    case "error": return "No se pudo completar";
    case "cancelled": return "Espera cancelada";
  }
}

export function SolarAnalysisPanel({ catalog, identity, geometry, analysis, persistence, persistenceEligible, persistenceReason, isIdentityCurrent, editable, coordinatorBusy = false, focusProductId, geometryChangesPending = false }: SolarAnalysisPanelProps) {
  const irradiationProducts = catalog.status === "available"
    ? catalog.products.filter((product) => product.variable === "global_solar_irradiation")
    : [];
  const availableProducts = irradiationProducts.filter(isSolarProductAnalyticallyAvailable);
  const initialProductId = availableProducts[0]?.id ?? irradiationProducts[0]?.id ?? "";
  const [selectedProductId, setSelectedProductId] = useState(initialProductId);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyScope, setHistoryScope] = useState<"all" | "current">("all");
  const [historyProductFilter, setHistoryProductFilter] = useState("");
  const [historyRevisionFilter, setHistoryRevisionFilter] = useState("");
  const persistenceVersion = persistence.controller.getSnapshot();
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

  const analyze = () => {
    if (!identity || !geometryValid || !geometry || !product || !productAvailable) return;
    persistence.controller.clearConflictForRecalculation(identity, product.id);
    analysis.analyze(identity, geometry, product, state.status === "completed" || Boolean(state.status === "error" && state.previousResult));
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
  const knownProducts = new Map<string, string>();
  irradiationProducts.forEach((item) => knownProducts.set(item.id, item.source + " · " + planeLabel(item)));
  storedProducts.forEach((item) => knownProducts.set(item.product_id, item.source + " · " + item.plane + " · guardado"));
  historyPage?.items.forEach((item) => {
    if (!knownProducts.has(item.product_id)) knownProducts.set(item.product_id, item.source + " · " + item.plane + " · historial");
  });
  if (historical && historical.product_id === selectedProductId) {
    knownProducts.set(historical.product_id, historical.source + " · " + historical.plane + " · historial");
  }
  if (selectedProductId && !knownProducts.has(selectedProductId)) knownProducts.set(selectedProductId, selectedProductId + " · guardado histórico");

  const historyRevisionLabel = (item: SolarAnalysisSummary) => item.is_current_revision
    ? item.is_latest_for_revision_and_product ? `Revisión actual ${item.geometry_revision} · último` : `Revisión actual ${item.geometry_revision} · anterior del producto`
    : `Revisión ${item.geometry_revision} · actual ${item.current_geometry_revision}`;
  const sourceAvailabilityLabel = (availability: string) => {
    if (availability === "installed_verified") return "El producto está disponible y verificado; su identidad actual no se ha comparado con este snapshot.";
    if (availability === "not_installed" || availability === "no_longer_in_catalog") return "El producto no está instalado o ya no figura en el catálogo. El análisis guardado sigue consultable.";
    return "La disponibilidad actual del producto no se ha podido verificar. El snapshot guardado sigue consultable.";
  };
  const resultBadge = historical
    ? "Snapshot histórico"
    : state.status === "completed"
      ? persistenceState?.save.status === "saved" && savedForProduct?.execution_fingerprint === state.executionFingerprint ? "Guardado" : "Resultado temporal"
      : (state.status === "error" || state.status === "cancelled") && state.previousResult ? "Resultado anterior conservado"
      : savedForProduct ? "Recuperado del proyecto" : "";

  return (
    <section className="area-analysis-panel solar-analysis-panel" aria-labelledby="solar-analysis-title">
      <div className="area-analysis-heading">
        <h2 className="eyebrow" id="solar-analysis-title">ANÁLISIS SOLAR</h2>
        {displayResult && <span className="solar-analysis-state">{historical ? "Resultado histórico" : state.status === "completed" ? resultTitle(state) : (state.status === "error" || state.status === "cancelled") && state.previousResult ? "Resultado anterior conservado" : savedForProduct ? "Recuperado" : ""}</span>}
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

      {knownProducts.size > 0 && (
        <label className="solar-analysis-product" htmlFor="solar-analysis-product">
          <span>Producto PVGIS</span>
          <select
            id="solar-analysis-product"
            value={selectedProductId}
            onChange={(event) => setSelectedProductId(event.currentTarget.value)}
            disabled={knownProducts.size === 0}
          >
            {[...knownProducts].map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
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
      {state.status === "completed" && !identity?.persistentIdentity && (
        <p className="area-analysis-message" role="status">Guarda primero la superficie con las acciones de persistencia existentes para habilitar «Guardar análisis».</p>
      )}
      {state.status === "completed" && identity?.persistentIdentity && !persistenceEligible && (
        <p className="area-analysis-message" role="status">{persistenceReason || "Guarda los cambios geométricos pendientes antes de persistir este análisis."}</p>
      )}
      {displayResult && resultBadge && <p className="analysis-persistence-badge">{resultBadge}</p>}
      {state.status === "completed" && identity && persistenceEligible && state.executionFingerprint && !historical && (
        <div className="solar-analysis-save-row">
          <Button variant="outline" size="small" disabled={!editable || coordinatorBusy || !isIdentityCurrent(identity, true) || persistence.hasActiveSave() || persistenceState?.save.status === "saving" || persistenceState?.save.status === "conflict" || Boolean(activeRequest)} onClick={save}>
            {persistenceState?.save.status === "saving" ? <LoaderCircle size={14} className="spinner" aria-hidden="true" /> : persistenceState?.save.status === "saved" ? <Check size={14} aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
            {persistenceState?.save.status === "saving" ? "Guardando…" : persistenceState?.save.status === "saved" && savedForProduct?.execution_fingerprint === state.executionFingerprint ? "Guardado en el proyecto" : persistenceState?.save.status === "uncertain" ? "Reintentar guardado idempotente" : "Guardar análisis"}
          </Button>
          {persistenceState?.save.status === "uncertain" && <p className="area-analysis-message" role="status">{persistenceState.save.message} Comprueba el historial antes de reintentar.</p>}
          {(persistenceState?.save.status === "error" || persistenceState?.save.status === "conflict") && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{persistenceState.save.message}</span></div>}
          {persistenceState?.save.status === "saved" && savedForProduct?.execution_fingerprint === state.executionFingerprint && <p className="area-analysis-message" role="status">Snapshot confirmado por el servidor ({persistenceState.save.httpStatus === 201 ? "nuevo" : "ya existente"}).</p>}
        </div>
      )}
      {savedForProduct && !historical && <p className="analysis-persistence-badge"><Check size={13} aria-hidden="true" /> Snapshot guardado para la revisión {savedForProduct.geometry_revision}. {sourceAvailabilityLabel(savedForProduct.source_availability)}</p>}

      {historical && (
        <div className="analysis-notice analysis-notice--warning" role="status">
          <Clock3 size={15} aria-hidden="true" />
          <span>{historical.is_current_revision
            ? historical.is_latest_for_revision_and_product
              ? `Snapshot de la revisión actual ${historical.geometry_revision}. Consultarlo no cambia la geometría ni el análisis guardado actual.`
              : `Este análisis es anterior para la revisión ${historical.geometry_revision}; hay un resultado posterior para el mismo producto.`
            : `Este análisis pertenece a la revisión ${historical.geometry_revision} de «${historical.geometry_name}». La revisión actual es la ${historical.current_geometry_revision}.`}</span>
        </div>
      )}
      {historical && <p className="area-analysis-message">{sourceAvailabilityLabel(historical.source_availability)} Fecha de cálculo: {new Date(historical.calculated_at).toLocaleString("es-ES")} · algoritmo {historical.algorithm_version}.</p>}
      {persistenceState?.selectedHistoryId && persistenceState.historicalDetail.status === "error" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{persistenceState.historicalDetail.message} El snapshot se conserva en el servidor.</span></div>}
      {persistenceState?.selectedHistoryId && <Button variant="ghost" size="small" onClick={() => identity && persistence.controller.returnToCurrent(identity)}>Volver a la revisión actual</Button>}
      {displayResult && <SolarResults result={displayResult} />}

      {identity?.persistentIdentity && (
        <details className="analysis-results-section solar-analysis-history" onToggle={(event) => setHistoryOpen(event.currentTarget.open)}>
          <summary><span>Historial de análisis solares</span><ChevronDown size={14} aria-hidden="true" /></summary>
          <div className="solar-analysis-history__controls">
            <label><span>Ámbito</span><select value={historyScope} onChange={(event) => setHistoryScope(event.currentTarget.value as "all" | "current")}><option value="all">Todas las revisiones</option><option value="current">Revisión guardada actual</option></select></label>
            <label><span>Producto</span><select value={historyProductFilter} onChange={(event) => setHistoryProductFilter(event.currentTarget.value)}><option value="">Todos</option>{[...knownProducts].map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
            <label><span>Revisión</span><input type="number" min="1" step="1" inputMode="numeric" placeholder="Todas" value={historyRevisionFilter} onChange={(event) => setHistoryRevisionFilter(event.currentTarget.value)} /></label>
          </div>
          {historyState.status === "loading" && <p className="area-analysis-message" role="status">Consultando historial…</p>}
          {historyState.status === "error" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>{historyState.message}</span><Button variant="ghost" size="small" onClick={() => loadHistory(historyPage?.offset ?? 0)}>Reintentar</Button></div>}
          {historyPage && historyPage.items.length === 0 && historyState.status === "loaded" && <p className="area-analysis-message" role="status">No hay snapshots para este filtro.</p>}
          {historyPage && historyPage.items.length > 0 && <ul className="solar-analysis-history__list">
            {historyPage.items.map((item) => <li key={item.id}>
              <button type="button" className="solar-analysis-history__item" aria-current={persistenceState?.selectedHistoryId === item.id ? "true" : undefined} onClick={() => {
                setSelectedProductId(item.product_id);
                if (identity) void persistence.controller.selectHistory(identity, item.id, () => isIdentityCurrent(identity, false));
              }}>
                <strong>{item.source} · {item.plane}</strong>
                <span>{historyRevisionLabel(item)}</span>
                <span>{new Date(item.calculated_at).toLocaleString("es-ES")} · {item.data_status} · {formatPercent(item.coverage.valid_surface_percent)} · {item.algorithm_version}</span>
              </button>
            </li>)}
          </ul>}
          {historyPage && <div className="solar-analysis-history__pagination">
            <span>{historyPage.offset + 1}–{historyPage.offset + historyPage.items.length}</span>
            <Button variant="ghost" size="small" disabled={historyPage.offset === 0 || historyState.status === "loading"} onClick={() => loadHistory(Math.max(0, historyPage.offset - historyPage.limit))}>Anterior</Button>
            <Button variant="ghost" size="small" disabled={!historyPage.has_more || historyState.status === "loading" || historyPage.next_offset === null} onClick={() => historyPage.next_offset !== null && loadHistory(historyPage.next_offset)}>Siguiente</Button>
          </div>}
          {historyPage?.items.length && historical && <p className="area-analysis-message">Snapshot guardado y consultable · fuente actual: {historical.source_availability}.</p>}
        </details>
      )}
    </section>
  );
}
