import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clock3, GripVertical, Info, LoaderCircle, RefreshCw,
  MapPinned, ScanLine, Waves, Droplets, Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { OPEN_FREE_MAP_STYLES, type BaseMapId, type OpenFreeMapId, type OpenFreeMapStatus } from "@/lib/base-maps";
import {
  DEFAULT_CARTOGRAPHIC_LAYER_ORDER, GEOGRAPHIC_OVERLAYS, HIGH_RESOLUTION_IMAGERY, highResolutionImageryResolution,
  GLOBAL_CONTOUR_LAYER,
  SOLAR_CARTOGRAPHIC_LAYER_ID,
  type CartographicLayerId, type GeographicOverlayId,
  type GeographicOverlayVisibility, type HighResolutionImageryMode,
  type HighResolutionImagerySourceId, type HighResolutionImageryStatus, type SatelliteImageryStatus,
} from "@/lib/cartographic-layers";
import { NASA_GIBS_PRODUCTS, type NasaGibsDateSelection, type NasaGibsProductId } from "@/lib/nasa-gibs";
import {
  ASPECT_CLASSES, ASPECT_FLAT_COLOR, ABSOLUTE_ELEVATION_MAX_M,
  ABSOLUTE_ELEVATION_MIN_M, ABSOLUTE_ELEVATION_STOPS, ADAPTIVE_LAND_STOPS,
  OCEAN_ELEVATION_STOPS, SLOPE_CLASSES, type ExplorationElevationMode,
  type ExplorationElevationScale, type ExplorationTerrainStatus,
} from "@/lib/exploration-terrain";
import { TOPOGRAPHIC_LAYERS, type TopographicLayerId, type TopographicOpacity, type TopographicVisibility } from "@/lib/topographic-layers";
import type { GlobalContourInterval } from "@/lib/global-terrain-contours";
import { CartographicLayerIndicatorController, type CartographicLayerIndicatorState, type CartographicLoad } from "@/lib/cartographic-loading";
import {
  solarLegendGradient, solarLegendStopPosition,
  solarPublicationRecoveryAction,
  type SolarCatalogState, type SolarPlane, type SolarProduct,
  type SolarSource, type SolarWmsStatus,
} from "@/lib/solar-products";

const BASE_OPTIONS: Array<{ id: BaseMapId; title: string; description: string }> = [
  { id: "positron", title: "Minimalista", description: "Cartografía clara" },
  { id: "dark", title: "Oscuro", description: "Cartografía oscura" },
  { id: "liberty", title: "Detallado", description: "Calles y lugares" },
  { id: "osm", title: "OpenStreetMap", description: "Calles y lugares" },
  { id: "qgis", title: "Crete Valley GIS", description: "Cartografía propia" },
  { id: "none", title: "Sin fondo", description: "Solo capas activas" },
];

function usePresentedLayerLoading(
  loads: readonly CartographicLoad[],
  eligibleIds: readonly CartographicLayerId[],
): Map<CartographicLayerId, CartographicLayerIndicatorState> {
  const [presented, setPresented] = useState<CartographicLayerIndicatorState[]>([]);
  const controllerRef = useRef<CartographicLayerIndicatorController | null>(null);
  const latestRef = useRef({ loads, eligibleIds });
  latestRef.current = { loads, eligibleIds };
  const loadSignature = loads.map(({ id, status, revision }) => `${id}:${status ?? "active"}:${revision ?? ""}`).join("\u0000");
  const eligibleSignature = eligibleIds.join("\u0000");

  useLayoutEffect(() => {
    const controller = new CartographicLayerIndicatorController(setPresented);
    controllerRef.current = controller;
    controller.update(latestRef.current.loads, latestRef.current.eligibleIds);
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    controllerRef.current?.update(latestRef.current.loads, latestRef.current.eligibleIds);
  }, [loadSignature, eligibleSignature]);

  return new Map(presented.map((state) => [state.id as CartographicLayerId, state]));
}

type GlobalProps = {
  mode?: "2d" | "3d";
  loadingLayers: CartographicLoad[];
  baseMap: BaseMapId;
  openFreeMapStatus: Record<OpenFreeMapId, OpenFreeMapStatus>;
  qgisUnavailable: boolean;
  baseMapNotice: string | null;
  onBaseMapChange: (id: BaseMapId) => void;
  overlayVisibility: GeographicOverlayVisibility;
  overlayAvailability: Record<GeographicOverlayId, boolean>;
  overlayOpacities: Record<GeographicOverlayId, number>;
  onOverlayVisibilityChange: (id: GeographicOverlayId, visible: boolean) => void;
  onOverlayOpacityChange: (id: GeographicOverlayId, opacity: number) => void;
  nasaVisible: boolean;
  nasaProduct: NasaGibsProductId;
  nasaOpacity: number;
  nasaStatus: SatelliteImageryStatus;
  nasaDates: string[];
  nasaDateLoading: boolean;
  nasaDateError: boolean;
  nasaDateCatalogEmpty: boolean;
  requestedNasaDate: string | "latest";
  effectiveNasaDate: string | null;
  nasaDateIsAvailable: boolean;
  nasaDateErrorMessage: string | null;
  nasaDateNotice: string | null;
  onNasaVisibleChange: (visible: boolean) => void;
  onNasaProductChange: (id: NasaGibsProductId) => void;
  onNasaDateChange: (date: string | "latest") => void;
  onNasaDateStep: (step: -1 | 1) => void;
  onNasaRetry: () => void;
  onNasaOpacityChange: (opacity: number) => void;
  highResolutionVisible: boolean;
  highResolutionMode: HighResolutionImageryMode;
  highResolutionSource: HighResolutionImagerySourceId | null;
  highResolutionDisplayedSource: HighResolutionImagerySourceId | null;
  highResolutionOpacity: number;
  highResolutionStatus: HighResolutionImageryStatus;
  onHighResolutionVisibleChange: (visible: boolean) => void;
  onHighResolutionModeChange: (mode: HighResolutionImageryMode) => void;
  onHighResolutionOpacityChange: (opacity: number) => void;
  topographicVisibility: TopographicVisibility;
  topographicOpacities: TopographicOpacity;
  onTopographicVisibilityChange: (id: TopographicLayerId, visible: boolean) => void;
  onTopographicOpacityChange: (id: TopographicLayerId, opacity: number) => void;
  elevationMode: ExplorationElevationMode;
  elevationScale: ExplorationElevationScale;
  terrainStatus: ExplorationTerrainStatus;
  zoom: number;
  onElevationModeChange: (mode: ExplorationElevationMode) => void;
  onRefreshElevationScale: () => void;
  layerOrder: CartographicLayerId[];
  onMoveLayer: (id: CartographicLayerId, direction: -1 | 1) => void;
  onReorderLayer: (from: CartographicLayerId, to: CartographicLayerId) => void;
  contoursVisible: boolean;
  onContoursVisibleChange: (visible: boolean) => void;
  contourInterval: GlobalContourInterval;
  onContourIntervalChange: (interval: GlobalContourInterval) => void;
  contourOpacity: number;
  onContourOpacityChange: (opacity: number) => void;
  contourMajorLines: boolean;
  onContourMajorLinesChange: (visible: boolean) => void;
  contourLabels: boolean;
  onContourLabelsChange: (visible: boolean) => void;
  contourLineWidth: number;
  onContourLineWidthChange: (width: number) => void;
  contourLineColor: string;
  onContourLineColorChange: (color: string) => void;
  contourStatus: "disabled" | "loading" | "available" | "partial" | "no-data" | "error";
  contourResolution: string | null;
  solarCatalog: SolarCatalogState & { refresh: () => void };
  solarSource: SolarSource;
  solarPlane: SolarPlane;
  solarVisible: boolean;
  solarOpacity: number;
  solarSelectedProduct: SolarProduct | null;
  solarWmsStatus: SolarWmsStatus;
  onSolarVisibleChange: (visible: boolean) => void;
  onSolarSourceChange: (source: SolarSource) => void;
  onSolarPlaneChange: (plane: SolarPlane) => void;
  onSolarOpacityChange: (opacity: number) => void;
  onSolarRetry: () => void;
};

type IsolatedProps = {
  mode: "isolated";
  isolated: {
    loadingLayers: CartographicLoad[];
    imageryVisible: boolean;
    imageryMode: HighResolutionImageryMode;
    imagerySource: HighResolutionImagerySourceId | null;
    imageryOpacity: number;
    imageryStatus: HighResolutionImageryStatus;
    onImageryVisibleChange: (visible: boolean) => void;
    onImageryModeChange: (mode: HighResolutionImageryMode) => void;
    onImageryOpacityChange: (opacity: number) => void;
    nasaVisible: boolean;
    nasaProduct: NasaGibsProductId;
    nasaDate: NasaGibsDateSelection;
    nasaDates: string[];
    nasaDateLoading: boolean;
    nasaDateError: boolean;
    nasaDateCatalogEmpty: boolean;
    effectiveNasaDate: string | null;
    nasaDateIsAvailable: boolean;
    nasaDateNotice: string | null;
    nasaDateErrorMessage: string | null;
    nasaOpacity: number;
    nasaStatus: "idle" | "loading" | "available" | "partial" | "unavailable" | "no-observations" | "unverified" | "error";
    onNasaVisibleChange: (visible: boolean) => void;
    onNasaProductChange: (id: NasaGibsProductId) => void;
    onNasaDateChange: (date: NasaGibsDateSelection) => void;
    onNasaRetry: () => void;
    onNasaOpacityChange: (opacity: number) => void;
    solarProduct: SolarProduct | null;
    solarVisible: boolean;
    solarOpacity: number;
    solarStatus: "idle" | "loading" | "available" | "partial" | "unavailable" | "no-observations" | "error";
    onSolarVisibleChange: (visible: boolean) => void;
    onSolarOpacityChange: (opacity: number) => void;
    overlayVisibility: GeographicOverlayVisibility;
    overlayOpacities: Record<GeographicOverlayId, number>;
    overlayStatus: Record<GeographicOverlayId, "idle" | "loading" | "available" | "partial" | "unavailable" | "no-observations" | "error">;
    onOverlayVisibilityChange: (id: GeographicOverlayId, visible: boolean) => void;
    onOverlayOpacityChange: (id: GeographicOverlayId, opacity: number) => void;
    topographicVisibility: Record<TopographicLayerId, boolean>;
    topographicOpacities: TopographicOpacity;
    topographicAvailability: Record<TopographicLayerId, boolean>;
    topographicStatus: Record<TopographicLayerId, string>;
    topographicInfo: Record<TopographicLayerId, string>;
    topographicElevationScaleMode: "relative" | "absolute";
    topographicElevationRequired: boolean;
    onTopographicVisibilityChange: (id: TopographicLayerId, visible: boolean) => void;
    onTopographicOpacityChange: (id: TopographicLayerId, opacity: number) => void;
    onTopographicElevationScaleModeChange: (mode: "relative" | "absolute") => void;
    layerOrder: CartographicLayerId[];
    onMoveLayer: (id: CartographicLayerId, direction: -1 | 1) => void;
    onReorderLayer: (from: CartographicLayerId, to: CartographicLayerId) => void;
    contoursVisible: boolean;
    onContoursVisibleChange: (visible: boolean) => void;
    contourInterval: string;
    onContourIntervalChange: (interval: string) => void;
    contourOpacity: number;
    onContourOpacityChange: (opacity: number) => void;
    contourMajorLines: boolean;
    onContourMajorLinesChange: (visible: boolean) => void;
    contourStatus: string | null;
  };
};

