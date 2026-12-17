import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import {
  AlertTriangle,
  Check,
  CornerUpLeft,
  Layers,
  LoaderCircle,
  Map,
  MapPin,
  Minus,
  Moon,
  Mountain,
  PanelLeftClose,
  Plus,
  Play,
  Sun,
  UserRound,
  X,
} from "lucide-react";
import { fromLonLat, toLonLat, transformExtent } from "ol/proj.js";
import { createEmpty as createEmptyExtent, extend as extendExtent, isEmpty as isEmptyExtent } from "ol/extent.js";
import type { Extent } from "ol/extent.js";
import type OlMap from "ol/Map.js";
import { unByKey } from "ol/Observable.js";
import MapView, { type BaseMapLayers, type MapStatus, type QgisStatus } from "@/components/MapView";
import { CartographicLoadingIndicator } from "@/components/CartographicLoadingIndicator";
import { CartographicLayerPanel } from "@/components/CartographicLayerPanel";
import type { Terrain3DCamera } from "@/components/Terrain3DView";
import {
  OPEN_FREE_MAP_STYLES,
  type BaseMapId,
  type OpenFreeMapId,
  type OpenFreeMapStatus,
} from "@/lib/base-maps";
import { DrawnElementsList } from "@/components/DrawnElementsList";
import { DssIssueAlternativesPanel } from "@/components/DssIssueAlternativesPanel";
import { GeometryDetails } from "@/components/GeometryDetails";
import { IssueDraftSelector } from "@/components/IssueDraftSelector";
import { ProjectManagerDialog } from "@/components/ProjectManagerDialog";
import { GeometryPersistenceActions } from "@/components/GeometryPersistenceActions";
import { ProjectSwitchDialog } from "@/components/ProjectSwitchDialog";
import { GeometryOperationsPanel } from "@/components/GeometryOperationsPanel";
import { GeometrySplitPanel } from "@/components/GeometrySplitPanel";
import { ElevationProfilePanel } from "@/components/ElevationProfilePanel";
import { ObjectiveAreaComparison } from "@/components/ObjectiveAreaComparison";
import { InfoTooltip } from "@/components/InfoTooltip";
import { IssueMeasurementToolbar } from "@/components/IssueMeasurementToolbar";
import { DrawingToolbar } from "@/components/DrawingToolbar";
import { PointInspectorControl } from "@/components/PointInspectorControl";
import { PlaceSearchControl } from "@/components/PlaceSearchControl";
import { Button } from "@/components/ui/button";
import { APP_BASE_PATH } from "@/lib/app-path";
import { useDrawingTools } from "@/hooks/useDrawingTools";
import type { DrawnElement } from "@/hooks/useDrawingTools";
import { useGISProjects } from "@/hooks/useGISProjects";
import { useDssIssueAlternatives } from "@/hooks/useDssIssueAlternatives";
import { useGeometryPersistence } from "@/hooks/useGeometryPersistence";
import { useElevationProfiles } from "@/hooks/useElevationProfiles";
import { useGeometryBuffer } from "@/hooks/useGeometryBuffer";
import type { GeometryBufferIdentity } from "@/lib/geometry-buffer-state";
import { useGeometryOperations } from "@/hooks/useGeometryOperations";
import { useGeometrySplit } from "@/hooks/useGeometrySplit";
import { usePointInspector } from "@/hooks/usePointInspector";
import { usePlaceSearchMarker } from "@/hooks/usePlaceSearchMarker";
import { useTerrainAnalysis, type PersistentAnalysisExecution } from "@/hooks/useTerrainAnalysis";
import { isSurfaceGeometryType } from "@/lib/geometry-types";
import { getProject, isGeometryRepresentableInWebMercator, loadProject, PersistenceApiError, type GISProject } from "@/lib/projects-api";
import { savePendingSequentially } from "@/lib/project-switch-saves";
import { OBJECTIVE_CRITERIA } from "@/lib/objective-criteria";
import { defaultComparisonCriterionIds, evaluateSolarObjectiveCell, isCurrentSolarSnapshotForIdentity, SOLAR_OBJECTIVE_CRITERIA } from "@/lib/solar-objective-criteria";
import { CRETE_CENTER } from "@/lib/map-config";
import type { SearchSelection } from "@/lib/place-search";
import { buildDssIssueReturnUrl, buildDssReturnUrl } from "@/lib/dss-integration";
import { useGISSession } from "@/auth/GISSessionContext";
import { workspaceFitExtent } from "@/lib/workspace-extent";
import { getPersistentAnalysis, getPersistentModelAvailability, listPersistentAnalyses } from "@/lib/persistent-analyses-api";
import type { GeoJSONDrawingGeometry, GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import type { AreaAnalysisState } from "@/lib/terrain-analysis";
import {
  DEFAULT_OVERLAY_VISIBILITY,
  moveVisibleCartographicLayer,
  normalizeCartographicLayerOrder,
  resolveHighResolutionImagery,
  type CartographicLayerId,
  type HighResolutionImageryMode,
  type HighResolutionImagerySourceId,
  type HighResolutionImageryStatus,
  type GeographicOverlayId,
  type GeographicOverlayVisibility,
  type SatelliteImagerySourceId,
  type SatelliteImageryStatus,
} from "@/lib/cartographic-layers";
import type { GlobalContourInterval } from "@/lib/global-terrain-contours";
import { cartographicLoadLabel, type CartographicLoad, type CartographicLoadId, type CartographicLoadSnapshot } from "@/lib/cartographic-loading";
import { booleanPreferenceOrDefault, choicePreferenceOrDefault, colorPreferenceOrDefault, isBoundedPreferenceNumber, numberPreferenceOrDefault, readStoredBooleanPreference } from "@/lib/display-preferences";
import { useNasaGibsDates } from "@/hooks/useNasaGibsDates";
import { useSolarProducts } from "@/hooks/useSolarProducts";
import { useSolarAnalysis } from "@/hooks/useSolarAnalysis";
import { useSolarAnalysisPersistence } from "@/hooks/useSolarAnalysisPersistence";
import { useSurfaceAnalysisCoordinator } from "@/hooks/useSurfaceAnalysisCoordinator";
import { createSolarAnalysisIdentity, isSolarProductAnalyticallyAvailable, solarRequestGeometry, type SolarAnalysisIdentity, type SolarZonalStatistics } from "@/lib/solar-zonal-analysis";
import { PERSISTED_TERRAIN_GEOMETRY_MISMATCH, terrainAnalysisMatchesPersistentBinding, terrainRequestGeometry, terrainResultMatchesGeometry } from "@/lib/terrain-analysis-geometry";
import type { SurfaceAnalysisPlan, SurfaceAnalysisTask } from "@/lib/surface-analysis-coordinator";
import { readSolarMapPreferences, SOLAR_PREFERENCE_KEYS, type SolarMapPreferences } from "@/lib/solar-map-preferences";
import { selectSolarProduct, type SolarProduct, type SolarWmsStatus } from "@/lib/solar-products";
import { findPreviousNasaObservation, gibsTileCoordinate, isNasaGibsProductId, nasaProductHasNoDataMask, NASA_AUTOMATIC_LOOKBACK_DAYS, NASA_GIBS_PRODUCT_IDS, type NasaGibsDateSelection, type NasaGibsProductId, type NasaGibsTileCoordinate } from "@/lib/nasa-gibs";
import {
  DEFAULT_TOPOGRAPHIC_OPACITY,
  DEFAULT_TOPOGRAPHIC_VISIBILITY,
  type TopographicLayerId,
  type TopographicOpacity,
  type TopographicVisibility,
} from "@/lib/topographic-layers";
import {
  EXPLORATION_TERRAIN,
  absoluteElevationScale,
  initialExplorationThemeOpacities,
  initialExplorationElevationMode,
  initialExplorationHillshadeEnabled,
  type ExplorationElevationMode,
  type ExplorationElevationScale,
  type ExplorationTerrainStatus,
} from "@/lib/exploration-terrain";

type ThemeMode = "light" | "dark";
type PanelTab = "layers" | "areas";
type AreaPanelView = "list" | "detail";
type ViewMode = "2d" | "3d";
type IsolatedTerrainTarget = { areaId: string; geometryRevision: number; analysisId: string; persistent?: { projectId: string; geometryId: string; analysisUuid: string } };
type DssIssueTerrainTarget = { alternativeId: string; name: string; areaM2: number; analysisId: string; origin: "published_analysis" | "current_visualization" };

const Terrain3DView = lazy(() => import("@/components/Terrain3DView"));
const IsolatedTerrainView = lazy(() => import("@/components/IsolatedTerrainView"));

function initialTheme(): ThemeMode {
  try {
    return choicePreferenceOrDefault(window.localStorage.getItem("cv-gis-theme"), ["light", "dark"], "light");
  } catch {
    return "light";
  }
}

function initialSatelliteImagerySource(): NasaGibsProductId {
  try {
    return choicePreferenceOrDefault(window.localStorage.getItem("cv-gis-satellite-source"), NASA_GIBS_PRODUCT_IDS, "viirs");
  } catch {
    return "viirs";
  }
}

function initialSatelliteImageryOpacity(): number {
  try {
    return numberPreferenceOrDefault(window.localStorage.getItem("cv-gis-satellite-opacity"), 90, 0, 100);
  } catch {
    return 90;
  }
}

function initialBaseMap(): BaseMapId {
  try {
    const saved = window.localStorage.getItem("cv-gis-base-map");
    if (saved === "satellite") {
      // Migrate the former satellite basemap to the single imagery overlay.
      window.localStorage.setItem("cv-gis-base-map", "positron");
      const imageryVisibility = readStoredBooleanPreference(window.localStorage.getItem("cv-gis-high-resolution-visible"));
      if (imageryVisibility.status !== "valid") window.localStorage.setItem("cv-gis-high-resolution-visible", "true");
      return "positron";
    }
    if (saved === "positron" || saved === "dark" || saved === "liberty" || saved === "osm" || saved === "qgis" || saved === "none") return saved;
  } catch {
    // Use the default map if local storage is unavailable.
  }
  return "positron";
}

function initialHighResolutionImageryVisible(): boolean {
  try {
    const stored = window.localStorage.getItem("cv-gis-high-resolution-visible");
    return stored === "true";
  } catch {
    return false;
  }
}

function initialHighResolutionImageryMode(): HighResolutionImageryMode {
  try {
    const stored = window.localStorage.getItem("cv-gis-high-resolution-mode");
    if (stored === "sentinel2024" || stored === "pnoa" || stored === "automatic") return stored;
  } catch { /* use the automatic source */ }
  return "automatic";
}

function initialHighResolutionImageryOpacity(): number {
  try {
    return numberPreferenceOrDefault(window.localStorage.getItem("cv-gis-high-resolution-opacity"), 100, 0, 100);
  } catch {
    return 100;
  }
}

function initialTopographicVisibility(): TopographicVisibility {
  try {
    const saved = window.localStorage.getItem("cv-gis-topographic-visibility");
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<TopographicVisibility>;
      return {
        hillshade: typeof parsed.hillshade === "boolean" ? parsed.hillshade : false,
        elevation: typeof parsed.elevation === "boolean" ? parsed.elevation : false,
        slope: typeof parsed.slope === "boolean" ? parsed.slope : false,
        aspect: typeof parsed.aspect === "boolean" ? parsed.aspect : false,
      };
    }
    // Migrate the last topographic basemap/representation chosen before 04B.1.
    const legacyTheme = window.localStorage.getItem(EXPLORATION_TERRAIN.themeStorageKey);
    const migrated = { ...DEFAULT_TOPOGRAPHIC_VISIBILITY };
    if (legacyTheme === "elevation" || legacyTheme === "slope" || legacyTheme === "aspect") {
      migrated[legacyTheme] = true;
      migrated.hillshade = initialExplorationHillshadeEnabled();
    } else if (window.localStorage.getItem(EXPLORATION_TERRAIN.elevationStorageKey) === "true") {
      migrated.elevation = true;
      migrated.hillshade = initialExplorationHillshadeEnabled();
    }
    return migrated;
  } catch {
    return { ...DEFAULT_TOPOGRAPHIC_VISIBILITY };
  }
}

function initialTopographicOpacities(): TopographicOpacity {
  const legacy = initialExplorationThemeOpacities();
  try {
    const saved = window.localStorage.getItem("cv-gis-topographic-opacities");
    if (saved) {
      const parsed = JSON.parse(saved) as Partial<TopographicOpacity>;
      return Object.fromEntries(Object.entries(DEFAULT_TOPOGRAPHIC_OPACITY).map(([id, fallback]) => {
        const value = parsed[id as TopographicLayerId];
        return [id, isBoundedPreferenceNumber(value, 0, 100) ? value : fallback];
      })) as TopographicOpacity;
    }
  } catch {
    // Fall back to the saved per-theme preferences from the previous panel.
  }
  return { ...DEFAULT_TOPOGRAPHIC_OPACITY, ...legacy };
}

function initialLayerOrder(): CartographicLayerId[] {
  try {
    const saved = JSON.parse(window.localStorage.getItem("cv-gis-cartographic-layer-order") ?? "null") as unknown;
    return normalizeCartographicLayerOrder(saved);
  } catch {
    // Use the stable default stack if storage is unavailable.
  }
  return normalizeCartographicLayerOrder(null);
}

function initialGlobalContourInterval(): GlobalContourInterval {
  try {
    const stored = window.localStorage.getItem("cv-gis-global-contour-interval");
    if (stored === "5" || stored === "10" || stored === "20" || stored === "50" || stored === "100" || stored === "200") return Number(stored) as Exclude<GlobalContourInterval, "auto">;
  } catch { /* use the automatic interval */ }
  return "auto";
}

function initialGlobalContourNumber(key: string, fallback: number, minimum: number, maximum: number): number {
  try {
    return numberPreferenceOrDefault(window.localStorage.getItem(key), fallback, minimum, maximum);
  } catch { return fallback; }
}

function initialGlobalContourBoolean(key: string, fallback = false): boolean {
  try { return booleanPreferenceOrDefault(window.localStorage.getItem(key), fallback); }
  catch { return fallback; }
}

function initialTerrain3DStyle(): OpenFreeMapId {
  try {
    const storedStyle = window.localStorage.getItem("cv-gis-3d-style");
    if (storedStyle && storedStyle in OPEN_FREE_MAP_STYLES) return storedStyle as OpenFreeMapId;
  } catch {
    // Fall back to the clean OpenFreeMap style.
  }
  return "positron";
}

function hasSavedTerrain3DStyle(): boolean {
  try {
    const style = window.localStorage.getItem("cv-gis-3d-style");
    return Boolean(style && style in OPEN_FREE_MAP_STYLES);
  } catch {
    return false;
  }
}

