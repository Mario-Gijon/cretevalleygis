import { useEffect, useState } from "react";
import { ArrowUpRight, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { protectedFetch } from "@/auth/protectedFetch";

type GisIssueSummary = {
  id: string;
  name: string;
  role: "creator" | "expert";
  status: "active" | "finished";
  geometryCount: number;
};

export function DssIssuesList({ onOpenIssue }: { onOpenIssue: (id: string, status: GisIssueSummary["status"]) => void }) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<GisIssueSummary[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const timeout = window.setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: query.trim(), offset: String(offset) });
        const response = await protectedFetch(`/dss-auth/gis/issues?${params}`, { signal: controller.signal });
        const body = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(body?.data?.items)) throw new Error("No se pudieron cargar tus Issues.");
        if (!controller.signal.aborted) {
          const loaded = body.data.items as GisIssueSummary[];
          setItems((previous) => offset > 0 ? [...previous, ...loaded] : loaded);
          setNextOffset(body.data.nextOffset);
        }
      } catch (reason) {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "No se pudieron cargar tus Issues.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }, query ? 250 : 0);
    return () => { controller.abort(); window.clearTimeout(timeout); };
  }, [offset, query, retry]);

  return <section className="workspace-issues" aria-label="Mis Issues" aria-busy={loading}>
    <label className="project-manager-search">
      <Search size={16} aria-hidden="true" />
      <span className="sr-only">Buscar Issues</span>
      <input type="search" value={query} placeholder="Buscar Issues…" maxLength={120} onChange={(event) => {
        setQuery(event.target.value);
        setOffset(0);
        setItems([]);
        setNextOffset(null);
      }} />
    </label>
    {error && <div className="project-manager-message project-manager-message--error" role="alert">
      {error} <Button size="small" variant="ghost" onClick={() => setRetry((value) => value + 1)}>Reintentar</Button>
    </div>}
    {!items.length && !error && <p role="status">{loading ? "Cargando Issues…" : query ? "No hay resultados." : "Aún no hay Issues geográficos."}</p>}
    <ul className="workspace-issues-list">
      {items.map((issue) => <li key={issue.id}>
        <div>
          <strong>{issue.name}</strong>
          <small>{issue.role === "creator" ? "Creador" : "Experto"} · {issue.status === "finished" ? "Finalizado" : "Activo"} · {issue.geometryCount} {issue.geometryCount === 1 ? "alternativa" : "alternativas"}</small>
        </div>
        <Button size="small" variant="outline" aria-label={`Abrir ${issue.name}`} onClick={() => onOpenIssue(issue.id, issue.status)}>
          Abrir <ArrowUpRight size={14} aria-hidden="true" />
        </Button>
      </li>)}
    </ul>
    {nextOffset !== null && <Button size="small" variant="ghost" disabled={loading} onClick={() => setOffset(nextOffset)}>Cargar más</Button>}
  </section>;
}
