import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  CircleHelp,
  LoaderCircle,
  Play,
  RefreshCw,
  History,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { InfoTip } from "@/components/CartographicLayerPanel";
import { ASPECT_CLASSES, ASPECT_FLAT_COLOR, SLOPE_CLASSES } from "@/lib/exploration-terrain";
import type { AreaAnalysisHydration, AreaAnalysisState, TerrainAnalysisResultResponse, TerrainVariableAnalysis } from "@/lib/terrain-analysis";
import { effectiveTerrainVariableStatus } from "@/lib/terrain-analysis";
import { PERSISTED_TERRAIN_GEOMETRY_MISMATCH } from "@/lib/terrain-analysis-geometry";
import {
  adaptPersistentAnalysis,
  getPersistentAnalysis,
  listPersistentAnalyses,
  type PersistentAnalysisContext,
  type PersistentAnalysisDetail,
  type PersistentAnalysisSummary,
} from "@/lib/persistent-analyses-api";

type TerrainAnalysisPanelProps = {
  analysis?: AreaAnalysisState;
  batchBusy?: boolean;
  coordinatorBusy?: boolean;
  onAnalyze: () => void;
  onResume: () => void;
  persistenceContext?: (PersistentAnalysisContext & { geometryRevision: number }) | null;
  persistenceHint?: string;
  hydration?: AreaAnalysisHydration;
  onRetryHydration?: () => void;
  onRetryPersistence?: (action: "retry" | "check") => void;
};

const numberFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
const percentFormat = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
const aspectAreas: Record<string, string> = {
  N: "1 / 2",
  NE: "1 / 3",
  E: "2 / 3",
  SE: "3 / 3",
  S: "3 / 2",
  SO: "3 / 1",
  O: "2 / 1",
  NO: "1 / 1",
};

function formatNumber(value: number | null | undefined, digits = numberFormat): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? "Sin datos"
    : digits.format(value);
}

function formatPercent(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value)
    ? "Sin datos"
    : `${percentFormat.format(value)} %`;
}

function formatMeters(value: number | null | undefined): string {
  const number = formatNumber(value);
  return number === "Sin datos" ? number : `${number} m`;
}

export function formatTerrainAnalysisWarning(warning: string): string {
  const lowCoverage = warning.match(/(elevation|slope|aspect): Valid \1 coverage of the polygon area is ([\d.]+)%, below/i);
  if (lowCoverage) {
    const variable = lowCoverage[1].toLowerCase() === "elevation"
      ? "elevación"
      : lowCoverage[1].toLowerCase() === "slope" ? "pendiente" : "orientación";
    return `Cobertura válida de ${variable} baja (${formatPercent(Number(lowCoverage[2]))}). Tenlo en cuenta al interpretar el resultado.`;
  }
  if (/No valid elevation pixels/i.test(warning)) return "No hay píxeles válidos de elevación dentro del área.";
  if (/No valid slope pixels/i.test(warning)) return "No hay píxeles válidos de pendiente dentro del área.";
  if (/No valid aspect pixels/i.test(warning)) return "No hay píxeles válidos de orientación dentro del área.";
  if (/pixel inclusion uses pixel centers/i.test(warning)) return "La cobertura ráster es aproximada: se cuentan los píxeles cuyo centro cae dentro del polígono.";
  if (/negative slope pixels were excluded/i.test(warning)) return "Se excluyeron píxeles con pendientes negativas como valores no válidos.";
  if (/out-of-range aspect pixels were excluded/i.test(warning)) return "Se excluyeron píxeles con orientaciones fuera de rango.";
  return warning;
}

function elevationMetrics(result: TerrainAnalysisResultResponse) {
  const statistics = result.result.elevation.statistics;
  return [
    ["Mínima", formatMeters(statistics?.minimum)],
    ["Máxima", formatMeters(statistics?.maximum)],
    ["Media", formatMeters(statistics?.mean)],
    ["Desviación", formatMeters(statistics?.standard_deviation)],
    ["Desnivel", formatMeters(statistics?.maximum_relief_m ?? statistics?.range)],
  ] as const;
}

function slopeMetrics(variable: TerrainVariableAnalysis) {
  const statistics = variable.statistics;
  return [
    ["Mínima", formatPercent(statistics?.minimum)],
    ["Máxima", formatPercent(statistics?.maximum)],
    ["Media", formatPercent(statistics?.mean)],
    ["Desviación", formatPercent(statistics?.standard_deviation)],
  ] as const;
}

