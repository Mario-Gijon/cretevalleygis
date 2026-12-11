import { addProtocol, type AddProtocolResponseData } from "maplibre-gl";
import { buildGibsTileUrls, isNasaGibsProductId, loadNasaGibsTileBlob, type NasaGibsProductId } from "@/lib/nasa-gibs";

const PROTOCOL = "cvnasa";

function parseTileRequest(url: string): { product: NasaGibsProductId; date: string; z: number; x: number; y: number } | null {
  try {
    const parsed = new URL(url);
    const product = productFromHost(parsed.hostname);
    const parts = parsed.pathname.split("/").filter(Boolean);
    if (!product || parts.length !== 4) return null;
    const [date, zText, xText, yText] = parts;
    const [z, requestedX, y] = [zText, xText, yText].map(Number);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || ![z, requestedX, y].every(Number.isInteger)
      || z < 0 || z > 9 || y < 0 || y >= 2 ** z) return null;
    const count = 2 ** z;
    const x = ((requestedX % count) + count) % count;
    return { product, date, z, x, y };
  } catch {
    return null;
  }
}

function productFromHost(host: string): NasaGibsProductId | null {
  return isNasaGibsProductId(host) ? host : null;
}

async function loadTile(url: string, controller: AbortController): Promise<{ data: AddProtocolResponseData }> {
  const tile = parseTileRequest(url);
  if (!tile) throw new Error("La solicitud de tesela NASA no contiene producto, fecha o coordenadas válidas.");
  const upstream = buildGibsTileUrls(tile.product, tile.date)[(tile.x + tile.y) % 3]
    .replace("{z}", String(tile.z)).replace("{x}", String(tile.x)).replace("{y}", String(tile.y));
  const result = await loadNasaGibsTileBlob(upstream, tile.product, tile.date, tile, controller.signal);
  if (controller.signal.aborted) throw controller.signal.reason;
  return { data: await createImageBitmap(result.blob) };
}

addProtocol(PROTOCOL, (request, controller) => loadTile(request.url, controller));

export function nasaGibsMaskedTileTemplate(product: string, date: string): string {
  return `${PROTOCOL}://${product}/${date}/{z}/{x}/{y}`;
}
