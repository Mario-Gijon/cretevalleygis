import { AlertCircle, Eye, EyeOff, LocateFixed, LoaderCircle, RefreshCw } from "lucide-react";
import type { DssIssueAlternative, DssIssueCriterion } from "@/hooks/useDssIssueAlternatives";

type Props = {
  issueName: string | null; alternatives: DssIssueAlternative[]; criteria: DssIssueCriterion[];
  status: "idle" | "loading" | "ready" | "error"; error: string | null;
  selectedId: string | null; visibleIds: Set<string>;
  onSelect: (id: string) => void; onToggleVisibility: (id: string) => void;
  onFocus: (id: string) => void; onRetry: () => void;
};
const COLORS = ["#134f8a", "#d97706", "#008c86", "#7c3aed", "#c2415b", "#475569", "#65a30d", "#0369a1"];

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
  const { issueName, alternatives, criteria, status, error, selectedId, visibleIds, onSelect, onToggleVisibility, onFocus, onRetry } = props;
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
          return <article key={alternative.id} className={"dss-issue-alternative" + (selectedId === alternative.id ? " dss-issue-alternative--selected" : "") + (!alternative.geographic ? " dss-issue-alternative--manual" : "")}>
            <GeometryThumbnail alternative={alternative} color={color} />
            <button className="dss-issue-alternative__select" type="button" onClick={() => onSelect(alternative.id)} aria-pressed={selectedId === alternative.id}>
              <span className="dss-issue-alternative__name">{alternative.name}</span>
              <small>{alternative.geographic ? alternative.sourceName || "Geometría publicada" : "Alternativa manual · sin ubicación"}</small>
            </button>
            {alternative.geographic && <>
              <button className="dss-issue-icon-button" type="button" onClick={() => onToggleVisibility(alternative.id)} aria-label={visible ? "Ocultar " + alternative.name : "Mostrar " + alternative.name} title={visible ? "Ocultar" : "Mostrar"}>{visible ? <Eye size={16} /> : <EyeOff size={16} />}</button>
              <button className="dss-issue-icon-button" type="button" onClick={() => onFocus(alternative.id)} aria-label={"Localizar " + alternative.name} title="Localizar"><LocateFixed size={16} /></button>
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
      <p className="dss-issue-panel__note">Las geometrías y valores son históricos y permanecen congelados. El mapa base y el terreno 3D son cartografía actual, no un modelo histórico archivado.</p>
    </>}
  </section>;
}
