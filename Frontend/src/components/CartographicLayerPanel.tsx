import { useState } from "react";
import {
  ChevronDown, ChevronLeft, ChevronRight, ChevronUp, GripVertical, Info,
  MapPinned, ScanLine, Waves, Droplets,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { OPEN_FREE_MAP_STYLES, type BaseMapId, type OpenFreeMapId, type OpenFreeMapStatus } from "@/lib/base-maps";
import {
  GEOGRAPHIC_OVERLAYS, HIGH_RESOLUTION_IMAGERY, highResolutionImageryResolution,
  SATELLITE_IMAGERY_SOURCES, type CartographicLayerId, type GeographicOverlayId,
  type GeographicOverlayVisibility, type HighResolutionImageryMode,
  type HighResolutionImagerySourceId, type HighResolutionImageryStatus, type SatelliteImageryStatus,
} from "@/lib/cartographic-layers";
import { NASA_GIBS_PRODUCTS, type NasaGibsProductId } from "@/lib/nasa-gibs";
import {
  ASPECT_CLASSES, ASPECT_FLAT_COLOR, ABSOLUTE_ELEVATION_MAX_M,
  ABSOLUTE_ELEVATION_MIN_M, ABSOLUTE_ELEVATION_STOPS, ADAPTIVE_LAND_STOPS,
  OCEAN_ELEVATION_STOPS, SLOPE_CLASSES, type ExplorationElevationMode,
  type ExplorationElevationScale, type ExplorationTerrainStatus,
} from "@/lib/exploration-terrain";
import { TOPOGRAPHIC_LAYERS, type TopographicLayerId, type TopographicOpacity, type TopographicVisibility } from "@/lib/topographic-layers";

const BASE_OPTIONS: Array<{ id: BaseMapId; title: string; description: string }> = [
  { id: "positron", title: "Minimalista", description: "Cartografía clara" },
  { id: "dark", title: "Oscuro", description: "Cartografía oscura" },
  { id: "liberty", title: "Detallado", description: "Calles y lugares" },
  { id: "osm", title: "OpenStreetMap", description: "Calles y lugares" },
  { id: "qgis", title: "Crete Valley GIS", description: "Cartografía propia" },
  { id: "none", title: "Sin fondo", description: "Solo capas activas" },
];

type Props = {
  mode?: "2d" | "3d";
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
  requestedNasaDate: string | "latest";
  effectiveNasaDate: string | null;
  nasaDateIsAvailable: boolean;
  nasaDateErrorMessage: string | null;
  onNasaVisibleChange: (visible: boolean) => void;
  onNasaProductChange: (id: NasaGibsProductId) => void;
  onNasaDateChange: (date: string | "latest") => void;
  onNasaDateStep: (step: -1 | 1) => void;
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
};

function InfoTip({ label, children }: { label: string; children: string }) {
  return <details className="layer-info">
    <summary aria-label={label} title={label}><Info size={13} aria-hidden="true" /></summary>
    <span role="tooltip">{children}</span>
  </details>;
}

function elevationGradient(stops: readonly { valueM: number; color: string }[], minimum: number, maximum: number): string {
  const span = maximum - minimum || 1;
  return "linear-gradient(90deg, " + stops.map((stop) =>
    stop.color + " " + Math.max(0, Math.min(100, ((stop.valueM - minimum) / span) * 100)).toFixed(1) + "%",
  ).join(", ") + ")";
}

function activeLabel(id: CartographicLayerId): string {
  if (id === "high-resolution-imagery") return "Satélite";
  if (id === "nasa-observation") return "Observación NASA";
  if (id.startsWith("topography:")) return TOPOGRAPHIC_LAYERS[id.slice(11) as TopographicLayerId].title;
  return GEOGRAPHIC_OVERLAYS[id.slice(11) as GeographicOverlayId].title;
}

export function CartographicLayerPanel(props: Props) {
  const [dragging, setDragging] = useState<CartographicLayerId | null>(null);
  const mode = props.mode ?? "2d";
  const { baseMap, openFreeMapStatus, qgisUnavailable, baseMapNotice } = props;
  const layerNames = Object.keys(TOPOGRAPHIC_LAYERS) as TopographicLayerId[];
  const overlayNames = Object.keys(GEOGRAPHIC_OVERLAYS) as GeographicOverlayId[];
  const isVisible = (id: CartographicLayerId) => id === "high-resolution-imagery"
    ? props.highResolutionVisible
    : id === "nasa-observation"
      ? props.nasaVisible
      : id.startsWith("topography:")
        ? props.topographicVisibility[id.slice(11) as TopographicLayerId]
        : props.overlayVisibility[id.slice(11) as GeographicOverlayId];
  const setVisible = (id: CartographicLayerId, visible: boolean) => {
    if (id === "high-resolution-imagery") props.onHighResolutionVisibleChange(visible);
    else if (id === "nasa-observation") props.onNasaVisibleChange(visible);
    else if (id.startsWith("topography:")) props.onTopographicVisibilityChange(id.slice(11) as TopographicLayerId, visible);
    else props.onOverlayVisibilityChange(id.slice(11) as GeographicOverlayId, visible);
  };
  const visibleForMode = (id: CartographicLayerId) => mode === "2d"
    ? isVisible(id)
    : id === "high-resolution-imagery" || id === "nasa-observation" ? isVisible(id) : false;
  const activeLayers = props.layerOrder.filter((id) => visibleForMode(id));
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
  const statusLabel = (status: ExplorationTerrainStatus) => status === "active" ? "Disponible" : status === "partial" ? "Cobertura parcial" : status === "loading" ? "Cargando…" : status === "no-coverage" ? "Sin datos en esta zona" : status === "overzoom" ? "Detalle disponible hasta zoom 15" : status === "unavailable" ? "WebGL no disponible" : "Desactivado";

  const toggleVisualLayer = (id: CartographicLayerId) => setVisible(id, !isVisible(id));
  const renderOpacity = (label: string, id: string, value: number, onChange: (value: number) => void, max = 100) => (
    <label className="topographic-opacity" htmlFor={id}>
      <span>{label}</span><output>{value}%</output>
      <input id={id} type="range" min="0" max={max} step="5" value={value} onChange={(event) => onChange(Number(event.currentTarget.value))} />
    </label>
  );

  const renderSettings = (id: CartographicLayerId) => {
    if (id === "high-resolution-imagery") return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="high-resolution-mode"><span>Fuente</span>
        <select id="high-resolution-mode" value={props.highResolutionMode} onChange={(event) => props.onHighResolutionModeChange(event.currentTarget.value as HighResolutionImageryMode)}>
          <option value="automatic">Automática · mejor disponible</option>
          <option value="sentinel2024">Sentinel-2 Cloudless · mundial</option>
          <option value="pnoa">PNOA · España</option>
        </select>
      </label>
      <span className={"topography-state topography-state--" + props.highResolutionStatus} role="status">
        {props.highResolutionStatus === "loading" ? "Cargando imagen…" : props.highResolutionStatus === "available" ? "Disponible" : props.highResolutionStatus === "no-coverage" ? "Sin cobertura en esta zona" : props.highResolutionStatus === "error" ? "La fuente falló; se conserva la imagen anterior" : "Desactivada"}
      </span>
      <span className="map-source-attribution">Fuente visible: {sourceName} · {sourceResolution}{visibleSource === "pnoa" ? " · " + HIGH_RESOLUTION_IMAGERY.pnoa.period : visibleSource ? " · " + HIGH_RESOLUTION_IMAGERY.sentinel2024.period : ""}</span>
      {sourceAttribution && <span className="map-source-attribution">{sourceAttribution}</span>}
      <InfoTip label="Información de imágenes satelitales">Sentinel-2 Cloudless ofrece cobertura mundial nominal de 10 m. PNOA aporta ortofotografía de 15–25 cm en hojas publicadas de España. Al ampliar más allá del zoom nativo se reutiliza la tesela disponible, sin añadir detalle. La imagen RGB es solo visual y no sustituye bandas originales para análisis.</InfoTip>
      {renderOpacity("Opacidad", "high-resolution-opacity", props.highResolutionOpacity, props.onHighResolutionOpacityChange)}
    </div>;

    if (id === "nasa-observation") return <div className="layer-active-settings">
      <label className="exploration-elevation-mode" htmlFor="nasa-product"><span>Producto</span>
        <select id="nasa-product" value={props.nasaProduct} onChange={(event) => props.onNasaProductChange(event.currentTarget.value as NasaGibsProductId)}>
          {(Object.entries(NASA_GIBS_PRODUCTS) as Array<[NasaGibsProductId, (typeof NASA_GIBS_PRODUCTS)[NasaGibsProductId]]>).map(([productId, product]) => <option key={productId} value={productId}>{product.title}</option>)}
        </select>
      </label>
      <label className="exploration-elevation-mode" htmlFor="nasa-date"><span>Fecha</span>
        <input id="nasa-date" type="date" value={props.requestedNasaDate === "latest" ? props.effectiveNasaDate ?? "" : props.requestedNasaDate} min={props.nasaDates[0]} max={props.nasaDates[latestAvailableIndex]} onChange={(event) => props.onNasaDateChange(event.currentTarget.value)} />
      </label>
      <div className="nasa-date-controls">
        <Button variant="outline" size="small" onClick={() => props.onNasaDateStep(-1)} disabled={currentDateIndex <= 0}><ChevronLeft size={14} />Fecha anterior</Button>
        <Button variant="outline" size="small" onClick={() => props.onNasaDateStep(1)} disabled={currentDateIndex < 0 || currentDateIndex >= latestAvailableIndex}>Siguiente <ChevronRight size={14} /></Button>
        <Button variant="ghost" size="small" onClick={() => props.onNasaDateChange("latest")}>Última disponible</Button>
      </div>
      <span className="topography-state" role="status">{props.nasaDateLoading ? "Consultando fechas…" : props.nasaDateError ? "No se pudieron consultar; puedes reintentar al cambiar el producto." : props.nasaStatus === "loading" ? "Cargando teselas…" : props.nasaStatus === "available" ? "Disponible" : props.nasaStatus === "error" ? "Sin teselas para esta fecha" : "Desactivada"}</span>
      {props.nasaDateErrorMessage && <span className="panel-description" role="alert">{props.nasaDateErrorMessage}</span>}
      {props.requestedNasaDate !== "latest" && !props.nasaDateIsAvailable && <span className="panel-description" role="status">No hay observación publicada en esta fecha.</span>}
      <span className="map-source-attribution">Observación efectiva: {props.effectiveNasaDate ?? "pendiente"} · {SATELLITE_IMAGERY_SOURCES[props.nasaProduct].resolution}</span>
      <span className="map-source-attribution">NASA GIBS · ESDIS</span>
      <InfoTip label="Información de observación NASA">Son visualizaciones RGB diarias. Nubes, cobertura orbital y procesamiento producen huecos. No se combinan fechas y las imágenes no sirven para calcular índices espectrales.</InfoTip>
      {renderOpacity("Opacidad", "nasa-opacity", props.nasaOpacity, props.onNasaOpacityChange)}
    </div>;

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

    const overlayId = id.slice(11) as GeographicOverlayId;
    const overlay = GEOGRAPHIC_OVERLAYS[overlayId];
    return <div className="layer-active-settings">
      {!props.overlayAvailability[overlayId] && <span className="layer-unavailable">Servicio no disponible</span>}
      {renderOpacity("Opacidad", "geographic-" + overlayId + "-opacity", props.overlayOpacities[overlayId], (value) => props.onOverlayOpacityChange(overlayId, value))}
      <InfoTip label={"Información de " + overlay.title}>{overlay.description + " · Cartografía mundial Natural Earth servida por QGIS Server."}</InfoTip>
    </div>;
  };

  const visualItems: Array<{ id: CartographicLayerId; title: string; preview: string; subtitle: string; info: string }> = [
    { id: "high-resolution-imagery", title: "Satélite", preview: "satellite", subtitle: props.highResolutionSource ? sourceName : "Mosaico mundial / ortofoto", info: "Imagen RGB de Sentinel-2 o PNOA, según cobertura, escala y fuente elegida." },
    { id: "nasa-observation", title: "NASA", preview: "nasa", subtitle: props.nasaProduct === "viirs" ? "VIIRS · 375 m" : "MODIS · 250 m", info: "Observación diaria con fecha explícita; puede tener nubes y huecos orbitales." },
    ...layerNames.filter(() => mode === "2d").map((id) => ({
      id: ("topography:" + id) as CartographicLayerId,
      title: TOPOGRAPHIC_LAYERS[id].title,
      preview: "terrain-" + id,
      subtitle: id === "hillshade" ? "Sombreado" : id === "elevation" ? "Metros" : id === "slope" ? "Porcentaje" : "Azimut",
      info: TOPOGRAPHIC_LAYERS[id].description + " · Mapzen Terrain Tiles.",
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
          <button type="button" className={"visual-layer-card" + (isVisible(item.id) ? " is-active" : "")} aria-pressed={isVisible(item.id)} aria-label={(isVisible(item.id) ? "Desactivar " : "Activar ") + item.title} onClick={() => toggleVisualLayer(item.id)}>
            <span className={"base-map-preview base-map-preview--" + item.preview} aria-hidden="true" />
            <span className="visual-layer-card__copy"><strong>{item.title}</strong><small>{item.subtitle}</small></span>
            <span className="visual-layer-card__state" aria-hidden="true">{isVisible(item.id) ? "●" : ""}</span>
          </button>
          <InfoTip label={"Información de " + item.title}>{item.info}</InfoTip>
        </div>)}
      </div>
      {props.highResolutionVisible && <div className="visual-layer-summary"><span>{sourceName} · {sourceResolution}</span><InfoTip label="Fuente satelital">{props.highResolutionSource ? HIGH_RESOLUTION_IMAGERY[props.highResolutionSource].license + " · " + HIGH_RESOLUTION_IMAGERY[props.highResolutionSource].period : "No se ha resuelto una fuente para esta ubicación y escala."}</InfoTip></div>}
      {props.nasaVisible && <div className="visual-layer-summary"><span>Observación efectiva: {props.effectiveNasaDate ?? "consultando fecha"}</span><InfoTip label="Disponibilidad NASA">La fecha indicada es la observación seleccionada. No se mezclan fechas cuando faltan teselas.</InfoTip></div>}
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
          <Switch checked={props.overlayVisibility[id]} onCheckedChange={(visible) => props.onOverlayVisibilityChange(id, visible)} aria-label={(props.overlayVisibility[id] ? "Ocultar " : "Mostrar ") + layer.title} />
        </div>;
      })}</div>
    </section>}

    <section className="layer-section active-layer-order" aria-labelledby="active-layers-title">
      <div className="layer-section-heading"><h2 className="eyebrow" id="active-layers-title">CAPAS ACTIVAS</h2><span className="active-layer-count">{activeLayers.length}</span></div>
      {activeLayers.length === 0 ? <p className="panel-description">Activa una capa para ajustar su visualización.</p> : <>
        <p className="panel-description">Orden de dibujo de abajo arriba. Arrastra o usa las flechas.</p>
        <div className="active-layer-list">{activeLayers.map((id, index) => <div key={id} className="active-layer-card" draggable onDragStart={() => setDragging(id)} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (dragging && dragging !== id) props.onReorderLayer(dragging, id); setDragging(null); }} onDragEnd={() => setDragging(null)}>
          <details className="active-layer-accordion">
            <summary><GripVertical size={13} aria-hidden="true" /><span>{activeLabel(id)}</span></summary>
            {renderSettings(id)}
          </details>
          <div className="active-layer-actions">
            <Switch checked={isVisible(id)} onCheckedChange={(visible) => setVisible(id, visible)} aria-label={"Desactivar " + activeLabel(id)} />
            <Button variant="ghost" size="icon" aria-label={"Bajar " + activeLabel(id)} disabled={index === 0} onClick={() => props.onMoveLayer(id, -1)}><ChevronDown size={14} /></Button>
            <Button variant="ghost" size="icon" aria-label={"Subir " + activeLabel(id)} disabled={index === activeLayers.length - 1} onClick={() => props.onMoveLayer(id, 1)}><ChevronUp size={14} /></Button>
          </div>
        </div>)}</div>
      </>}
    </section>
  </div>;
}
