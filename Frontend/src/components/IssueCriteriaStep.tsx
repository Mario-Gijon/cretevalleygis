import { InfoTooltip } from "@/components/InfoTooltip";
import type { DraftGeometry } from "@/lib/issue-drafts-api";
import {
  isSolarIssueCriterion, type IssueCoverage, type IssueCoverageCell,
  type IssuePreparationCatalog, type IssuePreparationCriterion,
} from "@/lib/issue-preparation-api";
import { draftGeometryKey } from "@/lib/issue-selection";

export function supportsSelection(criterion: IssuePreparationCriterion, alternatives: DraftGeometry[]): boolean {
  return alternatives.length > 0 && alternatives.every((item) => criterion.geometry_types.includes(item.type));
}

function countText(coverage: IssueCoverage | null, criterion: IssuePreparationCriterion, alternativeCount: number): string {
  if (!coverage) return "Consultando…";
  const cells = coverage.alternatives.flatMap(({ cells: matrix }) => matrix.filter((cell) => cell.criterion_id === criterion.id));
  const complete = cells.filter((cell) => cell.status === "available").length;
  const partial = cells.filter((cell) => cell.status === "partial_data").length;
  const pending = cells.filter((cell) => cell.status === "pending").length;
  const insufficient = cells.filter((cell) => cell.status === "insufficient_data").length;
  const incompatible = cells.filter((cell) => cell.status === "incompatible").length;
  if (!isSolarIssueCriterion(criterion)) {
    const base = `${complete} de ${alternativeCount} con datos`;
    if (complete === 0 && pending === 0 && partial === 0 && insufficient === 0 && incompatible === 0) return "Sin datos";
    return [base, pending && `${pending} sin análisis`, partial && `${partial} parcial${partial === 1 ? "" : "es"}`,
      insufficient && `${insufficient} insuficiente${insufficient === 1 ? "" : "s"}`,
      incompatible && `${incompatible} incompatible${incompatible === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
  }
  const global = coverage.compatibility[criterion.id];
  const base = `${complete} de ${alternativeCount} con datos completos`;
  if (partial) return `${base} · ${partial} parcial${partial === 1 ? "" : "es"}`;
  if (global?.state === "compatible" && global.evaluation_eligible) return `${base} · compatibles globalmente`;
  if (global?.state === "incompatible") return `${base} · versiones incompatibles`;
  if (global?.state === "incomplete") return `${base} · faltan snapshots`;
  return base;
}

function formatValue(value: number): string {
  return new Intl.NumberFormat("es", { maximumFractionDigits: 2 }).format(value);
}

function criterionLabel(criterion: IssuePreparationCriterion): string {
  if (!isSolarIssueCriterion(criterion)) return criterion.name;
  const product = criterion.name.match(/PVGIS 6 · (ERA5|SARAH3) · (horizontal|inclinación óptima del producto)/i);
  if (!product) return criterion.name;
  return `${product[1]} · ${product[2].toLocaleLowerCase("es") === "horizontal" ? "Horizontal" : "Óptima"}`;
}

function criterionUnit(unit: string): string {
  return unit.replaceAll("/year", "/año");
}

function solarReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const messages: Record<string, string> = {
    snapshot_missing: "Sin análisis guardado para este producto; ejecuta y guarda el análisis requerido.",
    stale_snapshot_revision: "El análisis pertenece a una revisión anterior; guarda la geometría y vuelve a analizar.",
    stale_geometry_revision: "La geometría cambió; guarda la revisión actual y vuelve a analizar.",
    product_incompatible: "Hay un snapshot de otro producto; guarda el análisis del producto requerido.",
    compatibility_identity_mismatch: "Las versiones de cálculo no coinciden entre alternativas; vuelve a analizar las afectadas.",
    alternative_snapshot_unavailable: "Falta un snapshot compatible para una o más alternativas.",
    alternative_not_individually_eligible: "Una o más alternativas no cumplen la elegibilidad individual.",
    geometry_incompatible: "Este criterio solo admite superficies.",
  };
  return messages[reason] ?? "El criterio no es evaluable con el conjunto actual.";
}

function cellValue(cell: IssueCoverageCell | undefined, criterion: IssuePreparationCriterion): string {
  if (!cell) return "Sin respuesta";
  if (cell.value !== null) {
    const formatted = `${formatValue(cell.value)} ${criterionUnit(criterion.unit)}`;
    return isSolarIssueCriterion(criterion) && !cell.evaluation_eligible ? `${formatted} · solo informativo` : formatted;
  }
  if (cell.status === "pending") return "Sin análisis guardado";
  if (cell.status === "incompatible") return "Incompatible";
  if (cell.status === "partial_data") return "Sin valor elegible";
  if (cell.status === "insufficient_data") return "Datos insuficientes";
  return "Sin datos";
}

export function IssueCriteriaStep({
  catalog, coverage, alternatives, selected, disabled, onSelect,
}: {
  catalog: IssuePreparationCatalog;
  coverage: IssueCoverage | null;
  alternatives: DraftGeometry[];
  selected: string[];
  disabled: boolean;
  onSelect: (ids: string[]) => void;
}) {
  return <div className="issue-selector-tree">
    {catalog.categories.map((category) => {
      const criteria = catalog.criteria.filter((criterion) => criterion.category === category.id);
      if (!criteria.length) return null;
      const compatible = criteria.filter((criterion) => supportsSelection(criterion, alternatives));
      const compatibleIds = compatible.map(({ id }) => id);
      const allSelected = compatible.length > 0 && compatible.every(({ id }) => selected.includes(id));
      const solarCategory = category.id === "solar";
      return <details className="issue-selector-folder issue-criteria-category" key={category.id} open={category.id === "geometry" || solarCategory}>
        <summary><span>{category.name}</span><small>{compatible.length} criterios disponibles</small></summary>
        {solarCategory && <div className="issue-solar-intro">
          <strong>PVGIS 6 · kWh/m²/año</strong>
          <span>Recomendación: maximizar</span>
          <InfoTooltip label="Sobre los criterios solares">Periodo 2014–2024. Procedencia: PVGIS 6. Los indicadores pueden estar correlacionados. La selección queda guardada en el borrador y requiere cobertura completa y compatibilidad global antes de publicarse.</InfoTooltip>
        </div>}
        <label className="issue-selector-row">
          <input type="checkbox" checked={allSelected} disabled={disabled || compatible.length === 0} onChange={() => {
            const remaining = selected.filter((item) => !compatibleIds.includes(item));
            onSelect(allSelected ? remaining : [...remaining, ...compatibleIds]);
          }} />
          <span>Seleccionar grupo</span>
        </label>
        {criteria.map((criterion) => {
          const compatibleWithSelection = supportsSelection(criterion, alternatives);
          const isSolar = isSolarIssueCriterion(criterion);
          const global = coverage?.compatibility[criterion.id];
          return <div className="issue-selector-row issue-criterion" key={criterion.id}>
            <label>
              <input type="checkbox" checked={selected.includes(criterion.id)} disabled={disabled || !compatibleWithSelection} onChange={(event) => {
                onSelect(event.target.checked ? [...selected, criterion.id] : selected.filter((item) => item !== criterion.id));
              }} />
              <span>{criterionLabel(criterion)} · {criterionUnit(criterion.unit)}</span>
            </label>
            <InfoTooltip label={`Información de ${criterion.name}`}>
              <strong>{criterion.name} · {criterion.unit}</strong><br />{criterion.description}
            </InfoTooltip>
            <small>{!compatibleWithSelection ? "Incompatible" : countText(coverage, criterion, alternatives.length)}
              {isSolar && global?.state === "incompatible" ? " · no evaluable globalmente" : ""}</small>
          </div>;
        })}
      </details>;
    })}
  </div>;
}

export function IssueCriteriaSummary({
  catalog, coverage, alternatives, selected, projectNames, persistedSolarSelected,
}: {
  catalog: IssuePreparationCatalog;
  coverage: IssueCoverage | null;
  alternatives: DraftGeometry[];
  selected: string[];
  projectNames: Map<string, string>;
  persistedSolarSelected?: boolean;
}) {
  const criteria = selected.flatMap((id) => catalog.criteria.filter((criterion) => criterion.id === id));
  const rows = new Map(coverage?.alternatives.map((item) => [draftGeometryKey(item), item.cells]) ?? []);
  if (!criteria.length) return <p>Sin criterios GIS</p>;
  const solarSelected = criteria.filter(isSolarIssueCriterion);
  return <div>
    {solarSelected.length > 0 && <div className="project-manager-message issue-solar-preview-notice" role="status">
      {persistedSolarSelected
        ? "Los criterios solares forman parte del borrador DSS. Solo se publicarán después de revisar el preview exacto de esta versión."
        : "Los criterios solares seleccionados se guardan en el borrador DSS y requieren revisión exacta antes de publicarse."}
    </div>}
    <ul className="issue-selector-summary" aria-label="Cobertura de criterios">
      {criteria.map((criterion) => <li key={criterion.id}>{criterionLabel(criterion)} · {criterionUnit(criterion.unit)}
        <small>{countText(coverage, criterion, alternatives.length)}</small>
        {isSolarIssueCriterion(criterion) && coverage?.compatibility[criterion.id]?.state !== "compatible"
          && <small>El conjunto completo no es compatible para evaluación.</small>}
      </li>)}
    </ul>
    <details className="issue-criteria-matrix">
      <summary>Ver matriz</summary>
      <div>
        <table>
          <thead><tr><th scope="col">Alternativa</th>{criteria.map((criterion) => <th scope="col" key={criterion.id}>{criterionLabel(criterion)} ({criterionUnit(criterion.unit)})</th>)}</tr></thead>
          <tbody>{alternatives.map((alternative) => {
            const key = draftGeometryKey(alternative);
            return <tr key={key}>
              <th scope="row">{alternative.name} <small>{projectNames.get(alternative.projectId)}</small></th>
              {criteria.map((criterion) => {
                const cell = rows.get(key)?.find((item) => item.criterion_id === criterion.id);
                const isSolar = isSolarIssueCriterion(criterion);
                const percent = cell?.quality?.coverage.valid_surface_percent;
                const representativeness = cell?.quality?.representativeness;
                const reason = isSolar ? solarReason(cell?.evaluation_reason) : null;
                return <td className={isSolar ? "issue-solar-cell" : undefined} data-numeric={cell?.value !== null ? "true" : undefined} key={criterion.id}>
                  <span>{cellValue(cell, criterion)}</span>
                  {isSolar && cell && <details className="issue-solar-cell__details">
                    <summary>{cell.evaluation_eligible ? "Evaluable" : "Solo informativo"}</summary>
                    <small>
                      {percent !== undefined && <>Cobertura efectiva: {formatValue(percent)}%</>}
                      {cell.quality && <> · {cell.quality.counts.valid_cell_count} celdas válidas</>}
                      {representativeness && <> · {representativeness.state === "single_cell" ? "Representatividad: una celda" : representativeness.state === "multiple_cells" ? "Varias celdas" : "Sin celdas válidas"}</>}
                    </small>
                  </details>}
                  {isSolar && cell?.quality?.representativeness.warnings.map((warning) => <small className="issue-solar-cell__warning" key={warning}>{warning}</small>)}
                  {reason && <small className="issue-solar-cell__reason">{reason}</small>}
                  {!isSolar && cell?.status === "pending" && <small>Completa y guarda el análisis desde la ficha de esta geometría en GIS.</small>}
                  {!isSolar && cell?.status === "partial_data" && <small>Datos parciales · solo informativo</small>}
                  {!isSolar && cell?.status === "insufficient_data" && <small>No hay cobertura suficiente para este criterio.</small>}
                </td>;
              })}
            </tr>;
          })}</tbody>
        </table>
      </div>
    </details>
  </div>;
}
