export function inverseUtmToWgs84(easting: number, northing: number, crs: string): [number, number] {
  const match = crs.match(/EPSG\s*:\s*(326|327|258)(\d{2})$/i);
  if (!match) throw new Error(`No se puede reproyectar el CRS ${crs} a WGS84 para la textura.`);
  const family = match[1];
  const zone = Number(match[2]);
  if (zone < 1 || zone > 60) throw new Error(`El CRS UTM ${crs} no tiene una zona válida.`);

  // Inverse Transverse Mercator for WGS84. ETRS89 (EPSG:258xx) is effectively
  // coincident with WGS84 for this visual overlay and is used without a datum grid.
  const a = 6_378_137;
  const eccentricitySquared = 0.0066943799901413165;
  const secondEccentricitySquared = eccentricitySquared / (1 - eccentricitySquared);
  const k0 = 0.9996;
  const x = easting - 500_000;
  const y = family === "327" ? northing - 10_000_000 : northing;
  const meridionalArc = y / k0;
  const mu = meridionalArc / (a * (1 - eccentricitySquared / 4 - 3 * eccentricitySquared ** 2 / 64 - 5 * eccentricitySquared ** 3 / 256));
  const e1 = (1 - Math.sqrt(1 - eccentricitySquared)) / (1 + Math.sqrt(1 - eccentricitySquared));
  const j1 = 3 * e1 / 2 - 27 * e1 ** 3 / 32;
  const j2 = 21 * e1 ** 2 / 16 - 55 * e1 ** 4 / 32;
  const j3 = 151 * e1 ** 3 / 96;
  const j4 = 1097 * e1 ** 4 / 512;
  const footpointLatitude = mu + j1 * Math.sin(2 * mu) + j2 * Math.sin(4 * mu) + j3 * Math.sin(6 * mu) + j4 * Math.sin(8 * mu);
  const sin = Math.sin(footpointLatitude);
  const cos = Math.cos(footpointLatitude);
  const tan = Math.tan(footpointLatitude);
  const n1 = a / Math.sqrt(1 - eccentricitySquared * sin * sin);
  const r1 = a * (1 - eccentricitySquared) / Math.pow(1 - eccentricitySquared * sin * sin, 1.5);
  const t1 = tan * tan;
  const c1 = secondEccentricitySquared * cos * cos;
  const d = x / (n1 * k0);
  const latitude = footpointLatitude - (n1 * tan / r1) * (d ** 2 / 2 - (5 + 3 * t1 + 10 * c1 - 4 * c1 ** 2 - 9 * secondEccentricitySquared) * d ** 4 / 24 + (61 + 90 * t1 + 298 * c1 + 45 * t1 ** 2 - 252 * secondEccentricitySquared - 3 * c1 ** 2) * d ** 6 / 720);
  const centralMeridian = ((zone - 1) * 6 - 180 + 3) * Math.PI / 180;
  const longitude = centralMeridian + (d - (1 + 2 * t1 + c1) * d ** 3 / 6 + (5 - 2 * c1 + 28 * t1 - 3 * c1 ** 2 + 8 * secondEccentricitySquared + 24 * t1 ** 2) * d ** 5 / 120) / cos;
  return [longitude * 180 / Math.PI, latitude * 180 / Math.PI];
}

export function wgs84ToWebMercator(longitude: number, latitude: number): [number, number] {
  const clampedLatitude = Math.max(-85.05112878, Math.min(85.05112878, latitude));
  return [longitude * Math.PI / 180 * 6_378_137,
    6_378_137 * Math.log(Math.tan(Math.PI / 4 + clampedLatitude * Math.PI / 360))];
}
