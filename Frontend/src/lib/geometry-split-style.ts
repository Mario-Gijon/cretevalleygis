import type Feature from "ol/Feature.js";
import Polygon from "ol/geom/Polygon.js";
import Fill from "ol/style/Fill.js";
import Stroke from "ol/style/Stroke.js";
import Style from "ol/style/Style.js";
import Text from "ol/style/Text.js";
import type Geometry from "ol/geom/Geometry.js";

const splitPiecePalette = ["#1665a8", "#b44324", "#167349", "#7951a8", "#b27912", "#087f82", "#a63472", "#5c6e1d", "#3e5a9a", "#a04f0a"];
const splitPieceStyleCache = new Map<string, Style[]>();

export function splitPieceStyles(feature: Feature<Geometry>): Style[] {
  const index = Number(feature.get("pieceIndex"));
  const color = splitPiecePalette[(Math.max(1, index) - 1) % splitPiecePalette.length];
  const highlighted = feature.get("highlighted") === true;
  const cacheKey = `${index}:${highlighted ? "highlight" : "normal"}`;
  const cached = splitPieceStyleCache.get(cacheKey);
  if (cached) return cached;

  const styles = [
    new Style({
      fill: new Fill({ color: highlighted ? "rgba(255, 215, 72, 0.48)" : `${color}48` }),
      stroke: new Stroke({ color: highlighted ? "#ffd748" : color, width: highlighted ? 4 : 2.5 }),
    }),
    new Style({
      geometry: (candidate) => {
        const geometry = candidate.getGeometry();
        return geometry instanceof Polygon ? geometry.getInteriorPoint() : undefined;
      },
      text: new Text({
        text: String(index),
        font: "700 12px Inter, sans-serif",
        fill: new Fill({ color: "#12212d" }),
        stroke: new Stroke({ color: "rgba(255,255,255,0.96)", width: 4 }),
      }),
    }),
  ];
  splitPieceStyleCache.set(cacheKey, styles);
  return styles;
}
