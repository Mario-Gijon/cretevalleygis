import { useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, GripVertical, MapPinned, Mountain, Satellite, ScanLine, Waves, Droplets } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { OPEN_FREE_MAP_STYLES, type BaseMapId, type OpenFreeMapId, type OpenFreeMapStatus } from "@/lib/base-maps";
import { GEOGRAPHIC_OVERLAYS, HIGH_RESOLUTION_IMAGERY, highResolutionImageryResolution, SATELLITE_IMAGERY_SOURCES, type CartographicLayerId, type GeographicOverlayId, type GeographicOverlayVisibility, type HighResolutionImageryMode, type HighResolutionImagerySourceId, type HighResolutionImageryStatus, type SatelliteImageryStatus } from "@/lib/cartographic-layers";
import { NASA_GIBS_PRODUCTS, type NasaGibsProductId } from "@/lib/nasa-gibs";
import { ASPECT_CLASSES, ASPECT_FLAT_COLOR, ABSOLUTE_ELEVATION_MAX_M, ABSOLUTE_ELEVATION_MIN_M, ABSOLUTE_ELEVATION_STOPS, ADAPTIVE_LAND_STOPS, OCEAN_ELEVATION_STOPS, SLOPE_CLASSES, type ExplorationElevationMode, type ExplorationElevationScale, type ExplorationTerrainStatus } from "@/lib/exploration-terrain";
import { TOPOGRAPHIC_LAYERS, type TopographicLayerId, type TopographicOpacity, type TopographicVisibility } from "@/lib/topographic-layers";

