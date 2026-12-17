import { protectedFetch } from "../auth/protectedFetch.ts";
import { appPath } from "@/lib/app-path";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Box, Eye, EyeOff, Info, LocateFixed, LoaderCircle, RefreshCw, X } from "lucide-react";
import { InfoTooltip } from "@/components/InfoTooltip";
import GeoJSON from "ol/format/GeoJSON.js";
import { formatArea, formatDistance, getGeometryInfo } from "@/lib/geometry-metrics";
import type { DssDecisionResult, DssIssueAlternative, DssIssueCriterion } from "@/hooks/useDssIssueAlternatives";

type Props = {
  issueId: string;
  issueName: string | null; alternatives: DssIssueAlternative[]; criteria: DssIssueCriterion[];
  decisionResult?: DssDecisionResult;
  status: "idle" | "loading" | "ready" | "error"; error: string | null;
  selectedId: string | null; visibleIds: Set<string>;
  onSelect: (id: string) => void; onToggleVisibility: (id: string) => void;
  onFocus: (id: string) => void; onRetry: () => void;
  onOpenModel: (model: { alternativeId: string; name: string; areaM2: number; analysisId: string; origin: "published_analysis" | "current_visualization" }) => void;
  onRegisterModelNavigation?: (navigate: ((id: string) => void) | null) => void;
};
type DetailRecord = Record<string, unknown>;
type AlternativeDetails = {
  alternative: { id: string; name: string; description: string | null };
  geometry: { type: string; coordinates: unknown };
  geometryRevision: number | null;
  publicationId: string;
  publicationCreatedAt: string | null;
  analysisSnapshots: Array<{
    analysis_id: string;
    analysis_job_id?: string | null;
    geometry_revision?: number;
    availability: string;
    analysis_type?: string;
    analysis_schema_version?: string;
    analysis_algorithm_version?: string;
    source?: string | null;
    resolution_m?: number | null;
    horizontal_crs?: string | null;
    data_status?: string;
    calculated_at?: string | null;
    result_payload?: DetailRecord;
    provenance?: DetailRecord;
  }>;
  solarAnalysisSnapshots?: Array<{
    snapshot_id: string;
    criterion_id: string;
    product_id: string;
    source: string;
    plane: string;
    period: string;
    unit: string;
    grid_resolution_degrees?: number | null;
    algorithm_version: string;
    data_status: string;
    calculated_at: string | null;
    saved_at: string | null;
    result: DetailRecord;
    geometry_identity?: DetailRecord;
  }>;
};
type ModelState = { status: "preparing"; stage: string } | { status: "error"; message: string } | { status: "ready"; analysisId: string; origin: "published_analysis" | "current_visualization" };
const COLORS = ["#134f8a", "#d97706", "#008c86", "#7c3aed", "#c2415b", "#475569", "#65a30d", "#0369a1"];
const VARIABLE_LABELS: Record<string, string> = { elevation: "Elevación", slope: "Pendiente", aspect: "Orientación de laderas" };
const STAT_LABELS: Record<string, string> = {
  minimum: "Mínimo", maximum: "Máximo", mean: "Media", median: "Mediana",
  standard_deviation: "Desviación estándar", range: "Rango", maximum_relief_m: "Relieve máximo",
};
const PROVENANCE_LABELS: Record<string, string> = {
  provider: "Proveedor", product: "Producto", elevation_model: "Modelo de elevación",
  source_resolution_m: "Resolución de origen", processing_resolution_m: "Resolución de proceso",
  vertical_reference: "Referencia vertical", horizontal_crs: "Sistema de coordenadas",
  horizontal_units: "Unidad horizontal", vertical_units: "Unidad vertical",
  derivative_algorithm: "Algoritmo de derivadas", derivative_configuration_version: "Versión de configuración",
  zonal_statistics_schema_version: "Esquema estadístico", analysis_configuration_version: "Configuración del análisis",
  pixel_inclusion: "Inclusión de píxeles", reproducibility_limit: "Límite de reproducibilidad",
};
const DATA_STATUS_LABELS: Record<string, string> = {
  available: "Disponible",
  complete: "Completo",
  partial_data: "Cobertura parcial",
  no_valid_data: "Sin datos válidos",
  no_data: "Sin datos",
  coverage_unverified: "Cobertura no verificada",
  insufficient_data: "Datos insuficientes",
  not_applicable: "No aplicable",
  pending: "Pendiente",
  unavailable: "No disponible",
};
const WARNING_LABELS: Record<string, string> = {
  "No positive-area valid raster cells intersect the geometry.": "No hay celdas solares válidas en esta geometría.",
  "Part of the geometry is outside the product extent or overlaps NoData.": "Parte de la geometría queda fuera del producto o coincide con zonas sin datos.",
  "Part of the geometry lies outside the product extent.": "Parte de la geometría queda fuera de la cobertura del producto.",
  "Some intersected native cells have NoData or an invalid raster mask.": "Algunas celdas intersectadas no contienen datos válidos.",
  "Valid raster cells do not cover the full polygon footprint.": "Los datos ráster no cubren toda la superficie.",
  "Exact valid-pixel coverage could not be verified within the resource limit.": "No se pudo verificar la cobertura exacta de los píxeles.",
  "Polygon surface and included pixel surface are approximate; pixel inclusion uses pixel centers.": "La superficie muestreada es aproximada y usa el centro de cada píxel.",
};
const SINGLE_CELL_WARNING = "One native raster cell represents the valid surface; full coverage does not describe within-cell variability.";

