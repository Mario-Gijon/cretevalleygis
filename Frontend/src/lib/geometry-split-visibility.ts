import type BaseLayer from "ol/layer/Base.js";

export function synchronizeSplitCutVisibility(
  layer: Pick<BaseLayer, "setVisible">,
  visible: boolean,
  displayAllowed: boolean,
  publishState: (visible: boolean) => void,
): void {
  publishState(visible);
  layer.setVisible(displayAllowed && visible);
}
