import { protectedFetch } from "../auth/protectedFetch.ts";
import { parseIssuePreparationPreview, type IssueCoverage, type IssuePreparationCatalog } from "./issue-preparation-api.ts";

export type DraftGeometry = {
  projectId: string;
  geometryId: string;
  version: string;
  name: string;
  type: "Point" | "LineString" | "Polygon" | "MultiPolygon";
  publicationId?: string;
};

export type DraftSelection = { step?: number; alternatives?: DraftGeometry[]; criteria?: string[] };

export type SharedIssueDraft = {
  id: string;
  state: "active" | "completed" | "discarded";
  version: number;
  gis: DraftSelection;
  hasGeneratedSelection: boolean;
  generatedSelectionCurrent: boolean;
  preparationReviewed?: boolean;
};

export class IssueDraftApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code = "") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function hasExactSolarPreparation({
  solarSelected, preparationReviewed, solarEligible, preparationFingerprint,
}: {
  solarSelected: boolean;
  preparationReviewed: boolean;
  solarEligible: boolean;
  preparationFingerprint?: string | null;
}): boolean {
  return !solarSelected || (preparationReviewed && solarEligible
    && /^[a-f0-9]{64}$/.test(preparationFingerprint ?? ""));
}

export function hasExactIssuePreparation({
  criteriaSelected, preparationReviewed, objectiveEligible, solarSelected, solarEligible, preparationFingerprint,
}: {
  criteriaSelected: boolean;
  preparationReviewed: boolean;
  objectiveEligible: boolean;
  solarSelected: boolean;
  solarEligible: boolean;
  preparationFingerprint?: string | null;
}): boolean {
  return !criteriaSelected || (preparationReviewed && objectiveEligible
    && (!solarSelected || solarEligible) && /^[a-f0-9]{64}$/.test(preparationFingerprint ?? ""));
}

async function draftRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await protectedFetch(`/dss-auth/gis/drafts/${path}`, { credentials: "same-origin", ...init });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.success !== true) {
    throw new IssueDraftApiError(result?.message || "No se pudo acceder al borrador del DSS.", response.status, result?.error?.code);
  }
  return result.data as T;
}

export function getSharedIssueDraft(id: string, signal?: AbortSignal): Promise<SharedIssueDraft> {
  return draftRequest(encodeURIComponent(id), { signal });
}

export function getActiveIssueDraft(signal?: AbortSignal): Promise<SharedIssueDraft | null> {
  return draftRequest("current", { signal });
}

export function startSharedIssueDraft(signal?: AbortSignal): Promise<SharedIssueDraft> {
  return draftRequest("current", { method: "POST", signal });
}

export function saveSharedIssueSelection(
  draft: SharedIssueDraft, gis: DraftSelection, operationId: string, signal?: AbortSignal,
): Promise<SharedIssueDraft> {
  return draftRequest(encodeURIComponent(draft.id), {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: draft.version, operationId, gis }),
    signal,
  });
}

export function generateSharedIssueDraft(
  draft: SharedIssueDraft, mode: "append" | "replace", signal?: AbortSignal, preparationFingerprint?: string,
): Promise<SharedIssueDraft> {
  if (preparationFingerprint !== undefined && !/^[a-f0-9]{64}$/.test(preparationFingerprint)) {
    throw new Error("La identidad del preview solar no es válida.");
  }
  return draftRequest(`${encodeURIComponent(draft.id)}/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: draft.version, mode, ...(preparationFingerprint ? { preparationFingerprint } : {}) }),
    signal,
  });
}

export async function reviewSharedIssuePreparation(
  draft: SharedIssueDraft, catalog: IssuePreparationCatalog, signal?: AbortSignal,
): Promise<{ draft: SharedIssueDraft; coverage: IssueCoverage }> {
  const result = await draftRequest<{ draft: SharedIssueDraft; preview: unknown }>(
    `${encodeURIComponent(draft.id)}/preparation/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: draft.version }),
      signal,
    },
  );
  const coverage = parseIssuePreparationPreview(
    result.preview,
    result.draft.gis.alternatives ?? [],
    result.draft.gis.criteria ?? [],
    catalog,
  );
  return { draft: result.draft, coverage };
}

export function discardSharedIssueDraft(draft: SharedIssueDraft, signal?: AbortSignal): Promise<null> {
  return draftRequest(encodeURIComponent(draft.id), {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ version: draft.version }),
    signal,
  });
}
