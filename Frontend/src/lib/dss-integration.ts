import { configuredDssLocation } from "@/auth/location";

const STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const PUBLICATION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DSS_ISSUE_PATTERN = /^[a-f0-9]{24}$/i;

export function buildDssReturnUrl(state: string, publicationId?: string): URL | null {
  const url = configuredDssLocation(import.meta.env.VITE_DSS_RETURN_URL, "/dashboard/create");
  if (!url || !STATE_PATTERN.test(state)) return null;
  if (publicationId) {
    if (!PUBLICATION_PATTERN.test(publicationId)) return null;
    url.searchParams.set("gis_publication", publicationId);
  } else {
    url.searchParams.set("gis_cancelled", "1");
  }
  url.searchParams.set("gis_state", state);
  return url;
}

/** Build a same-origin return route for a read-only Issue handoff from DSS. */
export function buildDssIssueReturnUrl(
  dssReturnUrl: string | null | undefined,
  issueId: string | null | undefined,
  returnView: string | null | undefined,
  returnTab?: number,
): URL | null {
  const configured = configuredDssLocation(import.meta.env.VITE_DSS_RETURN_URL, "/dashboard/create");
  if (!dssReturnUrl || !configured) return null;
  try {
    const url = new URL(dssReturnUrl);
    if (url.origin !== configured.origin || url.pathname !== configured.pathname
      || url.username || url.password || url.search || url.hash) return null;
    const view = returnView === "finished" ? "finished" : "active";
    url.pathname = `/dashboard/${view}`;
    url.search = "";
    url.hash = "";
    if (issueId && DSS_ISSUE_PATTERN.test(issueId)) url.searchParams.set("gis_return_issue", issueId);
    if (view === "active" && Number.isInteger(returnTab) && (returnTab as number) >= 0 && (returnTab as number) <= 4) {
      url.searchParams.set("gis_return_tab", String(returnTab));
    }
    return url;
  } catch {
    return null;
  }
}