type Props = GlobalProps | IsolatedProps;

export function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return <details className="layer-info">
    <summary aria-label={label} title={label}><Info size={13} aria-hidden="true" /></summary>
    <span role="tooltip">{children}</span>
  </details>;
}

function ActiveLayerDragHandle({
  label,
  isDragging,
  onDragStart,
  onDragEnd,
}: {
  label: string;
  isDragging: boolean;
  onDragStart: () => void;
  onDragEnd: (event: DragEvent<HTMLSpanElement>) => void;
}) {
  return <span
    className="active-layer-drag-handle"
    draggable
    data-dragging={isDragging}
    onPointerDown={(event) => event.stopPropagation()}
    onClick={(event) => { event.preventDefault(); event.stopPropagation(); }}
    onDragStart={(event) => {
      event.stopPropagation();
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", label);
      onDragStart();
    }}
    onDragEnd={onDragEnd}
  ><GripVertical size={13} aria-hidden="true" /></span>;
}

function moveLayerInPreview(order: CartographicLayerId[], from: CartographicLayerId, to: CartographicLayerId) {
  const fromIndex = order.indexOf(from);
  const toIndex = order.indexOf(to);
  if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return order;
  const next = [...order];
  next.splice(fromIndex, 1);
  next.splice(toIndex, 0, from);
  return next;
}

function sameLayerOrder(left: CartographicLayerId[], right: CartographicLayerId[]) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

function useActiveLayerReordering(
  activeLayers: CartographicLayerId[],
  onReorderLayer: (from: CartographicLayerId, to: CartographicLayerId) => void,
) {
  const [dragging, setDragging] = useState<CartographicLayerId | null>(null);
  const [previewOrder, setPreviewOrder] = useState<CartographicLayerId[] | null>(null);
  const [dropTarget, setDropTarget] = useState<CartographicLayerId | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef<CartographicLayerId | null>(null);
  const dragStartOrderRef = useRef<CartographicLayerId[] | null>(null);
  const previewOrderRef = useRef<CartographicLayerId[] | null>(null);
  const validDropTargetRef = useRef<CartographicLayerId | null>(null);
  const dragStartRowCentersRef = useRef(new Map<CartographicLayerId, number>());
  const dropCommittedRef = useRef(false);
  const previousRectsRef = useRef(new Map<CartographicLayerId, DOMRect>());
  const animationsRef = useRef(new Map<CartographicLayerId, Animation>());
  const activeIds = new Set(activeLayers);
  const orderedLayers = previewOrder
    ? [...previewOrder.filter((id) => activeIds.has(id)), ...activeLayers.filter((id) => !previewOrder.includes(id))]
    : activeLayers;
  const orderKey = orderedLayers.join("\u0000");

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) {
      animationsRef.current.forEach((animation) => animation.cancel());
      animationsRef.current.clear();
      previousRectsRef.current.clear();
      return;
    }
    const cards = Array.from(list.querySelectorAll<HTMLElement>("[data-layer-id]"));
    const currentlyVisibleRects = new Map(cards.map((card) => [card.dataset.layerId as CartographicLayerId, card.getBoundingClientRect()]));
    const wasAnimating = new Set(animationsRef.current.keys());
    animationsRef.current.forEach((animation) => animation.cancel());
    animationsRef.current.clear();
    const nextRects = new Map(cards.map((card) => [card.dataset.layerId as CartographicLayerId, card.getBoundingClientRect()]));

    if (typeof window !== "undefined" && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      cards.forEach((card) => {
        const id = card.dataset.layerId as CartographicLayerId;
        const from = wasAnimating.has(id) ? currentlyVisibleRects.get(id) : previousRectsRef.current.get(id);
        const to = nextRects.get(id);
        if (!from || !to) return;
        const x = from.left - to.left;
        const y = from.top - to.top;
        if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) return;
        const animation = card.animate(
          [{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }],
          { duration: 180, easing: "cubic-bezier(0.2, 0.75, 0.25, 1)" },
        );
        animation.onfinish = () => {
          if (animationsRef.current.get(id) === animation) animationsRef.current.delete(id);
        };
        animationsRef.current.set(id, animation);
      });
    }
    previousRectsRef.current = nextRects;
  }, [orderKey]);

  useEffect(() => () => {
    animationsRef.current.forEach((animation) => animation.cancel());
    animationsRef.current.clear();
  }, []);

  useEffect(() => {
    if (dropCommittedRef.current && previewOrder && sameLayerOrder(activeLayers, previewOrder)) {
      dropCommittedRef.current = false;
      previewOrderRef.current = null;
      validDropTargetRef.current = null;
      dragStartRowCentersRef.current.clear();
      setPreviewOrder(null);
      setDropTarget(null);
    }
  }, [activeLayers, previewOrder]);

  const getStableDropTarget = (clientY: number) => {
    const list = listRef.current;
    const startOrder = dragStartOrderRef.current;
    const draggingId = draggingRef.current;
    if (!list || !startOrder || !draggingId) return null;

    const pointerY = clientY - list.getBoundingClientRect().top;
    let nearestId: CartographicLayerId | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    startOrder.forEach((id) => {
      if (id === draggingId) return;
      const center = dragStartRowCentersRef.current.get(id);
      if (center === undefined) return;
      const distance = Math.abs(pointerY - center);
      if (distance < nearestDistance) {
        nearestId = id;
        nearestDistance = distance;
      }
    });
    return nearestId;
  };

  const startDragging = (id: CartographicLayerId) => {
    const list = listRef.current;
    const listTop = list?.getBoundingClientRect().top ?? 0;
    const rowCenters = new Map<CartographicLayerId, number>();
    list?.querySelectorAll<HTMLElement>("[data-layer-id]").forEach((card) => {
      const layerId = card.dataset.layerId as CartographicLayerId;
      const rect = card.getBoundingClientRect();
      rowCenters.set(layerId, rect.top + rect.height / 2 - listTop);
    });
    draggingRef.current = id;
    dragStartOrderRef.current = [...activeLayers];
    previewOrderRef.current = [...activeLayers];
    validDropTargetRef.current = null;
    dragStartRowCentersRef.current = rowCenters;
    dropCommittedRef.current = false;
    setPreviewOrder([...activeLayers]);
    setDropTarget(null);
    setDragging(id);
  };
  const dragOver = (id: CartographicLayerId, event: DragEvent<HTMLDivElement>) => {
    const draggingId = draggingRef.current;
    const startOrder = dragStartOrderRef.current;
    if (!draggingId || !startOrder || !activeLayers.includes(draggingId) || !activeLayers.includes(id)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (id === draggingId && !validDropTargetRef.current) return;

    const targetId = getStableDropTarget(event.clientY) ?? validDropTargetRef.current ?? id;
    if (targetId === draggingId) return;
    validDropTargetRef.current = targetId;
    setDropTarget((current) => current === targetId ? current : targetId);
    const next = moveLayerInPreview(startOrder, draggingId, targetId);
    previewOrderRef.current = next;
    setPreviewOrder((current) => sameLayerOrder(current ?? activeLayers, next) ? current : next);
  };
  const dropOn = (id: CartographicLayerId, event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const draggingId = draggingRef.current;
    const startOrder = dragStartOrderRef.current;
    if (!draggingId || !startOrder) {
      draggingRef.current = null;
      dropCommittedRef.current = false;
      previewOrderRef.current = null;
      validDropTargetRef.current = null;
      setPreviewOrder(null);
      setDropTarget(null);
      return;
    }

    const stableTarget = getStableDropTarget(event.clientY);
    const targetId = validDropTargetRef.current
      ? stableTarget ?? validDropTargetRef.current
      : id === draggingId ? null : stableTarget ?? id;
    const confirmedOrder = targetId
      ? moveLayerInPreview(startOrder, draggingId, targetId)
      : startOrder;
    if (!targetId || targetId === draggingId || sameLayerOrder(startOrder, confirmedOrder)) {
      dropCommittedRef.current = false;
      previewOrderRef.current = null;
      validDropTargetRef.current = null;
      setPreviewOrder(null);
      setDropTarget(null);
      return;
    }

    dropCommittedRef.current = true;
    previewOrderRef.current = confirmedOrder;
    validDropTargetRef.current = targetId;
    setPreviewOrder(confirmedOrder);
    setDropTarget(null);
    onReorderLayer(draggingId, targetId);
  };
  const endDragging = (event: DragEvent<HTMLElement>) => {
    const draggingId = draggingRef.current;
    const targetId = validDropTargetRef.current;
    const startOrder = dragStartOrderRef.current;
    const provisionalOrder = previewOrderRef.current;
    const listRect = listRef.current?.getBoundingClientRect();
    const releasedWithinList = !!listRect
      && event.clientX >= listRect.left
      && event.clientX <= listRect.right
      && event.clientY >= listRect.top
      && event.clientY <= listRect.bottom;
    const stableTarget = targetId && releasedWithinList ? getStableDropTarget(event.clientY) : null;
    const confirmedTarget = stableTarget ?? targetId;
    const confirmedOrder = draggingId && startOrder && confirmedTarget
      ? moveLayerInPreview(startOrder, draggingId, confirmedTarget)
      : provisionalOrder;
    if (
      !dropCommittedRef.current
      && (event.dataTransfer.dropEffect === "move" || releasedWithinList)
      && draggingId
      && confirmedTarget
      && startOrder
      && confirmedOrder
      && !sameLayerOrder(startOrder, confirmedOrder)
    ) {
      dropCommittedRef.current = true;
      previewOrderRef.current = confirmedOrder;
      validDropTargetRef.current = confirmedTarget;
      setPreviewOrder(confirmedOrder);
      setDropTarget(null);
      onReorderLayer(draggingId, confirmedTarget);
    }

    draggingRef.current = null;
    setDragging(null);
    dragStartOrderRef.current = null;
    dragStartRowCentersRef.current.clear();
    if (!dropCommittedRef.current) {
      previewOrderRef.current = null;
      validDropTargetRef.current = null;
      setPreviewOrder(null);
      setDropTarget(null);
    }
  };

  return { dragging, dropTarget, listRef, orderedLayers, startDragging, dragOver, dropOn, endDragging };
}

