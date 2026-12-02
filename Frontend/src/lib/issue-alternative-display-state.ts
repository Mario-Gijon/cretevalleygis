export type IssueAlternativeDisplayState = {
  issueId: string | null;
  authorizedIds: Set<string>;
  visibleIds: Set<string>;
  selectedId: string | null;
};

const DISPLAY_STATE_VERSION = 1;

export function issueAlternativeDisplayStorageKey(issueId: string): string {
  return `cv-gis-dss-issue-display:${issueId}`;
}

export function parseIssueAlternativeDisplayState(
  serialized: string | null,
  issueId: string,
): IssueAlternativeDisplayState | null {
  if (serialized === null) return null;
  try {
    const stored = JSON.parse(serialized) as {
      version?: unknown;
      issueId?: unknown;
      authorizedIds?: unknown;
      visibleIds?: unknown;
      selectedId?: unknown;
    };
    if (stored?.version !== DISPLAY_STATE_VERSION || stored.issueId !== issueId
      || !Array.isArray(stored.authorizedIds) || !stored.authorizedIds.every((id) => typeof id === "string")
      || !Array.isArray(stored.visibleIds) || !stored.visibleIds.every((id) => typeof id === "string")
      || !(stored.selectedId === null || typeof stored.selectedId === "string")) return null;
    const authorizedIds = new Set(stored.authorizedIds);
    const visibleIds = new Set(stored.visibleIds.filter((id) => authorizedIds.has(id)));
    return {
      issueId,
      authorizedIds,
      visibleIds,
      selectedId: stored.selectedId && authorizedIds.has(stored.selectedId) ? stored.selectedId : null,
    };
  } catch {
    return null;
  }
}

export function serializeIssueAlternativeDisplayState(state: IssueAlternativeDisplayState): string {
  return JSON.stringify({
    version: DISPLAY_STATE_VERSION,
    issueId: state.issueId,
    authorizedIds: [...state.authorizedIds],
    visibleIds: [...state.visibleIds],
    selectedId: state.selectedId,
  });
}

export function reconcileIssueAlternativeDisplayState(
  issueId: string,
  authorizedIds: Iterable<string>,
  previous: IssueAlternativeDisplayState,
): IssueAlternativeDisplayState {
  const nextAuthorizedIds = new Set(authorizedIds);
  const sameIssue = previous.issueId === issueId;
  const visibleIds = new Set<string>();

  for (const id of nextAuthorizedIds) {
    if (!sameIssue || !previous.authorizedIds.has(id) || previous.visibleIds.has(id)) visibleIds.add(id);
  }

  const selectedId = sameIssue && previous.selectedId && nextAuthorizedIds.has(previous.selectedId)
    ? previous.selectedId
    : nextAuthorizedIds.values().next().value ?? null;

  return { issueId, authorizedIds: nextAuthorizedIds, visibleIds, selectedId };
}

export function toggleAlternativeVisibility(visibleIds: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(visibleIds);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

export function emptyIssueAlternativeDisplayState(issueId: string | null = null): IssueAlternativeDisplayState {
  return { issueId, authorizedIds: new Set(), visibleIds: new Set(), selectedId: null };
}

export function isLatestIssueAlternativeRequest(
  requestGeneration: number,
  latestGeneration: number,
  aborted: boolean,
): boolean {
  return !aborted && requestGeneration === latestGeneration;
}

export function shouldDiscardIssueDisplayState(responseStatus: number): boolean {
  return responseStatus === 401 || responseStatus === 403 || responseStatus === 404 || responseStatus === 410;
}