export default function App() {
  const { user: sessionUser, dssReturnUrl, logout: logoutDssSession, draftHandoff: dssIntegrationState, draftId } = useGISSession();
  const solarCatalog = useSolarProducts();
  const dssDashboardUrl = dssReturnUrl ? new URL("/dashboard", dssReturnUrl).toString() : null;
  const sharedDraftReturnUrl = draftId && dssReturnUrl ? new URL(dssReturnUrl) : null;
  if (sharedDraftReturnUrl && draftId) sharedDraftReturnUrl.searchParams.set("draft", draftId);
  const issueViewParams = new URLSearchParams(window.location.search);
  const requestedIssueId = issueViewParams.get("dss_issue_id")?.trim() ?? "";
  const dssIssueId = /^[a-f0-9]{24}$/i.test(requestedIssueId) ? requestedIssueId : null;
  const dssIssueReturnView = issueViewParams.get("dss_return_view");
  const dssIssueReturnTab = Number(issueViewParams.get("dss_return_tab"));
  const issueAlternatives = useDssIssueAlternatives(dssIssueId);
  const mapStageRef = useRef<HTMLElement | null>(null);
  const traceMenuRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<OlMap | null>(null);
  const baseLayersRef = useRef<BaseMapLayers | null>(null);
  const [mapZoom, setMapZoom] = useState(8.2);
  const [mapCenter, setMapCenter] = useState<[number, number]>([...CRETE_CENTER]);
  const [viewMode, setViewMode] = useState<ViewMode>("2d");
  const drawingTools = useDrawingTools();
  const projectCatalog = useGISProjects(!dssIssueId);
  const geometryPersistence = useGeometryPersistence(drawingTools.elements);
  const elevationProfiles = useElevationProfiles();
  const geometryBuffer = useGeometryBuffer();
  const geometryOperations = useGeometryOperations();
  const geometrySplit = useGeometrySplit();
  const geometryWorkspaceContextRef = useRef(0);
  const geometryProjectContextKey = projectCatalog.activeProjectId
    ? `project:${projectCatalog.activeProjectId}`
    : `temporary:${geometryWorkspaceContextRef.current}`;
  const geometrySessionContextKey = `session:${sessionUser.user_id}:${geometrySplit.sessionGeneration}`;
  const geometryIssueContextKey = dssIssueId ? `issue:${dssIssueId}` : "workspace";
  const geometryOperationContextKey = [
    geometryProjectContextKey,
    geometrySessionContextKey,
    geometryIssueContextKey,
  ].join(":");
  const geometrySplitContextKey = [
    geometryProjectContextKey,
    geometrySessionContextKey,
    geometryIssueContextKey,
  ].join(":");
  const geometryBufferContextKey = [
    geometryProjectContextKey,
    `session:${sessionUser.user_id}`,
    geometryIssueContextKey,
  ].join(":");
  const solarAnalysisIdentities = useMemo(() => drawingTools.elements.flatMap((element) => {
    if (!isSurfaceGeometryType(element.geometryType) || !element.geoJsonGeometry) return [];
    const persistent = geometryPersistence.analysisIdentityFor(element.id, projectCatalog.activeProjectId);
    return [createSolarAnalysisIdentity(
      geometryOperationContextKey,
      element.id,
      element.geometryType,
      element.geometryRevision,
      persistent ? {
        projectId: persistent.projectId,
        geometryId: persistent.geometryId,
        geometryRevision: persistent.geometryRevision,
      } : undefined,
    )];
  }), [
    drawingTools.elements,
    geometryOperationContextKey,
    geometryPersistence.analysisIdentityFor,
    geometryPersistence.identityVersion,
    projectCatalog.activeProjectId,
  ]);
  const solarAnalysis = useSolarAnalysis(geometryOperationContextKey, solarAnalysisIdentities);
  const solarPersistence = useSolarAnalysisPersistence(geometryOperationContextKey, solarAnalysisIdentities);
  const surfaceAnalysisCoordinator = useSurfaceAnalysisCoordinator();
  const pointInspector = usePointInspector();
  const placeSearchMarker = usePlaceSearchMarker();
  const terrainAnalysis = useTerrainAnalysis();
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  const [panelOpen, setPanelOpen] = useState(
    () => !window.matchMedia("(max-width: 720px)").matches,
  );
  const [panelTab, setPanelTab] = useState<PanelTab>(() => dssIssueId ? "areas" : "layers");
  const [areaPanelView, setAreaPanelView] = useState<AreaPanelView>("list");
  const [saveAndAnalyzeTarget, setSaveAndAnalyzeTarget] = useState<{ id: string; projectId: string; geometryRevision: number } | null>(null);
  const [dssIssueTerrainTarget, setDssIssueTerrainTarget] = useState<DssIssueTerrainTarget | null>(null);
  useEffect(() => {
    if (issueAlternatives.status === "error") {
      setDssIssueTerrainTarget(null);
      drawingTools.clearMeasurements();
    }
  }, [drawingTools.clearMeasurements, issueAlternatives.status]);
  const dssIssueModelNavigatorRef = useRef<((id: string) => void) | null>(null);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const [comparisonHasUnsaved, setComparisonHasUnsaved] = useState(false);
  const [comparisonWriteBusy, setComparisonWriteBusy] = useState(false);
  const integrationLeavingRef = useRef(false);
  const [geometryOperationsOpen, setGeometryOperationsOpen] = useState(false);
  const [geometryOperationsSpatialReview, setGeometryOperationsSpatialReview] = useState(false);
  const geometryWorkflowInSidebar = geometrySplit.isOpen || geometryOperationsSpatialReview;
  const [geometryOperationInitialSelection, setGeometryOperationInitialSelection] = useState<string[]>([]);
  const [projectLoadBusy, setProjectLoadBusy] = useState(false);
  const [issueSelectorOpen, setIssueSelectorOpen] = useState(() => Boolean(draftId));
  const [issueReturnError, setIssueReturnError] = useState<string | null>(null);
  const [projectManagerOpen, setProjectManagerOpen] = useState(() => !dssIssueId);
  const [workspaceFitMessage, setWorkspaceFitMessage] = useState<string | null>(null);
  const [projectActionError, setProjectActionError] = useState<string | null>(null);
  const [missingSavedProject, setMissingSavedProject] = useState(false);
  const [projectSwitchRequest, setProjectSwitchRequest] = useState<{ id: string | null; reload: boolean; requestId: number } | null>(null);
  const [projectSwitchSaving, setProjectSwitchSaving] = useState(false);
  const projectReadControllerRef = useRef<AbortController | null>(null);
  const projectReadGenerationRef = useRef(0);
  const projectSwitchRequestRef = useRef<typeof projectSwitchRequest>(null);
  const projectSwitchSavingRef = useRef(false);
  const projectLoadBusyRef = useRef(projectLoadBusy);
  projectLoadBusyRef.current = projectLoadBusy;
  const drawingElementsRef = useRef(drawingTools.elements);
  drawingElementsRef.current = drawingTools.elements;
  const solarProductCatalogRef = useRef(solarCatalog);
  solarProductCatalogRef.current = solarCatalog;
  const geometryOperationContextKeyRef = useRef(geometryOperationContextKey);
  geometryOperationContextKeyRef.current = geometryOperationContextKey;
  const persistentAreaRecoveryTasksRef = useRef(new globalThis.Map<string, Promise<void>>());
  const projectSwitchRequestSequenceRef = useRef(0);
  const updateProjectSwitchRequest = useCallback((next: typeof projectSwitchRequest) => {
    projectSwitchRequestRef.current = next;
    setProjectSwitchRequest(next);
  }, []);
  const [comparisonAreaIds, setComparisonAreaIds] = useState<string[] | null>(null);
  const [comparisonCriterionIds, setComparisonCriterionIds] = useState(() => defaultComparisonCriterionIds(
    OBJECTIVE_CRITERIA.map((criterion) => criterion.id),
    !dssIntegrationState,
  ));
  const comparisonHasUnsavedRef = useRef(false);
  const comparisonWriteBusyRef = useRef(false);
  const comparisonSaveActionRef = useRef<(() => Promise<boolean>) | null>(null);
  const setComparisonUnsavedState = useCallback((dirty: boolean) => {
    comparisonHasUnsavedRef.current = dirty;
    setComparisonHasUnsaved(dirty);
  }, []);
  const setComparisonWriteBusyState = useCallback((busy: boolean) => {
    comparisonWriteBusyRef.current = busy;
    setComparisonWriteBusy(busy);
  }, []);
  const registerComparisonSaveAction = useCallback((handler: (() => Promise<boolean>) | null) => {
    comparisonSaveActionRef.current = handler;
  }, []);
  const returnToDss = useCallback((publicationId?: string) => {
    if (!dssIntegrationState) return;
    const returnUrl = buildDssReturnUrl(dssIntegrationState, publicationId);
    if (!returnUrl) return;
    integrationLeavingRef.current = true;
    window.location.assign(returnUrl.toString());
  }, [dssIntegrationState]);
  const panelMinWidth = window.innerWidth < 980 ? 280 : 460;
  const [panelWidth, setPanelWidth] = useState(() => Math.min(460, Math.max(panelMinWidth, window.innerWidth * 0.38)));
  const [confirmationRequest, setConfirmationRequest] = useState<{ title: string; message: string; confirmLabel: string; danger: boolean } | null>(null);
  const confirmationResolverRef = useRef<((confirmed: boolean) => void) | null>(null);
  const requestConfirmation = useCallback((message: string, options: { title?: string; confirmLabel?: string; danger?: boolean } = {}) => new Promise<boolean>((resolve) => {
    confirmationResolverRef.current?.(false);
    confirmationResolverRef.current = resolve;
    setConfirmationRequest({
      title: options.title ?? (options.danger ? "¿Eliminar elemento?" : "¿Confirmar acción?"),
      message,
      confirmLabel: options.confirmLabel ?? (options.danger ? "Eliminar" : "Continuar"),
      danger: options.danger ?? false,
    });
  }), []);
  const resolveConfirmation = (confirmed: boolean) => {
    confirmationResolverRef.current?.(confirmed);
    confirmationResolverRef.current = null;
    setConfirmationRequest(null);
  };
  const returnToDssWithoutImport = async () => {
    if (!dssIntegrationState) return;
    const hasPendingGeometry = projectCatalog.activeProjectId
      ? geometryPersistence.hasPendingFor(drawingTools.elements, projectCatalog.activeProjectId)
      : drawingTools.elements.length > 0;
    const hasPendingChanges = hasPendingGeometry || comparisonHasUnsaved || projectLoadBusy
      || projectSwitchSaving || comparisonWriteBusy || geometryPersistence.hasInFlightOperations;
    if (hasPendingChanges && !await requestConfirmation(
      "Hay cambios u operaciones pendientes en el GIS. Si vuelves ahora sin importar, esos cambios no se transferirán al borrador del DSS.",
      { title: "Volver al DSS sin importar", confirmLabel: "Volver sin importar" },
    )) return;
    returnToDss();
  };
  const panelResizeRef = useRef<{ pointerId: number; startX: number; startWidth: number } | null>(null);
  const [baseMap, setBaseMap] = useState<BaseMapId>(initialBaseMap);
  const baseMapRef = useRef<BaseMapId>(baseMap);
  const [openFreeMapStatus, setOpenFreeMapStatus] = useState<Record<OpenFreeMapId, OpenFreeMapStatus>>({
    positron: "idle",
    dark: "idle",
    liberty: "idle",
  });
  const [baseMapNotice, setBaseMapNotice] = useState<string | null>(null);
  const [overlayVisibility, setOverlayVisibility] = useState<GeographicOverlayVisibility>(DEFAULT_OVERLAY_VISIBILITY);
  const [overlayOpacities, setOverlayOpacities] = useState<Record<GeographicOverlayId, number>>({
    boundaries: 100, localities: 100, rivers: 100, lakes: 100,
  });
  const [overlayAvailability, setOverlayAvailability] = useState<Record<GeographicOverlayId, boolean>>({
    boundaries: true,
    localities: true,
    rivers: true,
    lakes: true,
  });
  const [contoursVisible, setContoursVisible] = useState(() => initialGlobalContourBoolean("cv-gis-global-contours-visible"));
  const [contourInterval, setContourInterval] = useState<GlobalContourInterval>(initialGlobalContourInterval);
  const [contourOpacity, setContourOpacity] = useState(() => initialGlobalContourNumber("cv-gis-global-contour-opacity", 82, 0, 100));
  const [contourMajorLines, setContourMajorLines] = useState(() => initialGlobalContourBoolean("cv-gis-global-contour-major-lines", true));
  const [contourLabels, setContourLabels] = useState(() => initialGlobalContourBoolean("cv-gis-global-contour-labels", true));
  const [contourLineWidth, setContourLineWidth] = useState(() => initialGlobalContourNumber("cv-gis-global-contour-line-width", 1.25, 0.5, 3));
  const [contourLineColor, setContourLineColor] = useState(() => {
    try { return colorPreferenceOrDefault(window.localStorage.getItem("cv-gis-global-contour-line-color"), "#263b45"); }
    catch { return "#263b45"; }
  });
  const [contourStatus, setContourStatus] = useState<"disabled" | "loading" | "available" | "partial" | "no-data" | "error">("disabled");
  const [contourResolution, setContourResolution] = useState<string | null>(null);
  const [satelliteImageryVisible, setSatelliteImageryVisible] = useState(false);
  const [satelliteImagerySourceId, setSatelliteImagerySourceId] = useState(initialSatelliteImagerySource);
  const [satelliteImageryOpacity, setSatelliteImageryOpacity] = useState(initialSatelliteImageryOpacity);
  const [satelliteImageryStatus, setSatelliteImageryStatus] = useState<SatelliteImageryStatus>("disabled");
  const [satelliteImageryRetryRevision, setSatelliteImageryRetryRevision] = useState(0);
  const [satelliteObservationDateNotice, setSatelliteObservationDateNotice] = useState<string | null>(null);
  const pendingSatelliteProductChangeRef = useRef<{ productId: NasaGibsProductId; date: string | null } | null>(null);
  const [satelliteObservationDates, setSatelliteObservationDates] = useState<Record<NasaGibsProductId, NasaGibsDateSelection>>(
    () => Object.fromEntries(NASA_GIBS_PRODUCT_IDS.map((productId) => [productId, "latest"])) as Record<NasaGibsProductId, NasaGibsDateSelection>,
  );
  const [satelliteObservationDateError, setSatelliteObservationDateError] = useState<string | null>(null);
  const [automaticNasaResolution, setAutomaticNasaResolution] = useState<{
    productId: NasaGibsProductId;
    zoneKey: string;
    latestDate: string;
    attemptedDate: string;
    status: "searching" | "resolved" | "none" | "unverified" | "error";
    date: string | null;
  } | null>(null);
  const automaticNasaResolutionRef = useRef(automaticNasaResolution);
  automaticNasaResolutionRef.current = automaticNasaResolution;
  const nasaDateAvailability = useNasaGibsDates(
    satelliteImagerySourceId,
    satelliteImageryVisible || pendingSatelliteProductChangeRef.current?.productId === satelliteImagerySourceId,
  );
  const requestedObservationDate = satelliteObservationDates[satelliteImagerySourceId];
  const latestPublishedObservationDate = nasaDateAvailability.dates.at(-1) ?? null;
  const probeZoom = viewMode === "3d" ? Math.max(1, mapZoom - 1) : mapZoom;
  const probeCoordinate = gibsTileCoordinate(mapCenter[0], mapCenter[1], probeZoom);
  const [satelliteProbeCoordinates, setSatelliteProbeCoordinates] = useState<NasaGibsTileCoordinate[]>([probeCoordinate]);
  const probeCoordinates = satelliteProbeCoordinates.length ? satelliteProbeCoordinates : [probeCoordinate];
  const probeZoneKey = probeCoordinates.map((coordinate) => `${coordinate.z}/${coordinate.x}/${coordinate.y}`).join(",");
  const automaticResolutionMatches = Boolean(automaticNasaResolution
    && automaticNasaResolution.productId === satelliteImagerySourceId
    && automaticNasaResolution.zoneKey === probeZoneKey
    && automaticNasaResolution.latestDate === latestPublishedObservationDate);
  const currentAutomaticResolution = automaticResolutionMatches ? automaticNasaResolution : null;
  const satelliteStatusZoneKeyRef = useRef(probeZoneKey);
  const effectiveObservationDate = requestedObservationDate === "latest"
    ? currentAutomaticResolution?.status === "resolved" ? currentAutomaticResolution.date
      : currentAutomaticResolution?.status === "none" ? null
        : currentAutomaticResolution?.date ?? latestPublishedObservationDate
    : requestedObservationDate;
  const effectiveObservationDateAvailable = Boolean(effectiveObservationDate && nasaDateAvailability.dates.includes(effectiveObservationDate));
  const effectiveSatelliteImageryStatus: SatelliteImageryStatus = requestedObservationDate === "latest"
    ? currentAutomaticResolution?.status === "searching" ? "loading"
      : currentAutomaticResolution?.status === "none" ? "no-observations"
        : currentAutomaticResolution?.status === "unverified" ? "unverified"
          : currentAutomaticResolution?.status === "error" ? "error" : satelliteImageryStatus
    : satelliteImageryStatus;
  const satelliteObservationDateForRender = effectiveObservationDateAvailable
    && !(requestedObservationDate !== "latest" && (satelliteImageryStatus === "no-coverage" || satelliteImageryStatus === "no-observations"))
    ? effectiveObservationDate : null;

  useEffect(() => {
    if (!satelliteImageryVisible || requestedObservationDate !== "latest"
      || !effectiveObservationDate || !latestPublishedObservationDate
      || nasaDateAvailability.loading || nasaDateAvailability.error
      || satelliteImageryStatus !== "no-coverage"
      || satelliteStatusZoneKeyRef.current !== probeZoneKey) return;
    const previousResolution = automaticNasaResolutionRef.current;
    if (previousResolution?.productId === satelliteImagerySourceId
      && previousResolution.zoneKey === probeZoneKey
      && previousResolution.latestDate === latestPublishedObservationDate
      && previousResolution.attemptedDate === effectiveObservationDate
      && previousResolution.status !== "searching") return;
    if (!nasaProductHasNoDataMask(satelliteImagerySourceId)) {
      setAutomaticNasaResolution({
        productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
        latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
        status: "unverified", date: effectiveObservationDate,
      });
      setSatelliteObservationDateNotice("NASA GIBS no publica una máscara de observaciones para este producto; se conserva la fecha actual sin inferir cobertura por el color de la imagen.");
      return;
    }
    if (previousResolution?.status === "searching" && previousResolution.attemptedDate === effectiveObservationDate
      && previousResolution.zoneKey === probeZoneKey && previousResolution.productId === satelliteImagerySourceId) return;
    const controller = new AbortController();
    let active = true;
    setAutomaticNasaResolution({
      productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
      latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
      status: "searching", date: effectiveObservationDate,
    });
    setSatelliteObservationDateNotice(`La fecha más reciente (${latestPublishedObservationDate}) no tiene observaciones en esta zona; buscando hasta 7 fechas anteriores…`);
    void findPreviousNasaObservation(satelliteImagerySourceId, nasaDateAvailability.dates,
      effectiveObservationDate, probeCoordinates, controller.signal, NASA_AUTOMATIC_LOOKBACK_DAYS).then((result) => {
      if (!active || controller.signal.aborted) return;
      if (result.status === "found") {
        setSatelliteImageryStatus("loading");
        setAutomaticNasaResolution({
          productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
          latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
          status: "resolved", date: result.date,
        });
        setSatelliteObservationDateNotice(`Última publicada: ${latestPublishedObservationDate}. Se visualiza ${result.date}, la fecha más reciente con observaciones en esta zona.`);
      } else if (result.status === "no-coverage") {
        setAutomaticNasaResolution({
          productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
          latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
          status: "none", date: null,
        });
        setSatelliteImageryStatus("no-observations");
        setSatelliteObservationDateNotice(`No hay observaciones en esta zona dentro de las últimas ${NASA_AUTOMATIC_LOOKBACK_DAYS} fechas consultadas desde ${latestPublishedObservationDate}. La capa se ocultó; puedes elegir otra fecha manualmente.`);
      } else if (result.status === "unverified") {
        setAutomaticNasaResolution({
          productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
          latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
          status: "unverified", date: effectiveObservationDate,
        });
        setSatelliteObservationDateNotice("La cobertura de fechas anteriores no puede verificarse para este producto; se mantiene la fecha actual.");
      } else {
        setAutomaticNasaResolution({
          productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
          latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
          status: "error", date: effectiveObservationDate,
        });
        setSatelliteImageryStatus("error");
        setSatelliteObservationDateNotice("No se pudo consultar la disponibilidad de fechas anteriores en NASA GIBS. Se mantiene la fecha actual; reintenta cuando el servicio responda.");
      }
    }).catch(() => {
      if (!active || controller.signal.aborted) return;
      setAutomaticNasaResolution({
        productId: satelliteImagerySourceId, zoneKey: probeZoneKey,
        latestDate: latestPublishedObservationDate, attemptedDate: effectiveObservationDate,
        status: "error", date: effectiveObservationDate,
      });
      setSatelliteImageryStatus("error");
      setSatelliteObservationDateNotice("No se pudo consultar la disponibilidad de fechas anteriores en NASA GIBS. Se mantiene la fecha actual; reintenta cuando el servicio responda.");
    });
    return () => { active = false; controller.abort(); };
  }, [effectiveObservationDate, latestPublishedObservationDate, nasaDateAvailability.dates, nasaDateAvailability.error, nasaDateAvailability.loading, probeCoordinates, probeZoneKey, requestedObservationDate, satelliteImagerySourceId, satelliteImageryStatus, satelliteImageryVisible]);
  useEffect(() => {
    const pending = pendingSatelliteProductChangeRef.current;
    if (!pending || pending.productId !== satelliteImagerySourceId
      || nasaDateAvailability.productId !== satelliteImagerySourceId
      || nasaDateAvailability.loading || nasaDateAvailability.error) return;
    const preserveDate = Boolean(pending.date && nasaDateAvailability.dates.includes(pending.date));
    const selection: NasaGibsDateSelection = preserveDate ? pending.date as string : "latest";
    pendingSatelliteProductChangeRef.current = null;
    setSatelliteObservationDates((current) => ({ ...current, [satelliteImagerySourceId]: selection }));
    setSatelliteObservationDateNotice(pending.date && !preserveDate
      ? "Fecha no publicada para este producto; se eligió la última disponible."
      : null);
    setSatelliteObservationDateError(null);
    if (satelliteImageryVisible) setSatelliteImageryStatus("loading");
  }, [nasaDateAvailability.dates, nasaDateAvailability.error, nasaDateAvailability.loading, nasaDateAvailability.productId, satelliteImagerySourceId, satelliteImageryVisible]);
  const [highResolutionImageryVisible, setHighResolutionImageryVisible] = useState(initialHighResolutionImageryVisible);
  const [highResolutionImageryMode, setHighResolutionImageryMode] = useState<HighResolutionImageryMode>(initialHighResolutionImageryMode);
  const [highResolutionImageryOpacity, setHighResolutionImageryOpacity] = useState(initialHighResolutionImageryOpacity);
  const [highResolutionImageryStatus, setHighResolutionImageryStatus] = useState<HighResolutionImageryStatus>("disabled");
  const [highResolutionImageryDisplayedSource, setHighResolutionImageryDisplayedSource] = useState<HighResolutionImagerySourceId | null>(null);
  const highResolutionSourceMemoryRef = useRef<HighResolutionImagerySourceId | null>(null);
  const [topographicVisibility, setTopographicVisibility] = useState<TopographicVisibility>(initialTopographicVisibility);
  const [topographicOpacities, setTopographicOpacities] = useState<TopographicOpacity>(initialTopographicOpacities);
  const [cartographicLayerOrder, setCartographicLayerOrder] = useState<CartographicLayerId[]>(initialLayerOrder);
  const [solarPreferences, setSolarPreferences] = useState<SolarMapPreferences>(() => readSolarMapPreferences((key) => window.localStorage.getItem(key)));
  const [solarWmsStatus, setSolarWmsStatus] = useState<SolarWmsStatus>("disabled");
  const [solarWmsRetryRevision, setSolarWmsRetryRevision] = useState(0);
  const [explorationElevationMode, setExplorationElevationMode] = useState<ExplorationElevationMode>(initialExplorationElevationMode);
  const [explorationElevationScale, setExplorationElevationScale] = useState<ExplorationElevationScale>(
    () => absoluteElevationScale(initialExplorationElevationMode()),
  );
  const [explorationElevationScaleRefresh, setExplorationElevationScaleRefresh] = useState(0);
  const [explorationTerrainStatus, setExplorationTerrainStatus] = useState<ExplorationTerrainStatus>("loading");
  const [qgisStatus, setQgisStatus] = useState<QgisStatus>("idle");
  const [mapStatus, setMapStatus] = useState<MapStatus>({
    ready: false,
    loading: true,
    error: false,
  });
  const [mapCartographicLoads, setMapCartographicLoads] = useState<CartographicLoadSnapshot[]>([]);
  const [terrain3DCartographicLoads, setTerrain3DCartographicLoads] = useState<CartographicLoadSnapshot[]>([]);
  const highResolutionImagerySource = highResolutionImageryVisible
    ? resolveHighResolutionImagery(highResolutionImageryMode, mapCenter[0], mapCenter[1], mapZoom, highResolutionSourceMemoryRef.current)
    : null;
  highResolutionSourceMemoryRef.current = highResolutionImagerySource;
  const [isolatedTerrainTarget, setIsolatedTerrainTarget] = useState<IsolatedTerrainTarget | null>(null);
  const isolatedTerrainOpenerRef = useRef<HTMLButtonElement | null>(null);
  const [terrainCamera, setTerrainCamera] = useState<Terrain3DCamera | null>(null);
  const terrainCameraRef = useRef<Terrain3DCamera | null>(terrainCamera);
  const terrainCameraReaderRef = useRef<(() => Terrain3DCamera) | null>(null);
  const terrainElementLocatorRef = useRef<((element: DrawnElement) => void) | null>(null);
  const [terrain3DStyle, setTerrain3DStyle] = useState<OpenFreeMapId>(initialTerrain3DStyle);
  const [terrainExaggeration, setTerrainExaggeration] = useState(1);
  const [terrainNavigationRevision, setTerrainNavigationRevision] = useState(0);
  const terrain3DStyleChosenRef = useRef(hasSavedTerrain3DStyle());
  const viewModeRef = useRef(viewMode);

  baseMapRef.current = baseMap;
  viewModeRef.current = viewMode;
  terrainCameraRef.current = terrainCamera;

  useEffect(() => {
    try {
      window.localStorage.setItem("cv-gis-global-contours-visible", String(contoursVisible));
      window.localStorage.setItem("cv-gis-global-contour-interval", String(contourInterval));
      window.localStorage.setItem("cv-gis-global-contour-opacity", String(contourOpacity));
      window.localStorage.setItem("cv-gis-global-contour-major-lines", String(contourMajorLines));
      window.localStorage.setItem("cv-gis-global-contour-labels", String(contourLabels));
      window.localStorage.setItem("cv-gis-global-contour-line-width", String(contourLineWidth));
      window.localStorage.setItem("cv-gis-global-contour-line-color", contourLineColor);
    } catch { /* retain the layer settings for this session */ }
  }, [contoursVisible, contourInterval, contourOpacity, contourMajorLines, contourLabels, contourLineWidth, contourLineColor]);

  useEffect(() => {
    elevationProfiles.syncElements(drawingTools.elements.map(({ id, geometryType, geometryRevision }) => ({
      id,
      geometryType,
      geometryRevision,
    })));
  }, [drawingTools.elements, elevationProfiles.syncElements]);

  useLayoutEffect(() => {
    geometryBuffer.syncElements(drawingTools.elements.map(({ id, geometryType, geometryRevision }) => ({
      id,
      geometryType,
      geometryRevision,
    })), geometryBufferContextKey);
  }, [drawingTools.elements, geometryBuffer.syncElements, geometryBufferContextKey]);

  useEffect(() => {
    if (!panelOpen || panelTab !== "areas" || !geometryOperationsOpen || viewMode !== "2d") {
      geometryBuffer.clearPreview();
    }
  }, [geometryBuffer.clearPreview, geometryOperationsOpen, panelOpen, panelTab, viewMode]);

  useLayoutEffect(() => {
    geometryOperations.syncAreas(drawingTools.elements, geometryOperationContextKey);
  }, [drawingTools.elements, geometryOperationContextKey, geometryOperations.syncAreas]);

  const handleMapStatus = useCallback((status: MapStatus) => {
    setMapStatus(status);
  }, []);
  const handleTrackedMapLoads = useCallback((loads: CartographicLoadSnapshot[]) => {
    setMapCartographicLoads((current) => current.length === loads.length
      && current.every((load, index) => load.id === loads[index].id
        && load.status === loads[index].status && load.revision === loads[index].revision) ? current : loads);
  }, []);
  const handleTrackedTerrain3DLoads = useCallback((loads: CartographicLoadSnapshot[]) => {
    setTerrain3DCartographicLoads((current) => current.length === loads.length
      && current.every((load, index) => load.id === loads[index].id
        && load.status === loads[index].status && load.revision === loads[index].revision) ? current : loads);
  }, []);
  const issueFitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!dssIssueId) return;
    window.name = "crete-valley-gis";
    if (!mapStatus.ready || issueAlternatives.status !== "ready" || !mapRef.current) return;
    if (issueFitKeyRef.current === dssIssueId) return;
    issueAlternatives.fitAll(mapRef.current);
    issueFitKeyRef.current = dssIssueId;
  }, [dssIssueId, issueAlternatives.status, issueAlternatives.fitAll, mapStatus.ready]);

  const returnFromIssueView = useCallback(() => {
    if (window.opener && !window.opener.closed) {
      window.opener.focus();
      window.close();
      return;
    }
    const returnUrl = buildDssIssueReturnUrl(dssReturnUrl, dssIssueId, dssIssueReturnView, dssIssueReturnTab);
    if (returnUrl) window.location.assign(returnUrl.toString());
  }, [dssReturnUrl, dssIssueId, dssIssueReturnView, dssIssueReturnTab]);

  const handleMapCenterChange = useCallback((
    center: [number, number],
    _extent: [number, number, number, number],
    _resolution: number,
    zoom: number,
  ) => {
    setMapCenter(center);
    setMapZoom(zoom);
  }, []);

  const handleMapReady = useCallback((map: OlMap) => {
    const detachDrawingTools = drawingTools.connectMap(map, Boolean(dssIssueId));
    const detachGeometrySplit = geometrySplit.connectMap(map);
    const detachPointInspector = dssIssueId ? null : pointInspector.connectMap(map);
    const issueClick = dssIssueId ? map.on("singleclick", (event) => {
      const feature = map.forEachFeatureAtPixel(
        event.pixel,
        (candidate, layer) => layer === issueAlternatives.layer ? candidate : undefined,
        { layerFilter: (layer) => layer === issueAlternatives.layer, hitTolerance: 7 },
      );
      const id = feature?.get("alternativeId");
      if (typeof id === "string") issueAlternatives.select(id);
    }) : null;
    return () => {
      if (issueClick) unByKey(issueClick);
      detachGeometrySplit?.();
      detachPointInspector?.();
      detachDrawingTools?.();
    };
  }, [dssIssueId, drawingTools.connectMap, geometrySplit.connectMap, issueAlternatives.layer, issueAlternatives.select, pointInspector.connectMap]);

  const handleDrawingToolChange = useCallback((tool: Parameters<typeof drawingTools.setActiveTool>[0]) => {
    if (geometryOperationsSpatialReview && !geometrySplit.isOpen) {
      geometryOperations.clearPreview();
      geometryBuffer.clearPreview();
      setGeometryOperationsSpatialReview(false);
      setGeometryOperationsOpen(false);
      setAreaPanelView("list");
    }
    if (geometrySplit.isOpen) {
      if (tool === "navigate") {
        if (geometrySplit.isDrawing) geometrySplit.cancelDrawing();
      } else {
        geometrySplit.close();
        setGeometryOperationsSpatialReview(false);
        setGeometryOperationsOpen(false);
        setAreaPanelView("list");
      }
    }
    if (pointInspector.active) pointInspector.setEnabled(false);
    drawingTools.setActiveTool(tool);
  }, [drawingTools.setActiveTool, geometryBuffer.clearPreview, geometryOperations.clearPreview, geometryOperationsSpatialReview, geometrySplit.cancelDrawing, geometrySplit.close, geometrySplit.isDrawing, geometrySplit.isOpen, pointInspector.active, pointInspector.setEnabled]);

  const togglePointInspector = useCallback(() => {
    if (!pointInspector.active) drawingTools.setActiveTool("navigate");
    if (geometrySplit.isOpen || geometryOperationsSpatialReview) {
      geometrySplit.close();
      geometryOperations.clearPreview();
      geometryBuffer.clearPreview();
      setGeometryOperationsSpatialReview(false);
      setGeometryOperationsOpen(false);
      setAreaPanelView("list");
    }
    pointInspector.setEnabled(!pointInspector.active);
  }, [drawingTools.setActiveTool, geometryBuffer.clearPreview, geometryOperations.clearPreview, geometryOperationsSpatialReview, geometrySplit.close, geometrySplit.isOpen, pointInspector.active, pointInspector.setEnabled]);

  const requestTerrainNavigation = useCallback((center: [number, number], zoom: number) => {
    const safeZoom = Math.max(1, Math.min(18, zoom));
    const currentCamera = terrainCameraReaderRef.current?.() ?? terrainCameraRef.current;
    const camera: Terrain3DCamera = {
      center,
      zoom: safeZoom,
      bearing: currentCamera?.bearing ?? 0,
      pitch: currentCamera?.pitch ?? 58,
    };
    setMapCenter(center);
    setMapZoom(safeZoom + 1);
    terrainCameraRef.current = camera;
    setTerrainCamera(camera);
    setTerrainNavigationRevision((revision) => revision + 1);
  }, []);

  const fitWorkspaceGeometries = useCallback(() => {
    const geometries = drawingTools.elements
      .map((element) => element.geoJsonPoint ?? element.geoJsonLineString ?? element.geoJsonGeometry)
      .filter((geometry): geometry is GeoJSONDrawingGeometry => geometry !== undefined);
    const fit = workspaceFitExtent(geometries);
    if (fit.kind === "empty") {
      setWorkspaceFitMessage("Este espacio de trabajo no contiene geometrías para encuadrar.");
      return;
    }
    if (fit.kind === "antimeridian") {
      setWorkspaceFitMessage("No se puede encuadrar con precisión una geometría que cruza el antimeridiano.");
      return;
    }
    if (fit.kind === "global") {
      setWorkspaceFitMessage("La extensión abarca más de medio mundo; el encuadre conjunto se ha omitido.");
      return;
    }
    if (fit.kind === "unsupported-latitude") {
      setWorkspaceFitMessage("Alguna geometría queda fuera de la cobertura del mapa Web Mercator.");
      return;
    }
    setWorkspaceFitMessage(null);
    const extent = fit.extent;
    if (viewModeRef.current === "3d") {
      const stage = mapStageRef.current?.getBoundingClientRect();
      const width = Math.max(1, stage?.width ?? window.innerWidth);
      const height = Math.max(1, stage?.height ?? window.innerHeight);
      const projected = transformExtent(extent, "EPSG:4326", "EPSG:3857");
      const minimumSpan = 700;
      const spanX = Math.max(minimumSpan, projected[2] - projected[0]);
      const spanY = Math.max(minimumSpan, projected[3] - projected[1]);
      const worldWidth = 2 * Math.PI * 6378137;
      const zoom = Math.log2(Math.min(width * worldWidth / (512 * spanX), height * worldWidth / (512 * spanY)));
      const center = toLonLat([(projected[0] + projected[2]) / 2, (projected[1] + projected[3]) / 2]) as [number, number];
      requestTerrainNavigation(center, Math.max(1, Math.min(15, zoom)));
      return;
    }
    const map = mapRef.current;
    const view = map?.getView();
    if (!map || !view) {
      setWorkspaceFitMessage("El mapa todavía no está listo para encuadrar las geometrías.");
      return;
    }
    const projectedExtent = transformExtent(extent, "EPSG:4326", view.getProjection());
    view.fit(projectedExtent, {
      size: map.getSize(),
      padding: [34, 34, 34, 34],
      maxZoom: 16,
      duration: 540,
    });
  }, [drawingTools.elements, requestTerrainNavigation]);

  const navigateToSearchSelection = useCallback((selection: SearchSelection) => {
    if (viewModeRef.current === "3d") {
      if ("extent" in selection && selection.extent) {
        const view = mapRef.current?.getView();
        if (!view) return;
        const [west, south, east, north] = selection.extent;
        const latitudeLimit = 85.05112878;
        const extent = transformExtent(
          [west, Math.max(-latitudeLimit, south), east, Math.min(latitudeLimit, north)],
          "EPSG:4326",
          view.getProjection(),
        );
        const center = toLonLat([(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2], view.getProjection()) as [number, number];
        const stage = mapStageRef.current;
        const width = Math.max(320, (stage?.clientWidth ?? 900) - 72);
        const height = Math.max(240, (stage?.clientHeight ?? 600) - 170);
        const worldWidth = 2 * Math.PI * 6378137;
        const spanX = Math.max(1, extent[2] - extent[0]);
        const spanY = Math.max(1, extent[3] - extent[1]);
        const fitZoom = Math.log2(Math.min(width * worldWidth / (512 * spanX), height * worldWidth / (512 * spanY)));
        requestTerrainNavigation(center, Math.max(1, Math.min(15, fitZoom)));
        placeSearchMarker.clear();
        return;
      }

      const [longitude, latitude] = selection.coordinates;
      placeSearchMarker.show(longitude, latitude);
      const openLayersZoom = selection.type === "coordinates"
        ? 11.5
        : selection.type === "capital" || selection.type === "regional-capital"
          ? 10.5
          : selection.type === "city" ? 10 : 11.5;
      requestTerrainNavigation([longitude, latitude], openLayersZoom - 1);
      return;
    }

    const map = mapRef.current;
    const view = map?.getView();
    if (!map || !view) return;

    if ("extent" in selection && selection.extent) {
      placeSearchMarker.clear();
      const [west, south, east, north] = selection.extent;
      const mercatorLatitudeLimit = 85.05112878;
      const projectedExtent = transformExtent(
        [west, Math.max(-mercatorLatitudeLimit, south), east, Math.min(mercatorLatitudeLimit, north)],
        "EPSG:4326",
        view.getProjection(),
      );
      view.fit(projectedExtent, {
        duration: 560,
        maxZoom: 6.5,
        padding: [92, 42, 64, 42],
      });
      return;
    }

    const [longitude, latitude] = selection.coordinates;
    placeSearchMarker.show(longitude, latitude);
    const zoom = selection.type === "coordinates"
      ? 11.5
      : selection.type === "capital" || selection.type === "regional-capital"
        ? 10.5
        : selection.type === "city" ? 10 : 11.5;
    view.animate({
      center: fromLonLat([longitude, latitude], view.getProjection()),
      zoom,
      duration: 560,
    });
  }, [placeSearchMarker.clear, placeSearchMarker.show, requestTerrainNavigation]);

  const handleQgisStatusChange = useCallback((status: QgisStatus) => {
    setQgisStatus(status);
    if (status !== "error") return;
    if (baseMapRef.current === "qgis") {
      baseMapRef.current = "osm";
      setBaseMap("osm");
    }
  }, []);

  const handleOpenFreeMapStatusChange = useCallback((id: OpenFreeMapId, status: OpenFreeMapStatus) => {
    setOpenFreeMapStatus((current) => ({ ...current, [id]: status }));
    if (status === "error") {
      setBaseMapNotice("No se pudo cargar el mapa vectorial. OpenStreetMap sigue disponible.");
      if (baseMapRef.current === id) {
        baseMapRef.current = "osm";
        setBaseMap("osm");
      }
    } else if (status === "available" && baseMapRef.current === id) {
      setBaseMapNotice(null);
    }
  }, []);

  const changeTheme = () => {
    const nextTheme = theme === "light" ? "dark" : "light";
    setTheme(nextTheme);
    try {
      window.localStorage.setItem("cv-gis-theme", nextTheme);
    } catch {
      // The theme remains active for this page even if storage is unavailable.
    }
  };

  const changeBaseMap = (next: BaseMapId) => {
    baseMapRef.current = next;
    setBaseMapNotice(null);
    setBaseMap(next);
    try { window.localStorage.setItem("cv-gis-base-map", next); } catch { /* session preference */ }
    if (next === "qgis") setQgisStatus("loading");
  };

  const changeOverlayVisibility = (id: GeographicOverlayId, visible: boolean) => {
    baseLayersRef.current?.overlays[id].setVisible(visible);
    setOverlayVisibility((current) => ({ ...current, [id]: visible }));
  };

  const changeOverlayOpacity = (id: GeographicOverlayId, opacity: number) => {
    setOverlayOpacities((current) => ({ ...current, [id]: opacity }));
    baseLayersRef.current?.overlays[id].setOpacity(opacity / 100);
  };

  const changeSatelliteImageryVisible = (visible: boolean) => {
    setAutomaticNasaResolution(null);
    setSatelliteObservationDateNotice(null);
    setSatelliteImageryVisible(visible);
    setSatelliteImageryStatus(visible ? "loading" : "disabled");
  };

  const changeSatelliteImagerySource = (sourceId: SatelliteImagerySourceId) => {
    if (!isNasaGibsProductId(sourceId) || sourceId === satelliteImagerySourceId) return;
    pendingSatelliteProductChangeRef.current = {
      productId: sourceId,
      date: requestedObservationDate === "latest" ? null : effectiveObservationDate,
    };
    setAutomaticNasaResolution(null);
    setSatelliteObservationDateNotice(null);
    setSatelliteImagerySourceId(sourceId);
    try {
      window.localStorage.setItem("cv-gis-satellite-source", sourceId);
    } catch {
      // Keep the selection for this session if browser storage is unavailable.
    }
    if (satelliteImageryVisible) setSatelliteImageryStatus("loading");
  };

  const changeObservationDate = (date: string | "latest") => {
    if (!date) return;
    setAutomaticNasaResolution(null);
    if (date !== "latest" && date && !nasaDateAvailability.dates.includes(date)) {
      setSatelliteObservationDateError("NASA GIBS no publica una observación para esa fecha.");
      setSatelliteObservationDateNotice(null);
      setSatelliteObservationDates((current) => ({ ...current, [satelliteImagerySourceId]: date }));
      setSatelliteImageryStatus("no-observations");
      return;
    }
    setSatelliteObservationDates((current) => ({ ...current, [satelliteImagerySourceId]: date }));
    setSatelliteObservationDateError(null);
    setSatelliteObservationDateNotice(null);
    setSatelliteImageryStatus(satelliteImageryVisible ? "loading" : "disabled");
  };

  const retrySatelliteImagery = () => {
    setAutomaticNasaResolution(null);
    setSatelliteImageryRetryRevision((revision) => revision + 1);
    nasaDateAvailability.refresh();
    setSatelliteImageryStatus("loading");
  };

  const changeSolarPreference = <K extends "visible" | "source" | "plane" | "opacity">(key: K, value: SolarMapPreferences[K]) => {
    setSolarPreferences((current) => ({ ...current, [key]: value }));
    const preferenceKey = key === "visible" ? SOLAR_PREFERENCE_KEYS.visible
      : key === "source" ? SOLAR_PREFERENCE_KEYS.source
        : key === "plane" ? SOLAR_PREFERENCE_KEYS.plane : SOLAR_PREFERENCE_KEYS.opacity;
    try { window.localStorage.setItem(preferenceKey, String(value)); } catch { /* session preference */ }
  };

  const selectedSolarProduct = selectSolarProduct(solarCatalog.products, solarPreferences.source, solarPreferences.plane);

  const stepNasaDate = (step: -1 | 1) => {
    const dates = nasaDateAvailability.dates;
    const index = effectiveObservationDate ? dates.indexOf(effectiveObservationDate) : -1;
    const next = dates[index + step];
    if (next) changeObservationDate(next);
  };

  const moveCartographicLayer = (id: CartographicLayerId, direction: -1 | 1) => {
    setCartographicLayerOrder((current) => {
      const isolated = Boolean(isolatedTerrainTarget || dssIssueTerrainTarget);
      const visibleForOrdering = (candidate: CartographicLayerId) => {
        if (candidate === "high-resolution-imagery") return highResolutionImageryVisible;
        if (candidate === "nasa-observation") return satelliteImageryVisible;
        if (candidate === "solar-irradiation") return !isolated && solarPreferences.visible;
        if (candidate.startsWith("topography:")) {
          const topographicId = candidate.slice(11) as TopographicLayerId;
          return !isolated && topographicVisibility[topographicId]
            && (viewMode === "2d" || viewMode === "3d" && topographicId === "hillshade");
        }
        if (candidate === "geographic:contours") return contoursVisible;
        if (candidate.startsWith("geographic:")) return (isolated || viewMode === "2d") && overlayVisibility[candidate.slice(11) as GeographicOverlayId];
        return false;
      };
      const next = moveVisibleCartographicLayer(current, id, direction, visibleForOrdering);
      if (next.every((layer, index) => layer === current[index])) return current;
      try { window.localStorage.setItem("cv-gis-cartographic-layer-order", JSON.stringify(next)); } catch { /* session order */ }
      return next;
    });
  };

  const reorderCartographicLayer = (from: CartographicLayerId, to: CartographicLayerId) => {
    setCartographicLayerOrder((current) => {
      const fromIndex = current.indexOf(from);
      const toIndex = current.indexOf(to);
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return current;
      const next = [...current];
      next.splice(fromIndex, 1);
      next.splice(toIndex, 0, from);
      try { window.localStorage.setItem("cv-gis-cartographic-layer-order", JSON.stringify(next)); } catch { /* session order */ }
      return next;
    });
  };

  const changeTopographicVisibility = (id: TopographicLayerId, visible: boolean) => {
    setTopographicVisibility((current) => {
      const next = { ...current, [id]: visible };
      try { window.localStorage.setItem("cv-gis-topographic-visibility", JSON.stringify(next)); } catch { /* session preference */ }
      return next;
    });
  };

  const changeTopographicOpacity = (id: TopographicLayerId, opacity: number) => {
    setTopographicOpacities((current) => {
      const next = { ...current, [id]: opacity };
      try { window.localStorage.setItem("cv-gis-topographic-opacities", JSON.stringify(next)); } catch { /* session preference */ }
      return next;
    });
  };

  const changeHighResolutionImageryVisible = (visible: boolean) => {
    setHighResolutionImageryVisible(visible);
    setHighResolutionImageryStatus(visible ? "loading" : "disabled");
    try { window.localStorage.setItem("cv-gis-high-resolution-visible", String(visible)); } catch { /* session preference */ }
  };

  const changeHighResolutionImageryMode = (mode: HighResolutionImageryMode) => {
    setHighResolutionImageryMode(mode);
    try { window.localStorage.setItem("cv-gis-high-resolution-mode", mode); } catch { /* session preference */ }
  };

  const changeHighResolutionImageryOpacity = (opacity: number) => {
    setHighResolutionImageryOpacity(opacity);
    try { window.localStorage.setItem("cv-gis-high-resolution-opacity", String(opacity)); } catch { /* session preference */ }
  };

  const changeSatelliteImageryOpacity = (opacity: number) => {
    setSatelliteImageryOpacity(opacity);
    try {
      window.localStorage.setItem("cv-gis-satellite-opacity", String(opacity));
    } catch {
      // Keep the opacity for this session if browser storage is unavailable.
    }
  };

  const changeExplorationElevationMode = (mode: ExplorationElevationMode) => {
    setExplorationElevationMode(mode);
    try {
      window.localStorage.setItem(EXPLORATION_TERRAIN.elevationModeStorageKey, mode);
    } catch {
      // Keep this session's preference if browser storage is unavailable.
    }
  };

  const handleExplorationTerrainStatusChange = useCallback((status: ExplorationTerrainStatus) => {
    setExplorationTerrainStatus(status);
  }, []);

  const handleExplorationElevationScaleChange = useCallback((scale: ExplorationElevationScale) => {
    setExplorationElevationScale((current) => current.requestedMode === scale.requestedMode
      && current.effectiveMode === scale.effectiveMode
      && current.minM === scale.minM
      && current.maxM === scale.maxM
      && current.sampleCount === scale.sampleCount
      ? current
      : scale);
  }, []);

  const handleOverlayAvailabilityChange = useCallback((id: GeographicOverlayId, available: boolean) => {
    setOverlayAvailability((current) => current[id] === available ? current : { ...current, [id]: available });
  }, []);

  const handleSatelliteImageryStatusChange = useCallback((status: SatelliteImageryStatus, coordinates?: NasaGibsTileCoordinate[]) => {
    if (coordinates?.length) {
      const nextKey = coordinates.map((coordinate) => `${coordinate.z}/${coordinate.x}/${coordinate.y}`).join(",");
      setSatelliteProbeCoordinates((current) => current.map((coordinate) => `${coordinate.z}/${coordinate.x}/${coordinate.y}`).join(",") === nextKey
        ? current : coordinates);
      satelliteStatusZoneKeyRef.current = nextKey;
    } else satelliteStatusZoneKeyRef.current = probeZoneKey;
    setSatelliteImageryStatus(status);
    if (status === "unverified" && !nasaProductHasNoDataMask(satelliteImagerySourceId)) {
      setSatelliteObservationDateNotice("NASA GIBS no publica una máscara Data/NoData para este producto; la fecha se mantiene sin inferir cobertura por píxeles oscuros.");
    }
  }, [probeZoneKey, satelliteImagerySourceId]);

  const handleHighResolutionImageryStatusChange = useCallback((status: HighResolutionImageryStatus) => {
    setHighResolutionImageryStatus(status);
  }, []);

  const handleHighResolutionImageryDisplayedSourceChange = useCallback((source: HighResolutionImagerySourceId | null) => {
    setHighResolutionImageryDisplayedSource((current) => current === source ? current : source);
  }, []);

  const selectedVectorBaseMap: OpenFreeMapId | null = baseMap === "osm" || baseMap === "qgis" || baseMap === "none" ? null : baseMap;
  const selectedVectorStatus = selectedVectorBaseMap ? openFreeMapStatus[selectedVectorBaseMap] : "idle";
  const cartographicLoadingItems = useMemo(() => {
    const loadsById = new globalThis.Map<CartographicLoadId, Omit<CartographicLoad, "label">>();
    const addTracked = (load: CartographicLoadSnapshot, condition: boolean) => {
      if (condition) loadsById.set(load.id, load);
    };
    const addFallback = (id: CartographicLoadId, condition: boolean) => {
      if (condition && !loadsById.has(id)) loadsById.set(id, { id, status: "active" });
    };
    const isLayerVisible = (id: CartographicLoadId) => {
      if (id === "base-map") return true;
      if (id === "nasa-observation") return satelliteImageryVisible
        && !["error", "no-coverage", "no-observations"].includes(effectiveSatelliteImageryStatus);
      if (id === "solar-irradiation") return solarPreferences.visible
        && !["error", "outside-extent", "publication-unavailable", "disabled"].includes(solarWmsStatus);
      if (id === "high-resolution-imagery") return highResolutionImageryVisible
        && !["error", "no-coverage", "disabled"].includes(highResolutionImageryStatus);
      if (id === "geographic:contours") return contoursVisible;
      if (id.startsWith("topography:")) return topographicVisibility[id.slice(11) as TopographicLayerId];
      if (id.startsWith("geographic:")) return overlayVisibility[id.slice(11) as GeographicOverlayId];
      return false;
    };
    if (viewMode === "2d") {
      mapCartographicLoads.forEach((load) => addTracked(load, isLayerVisible(load.id)));
      addFallback("base-map", baseMap === "osm" && mapStatus.loading);
      addFallback("base-map", baseMap === "qgis" && qgisStatus === "loading");
      addFallback("base-map", Boolean(selectedVectorBaseMap && selectedVectorStatus === "loading"));
      addFallback("nasa-observation", satelliteImageryVisible && effectiveSatelliteImageryStatus === "loading");
      addFallback("solar-irradiation", solarPreferences.visible && solarWmsStatus === "loading");
      addFallback("high-resolution-imagery", highResolutionImageryVisible && highResolutionImageryStatus === "loading");
      addFallback("geographic:contours", contoursVisible && contourStatus === "loading");
      if (explorationTerrainStatus === "loading") {
        (Object.keys(topographicVisibility) as TopographicLayerId[]).forEach((id) => {
          addFallback(`topography:${id}`, topographicVisibility[id]);
        });
      }
    } else {
      terrain3DCartographicLoads.forEach((load) => addTracked(load, isLayerVisible(load.id)));
      addFallback("nasa-observation", satelliteImageryVisible && effectiveSatelliteImageryStatus === "loading");
      addFallback("solar-irradiation", solarPreferences.visible && solarWmsStatus === "loading");
      addFallback("high-resolution-imagery", highResolutionImageryVisible && highResolutionImageryStatus === "loading");
      addFallback("geographic:contours", contoursVisible && contourStatus === "loading");
    }
    return [...loadsById.values()].map((load) => ({ ...load, label: cartographicLoadLabel(load.id) }));
  }, [
    baseMap, contourStatus, contoursVisible, effectiveSatelliteImageryStatus,
    explorationTerrainStatus, highResolutionImageryStatus, highResolutionImageryVisible,
    mapCartographicLoads, mapStatus.loading, openFreeMapStatus, qgisStatus,
    selectedVectorBaseMap, selectedVectorStatus, satelliteImageryVisible,
    solarPreferences.visible, solarWmsStatus,
    terrain3DCartographicLoads, topographicVisibility, overlayVisibility, viewMode,
  ]);
  const loadingLayers = cartographicLoadingItems.filter(({ id }) => id !== "base-map");

  const changeViewMode = (nextMode: ViewMode) => {
    if (nextMode === viewMode) return;
    if (nextMode === "3d") {
      geometrySplit.close();
      setGeometryOperationsSpatialReview(false);
      setGeometryOperationsOpen(false);
      geometryBuffer.clearPreview();
      if (geometryOperationsOpen) {
        geometryOperations.clearPreview();
        setGeometryOperationsSpatialReview(false);
        setGeometryOperationsOpen(false);
      }
      if (!terrain3DStyleChosenRef.current) setTerrain3DStyle(selectedVectorBaseMap ?? "positron");
      const view = mapRef.current?.getView();
      const projectedCenter = view?.getCenter();
      const currentCenter = view && projectedCenter
        ? toLonLat(projectedCenter, view.getProjection()) as [number, number]
        : mapCenter;
      const currentOpenLayersZoom = view?.getZoom() ?? mapZoom;
      const camera: Terrain3DCamera = {
        center: currentCenter,
        // MapLibre's 512-pixel world tiles use a zoom one level lower than OpenLayers.
        zoom: Math.max(1, Math.min(18, currentOpenLayersZoom - 1)),
        bearing: terrainCameraRef.current?.bearing ?? 0,
        pitch: terrainCameraRef.current?.pitch ?? 58,
      };
      setMapCenter(currentCenter);
      setMapZoom(currentOpenLayersZoom);
      terrainCameraRef.current = camera;
      setTerrainCamera(camera);
    } else {
      const currentCamera = terrainCameraReaderRef.current?.() ?? terrainCameraRef.current;
      if (currentCamera) {
        terrainCameraRef.current = currentCamera;
        setTerrainCamera(currentCamera);
        setMapCenter(currentCamera.center);
        setMapZoom(currentCamera.zoom + 1);
      }
    }
    setViewMode(nextMode);
  };

  const handleTerrainCameraChange = useCallback((camera: Terrain3DCamera) => {
    terrainCameraRef.current = camera;
    setTerrainCamera(camera);
    setMapCenter(camera.center);
    setMapZoom(camera.zoom + 1);
  }, []);

  const handleTerrainCameraReaderChange = useCallback((reader: (() => Terrain3DCamera) | null) => {
    terrainCameraReaderRef.current = reader;
  }, []);

  const handleTerrainElementLocatorChange = useCallback((reader: ((element: DrawnElement) => void) | null) => {
    terrainElementLocatorRef.current = reader;
  }, []);

  const selectTerrainElement = useCallback((id: string) => {
    drawingTools.focusElement(id);
    setPanelTab("areas");
    setAreaPanelView("detail");
    setPanelOpen(true);
  }, [drawingTools.focusElement]);

  const handleTerrainStyleChange = useCallback((style: OpenFreeMapId) => {
    terrain3DStyleChosenRef.current = true;
    setTerrain3DStyle(style);
    try {
      window.localStorage.setItem("cv-gis-3d-style", style);
    } catch {
      // Keep the selected style for this session.
    }
  }, []);

  const selectedElement = drawingTools.focusedElementInfo;
  const selectedDrawnElement = selectedElement
    ? drawingTools.elements.find((element) => element.id === selectedElement.id)
    : undefined;
  const selectedPersistenceView = selectedDrawnElement
    ? geometryPersistence.viewFor(selectedDrawnElement, projectCatalog.activeProjectId)
    : null;
  const saveBeforeAnalyzeSurface = Boolean(projectCatalog.activeProjectId && !dssIssueId
    && selectedPersistenceView?.dirty && !selectedPersistenceView.busy && !selectedPersistenceView.issue);
  const selectedSolarIdentity = selectedElement
    ? solarAnalysisIdentities.find((identity) => identity.surfaceId === selectedElement.id) ?? null
    : null;
  const selectedPersistentIdentity = selectedElement
    ? geometryPersistence.analysisIdentityFor(selectedElement.id, projectCatalog.activeProjectId)
    : null;
  const isSolarIdentityCurrent = useCallback((identity: SolarAnalysisIdentity, requireEligible = false) => {
    const persistent = identity.persistentIdentity;
    if (!persistent || identity.contextKey !== geometryOperationContextKey) return false;
    const live = geometryPersistence.analysisIdentityFor(identity.surfaceId, persistent.projectId);
    if (!live || live.projectId !== identity.persistentIdentity?.projectId
      || live.geometryId !== identity.persistentIdentity?.geometryId
      || live.geometryRevision !== identity.persistentIdentity?.geometryRevision
      || !geometryPersistence.isWorkspaceCurrent(live.workspace)) return false;
    if (!requireEligible) return true;
    return Boolean(live.eligible && !live.geometryChangesPending
      && geometryPersistence.isAnalysisIdentityCurrent(identity.surfaceId, persistent.projectId, live));
  }, [geometryOperationContextKey, geometryPersistence.analysisIdentityFor, geometryPersistence.isAnalysisIdentityCurrent, geometryPersistence.isWorkspaceCurrent]);
  const hydrateSolarForComparison = useCallback(async (identity: SolarAnalysisIdentity) => {
    if (!identity.persistentIdentity) return;
    await solarPersistence.controller.waitForHydration(
      identity,
      (requireEligible = false) => isSolarIdentityCurrent(identity, requireEligible),
    );
  }, [isSolarIdentityCurrent, solarPersistence.controller]);
  const analyzeSolarForComparison = useCallback(async (
    area: DrawnElement,
    product: SolarProduct,
    signal: AbortSignal,
    force: boolean,
    persistUpdatedResult: boolean,
  ) => {
    const identity = solarAnalysisIdentities.find((item) => item.surfaceId === area.id);
    if (!identity || identity.geometryRevision !== area.geometryRevision) {
      throw new Error("La geometría del área cambió. Actualiza la comparación antes de analizarla.");
    }
    const abortError = () => new DOMException("Se detuvo el análisis solar.", "AbortError");
    const onAbort = () => {
      const active = solarAnalysis.getActiveRequest();
      if (active?.identityKey === identity.key && active.productId === product.id) solarAnalysis.cancel();
    };
    if (signal.aborted) throw abortError();
    signal.addEventListener("abort", onAbort, { once: true });
    const waitFor = async (targetIdentity: SolarAnalysisIdentity, productId: string) => {
      const wait = solarAnalysis.waitForCompletion(targetIdentity, productId);
      let abortListener: (() => void) | null = null;
      const aborted = new Promise<never>((_, reject) => {
        if (signal.aborted) reject(abortError());
        else {
          abortListener = () => reject(abortError());
          signal.addEventListener("abort", abortListener, { once: true });
        }
      });
      try { return await Promise.race([wait, aborted]); }
      finally { if (abortListener) signal.removeEventListener("abort", abortListener); }
    };
    try {
      const currentBinding = geometryPersistence.analysisIdentityFor(area.id, projectCatalog.activeProjectId);
      const canUsePersistedGeometry = Boolean(identity.persistentIdentity && currentBinding?.eligible
        && !currentBinding.geometryChangesPending
        && currentBinding.geometryRevision === identity.persistentIdentity.geometryRevision);
      const persistCompletedUpdate = async (result: SolarZonalStatistics, executionFingerprint: string | null) => {
        if (!persistUpdatedResult) return;
        if (!canUsePersistedGeometry || !identity.persistentIdentity || !executionFingerprint) {
          throw new Error("El resultado ya no corresponde a una geometría guardada y vigente; no se ha guardado.");
        }
        await solarPersistence.controller.waitForHydration(
          identity,
          (requireEligible = false) => isSolarIdentityCurrent(identity, requireEligible),
        );
        if (signal.aborted) throw abortError();
        if (solarPersistence.controller.hasActiveSave()) {
          await solarPersistence.controller.waitForSave(identity, product.id);
        }
        if (signal.aborted) throw abortError();
        if (!isSolarIdentityCurrent(identity, true)) throw new Error("El área cambió durante el guardado; el resultado anterior se conserva en el historial.");
        await solarPersistence.controller.save(
          identity,
          product.id,
          result,
          executionFingerprint,
          (requireEligible = false) => isSolarIdentityCurrent(identity, requireEligible),
        );
        const saved = solarPersistence.controller.currentProductsFor(identity).find((item) =>
          isCurrentSolarSnapshotForIdentity(identity, currentBinding, item, product)
          && item.execution_fingerprint === executionFingerprint);
        const saveState = solarPersistence.controller.stateFor(identity, product.id).save;
        if (!saved) throw new Error(saveState.status === "error" || saveState.status === "uncertain" || saveState.status === "conflict"
          ? saveState.message
          : "El análisis se calculó, pero el servidor no confirmó el nuevo registro histórico.");
      };
      if (persistUpdatedResult && !canUsePersistedGeometry) {
        throw new Error("El área debe estar guardada y sin cambios pendientes para actualizar su historial solar.");
      }
      if (canUsePersistedGeometry) {
        await solarPersistence.controller.waitForHydration(
          identity,
          (requireEligible = false) => isSolarIdentityCurrent(identity, requireEligible),
        );
        if (signal.aborted) throw abortError();
        const detail = solarPersistence.controller.currentProductsFor(identity).find((item) => isCurrentSolarSnapshotForIdentity(identity, currentBinding, item, product));
        const criterion = SOLAR_OBJECTIVE_CRITERIA.find((item) => item.productId === product.id);
        if (!force && detail && criterion) {
          const evaluation = evaluateSolarObjectiveCell(criterion, product, detail.result);
          if (evaluation.status === "available" || evaluation.status === "partial_data" || evaluation.status === "no_data") return;
        }
      }
      while (true) {
        if (signal.aborted) throw abortError();
        const active = solarAnalysis.getActiveRequest();
        if (active) {
          const activeIdentity = solarAnalysisIdentities.find((item) => item.key === active.identityKey);
          if (!activeIdentity) throw new Error("El motor solar está ocupado por una superficie que ya no está en el espacio de trabajo.");
          await waitFor(activeIdentity, active.productId);
          continue;
        }
        const existing = solarAnalysis.stateFor(identity, product.id);
        if (existing.status === "completed" && !force) {
          await persistCompletedUpdate(existing.result, existing.executionFingerprint);
          return;
        }
        if (!isSolarProductAnalyticallyAvailable(product)) {
          throw new Error(product.availability.message || "El producto no está instalado y verificado para análisis.");
        }
        const currentArea = drawingTools.elements.find((item) => item.id === area.id);
        if (!currentArea || currentArea.geometryRevision !== identity.geometryRevision || !isSurfaceGeometryType(currentArea.geometryType)) {
          throw new Error("La geometría del área cambió antes de iniciar el análisis.");
        }
        const persistent = geometryPersistence.analysisIdentityFor(area.id, projectCatalog.activeProjectId);
        const localGeometry = currentArea.geoJsonGeometry;
        const geometry = solarRequestGeometry(
          localGeometry?.type === "Polygon" || localGeometry?.type === "MultiPolygon" ? localGeometry as GeoJSONSurfaceGeometry : undefined,
          persistent,
        );
        if (!geometry) throw new Error("No se pudo obtener la geometría del área para el análisis.");
        const forceAnalysis = force || existing.status === "error" || existing.status === "cancelled";
        const started = solarAnalysis.analyze(identity, geometry, product, forceAnalysis);
        if (!started) {
          const after = solarAnalysis.stateFor(identity, product.id);
          if (after.status === "completed") {
            await persistCompletedUpdate(after.result, after.executionFingerprint);
            return;
          }
          const pending = solarAnalysis.getActiveRequest();
          if (pending) continue;
          throw new Error("No se pudo iniciar el análisis solar para esta revisión.");
        }
        const completed = await waitFor(identity, product.id);
        if (signal.aborted) throw abortError();
        const currentIdentity = solarAnalysisIdentities.find((item) => item.surfaceId === area.id);
        if (currentIdentity?.key !== identity.key) throw new Error("La geometría o el proyecto cambió durante el análisis.");
        if (completed.status === "completed") {
          await persistCompletedUpdate(completed.result, completed.executionFingerprint);
          return;
        }
        if (completed.status === "error") throw new Error(completed.message);
        if (completed.status === "cancelled") throw new Error(completed.message);
        throw new Error("El análisis solar terminó sin un resultado utilizable.");
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  }, [drawingTools.elements, geometryPersistence.analysisIdentityFor, isSolarIdentityCurrent, projectCatalog.activeProjectId, solarAnalysis, solarAnalysisIdentities, solarPersistence.controller]);
  const selectedSolarGeometry = selectedElement?.geometry.kind === "Area"
    ? solarRequestGeometry(selectedElement.geoJsonGeometry, selectedPersistentIdentity)
    : undefined;
  const selectedTerrainGeometry = selectedElement?.geometry.kind === "Area"
    ? terrainRequestGeometry(selectedElement.geoJsonGeometry, selectedPersistentIdentity)
    : undefined;
  const selectedPersistentContext = selectedPersistentIdentity ? {
    projectId: selectedPersistentIdentity.projectId,
    geometryId: selectedPersistentIdentity.geometryId,
    geometryRevision: selectedPersistentIdentity.geometryRevision,
  } : null;
  const selectedPersistenceHint = selectedElement?.geometry.kind === "Area"
    ? selectedPersistentIdentity?.eligible
      ? undefined
      : selectedPersistentIdentity?.reason ?? (projectCatalog.activeProjectId
        ? "Área aún sin guardar: el análisis se ejecutará temporalmente y no aparecerá en el historial persistente."
        : undefined)
    : undefined;
  const isolatedTerrainArea = isolatedTerrainTarget
    ? drawingTools.elements.find((element) => element.id === isolatedTerrainTarget.areaId)
    : undefined;
  const isolatedTerrainAnalysis = isolatedTerrainTarget
    ? terrainAnalysis.analyses[isolatedTerrainTarget.areaId]
    : undefined;
  const isolatedTerrainTargetIsCurrent = Boolean(
    isolatedTerrainTarget
      && isolatedTerrainArea
      && isSurfaceGeometryType(isolatedTerrainArea.geometryType)
      && isolatedTerrainArea.geometryInfo?.kind === "Area"
      && isolatedTerrainArea.geometryRevision === isolatedTerrainTarget.geometryRevision
      && isolatedTerrainArea.geoJsonGeometry
      && isolatedTerrainAnalysis?.state === "completed"
      && isolatedTerrainAnalysis.geometryRevision === isolatedTerrainTarget.geometryRevision
      && isolatedTerrainAnalysis.analysisId === isolatedTerrainTarget.analysisId
      && isolatedTerrainAnalysis.result?.analysis_id === isolatedTerrainTarget.analysisId
      && (!isolatedTerrainTarget.persistent || (
        isolatedTerrainTarget.persistent.projectId === projectCatalog.activeProjectId
        && isolatedTerrainAnalysis.persistence?.analysisUuid === isolatedTerrainTarget.persistent.analysisUuid
        && isolatedTerrainAnalysis.persistence.geometryId === isolatedTerrainTarget.persistent.geometryId
      )),
  );
  const areaElements = useMemo(
    () => drawingTools.elements.filter((element) => isSurfaceGeometryType(element.geometryType)),
    [drawingTools.elements],
  );
  const isolatedTerrainNavigationItems = useMemo(() => areaElements.flatMap((area) => {
    const analysis = terrainAnalysis.analyses[area.id];
    if (analysis?.state !== "completed" || analysis.geometryRevision !== area.geometryRevision
      || !analysis.analysisId || analysis.result?.analysis_id !== analysis.analysisId) return [];
    if (analysis.mode === "temporary") return [{ id: area.id, name: area.name }];
    const persistence = analysis.persistence;
    if (analysis.mode !== "persistent" || persistence?.state !== "saved" && persistence?.state !== "recovered"
      || persistence.modelAvailability !== "available" || !persistence.analysisUuid
      || !persistence.projectId || !persistence.geometryId) return [];
    const identity = geometryPersistence.analysisIdentityFor(area.id, projectCatalog.activeProjectId);
    if (!identity?.eligible || identity.geometryId !== persistence.geometryId
      || identity.geometryRevision !== area.geometryRevision) return [];
    return [{ id: area.id, name: area.name }];
  }), [areaElements, geometryPersistence.analysisIdentityFor, geometryPersistence.identityVersion, projectCatalog.activeProjectId, terrainAnalysis.analyses]);
  const dssTerrainNavigationItems = issueAlternatives.alternatives
    .filter((alternative) => alternative.geographic
      && (alternative.geometry?.type === "Polygon" || alternative.geometry?.type === "MultiPolygon"))
    .map((alternative) => ({ id: alternative.id, name: alternative.name }));
  const isolatedTerrainNavigationIndex = isolatedTerrainNavigationItems.findIndex((item) => item.id === isolatedTerrainTarget?.areaId);
  const dssTerrainNavigationIndex = dssTerrainNavigationItems.findIndex((item) => item.id === dssIssueTerrainTarget?.alternativeId);
  const isolatedTerrainImagePreferences = useMemo(() => ({
    imageryVisible: highResolutionImageryVisible,
    imageryMode: highResolutionImageryMode,
    nasaVisible: satelliteImageryVisible,
    nasaProduct: satelliteImagerySourceId,
    nasaDate: requestedObservationDate,
    solarVisible: solarPreferences.visible,
    solarOpacity: solarPreferences.opacity,
    cartographyVisible: baseMap === "qgis" || Object.values(overlayVisibility).some(Boolean),
    geographicVisibility: overlayVisibility,
    imageryOpacity: highResolutionImageryOpacity,
    nasaOpacity: satelliteImageryOpacity,
    cartographyOpacity: 85,
    geographicOpacities: overlayOpacities,
  }), [baseMap, effectiveObservationDate, highResolutionImageryMode, highResolutionImageryOpacity, highResolutionImageryVisible, overlayOpacities, overlayVisibility, satelliteImageryOpacity, satelliteImagerySourceId, satelliteImageryVisible, solarPreferences.opacity, solarPreferences.visible]);
  const navigateIsolatedTerrain = useCallback((id: string) => {
    const area = areaElements.find((item) => item.id === id);
    const analysis = area ? terrainAnalysis.analyses[area.id] : undefined;
    if (!area || analysis?.state !== "completed" || analysis.geometryRevision !== area.geometryRevision
      || !analysis.analysisId || analysis.result?.analysis_id !== analysis.analysisId
      || !isolatedTerrainNavigationItems.some((item) => item.id === id)) return;
    let persistent: IsolatedTerrainTarget["persistent"];
    if (analysis.mode === "persistent") {
      const saved = analysis.persistence;
      const identity = geometryPersistence.analysisIdentityFor(area.id, projectCatalog.activeProjectId);
      if (saved?.modelAvailability !== "available" || !saved.analysisUuid || !saved.geometryId || !saved.projectId
        || !identity?.eligible || identity.geometryId !== saved.geometryId || identity.geometryRevision !== area.geometryRevision) return;
      persistent = { projectId: saved.projectId, geometryId: saved.geometryId, analysisUuid: saved.analysisUuid };
    }
    setIsolatedTerrainTarget({
      areaId: area.id, geometryRevision: area.geometryRevision, analysisId: analysis.analysisId,
      ...(persistent ? { persistent } : {}),
    });
  }, [areaElements, geometryPersistence.analysisIdentityFor, isolatedTerrainNavigationItems, projectCatalog.activeProjectId, terrainAnalysis.analyses]);
  const objectiveAreaPersistence = useMemo(() => Object.fromEntries(areaElements.map((area) => {
    const identity = geometryPersistence.analysisIdentityFor(area.id, projectCatalog.activeProjectId);
    return [area.id, identity ? {
      geometryId: identity.geometryId,
      geometryRevision: identity.geometryRevision,
      geometryChangesPending: identity.geometryChangesPending,
      nameChangesPending: identity.nameChangesPending,
      eligible: identity.eligible,
      ...(identity.reason ? { reason: identity.reason } : {}),
    } : null];
  })), [areaElements, geometryPersistence.analysisIdentityFor, geometryPersistence.identityVersion, projectCatalog.activeProjectId]);
  const persistentExecutionForArea = useCallback((areaId: string): PersistentAnalysisExecution | undefined => {
    const projectId = projectCatalog.activeProjectId;
    const identity = geometryPersistence.analysisIdentityFor(areaId, projectId);
    if (!projectId || !identity?.eligible) return undefined;
    const canonicalGeometry = terrainRequestGeometry(undefined, identity);
    if (!canonicalGeometry) return undefined;
    return {
      projectId: identity.projectId,
      geometryId: identity.geometryId,
      geometryRevision: identity.geometryRevision,
      canonicalGeometry,
      isCurrent: () => geometryPersistence.isAnalysisIdentityCurrent(areaId, projectId, identity),
    };
  }, [geometryPersistence.analysisIdentityFor, geometryPersistence.isAnalysisIdentityCurrent, projectCatalog.activeProjectId]);

  const recoverPersistentArea = useCallback((areaId: string, signal: AbortSignal): Promise<void> => {
    const projectId = projectCatalog.activeProjectId;
    const identity = geometryPersistence.analysisIdentityFor(areaId, projectId);
    const area = drawingTools.elements.find((element) => element.id === areaId);
    if (!projectId || !area || !identity || !identity.eligible) return Promise.resolve();
    const recoveryKey = `${identity.projectId}:${identity.geometryId}:${identity.geometryRevision}`;
    const existing = persistentAreaRecoveryTasksRef.current.get(recoveryKey);
    if (existing) return existing;
    const isIdentityCurrent = () => drawingElementsRef.current.some((element) => element.id === areaId
      && element.geometryRevision === area.geometryRevision)
      && geometryPersistence.isWorkspaceCurrent(identity.workspace)
      && geometryPersistence.isAnalysisIdentityCurrent(areaId, projectId, identity);
    const stopIfStale = () => {
      const current = isIdentityCurrent();
      if (!signal.aborted && current) return false;
      if (signal.aborted && current) {
        terrainAnalysis.setAreaHydration(areaId, area.geometryRevision, "error", "Se interrumpió la recuperación del análisis guardado. Vuelve a intentarlo.");
      }
      return true;
    };
    const recovery = (async () => {
      terrainAnalysis.setAreaHydration(areaId, area.geometryRevision, "loading");
      try {
        let offset = 0;
        let selected: string | null = null;
        do {
          const page = await listPersistentAnalyses(
            { projectId: identity.projectId, geometryId: identity.geometryId },
            { currentOnly: true, offset, signal },
          );
          if (stopIfStale()) return;
          if (page.current_geometry_revision !== identity.geometryRevision) {
            terrainAnalysis.setAreaHydration(areaId, area.geometryRevision, "error", "La revisión persistente cambió durante la recuperación. Vuelve a abrir el área.");
            return;
          }
          const latest = page.items.find((item) => item.is_current && item.is_latest_current_for_type);
          if (latest) { selected = latest.id; break; }
          if (!page.has_more || page.next_offset === null) break;
          offset = page.next_offset;
        } while (offset <= 2_147_483_647);
        if (stopIfStale()) return;
        if (!selected) {
          terrainAnalysis.setAreaHydration(areaId, area.geometryRevision, "none");
          return;
        }
        const detail = await getPersistentAnalysis({ projectId: identity.projectId, geometryId: identity.geometryId }, selected, signal);
        if (stopIfStale()) return;
        if (detail.geometry_revision !== identity.geometryRevision) {
          terrainAnalysis.setAreaHydration(areaId, area.geometryRevision, "error", "El resultado guardado pertenece a otra revisión geométrica.");
          return;
        }
        terrainAnalysis.recoverPersistentAnalysis(areaId, area.geometryRevision, detail);
      } catch (error) {
        if (isIdentityCurrent()) {
          terrainAnalysis.setAreaHydration(areaId, area.geometryRevision, "error", signal.aborted
            ? "Se interrumpió la recuperación del análisis guardado. Vuelve a intentarlo."
            : error instanceof Error ? error.message : "No se pudo recuperar el análisis guardado.");
        }
      }
    })();
    persistentAreaRecoveryTasksRef.current.set(recoveryKey, recovery);
    void recovery.then(() => {
      if (persistentAreaRecoveryTasksRef.current.get(recoveryKey) === recovery) persistentAreaRecoveryTasksRef.current.delete(recoveryKey);
    }, () => {
      if (persistentAreaRecoveryTasksRef.current.get(recoveryKey) === recovery) persistentAreaRecoveryTasksRef.current.delete(recoveryKey);
    });
    return recovery;
  }, [drawingTools.elements, geometryPersistence.analysisIdentityFor, geometryPersistence.isAnalysisIdentityCurrent, geometryPersistence.isWorkspaceCurrent, projectCatalog.activeProjectId, terrainAnalysis.recoverPersistentAnalysis, terrainAnalysis.setAreaHydration]);

  const buildSurfaceAnalysisPlan = useCallback((): SurfaceAnalysisPlan | null => {
    const area = drawingTools.focusedElementInfo;
    if (!area || area.geometry.kind !== "Area" || !area.geoJsonGeometry || !selectedSolarIdentity
      || !selectedSolarGeometry || !selectedTerrainGeometry || dssIssueId) return null;

    const surfaceId = area.id;
    const surfaceName = area.name;
    const geometryRevision = area.geometryRevision;
    const contextKey = geometryOperationContextKey;
    const solarIdentity = selectedSolarIdentity;
    const terrainGeometry = selectedTerrainGeometry;
    const solarGeometry = selectedSolarGeometry;
    const persistentExecution = persistentExecutionForArea(surfaceId);
    const persistentSolarEligible = Boolean(persistentExecution && selectedPersistentIdentity?.eligible
      && !selectedPersistentIdentity.geometryChangesPending);
    const identityKey = solarIdentity.key;
    const isCurrent = () => {
      const live = drawingElementsRef.current.find((element) => element.id === surfaceId);
      if (!live || live.geometryInfo?.kind !== "Area" || live.geometryRevision !== geometryRevision
        || !live.geoJsonGeometry || geometryOperationContextKeyRef.current !== contextKey) return false;
      if (persistentSolarEligible) {
        return Boolean(persistentExecution?.isCurrent()
          && isSolarIdentityCurrent(solarIdentity, true));
      }
      return true;
    };

    const terrainStatus = (analysis: AreaAnalysisState, saved: boolean) => {
      const dataStatus = analysis.result?.data_status;
      if (dataStatus === "no_valid_data") return { outcome: "no-data" as const, message: saved ? "Resultado guardado." : "Resultado temporal." };
      if (dataStatus === "partial_data") return { outcome: "partial" as const, message: saved ? "Resultado guardado." : "Resultado temporal." };
      if (dataStatus === "coverage_unverified") return { outcome: "coverage-unverified" as const, message: saved ? "Cobertura no verificada · resultado guardado." : "Cobertura no verificada · resultado temporal." };
      return saved
        ? { outcome: "saved" as const, message: "Resultado guardado para esta revisión." }
        : { outcome: "temporary" as const, message: "Resultado temporal." };
    };
    const solarStatus = (result: SolarZonalStatistics, saved: boolean) => {
      if (result.status === "no_data") return { outcome: "no-data" as const, message: saved ? "Resultado guardado." : "Resultado temporal." };
      if (result.status === "partial_data") return { outcome: "partial" as const, message: saved ? "Resultado guardado." : "Resultado temporal." };
      return saved
        ? { outcome: "saved" as const, message: "Resultado guardado para esta revisión." }
        : { outcome: "temporary" as const, message: "Resultado temporal." };
    };
    const terrainReusable = (analysis: AreaAnalysisState | undefined): analysis is AreaAnalysisState & { result: NonNullable<AreaAnalysisState["result"]> } => (
      Boolean(analysis?.state === "completed"
        && analysis.geometryRevision === geometryRevision
        && analysis.result
        && (terrainResultMatchesGeometry(analysis.result, terrainGeometry)
          || terrainAnalysisMatchesPersistentBinding(analysis, persistentExecution))
        && analysis.persistence?.errorCode !== PERSISTED_TERRAIN_GEOMETRY_MISMATCH
        && analysis.result.persistent?.compatible_with_current_analysis !== false)
    );

    const terrainTask: SurfaceAnalysisTask = {
      id: "terrain",
      label: "Topografía",
      inspect: async () => {
        if (!isCurrent()) return { status: "error", message: "La identidad de la superficie dejó de estar vigente." };
        if (persistentExecution) {
          const hydration = terrainAnalysis.getAreaHydration(surfaceId);
          if (!hydration || hydration.geometryRevision !== geometryRevision || hydration.state === "loading" || hydration.state === "error") {
            await recoverPersistentArea(surfaceId, new AbortController().signal);
          }
          if (!isCurrent()) return { status: "error", message: "La revisión de la geometría cambió durante la recuperación." };
          const recovered = terrainAnalysis.getAreaHydration(surfaceId);
          if (!recovered || recovered.geometryRevision !== geometryRevision || recovered.state === "loading") {
            return { status: "error", message: "No se pudo confirmar la recuperación del análisis topográfico." };
          }
          if (recovered.state === "error") {
            return { status: "error", message: recovered.message ?? "No se pudo recuperar el resultado topográfico guardado." };
          }
        }

        const current = terrainAnalysis.getAreaAnalysis(surfaceId);
        if (!terrainReusable(current)) return { status: "missing" };
        if (!persistentExecution) {
          const status = terrainStatus(current, false);
          return { status: "reuse", ...status };
        }
        if (current.persistence?.state === "saved" || current.persistence?.state === "recovered") {
          const status = terrainStatus(current, true);
          return { status: "reuse", ...status };
        }
        if (current.persistence?.state === "error" || current.persistence?.state === "uncertain"
          || current.persistence?.state === "pending" || current.persistence?.state === "saving"
          || current.mode === "temporary") return { status: "missing" };
        return { status: "missing" };
      },
      execute: async (setPhase, { force }) => {
        const batch = terrainAnalysis.getBatchState();
        if (batch?.phase === "running" || batch?.phase === "stopping") {
          return { outcome: "unavailable", message: "Hay otro análisis topográfico por lotes en curso." };
        }
        if (!isCurrent()) return { outcome: "cancelled", message: "La identidad de la superficie dejó de estar vigente." };
        let current = terrainAnalysis.getAreaAnalysis(surfaceId);
        if (force || !terrainReusable(current)) {
          setPhase("calculating", "Calculando elevación, pendientes y orientación…");
          await terrainAnalysis.analyzeArea(surfaceId, surfaceName, geometryRevision, terrainGeometry, persistentExecution, force);
          current = terrainAnalysis.getAreaAnalysis(surfaceId);
        }
        if (!isCurrent()) return { outcome: "cancelled", message: "La identidad de la superficie dejó de estar vigente." };
        if (!terrainReusable(current)) {
          return { outcome: "error", message: current?.message || "No se pudo completar el análisis topográfico." };
        }

        if (persistentExecution && current.persistence?.state === "saving") {
          setPhase("saving", "Guardando el resultado topográfico…");
          await terrainAnalysis.analyzeArea(surfaceId, surfaceName, geometryRevision, terrainGeometry, persistentExecution);
          current = terrainAnalysis.getAreaAnalysis(surfaceId);
        } else if (persistentExecution && current.persistence?.state === "uncertain") {
          setPhase("saving", "Comprobando el guardado topográfico…");
          await terrainAnalysis.retryPersistentSave(surfaceId, persistentExecution, "check");
          current = terrainAnalysis.getAreaAnalysis(surfaceId);
        } else if (persistentExecution && current.persistence?.state === "error"
          && current.persistence.errorCode !== PERSISTED_TERRAIN_GEOMETRY_MISMATCH) {
          setPhase("saving", "Reintentando el guardado topográfico…");
          await terrainAnalysis.retryPersistentSave(surfaceId, persistentExecution, "retry");
          current = terrainAnalysis.getAreaAnalysis(surfaceId);
        } else if (persistentExecution && (current.mode !== "persistent" || current.persistence?.state === "pending")) {
          setPhase("saving", "Guardando el resultado topográfico…");
          await terrainAnalysis.persistCurrentResult(surfaceId, terrainGeometry, persistentExecution);
          current = terrainAnalysis.getAreaAnalysis(surfaceId);
        }
        if (!isCurrent()) return { outcome: "cancelled", message: "La identidad de la superficie dejó de estar vigente." };
        if (!terrainReusable(current)) return { outcome: "error", message: current?.message || "El resultado topográfico ya no coincide con esta revisión." };
        if (persistentExecution && current.persistence?.state === "saving") {
          return { outcome: "error", message: "El guardado topográfico sigue en curso; vuelve a consultar su estado." };
        }
        if (persistentExecution && current.persistence?.state === "error") {
          return { outcome: "error", message: current.persistence.errorMessage || "El análisis está calculado, pero no se pudo guardar." };
        }
        if (persistentExecution && current.persistence?.state === "uncertain") {
          return { outcome: "error", message: current.persistence.errorMessage || "El guardado no pudo confirmarse." };
        }
        return terrainStatus(current, Boolean(persistentExecution
          && (current.persistence?.state === "saved" || current.persistence?.state === "recovered")));
      },
    };

    const solarCatalog = solarProductCatalogRef.current;
    const analyticProducts = solarCatalog.status === "available"
      ? solarCatalog.products.filter((product) => product.variable === "global_solar_irradiation" && product.analytical_eligible)
      : [];
    const makeSolarTask = (catalogProduct: SolarProduct): SurfaceAnalysisTask => {
      const id = `solar:${catalogProduct.id}`;
      const currentProduct = () => solarProductCatalogRef.current.status === "available"
        ? solarProductCatalogRef.current.products.find((product) => product.id === catalogProduct.id) ?? null
        : null;
      const readSolarState = () => solarAnalysis.stateFor(solarIdentity, catalogProduct.id);
      const readSavedSnapshot = () => persistentSolarEligible
        ? solarPersistence.controller.stateFor(solarIdentity, catalogProduct.id).savedForProduct
        : null;
      const isSavedSnapshotCurrent = (detail: ReturnType<typeof readSavedSnapshot>): detail is NonNullable<ReturnType<typeof readSavedSnapshot>> => Boolean(detail
        && solarIdentity.persistentIdentity
        && detail.project_id === solarIdentity.persistentIdentity.projectId
        && detail.geometry_id === solarIdentity.persistentIdentity.geometryId
        && detail.geometry_revision === solarIdentity.persistentIdentity.geometryRevision
        && detail.current_geometry_revision === solarIdentity.persistentIdentity.geometryRevision
        && detail.is_current_revision
        && detail.is_latest_for_revision_and_product
        && detail.product_id === catalogProduct.id);
      const inspect = async () => {
        if (!isCurrent()) return { status: "error" as const, message: "La identidad de la superficie dejó de estar vigente." };
        const product = currentProduct();
        if (!product || product.variable !== "global_solar_irradiation" || !product.analytical_eligible) {
          return { status: "unavailable" as const, message: "Este producto no está autorizado para análisis de irradiación." };
        }
        if (!isSolarProductAnalyticallyAvailable(product)) {
          return { status: "unavailable" as const, message: product.availability.message || "El producto no está instalado y verificado para análisis." };
        }
        if (persistentSolarEligible) {
          const hydrated = await solarPersistence.controller.waitForHydration(
            solarIdentity,
            (requireEligible = false) => isSolarIdentityCurrent(solarIdentity, requireEligible),
          );
          if (!isCurrent()) return { status: "error" as const, message: "La identidad o revisión cambió durante la recuperación solar." };
          if (hydrated.status !== "loaded") {
            return { status: "error" as const, message: hydrated.message || "No se pudieron recuperar los análisis solares guardados." };
          }
        }
        if (solarPersistence.controller.hasActiveSave()) {
          await solarPersistence.controller.waitForSave(solarIdentity, catalogProduct.id);
          if (!isCurrent()) return { status: "error" as const, message: "La superficie cambió durante un guardado solar." };
        }

        let active = solarAnalysis.getActiveRequest();
        if (active) {
          if (active.identityKey !== solarIdentity.key) {
            return { status: "unavailable" as const, message: "El motor solar está ocupado por otra superficie." };
          }
          await solarAnalysis.waitForCompletion(solarIdentity, active.productId);
          if (!isCurrent()) return { status: "error" as const, message: "La superficie cambió durante el análisis solar en curso." };
          active = solarAnalysis.getActiveRequest();
        }
        const state = readSolarState();
        const saved = readSavedSnapshot();
        const savedCurrent = isSavedSnapshotCurrent(saved);
        const liveResult = state.status === "completed"
          ? { result: state.result, fingerprint: state.executionFingerprint }
          : (state.status === "error" || state.status === "cancelled") && state.previousResult
            ? { result: state.previousResult, fingerprint: state.previousExecutionFingerprint ?? null }
            : null;
        if (liveResult && savedCurrent && liveResult.fingerprint === saved.execution_fingerprint) {
          const outcome = solarStatus(liveResult.result, true);
          return { status: "reuse" as const, ...outcome };
        }
        if (savedCurrent && !liveResult) {
          const outcome = solarStatus(saved.result, true);
          return { status: "reuse" as const, ...outcome };
        }
        if (liveResult) {
          if (persistentSolarEligible) return { status: "missing" as const };
          return { status: "reuse" as const, ...solarStatus(liveResult.result, false) };
        }
        if (active) return { status: "unavailable" as const, message: "Hay otra solicitud solar activa para esta superficie." };
        return { status: "missing" as const };
      };

      return {
        id,
        label: `PVGIS · ${catalogProduct.source} · ${catalogProduct.plane === "horizontal" ? "horizontal" : "inclinación óptima"} · ${catalogProduct.period}`,
        inspect,
        execute: async (setPhase, { force }) => {
          if (!isCurrent()) return { outcome: "cancelled" as const, message: "La identidad de la superficie dejó de estar vigente." };
          const product = currentProduct();
          if (!product || product.variable !== "global_solar_irradiation" || !product.analytical_eligible
            || !isSolarProductAnalyticallyAvailable(product)) {
            return { outcome: "unavailable" as const, message: product?.availability.message || "El producto no está disponible para análisis." };
          }
          if (persistentSolarEligible && !isSolarIdentityCurrent(solarIdentity, true)) {
            return { outcome: "cancelled" as const, message: "La geometría guardada dejó de ser la revisión vigente." };
          }

          let state = readSolarState();
          let active = solarAnalysis.getActiveRequest();
          if (active && active.identityKey !== solarIdentity.key) {
            return { outcome: "unavailable" as const, message: "El motor solar está ocupado por otra superficie." };
          }
          if (active && active.productId !== product.id) {
            await solarAnalysis.waitForCompletion(solarIdentity, active.productId);
            if (!isCurrent()) return { outcome: "cancelled" as const, message: "La identidad de la superficie cambió." };
            state = readSolarState();
            active = solarAnalysis.getActiveRequest();
          }

          const getLiveResult = () => state.status === "completed"
            ? { result: state.result, fingerprint: state.executionFingerprint }
            : (state.status === "error" || state.status === "cancelled") && state.previousResult
              ? { result: state.previousResult, fingerprint: state.previousExecutionFingerprint ?? null }
              : null;
          let liveResult = getLiveResult();
          if (force || !liveResult) {
            if (active && active.productId !== product.id) {
              return { outcome: "unavailable" as const, message: "El motor solar continúa ocupado." };
            }
            solarPersistence.controller.clearConflictForRecalculation(solarIdentity, product.id);
            setPhase("calculating", `Calculando PVGIS ${product.source} · ${product.plane === "horizontal" ? "horizontal" : "inclinación óptima"}…`);
            const started = solarAnalysis.analyze(solarIdentity, solarGeometry, product, force);
            const request = solarAnalysis.getActiveRequest();
            if (!started && (!request || request.identityKey !== solarIdentity.key || request.productId !== product.id)) {
              state = readSolarState();
              if (state.status !== "completed") {
                return { outcome: "unavailable" as const, message: "No se pudo iniciar el producto porque el motor solar está ocupado." };
              }
            } else {
              state = await solarAnalysis.waitForCompletion(solarIdentity, product.id);
            }
            if (!isCurrent()) return { outcome: "cancelled" as const, message: "La identidad de la superficie cambió." };
            if (state.status === "error") return { outcome: "error" as const, message: state.message };
            if (state.status === "cancelled") return { outcome: "cancelled" as const, message: state.message };
            liveResult = getLiveResult();
          }
          if (!isCurrent()) return { outcome: "cancelled" as const, message: "La identidad de la superficie cambió." };
          if (!liveResult) return { outcome: "error" as const, message: "No se recibió un resultado solar para esta revisión." };

          const result = liveResult.result;
          const savedBefore = readSavedSnapshot();
          if (persistentSolarEligible && isSavedSnapshotCurrent(savedBefore)
            && savedBefore.execution_fingerprint === liveResult.fingerprint) {
            return solarStatus(result, true);
          }
          if (persistentSolarEligible && liveResult.fingerprint && /^[a-f\d]{64}$/.test(liveResult.fingerprint)) {
            if (solarPersistence.controller.hasActiveSave()) {
              await solarPersistence.controller.waitForSave(solarIdentity, product.id);
              if (!isCurrent()) return { outcome: "cancelled" as const, message: "La superficie cambió durante el guardado solar." };
              const savedAfterWait = readSavedSnapshot();
              if (isSavedSnapshotCurrent(savedAfterWait) && savedAfterWait.execution_fingerprint === liveResult.fingerprint) {
                return solarStatus(result, true);
              }
              if (solarPersistence.controller.hasActiveSave()) {
                return { outcome: "error" as const, message: "Otro guardado solar sigue en curso." };
              }
            }
            setPhase("saving", "Confirmando el guardado…");
            await solarPersistence.controller.save(
              solarIdentity,
              product.id,
              result,
              liveResult.fingerprint,
              (requireEligible = false) => isSolarIdentityCurrent(solarIdentity, requireEligible),
            );
            const savedAfter = readSavedSnapshot();
            const saveState = solarPersistence.controller.stateFor(solarIdentity, product.id).save;
            if (isSavedSnapshotCurrent(savedAfter) && savedAfter.execution_fingerprint === liveResult.fingerprint) {
              return solarStatus(result, true);
            }
            if (saveState.status === "error" || saveState.status === "uncertain" || saveState.status === "conflict") {
              return { outcome: "error" as const, message: saveState.message || "El resultado está calculado, pero no se pudo guardar." };
            }
            return { outcome: "error" as const, message: "El servidor no confirmó el guardado. El resultado calculado sigue disponible." };
          }
          if (persistentSolarEligible) {
            return { outcome: "error" as const, message: "El resultado no incluye una huella de ejecución válida y no puede confirmarse en la revisión guardada." };
          }
          return solarStatus(result, false);
        },
      };
    };

    const solarTasks = analyticProducts.map(makeSolarTask);
    if (solarCatalog.status !== "available" || solarTasks.length === 0) {
      solarTasks.push({
        id: "solar-catalog",
        label: "Productos solares",
        inspect: async () => ({ status: solarCatalog.status === "available" ? "unavailable" : "error", message: solarCatalog.status === "available"
          ? "El catálogo no ofrece productos analíticamente autorizados."
          : solarCatalog.message || "No se pudo recuperar el catálogo PVGIS." }),
        execute: async () => ({ outcome: solarCatalog.status === "available" ? "unavailable" : "error", message: solarCatalog.message || "No se pudo recuperar el catálogo PVGIS." }),
      });
    }
    return {
      surfaceId,
      surfaceName,
      identityKey,
      geometryRevision,
      isCurrent,
      tasks: [terrainTask, ...solarTasks],
    };
  }, [
    drawingTools.focusedElementInfo,
    geometryOperationContextKey,
    isSolarIdentityCurrent,
    persistentExecutionForArea,
    recoverPersistentArea,
    selectedPersistentIdentity,
    selectedSolarGeometry,
    selectedSolarIdentity,
    selectedTerrainGeometry,
    solarAnalysis,
    solarPersistence,
    dssIssueId,
    terrainAnalysis,
  ]);

  const runFullSurfaceAnalysis = useCallback((options: { force?: boolean; retryFailedOnly?: boolean } = {}) => {
    const plan = buildSurfaceAnalysisPlan();
    if (!plan) return Promise.resolve();
    return surfaceAnalysisCoordinator.run(plan, options);
  }, [buildSurfaceAnalysisPlan, surfaceAnalysisCoordinator.run]);

  const saveAndAnalyzeSelectedSurface = useCallback(async () => {
    const area = drawingTools.focusedElementInfo;
    const projectId = projectCatalog.activeProjectId;
    const element = area ? drawingElementsRef.current.find((item) => item.id === area.id) : null;
    if (!area || area.geometry.kind !== "Area" || !element || !projectId || dssIssueId || surfaceAnalysisCoordinator.state?.phase === "running" || surfaceAnalysisCoordinator.state?.phase === "stopping") return;
    const geometryRevision = element.geometryRevision;
    const workspace = geometryPersistence.captureWorkspace();
    const saved = await geometryPersistence.saveElement(element, projectId);
    if (!saved || !geometryPersistence.isWorkspaceCurrent(workspace)) return;
    setSaveAndAnalyzeTarget({ id: element.id, projectId, geometryRevision });
  }, [dssIssueId, drawingTools.focusedElementInfo, geometryPersistence.captureWorkspace, geometryPersistence.isWorkspaceCurrent, geometryPersistence.saveElement, projectCatalog.activeProjectId, surfaceAnalysisCoordinator.state?.phase]);

  useEffect(() => {
    if (!saveAndAnalyzeTarget) return;
    if (projectCatalog.activeProjectId !== saveAndAnalyzeTarget.projectId
      || drawingTools.focusedElementInfo?.id !== saveAndAnalyzeTarget.id) {
      setSaveAndAnalyzeTarget(null);
      return;
    }
    const element = drawingElementsRef.current.find((item) => item.id === saveAndAnalyzeTarget.id);
    if (!element || element.geometryRevision !== saveAndAnalyzeTarget.geometryRevision) {
      setSaveAndAnalyzeTarget(null);
      return;
    }
    const persistent = geometryPersistence.analysisIdentityFor(saveAndAnalyzeTarget.id, saveAndAnalyzeTarget.projectId);
    const solarIdentity = solarAnalysisIdentities.find((item) => item.surfaceId === saveAndAnalyzeTarget.id);
    if (!persistent?.eligible || !solarIdentity?.persistentIdentity
      || solarIdentity.geometryRevision !== saveAndAnalyzeTarget.geometryRevision
      || solarIdentity.persistentIdentity.projectId !== persistent.projectId
      || solarIdentity.persistentIdentity.geometryId !== persistent.geometryId
      || solarIdentity.persistentIdentity.geometryRevision !== persistent.geometryRevision) return;
    setSaveAndAnalyzeTarget(null);
    void runFullSurfaceAnalysis();
  }, [drawingTools.focusedElementInfo?.id, geometryPersistence.analysisIdentityFor, geometryPersistence.identityVersion, projectCatalog.activeProjectId, runFullSurfaceAnalysis, saveAndAnalyzeTarget, solarAnalysisIdentities]);

  useLayoutEffect(() => {
    geometrySplit.syncWorkspace(
      drawingTools.elements,
      geometrySplitContextKey,
      projectCatalog.activeProjectId,
      !dssIssueId && viewMode === "2d" && !projectLoadBusy && !projectSwitchSaving && !projectSwitchRequest
        && !isolatedTerrainTarget && !dssIssueTerrainTarget,
    );
  }, [
    dssIssueId,
    dssIssueTerrainTarget,
    drawingTools.elements,
    geometrySplit.syncWorkspace,
    geometrySplitContextKey,
    isolatedTerrainTarget,
    projectCatalog.activeProjectId,
    projectLoadBusy,
    projectSwitchRequest,
    projectSwitchSaving,
    viewMode,
  ]);

  useEffect(() => {
    terrainAnalysis.syncAreas(drawingTools.elements);
  }, [drawingTools.elements, terrainAnalysis.syncAreas]);

  useEffect(() => {
    if (!projectCatalog.activeProjectId || areaElements.length === 0) return;
    const controller = new AbortController();
    const eligibleIds = areaElements.filter((area) => {
      const identity = geometryPersistence.analysisIdentityFor(area.id, projectCatalog.activeProjectId);
      if (!identity?.eligible) {
        return false;
      }
      return true;
    }).map((area) => area.id);
    let cursor = 0;
    const worker = async () => {
      while (!controller.signal.aborted) {
        const index = cursor++;
        if (index >= eligibleIds.length) return;
        await recoverPersistentArea(eligibleIds[index], controller.signal);
      }
    };
    void Promise.all(Array.from({ length: Math.min(3, eligibleIds.length) }, () => worker()));
    return () => controller.abort();
  }, [areaElements, geometryPersistence.analysisIdentityFor, geometryPersistence.identityVersion, projectCatalog.activeProjectId, recoverPersistentArea, terrainAnalysis.setAreaHydration]);

  useEffect(() => {
    if (isolatedTerrainTarget && !isolatedTerrainTargetIsCurrent) setIsolatedTerrainTarget(null);
  }, [isolatedTerrainTarget, isolatedTerrainTargetIsCurrent]);

  useEffect(() => {
    if (isolatedTerrainTarget) return;
    const opener = isolatedTerrainOpenerRef.current;
    isolatedTerrainOpenerRef.current = null;
    if (!opener?.isConnected) return;
    const frame = requestAnimationFrame(() => opener.focus());
    return () => cancelAnimationFrame(frame);
  }, [isolatedTerrainTarget]);

  useEffect(() => {
    const polygonIds = new Set(areaElements.map((element) => element.id));
    setComparisonAreaIds((current) => {
      if (current === null) return null;
      const next = current.filter((id) => polygonIds.has(id));
      return next.length === current.length ? current : next;
    });
  }, [drawingTools.elements, areaElements]);

  const openAreaComparison = (selectedAreaIds?: string[]) => {
    setComparisonAreaIds((current) => selectedAreaIds && selectedAreaIds.length >= 2
      ? selectedAreaIds
      : current ?? areaElements.slice(0, 2).map((element) => element.id));
    setComparisonOpen(true);
  };

  const openGeometryOperations = (selectedElementIds?: string[]) => {
    geometrySplit.close();
    geometryOperations.clearPreview();
    geometryBuffer.clearPreview();
    setGeometryOperationsSpatialReview(false);
    setGeometryOperationInitialSelection(selectedElementIds ?? []);
    setPanelTab("areas");
    setAreaPanelView("list");
    setPanelOpen(true);
    setGeometryOperationsOpen(true);
  };

  const fitPreviewExtent = useCallback((extent: Extent) => {
    const map = mapRef.current;
    const view = map?.getView();
    const size = map?.getSize();
    if (!map || !view || !size || size[0] <= 0 || size[1] <= 0) return;
    view.fit(extent, {
      size,
      padding: [92, 56, 76, 56],
      duration: 260,
      maxZoom: 16,
    });
  }, []);

  const centerGeometryOperationPreview = useCallback(() => {
    const extent = createEmptyExtent();
    for (const layer of [geometryOperations.inputPreviewLayer, geometryOperations.previewLayer]) {
      const source = layer.getSource();
      const sourceExtent = source && !source.isEmpty() ? source.getExtent() : null;
      if (sourceExtent) extendExtent(extent, sourceExtent);
    }
    if (isEmptyExtent(extent)) return;
    fitPreviewExtent(extent);
  }, [fitPreviewExtent, geometryOperations.inputPreviewLayer, geometryOperations.previewLayer]);

  const centerGeometryBufferPreview = useCallback(() => {
    const state = geometryBuffer.bufferState;
    const resultSource = geometryBuffer.previewLayer.getSource();
    if (!state || state.contextKey !== geometryBufferContextKey || !resultSource || resultSource.isEmpty()) return;
    const extent = createEmptyExtent();
    const resultExtent = resultSource.getExtent();
    if (!resultExtent) return;
    extendExtent(extent, resultExtent);
    const sourceFeature = drawingTools.layer.getSource()?.getFeatureById(state.sourceId);
    const inputGeometry = sourceFeature?.getGeometry();
    if (inputGeometry) extendExtent(extent, inputGeometry.getExtent());
    if (!isEmptyExtent(extent)) fitPreviewExtent(extent);
  }, [drawingTools.layer, fitPreviewExtent, geometryBuffer.bufferState, geometryBuffer.previewLayer, geometryBufferContextKey]);

  const centerGeometrySplitPreview = useCallback(() => {
    const selected = geometrySplit.selectedSource;
    const resultSource = geometrySplit.previewLayer.getSource();
    if (!selected || !resultSource || resultSource.isEmpty()) return;
    const extent = createEmptyExtent();
    const resultExtent = resultSource.getExtent();
    if (!resultExtent) return;
    extendExtent(extent, resultExtent);
    const sourceFeature = drawingTools.layer.getSource()?.getFeatureById(selected.id);
    const inputGeometry = sourceFeature?.getGeometry();
    if (inputGeometry) extendExtent(extent, inputGeometry.getExtent());
    if (!isEmptyExtent(extent)) fitPreviewExtent(extent);
  }, [drawingTools.layer, fitPreviewExtent, geometrySplit.previewLayer, geometrySplit.selectedSource]);

  const operationAutoFitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const preview = geometryOperations.preview;
    if (preview?.status !== "preview" || preview.contextKey !== geometryOperationContextKey) {
      operationAutoFitKeyRef.current = null;
      return;
    }
    const key = JSON.stringify([preview.operation, preview.areaIds, preview.areaGeometryRevisions, preview.contextKey, preview.toleranceM ?? null]);
    if (operationAutoFitKeyRef.current === key) return;
    operationAutoFitKeyRef.current = key;
    const frame = requestAnimationFrame(centerGeometryOperationPreview);
    return () => cancelAnimationFrame(frame);
  }, [centerGeometryOperationPreview, geometryOperationContextKey, geometryOperations.preview]);

  const bufferAutoFitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const state = geometryBuffer.bufferState;
    if (!geometryOperationsOpen || state?.status !== "preview" || state.contextKey !== geometryBufferContextKey) {
      bufferAutoFitKeyRef.current = null;
      return;
    }
    const key = JSON.stringify([state.sourceId, state.geometryRevision, state.direction, state.distanceMeters, state.contextKey]);
    if (bufferAutoFitKeyRef.current === key) return;
    bufferAutoFitKeyRef.current = key;
    const frame = requestAnimationFrame(centerGeometryBufferPreview);
    return () => cancelAnimationFrame(frame);
  }, [centerGeometryBufferPreview, geometryBuffer.bufferState, geometryBufferContextKey, geometryOperationsOpen]);

  const splitAutoFitKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const selected = geometrySplit.selectedSource;
    if (!geometrySplit.isOpen || geometrySplit.requestStatus !== "preview" || !selected) {
      splitAutoFitKeyRef.current = null;
      return;
    }
    const key = JSON.stringify([selected.id, selected.geometryRevision, geometrySplit.cuts.map((cut) => cut.id), geometrySplit.result?.pieceCount]);
    if (splitAutoFitKeyRef.current === key) return;
    splitAutoFitKeyRef.current = key;
    const frame = requestAnimationFrame(centerGeometrySplitPreview);
    return () => cancelAnimationFrame(frame);
  }, [centerGeometrySplitPreview, geometrySplit.cuts, geometrySplit.isOpen, geometrySplit.requestStatus, geometrySplit.result?.pieceCount, geometrySplit.selectedSource]);

  const openGeometrySplit = (preferredSourceId: string | null) => {
    if (viewMode !== "2d" || dssIssueId || projectLoadBusyRef.current || projectSwitchSavingRef.current
      || projectSwitchRequestRef.current || isolatedTerrainTarget || dssIssueTerrainTarget) return;
    geometryBuffer.clearPreview();
    geometryOperations.clearPreview();
    drawingTools.setActiveTool("navigate");
    if (pointInspector.active) pointInspector.setEnabled(false);
    setPanelTab("areas");
    setAreaPanelView("list");
    setPanelOpen(true);
    setGeometryOperationsSpatialReview(false);
    setGeometryOperationsOpen(true);
    const selectedAreaId = preferredSourceId
      && drawingTools.elements.some((element) => element.id === preferredSourceId
        && (element.geometryType === "Polygon" || element.geometryType === "MultiPolygon")
        && element.geoJsonGeometry?.type === element.geometryType)
      ? preferredSourceId
      : null;
    geometrySplit.open(selectedAreaId);
  };

  const closeGeometryWorkflow = () => {
    geometrySplit.close();
    geometryOperations.clearPreview();
    geometryBuffer.clearPreview();
    setGeometryOperationsSpatialReview(false);
    setGeometryOperationsOpen(false);
    setPanelTab("areas");
    setAreaPanelView("list");
  };

  const closeLayerPanel = () => {
    closeGeometryWorkflow();
    setPanelOpen(false);
  };

  const generateGeometryOperationPreview = (
    operation: Parameters<typeof geometryOperations.generatePreview>[0],
    areaIds: string[],
    toleranceM?: number,
  ) => {
    void geometryOperations.generatePreview(operation, areaIds, geometryOperationContextKey, toleranceM);
  };

  const confirmGeometryOperation = (
    operation: Parameters<typeof geometryOperations.getConfirmableResult>[0],
    areaIds: string[],
    name: string,
    toleranceM?: number,
  ) => {
    const result = geometryOperations.getConfirmableResult(operation, areaIds, geometryOperationContextKey, toleranceM);
    if (!result) return;
    geometryOperations.clearPreview();
    const id = drawingTools.addSurfaceGeometryFromGeoJSON(result, name);
    if (id) closeGeometryWorkflow();
  };

  const confirmGeometrySplit = () => {
    const outcome = geometrySplit.confirmPreview(drawingTools.addSurfaceGeometriesFromGeoJSON);
    if (outcome.ok) {
      setPanelTab("areas");
      setAreaPanelView("list");
      setGeometryOperationsOpen(false);
      setGeometryOperationsSpatialReview(false);
    }
  };

  useEffect(() => {
    if (!selectedElement || geometryOperationsOpen) return;
    setPanelTab("areas");
    setAreaPanelView("detail");
    setPanelOpen(true);
  }, [selectedElement]);

  const changeZoom = (amount: number) => {
    if (viewMode === "3d") {
      requestTerrainNavigation(terrainCamera?.center ?? mapCenter, (terrainCamera?.zoom ?? mapZoom - 1) + amount);
      return;
    }
    const view = mapRef.current?.getView();
    if (!view) return;
    const zoom = view.getZoom() ?? 7.6;
    view.animate({ zoom: Math.max(2, Math.min(19, zoom + amount)), duration: 180 });
  };

  const resetView = () => {
    if (viewMode === "3d") {
      const camera: Terrain3DCamera = { center: [...CRETE_CENTER], zoom: 6.6, bearing: 0, pitch: 58 };
      terrainCameraRef.current = camera;
      setMapCenter(camera.center);
      setMapZoom(camera.zoom + 1);
      setTerrainCamera(camera);
      setTerrainNavigationRevision((revision) => revision + 1);
      return;
    }
    mapRef.current?.getView().animate({
      center: fromLonLat([...CRETE_CENTER]),
      zoom: 7.6,
      duration: 240,
    });
  };

  const focusElement = (id: string) => {
    drawingTools.focusElement(id);
    if (viewMode === "3d") {
      const element = drawingTools.elements.find((candidate) => candidate.id === id);
      if (element) terrainElementLocatorRef.current?.(element);
      return;
    }
    drawingTools.centerElement(id);
  };

  const editElementGeometry = (id: string) => {
    focusElement(id);
    if (!drawingTools.setEditingElement(id)) return;
    handleDrawingToolChange("modify");
  };

  const openAreaDetails = (id: string) => {
    geometrySplit.close();
    if (geometryOperationsOpen) {
      geometryOperations.clearPreview();
      geometryBuffer.clearPreview();
      setGeometryOperationsSpatialReview(false);
      setGeometryOperationsOpen(false);
    }
    setPanelTab("areas");
    setAreaPanelView("detail");
    setPanelOpen(true);
    focusElement(id);
  };

  const resetProjectLocalViews = useCallback(() => {
    drawingTools.clearSelection();
    drawingTools.clearFocusedElement();
    geometryWorkspaceContextRef.current += 1;
    geometrySplit.close();
    terrainAnalysis.resetWorkspace();
    geometryBuffer.clearPreview();
    geometryOperations.clearPreview();
    setGeometryOperationsSpatialReview(false);
    setGeometryOperationsOpen(false);
    setComparisonOpen(false);
    setComparisonAreaIds(null);
    setComparisonCriterionIds(defaultComparisonCriterionIds(
      OBJECTIVE_CRITERIA.map((criterion) => criterion.id),
      !dssIntegrationState,
    ));
    setComparisonUnsavedState(false);
    setAreaPanelView("list");
    setPanelTab("areas");
    setIsolatedTerrainTarget(null);
    elevationProfiles.closePanel();
  }, [dssIntegrationState, drawingTools.clearFocusedElement, drawingTools.clearSelection, elevationProfiles.closePanel, geometryBuffer.clearPreview, geometryOperations.clearPreview, geometrySplit.close, setComparisonUnsavedState, terrainAnalysis.resetWorkspace]);

  const performProjectSelection = useCallback(async (
    targetId: string | null,
    options: { restore?: boolean; reload?: boolean; allowDiscard?: boolean; preserveAsTemporary?: boolean } = {},
  ) => {
    const { restore = false, reload = false, allowDiscard = false, preserveAsTemporary = false } = options;
    if (projectLoadBusyRef.current || geometryPersistence.hasInFlightOperations || comparisonWriteBusyRef.current) {
      setProjectActionError("Espera a que terminen las operaciones GIS antes de cambiar de proyecto.");
      return false;
    }
    if (targetId === projectCatalog.activeProjectId && !restore && !reload) {
      if (targetId === null) setMissingSavedProject(false);
      return true;
    }
    if (!restore && !allowDiscard && !preserveAsTemporary) {
      const currentElements = drawingElementsRef.current;
      const pending = projectCatalog.activeProjectId
        ? geometryPersistence.hasPendingFor(currentElements, projectCatalog.activeProjectId)
        : currentElements.length > 0;
      if (pending || comparisonHasUnsavedRef.current) {
        setProjectActionError("Hay cambios locales en las áreas o la comparación. Guárdalos, consérvalos como copia temporal o descártalos explícitamente antes de sustituir el espacio de trabajo.");
        return false;
      }
    }
    if (!geometryPersistence.beginWorkspaceTransition()) {
      setProjectActionError("Espera a que terminen las operaciones GIS antes de cambiar de proyecto.");
      return false;
    }

    const previousProjectId = projectCatalog.activeProjectId;
    projectReadControllerRef.current?.abort();
    const controller = new AbortController();
    projectReadControllerRef.current = controller;
    const requestId = ++projectReadGenerationRef.current;
    setProjectActionError(null);

    if (targetId === null) {
      drawingTools.cancelDrawing();
      if (!geometryPersistence.detachAll()) {
        geometryPersistence.cancelWorkspaceTransition();
        setProjectActionError("Espera a que terminen las operaciones GIS antes de continuar en modo temporal.");
        return false;
      }
      projectCatalog.setActiveProjectId(null);
      setProjectActionError(null);
      setMissingSavedProject(false);
      resetProjectLocalViews();
      return true;
    }

    projectLoadBusyRef.current = true;
    setProjectLoadBusy(true);
    try {
      const loaded = await loadProject(targetId, controller.signal);
      if (controller.signal.aborted || requestId !== projectReadGenerationRef.current) return false;
      const unsupported = loaded.geometries.find((item) => !isGeometryRepresentableInWebMercator(item.geometry));
      if (unsupported) throw new Error(`«${unsupported.name}» queda fuera de los límites de latitud que representa el mapa. No se cargó ni modificó el proyecto.`);
      if (restore && drawingElementsRef.current.length > 0) {
        geometryPersistence.cancelWorkspaceTransition();
        setProjectActionError("Se conservó tu dibujo en exploración temporal. El último proyecto no se abrió automáticamente; selecciónalo cuando quieras reemplazar el contenido del mapa.");
        return false;
      }
      if (controller.signal.aborted || requestId !== projectReadGenerationRef.current) return false;
      if (!geometryPersistence.activateWorkspace(targetId)) throw new Error("No se pudo confirmar el cambio de espacio de trabajo.");
      drawingTools.cancelDrawing();
      const localRefs = drawingTools.replaceElementsFromGeoJSON(loaded.geometries.map((item) => ({ name: item.name, geometry: item.geometry })));
      geometryPersistence.bindLoaded(targetId, localRefs, loaded.geometries);
      projectCatalog.setActiveProjectId(targetId);
      setMissingSavedProject(false);
      setProjectActionError(null);
      resetProjectLocalViews();
      return true;
    } catch (error) {
      if (!controller.signal.aborted && requestId === projectReadGenerationRef.current) {
        geometryPersistence.activateWorkspace(previousProjectId);
        geometryPersistence.cancelWorkspaceTransition();
        setProjectActionError(error instanceof Error ? error.message : "No se pudo recuperar el proyecto completo.");
      }
      return false;
    } finally {
      if (requestId === projectReadGenerationRef.current) {
        projectLoadBusyRef.current = false;
        setProjectLoadBusy(false);
      }
    }
  }, [drawingTools.cancelDrawing, drawingTools.replaceElementsFromGeoJSON, geometryPersistence.activateWorkspace, geometryPersistence.beginWorkspaceTransition, geometryPersistence.bindLoaded, geometryPersistence.cancelWorkspaceTransition, geometryPersistence.detachAll, geometryPersistence.hasInFlightOperations, geometryPersistence.hasPendingFor, projectCatalog.activeProjectId, projectCatalog.setActiveProjectId, resetProjectLocalViews]);

  const requestProjectSelection = (targetId: string | null, reload = false) => {
    if (projectCatalog.activeProjectId === targetId && !missingSavedProject && !reload) return;
    if (drawingTools.drawingInProgress) {
      setProjectManagerOpen(true);
      setProjectActionError("Termina o cancela el trazado antes de cambiar de proyecto.");
      return;
    }
    if (projectLoadBusyRef.current || geometryPersistence.hasInFlightOperations || comparisonWriteBusyRef.current) {
      setProjectActionError("Espera a que terminen las operaciones GIS antes de cambiar de proyecto.");
      return;
    }
    if (projectCatalog.activeProjectId || drawingElementsRef.current.length > 0) {
      setProjectActionError(null);
      updateProjectSwitchRequest({ id: targetId, reload, requestId: ++projectSwitchRequestSequenceRef.current });
    } else {
      void performProjectSelection(targetId, { reload });
    }
  };

  const saveAndContinueProjectSwitch = async () => {
    const request = projectSwitchRequestRef.current;
    if (!request || projectSwitchSavingRef.current || projectLoadBusyRef.current || geometryPersistence.hasInFlightOperations || comparisonWriteBusyRef.current) return;
    const destination = request.id;
    const source = projectCatalog.activeProjectId ?? destination;
    if (!source) return;
    const workspace = geometryPersistence.captureWorkspace();
    const candidateIds = drawingElementsRef.current
      .filter((element) => projectCatalog.activeProjectId
        ? geometryPersistence.viewFor(element, projectCatalog.activeProjectId).dirty
        : geometryPersistence.viewFor(element, source).dirty)
      .map((element) => element.id);
    projectSwitchSavingRef.current = true;
    setProjectSwitchSaving(true);
    setProjectActionError(null);
    try {
      const saveResult = await savePendingSequentially(
        candidateIds,
        (id) => drawingElementsRef.current.find((item) => item.id === id) ?? null,
        (element) => geometryPersistence.saveElement(element, source),
        () => projectSwitchRequestRef.current === request && geometryPersistence.isWorkspaceCurrent(workspace),
      );
      if (saveResult.stale) return;
      if (saveResult.failedId) {
        const failedElement = drawingElementsRef.current.find((item) => item.id === saveResult.failedId);
        const partial = saveResult.completedIds.length ? ` Se confirmaron ${saveResult.completedIds.length} guardado(s); puedes reintentar solo los pendientes.` : "";
        throw new Error(`No se pudo confirmar el guardado de «${failedElement?.name ?? "un elemento"}». Resuelve el conflicto o el resultado incierto antes de volver a intentarlo.${partial}`);
      }
      if (projectSwitchRequestRef.current !== request || !geometryPersistence.isWorkspaceCurrent(workspace)) return;
      const remaining = drawingElementsRef.current.filter((element) => geometryPersistence.viewFor(element, source).dirty);
      if (remaining.length > 0) {
        throw new Error(`El mapa cambió durante el guardado. Revisa ${remaining.length} elemento(s) pendiente(s) y vuelve a guardar antes de cambiar de proyecto.`);
      }
      if (comparisonHasUnsavedRef.current) {
        const savedComparison = comparisonSaveActionRef.current ? await comparisonSaveActionRef.current() : false;
        if (!savedComparison) {
          throw new Error("Las áreas se guardaron, pero la comparación no se confirmó. Revisa la previsualización y guarda la matriz antes de cambiar de proyecto.");
        }
        setComparisonUnsavedState(false);
        setComparisonWriteBusyState(false);
      }
      const complete = await performProjectSelection(destination, { reload: request.reload });
      if (complete && projectSwitchRequestRef.current === request) updateProjectSwitchRequest(null);
    } catch (error) {
      if (projectSwitchRequestRef.current === request) {
        setProjectActionError(error instanceof Error ? error.message : "No se pudieron guardar los cambios del espacio de trabajo.");
      }
    } finally {
      projectSwitchSavingRef.current = false;
      setProjectSwitchSaving(false);
    }
  };

  const continueProjectSwitchTemporarily = () => {
    const request = projectSwitchRequestRef.current;
    if (!request || request.id !== null || projectSwitchSavingRef.current || projectLoadBusyRef.current || comparisonWriteBusyRef.current) return;
    void performProjectSelection(null, { preserveAsTemporary: true }).then((complete) => {
      if (complete && projectSwitchRequestRef.current === request) updateProjectSwitchRequest(null);
    });
  };

  const discardAndContinueProjectSwitch = () => {
    const request = projectSwitchRequestRef.current;
    if (!request || projectSwitchSavingRef.current || projectLoadBusyRef.current || geometryPersistence.hasInFlightOperations || comparisonWriteBusyRef.current) return;
    const target = request.id;
    if (target === null) {
      projectReadControllerRef.current?.abort();
      projectReadGenerationRef.current += 1;
      if (!geometryPersistence.detachAll()) return;
      drawingTools.clearWorkspace();
      projectCatalog.setActiveProjectId(null);
      setMissingSavedProject(false);
      resetProjectLocalViews();
      setProjectActionError(null);
      updateProjectSwitchRequest(null);
      return;
    }
    void performProjectSelection(target, { reload: request.reload, allowDiscard: true }).then((complete) => {
      if (complete && projectSwitchRequestRef.current === request) updateProjectSwitchRequest(null);
    });
  };

  const cancelProjectSwitch = () => {
    if (projectSwitchSavingRef.current || projectLoadBusyRef.current || geometryPersistence.hasInFlightOperations || comparisonWriteBusyRef.current) return;
    updateProjectSwitchRequest(null);
    setProjectActionError(null);
  };

  useEffect(() => () => projectReadControllerRef.current?.abort(), []);

  useEffect(() => {
    const hasUnsaved = projectCatalog.activeProjectId
      ? geometryPersistence.hasPendingFor(drawingTools.elements, projectCatalog.activeProjectId)
      : drawingTools.elements.length > 0;
    if ((!hasUnsaved && !comparisonHasUnsaved) || integrationLeavingRef.current) return;
    const warn = (event: BeforeUnloadEvent) => {
      if (integrationLeavingRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [comparisonHasUnsaved, drawingTools.elements, geometryPersistence.hasPendingFor, projectCatalog.activeProjectId]);

  const createProjectFromManager = async (name: string, description: string): Promise<GISProject> => {
    const project = await projectCatalog.create({ name, description: description || null });
    if (!project) throw new Error(projectCatalog.createError ?? "No se pudo crear el proyecto.");
    return project;
  };

  const handleDeleteProject = async (project: GISProject) => {
    const isActive = project.id === projectCatalog.activeProjectId;
    if (isActive) {
      if (drawingTools.elements.length > 0 || drawingTools.drawingInProgress || drawingTools.activeTool !== "navigate") {
        throw new PersistenceApiError("El proyecto activo solo puede eliminarse con el mapa vacío y sin un trazado activo.", { status: 409 });
      }
      if (geometryPersistence.hasInFlightOperations || projectLoadBusyRef.current || !geometryPersistence.beginWorkspaceTransition()) {
        throw new PersistenceApiError("Espera a que terminen las operaciones del espacio de trabajo antes de eliminarlo.", { status: 409 });
      }
      projectLoadBusyRef.current = true;
      setProjectLoadBusy(true);
    }
    try {
      await projectCatalog.remove(project.id, project.version);
      if (isActive) {
        projectReadControllerRef.current?.abort();
        projectReadGenerationRef.current += 1;
        geometryPersistence.detachAll();
        drawingTools.clearWorkspace();
        projectCatalog.setActiveProjectId(null);
        setMissingSavedProject(false);
        resetProjectLocalViews();
      }
    } catch (error) {
      if (isActive) geometryPersistence.cancelWorkspaceTransition();
      throw error;
    } finally {
      if (isActive) {
        projectLoadBusyRef.current = false;
        setProjectLoadBusy(false);
      }
    }
  };

  const handleProjectMissing = (id: string) => {
    projectCatalog.forget(id);
    if (id !== projectCatalog.activeProjectId) return;
    if (!geometryPersistence.beginWorkspaceTransition()) {
      setMissingSavedProject(true);
      setProjectActionError("El proyecto ya no existe en el servidor; espera a que terminen las operaciones para conservar el mapa como temporal.");
      return;
    }
    geometryPersistence.detachAll();
    projectCatalog.setActiveProjectId(null);
    setMissingSavedProject(true);
    setProjectActionError("El proyecto guardado ya no existe. Se conservaron las geometrías abiertas como copias temporales.");
  };

  const deleteElementWithPersistence = async (element: DrawnElement, alreadyConfirmed = false) => {
    const current = drawingElementsRef.current.find((candidate) => candidate.id === element.id);
    if (!current) return false;
    if (!alreadyConfirmed) {
      const state = geometryPersistence.viewFor(current, projectCatalog.activeProjectId);
      const location = state.label === "Guardado" ? " del proyecto y del mapa" : " del mapa";
      if (!await requestConfirmation(`Se eliminará «${current.name}»${location}. Esta acción no se puede deshacer.`, { title: "Eliminar geometría", confirmLabel: "Eliminar", danger: true })) return false;
    }
    if (geometryPersistence.viewFor(current, projectCatalog.activeProjectId).busy) return false;
    return geometryPersistence.deleteElement(current, projectCatalog.activeProjectId, () => drawingTools.deleteElement(current.id));
  };

  const handleDeleteElement = (id: string) => {
    const element = drawingTools.elements.find((candidate) => candidate.id === id);
    if (element) void deleteElementWithPersistence(element);
  };

  const handleDeleteSelected = async () => {
    const selectedIds = [...drawingTools.selectedIds];
    const selected = drawingElementsRef.current.filter((element) => selectedIds.includes(element.id));
    if (selected.length === 0 || selected.some((element) => geometryPersistence.viewFor(element, projectCatalog.activeProjectId).busy)) return;
    if (!await requestConfirmation(`Se eliminarán ${selected.length === 1 ? `«${selected[0].name}»` : `${selected.length} elementos seleccionados`}. Los elementos guardados se quitarán del proyecto tras la confirmación del servidor.`, { title: "Eliminar geometrías", confirmLabel: "Eliminar", danger: true })) return;
    const workspace = geometryPersistence.captureWorkspace();
    void (async () => {
      for (const selectedElement of selected) {
        if (!geometryPersistence.isWorkspaceCurrent(workspace)) break;
        const current = drawingElementsRef.current.find((element) => element.id === selectedElement.id);
        if (current) await deleteElementWithPersistence(current, true);
      }
    })();
  };

  const persistenceActionsFor = (element: DrawnElement, compact = false) => (
    <GeometryPersistenceActions
      state={geometryPersistence.viewFor(element, projectCatalog.activeProjectId)}
      persistent={Boolean(projectCatalog.activeProjectId)}
      compact={compact}
      onSave={() => { void geometryPersistence.saveElement(element, projectCatalog.activeProjectId); }}
      onReconcile={() => { void geometryPersistence.reconcile(element, projectCatalog.activeProjectId, () => drawingTools.deleteElement(element.id)); }}
      onUseRemote={() => geometryPersistence.useRemoteVersion(element.id, drawingTools.replaceElementFromGeoJSON, drawingTools.renameElement)}
      onKeepLocal={() => { void geometryPersistence.keepLocalAndReapply(element, projectCatalog.activeProjectId); }}
      onSaveAsNew={() => {
        void requestConfirmation("El registro remoto anterior ya no existe. Se creará un nuevo registro para esta geometría.", { title: "Guardar como nuevo", confirmLabel: "Crear registro" }).then((confirmed) => {
          if (confirmed) void geometryPersistence.saveElement(element, projectCatalog.activeProjectId, true);
        });
      }}
      onRetryUncertain={() => {
        void requestConfirmation("El servidor pudo haber creado ya esta geometría. Repetir el envío puede generar un duplicado.", { title: "Reintentar guardado", confirmLabel: "Reintentar" }).then((confirmed) => {
          if (confirmed) void geometryPersistence.saveElement(element, projectCatalog.activeProjectId, true);
        });
      }}
      onRetryDelete={() => { void deleteElementWithPersistence(element); }}
      onConfirmRemoteDelete={() => {
        void requestConfirmation(`«${element.name}» cambió en otro cliente. Se eliminará su versión actual del servidor.`, { title: "Eliminar versión del servidor", confirmLabel: "Eliminar", danger: true }).then((confirmed) => {
          if (confirmed) void geometryPersistence.deleteRemoteVersion(element, projectCatalog.activeProjectId, () => drawingTools.deleteElement(element.id));
        });
      }}
      onAssociateCandidate={(candidate) => { void geometryPersistence.associateCandidate(element, projectCatalog.activeProjectId, candidate); }}
      onRemoveLocal={() => geometryPersistence.removeMissingLocal(element.id, () => drawingTools.deleteElement(element.id))}
    />
  );

  const handleStageContextMenu = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (!(event.target instanceof HTMLElement) || !event.target.closest(".map-canvas")) return;
    if (geometrySplit.isDrawing) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const stage = event.currentTarget.getBoundingClientRect();
    const opened = drawingTools.openTraceContextMenu({
      x: event.clientX - stage.left,
      y: event.clientY - stage.top,
    });
    if (opened) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, [drawingTools.openTraceContextMenu, geometrySplit.isDrawing]);

  const handleTraceClickCapture = useCallback((event: ReactMouseEvent<HTMLElement>) => {
    if (isolatedTerrainTarget) return;
    if (drawingTools.traceContextMenu && !(event.target instanceof HTMLElement && event.target.closest(".trace-context-menu"))) {
      drawingTools.continueTrace();
    }
  }, [drawingTools.continueTrace, drawingTools.traceContextMenu, isolatedTerrainTarget]);

  useEffect(() => {
    if (!drawingTools.traceContextMenu) return;
    traceMenuRef.current?.querySelector<HTMLElement>("[role='menuitem']:not([disabled])")?.focus();
  }, [drawingTools.traceContextMenu]);

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      if (isolatedTerrainTarget || dssIssueTerrainTarget) return;
      if (viewMode === "3d") return;
      if (event.defaultPrevented || event.altKey) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        target.closest("input, textarea, select, [contenteditable='true'], [role='textbox']")
      ) return;

      if (geometrySplit.isOpen && (event.key === "Delete" || event.key === "Del")) return;

      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
        if (geometrySplit.isDrawing && geometrySplit.canUndoVertex) {
          event.preventDefault();
          geometrySplit.undoLastVertex();
          return;
        }
        if (!drawingTools.canUndoVertex) return;
        event.preventDefault();
        drawingTools.undoLastVertex();
        return;
      }

      if (event.ctrlKey || event.metaKey) return;
      if (event.key === "Enter" && target instanceof HTMLElement && target.closest(".trace-context-menu")) return;

      if (event.key === "Escape" && geometrySplit.isDrawing) {
        event.preventDefault();
        geometrySplit.cancelDrawing();
      } else if (event.key === "Enter" && geometrySplit.isDrawing && geometrySplit.canFinish) {
        event.preventDefault();
        geometrySplit.finishDrawing();
      } else if (event.key === "Escape" && drawingTools.activeTool !== "navigate") {
        event.preventDefault();
        drawingTools.cancelDrawing();
      } else if (event.key === "Enter" && drawingTools.canFinishTrace) {
        event.preventDefault();
        drawingTools.finishTrace();
      } else if (!dssIssueId
        && drawingTools.activeTool !== "measure-distance"
        && drawingTools.activeTool !== "measure-area"
        && (event.key === "Delete" || event.key === "Del")
        && drawingTools.selectedIds.length > 0) {
        event.preventDefault();
        handleDeleteSelected();
      }
    };

    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [
    drawingTools.activeTool,
    drawingTools.canFinishTrace,
    drawingTools.canUndoVertex,
    drawingTools.cancelDrawing,
    handleDeleteSelected,
    drawingTools.finishTrace,
    drawingTools.undoLastVertex,
    geometrySplit.cancelDrawing,
    geometrySplit.canFinish,
    geometrySplit.canUndoVertex,
    geometrySplit.finishDrawing,
    geometrySplit.isDrawing,
    geometrySplit.isOpen,
    geometrySplit.undoLastVertex,
    drawingTools.selectedIds.length,
    dssIssueId,
    dssIssueTerrainTarget,
    isolatedTerrainTarget,
    viewMode,
  ]);

  const returnFromIssuePreparation = async (id: string) => {
    setIssueReturnError(null);
    if (!dssReturnUrl) {
      setIssueReturnError("La dirección del DSS no está configurada.");
      return;
    }
    if (projectLoadBusy || projectSwitchSaving || comparisonWriteBusy || geometryPersistence.hasInFlightOperations) {
      setIssueReturnError("Espera a que terminen las operaciones GIS antes de salir.");
      return;
    }
    if (drawingTools.drawingInProgress || comparisonHasUnsaved || (projectCatalog.activeProjectId
        && geometryPersistence.hasPendingFor(drawingTools.elements, projectCatalog.activeProjectId))) {
      setIssueSelectorOpen(false);
      setProjectManagerOpen(false);
      const confirmed = await requestConfirmation("Hay cambios GIS pendientes en el proyecto activo.", {
        title: "Salir del proyecto", confirmLabel: "Salir sin guardar",
      });
      if (!confirmed) {
        setIssueSelectorOpen(true);
        return;
      }
    }
    const destination = new URL(dssReturnUrl);
    destination.searchParams.set("draft", id);
    integrationLeavingRef.current = true;
    window.location.assign(destination);
  };

  const openManagedIssue = async (id: string, issueStatus: "active" | "finished") => {
    if (!/^[a-f0-9]{24}$/i.test(id)) return;
    if (projectLoadBusy || projectSwitchSaving || comparisonWriteBusy || geometryPersistence.hasInFlightOperations) {
      setProjectActionError("Espera a que terminen las operaciones GIS antes de cambiar de espacio.");
      return;
    }
    const projectId = projectCatalog.activeProjectId;
    if (projectId && (drawingTools.drawingInProgress || comparisonHasUnsaved
      || geometryPersistence.hasPendingFor(drawingTools.elements, projectId))) {
      setProjectManagerOpen(false);
      const confirmed = await requestConfirmation("Hay cambios GIS pendientes en el proyecto activo.", {
        title: "Salir del proyecto", confirmLabel: "Salir sin guardar",
      });
      if (!confirmed) { setProjectManagerOpen(true); return; }
    }
    const destination = new URL(APP_BASE_PATH, window.location.origin);
    destination.searchParams.set("dss_issue_id", id);
    destination.searchParams.set("dss_return_view", issueStatus);
    integrationLeavingRef.current = true;
    window.location.assign(destination);
  };

  const projectRequired = !dssIssueId && !projectCatalog.activeProjectId;
  const activeProjectName = projectCatalog.projects.find((project) => project.id === projectCatalog.activeProjectId)?.name;
  const activeWorkspaceName = activeProjectName ?? issueAlternatives.context?.issue.name;

  return (
      <div className="app-shell" data-theme={theme} onClickCapture={handleTraceClickCapture}>
      <header className={`app-header flex items-center justify-between${dssIssueId ? " app-header--issue-view" : ""}`}>
        <div className="brand-lockup flex items-center gap-3">
          <div className="brand-mark" aria-hidden="true">
            <Map size={20} strokeWidth={1.8} />
          </div>
          <div className="brand-name">
            <span>Crete Valley GIS</span>
            {activeWorkspaceName && <span className="brand-workspace" title={activeWorkspaceName}>{activeWorkspaceName}</span>}
          </div>
        </div>

        <PlaceSearchControl onSelect={navigateToSearchSelection} />

        <div className="header-actions flex items-center gap-2">
          {dssIssueId && <Button variant="ghost" size="small" onClick={returnFromIssueView} aria-label="Volver al DSS" title="Volver al DSS">
            <CornerUpLeft size={15} aria-hidden="true" /> <span className="header-return-label">Volver al DSS</span>
          </Button>}
          <div className="map-mode-switch" role="group" aria-label="Modo de visualización">
            <Button
              variant="ghost"
              size="small"
              className={viewMode === "2d" ? "map-mode-switch__active" : undefined}
              aria-pressed={viewMode === "2d"}
              onClick={() => changeViewMode("2d")}
            >2D</Button>
            <Button
              variant="ghost"
              size="small"
              className={viewMode === "3d" ? "map-mode-switch__active" : undefined}
              aria-pressed={viewMode === "3d"}
              onClick={() => changeViewMode("3d")}
            >3D</Button>
          </div>
          <Button
            variant="ghost"
            size="small"
            className="layers-button"
            aria-expanded={panelOpen}
            aria-controls="layer-panel"
            onClick={() => {
              if (panelOpen) {
                geometryBuffer.clearPreview();
                closeLayerPanel();
              } else {
                setPanelOpen(true);
              }
            }}
          >
            {panelOpen ? <PanelLeftClose size={17} /> : <Layers size={17} />}
            <span>Capas</span>
          </Button>
          <span className="header-separator" aria-hidden="true" />
          <Button
            variant="ghost"
            size="icon"
            aria-label={theme === "light" ? "Activar modo oscuro" : "Activar modo claro"}
            aria-pressed={theme === "dark"}
            title={theme === "light" ? "Modo oscuro" : "Modo claro"}
            onClick={changeTheme}
          >
            {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
          </Button>
          <details className="gis-account-menu" onKeyDown={(event) => {
            if (event.key === "Escape" && event.currentTarget.open) {
              event.stopPropagation();
              event.currentTarget.open = false;
              event.currentTarget.querySelector("summary")?.focus();
            }
          }}>
            <summary aria-label={`Cuenta de ${sessionUser.email}`} title="Cuenta">
              <UserRound size={18} aria-hidden="true" />
            </summary>
            <div className="gis-account-menu__panel" role="menu">
              <span className="gis-account-menu__identity" title={sessionUser.email}>{sessionUser.email}</span>
              {dssIssueId ? <a role="menuitem" href="/">Gestionar proyectos</a> : <button role="menuitem" type="button" onClick={(event) => {
                const menu = event.currentTarget.closest("details");
                if (menu) menu.open = false;
                setProjectManagerOpen(true);
                void projectCatalog.refresh();
              }}>Gestionar proyectos</button>}
              {!dssIssueId && <button role="menuitem" type="button" onClick={(event) => {
                const menu = event.currentTarget.closest("details");
                if (menu) menu.open = false;
                setIssueSelectorOpen(true);
              }}>{draftId ? "Continuar creación del Issue" : "Crear Issue"}</button>}
              {dssIntegrationState
                ? <button role="menuitem" type="button" onClick={() => { void returnToDssWithoutImport(); }}>Volver al DSS sin importar</button>
                : dssIssueId
                  ? <button role="menuitem" type="button" onClick={returnFromIssueView}>Ir al DSS</button>
                  : dssDashboardUrl && <a role="menuitem" href={sharedDraftReturnUrl?.toString() ?? dssDashboardUrl}>{draftId ? "Continuar en DSS" : "Ir al DSS"}</a>}
              <button role="menuitem" type="button" onClick={() => { void logoutDssSession(); }}>Cerrar sesión</button>
            </div>
          </details>
        </div>
      </header>

      <main
        inert={projectRequired}
        className={`workspace ${panelOpen ? "workspace--panel-open" : "workspace--panel-closed"}`}
        style={panelOpen ? { gridTemplateColumns: `${panelWidth}px minmax(0, 1fr)` } : undefined}
      >
        {panelOpen && !geometryWorkflowInSidebar && (
          <button
            type="button"
            className="panel-scrim"
            aria-label="Cerrar panel de capas"
            onClick={closeLayerPanel}
          />
        )}
        <aside
          className="layer-panel"
          id="layer-panel"
          aria-label="Panel de capas"
          hidden={!panelOpen}
        >
          <div className="panel-heading">
            <div>
              <p className="eyebrow">CONTENIDO DEL MAPA</p>
              <h1>{panelTab === "areas" ? (dssIssueId ? "Alternativas" : "Áreas") : dssIssueId ? "Capas actuales" : "Capas"}</h1>
              {dssIssueId && panelTab === "layers" && <InfoTooltip label="Procedencia de las capas">La cartografía y el relieve del visor general corresponden a las fuentes actuales.</InfoTooltip>}
            </div>
            <Button
              variant="ghost"
              size="icon"
              className="panel-close"
              aria-label="Cerrar panel de capas"
              onClick={closeLayerPanel}
            >
              <X size={17} />
            </Button>
          </div>
          <div className="panel-tabs" role="tablist" aria-label="Contenido del panel">
            {([
              ["layers", "Capas"],
              ["areas", dssIssueId ? ("Alternativas" + (issueAlternatives.alternatives.length ? " · " + issueAlternatives.alternatives.length : "")) : "Áreas"],
            ] as const).map(([tab, label]) => (
              <button
                key={tab}
                id={`panel-tab-${tab}`}
                type="button"
                role="tab"
                aria-selected={panelTab === tab}
                aria-controls="panel-tab-content"
                tabIndex={panelTab === tab ? 0 : -1}
                onClick={() => {
                  if (tab !== "areas") {
                    closeGeometryWorkflow();
                  }
                  setPanelTab(tab);
                  if (tab === "areas") setAreaPanelView("list");
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="panel-content" id="panel-tab-content" role="tabpanel" aria-labelledby={`panel-tab-${panelTab}`}>
          {panelTab === "layers" && <>
            {viewMode === "3d" && <div className="terrain-3d-panel-note" role="note">
              <Mountain size={18} aria-hidden="true" />
              <strong>Exploración 3D</strong>
              <span>El mapa 3D conserva sus estilos y comparte las capas de imagen.</span>
            </div>}
          <CartographicLayerPanel
            mode={viewMode}
            loadingLayers={loadingLayers}
            baseMap={baseMap}
            openFreeMapStatus={openFreeMapStatus}
            qgisUnavailable={qgisStatus === "error"}
            baseMapNotice={baseMapNotice}
            onBaseMapChange={changeBaseMap}
            overlayVisibility={overlayVisibility}
            overlayAvailability={overlayAvailability}
            overlayOpacities={overlayOpacities}
            onOverlayVisibilityChange={changeOverlayVisibility}
            onOverlayOpacityChange={changeOverlayOpacity}
            nasaVisible={satelliteImageryVisible}
            nasaProduct={satelliteImagerySourceId}
            nasaOpacity={satelliteImageryOpacity}
            nasaStatus={effectiveSatelliteImageryStatus}
            nasaDates={nasaDateAvailability.dates}
            nasaDateLoading={nasaDateAvailability.loading}
            nasaDateError={nasaDateAvailability.error}
            nasaDateCatalogEmpty={nasaDateAvailability.catalogEmpty}
            requestedNasaDate={requestedObservationDate}
            effectiveNasaDate={effectiveObservationDate}
            nasaDateIsAvailable={effectiveObservationDateAvailable}
            nasaDateErrorMessage={satelliteObservationDateError}
            nasaDateNotice={satelliteObservationDateNotice}
            onNasaVisibleChange={changeSatelliteImageryVisible}
            onNasaProductChange={(id) => changeSatelliteImagerySource(id)}
            onNasaDateChange={changeObservationDate}
            onNasaDateStep={stepNasaDate}
            onNasaRetry={retrySatelliteImagery}
            onNasaOpacityChange={changeSatelliteImageryOpacity}
            highResolutionVisible={highResolutionImageryVisible}
            highResolutionMode={highResolutionImageryMode}
            highResolutionSource={highResolutionImagerySource}
            highResolutionDisplayedSource={highResolutionImageryDisplayedSource}
            highResolutionOpacity={highResolutionImageryOpacity}
            highResolutionStatus={highResolutionImageryStatus}
            onHighResolutionVisibleChange={changeHighResolutionImageryVisible}
            onHighResolutionModeChange={changeHighResolutionImageryMode}
            onHighResolutionOpacityChange={changeHighResolutionImageryOpacity}
            topographicVisibility={topographicVisibility}
            topographicOpacities={topographicOpacities}
            onTopographicVisibilityChange={changeTopographicVisibility}
            onTopographicOpacityChange={changeTopographicOpacity}
            elevationMode={explorationElevationMode}
            elevationScale={explorationElevationScale}
            terrainStatus={explorationTerrainStatus}
            zoom={mapZoom}
            onElevationModeChange={changeExplorationElevationMode}
            onRefreshElevationScale={() => setExplorationElevationScaleRefresh((revision) => revision + 1)}
            layerOrder={cartographicLayerOrder}
            onMoveLayer={moveCartographicLayer}
            onReorderLayer={reorderCartographicLayer}
            contoursVisible={contoursVisible}
            onContoursVisibleChange={setContoursVisible}
            contourInterval={contourInterval}
            onContourIntervalChange={setContourInterval}
            contourOpacity={contourOpacity}
            onContourOpacityChange={setContourOpacity}
            contourMajorLines={contourMajorLines}
            onContourMajorLinesChange={setContourMajorLines}
            contourLabels={contourLabels}
            onContourLabelsChange={setContourLabels}
            contourLineWidth={contourLineWidth}
            onContourLineWidthChange={setContourLineWidth}
            contourLineColor={contourLineColor}
            onContourLineColorChange={setContourLineColor}
            contourStatus={contourStatus}
            contourResolution={contourResolution}
            solarCatalog={solarCatalog}
            solarSource={solarPreferences.source}
            solarPlane={solarPreferences.plane}
            solarVisible={solarPreferences.visible}
            solarOpacity={solarPreferences.opacity}
            solarSelectedProduct={selectedSolarProduct}
            solarWmsStatus={solarWmsStatus}
            onSolarVisibleChange={(visible) => changeSolarPreference("visible", visible)}
            onSolarSourceChange={(source) => changeSolarPreference("source", source)}
            onSolarPlaneChange={(plane) => changeSolarPreference("plane", plane)}
            onSolarOpacityChange={(opacity) => changeSolarPreference("opacity", opacity)}
            onSolarRetry={() => setSolarWmsRetryRevision((revision) => revision + 1)}
          />
          </>}

          {panelTab === "areas" && dssIssueId && <DssIssueAlternativesPanel
            issueId={dssIssueId}
            issueName={issueAlternatives.context?.issue.name ?? null}
            alternatives={issueAlternatives.alternatives}
            criteria={issueAlternatives.criteria}
            decisionResult={issueAlternatives.context?.decisionResult}
            status={issueAlternatives.status}
            error={issueAlternatives.error}
            selectedId={issueAlternatives.selectedId}
            visibleIds={issueAlternatives.visibleIds}
            onSelect={issueAlternatives.select}
            onToggleVisibility={issueAlternatives.toggleVisibility}
            onFocus={(id) => issueAlternatives.focus(id, mapRef.current)}
            onRetry={issueAlternatives.load}
            onOpenModel={setDssIssueTerrainTarget}
            onRegisterModelNavigation={(navigate) => { dssIssueModelNavigatorRef.current = navigate; }}
          />}
          {panelTab === "areas" && !dssIssueId && (areaPanelView === "list" || !selectedElement ? <>
            {!geometryWorkflowInSidebar && <>
              {workspaceFitMessage && <p role="status">{workspaceFitMessage}</p>}
              <DrawnElementsList
              elements={drawingTools.elements}
              selectedIds={drawingTools.selectedIds}
              focusedElementId={drawingTools.focusedElementInfo?.id ?? null}
              previewsAvailable={viewMode === "2d"}
              onFitElements={fitWorkspaceGeometries}
              onEditGeometry={editElementGeometry}
              onToggleSelection={drawingTools.setElementSelected}
              onClearSelection={drawingTools.clearSelection}
              activeProjectId={projectCatalog.activeProjectId}
              persistenceFor={(element) => geometryPersistence.viewFor(element, projectCatalog.activeProjectId)}
              onFocus={openAreaDetails}
              onRename={drawingTools.renameElement}
              onDelete={handleDeleteElement}
              onCompare={openAreaComparison}
              onGeometryOperations={openGeometryOperations}
              onSave={(element) => { void geometryPersistence.saveElement(element, projectCatalog.activeProjectId); }}
              onReconcile={(element) => { void geometryPersistence.reconcile(element, projectCatalog.activeProjectId, () => drawingTools.deleteElement(element.id)); }}
              onUseRemote={(element) => geometryPersistence.useRemoteVersion(element.id, drawingTools.replaceElementFromGeoJSON, drawingTools.renameElement)}
              onKeepLocal={(element) => { void geometryPersistence.keepLocalAndReapply(element, projectCatalog.activeProjectId); }}
              onSaveAsNew={(element) => {
                void requestConfirmation("El registro remoto anterior ya no existe. Se creará un nuevo registro para esta geometría.", { title: "Guardar como nuevo", confirmLabel: "Crear registro" }).then((confirmed) => {
                  if (confirmed) void geometryPersistence.saveElement(element, projectCatalog.activeProjectId, true);
                });
              }}
              onRetryUncertain={(element) => {
                void requestConfirmation("El servidor pudo haber creado ya esta geometría. Repetir el envío puede generar un duplicado.", { title: "Reintentar guardado", confirmLabel: "Reintentar" }).then((confirmed) => {
                  if (confirmed) void geometryPersistence.saveElement(element, projectCatalog.activeProjectId, true);
                });
              }}
              onRetryDelete={(element) => { void deleteElementWithPersistence(element); }}
              onConfirmRemoteDelete={(element) => {
                void requestConfirmation(`«${element.name}» cambió en otro cliente. Se eliminará su versión actual del servidor.`, { title: "Eliminar versión del servidor", confirmLabel: "Eliminar", danger: true }).then((confirmed) => {
                  if (confirmed) void geometryPersistence.deleteRemoteVersion(element, projectCatalog.activeProjectId, () => drawingTools.deleteElement(element.id));
                });
              }}
              onAssociateCandidate={(element, candidate) => { void geometryPersistence.associateCandidate(element, projectCatalog.activeProjectId, candidate); }}
              onRemoveLocal={(element) => geometryPersistence.removeMissingLocal(element.id, () => drawingTools.deleteElement(element.id))}
              />
            </>}
            {geometryOperationsOpen && (geometrySplit.isOpen ? (
              <GeometrySplitPanel
                elements={drawingTools.elements}
                split={geometrySplit}
                onConfirm={confirmGeometrySplit}
                onClose={() => {
                  closeGeometryWorkflow();
                }}
                onCenterResult={centerGeometrySplitPreview}
              />
            ) : (
              <GeometryOperationsPanel
                areas={drawingTools.elements}
                initialSelectionIds={geometryOperationInitialSelection}
                contextKey={geometryOperationContextKey}
                preview={geometryOperations.preview}
                onGeneratePreview={generateGeometryOperationPreview}
                onCenterResult={centerGeometryOperationPreview}
                onConfirm={confirmGeometryOperation}
                onClearPreview={geometryOperations.clearPreview}
                onSpatialReviewChange={setGeometryOperationsSpatialReview}
                bufferState={geometryBuffer.bufferState?.contextKey === geometryBufferContextKey ? geometryBuffer.bufferState : null}
                bufferContextKey={geometryBufferContextKey}
                onGenerateBuffer={(source, direction, distanceMeters) => {
                  const geometry = source.geoJsonPoint ?? source.geoJsonLineString ?? source.geoJsonGeometry;
                  if (!geometry) return;
                  void geometryBuffer.generatePreview(
                    source.id,
                    source.geometryRevision,
                    geometry,
                    direction,
                    distanceMeters,
                    geometryBufferContextKey,
                  );
                }}
                onConfirmBuffer={(source, name, direction, distanceMeters) => {
                  const geometry = source.geoJsonPoint ?? source.geoJsonLineString ?? source.geoJsonGeometry;
                  if (!geometry) return;
                  const identity: GeometryBufferIdentity = {
                    sourceId: source.id,
                    geometryRevision: source.geometryRevision,
                    inputGeometryType: geometry.type,
                    direction,
                    distanceMeters,
                    contextKey: geometryBufferContextKey,
                  };
                  const generatedSurface = geometryBuffer.getConfirmableSurfaceGeometry(identity);
                  if (!generatedSurface) return;
                  const id = drawingTools.addSurfaceGeometryFromGeoJSON(generatedSurface, name);
                  if (id) closeGeometryWorkflow();
                }}
                onCenterBufferResult={centerGeometryBufferPreview}
                onClearBufferPreview={geometryBuffer.clearPreview}
                onCancelBuffer={closeGeometryWorkflow}
                onOpenSplit={openGeometrySplit}
                canOpenSplit={viewMode === "2d" && !dssIssueId && !projectLoadBusy && !projectSwitchSaving
                  && !projectSwitchRequest && !isolatedTerrainTarget && !dssIssueTerrainTarget}
                onClose={() => {
                  closeGeometryWorkflow();
                }}
              />
            ))}
          </> : <GeometryDetails
            element={selectedElement}
            analysis={terrainAnalysis.analyses[selectedElement.id]}
            analysisHydration={terrainAnalysis.persistentHydration[selectedElement.id]}
            analysisPersistenceContext={selectedPersistentContext}
            analysisPersistenceHint={selectedPersistenceHint}
            solarCatalog={solarCatalog}
            solarIdentity={selectedSolarIdentity}
            solarGeometryChangesPending={Boolean(selectedPersistentIdentity?.geometryChangesPending)}
            solarGeometry={selectedSolarGeometry}
            solarAnalysis={solarAnalysis}
            solarPersistence={solarPersistence}
            solarPersistenceEligible={Boolean(selectedPersistentIdentity?.eligible && !selectedPersistentIdentity.geometryChangesPending)}
            solarPersistenceReason={selectedPersistentIdentity?.reason}
            isSolarIdentityCurrent={isSolarIdentityCurrent}
            solarEditable={!dssIssueId}
            surfaceAnalysisState={surfaceAnalysisCoordinator.state}
            surfaceAnalysisBusy={Boolean(surfaceAnalysisCoordinator.state
              && (surfaceAnalysisCoordinator.state.phase === "running" || surfaceAnalysisCoordinator.state.phase === "stopping"))}
            previewActionsAvailable={viewMode === "2d"}
            elevationProfile={elevationProfiles.profilesById[selectedElement.id]}
            batchBusy={terrainAnalysis.batchState?.phase === "running" || terrainAnalysis.batchState?.phase === "stopping"}
            onBackToList={() => {
              geometryBuffer.clearPreview();
              setAreaPanelView("list");
            }}
            onAnalyzeArea={() => {
              if (selectedElement.geometry.kind !== "Area" || !selectedTerrainGeometry) return;
              void terrainAnalysis.analyzeArea(
                selectedElement.id,
                selectedElement.name,
                selectedElement.geometryRevision,
                selectedTerrainGeometry,
                persistentExecutionForArea(selectedElement.id),
              );
            }}
            onAnalyzeSurface={() => { void runFullSurfaceAnalysis(); }}
            onSaveAndAnalyzeSurface={() => { void saveAndAnalyzeSelectedSurface(); }}
            saveBeforeAnalyze={saveBeforeAnalyzeSurface}
            onRecalculateSurface={() => { void runFullSurfaceAnalysis({ force: true }); }}
            onRetryFailedSurfaceAnalysis={() => { void runFullSurfaceAnalysis({ retryFailedOnly: true }); }}
            onCancelSurfaceAnalysis={surfaceAnalysisCoordinator.cancel}
            onViewTerrainModel={(trigger) => {
              const analysis = terrainAnalysis.analyses[selectedElement.id];
              if (
                selectedElement.geometry.kind !== "Area"
                || !selectedElement.geoJsonGeometry
                || analysis?.state !== "completed"
                || analysis.geometryRevision !== selectedElement.geometryRevision
                || !analysis.analysisId
                || analysis.result?.analysis_id !== analysis.analysisId
              ) return;
              const openModel = (persistent?: IsolatedTerrainTarget["persistent"]) => {
                isolatedTerrainOpenerRef.current = trigger;
                setIsolatedTerrainTarget({
                  areaId: selectedElement.id,
                  geometryRevision: selectedElement.geometryRevision,
                  analysisId: analysis.analysisId!,
                  ...(persistent ? { persistent } : {}),
                });
              };
              if (analysis.mode === "temporary") {
                openModel();
                return;
              }
              const persistent = analysis.persistence;
              const identity = geometryPersistence.analysisIdentityFor(selectedElement.id, projectCatalog.activeProjectId);
              if (!persistent?.analysisUuid || !persistent.projectId || !persistent.geometryId || !identity?.eligible) return;
              void getPersistentModelAvailability(
                { projectId: persistent.projectId, geometryId: persistent.geometryId },
                persistent.analysisUuid,
              ).then((availability) => {
                if (!geometryPersistence.isAnalysisIdentityCurrent(selectedElement.id, persistent.projectId!, identity)) return;
                terrainAnalysis.updatePersistentModelAvailability(
                  selectedElement.id,
                  selectedElement.geometryRevision,
                  persistent.analysisUuid!,
                  availability.terrain_model_availability,
                  availability.reason,
                );
                if (availability.terrain_model_availability === "available"
                  && availability.geometry_revision_status === "current"
                  && availability.analysis_compatibility === "compatible") {
                  openModel({ projectId: persistent.projectId!, geometryId: persistent.geometryId!, analysisUuid: persistent.analysisUuid! });
                }
              }).catch((error: unknown) => {
                if (!geometryPersistence.isAnalysisIdentityCurrent(selectedElement.id, persistent.projectId!, identity)) return;
                terrainAnalysis.updatePersistentModelAvailability(
                  selectedElement.id,
                  selectedElement.geometryRevision,
                  persistent.analysisUuid!,
                  "unavailable",
                  error instanceof Error ? error.message : "No se pudo comprobar el modelo 3D.",
                );
              });
            }}
            onResumeAnalysis={() => { void terrainAnalysis.resumeAnalysis(selectedElement.id, selectedElement.name, persistentExecutionForArea(selectedElement.id)); }}
            onRetryAnalysisHydration={() => { void recoverPersistentArea(selectedElement.id, new AbortController().signal); }}
            onRetryAnalysisPersistence={(action) => {
              const execution = persistentExecutionForArea(selectedElement.id);
              if (execution) void terrainAnalysis.retryPersistentSave(selectedElement.id, execution, action);
            }}
            onRename={drawingTools.renameElement}
            onDeleteElement={handleDeleteElement}
            persistenceActions={persistenceActionsFor(selectedElement, true)}
            onGenerateProfile={() => {
              if (selectedElement.geometry.kind !== "LineString" || !selectedElement.geoJsonLineString) return;
              void elevationProfiles.openOrGenerate(
                selectedElement.id,
                selectedElement.geometryRevision,
                selectedElement.geoJsonLineString.coordinates.map((coordinate: number[]): [number, number] => [coordinate[0], coordinate[1]]),
              );
            }}
            onCancelProfile={() => elevationProfiles.cancelProfile(selectedElement.id)}
          />)}
          </div>

          <div
            className="panel-resize-handle"
            role="separator"
            aria-label="Redimensionar panel lateral"
            aria-orientation="vertical"
            aria-valuemin={panelMinWidth}
            aria-valuemax={600}
            aria-valuenow={panelWidth}
            tabIndex={0}
            onPointerDown={(event) => {
              panelResizeRef.current = { pointerId: event.pointerId, startX: event.clientX, startWidth: panelWidth };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              const drag = panelResizeRef.current;
              if (!drag || drag.pointerId !== event.pointerId) return;
              setPanelWidth(Math.max(panelMinWidth, Math.min(600, Math.min(window.innerWidth * 0.55, drag.startWidth + event.clientX - drag.startX))));
            }}
            onPointerUp={() => { panelResizeRef.current = null; }}
            onPointerCancel={() => { panelResizeRef.current = null; }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              setPanelWidth((width) => Math.max(460, Math.min(600, width + (event.key === "ArrowRight" ? 16 : -16))));
            }}
          />
        </aside>

        <section
          ref={mapStageRef}
          className={`map-stage${drawingTools.activeTool === "navigate" ? " map-stage--exploring" : ""}${viewMode === "3d" ? " map-stage--3d" : ""}`}
          aria-label="Visor cartográfico"
          onContextMenu={handleStageContextMenu}
        >
          <MapView
            active={viewMode === "2d"}
            center={mapCenter}
            zoom={mapZoom}
            baseMap={baseMap}
            mapRef={mapRef}
            baseLayersRef={baseLayersRef}
            drawingsLayer={drawingTools.layer}
            measurementsLayer={drawingTools.measurementLayer}
            pointInspectorLayer={pointInspector.layer}
            placeSearchMarkerLayer={placeSearchMarker.layer}
            elevationProfileMarkerLayer={elevationProfiles.markerLayer}
            geometryBufferPreviewLayer={geometryBuffer.previewLayer}
            geometryOperationInputLayer={geometryOperations.inputPreviewLayer}
            geometryOperationPreviewLayer={geometryOperations.previewLayer}
            geometrySplitPreviewLayer={geometrySplit.previewLayer}
            geometrySplitCutsLayer={geometrySplit.layer}
            publishedAlternativesLayer={issueAlternatives.layer}
            issueView={Boolean(dssIssueId)}
            explorationElevationMode={explorationElevationMode}
            explorationElevationScale={explorationElevationScale}
            explorationElevationScaleRefresh={explorationElevationScaleRefresh}
            topographicVisibility={topographicVisibility}
            topographicOpacities={topographicOpacities}
            cartographicLayerOrder={cartographicLayerOrder}
            contoursVisible={contoursVisible}
            contourInterval={contourInterval}
            contourOpacity={contourOpacity}
            contourMajorLines={contourMajorLines}
            contourLabels={contourLabels}
            contourLineWidth={contourLineWidth}
            contourLineColor={contourLineColor}
            onContourStatusChange={(status, resolution) => { if (viewMode === "2d") { setContourStatus(status); setContourResolution(resolution); } }}
            overlayVisibility={overlayVisibility}
            overlayOpacities={overlayOpacities}
            satelliteImageryVisible={satelliteImageryVisible}
            satelliteImageryOpacity={satelliteImageryOpacity}
            satelliteImagerySourceId={satelliteImagerySourceId}
            satelliteObservationDate={satelliteObservationDateForRender}
            satelliteImageryRetryRevision={satelliteImageryRetryRevision}
            highResolutionImageryVisible={highResolutionImageryVisible}
            highResolutionImageryOpacity={highResolutionImageryOpacity}
            highResolutionImagerySource={highResolutionImagerySource}
            highResolutionImageryStatus={highResolutionImageryStatus}
            solarCatalogStatus={solarCatalog.status}
            solarSelectedProduct={selectedSolarProduct}
            solarVisible={solarPreferences.visible}
            solarOpacity={solarPreferences.opacity}
            solarRetryRevision={solarWmsRetryRevision}
            onSolarWmsStatusChange={(status) => { if (viewMode === "2d") setSolarWmsStatus(status); }}
            onStatusChange={handleMapStatus}
            onQgisStatusChange={handleQgisStatusChange}
            onOpenFreeMapStatusChange={handleOpenFreeMapStatusChange}
            onOverlayAvailabilityChange={handleOverlayAvailabilityChange}
            onCartographicLoadsChange={handleTrackedMapLoads}
            onSatelliteImageryStatusChange={handleSatelliteImageryStatusChange}
            onHighResolutionImageryStatusChange={handleHighResolutionImageryStatusChange}
            onHighResolutionImageryDisplayedSourceChange={handleHighResolutionImageryDisplayedSourceChange}
            onExplorationTerrainStatusChange={handleExplorationTerrainStatusChange}
            onExplorationElevationScaleChange={handleExplorationElevationScaleChange}
            onMapReady={handleMapReady}
            onCenterChange={handleMapCenterChange}
          />
          {viewMode === "2d" && drawingTools.overlapSelectionMenu && (
            <section
              className="overlap-selection-menu"
              role="dialog"
              aria-label="Geometrías superpuestas"
              style={{
                left: Math.max(8, Math.min(drawingTools.overlapSelectionMenu.x, (mapStageRef.current?.clientWidth ?? 300) - 286)),
                top: Math.max(8, Math.min(drawingTools.overlapSelectionMenu.y, (mapStageRef.current?.clientHeight ?? 220) - 236)),
              }}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                event.stopPropagation();
                drawingTools.dismissOverlapSelectionMenu();
              }}
            >
              <header className="overlap-selection-menu__header">
                <strong>Geometrías superpuestas</strong>
                <button type="button" aria-label="Cerrar lista de geometrías" onClick={drawingTools.dismissOverlapSelectionMenu}>
                  <X size={14} aria-hidden="true" />
                </button>
              </header>
              <p>Elige una geometría para alternar su selección.</p>
              <div className="overlap-selection-menu__list">
                {drawingTools.overlapSelectionMenu.candidates.map((candidate, index) => {
                  const selected = drawingTools.selectedIds.includes(candidate.id);
                  return (
                    <button
                      type="button"
                      key={candidate.id}
                      autoFocus={index === 0}
                      aria-pressed={selected}
                      aria-label={`${selected ? "Quitar de la selección" : "Añadir a la selección"}: ${candidate.name}, ${candidate.description}`}
                      onClick={() => drawingTools.toggleOverlapSelection(candidate.id)}
                    >
                      <span>
                        <strong>{candidate.name}</strong>
                        <small>{candidate.description}</small>
                      </span>
                      {selected && <Check size={14} aria-hidden="true" />}
                    </button>
                  );
                })}
              </div>
            </section>
          )}
          <CartographicLoadingIndicator key={`map-${viewMode}`} loads={cartographicLoadingItems} />
          {projectLoadBusy && <div className="project-load-shield" role="status" aria-live="polite">
            <LoaderCircle size={16} className="spinner" aria-hidden="true" />
            <span>Abriendo proyecto. El mapa está protegido mientras se recuperan sus geometrías…</span>
          </div>}

          {viewMode === "3d" && (
            <Suspense fallback={(
              <div className="terrain-3d-loading" role="status">
                <LoaderCircle size={18} className="spinner" aria-hidden="true" />
                <span>Preparando el visor 3D…</span>
              </div>
            )}>
              <Terrain3DView
                center={terrainCamera?.center ?? mapCenter}
                zoom={terrainCamera?.zoom ?? Math.max(1, mapZoom - 1)}
                bearing={terrainCamera?.bearing ?? 0}
                pitch={terrainCamera?.pitch ?? 58}
                styleId={terrain3DStyle}
                cartographicLayerOrder={cartographicLayerOrder}
                topographicVisibility={topographicVisibility}
                topographicOpacities={topographicOpacities}
                contoursVisible={contoursVisible}
                contourInterval={contourInterval}
                contourOpacity={contourOpacity}
                contourMajorLines={contourMajorLines}
                contourLabels={contourLabels}
                contourLineWidth={contourLineWidth}
                contourLineColor={contourLineColor}
                onContourStatusChange={(status, resolution) => { if (viewMode === "3d") { setContourStatus(status); setContourResolution(resolution); } }}
                satelliteImageryVisible={satelliteImageryVisible}
                satelliteImageryOpacity={satelliteImageryOpacity}
                satelliteImagerySourceId={satelliteImagerySourceId}
                satelliteObservationDate={satelliteObservationDateForRender}
                satelliteImageryRetryRevision={satelliteImageryRetryRevision}
                solarCatalogStatus={solarCatalog.status}
                solarSelectedProduct={selectedSolarProduct}
                solarVisible={solarPreferences.visible}
                solarOpacity={solarPreferences.opacity}
                solarRetryRevision={solarWmsRetryRevision}
                onSolarWmsStatusChange={setSolarWmsStatus}
                onCartographicLoadsChange={handleTrackedTerrain3DLoads}
                highResolutionImageryVisible={highResolutionImageryVisible}
                highResolutionImageryOpacity={highResolutionImageryOpacity}
                highResolutionImagerySource={highResolutionImagerySource}
                onHighResolutionImageryDisplayedSourceChange={handleHighResolutionImageryDisplayedSourceChange}
                exaggeration={terrainExaggeration}
                theme={theme}
                navigationRevision={terrainNavigationRevision}
                onCameraChange={handleTerrainCameraChange}
                onCameraReaderChange={handleTerrainCameraReaderChange}
                onLocateElementReaderChange={handleTerrainElementLocatorChange}
                elements={dssIssueId ? issueAlternatives.terrainElements : drawingTools.elements}
                selectedIds={dssIssueId
                  ? (issueAlternatives.selectedId ? [issueAlternatives.selectedId] : [])
                  : drawingTools.selectedIds}
                onSelectElement={dssIssueId
                  ? (id) => issueAlternatives.select(id)
                  : selectTerrainElement}
                onStyleChange={handleTerrainStyleChange}
                onExaggerationChange={setTerrainExaggeration}
                onSatelliteImageryStatusChange={handleSatelliteImageryStatusChange}
                onHighResolutionImageryStatusChange={handleHighResolutionImageryStatusChange}
              />
            </Suspense>
          )}

          {viewMode === "2d" && !dssIssueId && <div className="map-tools-cluster">
            <DrawingToolbar
              activeTool={drawingTools.activeTool}
              selectedCount={drawingTools.selectedIds.length}
              drawingInProgress={drawingTools.drawingInProgress}
              measurementResult={drawingTools.measurementResult}
              onToolChange={handleDrawingToolChange}
              onCancel={drawingTools.cancelDrawing}
              onClearMeasurements={drawingTools.clearMeasurements}
              onFinishTrace={drawingTools.finishTrace}
              canFinishTrace={drawingTools.canFinishTrace}
              canUndoVertex={drawingTools.canUndoVertex}
              onUndoVertex={drawingTools.undoLastVertex}
              onDelete={handleDeleteSelected}
            />
            <PointInspectorControl
              active={pointInspector.active}
              inspection={pointInspector.inspection}
              onToggle={togglePointInspector}
            />
          </div>}

          {viewMode === "2d" && dssIssueId && issueAlternatives.status === "ready" && <div className="map-tools-cluster">
            <IssueMeasurementToolbar toolsState={drawingTools} />
          </div>}

          {viewMode === "2d" && drawingTools.traceContextMenu && (
            <div
              ref={traceMenuRef}
              className="trace-context-menu"
              role="menu"
              aria-label={drawingTools.traceContextMenu.measurement ? "Acciones de medición" : "Acciones del trazado"}
              style={{
                left: Math.max(8, Math.min(drawingTools.traceContextMenu.x, (mapStageRef.current?.clientWidth ?? 260) - 232)),
                top: Math.max(8, Math.min(drawingTools.traceContextMenu.y, (mapStageRef.current?.clientHeight ?? 220) - 212)),
              }}
              onContextMenu={(event) => event.preventDefault()}
              onKeyDown={(event) => {
                if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                event.preventDefault();
                const items = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[role='menuitem']:not([disabled])"));
                const index = items.indexOf(document.activeElement as HTMLElement);
                const step = event.key === "ArrowDown" ? 1 : -1;
                const nextIndex = index < 0
                  ? (step > 0 ? 0 : items.length - 1)
                  : (index + step + items.length) % items.length;
                items[nextIndex]?.focus();
              }}
            >
              <span className="trace-context-menu-title">
                {drawingTools.traceContextMenu.measurement ? "Medición en curso" : "Trazado en curso"}
              </span>
              <Button role="menuitem" variant="ghost" size="small" disabled={!drawingTools.canFinishTrace} onClick={drawingTools.finishTrace}>
                <Check size={15} aria-hidden="true" />
                <span>Finalizar {drawingTools.traceContextMenu.measurement ? "medición" : "trazado"}</span>
              </Button>
              <Button role="menuitem" variant="ghost" size="small" disabled={!drawingTools.canUndoVertex} onClick={drawingTools.undoLastVertex}>
                <CornerUpLeft size={15} aria-hidden="true" />
                <span>Deshacer último {drawingTools.traceContextMenu.measurement ? "punto" : "vértice"}</span>
              </Button>
              <Button role="menuitem" variant="ghost" size="small" onClick={drawingTools.continueTrace}>
                <Play size={15} aria-hidden="true" />
                <span>Continuar {drawingTools.traceContextMenu.measurement ? "medición" : "trazado"}</span>
              </Button>
              <Button role="menuitem" variant="ghost" size="small" className="trace-context-menu-cancel" onClick={drawingTools.cancelDrawing}>
                <X size={15} aria-hidden="true" />
                <span>Cancelar {drawingTools.traceContextMenu.measurement ? "medición" : "trazado"}</span>
              </Button>
            </div>
          )}

          {viewMode === "2d" && <div className="map-controls" aria-label="Controles del mapa">
            <Button
              variant="map"
              size="icon"
              aria-label="Acercar mapa"
              title="Acercar"
              onClick={() => changeZoom(1)}
            >
              <Plus size={18} />
            </Button>
            <Button
              variant="map"
              size="icon"
              aria-label="Alejar mapa"
              title="Alejar"
              onClick={() => changeZoom(-1)}
            >
              <Minus size={18} />
            </Button>
            <span className="control-divider" aria-hidden="true" />
            <Button
              variant="map"
              size="icon"
              aria-label="Volver a Creta"
              title="Volver a Creta"
              onClick={resetView}
            >
              <MapPin size={17} />
            </Button>
          </div>}

          {viewMode === "3d" && (
            <Button
              variant="map"
              size="icon"
              className="terrain-3d-home"
              aria-label="Volver a Creta"
              title="Volver a Creta"
              onClick={resetView}
            >
              <MapPin size={17} />
            </Button>
          )}

          {viewMode === "2d" && mapStatus.error && (
            <div className="map-status map-status--error" role="alert">
              No se pudieron cargar algunas teselas. Comprueba tu conexión.
            </div>
          )}
          {viewMode === "2d" && baseMapNotice && (
            <div className="map-status map-status--error" role="status">
              {baseMapNotice}
            </div>
          )}
          {viewMode === "2d" && baseMap === "osm" && qgisStatus === "error" && (
            <div className="map-status map-status--error qgis-unavailable-notice" role="status">
              La cartografía QGIS no está disponible. OpenStreetMap sigue activo.
            </div>
          )}
          {viewMode === "2d" && elevationProfiles.panelOpen && elevationProfiles.activeProfileId && (
            <ElevationProfilePanel
              name={drawingTools.elements.find((element) => element.id === elevationProfiles.activeProfileId)?.name ?? "Perfil de elevación"}
              profile={elevationProfiles.profilesById[elevationProfiles.activeProfileId]}
              onClose={elevationProfiles.closePanel}
              onCancel={elevationProfiles.cancelActiveProfile}
              onSampleHover={elevationProfiles.showSampleOnMap}
            />
          )}
        </section>
      </main>
      {confirmationRequest && <div className="app-confirm-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) resolveConfirmation(false); }}>
        <section
          className="app-confirm-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="app-confirm-title"
          aria-describedby="app-confirm-message"
          onKeyDown={(event) => { if (event.key === "Escape") resolveConfirmation(false); }}
        >
          <div className={`app-confirm-dialog__icon${confirmationRequest.danger ? " app-confirm-dialog__icon--danger" : ""}`} aria-hidden="true"><AlertTriangle size={19} /></div>
          <div className="app-confirm-dialog__copy">
            <h2 id="app-confirm-title">{confirmationRequest.title}</h2>
            <p id="app-confirm-message">{confirmationRequest.message}</p>
          </div>
          <div className="app-confirm-dialog__actions">
            <Button variant="ghost" size="small" autoFocus onClick={() => resolveConfirmation(false)}>Cancelar</Button>
            <Button size="small" className={confirmationRequest.danger ? "app-confirm-dialog__confirm app-confirm-dialog__confirm--danger" : "app-confirm-dialog__confirm"} onClick={() => resolveConfirmation(true)}>{confirmationRequest.confirmLabel}</Button>
          </div>
        </section>
      </div>}
      {issueSelectorOpen && <IssueDraftSelector
        draftId={draftId}
        projects={projectCatalog.projects}
        projectStatus={{ loading: projectCatalog.loading, error: projectCatalog.error }}
        onRefreshProjects={() => { void projectCatalog.refresh(); }}
        onClose={() => {
          setIssueReturnError(null);
          setIssueSelectorOpen(false);
        }}
        onVisitProject={(id) => {
          setIssueReturnError(null);
          setIssueSelectorOpen(false);
          setProjectManagerOpen(false);
          requestProjectSelection(id);
        }}
        onReturnToDss={(id) => { void returnFromIssuePreparation(id); }}
        returnError={issueReturnError}
      />}
      <ProjectManagerDialog
        open={!issueSelectorOpen && (projectManagerOpen || projectRequired)}
        onPrepareIssue={!dssIssueId ? () => setIssueSelectorOpen(true) : undefined}
        continueDraft={Boolean(draftId)}
        onOpenIssue={!dssIssueId ? (id, status) => { void openManagedIssue(id, status); } : undefined}
        required={projectRequired}
        projects={projectCatalog.projects}
        activeProjectId={projectCatalog.activeProjectId}
        loading={projectCatalog.loading}
        error={projectActionError ?? projectCatalog.error}
        creating={projectCatalog.creating}
        createError={projectCatalog.createError}
        uncertainCreateName={projectCatalog.uncertainCreate?.name ?? null}
        onRetryUncertainCreate={() => { void projectCatalog.retryUncertainCreate(); }}
        onConfirmAction={requestConfirmation}
        onClose={() => setProjectManagerOpen(false)}
        onRefresh={() => projectCatalog.refresh()}
        onCreate={createProjectFromManager}
        onUpdate={(project, patch) => projectCatalog.update(project.id, project.version, patch)}
        onGet={getProject}
        onDelete={handleDeleteProject}
        onOpen={(id) => {
          setProjectManagerOpen(false);
          requestProjectSelection(id);
        }}
        onObserved={projectCatalog.upsert}
        onMissing={handleProjectMissing}
        canDeleteActive={drawingTools.elements.length === 0
          && !drawingTools.drawingInProgress
          && drawingTools.activeTool === "navigate"
          && !geometryPersistence.hasInFlightOperations
          && !projectLoadBusy}
        closeBlocked={projectSwitchSaving || projectLoadBusy}
      />
      <ObjectiveAreaComparison
        open={comparisonOpen}
        projectId={projectCatalog.activeProjectId}
        areaPersistence={objectiveAreaPersistence}
        areas={areaElements}
        analyses={terrainAnalysis.analyses}
        batchState={terrainAnalysis.batchState}
        solarCatalog={solarCatalog}
        solarAnalysisIdentities={solarAnalysisIdentities}
        solarStateFor={solarAnalysis.stateFor}
        solarCurrentProductsFor={solarPersistence.currentProductsFor}
        onHydrateSolar={hydrateSolarForComparison}
        onAnalyzeSolar={analyzeSolarForComparison}
        selectedAreaIds={comparisonAreaIds ?? areaElements.slice(0, 2).map((element) => element.id)}
        onSelectedAreaIdsChange={setComparisonAreaIds}
        selectedCriterionIds={comparisonCriterionIds}
        onSelectedCriterionIdsChange={setComparisonCriterionIds}
        onClose={() => setComparisonOpen(false)}
        onUnsavedChange={setComparisonUnsavedState}
        onBusyChange={setComparisonWriteBusyState}
        onRegisterSaveHandler={registerComparisonSaveAction}
        onOpenArea={(areaId) => {
          setComparisonOpen(false);
          openAreaDetails(areaId);
        }}
        onCalculate={(areas, criterionIds, needsTerrainAnalysis) => {
          const workspaceIdentity = geometryPersistence.captureWorkspace();
          void terrainAnalysis.runAnalysisBatch(
            areas,
            criterionIds,
            needsTerrainAnalysis,
            persistentExecutionForArea,
            () => geometryPersistence.isWorkspaceCurrent(workspaceIdentity),
          );
        }}
        onStopCalculation={terrainAnalysis.stopAnalysisBatch}
        dssImportMode={Boolean(dssIntegrationState)}
        onImportToDss={(publicationId) => returnToDss(publicationId)}
      />
      {isolatedTerrainTarget && isolatedTerrainTargetIsCurrent && isolatedTerrainArea?.geometryInfo?.kind === "Area" && isolatedTerrainArea.geoJsonGeometry && (
        <Suspense fallback={(
          <div className="isolated-terrain-backdrop" data-theme={theme} role="status">
            <div className="isolated-terrain-state"><LoaderCircle size={18} className="spinner" aria-hidden="true" /> Abriendo el visor de terreno…</div>
          </div>
        )}>
          <IsolatedTerrainView
            areaName={isolatedTerrainArea.name}
            areaAreaM2={isolatedTerrainArea.geometryInfo.area}
            analysisId={isolatedTerrainTarget.analysisId}
            persistentIdentity={isolatedTerrainTarget.persistent}
            theme={theme}
            navigationItems={isolatedTerrainNavigationItems}
            navigationId={isolatedTerrainTarget.areaId}
            navigationPosition={isolatedTerrainNavigationIndex >= 0 ? { current: isolatedTerrainNavigationIndex + 1, total: isolatedTerrainNavigationItems.length } : null}
            onNavigate={navigateIsolatedTerrain}
            imagePreferences={isolatedTerrainImagePreferences}
            solarProduct={selectedSolarProduct}
            cartographicLayerOrder={cartographicLayerOrder}
            onMoveCartographicLayer={moveCartographicLayer}
            onReorderCartographicLayer={reorderCartographicLayer}
            onClose={() => setIsolatedTerrainTarget(null)}
          />
        </Suspense>
      )}
      {dssIssueId && dssIssueTerrainTarget && (
        <Suspense fallback={(
          <div className="isolated-terrain-backdrop" data-theme={theme} role="status">
            <div className="isolated-terrain-state"><LoaderCircle size={18} className="spinner" aria-hidden="true" /> Abriendo el modelo de la alternativa…</div>
          </div>
        )}>
          <IsolatedTerrainView
            key={`${dssIssueTerrainTarget.alternativeId}:${dssIssueTerrainTarget.analysisId}`}
            areaName={dssIssueTerrainTarget.name}
            areaAreaM2={dssIssueTerrainTarget.areaM2}
            analysisId={dssIssueTerrainTarget.analysisId}
            issueModelEndpoint={`/api/dss/issues/${dssIssueId}/alternatives/${dssIssueTerrainTarget.alternativeId}/terrain-model/${dssIssueTerrainTarget.analysisId}`}
            theme={theme}
            navigationItems={dssTerrainNavigationItems}
            navigationId={dssIssueTerrainTarget.alternativeId}
            navigationPosition={dssTerrainNavigationIndex >= 0 ? { current: dssTerrainNavigationIndex + 1, total: dssTerrainNavigationItems.length } : null}
            onNavigate={(id) => dssIssueModelNavigatorRef.current?.(id)}
            imagePreferences={isolatedTerrainImagePreferences}
            solarProduct={selectedSolarProduct}
            cartographicLayerOrder={cartographicLayerOrder}
            onMoveCartographicLayer={moveCartographicLayer}
            onReorderCartographicLayer={reorderCartographicLayer}
            modelContextLabel={dssIssueTerrainTarget.origin === "published_analysis"
              ? "Modelo recuperado del análisis publicado vinculado a esta geometría."
              : "Visualización topográfica actual; no es evidencia histórica del Issue."}
            onClose={() => setDssIssueTerrainTarget(null)}
          />
        </Suspense>
      )}
      {projectSwitchRequest && <ProjectSwitchDialog
        targetName={projectSwitchRequest.id === null
          ? null
          : projectCatalog.projects.find((project) => project.id === projectSwitchRequest.id)?.name ?? "proyecto seleccionado"}
        currentName={projectCatalog.projects.find((project) => project.id === projectCatalog.activeProjectId)?.name ?? null}
        hasUnsaved={comparisonHasUnsaved || (projectCatalog.activeProjectId
          ? geometryPersistence.hasPendingFor(drawingTools.elements, projectCatalog.activeProjectId)
          : drawingTools.elements.length > 0)}
        hasUnsavedComparison={comparisonHasUnsaved}
        saving={projectSwitchSaving || projectLoadBusy || comparisonWriteBusy}
        error={projectActionError}
        onSaveAndContinue={() => { void saveAndContinueProjectSwitch(); }}
        onContinueTemporary={continueProjectSwitchTemporarily}
        onDiscard={discardAndContinueProjectSwitch}
        onCancel={cancelProjectSwitch}
      />}
    </div>
  );
}
