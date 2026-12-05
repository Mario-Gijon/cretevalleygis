import { useEffect, useMemo, useState } from "react";
import { AlertCircle, ChevronDown, CircleHelp, LoaderCircle, Play, RefreshCw, X } from "lucide-react";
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

type SolarCatalog = SolarCatalogState & { refresh: () => void };
type SolarAnalysisController = ReturnType<typeof useSolarAnalysis>;

type SolarAnalysisPanelProps = {
  catalog: SolarCatalog;
  identity: SolarAnalysisIdentity | null;
  geometry?: GeoJSONSurfaceGeometry;
  analysis: SolarAnalysisController;
  editable: boolean;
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
        <span>Cobertura efectiva</span>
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
      <p className="analysis-persistence-badge">Resultado temporal. Todavía no se guarda en el proyecto.</p>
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

export function SolarAnalysisPanel({ catalog, identity, geometry, analysis, editable }: SolarAnalysisPanelProps) {
  const irradiationProducts = catalog.status === "available"
    ? catalog.products.filter((product) => product.variable === "global_solar_irradiation")
    : [];
  const availableProducts = irradiationProducts.filter(isSolarProductAnalyticallyAvailable);
  const initialProductId = availableProducts[0]?.id ?? irradiationProducts[0]?.id ?? "";
  const [selectedProductId, setSelectedProductId] = useState(initialProductId);
  useEffect(() => {
    if (!irradiationProducts.some((product) => product.id === selectedProductId)) setSelectedProductId(initialProductId);
  }, [initialProductId, irradiationProducts, selectedProductId]);
  const product = irradiationProducts.find((item) => item.id === selectedProductId) ?? null;
  const productAvailable = Boolean(product && isSolarProductAnalyticallyAvailable(product));
  const state = identity && product ? analysis.stateFor(identity, product.id) : { status: "idle" as const };
  const activeRequest = analysis.activeRequest;
  const requestForCurrent = Boolean(identity && product && activeRequest
    && activeRequest.surfaceId === identity.surfaceId && activeRequest.identityKey === identity.key
    && activeRequest.productId === product.id);
  const otherRequestActive = Boolean(activeRequest && !requestForCurrent);
  const geometryValid = useMemo(() => isValidSurface(geometry), [geometry]);
  const canAnalyze = Boolean(editable && identity && geometryValid && product && productAvailable
    && catalog.status === "available" && !activeRequest && state.status !== "calculating");

  const analyze = () => {
    if (!identity || !geometryValid || !geometry || !product || !productAvailable) return;
    analysis.analyze(identity, geometry, product, state.status === "completed");
  };

  return (
    <section className="area-analysis-panel solar-analysis-panel" aria-labelledby="solar-analysis-title">
      <div className="area-analysis-heading">
        <h2 className="eyebrow" id="solar-analysis-title">ANÁLISIS SOLAR</h2>
        {state.status === "completed" && <span className="solar-analysis-state">{resultTitle(state)}</span>}
      </div>
      <p className="area-analysis-hint">Estadísticas zonales de irradiación anual a partir del producto seleccionado.</p>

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

      {irradiationProducts.length > 0 && (
        <label className="solar-analysis-product" htmlFor="solar-analysis-product">
          <span>Producto PVGIS</span>
          <select
            id="solar-analysis-product"
            value={product?.id ?? ""}
            onChange={(event) => setSelectedProductId(event.currentTarget.value)}
            disabled={catalog.status !== "available"}
          >
            {irradiationProducts.map((item) => {
              const eligible = isSolarProductAnalyticallyAvailable(item);
              return <option key={item.id} value={item.id} disabled={!eligible}>
                {productLabel(item) + (eligible ? "" : " · " + (item.availability.message || "No disponible para análisis"))}
              </option>;
            })}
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

      {product && identity && state.status === "calculating" && (
        <div className="area-analysis-status" role="status" aria-live="polite">
          <LoaderCircle size={15} className="spinner" aria-hidden="true" />
          <span>{productLabel(product)} · sin porcentaje de progreso</span>
          <Button variant="ghost" size="small" onClick={analysis.cancel}><X size={14} aria-hidden="true" />Cancelar espera</Button>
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

      {product && identity && state.status !== "calculating" && (
        <Button
          variant="outline"
          size="small"
          className="area-analysis-action"
          disabled={!canAnalyze}
          onClick={analyze}
        >
          {state.status === "completed" || state.status === "error" ? <RefreshCw size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
          {state.status === "completed" ? "Recalcular" : state.status === "error" ? "Reintentar análisis" : "Analizar superficie"}
        </Button>
      )}

      {state.status === "completed" && <SolarResults result={state.result} />}
    </section>
  );
}