const BASE_OPTIONS: Array<{ id: BaseMapId; title: string; description: string }> = [
  { id: "positron", title: "Minimalista", description: "Cartografía clara" },
  { id: "dark", title: "Oscuro", description: "Cartografía oscura" },
  { id: "liberty", title: "Detallado", description: "Calles y lugares" },
  { id: "osm", title: "OpenStreetMap", description: "Calles y lugares" },
  { id: "qgis", title: "Crete Valley GIS", description: "Cartografía propia" },
  { id: "satellite", title: "Satélite", description: "Sentinel-2 Cloudless · 2024" },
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

function elevationGradient(stops: readonly { valueM: number; color: string }[], minimum: number, maximum: number): string {
  const span = maximum - minimum || 1;
  return `linear-gradient(90deg, ${stops.map((stop) => `${stop.color} ${Math.max(0, Math.min(100, ((stop.valueM - minimum) / span) * 100)).toFixed(1)}%`).join(", ")})`;
}

function activeLabel(id: CartographicLayerId): string {
  if (id === "high-resolution-imagery") return "Imagen de alta resolución";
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
  const activeLayers = props.layerOrder.filter((id) => (
    id === "high-resolution-imagery" ? props.highResolutionVisible && Boolean(props.highResolutionSource)
      : id === "nasa-observation" ? props.nasaVisible && props.nasaDateIsAvailable
        : id.startsWith("topography:") ? props.topographicVisibility[id.slice(11) as TopographicLayerId]
          : props.overlayVisibility[id.slice(11) as GeographicOverlayId]
  ));
  const statusLabel = (status: ExplorationTerrainStatus) => status === "active" ? "Disponible" : status === "partial" ? "Cobertura parcial" : status === "loading" ? "Cargando terreno…" : status === "no-coverage" ? "Sin datos en esta zona" : status === "overzoom" ? "Detalle fuente: hasta zoom 15" : status === "unavailable" ? "WebGL no disponible" : "Desactivado";
  const latestAvailableIndex = props.nasaDates.length - 1;
  const currentDateIndex = props.effectiveNasaDate ? props.nasaDates.indexOf(props.effectiveNasaDate) : -1;
  const elevationGradientAbsolute = elevationGradient(ABSOLUTE_ELEVATION_STOPS, 0, ABSOLUTE_ELEVATION_MAX_M);
  const elevationGradientOcean = elevationGradient(OCEAN_ELEVATION_STOPS, ABSOLUTE_ELEVATION_MIN_M, 0);
  const elevationGradientAdaptive = `linear-gradient(90deg, ${ADAPTIVE_LAND_STOPS.map((stop) => `${stop.color} ${stop.position * 100}%`).join(", ")})`;
  const adaptiveFallback = props.elevationScale.requestedMode === "adaptive" && props.elevationScale.effectiveMode !== "adaptive";

  const sourceName = props.highResolutionSource ? HIGH_RESOLUTION_IMAGERY[props.highResolutionSource].title : "Sin cobertura a esta escala";
  const sourceResolution = props.highResolutionSource ? highResolutionImageryResolution(props.highResolutionSource, props.zoom) : "—";
  const sourceAttribution = props.highResolutionSource ? HIGH_RESOLUTION_IMAGERY[props.highResolutionSource].attribution.replace(/<[^>]+>/g, "") : "";

  return <>
    {mode === "2d" && <section className="layer-section" aria-labelledby="base-layers-title">
      <h2 className="eyebrow" id="base-layers-title">MAPAS BASE</h2>
      <div className="base-map-selector" role="radiogroup" aria-label="Mapa base">
        <div className="base-map-options">
          {BASE_OPTIONS.map((option) => {
            const selected = baseMap === option.id;
            const vectorId = option.id in OPEN_FREE_MAP_STYLES ? option.id as OpenFreeMapId : null;
            const vectorStatus = vectorId ? openFreeMapStatus[vectorId] : "idle";
            const subtitle = selected && vectorStatus === "loading" ? "Cargando estilo…"
              : selected && vectorStatus === "error" ? "No disponible · OpenStreetMap activo"
                : selected && option.id === "qgis" && qgisUnavailable ? "Servicio no disponible" : null;
            return <button key={option.id} type="button" className={`base-map-option base-map-option--${option.id}`} role="radio" aria-checked={selected} title={subtitle ?? option.description} onClick={() => props.onBaseMapChange(option.id)}>
              <span className={`base-map-preview base-map-preview--${option.id}`} aria-hidden="true" />
              {selected && vectorStatus === "loading" ? <span className="base-map-indicator base-map-indicator--loading" aria-hidden="true" /> : <span className={`base-map-indicator ${selected ? "base-map-indicator--active" : ""}`} aria-hidden="true" />}
              <span className="base-map-title">{option.title}</span>{subtitle && <span className="base-map-status">{subtitle}</span>}
            </button>;
          })}
        </div>
      </div>
      {baseMapNotice && <p className="panel-description" role="status">{baseMapNotice}</p>}
    </section>}

    {mode === "2d" && <details className="panel-group topography-section" open>
      <summary className="panel-group-summary"><span className="eyebrow">TOPOGRAFÍA</span></summary>
      <section className="terrain-exploration-controls" aria-label="Capas topográficas">
        <span className={`topography-state topography-state--${props.terrainStatus}`} role="status">{statusLabel(props.terrainStatus)}</span>
        <div className="topographic-toggle-list">
          {layerNames.map((id) => <div className="overlay-layer-row topographic-layer-row" key={id}>
            <span className={`overlay-symbol topographic-symbol topographic-symbol--${id}`} aria-hidden="true"><Mountain size={16} /></span>
            <span className="layer-copy"><span className="layer-title">{TOPOGRAPHIC_LAYERS[id].title}</span><small>{TOPOGRAPHIC_LAYERS[id].description}</small></span>
            <Switch checked={props.topographicVisibility[id]} onCheckedChange={(visible) => props.onTopographicVisibilityChange(id, visible)} aria-label={`${props.topographicVisibility[id] ? "Ocultar" : "Mostrar"} ${TOPOGRAPHIC_LAYERS[id].title}`} />
          </div>)}
        </div>
        {(props.topographicVisibility.elevation || props.topographicVisibility.slope || props.topographicVisibility.aspect || props.topographicVisibility.hillshade) && <div className="topography-display-settings__content">
          {props.topographicVisibility.hillshade && <label className="topographic-opacity" htmlFor="terrain-hillshade-opacity"><span>Intensidad del sombreado</span><output>{props.topographicOpacities.hillshade}%</output><input id="terrain-hillshade-opacity" type="range" min="0" max="75" step="5" value={props.topographicOpacities.hillshade} onChange={(event) => props.onTopographicOpacityChange("hillshade", Number(event.currentTarget.value))} /></label>}
          {layerNames.filter((id) => props.topographicVisibility[id]).map((id) => <label className="topographic-opacity" key={`${id}-opacity`}><span>Opacidad · {TOPOGRAPHIC_LAYERS[id].title}</span><output>{props.topographicOpacities[id]}%</output><input type="range" min="0" max="100" step="5" value={props.topographicOpacities[id]} onChange={(event) => props.onTopographicOpacityChange(id, Number(event.currentTarget.value))} aria-label={`Opacidad de ${TOPOGRAPHIC_LAYERS[id].title}`} /></label>)}
          {props.topographicVisibility.elevation && <>
            <label className="exploration-elevation-mode" htmlFor="exploration-elevation-mode"><span>Colores de elevación</span><select id="exploration-elevation-mode" value={props.elevationMode} onChange={(event) => props.onElevationModeChange(event.currentTarget.value as ExplorationElevationMode)}><option value="absolute">Escala absoluta</option><option value="adaptive">Adaptativos a la región</option></select></label>
            <div className="exploration-elevation-legend" aria-label="Leyenda de elevación en metros">
              <span className="elevation-legend-title">Altitud · metros · {props.elevationScale.effectiveMode === "adaptive" ? "adaptativa" : "absoluta"}</span>
              <div className="exploration-elevation-legend__band"><span>Océano</span><i style={{ background: elevationGradientOcean }} /><div className="exploration-elevation-legend__values"><span>≤ {Math.round(ABSOLUTE_ELEVATION_MIN_M)} m</span><span>0 m</span></div></div>
              <div className="exploration-elevation-legend__band"><span>Terreno</span><i style={{ background: props.elevationScale.effectiveMode === "adaptive" ? elevationGradientAdaptive : elevationGradientAbsolute }} /><div className="exploration-elevation-legend__values"><span>{props.elevationScale.effectiveMode === "adaptive" ? `${Math.round(props.elevationScale.minM)} m` : "0 m"}</span><span>{props.elevationScale.effectiveMode === "adaptive" ? `${Math.round(props.elevationScale.maxM)} m` : `≥ ${Math.round(ABSOLUTE_ELEVATION_MAX_M)} m`}</span></div></div>
              {adaptiveFallback && <span className="elevation-legend-note">Muestra insuficiente; se mantiene la escala absoluta.</span>}
              {props.elevationScale.requestedMode === "adaptive" && <Button variant="ghost" size="small" onClick={props.onRefreshElevationScale}><ChevronRight size={13} />Recalcular vista</Button>}
            </div>
          </>}
          {props.topographicVisibility.slope && <div className="terrain-theme-legend"><span className="elevation-legend-title">Pendiente · %</span>{SLOPE_CLASSES.map((item) => <div className="terrain-theme-legend__row" key={item.label}><i style={{ background: item.color }} /><span>{item.label}</span></div>)}</div>}
          {props.topographicVisibility.aspect && <div className="terrain-aspect-legend"><span className="elevation-legend-title">Orientación · azimut</span><div className="terrain-aspect-compass" role="img" aria-label="Rosa de orientación de laderas">{ASPECT_CLASSES.map((item) => <span key={item.direction} style={{ backgroundColor: item.color }}>{item.direction}</span>)}</div><span className="terrain-aspect-flat"><i style={{ backgroundColor: ASPECT_FLAT_COLOR }} />Plana / sin orientación</span></div>}
          {props.zoom < 6 && <span className="panel-description">Vista generalizada: el detalle aumenta al acercar el mapa.</span>}
        </div>}
        <details className="topography-display-settings"><summary>Ajustes avanzados</summary><div className="topography-display-settings__content"><span className="panel-description">Fuente mundial Mapzen Terrain Tiles. Representaciones generalizadas en vistas alejadas; los datos detallados llegan hasta zoom 15.</span></div></details>
      </section>
    </details>}

    <details className="panel-group satellite-imagery-section" open>
      <summary className="panel-group-summary"><span className="eyebrow">OBSERVACIÓN SATELITAL · NASA</span></summary>
      <div className="overlay-layer-row"><span className="overlay-symbol"><Satellite size={16} /></span><span className="layer-copy"><span className="layer-title">VIIRS y MODIS</span><small>Imágenes diarias · visualización RGB</small></span><Switch checked={props.nasaVisible} onCheckedChange={props.onNasaVisibleChange} aria-label="Mostrar observación satelital NASA" /></div>
      {props.nasaVisible && <div className="topography-display-settings__content satellite-imagery-settings">
        <label className="exploration-elevation-mode" htmlFor="nasa-product"><span>Producto</span><select id="nasa-product" value={props.nasaProduct} onChange={(event) => props.onNasaProductChange(event.currentTarget.value as NasaGibsProductId)}>{(Object.entries(NASA_GIBS_PRODUCTS) as Array<[NasaGibsProductId, (typeof NASA_GIBS_PRODUCTS)[NasaGibsProductId]]>).map(([id, product]) => <option key={id} value={id}>{product.title}</option>)}</select></label>
        <label className="exploration-elevation-mode" htmlFor="nasa-date"><span>Fecha</span><input id="nasa-date" type="date" value={props.requestedNasaDate === "latest" ? props.effectiveNasaDate ?? "" : props.requestedNasaDate} min={props.nasaDates[0]} max={props.nasaDates[latestAvailableIndex]} onChange={(event) => props.onNasaDateChange(event.currentTarget.value)} /></label>
        <div className="nasa-date-controls"><Button variant="outline" size="small" onClick={() => props.onNasaDateStep(-1)} disabled={currentDateIndex <= 0}><ChevronLeft size={14} />Fecha anterior</Button><Button variant="outline" size="small" onClick={() => props.onNasaDateStep(1)} disabled={currentDateIndex < 0 || currentDateIndex >= latestAvailableIndex}>Siguiente disponible<ChevronRight size={14} /></Button><Button variant="ghost" size="small" onClick={() => props.onNasaDateChange("latest")}>Última disponible</Button></div>
        <span className="topography-state" role="status">{props.nasaDateLoading ? "Consultando fechas disponibles…" : props.nasaDateError ? "No se pudieron consultar las fechas; el mapa sigue disponible." : props.nasaStatus === "loading" ? "Cargando teselas…" : props.nasaStatus === "available" ? "Teselas recibidas" : props.nasaStatus === "error" ? "La fuente no responde para esta fecha." : "Preparada"}</span>
        {props.nasaDateErrorMessage && <span className="panel-description" role="alert">{props.nasaDateErrorMessage}</span>}
        {props.requestedNasaDate !== "latest" && !props.nasaDateIsAvailable && <span className="panel-description" role="status">No hay datos publicados para esa fecha. Selecciona una fecha disponible.</span>}
        <span className="panel-description">Observación efectiva: {props.effectiveNasaDate ?? "pendiente"}. Los huecos pueden deberse a nubes, cobertura orbital o procesamiento aún no terminado; no se mezclan fechas.</span>
        <span className="panel-description">{SATELLITE_IMAGERY_SOURCES[props.nasaProduct].resolution}. Las imágenes RGB sirven para explorar, no para calcular índices espectrales.</span>
        <label className="topographic-opacity" htmlFor="nasa-opacity"><span>Opacidad</span><output>{props.nasaOpacity}%</output><input id="nasa-opacity" type="range" min="0" max="100" step="5" value={props.nasaOpacity} onChange={(event) => props.onNasaOpacityChange(Number(event.currentTarget.value))} /></label>
        <span className="map-source-attribution">NASA GIBS · ESDIS</span>
      </div>}
    </details>

    <details className="panel-group high-resolution-imagery-section" open>
      <summary className="panel-group-summary"><span className="eyebrow">IMÁGENES DE ALTA RESOLUCIÓN</span></summary>
      <div className="overlay-layer-row"><span className="overlay-symbol"><Satellite size={16} /></span><span className="layer-copy"><span className="layer-title">Mosaico y ortofoto</span><small>{props.highResolutionVisible ? sourceName : "Capa adicional"}</small></span><Switch checked={props.highResolutionVisible} onCheckedChange={props.onHighResolutionVisibleChange} aria-label="Mostrar imágenes de alta resolución" /></div>
      {props.highResolutionVisible && <div className="topography-display-settings__content">
        <label className="exploration-elevation-mode" htmlFor="high-resolution-mode"><span>Fuente</span><select id="high-resolution-mode" value={props.highResolutionMode} onChange={(event) => props.onHighResolutionModeChange(event.currentTarget.value as HighResolutionImageryMode)}><option value="automatic">Automática · mejor disponible</option><option value="sentinel2024">Sentinel-2 Cloudless · mundial</option><option value="pnoa">PNOA · España</option></select></label>
        <span className={`topography-state topography-state--${props.highResolutionStatus}`} role="status">{props.highResolutionStatus === "loading" ? "Cargando…" : props.highResolutionStatus === "available" ? "Disponible" : props.highResolutionStatus === "no-coverage" ? "Sin cobertura en esta zona" : props.highResolutionStatus === "error" ? "Fuente no disponible" : "Desactivada"}</span>
        <span className="panel-description">Fuente efectiva: {sourceName} · {sourceResolution}. {props.highResolutionSource === "pnoa" ? HIGH_RESOLUTION_IMAGERY.pnoa.period : props.highResolutionSource ? HIGH_RESOLUTION_IMAGERY.sentinel2024.period : ""}</span>
        {sourceAttribution && <span className="map-source-attribution">{sourceAttribution}</span>}
        <span className="panel-description">PNOA cambia de Sentinel-2 a ortofoto según escala y cobertura. Las imágenes renderizadas son solo visuales, no sustituyen bandas originales para análisis.</span>
        <label className="topographic-opacity" htmlFor="high-resolution-opacity"><span>Opacidad</span><output>{props.highResolutionOpacity}%</output><input id="high-resolution-opacity" type="range" min="0" max="100" step="5" value={props.highResolutionOpacity} onChange={(event) => props.onHighResolutionOpacityChange(Number(event.currentTarget.value))} /></label>
      </div>}
    </details>

    {mode === "2d" && <details className="panel-group thematic-layer-section" open>
      <summary className="panel-group-summary"><span className="eyebrow">CAPAS VECTORIALES</span></summary>
      <div className="overlay-layer-list">{overlayNames.map((id) => {
        const layer = GEOGRAPHIC_OVERLAYS[id];
        const Icon = id === "boundaries" ? ScanLine : id === "localities" ? MapPinned : id === "rivers" ? Waves : Droplets;
        return <div className="overlay-layer-item" key={id}><div className="overlay-layer-row"><span className={`overlay-symbol overlay-symbol--${id}`}><Icon size={16} /></span><span className="layer-copy"><span className="layer-title">{layer.title}</span></span>{!props.overlayAvailability[id] && <span className="layer-unavailable">No disponible</span>}<Switch checked={props.overlayVisibility[id]} onCheckedChange={(visible) => props.onOverlayVisibilityChange(id, visible)} aria-label={`${props.overlayVisibility[id] ? "Ocultar" : "Mostrar"} ${layer.title}`} /></div>{props.overlayVisibility[id] && <label className="topographic-opacity"><span>Opacidad</span><output>{props.overlayOpacities[id]}%</output><input type="range" min="0" max="100" step="5" value={props.overlayOpacities[id]} onChange={(event) => props.onOverlayOpacityChange(id, Number(event.currentTarget.value))} aria-label={`Opacidad de ${layer.title}`} /></label>}</div>;
      })}</div>
    </details>}

    {mode === "2d" && activeLayers.length > 0 && <details className="panel-group active-layer-order" open>
      <summary className="panel-group-summary"><span className="eyebrow">CAPAS ACTIVAS · ORDEN</span></summary>
      <p className="panel-description">De abajo arriba. Arrastra o usa las flechas para reordenar.</p>
      <div className="active-layer-list">{activeLayers.map((id) => <div key={id} className="active-layer-row" draggable onDragStart={() => setDragging(id)} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (dragging && dragging !== id) props.onReorderLayer(dragging, id); setDragging(null); }} onDragEnd={() => setDragging(null)}>
        <GripVertical size={14} aria-hidden="true" /><span>{activeLabel(id)}</span><div className="active-layer-actions"><Button variant="ghost" size="icon" aria-label={`Bajar ${activeLabel(id)}`} onClick={() => props.onMoveLayer(id, -1)}><ChevronDown size={14} /></Button><Button variant="ghost" size="icon" aria-label={`Subir ${activeLabel(id)}`} onClick={() => props.onMoveLayer(id, 1)}><ChevronUp size={14} /></Button></div>
      </div>)}</div>
    </details>}
  </>;
}