function record(value: unknown): DetailRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as DetailRecord : null;
}
function formatNumber(value: unknown, unit = "") {
  return typeof value === "number" && Number.isFinite(value)
    ? new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 }).format(value) + (unit ? ` ${unit}` : "")
    : "—";
}
function formatDate(value: string | null | undefined) {
  if (!value) return "No disponible";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? value : new Intl.DateTimeFormat("es-ES", { dateStyle: "medium", timeStyle: "short" }).format(date);
}
function historicalStatusLabel(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return "No disponible";
  return DATA_STATUS_LABELS[value.toLowerCase()] ?? "Estado no disponible";
}
function historicalWarningLabel(value: unknown) {
  const warning = String(value);
  const prefixed = warning.match(/^(elevation|slope|aspect):\s*(.*)$/i);
  const prefixLabels: Record<string, string> = { elevation: "Elevación", slope: "Pendiente", aspect: "Orientación" };
  const message = prefixed?.[2] ?? warning;
  const translated = WARNING_LABELS[message];
  if (translated) return prefixed ? `${prefixLabels[prefixed[1].toLowerCase()]}: ${translated}` : translated;
  const noValid = message.match(/^No valid (elevation|slope|aspect) pixels intersect the polygon\.$/i);
  if (noValid) return `No hay píxeles válidos de ${prefixLabels[noValid[1].toLowerCase()]} en esta superficie.`;
  const partial = message.match(/^Only (\d+) of (\d+) included (elevation|slope|aspect) pixels contain valid data\.$/i);
  if (partial) return `Solo ${partial[1]} de ${partial[2]} píxeles incluidos de ${prefixLabels[partial[3].toLowerCase()]} contienen datos válidos.`;
  const excluded = message.match(/^(\d+) (negative slope|out-of-range aspect) pixels were excluded as invalid\.$/i);
  if (excluded) return `Se excluyeron ${excluded[1]} píxeles no válidos de ${excluded[2] === "negative slope" ? "pendiente" : "orientación"}.`;
  const oneSample = message.match(/^One valid (elevation|slope|aspect) sample represents the source at its native resolution; spatial variability cannot be assessed\.$/i);
  if (oneSample) return `Una muestra nativa de ${prefixLabels[oneSample[1].toLowerCase()]} no permite evaluar la variación espacial.`;
  return warning;
}
function detailErrorMessage(payload: unknown, fallback: string) {
  const detail = record(payload)?.detail;
  if (typeof detail === "string") return detail;
  if (record(detail) && typeof record(detail)?.message === "string") return String(record(detail)?.message);
  return fallback;
}

function geometryInfoForPublishedSnapshot(geometry: AlternativeDetails["geometry"]) {
  try {
    const parsed = new GeoJSON().readGeometry(geometry as never, {
      dataProjection: "EPSG:4326",
      featureProjection: "EPSG:3857",
    });
    return parsed ? getGeometryInfo(parsed, "EPSG:3857") : null;
  } catch {
    return null;
  }
}

async function issueFetch(url: string, init: RequestInit, signal: AbortSignal): Promise<Response> {
  const request = () => protectedFetch(url, { ...init, credentials: "include", cache: "no-store", signal });
  let response = await request();
  if (response.status === 401) {
    const refreshed = await fetch(appPath("/dss-auth/refresh"), { credentials: "include", cache: "no-store", signal });
    if (refreshed.ok) response = await request();
  }
  return response;
}

