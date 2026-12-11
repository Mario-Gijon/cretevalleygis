import { createXYZ } from "ol/tilegrid.js";
import TileWMS from "ol/source/TileWMS.js";
import type { SolarProduct } from "@/lib/solar-products";

export const SOLAR_WMS_TILE_SIZE = 256;
export const SOLAR_WMS_SOURCE_CACHE_SIZE = 64;
export const SOLAR_WMS_LAYER_CACHE_SIZE = 64;
export const SOLAR_WMS_SOURCE_CACHE_PRODUCTS = 4;
export const SOLAR_MAP_RESAMPLING = "nearest" as const;

const WEB_MERCATOR_MAX_RESOLUTION = 156543.03392804097;
const METERS_PER_EQUATORIAL_DEGREE = 111320;

/**
 * Caps requested WMS detail at the product's published grid spacing. Higher
 * display zooms reuse these tiles instead of asking the server for invented
 * raster detail.
 */
export function solarMapMaximumZoom(product: SolarProduct): number {
  const resolutionMeters = product.grid_resolution_degrees * METERS_PER_EQUATORIAL_DEGREE;
  return Math.max(0, Math.min(22, Math.round(Math.log2(WEB_MERCATOR_MAX_RESOLUTION / resolutionMeters))));
}

/**
 * Content identity for rendered tiles. OpenLayers coordinates and resolution
 * are part of its tile key; this identity supplies the product/publication and
 * rendering dimensions that are not in the tile coordinate.
 */
export function solarMapWmsSourceIdentity(product: SolarProduct): string {
  return JSON.stringify([
    "solar-map-wms-v1",
    product.id,
    product.source,
    product.plane,
    product.period,
    product.provider_version,
    product.dataset_release,
    product.width,
    product.height,
    product.crs,
    product.grid_resolution_degrees,
    product.geographic_extent.west,
    product.geographic_extent.south,
    product.geographic_extent.east,
    product.geographic_extent.north,
    product.cartographic.wms_service_url,
    product.cartographic.wms_layer_name,
    product.cartographic.style_id,
    "EPSG:3857",
    SOLAR_WMS_TILE_SIZE,
    solarMapMaximumZoom(product),
    "image/png",
    "transparent",
    SOLAR_MAP_RESAMPLING,
  ]);
}

export function createSolarMapWmsSource(product: SolarProduct, baseUrl: string): TileWMS | null {
  const { available, eligible, wms_layer_name: layerName, wms_service_url: serviceUrl } = product.cartographic;
  if (!available || !eligible || !layerName || !serviceUrl) return null;

  return new TileWMS({
    url: new URL(serviceUrl, baseUrl).toString(),
    params: {
      LAYERS: layerName,
      STYLES: "",
      VERSION: "1.1.1",
      FORMAT: "image/png",
      TRANSPARENT: true,
    },
    projection: "EPSG:3857",
    tileGrid: createXYZ({ tileSize: SOLAR_WMS_TILE_SIZE, maxZoom: solarMapMaximumZoom(product) }),
    hidpi: false,
    interpolate: false,
    wrapX: true,
    cacheSize: SOLAR_WMS_SOURCE_CACHE_SIZE,
    transition: 180,
    attributions: product.attribution,
  });
}

type CachedSolarSource = { source: TileWMS; retryRevision: number };

/** Keeps one bounded in-memory source per published product; retries replace
 * that product's source so failed tile objects cannot suppress the retry. */
export class SolarWmsSourceRegistry {
  private readonly sources = new Map<string, CachedSolarSource>();
  private readonly capacity: number;

  constructor(capacity = SOLAR_WMS_SOURCE_CACHE_PRODUCTS) {
    this.capacity = Number.isFinite(capacity) ? Math.max(1, Math.floor(capacity)) : SOLAR_WMS_SOURCE_CACHE_PRODUCTS;
  }

  get(product: SolarProduct, baseUrl: string, retryRevision: number): TileWMS | null {
    const identity = solarMapWmsSourceIdentity(product);
    const cached = this.sources.get(identity);
    if (cached?.retryRevision === retryRevision) {
      this.sources.delete(identity);
      this.sources.set(identity, cached);
      return cached.source;
    }

    const source = createSolarMapWmsSource(product, baseUrl);
    if (!source) return null;
    this.sources.delete(identity);
    this.sources.set(identity, { source, retryRevision });
    while (this.sources.size > this.capacity) {
      const oldest = this.sources.keys().next().value;
      if (oldest === undefined) break;
      this.sources.delete(oldest);
    }
    return source;
  }

  clear(): void {
    this.sources.clear();
  }
}
