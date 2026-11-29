const STATE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const PUBLICATION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function configuredDssReturnUrl(): URL | null {
  if (!import.meta.env.DEV) return null;
  const raw = import.meta.env.VITE_DSS_RETURN_URL;
  if (!raw) return null;

  try {
    const url = new URL(raw);
    if (
      url.protocol !== "http:" ||
      !["localhost", "127.0.0.1"].includes(url.hostname) ||
      url.username || url.password ||
      url.pathname !== "/dashboard/create" || url.search || url.hash
    ) return null;
    return url;
  } catch {
    return null;
  }
}

export function isDssIntegrationConfigured(): boolean {
  return configuredDssReturnUrl() !== null;
}

/** Consume the opaque, short-lived state supplied by the DSS and remove it from history. */
export function readDssIntegrationState(): string | null {
  if (!configuredDssReturnUrl()) return null;
  const url = new URL(window.location.href);
  const state = url.searchParams.get("dss_state");
  if (!state || !STATE_PATTERN.test(state)) return null;
  url.searchParams.delete("dss_state");
  window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  return state;
}

export function buildDssReturnUrl(state: string, publicationId?: string): URL | null {
  const url = configuredDssReturnUrl();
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