function VariableStatistics({ name, value }: { name: string; value: unknown }) {
  const variable = record(value);
  if (!variable) return null;
  const statistics = record(variable.statistics);
  const quality = record(variable.quality);
  const distribution = record(variable.distribution);
  const categories = Array.isArray(distribution?.categories) ? distribution.categories.map(record).filter((item): item is DetailRecord => item !== null) : [];
  const unit = typeof variable.unit === "string" ? variable.unit : "";
  return <section className="dss-alternative-variable">
    <header><strong>{VARIABLE_LABELS[name] ?? name}</strong><span className={variable.status === "available" ? "is-available" : ""}>{unit ? `Unidad: ${unit} · ` : ""}{historicalStatusLabel(variable.status)}</span></header>
    {statistics && <dl className="dss-alternative-detail-grid">
      {Object.entries(STAT_LABELS).filter(([key]) => typeof statistics[key] === "number").map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{formatNumber(statistics[key], unit)}</dd></div>)}
    </dl>}
    {quality && <dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
      <div><dt>Cobertura válida</dt><dd>{formatNumber(quality.valid_coverage_percent, "%")}</dd></div>
      <div><dt>Píxeles válidos</dt><dd>{formatNumber(quality.valid_pixel_count)} / {formatNumber(quality.included_pixel_count)}</dd></div>
      <div><dt>Superficie muestreada</dt><dd>{typeof quality.valid_surface_area_m2 === "number" ? formatArea(quality.valid_surface_area_m2) : "—"}</dd></div>
      <div><dt>Resolución</dt><dd>{formatNumber(record(quality.resolution_m)?.x, "m")} × {formatNumber(record(quality.resolution_m)?.y, "m")}</dd></div>
      <div><dt>CRS</dt><dd>{String(quality.crs ?? "—")}</dd></div>
      <div><dt>Fuente</dt><dd>{String(quality.source ?? "—")}</dd></div>
    </dl>}
    {categories.length > 0 && <div className="dss-alternative-categories" aria-label={`Distribución de ${VARIABLE_LABELS[name] ?? name}`}>
      {categories.map((category) => <div key={String(category.id)}><span>{String(category.label ?? category.id)}</span><strong>{formatNumber(category.percentage, "%")}</strong><small>{formatNumber(category.pixel_count)} px</small></div>)}
    </div>}
    {Array.isArray(variable.warnings) && variable.warnings.length > 0 && <ul className="dss-alternative-warnings">{variable.warnings.map((warning, index) => <li key={index}>{historicalWarningLabel(warning)}</li>)}</ul>}
  </section>;
}

function coordinatesOf(value: unknown, output: number[][] = []): number[][] {
  if (!Array.isArray(value)) return output;
  if (value.length >= 2 && typeof value[0] === "number" && typeof value[1] === "number") output.push([value[0], value[1]]);
  else value.forEach((child) => coordinatesOf(child, output));
  return output;
}
function pathForPoints(points: number[][], project: (point: number[]) => number[], closed = false) {
  const path = points.map((point, index) => {
    const [x, y] = project(point);
    return (index ? "L" : "M") + x.toFixed(1) + " " + y.toFixed(1);
  }).join(" ");
  return path && closed ? path + " Z" : path;
}

function pathsForGeometry(type: string, coordinates: unknown, project: (point: number[]) => number[]): string[] {
  if (type === "Polygon" && Array.isArray(coordinates)) {
    return coordinates.map((ring) => pathForPoints(coordinatesOf(ring), project, true)).filter(Boolean);
  }
  if (type === "MultiPolygon" && Array.isArray(coordinates)) {
    return coordinates.flatMap((polygon) => pathsForGeometry("Polygon", polygon, project));
  }
  if (type === "MultiLineString" && Array.isArray(coordinates)) {
    return coordinates.map((line) => pathForPoints(coordinatesOf(line), project)).filter(Boolean);
  }
  if (type === "LineString") return [pathForPoints(coordinatesOf(coordinates), project)].filter(Boolean);
  return [pathForPoints(coordinatesOf(coordinates), project)].filter(Boolean);
}

