import { APP_BASE_PATH } from "../lib/app-path.ts";

const STATE = /^[A-Za-z0-9_-]{32,128}$/;
const DRAFT_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const ISSUE_ID = /^[a-f0-9]{24}$/i;
const LOGIN_ATTEMPT_KEY = "cv-gis-login-attempt";

export function configuredDssLocation(raw: string | undefined, pathname: string): URL | null {
  try {
    const url = new URL(raw ?? "");
    const localHttp = import.meta.env.DEV && url.protocol === "http:"
      && ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((!localHttp && url.protocol !== "https:") || url.username || url.password
      || url.pathname !== pathname || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export function readGisLocation(source: URL) {
  const target = new URL(APP_BASE_PATH, source.origin);
  if (!/^[a-zA-Z0-9_=&-]*$/.test(source.search.slice(1))) {
    return { target, state: null, draftId: null, invalid: true };
  }
  const keys = [...source.searchParams.keys()];
  const state = source.searchParams.get("dss_state");
  const draftId = source.searchParams.get("dss_draft_id");
  const issueId = source.searchParams.get("dss_issue_id");
  const view = source.searchParams.get("dss_return_view");
  const tab = source.searchParams.get("dss_return_tab");
  const validIssue = keys.length === new Set(keys).size && keys.every(
    (key) => ["dss_issue_id", "dss_return_view", "dss_return_tab"].includes(key),
  ) && ISSUE_ID.test(issueId ?? "")
    && (view === null || view === "active" || view === "finished")
    && (tab === null || (view === "active" && /^[0-4]$/.test(tab)));
  const atBase = source.pathname === APP_BASE_PATH || source.pathname === APP_BASE_PATH.slice(0, -1);
  if (atBase && !source.hash && validIssue && issueId) {
    target.searchParams.set("dss_issue_id", issueId);
    if (view) target.searchParams.set("dss_return_view", view);
    if (tab) target.searchParams.set("dss_return_tab", tab);
    return { target, state: null, draftId: null, invalid: false };
  }
  if (atBase && !source.hash && keys.length === 1 && state && STATE.test(state)) {
    target.searchParams.set("dss_state", state);
    return { target, state, draftId: null, invalid: false };
  }
  if (atBase && !source.hash && keys.length === 1 && draftId && DRAFT_ID.test(draftId)) {
    target.searchParams.set("dss_draft_id", draftId);
    return { target, state: null, draftId, invalid: false };
  }
  return { target, state: null, draftId: null, invalid: !atBase || keys.length > 0 || Boolean(source.hash) };
}

export function buildLoginUrl(target: URL): URL | null {
  const dss = configuredDssLocation(import.meta.env.VITE_DSS_FRONTEND_URL, "/")
    ?? configuredDssLocation(import.meta.env.VITE_DSS_RETURN_URL, "/dashboard/create");
  if (!dss) return null;
  const login = new URL("/login", dss);
  login.searchParams.set("returnTo", target.toString());
  return login;
}

export function reserveLoginRedirect(): boolean {
  try {
    if (sessionStorage.getItem(LOGIN_ATTEMPT_KEY)) return false;
    sessionStorage.setItem(LOGIN_ATTEMPT_KEY, "1");
    return true;
  } catch {
    // Without tab storage, rely on an explicit action to avoid a redirect loop.
    return false;
  }
}

export function clearLoginRedirect(): void {
  try {
    sessionStorage.removeItem(LOGIN_ATTEMPT_KEY);
  } catch { /* Tab storage can be disabled. */ }
}
