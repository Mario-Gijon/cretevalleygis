import { protectedFetch } from "../auth/protectedFetch.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, Box, Eye, EyeOff, Info, LocateFixed, LoaderCircle, RefreshCw, X } from "lucide-react";
import GeoJSON from "ol/format/GeoJSON.js";
import { formatArea, formatDistance, getGeometryInfo } from "@/lib/geometry-metrics";
import type { DssIssueAlternative, DssIssueCriterion } from "@/hooks/useDssIssueAlternatives";

type Props = {
  issueId: string;
  issueName: string | null; alternatives: DssIssueAlternative[]; criteria: DssIssueCriterion[];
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
    const refreshed = await fetch("/dss-auth/refresh", { credentials: "include", cache: "no-store", signal });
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
    <header><strong>{VARIABLE_LABELS[name] ?? name}</strong><span className={variable.status === "available" ? "is-available" : ""}>{unit ? `Unidad: ${unit} · ` : ""}{variable.status === "available" ? "Disponible" : variable.status === "no_data" ? "Sin datos" : String(variable.status ?? "Estado no indicado")}</span></header>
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
    {Array.isArray(variable.warnings) && variable.warnings.length > 0 && <ul className="dss-alternative-warnings">{variable.warnings.map((warning, index) => <li key={index}>{String(warning)}</li>)}</ul>}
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
  const { issueId, issueName, alternatives, criteria, status, error, selectedId, visibleIds, onSelect, onToggleVisibility, onFocus, onRetry, onOpenModel, onRegisterModelNavigation } = props;
  const [detailState, setDetailState] = useState<{ alternativeId: string; status: "loading" } | { alternativeId: string; status: "ready"; data: AlternativeDetails } | { alternativeId: string; status: "error"; message: string } | null>(null);
  const [modelStates, setModelStates] = useState<Record<string, ModelState>>({});
  const detailAbortRef = useRef<AbortController | null>(null);
  const modelAbortRef = useRef(new Map<string, AbortController>());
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
      <span className="dss-issue-panel__eyebrow">CONSULTA DEL DSS</span>
      <strong>{issueName || "Alternativas"}</strong>
      <span>Instantánea publicada · modo de solo lectura</span>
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
          return <article key={alternative.id} className={"dss-issue-alternative" + (selectedId === alternative.id ? " dss-issue-alternative--selected" : "") + (!alternative.geographic ? " dss-issue-alternative--manual" : "")}>
            <GeometryThumbnail alternative={alternative} color={color} />
            <button className="dss-issue-alternative__select" type="button" onClick={() => onSelect(alternative.id)} aria-pressed={selectedId === alternative.id}>
              <span className="dss-issue-alternative__name">{alternative.name}</span>
              <small>{alternative.geographic ? alternative.sourceName || "Geometría publicada" : "Alternativa manual · sin ubicación"}</small>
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
      <div className="dss-issue-panel__subheading">CRITERIOS OBJETIVOS <span>{criteria.length}</span></div>
      {criteria.length ? <div className="dss-issue-matrix-wrap"><table className="dss-issue-matrix">
        <thead><tr><th>Criterio</th>{alternatives.map((alternative) => <th key={alternative.id}>{alternative.name}</th>)}</tr></thead>
        <tbody>{criteria.map((criterion) => <tr key={criterion.id}>
          <th title={criterion.description || criterion.name}>{criterion.name}<small>{criterion.unit}</small></th>
          {alternatives.map((alternative) => {
            const entry = criterion.values.find((item) => item.alternativeId === alternative.id);
            return <td key={alternative.id}>{entry ? displayValue(entry.value, entry.unit, entry.status) : "—"}</td>;
          })}
        </tr>)}</tbody>
      </table></div> : <p className="dss-issue-panel__empty">Este problema no contiene criterios objetivos GIS.</p>}
      <p className="dss-issue-panel__note">Las geometrías y estadísticas publicadas permanecen congeladas. La cabecera del modelo 3D indica si se recuperó del análisis publicado o si es una visualización actual.</p>
    </>}
    {status !== "error" && detailState && <div className="dss-alternative-detail-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setDetailState(null); }}>
      <section className="dss-alternative-detail-dialog" role="dialog" aria-modal="true" aria-labelledby="dss-alternative-detail-title" onKeyDown={(event) => { if (event.key === "Escape") { detailAbortRef.current?.abort(); setDetailState(null); } }}>
        <header><div><span className="dss-issue-panel__eyebrow">PUBLICACIÓN INMUTABLE · SOLO LECTURA</span><h2 id="dss-alternative-detail-title">{detailState.status === "ready" ? detailState.data.alternative.name : alternatives.find((item) => item.id === detailState.alternativeId)?.name ?? "Alternativa"}</h2></div><button type="button" aria-label="Cerrar detalles" onClick={() => { detailAbortRef.current?.abort(); setDetailState(null); }}><X size={18} /></button></header>
        <div className="dss-alternative-detail-content">
          {detailState.status === "loading" && <div className="dss-issue-panel__state" role="status"><LoaderCircle className="spinner" size={16} /> Recuperando estadísticas archivadas…</div>}
          {detailState.status === "error" && <p className="dss-issue-model-error" role="alert">{detailState.message}</p>}
          {detailState.status === "ready" && <>
            {(() => {
              const geometryInfo = geometryInfoForPublishedSnapshot(detailState.data.geometry);
              return <>
            <p className="dss-alternative-detail-intro">Geometría de la publicación {detailState.data.publicationId.slice(0, 8)} · datos publicados {formatDate(detailState.data.publicationCreatedAt)}. No se consulta el proyecto GIS original.</p>
            {detailState.data.alternative.description && <p className="dss-alternative-detail-intro">{detailState.data.alternative.description}</p>}
            <section className="dss-alternative-variable">
              <header><strong>Geometría y cobertura</strong><span>{detailState.data.geometry.type}</span></header>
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
                <div><dt>Revisión publicada</dt><dd>{detailState.data.geometryRevision ?? "No archivada"}</dd></div>
                <div><dt>Fuente geométrica</dt><dd>{alternatives.find((item) => item.id === detailState.alternativeId)?.sourceName ?? "Snapshot del Issue"}</dd></div>
              </dl>
            </section>
            {detailState.data.analysisSnapshots.length === 0 && <p className="dss-issue-panel__empty">La publicación no contiene análisis zonales archivados para esta revisión. Los valores objetivos publicados continúan disponibles en la tabla del DSS.</p>}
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
                  {Array.isArray(result.warnings) && result.warnings.length > 0 && <ul className="dss-alternative-warnings">{result.warnings.map((warning, index) => <li key={index}>{String(warning)}</li>)}</ul>}
                </>}
                {provenance && <details className="dss-alternative-provenance"><summary>Procedencia y método</summary><dl className="dss-alternative-detail-grid dss-alternative-detail-grid--compact">
                  {Object.entries(PROVENANCE_LABELS).filter(([key]) => provenance[key] !== undefined && provenance[key] !== null).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{typeof provenance[key] === "object" ? JSON.stringify(provenance[key]) : String(provenance[key])}</dd></div>)}
                  <div><dt>Versión de análisis</dt><dd>{analysis.analysis_schema_version ?? "—"} · {analysis.analysis_algorithm_version ?? "—"}</dd></div>
                  <div><dt>Estado de datos</dt><dd>{analysis.data_status ?? "—"}</dd></div>
                </dl></details>}
              </section>;
            })}
            <p className="dss-issue-panel__note">Las estadísticas y los valores objetivos proceden de la publicación inmutable. Las cuadrículas ráster y los modelos 3D no se archivan dentro de la publicación.</p>
              </>;
            })()}
          </>}
        </div>
      </section>
    </div>}
  </section>;
}