function GeometryThumbnail({ alternative, color }: { alternative: DssIssueAlternative; color: string }) {
  const geometry = alternative.geometry;
  const points = coordinatesOf(geometry?.coordinates);
  if (!points.length) return <div className="dss-geometry-thumb dss-geometry-thumb--manual" aria-label="Alternativa manual sin geometría">—</div>;
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
  const spanX = maxX - minX || 1, spanY = maxY - minY || 1;
  const project = ([x, y]: number[]) => [5 + ((x - minX) / spanX) * 34, 5 + (1 - (y - minY) / spanY) * 24];
  if (geometry?.type === "Point" || geometry?.type === "MultiPoint") {
    return <svg className="dss-geometry-thumb" viewBox="0 0 44 34" role="img" aria-label={"Geometría de " + alternative.name}>
      {points.map((point, index) => {
        const [x, y] = project(point);
        return <circle key={index} cx={x} cy={y} r="3.5" fill={color} stroke="white" strokeWidth="1.5" />;
      })}
    </svg>;
  }
  const isArea = geometry?.type === "Polygon" || geometry?.type === "MultiPolygon";
  const paths = pathsForGeometry(geometry?.type ?? "", geometry?.coordinates, project);
  return <svg className="dss-geometry-thumb" viewBox="0 0 44 34" role="img" aria-label={"Geometría de " + alternative.name}>
    {paths.map((path, index) => <path key={index} d={path} fill={isArea ? color + "35" : "none"} fillRule="evenodd" stroke={color} strokeWidth="2" strokeLinejoin="round" />)}
  </svg>;
}
function displayValue(value: number | null, unit: string, status: string) {
  if (status !== "available" || typeof value !== "number" || !Number.isFinite(value)) return "—";
  return new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 }).format(value) + (unit ? " " + unit : "");
}

