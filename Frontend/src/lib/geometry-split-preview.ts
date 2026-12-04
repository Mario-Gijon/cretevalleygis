import type Feature from "ol/Feature.js";
import type Geometry from "ol/geom/Geometry.js";
import type VectorLayer from "ol/layer/Vector.js";
import type VectorSource from "ol/source/Vector.js";

export function publishSplitPreviewFeatures(
  source: VectorSource<Feature<Geometry>>,
  layer: VectorLayer<VectorSource<Feature<Geometry>>>,
  features: Feature<Geometry>[],
  publishResult: () => void,
): void {
  source.clear(true);
  try {
    source.addFeatures(features);
    layer.setVisible(true);
    publishResult();
  } catch (error) {
    source.clear(true);
    layer.setVisible(false);
    throw error;
  }
}
