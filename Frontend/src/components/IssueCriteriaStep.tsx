import { useEffect, useState } from "react";
import { Check, ChevronDown, CircleHelp } from "lucide-react";
import { InfoTooltip } from "@/components/InfoTooltip";
import { Button } from "@/components/ui/button";
import type { DraftGeometry } from "@/lib/issue-drafts-api";
import {
  isSolarIssueCriterion, type IssueCoverage, type IssueCoverageCell,
  type IssuePreparationCatalog, type IssuePreparationCriterion,
} from "@/lib/issue-preparation-api";
import { draftGeometryKey } from "@/lib/issue-selection";

export function supportsSelection(criterion: IssuePreparationCriterion, alternatives: DraftGeometry[]): boolean {
  return alternatives.length > 0 && alternatives.every((item) => criterion.geometry_types.includes(item.type));
}

function formatValue(value: number): string {
  return new Intl.NumberFormat("es", { maximumFractionDigits: 2 }).format(value);
}

function criterionLabel(criterion: IssuePreparationCriterion): string {
  if (!isSolarIssueCriterion(criterion)) return criterion.name;
  const product = criterion.name.match(/PVGIS 6 · (ERA5|SARAH3) · (horizontal|inclinación óptima del producto)/i);
  if (!product) return criterion.name;
  return `Irradiación ${product[1]} ${product[2].toLocaleLowerCase("es") === "horizontal" ? "horizontal" : "óptima"}`;
}

function criterionUnit(unit: string): string {
  return unit.replaceAll("/year", "/año");
}