function elevationGradient(stops: readonly { valueM: number; color: string }[], minimum: number, maximum: number): string {
  const span = maximum - minimum || 1;
  return "linear-gradient(90deg, " + stops.map((stop) =>
    stop.color + " " + Math.max(0, Math.min(100, ((stop.valueM - minimum) / span) * 100)).toFixed(1) + "%",
  ).join(", ") + ")";
}

const solarNumber = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 0 });
const solarResolutionNumber = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 2 });
const solarExtentNumber = new Intl.NumberFormat("es-ES", { maximumFractionDigits: 1 });
const solarUnitLabel = (unit: string) => unit === "kWh/m²/year" ? "kWh/m²/año" : unit;
const nasaDateFormatter = new Intl.DateTimeFormat("es-ES", {
  day: "2-digit", month: "2-digit", year: "numeric", timeZone: "UTC",
});

type NasaPanelStatus = SatelliteImageryStatus | "idle" | "unavailable";

function formatNasaDate(date: string | null | undefined): string | null {
  if (!date) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) return date;
  return nasaDateFormatter.format(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))));
}

function formatNasaNotice(notice: string): string {
  return notice.replace(/\b\d{4}-\d{2}-\d{2}\b/g, (date) => formatNasaDate(date) ?? date);
}

function nasaDateNoticeSummary(notice: string | null, automaticFallback: boolean): string | null {
  if (automaticFallback) return "Se muestra una fecha anterior por falta de observaciones";
  if (!notice) return null;
  if (notice.includes("La fecha de hoy aún no está publicada")) return "La fecha de hoy aún no está publicada";
  if (notice.includes("Fecha no publicada")) return "Se usa la última fecha publicada";
  return null;
}

function nasaStatusLabel(status: NasaPanelStatus, dateLoading: boolean, dateError: boolean, catalogEmpty: boolean, dateAvailable: boolean): string {
  if (dateLoading) return "Buscando fechas…";
  if (dateError || status === "error") return "Error de conexión";
  if (catalogEmpty) return "Sin fechas publicadas";
  if (!dateAvailable) return "Sin observaciones";
  if (status === "loading") return "";
  if (status === "available") return "Imagen disponible";
  if (status === "partial") return "Cobertura parcial";
  if (status === "no-coverage" || status === "unavailable") return "Sin cobertura";
  if (status === "no-observations") return "Sin observaciones";
  if (status === "unverified") return "Cobertura no verificable";
  return "Desactivada";
}

function NasaCoverageInfo({
  status,
  latestDate,
  effectiveDate,
  notice,
  errorMessage,
}: {
  status: NasaPanelStatus;
  latestDate: string | null;
  effectiveDate: string | null;
  notice: string | null;
  errorMessage: string | null;
}) {
  const hasError = status === "error" || Boolean(errorMessage);
  return <InfoTip label={hasError ? "Detalles de conexión NASA" : "Cobertura y fechas NASA"}>
    <span>Las imágenes son composiciones RGB diarias. Nubes, sombras, océanos oscuros y huecos orbitales pueden ser píxeles legítimos; no se descartan por color ni se combinan fechas.</span>
    {status === "unverified" && <span>Este producto no dispone de una máscara Data/NoData compatible. La cobertura no se puede verificar automáticamente.</span>}
    {status === "partial" && <span>La cobertura es parcial; las zonas sin imagen dejan visible el mapa inferior.</span>}
    {(status === "no-coverage" || status === "unavailable" || status === "no-observations") && <span>No se encontraron observaciones para esta fecha y zona. Puedes elegir otra fecha.</span>}
    {notice && <span>{formatNasaNotice(notice)}</span>}
    {latestDate && (!effectiveDate || latestDate !== effectiveDate) && <span>Última publicación: {formatNasaDate(latestDate)}.</span>}
    {effectiveDate && <span>Fecha visualizada: {formatNasaDate(effectiveDate)}.</span>}
    {errorMessage && <span>{errorMessage}</span>}
  </InfoTip>;
}

function NasaDateContext({ latestDate, effectiveDate, notice }: { latestDate: string | null; effectiveDate: string | null; notice: string | null }) {
  const automaticFallback = Boolean(notice?.includes("Se visualiza") && latestDate && effectiveDate && latestDate !== effectiveDate);
  const showLatestDate = Boolean(latestDate && (!effectiveDate || latestDate !== effectiveDate));
  const noticeSummary = nasaDateNoticeSummary(notice, automaticFallback);
  if (!showLatestDate && !noticeSummary) return null;
  return <div className="nasa-date-context">
    {showLatestDate && <span>Última publicada · {formatNasaDate(latestDate)}</span>}
    {noticeSummary && <span className="nasa-date-context__note">{noticeSummary}</span>}
  </div>;
}

function activeLabel(id: CartographicLayerId): string {
  if (id === "high-resolution-imagery") return "Satélite";
  if (id === "nasa-observation") return "Observación NASA";
  if (id === SOLAR_CARTOGRAPHIC_LAYER_ID) return "Energía solar";
  if (id === GLOBAL_CONTOUR_LAYER.id) return GLOBAL_CONTOUR_LAYER.title;
  if (id.startsWith("topography:")) return TOPOGRAPHIC_LAYERS[id.slice(11) as TopographicLayerId].title;
  return GEOGRAPHIC_OVERLAYS[id.slice(11) as GeographicOverlayId].title;
}

const ACTIVE_LAYER_SELECTION_PREFERENCE = "cv-gis-active-cartographic-layers";
const ISOLATED_LAYER_SELECTION_PREFERENCE = "cv-gis-isolated-active-cartographic-layers";

function useActiveLayerSelection(
  preferenceKey: string,
  initialSelection: CartographicLayerId[],
  requiredLayerId: CartographicLayerId | null = null,
) {
  const [selectedLayers, setSelectedLayers] = useState<CartographicLayerId[]>(() => {
    try {
      const saved = window.localStorage.getItem(preferenceKey);
      if (saved === null) return requiredLayerId && !initialSelection.includes(requiredLayerId) ? [...initialSelection, requiredLayerId] : initialSelection;
      const parsed = JSON.parse(saved) as unknown;
      if (!Array.isArray(parsed)) return initialSelection;
      const savedSelection = parsed.filter((id): id is CartographicLayerId =>
        typeof id === "string" && DEFAULT_CARTOGRAPHIC_LAYER_ORDER.includes(id as CartographicLayerId));
      return [...new Set(requiredLayerId ? [...savedSelection, requiredLayerId] : savedSelection)];
    } catch {
      return requiredLayerId && !initialSelection.includes(requiredLayerId) ? [...initialSelection, requiredLayerId] : initialSelection;
    }
  });

  useEffect(() => {
    try {
      window.localStorage.setItem(preferenceKey, JSON.stringify(selectedLayers));
    } catch {
      // The layer selection remains available for this session if storage is unavailable.
    }
  }, [preferenceKey, selectedLayers]);

  useEffect(() => {
    if (!requiredLayerId) return;
    setSelectedLayers((current) => current.includes(requiredLayerId) ? current : [...current, requiredLayerId]);
  }, [requiredLayerId]);

  const includeLayer = (id: CartographicLayerId) => {
    setSelectedLayers((current) => current.includes(id) ? current : [...current, id]);
  };
  const removeLayer = (id: CartographicLayerId) => {
    setSelectedLayers((current) => current.filter((layerId) => layerId !== id));
  };

  const selectedLayerIds = new Set(selectedLayers);
  if (requiredLayerId) selectedLayerIds.add(requiredLayerId);
  return { selectedLayerIds, includeLayer, removeLayer };
}

export function CartographicLayerPanel(props: Props) {
  if (props.mode === "isolated") return <IsolatedTerrainLayerPanel props={props} />;
  return <GlobalCartographicLayerPanel props={props} />;
}

