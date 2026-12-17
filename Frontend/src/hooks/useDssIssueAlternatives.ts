import { protectedFetch } from "../auth/protectedFetch.ts";
import { appPath } from "../lib/app-path.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Feature from "ol/Feature.js";
import type Map from "ol/Map.js";
import GeoJSON from "ol/format/GeoJSON.js";
import { getArea } from "ol/sphere.js";
import type Geometry from "ol/geom/Geometry.js";
import { createEmpty, extend, isEmpty } from "ol/extent.js";
import VectorLayer from "ol/layer/Vector.js";
import VectorSource from "ol/source/Vector.js";
import CircleStyle from "ol/style/Circle.js";
import Fill from "ol/style/Fill.js";
import Stroke from "ol/style/Stroke.js";
import Style from "ol/style/Style.js";
import type { FeatureLike } from "ol/Feature.js";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import {
  emptyIssueAlternativeDisplayState,
  issueAlternativeDisplayStorageKey,
  isLatestIssueAlternativeRequest,
  parseIssueAlternativeDisplayState,
  reconcileIssueAlternativeDisplayState,
  serializeIssueAlternativeDisplayState,
  shouldDiscardIssueDisplayState,
  toggleAlternativeVisibility,
} from "@/lib/issue-alternative-display-state";

export type IssueGeoJSON = { type: string; coordinates: unknown };
export type DssIssueAlternative = {
  id: string; name: string; description: string | null; position: number;
  geographic: boolean; geometry?: IssueGeoJSON | null; geometryId?: string;
  publicationId?: string; sourceName?: string | null; areaM2?: number;
};
export type DssIssueCriterion = {
  id: string; criterionId: string; name: string; description?: string | null;
  unit: string; autoEvaluation: boolean;
  values: Array<{ alternativeId: string; value: number | null; status: string; unit: string }>;
};
export type DssDecisionResult = {
  version: 1;
  discriminates?: boolean;
  ranking: Array<{ alternativeId: string; name: string; score: number; rank: number }>;
  criteria: Array<{ id: string; name: string; type: string; evaluationMode: "objective" | "expert"; unit: string | null; weight: number }>;
};
type IssueContext = {
  issue: { id: string; name: string; status: "active" | "finished" };
  alternatives: DssIssueAlternative[]; criteria: DssIssueCriterion[];
  decisionResult?: DssDecisionResult;
  snapshot: "frozen_issue_sources"; terrainModel: "current_cartography";
};
const COLORS = ["#134f8a", "#d97706", "#008c86", "#7c3aed", "#c2415b", "#475569", "#65a30d", "#0369a1"];

function makeLayerStyle(feature: FeatureLike, alternatives: DssIssueAlternative[], selectedId: string | null): Style | undefined {
  if (feature.get("visible") === false) return undefined;
  const id = String(feature.get("alternativeId") ?? "");
  const index = alternatives.findIndex((item) => item.id === id);
  const color = COLORS[Math.max(0, index) % COLORS.length];
  const selected = id === selectedId;
  const geometryType = feature.getGeometry()?.getType();
  if (geometryType === "Point" || geometryType === "MultiPoint") {
    return new Style({ image: new CircleStyle({
      radius: selected ? 8 : 6, fill: new Fill({ color }),
      stroke: new Stroke({ color: "#ffffff", width: selected ? 3 : 2 }),
    }) });
  }
  return new Style({
    fill: new Fill({ color: color + "26" }),
    stroke: new Stroke({ color, width: selected ? 4 : 2.5 }),
  });
}

function saveAlternativeDisplayState(state: ReturnType<typeof emptyIssueAlternativeDisplayState>): void {
  if (!state.issueId) return;
  try {
    window.sessionStorage.setItem(issueAlternativeDisplayStorageKey(state.issueId), serializeIssueAlternativeDisplayState(state));
  } catch { /* the map remains usable when session storage is unavailable */ }
}

function discardAlternativeDisplayState(issueId: string): void {
  try { window.sessionStorage.removeItem(issueAlternativeDisplayStorageKey(issueId)); }
  catch { /* preferences are never used unless the issue is authorized again */ }
}