function stateKey(value: string): string {
  return value.toLocaleLowerCase("es").normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

function countText(coverage: IssueCoverage | null, criterion: IssuePreparationCriterion, alternativeCount: number): string {
  if (!coverage) return "Esperando datos";
  const cells = coverage.alternatives.flatMap(({ cells: matrix }) => matrix.filter((cell) => cell.criterion_id === criterion.id));
  const complete = cells.filter((cell) => cell.status === "available").length;
  const eligible = cells.filter((cell) => cell.evaluation_eligible === true).length;
  const partial = cells.filter((cell) => cell.status === "partial_data").length;
  const pending = cells.filter((cell) => cell.status === "pending").length;
  const insufficient = cells.filter((cell) => cell.status === "insufficient_data").length;
  const incompatible = cells.filter((cell) => cell.status === "incompatible").length;
  if (!isSolarIssueCriterion(criterion)) {
    if (complete === 0 && pending === 0 && partial === 0 && insufficient === 0 && incompatible === 0) return "Sin datos";
    return [complete > 0 && `${eligible}/${alternativeCount} evaluables${eligible < complete ? ` · ${complete - eligible} requieren revisión` : ""}`, pending > 0 && `${pending} sin análisis`,
      partial > 0 && `${partial} parcial${partial === 1 ? "" : "es"}`,
      insufficient > 0 && `${insufficient} insuficiente${insufficient === 1 ? "" : "s"}`,
      incompatible > 0 && `${incompatible} incompatible${incompatible === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
  }
  const global = coverage.compatibility[criterion.id];
  const base = `${complete}/${alternativeCount} completos`;
  if (partial) return `${base} · ${partial} parcial${partial === 1 ? "" : "es"}`;
  if (global?.state === "compatible" && global.evaluation_eligible) return `${base} · compatibles`;
  if (global?.state === "incompatible") return `${base} · versiones incompatibles`;
  if (global?.state === "incomplete") return `${base} · faltan análisis`;
  return base;
}

function statusTone(value: string): string {
  if (value.includes("incompatible")) return "incompatible";
  if (value.includes("requieren revisión") || value.includes("Representatividad limitada")) return "limited";
  if (value.includes("parcial")) return "partial";
  if (value.includes("sin análisis") || value.includes("faltan análisis") || value.includes("Esperando")) return "pending";
  if (value.includes("Sin datos")) return "empty";
  return "available";
}

function cellValue(cell: IssueCoverageCell | undefined, criterion: IssuePreparationCriterion, recoveryError: boolean): string {
  if (!cell) return recoveryError ? "Error de recuperación" : "Sin revisar";
  if (cell.value !== null) return formatValue(cell.value);
  if (cell.status === "pending") return "Sin análisis";
  if (cell.status === "partial_data") return "Cobertura parcial";
  if (cell.status === "insufficient_data") return "Datos insuficientes";
  if (cell.status === "incompatible") return "Incompatible";
  return isSolarIssueCriterion(criterion) ? "Sin análisis guardado" : "Sin datos";
}

function cellState(cell: IssueCoverageCell | undefined, criterion: IssuePreparationCriterion, recoveryError: boolean): string {
  if (!cell) return recoveryError ? "Error" : "Sin revisar";
  if (isSolarIssueCriterion(criterion) && cell.value !== null && !cell.evaluation_eligible) return "Solo informativo";
  if (!isSolarIssueCriterion(criterion) && cell.status === "available" && cell.evaluation_eligible !== true) {
    if (cell.evaluation_reason === "physical_variable_undefined") return "No aplicable";
    if (cell.evaluation_reason === "incomparable_scientific_sources") return "No comparable";
    if (cell.evaluation_reason === "insufficient_representative_samples") return "Representatividad limitada";
    if (cell.evaluation_reason === "incomplete_coverage") return "Cobertura incompleta";
    return "Solo informativo";
  }
  if (!isSolarIssueCriterion(criterion) && cell.evaluation_eligible === true
    && cell.representativeness?.state === "single_sample"
    && criterion.eligibility_policy?.policy_id.includes("native-resolution")) return "Estimación · resolución nativa";
  switch (cell.status) {
    case "available": return "Disponible";
    case "pending": return "Sin análisis";
    case "partial_data": return "Parcial";
    case "insufficient_data": return "Insuficiente";
    case "incompatible": return "Incompatible";
    case "not_applicable": return "No aplicable";
  }
  return "Sin datos";
}

function solarReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const messages: Record<string, string> = {
    snapshot_missing: "Ejecuta y guarda el análisis solar requerido desde la ficha de la geometría.",
    stale_snapshot_revision: "El análisis guardado pertenece a una revisión anterior.",
    stale_geometry_revision: "Guarda la geometría actual y vuelve a analizarla.",
    product_incompatible: "Guarda el análisis del producto solar seleccionado.",
    compatibility_identity_mismatch: "Las versiones de cálculo no coinciden entre alternativas.",
    alternative_snapshot_unavailable: "Falta un análisis compatible para una o más alternativas.",
    alternative_not_individually_eligible: "Una o más alternativas no cumplen la elegibilidad individual.",
    geometry_incompatible: "Este criterio solo admite superficies.",
  };
  return messages[reason] ?? "El criterio no es evaluable con el conjunto actual.";
}

function objectiveReason(reason: string): string {
  const messages: Record<string, string> = {
    analysis_pending: "Completa y guarda el análisis topográfico desde la ficha de esta geometría.",
    insufficient_data: "La fuente no contiene muestras válidas para este criterio.",
    incomplete_coverage: "Los datos válidos no cubren toda la superficie.",
    coverage_unverified: "La cobertura completa no se pudo verificar. El valor se conserva solo como referencia.",
    insufficient_representative_samples: "Hay datos, pero una sola muestra no permite representar este criterio.",
    physical_variable_undefined: "La orientación no está definida físicamente en una superficie completamente plana.",
    incomparable_scientific_sources: "Las alternativas usan fuentes o versiones científicas incompatibles.",
    analysis_configuration_incompatible: "El análisis guardado no es compatible con la revisión de la geometría.",
    geometry_incompatible: "Este criterio solo admite superficies.",
  };
  return messages[reason] ?? "El valor de referencia no cumple la política de evaluación automática.";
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
  const selectedCategorySignature = catalog.categories
    .filter((category) => catalog.criteria.some((criterion) => criterion.category === category.id && selected.includes(criterion.id)))
    .map(({ id }) => id).join("|");
  const [expandedCategories, setExpandedCategories] = useState<Set<string>>(() =>
    new Set(["geometry", "solar", ...selectedCategorySignature.split("|").filter(Boolean)]));
  useEffect(() => {
    if (!selectedCategorySignature) return;
    setExpandedCategories((current) => {
      const next = new Set(current);
      selectedCategorySignature.split("|").forEach((id) => next.add(id));
      return next.size === current.size ? current : next;
    });
  }, [selectedCategorySignature]);
  return <div className="issue-criteria-layout">
    <div className="issue-criteria-categories">
      {catalog.categories.map((category) => {
        const criteria = catalog.criteria.filter((criterion) => criterion.category === category.id);
        if (!criteria.length) return null;
        const compatible = criteria.filter((criterion) => supportsSelection(criterion, alternatives));
        const compatibleIds = compatible.map(({ id }) => id);
        const selectedCount = compatible.filter(({ id }) => selected.includes(id)).length;
        const allSelected = compatible.length > 0 && selectedCount === compatible.length;
        const solarCategory = category.id === "solar";
        const isOpen = expandedCategories.has(category.id);
        return <section className={`issue-criteria-category${solarCategory ? " issue-criteria-category--solar" : ""}${isOpen ? " is-open" : ""}`} key={category.id}>
          <button type="button" className="issue-criteria-category__header" aria-expanded={isOpen}
            onClick={() => setExpandedCategories((current) => {
              const next = new Set(current);
              if (next.has(category.id)) next.delete(category.id); else next.add(category.id);
              return next;
            })}>
            <span className="issue-criteria-category__title"><strong>{category.name}</strong>
              <small>{selectedCount} seleccionados · {compatible.length} compatibles</small></span>
            <ChevronDown size={18} aria-hidden="true" />
          </button>
          {isOpen && <div className="issue-criteria-category__content">
            {solarCategory && <div className="issue-solar-intro">
              <span className="issue-solar-intro__mark">PVGIS</span>
              <span><strong>Radiación solar · 2014–2024</strong><small>Fuente PVGIS 6</small></span>
              <InfoTooltip label="Información sobre los criterios solares">
                Periodo 2014–2024. Procedencia: PVGIS 6. Se recomienda maximizar; la dirección no se impone automáticamente. Los indicadores pueden estar correlacionados. La publicación exige análisis guardados, cobertura completa y compatibilidad global.
              </InfoTooltip>
            </div>}
            <label className="issue-category-select-all">
              <input type="checkbox" checked={allSelected} disabled={disabled || compatible.length === 0}
                onChange={() => {
                  const remaining = selected.filter((item) => !compatibleIds.includes(item));
                  onSelect(allSelected ? remaining : [...remaining, ...compatibleIds]);
                }} />
              <span>Seleccionar todos</span>
              <small>{selectedCount}/{compatible.length}</small>
            </label>
            <div className="issue-criterion-list">
              {criteria.map((criterion) => {
                const compatibleWithSelection = supportsSelection(criterion, alternatives);
                const isSolar = isSolarIssueCriterion(criterion);
                const global = coverage?.compatibility[criterion.id];
                const availability = countText(coverage, criterion, alternatives.length);
                const tone = statusTone(availability);
                return <label className={`issue-criterion-card${selected.includes(criterion.id) ? " is-selected" : ""}${!compatibleWithSelection ? " is-unavailable" : ""}`}
                  key={criterion.id}>
                  <input type="checkbox" checked={selected.includes(criterion.id)} disabled={disabled || !compatibleWithSelection}
                    onChange={(event) => onSelect(event.target.checked ? [...selected, criterion.id] : selected.filter((item) => item !== criterion.id))} />
                  <span className="issue-criterion-card__check" aria-hidden="true"><Check size={13} /></span>
                  <span className="issue-criterion-card__body">
                    <span className="issue-criterion-card__name">{criterionLabel(criterion)} <small>{criterionUnit(criterion.unit)}</small></span>
                    <span className="issue-criterion-card__availability" data-state={!compatibleWithSelection ? "incompatible" : tone}>
                      {!compatibleWithSelection ? "No compatible" : availability}
                      {isSolar && global?.state === "incompatible" && <span> · No evaluable en conjunto</span>}
                    </span>
                  </span>
                  <InfoTooltip label={`Información de ${criterion.name}`}>
                    <strong>{criterion.name} · {criterion.unit}</strong><br />{criterion.description}
                  </InfoTooltip>
                </label>;
              })}
            </div>
          </div>}
        </section>;
      })}
    </div>
  </div>;
}

export function IssueCriteriaSummary({
  catalog, coverage, alternatives, selected, projectNames, persistedSolarSelected, coverageError,
  refreshing = false, refreshDisabled = false, onRefresh, onStartNewDraft,
}: {
  catalog: IssuePreparationCatalog;
  coverage: IssueCoverage | null;
  alternatives: DraftGeometry[];
  selected: string[];
  projectNames: Map<string, string>;
  persistedSolarSelected?: boolean;
  coverageError?: string;
  refreshing?: boolean;
  refreshDisabled?: boolean;
  onRefresh?: () => void;
  onStartNewDraft?: () => void;
}) {
  const criteria = selected.flatMap((id) => catalog.criteria.filter((criterion) => criterion.id === id));
  const rows = new Map(coverage?.alternatives.map((item) => [draftGeometryKey(item), item.cells]) ?? []);
  const totalCells = criteria.length * alternatives.length;
  const completeCells = coverage ? criteria.reduce((count, criterion) => count + alternatives.filter((alternative) => {
    const cell = rows.get(draftGeometryKey(alternative))?.find((item) => item.criterion_id === criterion.id);
    return cell?.evaluation_eligible === true;
  }).length, 0) : 0;
  const partialCells = coverage ? criteria.reduce((count, criterion) => count + alternatives.filter((alternative) =>
    rows.get(draftGeometryKey(alternative))?.find((item) => item.criterion_id === criterion.id)?.status === "partial_data").length, 0) : 0;
  const issues = [
    { key: "pending", label: "Sin análisis", count: coverage ? criteria.reduce((sum, criterion) => sum + alternatives.filter((alternative) => rows.get(draftGeometryKey(alternative))?.find((cell) => cell.criterion_id === criterion.id)?.status === "pending").length, 0) : 0 },
    { key: "partial", label: "Cobertura parcial", count: partialCells },
    { key: "insufficient", label: "Datos insuficientes", count: coverage ? criteria.reduce((sum, criterion) => sum + alternatives.filter((alternative) => rows.get(draftGeometryKey(alternative))?.find((cell) => cell.criterion_id === criterion.id)?.status === "insufficient_data").length, 0) : 0 },
    { key: "incompatible", label: "Incompatibles", count: coverage ? criteria.reduce((sum, criterion) => sum + alternatives.filter((alternative) => rows.get(draftGeometryKey(alternative))?.find((cell) => cell.criterion_id === criterion.id)?.status === "incompatible").length, 0) : 0 },
  ].filter((issue) => issue.count > 0);
  const matrixStatus = coverageError ? "Error de recuperación" : coverage ? "Revisión cargada" : "Revisión pendiente";
  return <div className="issue-review-panel">
    {criteria.some(isSolarIssueCriterion) && <div className="issue-solar-preview-notice" role="status">
      {persistedSolarSelected
        ? "Los criterios solares forman parte del borrador DSS y requieren una revisión exacta antes de publicarse."
        : "Los criterios solares seleccionados requieren una revisión exacta antes de publicarse."}
    </div>}
    <div className="issue-review-metrics" aria-label="Resumen de la revisión">
      <div className="issue-review-metric"><strong>{alternatives.length}</strong><span>Alternativas</span></div>
      <div className="issue-review-metric"><strong>{criteria.length}</strong><span>Criterios</span></div>
      <div className="issue-review-metric issue-review-metric--availability" data-state={coverageError ? "error" : coverage ? "ready" : "pending"}>
        <strong>{coverageError ? "Error" : coverage ? `${completeCells}/${totalCells}` : "—"}</strong>
        <span>{coverageError ? "al recuperar" : "evaluables"}</span>
      </div>
    </div>
    <div className="issue-review-table-header">
      <div><h3>Matriz de revisión</h3><span data-state={coverageError ? "error" : coverage ? "ready" : "pending"}>
        {coverageError ? "Error de recuperación" : coverage ? `${matrixStatus}${partialCells > 0 ? ` · ${partialCells} con cobertura parcial` : ""}` : matrixStatus}
      </span></div>
      <div className="issue-review-table-actions">
        {onStartNewDraft && <Button variant="ghost" size="small" className="issue-review-new-draft" onClick={onStartNewDraft}>Empezar otro borrador</Button>}
        {onRefresh && <Button variant="outline" size="small" className="issue-review-refresh" disabled={refreshDisabled} onClick={onRefresh}>
          {refreshing ? "Actualizando…" : "Actualizar revisión"}
        </Button>}
      </div>
    </div>
    {criteria.length === 0 ? <div className="issue-review-empty"><CircleHelp size={20} /><strong>Sin criterios GIS seleccionados</strong><span>Vuelve al paso Criterios para elegir qué comparar.</span></div> :
      <div className="issue-criteria-matrix" role="region" aria-label="Matriz de resultados por alternativa" tabIndex={0}>
        <table>
          <thead><tr><th scope="col">Criterio</th>{alternatives.map((alternative) => <th scope="col" key={draftGeometryKey(alternative)}>
            <strong>{alternative.name}</strong><small>{projectNames.get(alternative.projectId) ?? "Proyecto no disponible"}</small>
          </th>)}</tr></thead>
          <tbody>{criteria.map((criterion) => <tr key={criterion.id}>
            <th scope="row"><strong>{criterionLabel(criterion)}</strong><small>{criterionUnit(criterion.unit)}</small></th>
            {alternatives.map((alternative) => {
              const cell = rows.get(draftGeometryKey(alternative))?.find((item) => item.criterion_id === criterion.id);
              const isSolar = isSolarIssueCriterion(criterion);
              const recoveryError = Boolean(coverageError);
              const reason = isSolar ? solarReason(cell?.evaluation_reason) : null;
              const value = cellValue(cell, criterion, recoveryError);
              const state = cellState(cell, criterion, recoveryError);
              return <td key={`${alternative.projectId}:${alternative.geometryId}:${criterion.id}`}>
                <strong className="issue-matrix-value" data-state={stateKey(state)}>{value}</strong>
                <span className="issue-matrix-state" data-state={stateKey(state)}>{state}</span>
                {cell && (isSolar || cell.status !== "available" || cell.evaluation_eligible !== true
                  || cell.representativeness?.state === "single_sample") && <details className="issue-matrix-details">
                  <summary>Detalles</summary><div>
                    {!isSolar && cell.evaluation_reason && <span>{objectiveReason(cell.evaluation_reason)}</span>}
                    {!isSolar && cell.representativeness?.state === "single_sample"
                      && <span>Una muestra; la estimación describe la fuente a su resolución nativa.</span>}
                    {!isSolar && cell.quality?.coverage_state && <span>Cobertura efectiva: {cell.quality.effective_valid_coverage_percent ?? cell.quality.valid_coverage_percent ?? "—"}%</span>}
                    {!isSolar && cell.representativeness?.sample_count != null && <span>Muestras válidas: {cell.representativeness.sample_count}</span>}
                    {!isSolar && cell.quality?.resolution_m && <span>Resolución: {cell.quality.resolution_m.x} × {cell.quality.resolution_m.y} m</span>}
                    {!isSolar && cell.quality?.coverage_method && <span>Método de cobertura: {cell.quality.coverage_method}</span>}
                    {!isSolar && cell.quality?.nodata != null && <span>NoData: {cell.quality.nodata}</span>}
                    {!isSolar && typeof cell.provenance?.analysis_schema_version === "string" && <span>Versión de análisis: {cell.provenance.analysis_schema_version}</span>}
                    {!isSolar && typeof cell.provenance?.analysis_algorithm_version === "string" && <span>Algoritmo: {cell.provenance.analysis_algorithm_version}</span>}
                    {!isSolar && cell.quality?.source && <span>Fuente: {cell.quality.source}{cell.quality.source_version ? ` · ${cell.quality.source_version}` : ""}</span>}
                    {!isSolar && cell.comparability?.message && <span>{cell.comparability.message}</span>}
                    {isSolar && cell.quality?.coverage && cell.quality.counts && <span>Cobertura efectiva {formatValue(cell.quality.coverage.valid_surface_percent)}% · {cell.quality.counts.valid_cell_count} celdas válidas</span>}
                    {isSolar && cell.quality?.representativeness && <span>{cell.quality.representativeness.state === "single_cell" ? "Representatividad: una celda" : cell.quality.representativeness.state === "multiple_cells" ? "Representatividad: varias celdas" : "Sin celdas válidas"}</span>}
                    {reason && <span>{reason}</span>}
                    {!isSolar && cell.status === "pending" && <span>Completa y guarda el análisis desde la ficha de esta geometría en GIS.</span>}
                    {cell.status === "partial_data" && <span>El valor parcial es informativo y no se evalúa automáticamente.</span>}
                    {cell.status === "insufficient_data" && <span>No hay cobertura suficiente para este criterio.</span>}
                    {cell.status === "incompatible" && <span>Esta alternativa no es compatible con el criterio seleccionado.</span>}
                    {isSolar && cell.quality?.representativeness?.warnings?.map((warning) => <span key={warning}>{warning}</span>)}
                  </div>
                </details>}
                {!cell && recoveryError && <small className="issue-matrix-error">La revisión no devolvió datos para esta celda.</small>}
              </td>;
            })}
          </tr>)}</tbody>
        </table>
      </div>}
    {issues.length > 0 && <section className="issue-review-incidents" aria-label="Incidencias de cobertura">
      <strong>Incidencias que requieren atención</strong>
      <ul>{issues.map((issue) => <li key={issue.key}><span>{issue.label}</span><b>{issue.count}</b></li>)}</ul>
    </section>}
  </div>;
}