function VariableCoverage({ label, variable }: { label: string; variable: TerrainVariableAnalysis }) {
  const percent = variable.quality.valid_coverage_percent;
  const status = effectiveTerrainVariableStatus(variable);
  const noData = status === "no_data";
  const unverified = status === "coverage_unverified";
  return (
    <div className="analysis-coverage-row">
      <span>{label}</span>
      <div className="analysis-coverage-track" aria-hidden="true">
        {percent !== null && !unverified && <i className={percent < 90 || noData ? "analysis-coverage-track__fill analysis-coverage-track__fill--low" : "analysis-coverage-track__fill"} style={{ width: `${Math.max(0, Math.min(100, percent))}%` }} />}
      </div>
      <strong>{unverified ? "No verificada" : noData ? "Sin datos" : formatPercent(percent)}</strong>
    </div>
  );
}

export function Results({ result, historical = false }: { result: TerrainAnalysisResultResponse; historical?: boolean }) {
  const statistics = result.result;
  const elevationMean = statistics.elevation.statistics?.mean;
  const slopeMean = statistics.slope.statistics?.mean;
  const maximumRelief = statistics.elevation.statistics?.maximum_relief_m ?? statistics.elevation.statistics?.range;
  const gentleSlope = statistics.slope.distribution?.categories.find((category) => category.id === "slope-0-5");
  const warnings = statistics.warnings
    .filter((warning) => !/Exact valid-pixel coverage could not be verified within the resource limit/i.test(warning)
      && !/pixel inclusion uses pixel centers/i.test(warning))
    .map(formatTerrainAnalysisWarning);
  const coverageWarnings = warnings.filter((warning) => /cobertura válida/i.test(warning));

  return (
    <div className="analysis-result" aria-label="Resultados del análisis del terreno">
      {historical && <div className="analysis-notice analysis-notice--muted"><CircleHelp size={15} aria-hidden="true" /><span>Resultado histórico. Solo consulta: no sustituye el análisis actual ni se utiliza en la comparación vigente.</span></div>}
      {result.data_status === "no_valid_data" ? (
        <div className="analysis-notice analysis-notice--muted">
          <CircleHelp size={15} aria-hidden="true" />
          <span>No hay datos válidos dentro de esta área. La ausencia de datos no representa una elevación de cero.</span>
        </div>
      ) : result.data_status === "partial_data" ? (
        <div className="analysis-notice analysis-notice--warning">
          <AlertCircle size={15} aria-hidden="true" />
          <span>Hay variables con cobertura parcial o sin datos. Los valores disponibles se muestran por separado.</span>
        </div>
      ) : result.data_status === "coverage_unverified" ? (
        <div className="analysis-notice analysis-notice--muted">
          <CircleHelp size={15} aria-hidden="true" />
          <span>Los valores se conservan, pero la cobertura efectiva no pudo verificarse. No se consideran completos automáticamente para DSS.</span>
        </div>
      ) : null}

      {coverageWarnings.length > 0 && (
        <div className="analysis-notice analysis-notice--warning" role="status">
          <AlertCircle size={15} aria-hidden="true" />
          <div>{coverageWarnings.map((warning) => <span key={warning}>{warning}</span>)}</div>
        </div>
      )}

      {result.data_status !== "no_valid_data" && (
        <>
          <div className="analysis-primary-metrics">
            <article className="analysis-primary-metric">
              <span>Elevación media</span>
              <strong>{formatMeters(elevationMean)}</strong>
            </article>
            <article className="analysis-primary-metric">
              <span>Pendiente media</span>
              <strong>{formatPercent(slopeMean)}</strong>
            </article>
            <article className="analysis-primary-metric">
              <span>Desnivel máximo</span>
              <strong>{formatMeters(maximumRelief)}</strong>
            </article>
            <article className="analysis-primary-metric">
              <span>Superficie ≤5 %</span>
              <strong>{formatPercent(gentleSlope?.percentage)}</strong>
              <small>de la superficie válida</small>
            </article>
          </div>

          <details className="analysis-results-section">
            <summary><span>Elevación</span><ChevronDown size={14} aria-hidden="true" /></summary>
            <dl className="analysis-stat-grid">
              {elevationMetrics(result).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
            </dl>
          </details>

          <details className="analysis-results-section">
            <summary><span>Pendientes</span><ChevronDown size={14} aria-hidden="true" /></summary>
            <dl className="analysis-stat-grid">
              {slopeMetrics(statistics.slope).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
            </dl>
            {statistics.slope.distribution && (
              <div className="analysis-slope-distribution" aria-label="Distribución de pendientes">
                {statistics.slope.distribution.categories.map((category, index) => (
                  <div className="analysis-distribution-row" key={category.id}>
                    <span>{category.label}</span>
                    <div className="analysis-distribution-track" aria-hidden="true">
                      <i style={{ width: `${Math.max(0, Math.min(100, category.percentage ?? 0))}%`, backgroundColor: SLOPE_CLASSES[index]?.color }} />
                    </div>
                    <strong>{formatPercent(category.percentage)}</strong>
                  </div>
                ))}
              </div>
            )}
          </details>

          <details className="analysis-results-section">
            <summary><span>Orientación de laderas</span><ChevronDown size={14} aria-hidden="true" /></summary>
            {statistics.aspect.distribution && (
              <div className="analysis-aspect-grid" aria-label="Distribución por orientación">
                {ASPECT_CLASSES.map((aspect) => {
                  const category = statistics.aspect.distribution?.categories.find((item) => item.id === `aspect-${aspect.direction.toLowerCase()}`);
                  return (
                    <div className="analysis-aspect-cell" key={aspect.direction} style={{ gridArea: aspectAreas[aspect.direction] }} title={`${aspect.label}: ${formatPercent(category?.percentage)}`}>
                      <span>{aspect.direction}</span><strong>{formatPercent(category?.percentage)}</strong>
                      <i style={{ width: `${Math.max(0, Math.min(100, category?.percentage ?? 0))}%`, backgroundColor: aspect.color }} aria-hidden="true" />
                    </div>
                  );
                })}
                {(() => {
                  const flat = statistics.aspect.distribution?.categories.find((item) => item.id === "aspect-flat");
                  return <div className="analysis-aspect-cell analysis-aspect-cell--flat" style={{ gridArea: "2 / 2" }} title={`Terreno plano: ${formatPercent(flat?.percentage)}`}><span>Plano</span><strong>{formatPercent(flat?.percentage)}</strong><i style={{ width: `${Math.max(0, Math.min(100, flat?.percentage ?? 0))}%`, backgroundColor: ASPECT_FLAT_COLOR }} aria-hidden="true" /></div>;
                })()}
              </div>
            )}
          </details>
        </>
      )}

      <details className="analysis-results-section analysis-data-section">
        <summary><span>Información de los datos</span><ChevronDown size={14} aria-hidden="true" /></summary>
        <dl className="analysis-data-list">
          <div><dt>Fuente</dt><dd>{result.source}</dd></div>
          <div><dt>Resolución</dt><dd>{result.resolution_m} m</dd></div>
          <div><dt>CRS</dt><dd>{result.horizontal_crs}</dd></div>
          <div><dt>Fecha del análisis</dt><dd>{new Intl.DateTimeFormat("es-ES", { dateStyle: "medium", timeStyle: "short" }).format(new Date(result.calculated_at))}</dd></div>
          <VariableCoverage label="Elevación válida" variable={statistics.elevation} />
          <VariableCoverage label="Pendiente válida" variable={statistics.slope} />
          <VariableCoverage label="Orientación válida" variable={statistics.aspect} />
          {warnings.length > 0 && (
            <div className="analysis-warnings">
              <dt>Advertencias</dt>
              {warnings.map((warning) => <dd key={warning}>{warning}</dd>)}
            </div>
          )}
        </dl>
      </details>
      <InfoTip label="Método y alcance del análisis">Resultados orientativos calculados sobre el polígono original con píxeles de 30 m. Las estadísticas incluyen los píxeles cuyo centro cae dentro del polígono; la cobertura se verifica mediante la huella de las celdas válidas. La orientación se expresa por direcciones; no se calcula una media angular.</InfoTip>
    </div>
  );
}

function PersistentAnalysisHistory({ context }: { context: PersistentAnalysisContext }) {
  const [open, setOpen] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const [items, setItems] = useState<PersistentAnalysisSummary[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<PersistentAnalysisDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  useEffect(() => {
    if (!dialog.current) return;
    if (open && !dialog.current.open) dialog.current.showModal();
    else if (!open && dialog.current.open) dialog.current.close();
  }, [open]);

  const loadPage = async () => {
    if (loading || nextOffset === null) return;
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    try {
      const page = await listPersistentAnalyses(context, { offset: nextOffset, currentOnly: false, signal: controller.signal });
      setItems((current) => [...current, ...page.items]);
      setNextOffset(page.next_offset);
    } catch (requestError) {
      setError(requestError instanceof Error ? requestError.message : "No se pudo cargar el historial.");
    } finally { setLoading(false); }
  };
  const openHistory = () => {
    setOpen(true);
    if (items.length === 0 && nextOffset !== null && !loading) void loadPage();
  };
  const openDetail = async (item: PersistentAnalysisSummary) => {
    const controller = new AbortController();
    setDetailLoading(true);
    setError(null);
    try { setDetail(await getPersistentAnalysis(context, item.id, controller.signal)); }
    catch (requestError) { setError(requestError instanceof Error ? requestError.message : "No se pudo recuperar el resultado histórico."); }
    finally { setDetailLoading(false); }
  };

  return (
    <section className="persistent-analysis-history">
      <Button variant="ghost" size="small" onClick={openHistory}>
        <History size={14} aria-hidden="true" /> Historial de análisis
      </Button>
      <dialog ref={dialog} className="analysis-detail-dialog" aria-labelledby="terrain-analysis-history-title" onClose={() => setOpen(false)}>
        <div className="analysis-detail-dialog__shell">
          <header className="analysis-detail-dialog__header">
            <div><span className="project-manager-eyebrow">ÁREA · TERRENO</span><h2 id="terrain-analysis-history-title">Historial de análisis</h2></div>
            <Button variant="ghost" size="small" aria-label="Cerrar historial" onClick={() => setOpen(false)}><X size={16} aria-hidden="true" /></Button>
          </header>
          <div className="analysis-detail-dialog__content persistent-analysis-history__content">
            {items.map((item) => (
              <article className="persistent-analysis-history__record" key={item.id}>
                <button type="button" className="persistent-analysis-history__item" onClick={() => void openDetail(item)}>
                  <span><strong>{new Intl.DateTimeFormat("es-ES", { dateStyle: "medium", timeStyle: "short" }).format(new Date(item.calculated_at))}</strong><small>Revisión {item.geometry_revision}{item.is_current ? (item.is_latest_current_for_type ? " · actual" : " · anterior de la revisión actual") : " · histórica"}{!item.compatible_with_current_analysis ? " · modelo analítico anterior" : ""}</small></span>
                  <small>{item.source} · {item.resolution_m} m · {item.data_status === "no_valid_data" ? "Sin datos válidos" : item.data_status === "partial_data" ? "Cobertura parcial" : item.data_status === "coverage_unverified" ? "Cobertura no verificada" : "Datos disponibles"}</small>
                </button>
                <details className="persistent-analysis-history__technical"><summary>Datos técnicos</summary><small>Identificador: {item.id} · Algoritmo: {item.analysis_algorithm_version}</small></details>
              </article>
            ))}
            {loading && <p className="area-analysis-message" role="status">Cargando historial…</p>}
            {error && <p className="area-analysis-message area-analysis-message--error" role="alert">{error}</p>}
            {!loading && items.length === 0 && !error && <p className="area-analysis-message">No hay análisis guardados.</p>}
            {nextOffset !== null && items.length > 0 && <Button variant="outline" size="small" onClick={() => void loadPage()} disabled={loading}>Cargar más</Button>}
            {detailLoading && <p className="area-analysis-message" role="status">Recuperando resultado…</p>}
            {detail && <div className="persistent-analysis-history__detail"><Results result={adaptPersistentAnalysis(detail)} historical /></div>}
          </div>
        </div>
      </dialog>
    </section>
  );
}

export function TerrainAnalysisPanel({ analysis, batchBusy = false, coordinatorBusy = false, onAnalyze, onResume, persistenceContext, hydration, onRetryHydration, onRetryPersistence }: TerrainAnalysisPanelProps) {
  const busy = analysis?.state === "submitting" || analysis?.state === "running";
  const needsGeometryRecalculation = analysis?.persistence?.errorCode === PERSISTED_TERRAIN_GEOMETRY_MISMATCH;
  const hasIncompatiblePersistentResult = analysis?.state === "completed"
    && analysis.result?.persistent !== undefined
    && analysis.result.persistent.compatible_with_current_analysis === false;
  const canAnalyze = !batchBusy && !coordinatorBusy && (!analysis || analysis.state === "idle" || analysis.state === "invalidated" || (analysis.state === "error" && analysis.retryMode === "submit") || hasIncompatiblePersistentResult);
  const canResume = !batchBusy && analysis?.state === "tracking-error" && analysis.retryMode === "resume";

  return (
    <section className="area-analysis-panel" aria-labelledby="area-analysis-title">
      <div className="area-analysis-heading">
        <h2 className="eyebrow" id="area-analysis-title">ANÁLISIS DEL TERRENO</h2>
        {analysis?.state === "completed" && <CheckCircle2 size={15} aria-label="Análisis completado" className="area-analysis-complete-icon" />}
      </div>

      {persistenceContext && <PersistentAnalysisHistory key={`${persistenceContext.projectId}:${persistenceContext.geometryId}`} context={persistenceContext} />}

      {hydration?.state === "loading" && <div className="area-analysis-status" role="status"><LoaderCircle size={15} className="spinner" aria-hidden="true" /><span>Recuperando el análisis guardado…</span></div>}
      {hydration?.state === "error" && <div className="analysis-notice analysis-notice--warning" role="status"><AlertCircle size={15} aria-hidden="true" /><span>{hydration.message ?? "No se pudo recuperar el análisis guardado."}</span>{onRetryHydration && <Button variant="ghost" size="small" onClick={onRetryHydration}>Reintentar</Button>}</div>}
      {hydration?.state === "none" && !analysis && <p className="area-analysis-hint">No hay análisis guardado para esta revisión.</p>}

      {canAnalyze && (
        <details className="analysis-secondary-actions">
          <summary>Solo topografía</summary>
          <Button variant="ghost" size="small" onClick={onAnalyze}>
            {analysis?.state === "error" ? <RefreshCw size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            {analysis?.state === "error" ? "Reintentar topografía" : "Analizar solo el terreno"}
          </Button>
        </details>
      )}

      {busy && (
        <div className="area-analysis-status" role="status" aria-live="polite">
          <LoaderCircle size={15} className="spinner" aria-hidden="true" />
          <div><strong>{analysis.stage ?? "En curso"}</strong><span>Puedes seguir usando el mapa.</span>{analysis.mode === "persistent" && <span>Si cambias de proyecto antes de confirmar el resultado, vuelve a abrirlo y solicita el mismo análisis para recuperar el trabajo.</span>}</div>
        </div>
      )}

      {batchBusy && !busy && analysis?.state !== "completed" && (
        <p className="area-analysis-message" role="status">Otro cálculo de terreno está en curso. Este análisis podrá iniciarse cuando termine.</p>
      )}

      {(analysis?.state === "idle" || analysis?.state === "invalidated") && analysis.message && <p className="area-analysis-message">{analysis.message}</p>}
      {analysis?.mode === "temporary" && analysis.state === "completed" && <p className="analysis-persistence-badge">Resultado temporal · no guardado</p>}
      {analysis?.mode === "persistent" && analysis.persistence?.state === "pending" && <p className="analysis-persistence-badge">Resultado pendiente de guardar</p>}
      {analysis?.persistence?.state === "saving" && <p className="analysis-persistence-badge" role="status"><LoaderCircle size={13} className="spinner" aria-hidden="true" /> Guardando resultado…</p>}
      {analysis?.persistence?.state === "error" && <div className="analysis-notice analysis-notice--warning" role="alert">
        <AlertCircle size={15} aria-hidden="true" />
        <span>{needsGeometryRecalculation
          ? analysis.persistence.errorMessage
          : `El resultado está calculado, pero no se guardó. ${analysis.persistence.errorMessage ?? ""}`}</span>
        {needsGeometryRecalculation
          ? <Button variant="ghost" size="small" disabled={batchBusy || coordinatorBusy} onClick={onAnalyze}>Recalcular solo topografía</Button>
          : onRetryPersistence && <Button variant="ghost" size="small" onClick={() => onRetryPersistence("retry")}>Reintentar guardado</Button>}
      </div>}
      {analysis?.persistence?.state === "uncertain" && <div className="analysis-notice analysis-notice--warning" role="alert"><AlertCircle size={15} aria-hidden="true" /><span>No se pudo confirmar el guardado. Comprueba el historial antes de reenviar.</span>{onRetryPersistence && <Button variant="ghost" size="small" onClick={() => onRetryPersistence("check")}>Comprobar guardado</Button>}</div>}
      {analysis?.result?.persistent?.compatible_with_current_analysis === false && <div className="analysis-notice analysis-notice--warning" role="status"><AlertCircle size={15} aria-hidden="true" /><span>Resultado de una versión analítica anterior. Consulta sus valores, pero no se usará en la comparación vigente.</span></div>}
      {analysis?.state === "error" && (
        <div className="analysis-notice analysis-notice--warning" role="alert">
          <AlertCircle size={15} aria-hidden="true" /><span>{analysis.message}</span>
        </div>
      )}
      {analysis?.state === "error" && analysis.result && <p className="area-analysis-message" role="status">Se conserva el último resultado vigente; este intento no lo sustituyó.</p>}
      {analysis?.state === "tracking-error" && (
        <div className="analysis-notice analysis-notice--warning" role="alert">
          <AlertCircle size={15} aria-hidden="true" />
          <span>{analysis.message}</span>
          {canResume && <Button variant="ghost" size="small" onClick={onResume}>Reanudar seguimiento</Button>}
        </div>
      )}

      {analysis?.result && <Results result={analysis.result} />}
    </section>
  );
}
