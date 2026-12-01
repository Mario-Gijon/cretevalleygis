import { CircleHelp } from "lucide-react";
import { useState } from "react";
import type { DraftGeometry } from "@/lib/issue-drafts-api";
import type { IssueCoverage } from "@/lib/issue-preparation-api";
import type { ObjectiveCatalogCriterion, ObjectiveCriteriaCatalog } from "@/lib/objective-comparisons-api";
import { draftGeometryKey } from "@/lib/issue-selection";

export function supportsSelection(criterion: ObjectiveCatalogCriterion, alternatives: DraftGeometry[]): boolean {
  return alternatives.length > 0 && alternatives.every((item) => criterion.geometry_types?.includes(item.type));
}

function availableCount(coverage: IssueCoverage | null, criterionId: string): number | null {
  return coverage ? coverage.alternatives.filter(({ cells }) =>
    cells.some((cell) => cell.criterion_id === criterionId && cell.status === "available")
  ).length : null;
}

function CriterionHelp({ name, description }: { name: string; description: string }) {
  const [open, setOpen] = useState(false);
  return <span className="criterion-help">
    <button type="button" aria-label={`Información de ${name}`} aria-expanded={open} onClick={() => setOpen((value) => !value)}>
      <CircleHelp size={15} aria-hidden="true" />
    </button>
    <span role="tooltip" className={open ? "is-open" : ""}>{description}</span>
  </span>;
}

export function IssueCriteriaStep({
  catalog, coverage, alternatives, selected, disabled, onSelect,
}: {
  catalog: ObjectiveCriteriaCatalog;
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
      return <details className="issue-selector-folder issue-criteria-category" key={category.id} open>
        <summary>{category.name}</summary>
        <label className="issue-selector-row">
          <input type="checkbox" checked={allSelected} disabled={disabled || compatible.length === 0} onChange={() => {
            const remaining = selected.filter((item) => !compatibleIds.includes(item));
            onSelect(allSelected ? remaining : [...remaining, ...compatibleIds]);
          }} />
          <span>Seleccionar grupo</span>
        </label>
        {criteria.map((criterion) => {
          const compatibleWithSelection = supportsSelection(criterion, alternatives);
          const count = availableCount(coverage, criterion.id);
          return <div className="issue-selector-row issue-criterion" key={criterion.id}>
            <label>
              <input type="checkbox" checked={selected.includes(criterion.id)} disabled={disabled || !compatibleWithSelection} onChange={(event) => {
                onSelect(event.target.checked ? [...selected, criterion.id] : selected.filter((item) => item !== criterion.id));
              }} />
              <span>{criterion.name} · {criterion.unit}</span>
            </label>
            <CriterionHelp name={criterion.name} description={criterion.description} />
            <small>{!compatibleWithSelection ? "Incompatible" : count === null ? "Consultando…" : count === 0 ? "Sin datos" : `${count}/${alternatives.length} con datos`}</small>
          </div>;
        })}
      </details>;
    })}
  </div>;
}

export function IssueCriteriaSummary({
  catalog, coverage, alternatives, selected, projectNames,
}: {
  catalog: ObjectiveCriteriaCatalog;
  coverage: IssueCoverage | null;
  alternatives: DraftGeometry[];
  selected: string[];
  projectNames: Map<string, string>;
}) {
  const criteria = selected.flatMap((id) => catalog.criteria.filter((criterion) => criterion.id === id));
  const rows = new Map(coverage?.alternatives.map((item) => [draftGeometryKey(item), item.cells]) ?? []);
  if (!criteria.length) return <p>Sin criterios GIS</p>;
  return <div>
    <ul className="issue-selector-summary" aria-label="Cobertura de criterios">
      {criteria.map((criterion) => {
        const count = availableCount(coverage, criterion.id);
        return <li key={criterion.id}>{criterion.name} · {criterion.unit} <small>{count === null ? "Consultando…" : `${count}/${alternatives.length} con datos`}</small></li>;
      })}
    </ul>
    <details className="issue-criteria-matrix">
      <summary>Ver matriz</summary>
      <div>
        <table>
          <thead><tr><th scope="col">Alternativa</th>{criteria.map((criterion) => <th scope="col" key={criterion.id}>{criterion.name} ({criterion.unit})</th>)}</tr></thead>
          <tbody>{alternatives.map((alternative) => {
            const key = draftGeometryKey(alternative);
            return <tr key={key}>
              <th scope="row">{alternative.name} <small>{projectNames.get(alternative.projectId)}</small></th>
              {criteria.map((criterion) => {
                const cell = rows.get(key)?.find((item) => item.criterion_id === criterion.id);
                return <td key={criterion.id}>{cell?.value != null ? new Intl.NumberFormat("es", { maximumFractionDigits: 3 }).format(cell.value)
                  : cell?.status === "pending" ? "Pendiente" : cell?.status === "incompatible" ? "Incompatible" : "Sin datos"}</td>;
              })}
            </tr>;
          })}</tbody>
        </table>
      </div>
    </details>
  </div>;
}
