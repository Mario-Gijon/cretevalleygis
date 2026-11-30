export const NASA_GIBS_PRODUCTS = {
  viirs: {
    layer: "VIIRS_SNPP_CorrectedReflectance_TrueColor",
    title: "NASA VIIRS Suomi NPP",
    resolution: "~375 m al nadir",
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
  modis: {
    layer: "MODIS_Terra_CorrectedReflectance_TrueColor",
    title: "NASA MODIS Terra",
    resolution: "~250 m",
    tileMatrixSet: "GoogleMapsCompatible_Level9",
    maxZoom: 9,
    format: "jpg",
  },
} as const;

export type NasaGibsProductId = keyof typeof NASA_GIBS_PRODUCTS;

export function buildGibsDescribeDomainsUrl(productId: NasaGibsProductId): string {
  const product = NASA_GIBS_PRODUCTS[productId];
  const url = new URL("https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/wmts.cgi");
  url.search = new URLSearchParams({
    SERVICE: "WMTS",
    REQUEST: "DescribeDomains",
    VERSION: "1.0.0",
    LAYER: product.layer,
    TILEMATRIXSET: product.tileMatrixSet,
  }).toString();
  return url.toString();
}

function dateRangeValues(start: string, end: string, period = "P1D"): string[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) return [];
  const first = new Date(`${start}T00:00:00Z`);
  const last = new Date(`${end}T00:00:00Z`);
  if (!Number.isFinite(first.getTime()) || !Number.isFinite(last.getTime()) || first > last) return [];
  const values: string[] = [];
  const cursor = new Date(first);
  const match = period.match(/^P(?:(\d+)Y)?(?:(\d+)M)?(?:(\d+)D)?$/);
  if (!match) return [];
  const years = Number(match[1] ?? 0);
  const months = Number(match[2] ?? 0);
  const days = Number(match[3] ?? 0);
  if (years === 0 && months === 0 && days === 0) return [];
  // GIBS products are daily. Cap malformed or unexpected metadata to protect the UI.
  while (cursor <= last && values.length < 20_000) {
    values.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCFullYear(cursor.getUTCFullYear() + years);
    cursor.setUTCMonth(cursor.getUTCMonth() + months);
    cursor.setUTCDate(cursor.getUTCDate() + days);
  }
  return values;
}

export function parseGibsAvailableDates(xml: string): string[] {
  const block = xml.match(/<(?:[\w.-]+:)?DimensionDomain\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?DimensionDomain>/i)?.[1];
  if (!block || !/<(?:[\w.-]+:)?Identifier\b[^>]*>\s*time\s*<\//i.test(block)) return [];
  const domain = block.match(/<(?:[\w.-]+:)?Domain\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?Domain>/i)?.[1]?.trim();
  if (!domain) return [];
  const dates = new Set<string>();
  for (const interval of domain.split(",")) {
    const parts = interval.trim().split("/");
    if (parts.length === 1 && /^\d{4}-\d{2}-\d{2}$/.test(parts[0])) dates.add(parts[0]);
    else if (parts.length === 3) dateRangeValues(parts[0], parts[1], parts[2]).forEach((date) => dates.add(date));
    else if (parts.length === 2) dateRangeValues(parts[0], parts[1]).forEach((date) => dates.add(date));
  }
  return [...dates].sort();
}

export function buildGibsTileUrlTemplate(productId: NasaGibsProductId, date: string): string {
  const product = NASA_GIBS_PRODUCTS[productId];
  return `https://gibs-{a-c}.earthdata.nasa.gov/wmts/epsg3857/best/${product.layer}/default/${date}/${product.tileMatrixSet}/{z}/{y}/{x}.${product.format}`;
}

export function buildGibsTileUrls(productId: NasaGibsProductId, date: string): string[] {
  const template = buildGibsTileUrlTemplate(productId, date);
  return ["a", "b", "c"].map((shard) => template.replace("{a-c}", shard));
}
