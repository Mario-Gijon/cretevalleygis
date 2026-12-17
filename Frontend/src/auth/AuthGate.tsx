import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { GISSessionContext, type GISSessionUser } from "@/auth/GISSessionContext";
import { Button } from "@/components/ui/button";
import { LoaderCircle, LogIn, RefreshCw, ShieldCheck } from "lucide-react";
import { buildLoginUrl, clearLoginRedirect, configuredDssLocation, readGisLocation, reserveLoginRedirect } from "./location";
import { establishSession, SessionCheckError, validateDraftHandoff } from "./session";
import { getSharedIssueDraft, IssueDraftApiError } from "@/lib/issue-drafts-api";
import { invalidateProtectedRequests, watchUnauthorized } from "./protectedFetch";
import { APP_BASE_PATH, appPath } from "../lib/app-path.ts";

type Status = "loading" | "ready" | "login" | "denied" | "error" | "context";
const DSS_RETURN_URL = configuredDssLocation(import.meta.env.VITE_DSS_RETURN_URL, "/dashboard/create");

export function AuthGate({ children }: { children: ReactNode }) {
  const [location] = useState(() => {
    const source = new URL(window.location.href);
    const handoff = window.history.state?.dssHandoff;
    if ((source.pathname === APP_BASE_PATH || source.pathname === APP_BASE_PATH.slice(0, -1))
      && !source.search && !source.hash && typeof handoff === "string") {
      source.searchParams.set("dss_state", handoff);
    }
    return readGisLocation(source);
  });
  const [user, setUser] = useState<GISSessionUser | null>(null);
  const [status, setStatus] = useState<Status>("loading");
  const identity = useRef<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const loggingOut = useRef(false);
  const logoutFailed = useRef(false);
  const login = buildLoginUrl(location.target);

  const refreshSession = useCallback(async () => {
    if (loggingOut.current || logoutFailed.current || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    let checkingDraft = false;
    try {
      const current = await establishSession(controller.signal);
      if (identity.current && identity.current !== current.user_id) {
        invalidateProtectedRequests();
        setUser(null);
        setStatus("loading");
      }
      identity.current = current.user_id;
      clearLoginRedirect();
      if (location.invalid) {
        setUser(null);
        setStatus("context");
        return;
      }
      if (location.state) {
        checkingDraft = true;
        await validateDraftHandoff(location.state, controller.signal);
      }
      if (location.draftId) {
        checkingDraft = true;
        const draft = await getSharedIssueDraft(location.draftId, controller.signal);
        if (draft.state !== "active") throw new IssueDraftApiError("El borrador ya no está disponible.", 404);
      }
      if (controller.signal.aborted) return;
      setUser(current);
      setStatus("ready");
      if (location.state) window.history.replaceState({ dssHandoff: location.state }, "", APP_BASE_PATH);
    } catch (error) {
      if (controller.signal.aborted) return;
      invalidateProtectedRequests();
      setUser(null);
      const code = error instanceof SessionCheckError || error instanceof IssueDraftApiError ? error.status : null;
      if (code === 401) {
        setStatus("login");
        const redirect = buildLoginUrl(location.target);
        if (redirect && reserveLoginRedirect()) window.location.replace(redirect);
      } else {
        setStatus(code === 403 ? "denied" : checkingDraft && code === 404 ? "context" : "error");
      }
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [location]);

  useEffect(() => {
    const revalidate = () => { void refreshSession(); };
    const revalidateWhenVisible = () => {
      if (document.visibilityState === "visible") revalidate();
    };
    revalidate();
    const unwatch = watchUnauthorized(revalidate);
    window.addEventListener("focus", revalidate);
    window.addEventListener("pageshow", revalidate);
    document.addEventListener("visibilitychange", revalidateWhenVisible);
    const timer = window.setInterval(revalidateWhenVisible, 30 * 1000);
    return () => {
      unwatch();
      window.removeEventListener("focus", revalidate);
      window.removeEventListener("pageshow", revalidate);
      document.removeEventListener("visibilitychange", revalidateWhenVisible);
      window.clearInterval(timer);
      request.current?.abort();
      request.current = null;
    };
  }, [refreshSession]);

  const logout = async () => {
    if (loggingOut.current) return;
    loggingOut.current = true;
    request.current?.abort();
    invalidateProtectedRequests();
    identity.current = null;
    setUser(null);
    setStatus("loading");
    try {
      const response = await fetch(appPath("/dss-auth/logout"), { method: "POST", credentials: "same-origin", cache: "no-store" });
      if (!response.ok) throw new Error("Logout unavailable");
      clearLoginRedirect();
      window.location.replace(login ? new URL("/login", login) : APP_BASE_PATH);
    } catch {
      logoutFailed.current = true;
      setStatus("error");
    } finally {
      loggingOut.current = false;
    }
  };

  if (status === "ready" && user) {
    return (
      <GISSessionContext.Provider key={user.user_id} value={{
        user, dssReturnUrl: DSS_RETURN_URL?.toString() ?? "", draftHandoff: location.state, draftId: location.draftId, logout,
      }}>
        {children}
      </GISSessionContext.Provider>
    );
  }
  if (status === "loading") {
    return <main className="gis-auth-screen" role="status"><LoaderCircle className="spinner" size={22} /> Verificando sesión DSS…</main>;
  }

  return (
    <main className="gis-auth-screen">
      <section className="gis-auth-card">
        <span className="gis-auth-card__icon"><ShieldCheck size={23} /></span>
        <p className="eyebrow">Crete Valley GIS</p>
        <h1>{status === "login" ? "Inicia sesión en DSS" : status === "context" ? "Acceso GIS no disponible" : status === "denied" ? "Acceso denegado" : "No se pudo verificar la sesión"}</h1>
        {status === "login" && login && <Button asChild><a href={login.toString()}><LogIn size={15} /> Continuar con DSS</a></Button>}
        {status === "login" && !login && <p role="alert">La dirección del DSS no está configurada.</p>}
        {status === "context" && <>
          <p role="alert">El enlace no es válido, ha caducado o no pertenece a esta cuenta.</p>
          <Button asChild><a href={DSS_RETURN_URL?.toString() ?? "/"}>Volver a un espacio seguro</a></Button>
          <a href={APP_BASE_PATH}>Abrir GIS</a>
        </>}
        {status === "error" && <p role="alert">{logoutFailed.current ? "No se pudo cerrar la sesión en el DSS." : "Comprueba la conexión o vuelve a intentarlo en unos instantes."}</p>}
        {(status === "error" || status === "denied") && <Button variant="ghost" size="small" onClick={() => {
          if (logoutFailed.current) void logout();
          else {
            setStatus("loading");
            void refreshSession();
          }
        }}><RefreshCw size={13} /> Reintentar</Button>}
      </section>
    </main>
  );
}