export function useDssIssueAlternatives(issueId: string | null) {
  const [context, setContext] = useState<IssueContext | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [visibleIds, setVisibleIds] = useState<Set<string>>(new Set());
  const abortRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const displayStateRef = useRef(emptyIssueAlternativeDisplayState());
  const [layer] = useState(() => new VectorLayer({
    source: new VectorSource<Feature<Geometry>>(), visible: true, zIndex: 20,
  }));

  const load = useCallback(async () => {
    if (!issueId) return;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const generation = ++generationRef.current;
    if (displayStateRef.current.issueId !== issueId) {
      let restored: ReturnType<typeof parseIssueAlternativeDisplayState> = null;
      try {
        restored = parseIssueAlternativeDisplayState(
          window.sessionStorage.getItem(issueAlternativeDisplayStorageKey(issueId)), issueId,
        );
      } catch { /* use fresh defaults when session storage is unavailable */ }
      displayStateRef.current = restored ?? emptyIssueAlternativeDisplayState(issueId);
    }
    let clearDisplayPreferences = false;
    layer.setVisible(false);
    layer.getSource()?.clear(true);
    setContext(null);
    setVisibleIds(new Set());
    setSelectedId(null);
    setStatus("loading");
    setError(null);
    const getContext = () => protectedFetch("/api/dss/issues/" + encodeURIComponent(issueId) + "/alternatives", {
      credentials: "include", cache: "no-store", signal: controller.signal,
    });
    try {
      let response = await getContext();
      if (response.status === 401) {
        const refreshed = await fetch(appPath("/dss-auth/refresh"), {
          credentials: "include", cache: "no-store", signal: controller.signal,
        });
        if (refreshed.ok) response = await getContext();
      }
      if (!response.ok) {
        clearDisplayPreferences = shouldDiscardIssueDisplayState(response.status);
        const payload = await response.json().catch(() => ({}));
        const detail = String(payload?.detail ?? "");
        if (response.status === 401) throw new Error("La sesión DSS ha caducado. Vuelve al DSS e inicia sesión de nuevo.");
        if (response.status === 403) throw new Error("No tienes permiso para consultar este problema.");
        if (response.status === 404 && /snapshot|geometry|published/i.test(detail)) throw new Error("Una publicación geográfica vinculada ya no está disponible.");
        if (response.status === 404) throw new Error("El problema no existe o no está disponible para esta cuenta.");
        if (response.status === 503 || response.status === 502) throw new Error("No se pudo conectar con DSS o GIS. Puedes reintentar sin salir del mapa.");
        throw new Error(detail || "No se pudieron recuperar las alternativas geográficas.");
      }
      const next = await response.json() as IssueContext;
      if (!isLatestIssueAlternativeRequest(generation, generationRef.current, controller.signal.aborted)) return;
      if (!next?.issue?.id || !Array.isArray(next.alternatives) || !Array.isArray(next.criteria)) throw new Error("GIS recibió un contexto de problema incompleto.");
      next.alternatives = next.alternatives.filter((alternative) => alternative.geographic && Boolean(alternative.geometry));
      const format = new GeoJSON();
      const areaByAlternative = new globalThis.Map<string, number>();
      const features = next.alternatives.flatMap((alternative) => {
        if (!alternative.geographic || !alternative.geometry) return [];
        const feature = format.readFeature({
          type: "Feature",
          geometry: alternative.geometry as never,
          properties: { alternativeId: alternative.id, name: alternative.name, visible: true },
        }, { dataProjection: "EPSG:4326", featureProjection: "EPSG:3857" }) as Feature<Geometry>;
        feature.setId(alternative.id);
        const geometry = feature.getGeometry();
        const areaM2 = geometry && (geometry.getType() === "Polygon" || geometry.getType() === "MultiPolygon")
          ? getArea(geometry, { projection: "EPSG:3857" })
          : undefined;
        if (areaM2 !== undefined) areaByAlternative.set(alternative.id, areaM2);
        feature.set("areaM2", areaM2);
        return [feature];
      });
      next.alternatives = next.alternatives.map((alternative) => ({
        ...alternative,
        ...(areaByAlternative.has(alternative.id) ? { areaM2: areaByAlternative.get(alternative.id) } : {}),
      }));
      const nextDisplayState = reconcileIssueAlternativeDisplayState(
        issueId,
        next.alternatives.filter((item) => item.geographic).map((item) => item.id),
        displayStateRef.current,
      );
      displayStateRef.current = nextDisplayState;
      saveAlternativeDisplayState(nextDisplayState);
      features.forEach((feature) => feature.set("visible", nextDisplayState.visibleIds.has(String(feature.get("alternativeId")))));
      const source = layer.getSource();
      source?.clear(true);
      source?.addFeatures(features);
      setContext(next);
      setVisibleIds(nextDisplayState.visibleIds);
      setSelectedId(nextDisplayState.selectedId);
      layer.setVisible(true);
      setStatus("ready");
    } catch (reason) {
      if (!isLatestIssueAlternativeRequest(generation, generationRef.current, controller.signal.aborted)) return;
      layer.setVisible(false);
      layer.getSource()?.clear(true);
      setContext(null);
      setVisibleIds(new Set());
      setSelectedId(null);
      if (clearDisplayPreferences) {
        displayStateRef.current = emptyIssueAlternativeDisplayState();
        discardAlternativeDisplayState(issueId);
      }
      setError(reason instanceof Error ? reason.message : "No se pudo cargar la consulta GIS.");
      setStatus("error");
    }
  }, [issueId, layer]);

  useEffect(() => {
    if (!issueId) {
      displayStateRef.current = emptyIssueAlternativeDisplayState();
      setContext(null);
      setStatus("idle");
      setVisibleIds(new Set());
      setSelectedId(null);
      layer.setVisible(false);
      layer.getSource()?.clear(true);
      return;
    }
    void load();
    let lastRevalidationAt = 0;
    const revalidate = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastRevalidationAt < 500) return;
      lastRevalidationAt = now;
      void load();
    };
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      generationRef.current += 1;
      abortRef.current?.abort();
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [issueId, layer, load]);

  useEffect(() => {
    layer.setStyle((feature) => makeLayerStyle(feature, context?.alternatives ?? [], selectedId));
  }, [context?.alternatives, layer, selectedId, visibleIds]);

  const select = useCallback((id: string) => {
    displayStateRef.current = { ...displayStateRef.current, selectedId: id };
    saveAlternativeDisplayState(displayStateRef.current);
    setSelectedId(id);
  }, []);
  const toggleVisibility = useCallback((id: string) => {
    const next = toggleAlternativeVisibility(displayStateRef.current.visibleIds, id);
    displayStateRef.current = { ...displayStateRef.current, visibleIds: next };
    saveAlternativeDisplayState(displayStateRef.current);
    const visible = next.has(id);
    layer.getSource()?.getFeatures().find((feature) => feature.get("alternativeId") === id)?.set("visible", visible);
    setVisibleIds(next);
  }, [layer]);
  const fitAll = useCallback((map: Map) => {
    const extent = createEmpty();
    layer.getSource()?.getFeatures().forEach((feature) => {
      if (feature.get("visible") === false) return;
      const geometry = feature.getGeometry();
      if (geometry) extend(extent, geometry.getExtent());
    });
    if (!isEmpty(extent)) map.getView().fit(extent, { padding: [96, 72, 96, 72], maxZoom: 12, duration: 450 });
  }, [layer]);
  const focus = useCallback((id: string, map: Map | null) => {
    const feature = layer.getSource()?.getFeatures().find((item) => item.get("alternativeId") === id);
    const geometry = feature?.getGeometry();
    if (!geometry || !map) return;
    displayStateRef.current = { ...displayStateRef.current, selectedId: id };
    saveAlternativeDisplayState(displayStateRef.current);
    setSelectedId(id);
    map.getView().fit(geometry.getExtent(), { padding: [110, 100, 110, 100], maxZoom: 13, duration: 450 });
  }, [layer]);

  const terrainElements = useMemo(() => (context?.alternatives ?? []).filter((alternative) => visibleIds.has(alternative.id)).flatMap((alternative): DrawnElement[] => {
    const geometry = alternative.geometry;
    if (!geometry) return [];
    const base = { id: alternative.id, name: alternative.name, geometryRevision: 0 };
    if (geometry.type === "Point") return [{ ...base, geometryType: "Point", geoJsonPoint: geometry as unknown as DrawnElement["geoJsonPoint"] }];
    if (geometry.type === "LineString") return [{ ...base, geometryType: "LineString", geoJsonLineString: geometry as unknown as DrawnElement["geoJsonLineString"] }];
    if (geometry.type === "Polygon" || geometry.type === "MultiPolygon") return [{ ...base, geometryType: "Polygon", geoJsonGeometry: geometry as unknown as DrawnElement["geoJsonGeometry"] }];
    return [];
  }), [context?.alternatives, visibleIds]);

  return {
    context, status, error, layer, alternatives: context?.alternatives ?? [],
    criteria: context?.criteria ?? [], selectedId, visibleIds, terrainElements,
    load, select, toggleVisibility, fitAll, focus,
  };
}