export function DssIssueAlternativesPanel(props: Props) {
  const { issueId, issueName, alternatives, criteria, decisionResult, status, error, selectedId, visibleIds, onSelect, onToggleVisibility, onFocus, onRetry, onOpenModel, onRegisterModelNavigation } = props;
  const [detailState, setDetailState] = useState<{ alternativeId: string; status: "loading" } | { alternativeId: string; status: "ready"; data: AlternativeDetails } | { alternativeId: string; status: "error"; message: string } | null>(null);
  const [modelStates, setModelStates] = useState<Record<string, ModelState>>({});
  const detailAbortRef = useRef<AbortController | null>(null);
  const modelAbortRef = useRef(new Map<string, AbortController>());
  const detailDialogRef = useRef<HTMLElement>(null);
  const showingDetails = detailState !== null && status !== "error";
  useEffect(() => {
    if (!showingDetails) return;
    const previous = document.activeElement;
    detailDialogRef.current?.querySelector("button")?.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  }, [showingDetails]);
  useEffect(() => {
    if (status !== "error") return;
    detailAbortRef.current?.abort();
    modelAbortRef.current.forEach((controller) => controller.abort());
    setDetailState(null);
    setModelStates({});
  }, [status]);
  useEffect(() => () => {
    detailAbortRef.current?.abort();
    modelAbortRef.current.forEach((controller) => controller.abort());
  }, []);

  const openDetails = async (alternative: DssIssueAlternative) => {
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    setDetailState({ alternativeId: alternative.id, status: "loading" });
    try {
      const response = await issueFetch(`/api/dss/issues/${encodeURIComponent(issueId)}/alternatives/${encodeURIComponent(alternative.id)}`, { method: "GET" }, controller.signal);
      const payload = await response.json().catch(() => ({}));
      if (response.status === 403) onRetry();
      if (!response.ok) throw new Error(detailErrorMessage(payload, response.status === 403 ? "No tienes permiso para consultar este problema." : "No se pudieron recuperar los datos publicados."));
      if (!controller.signal.aborted) setDetailState({ alternativeId: alternative.id, status: "ready", data: payload as AlternativeDetails });
    } catch (reason) {
      if (!controller.signal.aborted) setDetailState({ alternativeId: alternative.id, status: "error", message: reason instanceof Error ? reason.message : "No se pudieron recuperar los datos publicados." });
    }
  };

  const viewModel = useCallback(async (alternative: DssIssueAlternative) => {
    const existing = modelStates[alternative.id];
    if (existing?.status === "ready") {
      onOpenModel({ alternativeId: alternative.id, name: alternative.name, areaM2: alternative.areaM2 ?? 0, analysisId: existing.analysisId, origin: existing.origin });
      return;
    }
    if (modelAbortRef.current.has(alternative.id)) return;
    const controller = new AbortController();
    modelAbortRef.current.set(alternative.id, controller);
    const setState = (next: ModelState) => setModelStates((current) => ({ ...current, [alternative.id]: next }));
    try {
      setState({ status: "preparing", stage: "Comprobando análisis publicado…" });
      const endpoint = `/api/dss/issues/${encodeURIComponent(issueId)}/alternatives/${encodeURIComponent(alternative.id)}/terrain-model`;
      const startResponse = await issueFetch(endpoint, { method: "POST" }, controller.signal);
      const started = await startResponse.json().catch(() => ({}));
      if (startResponse.status === 403) onRetry();
      if (!startResponse.ok) throw new Error(detailErrorMessage(started, startResponse.status === 409 ? "El procesamiento está ocupado. Inténtalo de nuevo más tarde." : "No se pudo preparar el modelo de terreno."));
      const analysisId = String(started.analysis_id ?? "");
      const origin = started.model_origin === "published_analysis" ? "published_analysis" : "current_visualization";
      if (!/^[a-f\d]{16}$/i.test(analysisId)) throw new Error("El servidor devolvió una referencia de modelo no válida.");
      let statusPayload = started as DetailRecord;
      while (statusPayload.status !== "completed") {
        if (statusPayload.status === "failed") throw new Error(detailErrorMessage(statusPayload.error, "No hay datos topográficos adecuados para esta alternativa."));
        setState({ status: "preparing", stage: String(statusPayload.stage ?? "Preparando terreno…") });
        await new Promise<void>((resolve, reject) => {
          const timeout = window.setTimeout(resolve, 1500);
          controller.signal.addEventListener("abort", () => {
            window.clearTimeout(timeout);
            reject(new DOMException("Aborted", "AbortError"));
          }, { once: true });
        });
        const statusResponse = await issueFetch(`${endpoint}/${encodeURIComponent(analysisId)}?status_only=true`, { method: "GET" }, controller.signal);
        statusPayload = await statusResponse.json().catch(() => ({})) as DetailRecord;
        if (statusResponse.status === 403) onRetry();
        if (!statusResponse.ok) throw new Error(detailErrorMessage(statusPayload, "No se pudo consultar el estado del terreno."));
      }
      if (statusPayload.data_status === "no_valid_data" || statusPayload.data_status === "no_data") throw new Error("No hay cobertura topográfica válida para esta alternativa.");
      const ready = { status: "ready", analysisId, origin } as const;
      setState(ready);
      onOpenModel({ alternativeId: alternative.id, name: alternative.name, areaM2: alternative.areaM2 ?? 0, analysisId, origin });
    } catch (reason) {
      if (!controller.signal.aborted) setState({ status: "error", message: reason instanceof Error ? reason.message : "No se pudo preparar el terreno." });
    } finally {
      if (modelAbortRef.current.get(alternative.id) === controller) modelAbortRef.current.delete(alternative.id);
    }
  }, [issueId, modelStates, onOpenModel, onRetry]);
  const navigateModel = useCallback((id: string) => {
    const alternative = alternatives.find((item) => item.id === id
      && (item.geometry?.type === "Polygon" || item.geometry?.type === "MultiPolygon"));
    if (alternative) void viewModel(alternative);
  }, [alternatives, viewModel]);
  useEffect(() => {
    onRegisterModelNavigation?.(navigateModel);
    return () => onRegisterModelNavigation?.(null);
  }, [navigateModel, onRegisterModelNavigation]);
  return <section className="dss-issue-panel" aria-label="Alternativas del problema">
    <div className="dss-issue-panel__intro">
      <strong>{issueName || "Issue"}</strong>
      <span>Solo lectura</span>
    </div>
    {status === "loading" && <div className="dss-issue-panel__state" role="status"><LoaderCircle className="spinner" size={16} /> Cargando datos publicados…</div>}
    {status === "error" && <div className="dss-issue-panel__state dss-issue-panel__state--error" role="alert"><AlertCircle size={16} /><span>{error}</span><button type="button" onClick={onRetry} aria-label="Reintentar"><RefreshCw size={15} /></button></div>}
    {status === "ready" && <>
      <div className="dss-issue-panel__subheading">ALTERNATIVAS <span>{alternatives.length}</span></div>
      <div className="dss-issue-alternative-list">
        {alternatives.map((alternative, index) => {
          const color = COLORS[index % COLORS.length], visible = visibleIds.has(alternative.id);
          const modelState = modelStates[alternative.id];
          const hasPolygon = alternative.geometry?.type === "Polygon" || alternative.geometry?.type === "MultiPolygon";
          return <article key={alternative.id} className={"dss-issue-alternative" + (selectedId === alternative.id ? " dss-issue-alternative--selected" : "")}>
            <GeometryThumbnail alternative={alternative} color={color} />
            <button className="dss-issue-alternative__select" type="button" onClick={() => onSelect(alternative.id)} aria-pressed={selectedId === alternative.id}>
              <span className="dss-issue-alternative__name">{alternative.name}</span>
              {alternative.sourceName && alternative.sourceName !== alternative.name && <small>{alternative.sourceName}</small>}
            </button>
            {alternative.geographic && <>
              <button className="dss-issue-icon-button" type="button" onClick={() => onToggleVisibility(alternative.id)} aria-label={visible ? "Ocultar " + alternative.name : "Mostrar " + alternative.name} title={visible ? "Ocultar" : "Mostrar"}>{visible ? <Eye size={16} /> : <EyeOff size={16} />}</button>
              <button className="dss-issue-icon-button" type="button" onClick={() => onFocus(alternative.id)} aria-label={"Localizar " + alternative.name} title="Localizar"><LocateFixed size={16} /></button>
              <div className="dss-issue-alternative__actions">
                <button type="button" onClick={() => { void openDetails(alternative); }}><Info size={13} aria-hidden="true" /> Ver detalles</button>
                {hasPolygon && <button type="button" onClick={() => { void viewModel(alternative); }} disabled={modelState?.status === "preparing"}>
                  {modelState?.status === "preparing" ? <><LoaderCircle size={13} className="spinner" aria-hidden="true" /> {modelState.stage}</> : <><Box size={13} aria-hidden="true" /> Ver modelo 3D</>}
                </button>}
              </div>
              {modelState?.status === "error" && <p className="dss-issue-model-error" role="alert">{modelState.message}</p>}
            </>}
          </article>;
        })}
      </div>
      {decisionResult?.version === 1 && <details className="dss-issue-comparison">
        <summary>Resultado de la decisión <span>{decisionResult.ranking.length}</span></summary>
        {decisionResult.discriminates === false && <p role="status">Los criterios no distinguen las alternativas. Todas comparten posición.</p>}
        <div className="dss-issue-matrix-wrap"><table className="dss-issue-matrix">
          <thead><tr><th>Posición</th><th>Alternativa</th><th>Puntuación</th></tr></thead>
          <tbody>{decisionResult.ranking.map((item) => <tr key={item.alternativeId}>
            <td>{item.rank}</td><th>{item.name}</th>
            <td title={String(item.score)}>{new Intl.NumberFormat("es-ES", { maximumFractionDigits: 6 }).format(item.score)}</td>
          </tr>)}</tbody>
        </table></div>
        <div className="dss-issue-matrix-wrap"><table className="dss-issue-matrix">
          <thead><tr><th>Criterio</th><th>Modalidad</th><th>Peso</th></tr></thead>
          <tbody>{decisionResult.criteria.map((item) => <tr key={item.id}>
            <th>{item.name}{item.unit && <small>{item.unit}</small>}</th>
            <td>{item.evaluationMode === "objective" ? "Objetiva" : "Experta"}</td>
            <td title={String(item.weight)}>{new Intl.NumberFormat("es-ES", { style: "percent", maximumFractionDigits: 3 }).format(item.weight)}</td>
          </tr>)}</tbody>
        </table></div>
      </details>}
      {criteria.length ? <details className="dss-issue-comparison">
        <summary>Comparar criterios <span>{criteria.length}</span></summary>
        <div className="dss-issue-matrix-wrap"><table className="dss-issue-matrix">
        <thead><tr><th>Criterio</th>{alternatives.map((alternative) => <th key={alternative.id}>{alternative.name}</th>)}</tr></thead>
        <tbody>{criteria.map((criterion) => <tr key={criterion.id}>
          <th title={criterion.description || criterion.name}>{criterion.name}<small>{criterion.unit}</small></th>
          {alternatives.map((alternative) => {
            const entry = criterion.values.find((item) => item.alternativeId === alternative.id);
            return <td key={alternative.id}>{entry ? displayValue(entry.value, entry.unit, entry.status) : "—"}</td>;
          })}
        </tr>)}</tbody>
      </table></div></details> : <p className="dss-issue-panel__empty">Sin criterios geográficos</p>}
    </>}
    {status !== "error" && detailState && <div className="dss-alternative-detail-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDetailState(null); }}>
      <section ref={detailDialogRef} className="dss-alternative-detail-dialog" role="dialog" aria-modal="true" aria-labelledby="dss-alternative-detail-title" onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) {
          event.stopPropagation();
          detailAbortRef.current?.abort();
          setDetailState(null);
        }
        if (event.key === "Tab") {
          const focusable = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("button, summary, a[href]"))
            .filter((element) => element.getClientRects().length > 0);
          const edge = event.shiftKey ? focusable[0] : focusable.at(-1);
          if (document.activeElement === edge) {
            event.preventDefault();
            (event.shiftKey ? focusable.at(-1) : focusable[0])?.focus();
          }
        }
      }}>
        <header><div><h2 id="dss-alternative-detail-title">{detailState.status === "ready" ? detailState.data.alternative.name : alternatives.find((item) => item.id === detailState.alternativeId)?.name ?? "Alternativa"}</h2></div><button type="button" aria-label="Cerrar detalles" onClick={() => { detailAbortRef.current?.abort(); setDetailState(null); }}><X size={18} /></button></header>
        <div className="dss-alternative-detail-content">
          {detailState.status === "loading" && <div className="dss-issue-panel__state" role="status"><LoaderCircle className="spinner" size={16} /> Recuperando estadísticas archivadas…</div>}
          {detailState.status === "error" && <p className="dss-issue-model-error" role="alert">{detailState.message}</p>}
          {detailState.status === "ready" && <>
            {(() => {
              const geometryInfo = geometryInfoForPublishedSnapshot(detailState.data.geometry);
              return <>

            {detailState.data.alternative.description && <p className="dss-alternative-detail-intro">{detailState.data.alternative.description}</p>}
            <section className="dss-alternative-variable">
              <header><strong>Geometría</strong><InfoTooltip label="Procedencia de la geometría">El Issue conserva la geometría fijada al crearse. El mapa base y el relieve del visor general son actuales.</InfoTooltip></header>
              <dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
                {geometryInfo?.kind === "Area" && <>
                  <div><dt>Superficie geodésica</dt><dd>{formatArea(geometryInfo.area)}</dd></div>
                  <div><dt>Perímetro geodésico</dt><dd>{formatDistance(geometryInfo.perimeter)}</dd></div>
                  <div><dt>Vértices</dt><dd>{formatNumber(geometryInfo.vertices)}</dd></div>
                  <div><dt>Componentes</dt><dd>{formatNumber(geometryInfo.polygonCount)}</dd></div>
                </>}
                {geometryInfo?.kind === "LineString" && <>
                  <div><dt>Longitud geodésica</dt><dd>{formatDistance(geometryInfo.length)}</dd></div>
                  <div><dt>Vértices</dt><dd>{formatNumber(geometryInfo.vertices)}</dd></div>
                </>}
                {geometryInfo?.kind === "Point" && <>
                  <div><dt>Longitud</dt><dd>{formatNumber(geometryInfo.longitude, "°")}</dd></div>
                  <div><dt>Latitud</dt><dd>{formatNumber(geometryInfo.latitude, "°")}</dd></div>
                </>}
                <div><dt>Fuente geométrica</dt><dd>{alternatives.find((item) => item.id === detailState.alternativeId)?.sourceName ?? "Snapshot del Issue"}</dd></div>
              </dl>
            </section>
            {detailState.data.analysisSnapshots.length === 0 && !(detailState.data.solarAnalysisSnapshots?.length)
              && <p className="dss-issue-panel__empty">Sin análisis zonal archivado</p>}
            {detailState.data.analysisSnapshots.map((analysis) => {
              const result = record(analysis.result_payload);
              const provenance = record(analysis.provenance);
              const pixelInclusion = record(result?.pixel_inclusion);
              const crs = record(result?.crs);
              return <section className="dss-alternative-analysis" key={analysis.analysis_id}>
                <header><strong>Estadísticas zonales archivadas</strong><span>{analysis.availability === "available" ? "Resultado publicado" : "Resultado no disponible"}</span></header>
                <p className="dss-alternative-analysis__meta">{analysis.source ?? "Fuente no indicada"} · {analysis.resolution_m !== null && analysis.resolution_m !== undefined ? `${formatNumber(analysis.resolution_m, "m")} · ` : ""}{analysis.horizontal_crs ?? "CRS no indicado"} · {formatDate(analysis.calculated_at)}</p>
                {result && <>
                  <dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
                    <div><dt>Superficie geométrica</dt><dd>{typeof result.polygon_area_m2 === "number" ? formatArea(result.polygon_area_m2) : "—"}</dd></div>
                    <div><dt>Píxeles incluidos</dt><dd>{formatNumber(pixelInclusion?.included_pixel_count)}</dd></div>
                    <div><dt>Superficie muestreada</dt><dd>{typeof pixelInclusion?.included_surface_area_m2 === "number" ? formatArea(pixelInclusion.included_surface_area_m2) : "—"}</dd></div>
                    <div><dt>Cobertura ráster</dt><dd>{formatNumber(pixelInclusion?.raster_coverage_percent, "%")}</dd></div>
                    <div><dt>CRS / resolución</dt><dd>{String(crs?.code ?? "—")} · {formatNumber(record(crs?.resolution_m)?.x, "m")} × {formatNumber(record(crs?.resolution_m)?.y, "m")}</dd></div>
                    <div><dt>Inclusión espacial</dt><dd>{String(pixelInclusion?.method ?? "—")}</dd></div>
                  </dl>
                  {Object.keys(VARIABLE_LABELS).map((key) => result[key] ? <VariableStatistics key={key} name={key} value={result[key]} /> : null)}
                  {Array.isArray(result.warnings) && result.warnings.length > 0 && <ul className="dss-alternative-warnings">{result.warnings.map((warning, index) => <li key={index}>{historicalWarningLabel(warning)}</li>)}</ul>}
                </>}
                {provenance && <details className="dss-alternative-provenance"><summary>Procedencia y método</summary><dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
                  {Object.entries(PROVENANCE_LABELS).filter(([key]) => provenance[key] !== undefined && provenance[key] !== null).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{typeof provenance[key] === "object" ? JSON.stringify(provenance[key]) : String(provenance[key])}</dd></div>)}
                  <div><dt>Estado de datos</dt><dd>{historicalStatusLabel(analysis.data_status)}</dd></div>
                </dl></details>}
              </section>;
            })}
            {(detailState.data.solarAnalysisSnapshots ?? []).map((analysis) => {
              const statistics = record(analysis.result.statistics);
              const coverage = record(analysis.result.coverage);
              const quality = record(analysis.result.quality);
              const representativeness = record(analysis.result.representativeness);
              const singleCell = representativeness?.state === "single_cell" || quality?.valid_cell_count === 1;
              const solarWarnings = (Array.isArray(analysis.result.warnings) ? analysis.result.warnings : [])
                .filter((warning) => String(warning) !== SINGLE_CELL_WARNING);
              const plane = analysis.plane === "optimal_surface_tilt" ? "inclinación óptima del producto" : "horizontal";
              return <section className="dss-alternative-analysis dss-alternative-analysis--solar" key={analysis.snapshot_id}>
                <header><strong>Irradiación solar histórica</strong><span>Resultado publicado · solo lectura</span></header>
                <p className="dss-alternative-analysis__meta">PVGIS 6 · {analysis.source} · plano {plane} · {analysis.period} · {formatDate(analysis.calculated_at)}</p>
                <dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
                  <div><dt>Media anual ponderada</dt><dd>{formatNumber(statistics?.weighted_mean, "kWh/m²/año")}</dd></div>
                  <div><dt>Cobertura válida</dt><dd>{formatNumber(coverage?.valid_surface_percent, "%")}</dd></div>
                  <div><dt>Celdas válidas</dt><dd>{formatNumber(quality?.valid_cell_count)}</dd></div>
                  <div><dt>Representatividad</dt><dd>{singleCell ? <>Una celda nativa <InfoTooltip label="Representatividad solar">La superficie válida está representada por una única celda solar nativa. El resultado estima su irradiación media, pero no distingue pequeñas variaciones dentro del terreno.</InfoTooltip></> : representativeness?.state === "multiple_cells" ? "Varias celdas" : "No disponible"}</dd></div>
                  <div><dt>Estado</dt><dd>{historicalStatusLabel(analysis.data_status)}</dd></div>
                </dl>
                <p className="dss-alternative-analysis__meta">Este resultado pertenece al snapshot inmutable de la publicación. La cartografía solar actual del mapa puede mostrar otra versión del producto.</p>
                {solarWarnings.length > 0
                  && <ul className="dss-alternative-warnings">{solarWarnings.map((warning, index) => <li key={index}>{historicalWarningLabel(warning)}</li>)}</ul>}
                <details className="dss-alternative-provenance"><summary>Procedencia solar</summary><dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
                  <div><dt>Producto</dt><dd>{analysis.product_id}</dd></div>
                  <div><dt>Unidad original</dt><dd>{analysis.unit}</dd></div>
                  <div><dt>Versión del algoritmo</dt><dd>{analysis.algorithm_version}</dd></div>
                  <div><dt>Guardado</dt><dd>{formatDate(analysis.saved_at)}</dd></div>
                </dl></details>
              </section>;
            })}
              </>;
            })()}
          </>}
        </div>
      </section>
    </div>}
  </section>;
}
