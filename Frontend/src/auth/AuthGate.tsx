import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { GISSessionContext, type GISSessionUser } from "@/auth/GISSessionContext";
import { Button } from "@/components/ui/button";
import { LoaderCircle, LogIn, RefreshCw, ShieldCheck } from "lucide-react";

type Props = { children: ReactNode };

const DSS_FRONTEND_URL = import.meta.env.VITE_DSS_FRONTEND_URL || "http://localhost:5173";
const DSS_RETURN_URL = import.meta.env.VITE_DSS_RETURN_URL || "http://localhost:5173/dashboard/create";

async function readProfile(): Promise<GISSessionUser | null> {
  const profileResponse = await fetch("/dss-auth/gis/me", { credentials: "include", cache: "no-store" });
  if (!profileResponse.ok) return null;
  const profilePayload = await profileResponse.json();
  const profile = profilePayload?.data?.user;
  if (!profile || typeof profile.email !== "string") return null;

  const identityResponse = await fetch("/api/auth/me", { credentials: "same-origin", cache: "no-store" });
  if (!identityResponse.ok) return null;
  const identity = await identityResponse.json();
  if (typeof identity?.user_id !== "string" || typeof identity?.role !== "string") return null;
  return {
    user_id: identity.user_id,
    email: profile.email,
    name: typeof profile.name === "string" ? profile.name : "",
    role: identity.role,
    isAdmin: identity.role === "admin",
  };
}

async function establishSession(): Promise<GISSessionUser | null> {
  const current = await readProfile();
  if (current) return current;
  try {
    const refreshed = await fetch("/dss-auth/refresh", { credentials: "include", cache: "no-store" });
    if (!refreshed.ok) return null;
    return await readProfile();
  } catch {
    return null;
  }
}

function buildLoginUrl(): string {
  const destination = new URL("/login", DSS_FRONTEND_URL);
  destination.searchParams.set("returnTo", `${window.location.origin}/`);
  return destination.toString();
}

export function AuthGate({ children }: Props) {
  const [user, setUser] = useState<GISSessionUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [expired, setExpired] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshSession = useCallback(async () => {
    try {
      const current = await establishSession();
      if (!current) {
        if (user) setExpired(true);
        else setError("No se pudo verificar una sesión DSS activa.");
        return;
      }
      setUser(current);
      setExpired(false);
      setError(null);
    } catch {
      if (user) setExpired(true);
      else setError("El servicio DSS no está disponible ahora.");
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => { void refreshSession(); }, []); // Initial auth handshake only.

  useEffect(() => {
    if (!user) return;
    const timer = window.setInterval(() => { void refreshSession(); }, 10 * 60 * 1000);
    return () => window.clearInterval(timer);
  }, [refreshSession, user]);

  const logout = useCallback(async () => {
    try {
      await fetch("/dss-auth/logout", { method: "POST", credentials: "include" });
    } finally {
      setUser(null);
      setExpired(false);
      setError(null);
    }
  }, []);

  const context = useMemo(() => user ? ({ user, dssReturnUrl: DSS_RETURN_URL, logout }) : null, [user, logout]);
  if (loading && !user) {
    return <div className="gis-auth-screen" role="status"><LoaderCircle className="spinner" size={22} /> Verificando sesión DSS…</div>;
  }
  if (!user) {
    return (
      <main className="gis-auth-screen">
        <section className="gis-auth-card">
          <span className="gis-auth-card__icon"><ShieldCheck size={23} /></span>
          <p className="eyebrow">Crete Valley GIS</p>
          <h1>Accede con tu cuenta DSS</h1>
          <p>El DSS gestiona tu sesión. GIS no guarda contraseñas ni crea cuentas independientes.</p>
          {error && <p className="gis-auth-error" role="alert">{error}</p>}
          <Button asChild><a href={buildLoginUrl()}><LogIn size={15} /> Iniciar sesión en DSS</a></Button>
          <Button variant="ghost" size="small" onClick={() => { setLoading(true); void refreshSession(); }}><RefreshCw size={13} /> Reintentar</Button>
        </section>
      </main>
    );
  }

  return (
    <GISSessionContext.Provider value={context!}>
      {children}
      {expired && (
        <div className="gis-session-expired" role="alertdialog" aria-modal="true" aria-labelledby="gis-session-expired-title">
          <section className="gis-auth-card">
            <p className="eyebrow">Sesión DSS caducada</p>
            <h2 id="gis-session-expired-title">Vuelve a iniciar sesión</h2>
            <p>El mapa permanece en memoria mientras renuevas la sesión.</p>
            <Button asChild><a href={buildLoginUrl()}><LogIn size={15} /> Continuar con DSS</a></Button>
          </section>
        </div>
      )}
    </GISSessionContext.Provider>
  );
}
