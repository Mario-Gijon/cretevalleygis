import {
  GeometrySplitResponseError,
  parseGeometrySplitResponseText,
  validateGeometrySplitResponse,
  validateSplitApiError,
  type GeometrySplitValidatedResult,
} from "./geometry-split-result.ts";
import type { GeometrySplitSnapshot } from "./geometry-split-state.ts";

export type GeometrySplitResponseLike = Pick<Response, "ok" | "status" | "text">;
export type GeometrySplitFetcher = (input: string, init: RequestInit) => Promise<GeometrySplitResponseLike>;

export type GeometrySplitRequestOutcome =
  | { kind: "stale" }
  | { kind: "success"; result: GeometrySplitValidatedResult }
  | { kind: "error"; message: string };

export function geometrySplitRequestCanStart(
  hasActiveRequest: boolean,
  isConfirming: boolean,
  requestStatus: string,
): boolean {
  return !hasActiveRequest && !isConfirming && requestStatus !== "calculating";
}

export function geometrySplitConfirmationCanStart(
  isConfirming: boolean,
  requestStatus: string,
): boolean {
  return !isConfirming && requestStatus === "preview";
}

export async function executeGeometrySplitRequest(options: {
  snapshot: GeometrySplitSnapshot;
  signal: AbortSignal;
  isCurrent: () => boolean;
  fetcher: GeometrySplitFetcher;
}): Promise<GeometrySplitRequestOutcome> {
  const isCurrent = () => !options.signal.aborted && options.isCurrent();
  if (!isCurrent()) return { kind: "stale" };

  try {
    const response = await options.fetcher("/api/geometry/split", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ geometry: options.snapshot.geometry, cut_lines: options.snapshot.cut_lines }),
      signal: options.signal,
    });
    if (!isCurrent()) return { kind: "stale" };

    const responseText = await response.text();
    if (!isCurrent()) return { kind: "stale" };

    if (!response.ok) {
      let body: unknown = null;
      if (new TextEncoder().encode(responseText).byteLength <= 65_536) {
        try { body = JSON.parse(responseText) as unknown; } catch { body = null; }
      }
      if (!isCurrent()) return { kind: "stale" };
      return { kind: "error", message: validateSplitApiError(response.status, body) };
    }

    const rawResult = parseGeometrySplitResponseText(responseText);
    if (!isCurrent()) return { kind: "stale" };
    const result = validateGeometrySplitResponse(rawResult, options.snapshot);
    if (!isCurrent()) return { kind: "stale" };
    return { kind: "success", result };
  } catch (error) {
    if (!isCurrent()) return { kind: "stale" };
    return {
      kind: "error",
      message: error instanceof GeometrySplitResponseError
        ? error.message
        : "No se pudo contactar con el servicio de división.",
    };
  }
}

export function splitResultCanBeConfirmed(
  resultIdentityKey: string | null,
  currentSnapshotKey: string | null,
  requestStatus: string,
  pieceCount: number,
): boolean {
  return requestStatus === "preview"
    && Boolean(resultIdentityKey)
    && resultIdentityKey === currentSnapshotKey
    && Number.isInteger(pieceCount)
    && pieceCount > 0;
}