function GlobalCartographicLayerPanel({ props }: { props: GlobalProps }) {
  const mode = props.mode ?? "2d";
  const { baseMap, openFreeMapStatus, qgisUnavailable, baseMapNotice } = props;
  const layerNames = Object.keys(TOPOGRAPHIC_LAYERS) as TopographicLayerId[];
  const overlayNames = Object.keys(GEOGRAPHIC_OVERLAYS) as GeographicOverlayId[];
  const isVisible = (id: CartographicLayerId) => id === "high-resolution-imagery"
    ? props.highResolutionVisible
    : id === "nasa-observation"
      ? props.nasaVisible
      : id === SOLAR_CARTOGRAPHIC_LAYER_ID
        ? props.solarVisible
      : id.startsWith("topography:")
        ? props.topographicVisibility[id.slice(11) as TopographicLayerId]
        : id === GLOBAL_CONTOUR_LAYER.id
          ? props.contoursVisible
          : props.overlayVisibility[id.slice(11) as GeographicOverlayId];
  const setVisible = (id: CartographicLayerId, visible: boolean) => {
    if (id === "high-resolution-imagery") props.onHighResolutionVisibleChange(visible);
    else if (id === "nasa-observation") props.onNasaVisibleChange(visible);
    else if (id === SOLAR_CARTOGRAPHIC_LAYER_ID) props.onSolarVisibleChange(visible);
    else if (id.startsWith("topography:")) props.onTopographicVisibilityChange(id.slice(11) as TopographicLayerId, visible);
    else if (id === GLOBAL_CONTOUR_LAYER.id) props.onContoursVisibleChange(visible);
    else props.onOverlayVisibilityChange(id.slice(11) as GeographicOverlayId, visible);
  };
  const supportedInMode = (id: CartographicLayerId) => mode === "2d"
    || id === "high-resolution-imagery" || id === "nasa-observation" || id === SOLAR_CARTOGRAPHIC_LAYER_ID || id === GLOBAL_CONTOUR_LAYER.id || id === "topography:hillshade";
  const visibleLayerIds = props.layerOrder.filter(isVisible);
  const activeSelection = useActiveLayerSelection(ACTIVE_LAYER_SELECTION_PREFERENCE, visibleLayerIds);
  const activeLayers = props.layerOrder.filter((id) => activeSelection.selectedLayerIds.has(id) && supportedInMode(id));
  const layerReorder = useActiveLayerReordering(activeLayers, props.onReorderLayer);
  const presentedLayerLoads = usePresentedLayerLoading(props.loadingLayers, activeLayers.filter(isVisible));
  const isLayerLoading = (id: CartographicLayerId) => presentedLayerLoads.has(id);
  const isLayerUncertain = (id: CartographicLayerId) => presentedLayerLoads.get(id)?.uncertain === true;
  const latestAvailableIndex = props.nasaDates.length - 1;
  const currentDateIndex = props.effectiveNasaDate ? props.nasaDates.indexOf(props.effectiveNasaDate) : -1;
  const elevationGradientAbsolute = elevationGradient(ABSOLUTE_ELEVATION_STOPS, 0, ABSOLUTE_ELEVATION_MAX_M);
  const elevationGradientOcean = elevationGradient(OCEAN_ELEVATION_STOPS, ABSOLUTE_ELEVATION_MIN_M, 0);
  const elevationGradientAdaptive = "linear-gradient(90deg, " + ADAPTIVE_LAND_STOPS.map((stop) => stop.color + " " + stop.position * 100 + "%").join(", ") + ")";
  const adaptiveFallback = props.elevationScale.requestedMode === "adaptive" && props.elevationScale.effectiveMode !== "adaptive";
  const visibleSource = props.highResolutionDisplayedSource ?? props.highResolutionSource;
  const sourceName = visibleSource ? HIGH_RESOLUTION_IMAGERY[visibleSource].title : "Sin cobertura a esta escala";
  const sourceResolution = visibleSource ? highResolutionImageryResolution(visibleSource, props.zoom) : "—";
  const sourceAttribution = visibleSource ? HIGH_RESOLUTION_IMAGERY[visibleSource].attribution.replace(/<[^>]+>/g, "") : "";
  const statusLabel = (status: ExplorationTerrainStatus) => status === "active" ? "Disponible" : status === "partial" ? "Cobertura parcial" : status === "loading" ? "" : status === "no-coverage" ? "Sin cobertura" : status === "overzoom" ? "Resolución limitada" : status === "unavailable" ? "WebGL no disponible" : "Desactivado";

  const setLayerVisibility = (id: CartographicLayerId, visible: boolean) => {
    if (visible) activeSelection.includeLayer(id);
    setVisible(id, visible);
  };
  const removeActiveLayer = (id: CartographicLayerId) => {
    setVisible(id, false);
    activeSelection.removeLayer(id);
  };
  const handleVisualLayerCardClick = (id: CartographicLayerId) => {
    if (isVisible(id)) removeActiveLayer(id);
    else setLayerVisibility(id, true);
  };
  const renderOpacity = (label: string, id: string, value: number, onChange: (value: number) => void, max = 100) => (
    <label className="topographic-opacity" htmlFor={id}>
      <span>{label}</span><output>{value}%</output>
      <input id={id} type="range" min="0" max={max} step="5" value={value} onChange={(event) => onChange(Number(event.currentTarget.value))} />
    </label>
  );

  const renderSettings = (id: CartographicLayerId) => {
    if (id === SOLAR_CARTOGRAPHIC_LAYER_ID) {
      const product = props.solarSelectedProduct;
      const legend = product?.cartographic.legend;
      const recoveryAction = solarPublicationRecoveryAction(product, props.solarWmsStatus);
      const wmsLabel = props.solarWmsStatus === "loading" ? "Cargando mapa…"
        : props.solarWmsStatus === "image-received" ? "Imagen recibida; cobertura de píxeles desconocida"
          : props.solarWmsStatus === "within-extent" ? "Dentro de la extensión del producto"
            : props.solarWmsStatus === "outside-extent" ? "Fuera de la extensión de este producto"
              : props.solarWmsStatus === "error" ? "No se pudo cargar el servicio cartográfico"
                : props.solarWmsStatus === "publication-unavailable" ? "Publicación cartográfica no disponible"
                  : "Desactivada";
      const solarStatusLabel = props.solarWmsStatus === "loading" ? ""
        : props.solarWmsStatus === "image-received" ? "Cobertura no verificada"
          : props.solarWmsStatus === "within-extent" ? "Disponible"
            : props.solarWmsStatus === "outside-extent" ? "Fuera de cobertura"
              : props.solarWmsStatus === "error" ? "Error de conexión"
                : props.solarWmsStatus === "publication-unavailable" ? "Sin publicación"
                  : "Desactivada";
      const catalogMessage = props.solarCatalog.status === "loading" ? props.solarCatalog.message
        : props.solarCatalog.status === "available" ? null : props.solarCatalog.message;
      return <div className="layer-active-settings solar-layer-settings">
        <label className="exploration-elevation-mode" htmlFor="solar-source"><span>Fuente</span>
          <select id="solar-source" value={props.solarSource} onChange={(event) => props.onSolarSourceChange(event.currentTarget.value as SolarSource)}>
            <option value="ERA5">ERA5</option><option value="SARAH3">SARAH3</option>
          </select>
        </label>
        <label className="exploration-elevation-mode" htmlFor="solar-plane"><span>Plano</span>
          <select id="solar-plane" value={props.solarPlane} onChange={(event) => props.onSolarPlaneChange(event.currentTarget.value as SolarPlane)}>
            <option value="horizontal">Horizontal</option><option value="optimal_surface_tilt">Inclinación óptima</option>
          </select>
        </label>
        {catalogMessage && <div className="solar-catalog-status" role={props.solarCatalog.status === "loading" ? "status" : "alert"}>
          <span>{catalogMessage}</span>
          {props.solarCatalog.status !== "loading" && <Button variant="outline" size="small" onClick={props.solarCatalog.refresh}><RefreshCw size={13} />Actualizar catálogo</Button>}
        </div>}
        {product && <>
          <div className="layer-status-line" data-state={props.solarWmsStatus === "error" || props.solarWmsStatus === "publication-unavailable" ? "error" : props.solarWmsStatus}>
            <span className="topography-state" role={props.solarWmsStatus === "error" || props.solarWmsStatus === "publication-unavailable" ? "alert" : "status"}>
              {product.availability.verified ? solarStatusLabel : "Producto sin verificar"}
            </span>
            <InfoTip label="Estado y procedencia del producto solar">
              <span>{product.availability.message}</span>
              <span>{wmsLabel}</span>
              <span>Periodo: {product.period} · Resolución: {solarResolutionNumber.format(product.grid_resolution_degrees)}°.</span>
              <span>Cobertura: {solarExtentNumber.format(product.geographic_extent.west)}°–{solarExtentNumber.format(product.geographic_extent.east)}° lon., {solarExtentNumber.format(product.geographic_extent.south)}°–{solarExtentNumber.format(product.geographic_extent.north)}° lat.</span>
              <span>La leyenda conserva los valores publicados; NoData es transparente y la cobertura del producto no confirma cada píxel. Esta capa visual no altera el análisis DSS.</span>
              <a className="solar-provenance-link" href={product.provenance_url} target="_blank" rel="noreferrer">Consultar procedencia</a>
            </InfoTip>
          </div>
          {recoveryAction === "retry-wms" && <Button variant="outline" size="small" onClick={props.onSolarRetry}><RefreshCw size={13} />Reintentar mapa</Button>}
          {recoveryAction === "refresh-catalog" && <div className="solar-catalog-status" role="status">
            <span>La capa WMS no está publicada o verificada. Puedes volver a consultar el catálogo.</span>
            <Button variant="outline" size="small" onClick={props.solarCatalog.refresh}><RefreshCw size={13} />Actualizar catálogo</Button>
          </div>}
          <span className="map-source-attribution">{product.attribution} · {product.license}</span>
          {legend && <div className="solar-legend" aria-label={`Leyenda: ${solarUnitLabel(legend.unit)}`}>
            <span className="elevation-legend-title">Irradiación · {solarUnitLabel(legend.unit)}</span>
            <i className="solar-legend__band" style={{ background: solarLegendGradient(legend) }} aria-hidden="true" />
            <div className="solar-legend__values">
              {legend.stops.map((stop, index) => <span key={stop.value} aria-label={`${solarNumber.format(stop.value)} ${solarUnitLabel(legend.unit)}`} style={{ left: `${solarLegendStopPosition(legend, stop)}%`, top: `${index % 2 ? 10 : 0}px` }}>{solarNumber.format(stop.value)}</span>)}
            </div>
          </div>}
          {renderOpacity("Opacidad", "solar-opacity", props.solarOpacity, props.onSolarOpacityChange)}
        </>}
      </div>;
    }
    if (id === "high-resolution-imagery") return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="high-resolution-mode"><span>Fuente</span>
        <select id="high-resolution-mode" value={props.highResolutionMode} onChange={(event) => props.onHighResolutionModeChange(event.currentTarget.value as HighResolutionImageryMode)}>
          <option value="automatic">Automática · mejor disponible</option>
          <option value="sentinel2024">Sentinel-2 Cloudless · mundial</option>
          <option value="pnoa">PNOA · España</option>
        </select>
      </label>
      <span className={"topography-state topography-state--" + props.highResolutionStatus} role="status">
        {props.highResolutionStatus === "loading" ? "" : props.highResolutionStatus === "available" ? "Disponible" : props.highResolutionStatus === "partial" ? "Cobertura parcial" : props.highResolutionStatus === "no-coverage" ? "Sin cobertura" : props.highResolutionStatus === "error" ? "Error de conexión" : "Desactivada"}
      </span>
      <InfoTip label="Información de imágenes satelitales">
        {visibleSource
          ? sourceName + " · " + sourceResolution + " · " + HIGH_RESOLUTION_IMAGERY[visibleSource].period + " · " + sourceAttribution + " · " + HIGH_RESOLUTION_IMAGERY[visibleSource].license + ". "
          : "No se ha resuelto una fuente para esta ubicación y escala. "}
        {props.highResolutionStatus === "error" && " La nueva fuente no se pudo cargar; se conserva la imagen anterior."}
        Sentinel-2 Cloudless ofrece cobertura mundial nominal de 10 m. PNOA aporta ortofotografía de 15–25 cm en hojas publicadas de España. Al ampliar más allá del zoom nativo se reutiliza la tesela disponible, sin añadir detalle. La imagen RGB es solo visual y no sustituye bandas originales para análisis.
      </InfoTip>
      {renderOpacity("Opacidad", "high-resolution-opacity", props.highResolutionOpacity, props.onHighResolutionOpacityChange)}
    </div>;

    if (id === "nasa-observation") {
      const latestDate = props.nasaDates.at(-1) ?? null;
      const hasError = props.nasaDateError || props.nasaStatus === "error";
      return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="nasa-product"><span>Producto</span>
        <select id="nasa-product" value={props.nasaProduct} onChange={(event) => props.onNasaProductChange(event.currentTarget.value as NasaGibsProductId)}>
          {(Object.entries(NASA_GIBS_PRODUCTS) as Array<[NasaGibsProductId, (typeof NASA_GIBS_PRODUCTS)[NasaGibsProductId]]>).map(([productId, product]) => <option key={productId} value={productId}>{product.title}</option>)}
        </select>
      </label>
      <label className="exploration-elevation-mode" htmlFor="nasa-date"><span>Fecha</span>
        <input id="nasa-date" type="date" value={props.requestedNasaDate === "latest" ? props.effectiveNasaDate ?? "" : props.requestedNasaDate} min={props.nasaDates[0]} max={props.nasaDates[latestAvailableIndex]} disabled={props.nasaDateLoading || props.nasaDateError || props.nasaDateCatalogEmpty || props.nasaDates.length === 0} onChange={(event) => props.onNasaDateChange(event.currentTarget.value)} />
      </label>
      <NasaDateContext latestDate={latestDate} effectiveDate={props.effectiveNasaDate} notice={props.nasaDateNotice} />
      <div className="nasa-date-controls">
        <Button variant="outline" size="small" onClick={() => props.onNasaDateStep(-1)} disabled={currentDateIndex <= 0}><ChevronLeft size={14} />Fecha anterior</Button>
        <Button variant="outline" size="small" onClick={() => props.onNasaDateStep(1)} disabled={currentDateIndex < 0 || currentDateIndex >= latestAvailableIndex}>Siguiente <ChevronRight size={14} /></Button>
        <Button variant="ghost" size="small" disabled={props.nasaDateLoading || props.nasaDates.length === 0} onClick={() => props.onNasaDateChange("latest")}>Última disponible</Button>
      </div>
      <div className="nasa-status-line" data-state={hasError ? "error" : props.nasaStatus}>
        <span className="topography-state" role={hasError ? "alert" : "status"}>{isLayerLoading(id) && props.nasaStatus === "loading" && !props.nasaDateLoading ? "" : nasaStatusLabel(props.nasaStatus, props.nasaDateLoading, props.nasaDateError, props.nasaDateCatalogEmpty, props.nasaDateIsAvailable)}</span>
        <NasaCoverageInfo status={props.nasaStatus} latestDate={latestDate} effectiveDate={props.effectiveNasaDate} notice={props.nasaDateNotice} errorMessage={props.nasaDateErrorMessage} />
      </div>
      {hasError && <Button variant="outline" size="small" onClick={props.onNasaRetry}><RefreshCw size={13} />Reintentar</Button>}
      <span className="map-source-attribution">NASA GIBS · ESDIS</span>
      {renderOpacity("Opacidad", "nasa-opacity", props.nasaOpacity, props.onNasaOpacityChange)}
    </div>;
    }

    if (id.startsWith("topography:")) {
      const layerId = id.slice(11) as TopographicLayerId;
      return <div className="layer-active-settings">
        <span className="topography-state" role="status">{statusLabel(props.terrainStatus)}</span>
        {layerId === "hillshade"
          ? renderOpacity("Intensidad del sombreado", "terrain-hillshade-opacity", props.topographicOpacities.hillshade, (value) => props.onTopographicOpacityChange("hillshade", value), 75)
          : renderOpacity("Opacidad", "topography-" + layerId + "-opacity", props.topographicOpacities[layerId], (value) => props.onTopographicOpacityChange(layerId, value))}
        {layerId === "elevation" && <>
          <label className="exploration-elevation-mode" htmlFor="exploration-elevation-mode"><span>Escala de color</span>
            <select id="exploration-elevation-mode" value={props.elevationMode} onChange={(event) => props.onElevationModeChange(event.currentTarget.value as ExplorationElevationMode)}>
              <option value="absolute">Absoluta</option><option value="adaptive">Adaptativa</option>
            </select>
          </label>
          <div className="exploration-elevation-legend" aria-label="Leyenda de elevación en metros">
            <span className="elevation-legend-title">Elevación · m · {props.elevationScale.effectiveMode === "adaptive" ? "adaptativa" : "absoluta"}</span>
            <div className="exploration-elevation-legend__band"><span>Océano</span><i style={{ background: elevationGradientOcean }} /><div className="exploration-elevation-legend__values"><span>≤ {Math.round(ABSOLUTE_ELEVATION_MIN_M)} m</span><span>0 m</span></div></div>
            <div className="exploration-elevation-legend__band"><span>Terreno</span><i style={{ background: props.elevationScale.effectiveMode === "adaptive" ? elevationGradientAdaptive : elevationGradientAbsolute }} /><div className="exploration-elevation-legend__values"><span>{props.elevationScale.effectiveMode === "adaptive" ? Math.round(props.elevationScale.minM) + " m" : "0 m"}</span><span>{props.elevationScale.effectiveMode === "adaptive" ? Math.round(props.elevationScale.maxM) + " m" : "≥ " + Math.round(ABSOLUTE_ELEVATION_MAX_M) + " m"}</span></div></div>
            {adaptiveFallback && <span className="elevation-legend-note">Muestras insuficientes; se mantiene la escala absoluta.</span>}
            {props.elevationScale.requestedMode === "adaptive" && <Button variant="ghost" size="small" onClick={props.onRefreshElevationScale}><ChevronRight size={13} />Recalcular</Button>}
          </div>
        </>}
        {layerId === "slope" && <div className="terrain-theme-legend"><span className="elevation-legend-title">Pendiente · %</span>{SLOPE_CLASSES.map((item) => <div className="terrain-theme-legend__row" key={item.label}><i style={{ background: item.color }} /><span>{item.label}</span></div>)}</div>}
        {layerId === "aspect" && <div className="terrain-aspect-legend"><span className="elevation-legend-title">Orientación · azimut</span><div className="terrain-aspect-compass" role="img" aria-label="Rosa de orientación de laderas">{ASPECT_CLASSES.map((item) => <span key={item.direction} style={{ backgroundColor: item.color }}>{item.direction}</span>)}</div><span className="terrain-aspect-flat"><i style={{ backgroundColor: ASPECT_FLAT_COLOR }} />Plana / sin orientación</span></div>}
        <InfoTip label={"Información de " + TOPOGRAPHIC_LAYERS[layerId].title}>{TOPOGRAPHIC_LAYERS[layerId].description + " · Fuente mundial Mapzen Terrain Tiles; el detalle real está disponible hasta zoom 15."}</InfoTip>
      </div>;
    }

    if (id === GLOBAL_CONTOUR_LAYER.id) return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="global-contour-interval"><span>Equidistancia</span>
        <select id="global-contour-interval" value={props.contourInterval} onChange={(event) => props.onContourIntervalChange(event.currentTarget.value === "auto" ? "auto" : Number(event.currentTarget.value) as Exclude<GlobalContourInterval, "auto">)}>
          <option value="auto">Automática</option><option value="5">5 m</option><option value="10">10 m</option>
          <option value="20">20 m</option><option value="50">50 m</option><option value="100">100 m</option><option value="200">200 m</option>
        </select>
      </label>
      <span className="topography-state" role="status">{props.contourStatus === "loading" ? isLayerLoading(id) ? "" : "Calculando en la vista actual…"
        : props.contourStatus === "available" ? "Disponible" : props.contourStatus === "partial" ? "Cobertura parcial"
          : props.contourStatus === "no-data" ? "Sin elevación válida en esta zona" : props.contourStatus === "error" ? "No se pudieron calcular"
            : "Desactivadas"}</span>
      <label className="exploration-elevation-mode" htmlFor="global-contour-color"><span>Color</span>
        <select id="global-contour-color" value={props.contourLineColor} onChange={(event) => props.onContourLineColorChange(event.currentTarget.value)}>
          <option value="#263b45">Grafito</option><option value="#f6f0dc">Marfil</option><option value="#d65b42">Terracota</option>
        </select>
      </label>
      {renderOpacity("Opacidad", "global-contour-opacity", props.contourOpacity, props.onContourOpacityChange)}
      <label className="topographic-opacity" htmlFor="global-contour-width"><span>Grosor</span><output>{props.contourLineWidth.toFixed(1)} px</output>
        <input id="global-contour-width" type="range" min="0.5" max="3" step="0.25" value={props.contourLineWidth} onChange={(event) => props.onContourLineWidthChange(Number(event.currentTarget.value))} />
      </label>
      <div className="layer-switch-setting"><span>Curvas maestras</span><Switch checked={props.contourMajorLines} onCheckedChange={props.onContourMajorLinesChange} aria-label="Resaltar curvas maestras" /></div>
      <div className="layer-switch-setting"><span>Etiquetas de cota</span><Switch checked={props.contourLabels} onCheckedChange={props.onContourLabelsChange} aria-label="Mostrar etiquetas de cota" /></div>
      <InfoTip label="Procedencia de las curvas">{GLOBAL_CONTOUR_LAYER.source} · DEM visual generalizado hasta zoom 15. Las líneas se calculan para las teselas visibles; el intervalo automático cambia con la escala. Los huecos sin elevación quedan sin curva y no se extrapola detalle.{props.contourResolution ? " Resolución actual: " + props.contourResolution + "." : ""}</InfoTip>
    </div>;

    const overlayId = id.slice(11) as GeographicOverlayId;
    const overlay = GEOGRAPHIC_OVERLAYS[overlayId];
    return <div className="layer-active-settings">
      {!props.overlayAvailability[overlayId] && <span className="layer-unavailable">Servicio no disponible</span>}
      {renderOpacity("Opacidad", "geographic-" + overlayId + "-opacity", props.overlayOpacities[overlayId], (value) => props.onOverlayOpacityChange(overlayId, value))}
      <InfoTip label={"Información de " + overlay.title}>{overlay.description + " · Cartografía mundial Natural Earth servida por QGIS Server."}</InfoTip>
    </div>;
  };

  const visualItems: Array<{ id: CartographicLayerId; title: string; preview: string; subtitle: string; info: string }> = [
    { id: "high-resolution-imagery", title: "Satélite", preview: "satellite", subtitle: props.highResolutionSource ? sourceName : "Mosaico mundial / ortofoto", info: visibleSource ? sourceName + " · " + sourceResolution + " · " + HIGH_RESOLUTION_IMAGERY[visibleSource].period + " · " + sourceAttribution + " · " + HIGH_RESOLUTION_IMAGERY[visibleSource].license + ". La imagen es visual y no sustituye las bandas originales para análisis." : "No se ha resuelto una fuente para esta ubicación y escala." },
    { id: "nasa-observation", title: "NASA", preview: "nasa", subtitle: props.nasaProduct === "viirs" ? "VIIRS · 375 m" : "MODIS · 250 m", info: "NASA GIBS · ESDIS · " + (props.effectiveNasaDate ?? "fecha pendiente") + " · " + NASA_GIBS_PRODUCTS[props.nasaProduct].resolution + ". Observación diaria; puede tener nubes y huecos orbitales." },
    ...(mode === "2d" || mode === "3d" ? [{
      id: SOLAR_CARTOGRAPHIC_LAYER_ID,
      title: "Energía solar",
      preview: "solar",
      subtitle: props.solarSelectedProduct ? `${props.solarSource} · ${props.solarPlane === "horizontal" ? "Horizontal" : "Óptima"}` : props.solarCatalog.status === "loading" ? "Consultando catálogo" : "No disponible",
      info: "Irradiación anual publicada como capa WMS; la tesela conserva el estilo y la transparencia del producto. Es solo cartografía y no se utiliza para análisis.",
    }] : []),
    ...layerNames.filter((id) => mode === "2d" || id === "hillshade").map((id) => ({
      id: ("topography:" + id) as CartographicLayerId,
      title: TOPOGRAPHIC_LAYERS[id].title,
      preview: "terrain-" + id,
      subtitle: id === "hillshade" ? "Sombreado" : id === "elevation" ? "Metros" : id === "slope" ? "Porcentaje" : "Azimut",
      info: mode === "3d"
        ? "Sombreado derivado del mismo DEM que forma el terreno. La intensidad controla hillshade-exaggeration; MapLibre no ofrece opacidad independiente para esta capa. El visor global 3D tampoco colorea el DEM por elevación ni calcula pendientes u orientación."
        : TOPOGRAPHIC_LAYERS[id].description + " · Mapzen Terrain Tiles.",
    })),
  ];

  return <div className="cartographic-layer-panel">
    {mode === "2d" && <section className="layer-section" aria-labelledby="base-layers-title">
      <h2 className="eyebrow" id="base-layers-title">MAPAS BASE</h2>
      <div className="base-map-selector" role="radiogroup" aria-label="Mapa base">
        <div className="base-map-options">
          {BASE_OPTIONS.map((option) => {
            const selected = baseMap === option.id;
            const vectorId = option.id in OPEN_FREE_MAP_STYLES ? option.id as OpenFreeMapId : null;
            const vectorStatus = vectorId ? openFreeMapStatus[vectorId] : "idle";
            const subtitle = selected && vectorStatus === "loading" ? "Cargando…" : selected && vectorStatus === "error" ? "No disponible" : selected && option.id === "qgis" && qgisUnavailable ? "Servicio no disponible" : null;
            return <button key={option.id} type="button" className={"base-map-option base-map-option--" + option.id} role="radio" aria-checked={selected} title={option.description} onClick={() => props.onBaseMapChange(option.id)}>
              <span className={"base-map-preview base-map-preview--" + option.id} aria-hidden="true" />
              {selected && vectorStatus === "loading" && <span className="base-map-indicator base-map-indicator--loading" aria-hidden="true" />}
              <span className="base-map-title">{option.title}</span>{subtitle && <span className="base-map-status">{subtitle}</span>}
            </button>;
          })}
        </div>
      </div>
      {baseMapNotice && <p className="panel-description" role="status">{baseMapNotice}</p>}
    </section>}

    <section className="layer-section visual-layer-section" aria-labelledby="visual-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="visual-layers-title">CAPAS VISUALES</h2>
        <InfoTip label="Acerca de las capas visuales">Las capas visuales se combinan entre sí. Las geometrías dibujadas y alternativas permanecen encima.</InfoTip>
      </div>
      <div className="visual-layer-grid">
        {visualItems.map((item) => <div className="visual-layer-card-wrap" key={item.id}>
          <button type="button" className={"visual-layer-card" + (isVisible(item.id) ? " is-active" : "")} aria-pressed={isVisible(item.id)} aria-label={(isVisible(item.id) ? "Retirar " + item.title + " de Capas activas" : "Activar " + item.title)} disabled={item.id === SOLAR_CARTOGRAPHIC_LAYER_ID && !props.solarSelectedProduct?.cartographic.available} onClick={() => handleVisualLayerCardClick(item.id)}>
            <span className={"base-map-preview base-map-preview--" + item.preview} aria-hidden="true" />
            <span className="visual-layer-card__copy"><strong>{item.title}</strong><small>{item.subtitle}</small></span>
            <span className="visual-layer-card__state" aria-hidden="true">{isVisible(item.id) ? "●" : ""}</span>
          </button>
          <InfoTip label={"Información de " + item.title}>{item.info}</InfoTip>
        </div>)}
      </div>
      {props.solarCatalog.status === "available" && solarPublicationRecoveryAction(props.solarSelectedProduct, props.solarWmsStatus) === "refresh-catalog" && <div className="visual-layer-summary solar-catalog-status"><span>La publicación seleccionada no está disponible.</span><InfoTip label="Estado de publicación solar">El catálogo distingue productos instalados, pendientes de verificar y publicados en el visor.</InfoTip><Button variant="ghost" size="small" onClick={props.solarCatalog.refresh}><RefreshCw size={13} />Actualizar catálogo</Button></div>}
      {props.solarCatalog.status !== "available" && <div className="visual-layer-summary solar-catalog-status"><span>{props.solarCatalog.message}</span><Button variant="ghost" size="small" onClick={props.solarCatalog.refresh}><RefreshCw size={13} />Actualizar</Button></div>}
    </section>

    {mode === "2d" && <section className="layer-section geographic-layer-section" aria-labelledby="geographic-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="geographic-layers-title">INFORMACIÓN GEOGRÁFICA</h2><InfoTip label="Acerca de la información geográfica">Capas vectoriales de referencia. Se pueden combinar con cualquier mapa base.</InfoTip></div>
      <div className="overlay-layer-list">{overlayNames.map((id) => {
        const layer = GEOGRAPHIC_OVERLAYS[id];
        const Icon = id === "boundaries" ? ScanLine : id === "localities" ? MapPinned : id === "rivers" ? Waves : Droplets;
        return <div className="overlay-layer-row" key={id}>
          <span className={"overlay-symbol overlay-symbol--" + id} aria-hidden="true"><Icon size={15} /></span>
          <span className="layer-copy"><span className="layer-title">{layer.title}</span></span>
          {!props.overlayAvailability[id] && <span className="layer-unavailable">No disponible</span>}
          <Switch checked={props.overlayVisibility[id]} onCheckedChange={(visible) => setLayerVisibility(`geographic:${id}`, visible)} aria-label={(props.overlayVisibility[id] ? "Ocultar " : "Mostrar ") + layer.title} />
        </div>;
      })}
        <div className="overlay-layer-row">
          <span className="overlay-symbol overlay-symbol--contours" aria-hidden="true"><ScanLine size={15} /></span>
          <span className="layer-copy"><span className="layer-title">{GLOBAL_CONTOUR_LAYER.title}</span></span>
          <Switch checked={props.contoursVisible} onCheckedChange={(visible) => setLayerVisibility(GLOBAL_CONTOUR_LAYER.id, visible)} aria-label={(props.contoursVisible ? "Ocultar " : "Mostrar ") + GLOBAL_CONTOUR_LAYER.title} />
        </div>
      </div>
    </section>}

    <section className="layer-section active-layer-order" aria-labelledby="active-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="active-layers-title">CAPAS ACTIVAS</h2><span className="active-layer-count">{activeLayers.length}</span></div>
      {activeLayers.length === 0 ? <p className="panel-description">Activa una capa para ajustar su visualización.</p> : <>
        <div className="active-layer-list" ref={layerReorder.listRef}>{layerReorder.orderedLayers.map((id, index) => <div key={id} className="active-layer-card" data-layer-id={id} data-visible={isVisible(id) ? "true" : "false"} data-loading={isLayerLoading(id) ? isLayerUncertain(id) ? "uncertain" : "true" : undefined} data-dragging={layerReorder.dragging === id ? "true" : undefined} data-drop-target={layerReorder.dropTarget === id ? "true" : undefined} onDragOver={(event) => layerReorder.dragOver(id, event)} onDrop={(event) => layerReorder.dropOn(id, event)}>
          <details className="active-layer-accordion">
            <summary><ActiveLayerDragHandle label={activeLabel(id)} isDragging={layerReorder.dragging === id} onDragStart={() => layerReorder.startDragging(id)} onDragEnd={layerReorder.endDragging} /><span>{activeLabel(id)}</span>{isLayerLoading(id) && (isLayerUncertain(id)
              ? <span className="active-layer-loading-uncertain" title="Carga sin confirmar"><Clock3 size={13} aria-hidden="true" /></span>
              : <LoaderCircle className="active-layer-loading-spinner" size={13} aria-hidden="true" />)}</summary>
            {renderSettings(id)}
          </details>
          <div className="active-layer-actions">
            <Switch checked={isVisible(id)} onCheckedChange={(visible) => setVisible(id, visible)} aria-label={(isVisible(id) ? "Desactivar " : "Activar ") + activeLabel(id)} />
            <Button variant="ghost" size="icon" className="active-layer-remove" aria-label={"Retirar " + activeLabel(id) + " de Capas activas"} title="Retirar de Capas activas" onClick={() => removeActiveLayer(id)}><Trash2 size={14} /></Button>
            <Button variant="ghost" size="icon" aria-label={"Bajar " + activeLabel(id)} disabled={index === layerReorder.orderedLayers.length - 1} onClick={() => { const neighbor = layerReorder.orderedLayers[index + 1]; if (neighbor) props.onReorderLayer(id, neighbor); }}><ChevronDown size={14} /></Button>
            <Button variant="ghost" size="icon" aria-label={"Subir " + activeLabel(id)} disabled={index === 0} onClick={() => { const neighbor = layerReorder.orderedLayers[index - 1]; if (neighbor) props.onReorderLayer(id, neighbor); }}><ChevronUp size={14} /></Button>
          </div>
        </div>)}</div>
      </>}
    </section>
  </div>;
}

