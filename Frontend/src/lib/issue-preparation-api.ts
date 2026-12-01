import { protectedFetch } from "../auth/protectedFetch.ts";
import type { DraftGeometry } from "./issue-drafts-api.ts";

export type IssueCoverageCell = {
  criterion_id: string;
  unit: string;
  value: number | null;
  status: "available" | "pending" | "insufficient_data" | "incompatible";
};

export type IssueCoverage = {
  catalog_version: string;
  alternatives: Array<Pick<DraftGeometry, "projectId" | "geometryId"> & { cells: IssueCoverageCell[] }>;
};

export async function previewIssuePreparation(
  alternatives: DraftGeometry[], criteria: string[], signal: AbortSignal,
): Promise<IssueCoverage> {
  const response = await protectedFetch("/api/issue-preparation/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      alternatives: alternatives.map(({ projectId, geometryId, version }) => ({ projectId, geometryId, version })),
      criteria,
    }),
    signal,
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(result?.alternatives)) {
    const message = response.status === 412 ? "Cambió una geometría. Recupera el borrador y revisa la selección."
      : response.status === 404 ? "Una de las geometrías seleccionadas ya no está disponible."
        : "No se pudo consultar la cobertura de los criterios.";
    throw new Error(message);
  }
  return result as IssueCoverage;
}