function IsolatedTerrainLayerPanel({ props }: { props: IsolatedProps }) {
  const layers = props.isolated;
  const geographicIds = Object.keys(GEOGRAPHIC_OVERLAYS) as GeographicOverlayId[];
  const visible = (id: CartographicLayerId) => id === "high-resolution-imagery"
    ? layers.imageryVisible
    : id === "nasa-observation"
      ? layers.nasaVisible
      : id === SOLAR_CARTOGRAPHIC_LAYER_ID
        ? layers.solarVisible
        : id.startsWith("topography:")
          ? layers.topographicVisibility[id.slice(11) as TopographicLayerId]
        : id === GLOBAL_CONTOUR_LAYER.id
        ? layers.contoursVisible
        : id.startsWith("geographic:") ? layers.overlayVisibility[id.slice(11) as GeographicOverlayId] : false;
  const setVisible = (id: CartographicLayerId, value: boolean) => {
    if (id === "topography:elevation" && !value && layers.topographicElevationRequired) return;
    if (id === "high-resolution-imagery") layers.onImageryVisibleChange(value);
    else if (id === "nasa-observation") layers.onNasaVisibleChange(value);
    else if (id === SOLAR_CARTOGRAPHIC_LAYER_ID) layers.onSolarVisibleChange(value);
    else if (id.startsWith("topography:")) layers.onTopographicVisibilityChange(id.slice(11) as TopographicLayerId, value);
    else if (id === GLOBAL_CONTOUR_LAYER.id) layers.onContoursVisibleChange(value);
    else if (id.startsWith("geographic:")) layers.onOverlayVisibilityChange(id.slice(11) as GeographicOverlayId, value);
  };
  const visibleLayerIds = layers.layerOrder.filter(visible);
  const activeSelection = useActiveLayerSelection(
    ISOLATED_LAYER_SELECTION_PREFERENCE,
    visibleLayerIds,
    layers.topographicElevationRequired ? "topography:elevation" : null,
  );
  const activeLayers = layers.layerOrder.filter((id) => activeSelection.selectedLayerIds.has(id));
  const layerReorder = useActiveLayerReordering(activeLayers, layers.onReorderLayer);
  const presentedLayerLoads = usePresentedLayerLoading(layers.loadingLayers, activeLayers.filter(visible));
  const isLayerLoading = (id: CartographicLayerId) => presentedLayerLoads.has(id);
  const isLayerUncertain = (id: CartographicLayerId) => presentedLayerLoads.get(id)?.uncertain === true;
  const setLayerVisibility = (id: CartographicLayerId, value: boolean) => {
    if (value) activeSelection.includeLayer(id);
    setVisible(id, value);
  };
  const removeActiveLayer = (id: CartographicLayerId) => {
    if (id === "topography:elevation" && layers.topographicElevationRequired) return;
    setVisible(id, false);
    activeSelection.removeLayer(id);
  };
  const handleVisualLayerCardClick = (id: CartographicLayerId) => {
    if (visible(id)) removeActiveLayer(id);
    else setLayerVisibility(id, true);
  };
  const renderOpacity = (label: string, id: string, value: number, onChange: (value: number) => void) => (
    <label className="topographic-opacity" htmlFor={id}>
      <span>{label}</span><output>{value}%</output>
      <input id={id} type="range" min="0" max="100" step="5" value={value} onChange={(event) => onChange(Number(event.currentTarget.value))} />
    </label>
  );
  const statusLabel = (status: IsolatedProps["isolated"]["nasaStatus"] | HighResolutionImageryStatus) => status === "loading" ? ""
    : status === "available" ? "Disponible" : status === "partial" ? "Cobertura parcial"
      : status === "unavailable" ? "Sin cobertura" : status === "no-observations" ? "Sin observaciones" : status === "unverified" ? "Cobertura no verificable" : status === "error" ? "Error de conexión" : "Desactivada";
  const renderSettings = (id: CartographicLayerId) => {
    if (id.startsWith("topography:")) {
      const layerId = id.slice(11) as TopographicLayerId;
      return <div className="layer-active-settings">
        <span className="topography-state" role="status">{layers.topographicStatus[layerId]}</span>
        {layerId === "elevation" && <>
          <div className="isolated-terrain-theme-options" role="group" aria-label="Escala cromática de elevación">
            <button type="button" aria-pressed={layers.topographicElevationScaleMode === "relative"} onClick={() => layers.onTopographicElevationScaleModeChange("relative")}>Relativa</button>
            <button type="button" aria-pressed={layers.topographicElevationScaleMode === "absolute"} onClick={() => layers.onTopographicElevationScaleModeChange("absolute")}>Absoluta</button>
          </div>
        </>}
        {renderOpacity("Opacidad", `isolated-topography-${layerId}-opacity`, layers.topographicOpacities[layerId], (value) => layers.onTopographicOpacityChange(layerId, value))}
        {layerId === "elevation"
          ? <InfoTip label="Escalas de elevación">Relativa reparte los colores entre las cotas mínima y máxima de esta superficie. Absoluta usa la escala fija del DEM. La escala cambia solo los colores: no modifica la altura de la malla ni el análisis.{layers.topographicElevationRequired ? " Debe permanecer activa porque es la única capa visual." : ""}</InfoTip>
          : <InfoTip label={`Información de ${TOPOGRAPHIC_LAYERS[layerId].title}`}>{layers.topographicInfo[layerId]}</InfoTip>}
      </div>;
    }
    if (id === SOLAR_CARTOGRAPHIC_LAYER_ID) {
      const product = layers.solarProduct;
      const legend = product?.cartographic.legend;
      return <div className="layer-active-settings">
        <span className="topography-state" role="status">{statusLabel(layers.solarStatus)}</span>
        {legend && <div className="solar-legend" aria-label={`Leyenda: ${solarUnitLabel(legend.unit)}`}>
          <span className="elevation-legend-title">Irradiación · {solarUnitLabel(legend.unit)}</span>
          <i className="solar-legend__band" style={{ background: solarLegendGradient(legend) }} aria-hidden="true" />
          <div className="solar-legend__values">
            {legend.stops.map((stop, index) => <span key={stop.value} aria-label={`${solarNumber.format(stop.value)} ${solarUnitLabel(legend.unit)}`} style={{ left: `${solarLegendStopPosition(legend, stop)}%`, top: `${index % 2 ? 10 : 0}px` }}>{solarNumber.format(stop.value)}</span>)}
          </div>
          <InfoTip label="Interpretación de la capa solar">La leyenda reproduce los valores y colores publicados; NoData es transparente. La capa es una presentación visual y no sustituye los resultados del análisis.</InfoTip>
        </div>}
        {renderOpacity("Opacidad", "isolated-solar-opacity", layers.solarOpacity, layers.onSolarOpacityChange)}
      </div>;
    }
    if (id === "high-resolution-imagery") return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="isolated-imagery-mode"><span>Fuente</span>
        <select id="isolated-imagery-mode" value={layers.imageryMode} onChange={(event) => layers.onImageryModeChange(event.currentTarget.value as HighResolutionImageryMode)}>
          <option value="automatic">Automática · mejor disponible</option><option value="sentinel2024">Sentinel-2 · mundial</option><option value="pnoa">PNOA · España</option>
        </select>
      </label>
      <span className="topography-state" role="status">{statusLabel(layers.imageryStatus)}</span>
      {renderOpacity("Opacidad", "isolated-imagery-opacity", layers.imageryOpacity, layers.onImageryOpacityChange)}
      <InfoTip label="Fuente de imagen">La imagen es una representación visual y no sustituye los datos originales para análisis.</InfoTip>
    </div>;
    if (id === "nasa-observation") {
      const latestDate = layers.nasaDates.at(-1) ?? null;
      const hasError = layers.nasaDateError || layers.nasaStatus === "error";
      return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="isolated-nasa-product"><span>Producto</span>
        <select id="isolated-nasa-product" value={layers.nasaProduct} onChange={(event) => layers.onNasaProductChange(event.currentTarget.value as NasaGibsProductId)}>
          {(Object.entries(NASA_GIBS_PRODUCTS) as Array<[NasaGibsProductId, (typeof NASA_GIBS_PRODUCTS)[NasaGibsProductId]]>).map(([productId, product]) => <option key={productId} value={productId}>{product.title}</option>)}
        </select>
      </label>
      <label className="exploration-elevation-mode" htmlFor="isolated-nasa-date"><span>Fecha</span>
        <input id="isolated-nasa-date" type="date" value={layers.nasaDate === "latest" ? layers.effectiveNasaDate ?? "" : layers.nasaDate} min={layers.nasaDates[0]} max={layers.nasaDates.at(-1)} disabled={layers.nasaDateLoading || layers.nasaDateError || layers.nasaDateCatalogEmpty || layers.nasaDates.length === 0} onChange={(event) => layers.onNasaDateChange(event.currentTarget.value)} />
      </label>
      <NasaDateContext latestDate={latestDate} effectiveDate={layers.effectiveNasaDate} notice={layers.nasaDateNotice} />
      <div className="nasa-date-controls"><Button variant="ghost" size="small" disabled={layers.nasaDateLoading || layers.nasaDates.length === 0} onClick={() => layers.onNasaDateChange("latest")}>Última disponible</Button></div>
      <div className="nasa-status-line" data-state={hasError ? "error" : layers.nasaStatus}>
        <span className="topography-state" role={hasError ? "alert" : "status"}>{isLayerLoading(id) && layers.nasaStatus === "loading" && !layers.nasaDateLoading ? "" : nasaStatusLabel(layers.nasaStatus, layers.nasaDateLoading, layers.nasaDateError, layers.nasaDateCatalogEmpty, layers.nasaDateIsAvailable)}</span>
        <NasaCoverageInfo status={layers.nasaStatus} latestDate={latestDate} effectiveDate={layers.effectiveNasaDate} notice={layers.nasaDateNotice} errorMessage={layers.nasaDateErrorMessage} />
      </div>
      {hasError && <Button variant="outline" size="small" onClick={layers.onNasaRetry}><RefreshCw size={13} />Reintentar</Button>}
      {renderOpacity("Opacidad", "isolated-nasa-opacity", layers.nasaOpacity, layers.onNasaOpacityChange)}
    </div>;
    }
    if (id === GLOBAL_CONTOUR_LAYER.id) return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="isolated-contour-interval"><span>Equidistancia</span>
        <select id="isolated-contour-interval" value={layers.contourInterval} onChange={(event) => layers.onContourIntervalChange(event.currentTarget.value)}>
          <option value="auto">Automática</option><option value="5">5 m</option><option value="10">10 m</option>
          <option value="20">20 m</option><option value="50">50 m</option><option value="100">100 m</option><option value="200">200 m</option>
        </select>
      </label>
      {layers.contourStatus && <span className="topography-state" role="status">{isLayerLoading(id) && layers.contourStatus.startsWith("Calculando") ? "" : layers.contourStatus}</span>}
      <div className="layer-switch-setting"><span>Curvas maestras</span><Switch checked={layers.contourMajorLines} onCheckedChange={layers.onContourMajorLinesChange} aria-label="Resaltar curvas maestras" /></div>
      {renderOpacity("Opacidad", "isolated-contour-opacity", layers.contourOpacity, layers.onContourOpacityChange)}
      <InfoTip label="Información de curvas de nivel">{GLOBAL_CONTOUR_LAYER.description} · {GLOBAL_CONTOUR_LAYER.source}. Las curvas se calculan sobre la cuadrícula de elevación del modelo; son una ayuda visual, no cartografía topográfica de precisión.</InfoTip>
    </div>;
    const overlayId = id.slice(11) as GeographicOverlayId;
    return <div className="layer-active-settings">
      <span className="topography-state" role="status">{statusLabel(layers.overlayStatus[overlayId])}</span>
      {renderOpacity("Opacidad", `isolated-${overlayId}-opacity`, layers.overlayOpacities[overlayId], (value) => layers.onOverlayOpacityChange(overlayId, value))}
      <InfoTip label={"Información de " + GEOGRAPHIC_OVERLAYS[overlayId].title}>{`${GEOGRAPHIC_OVERLAYS[overlayId].description} · Natural Earth · QGIS Server local.`}</InfoTip>
    </div>;
  };
  const title = (id: CartographicLayerId) => id === "high-resolution-imagery" ? "Satélite"
    : id === "nasa-observation" ? "NASA"
      : id === SOLAR_CARTOGRAPHIC_LAYER_ID ? "Energía solar"
      : id === GLOBAL_CONTOUR_LAYER.id ? GLOBAL_CONTOUR_LAYER.title
      : id.startsWith("topography:") ? TOPOGRAPHIC_LAYERS[id.slice(11) as TopographicLayerId].title
      : id.startsWith("geographic:") ? GEOGRAPHIC_OVERLAYS[id.slice(11) as GeographicOverlayId].title : "Capa";

  return <div className="cartographic-layer-panel cartographic-layer-panel--isolated">
    <section className="layer-section visual-layer-section" aria-labelledby="isolated-visual-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="isolated-visual-layers-title">CAPAS VISUALES</h2>
        <InfoTip label="Capas visuales">Las capas se pueden combinar, ajustar de opacidad y ordenar en la lista de capas activas.</InfoTip>
      </div>
      <div className="visual-layer-grid">
        {([
          { id: "high-resolution-imagery", title: "Satélite", preview: "satellite", subtitle: layers.imagerySource ? HIGH_RESOLUTION_IMAGERY[layers.imagerySource].title : "PNOA / Sentinel-2", info: "Imagen RGB recortada al modelo. " + (layers.imagerySource ? `${HIGH_RESOLUTION_IMAGERY[layers.imagerySource].attribution.replace(/<[^>]+>/g, "")} · ${HIGH_RESOLUTION_IMAGERY[layers.imagerySource].license} · ${HIGH_RESOLUTION_IMAGERY[layers.imagerySource].period}.` : "La fuente efectiva depende de la cobertura y la escala.") },
          { id: "nasa-observation", title: "NASA", preview: "nasa", subtitle: layers.nasaProduct === "viirs" ? "VIIRS · 375 m" : "MODIS · 250 m", info: `NASA GIBS · ESDIS · ${layers.effectiveNasaDate ?? "fecha pendiente"} · ${NASA_GIBS_PRODUCTS[layers.nasaProduct].resolution}. Las observaciones pueden tener huecos orbitales o nubes.` },
          { id: SOLAR_CARTOGRAPHIC_LAYER_ID, title: "Energía solar", preview: "solar", subtitle: layers.solarProduct?.title ?? "No disponible", info: layers.solarProduct ? `${layers.solarProduct.source} · ${layers.solarProduct.plane === "horizontal" ? "Horizontal" : "Inclinación óptima"} · ${layers.solarProduct.cartographic.legend?.unit ?? layers.solarProduct.catalog_unit} · ${layers.solarProduct.attribution} · ${layers.solarProduct.license}.` : "No hay una publicación cartográfica disponible para el producto seleccionado." },
          ...(["hillshade", "elevation", "slope", "aspect"] as TopographicLayerId[]).map((layerId) => ({
            id: `topography:${layerId}` as CartographicLayerId,
            title: TOPOGRAPHIC_LAYERS[layerId].title,
            preview: `terrain-${layerId}`,
            subtitle: layers.topographicAvailability[layerId]
              ? layerId === "hillshade" ? "Sombreado" : layerId === "elevation" ? layers.topographicElevationScaleMode === "relative" ? "Escala relativa" : "Escala absoluta" : layerId === "slope" ? "Porcentaje" : "Azimut"
              : "Sin muestras válidas",
            info: layerId === "elevation" && layers.topographicElevationRequired
              ? "Elevación debe permanecer activa mientras sea la única capa visual."
              : layers.topographicInfo[layerId],
          })),
        ] as Array<{ id: CartographicLayerId; title: string; preview: string; subtitle: string; info: string }>).map((item) => <div className="visual-layer-card-wrap" key={item.id}>
          <button type="button" className={"visual-layer-card" + (visible(item.id) ? " is-active" : "")} aria-pressed={visible(item.id)} aria-label={(visible(item.id) ? "Retirar " + item.title + " de Capas activas" : "Activar " + item.title)} disabled={item.id.startsWith("topography:") ? !layers.topographicAvailability[item.id.slice(11) as TopographicLayerId] || item.id === "topography:elevation" && layers.topographicElevationRequired : item.id === SOLAR_CARTOGRAPHIC_LAYER_ID && !layers.solarProduct?.cartographic.available} onClick={() => handleVisualLayerCardClick(item.id)}>
            <span className={"base-map-preview base-map-preview--" + item.preview} aria-hidden="true" />
            <span className="visual-layer-card__copy"><strong>{item.title}</strong><small>{item.subtitle}</small></span><span className="visual-layer-card__state" aria-hidden="true">{visible(item.id) ? "●" : ""}</span>
          </button>
          <InfoTip label={`Información de ${item.title}`}>{item.info}</InfoTip>
        </div>)}
      </div>
    </section>
    <section className="layer-section geographic-layer-section" aria-labelledby="isolated-geographic-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="isolated-geographic-layers-title">INFORMACIÓN GEOGRÁFICA</h2>
        <InfoTip label="Capas geográficas">Las capas transparentes se combinan de forma independiente sobre la superficie.</InfoTip>
      </div>
      <div className="overlay-layer-list">{geographicIds.map((id) => {
        const Icon = id === "boundaries" ? ScanLine : id === "localities" ? MapPinned : id === "rivers" ? Waves : Droplets;
        return <div className="overlay-layer-row" key={id}>
          <span className={"overlay-symbol overlay-symbol--" + id} aria-hidden="true"><Icon size={15} /></span>
          <span className="layer-copy"><span className="layer-title">{GEOGRAPHIC_OVERLAYS[id].title}</span></span>
          <InfoTip label={`Información de ${GEOGRAPHIC_OVERLAYS[id].title}`}>{`${GEOGRAPHIC_OVERLAYS[id].description} · Natural Earth · QGIS Server local.`}</InfoTip>
          <Switch checked={layers.overlayVisibility[id]} onCheckedChange={(value) => setLayerVisibility(`geographic:${id}`, value)} aria-label={(layers.overlayVisibility[id] ? "Ocultar " : "Mostrar ") + GEOGRAPHIC_OVERLAYS[id].title} />
        </div>;
      })}
        <div className="overlay-layer-row">
          <span className="overlay-symbol overlay-symbol--contours" aria-hidden="true"><ScanLine size={15} /></span>
          <span className="layer-copy"><span className="layer-title">{GLOBAL_CONTOUR_LAYER.title}</span></span>
          <InfoTip label="Información de curvas de nivel">{`${GLOBAL_CONTOUR_LAYER.description} · ${GLOBAL_CONTOUR_LAYER.source}.`}</InfoTip>
          <Switch checked={layers.contoursVisible} onCheckedChange={(value) => setLayerVisibility(GLOBAL_CONTOUR_LAYER.id, value)} aria-label={(layers.contoursVisible ? "Ocultar " : "Mostrar ") + GLOBAL_CONTOUR_LAYER.title} />
        </div>
      </div>
    </section>
    <section className="layer-section active-layer-order" aria-labelledby="isolated-active-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="isolated-active-layers-title">CAPAS ACTIVAS</h2><span className="active-layer-count">{activeLayers.length}</span></div>
      {activeLayers.length === 0 ? <p className="panel-description">Activa una capa para ajustar su visualización.</p> : <div className="active-layer-list" ref={layerReorder.listRef}>{layerReorder.orderedLayers.map((id, index) => <div key={id} className="active-layer-card" data-layer-id={id} data-visible={visible(id) ? "true" : "false"} data-loading={isLayerLoading(id) ? isLayerUncertain(id) ? "uncertain" : "true" : undefined} data-dragging={layerReorder.dragging === id ? "true" : undefined} data-drop-target={layerReorder.dropTarget === id ? "true" : undefined} onDragOver={(event) => layerReorder.dragOver(id, event)} onDrop={(event) => layerReorder.dropOn(id, event)}>
        <details className="active-layer-accordion"><summary><ActiveLayerDragHandle label={title(id)} isDragging={layerReorder.dragging === id} onDragStart={() => layerReorder.startDragging(id)} onDragEnd={layerReorder.endDragging} /><span>{title(id)}</span>{isLayerLoading(id) && (isLayerUncertain(id)
          ? <span className="active-layer-loading-uncertain" title="Carga sin confirmar"><Clock3 size={13} aria-hidden="true" /></span>
          : <LoaderCircle className="active-layer-loading-spinner" size={13} aria-hidden="true" />)}</summary>{renderSettings(id)}</details>
        <div className="active-layer-actions"><Switch checked={visible(id)} disabled={id === "topography:elevation" && layers.topographicElevationRequired} onCheckedChange={(value) => setVisible(id, value)} aria-label={(visible(id) ? "Desactivar " : "Activar ") + title(id)} />
          <Button variant="ghost" size="icon" className="active-layer-remove" aria-label={"Retirar " + title(id) + " de Capas activas"} title="Retirar de Capas activas" disabled={id === "topography:elevation" && layers.topographicElevationRequired} onClick={() => removeActiveLayer(id)}><Trash2 size={14} /></Button>
          <Button variant="ghost" size="icon" aria-label={"Bajar " + title(id)} disabled={index === layerReorder.orderedLayers.length - 1} onClick={() => { const neighbor = layerReorder.orderedLayers[index + 1]; if (neighbor) layers.onReorderLayer(id, neighbor); }}><ChevronDown size={14} /></Button>
          <Button variant="ghost" size="icon" aria-label={"Subir " + title(id)} disabled={index === 0} onClick={() => { const neighbor = layerReorder.orderedLayers[index - 1]; if (neighbor) layers.onReorderLayer(id, neighbor); }}><ChevronUp size={14} /></Button>
        </div>
      </div>)}</div>}
    </section>
  </div>;
}
