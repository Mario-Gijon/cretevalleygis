import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { protectedFetch } from "@/auth/protectedFetch";
import {
  SolarAnalysisController,
  type SolarAnalysisIdentity,
  type SolarAnalysisState,
} from "@/lib/solar-zonal-analysis";
import type { GeoJSONSurfaceGeometry } from "@/lib/geometry-types";
import type { SolarProduct } from "@/lib/solar-products";

export function useSolarAnalysis(contextKey: string, identities: readonly SolarAnalysisIdentity[]) {
  const controllerRef = useRef<SolarAnalysisController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new SolarAnalysisController((input, init) => protectedFetch(String(input), init));
  }
  const controller = controllerRef.current;
  useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);

  useLayoutEffect(() => {
    controller.updateSnapshot(contextKey, identities);
  }, [controller, contextKey, identities]);

  useEffect(() => () => controller.dispose(), [controller]);

  const stateFor = useCallback((identity: SolarAnalysisIdentity, productId: string): SolarAnalysisState => (
    controller.stateFor(identity, productId)
  ), [controller]);
  const analyze = useCallback((
    identity: SolarAnalysisIdentity,
    geometry: GeoJSONSurfaceGeometry,
    product: SolarProduct,
    force = false,
  ) => controller.analyze(identity, geometry, product, force), [controller]);
  const cancel = useCallback(() => controller.cancel(), [controller]);
  const waitForCompletion = useCallback((identity: SolarAnalysisIdentity, productId: string) => (
    controller.waitForCompletion(identity, productId)
  ), [controller]);
  const getActiveRequest = useCallback(() => controller.getActiveRequest(), [controller]);

  return {
    stateFor,
    analyze,
    cancel,
    waitForCompletion,
    getActiveRequest,
    activeRequest: controller.getActiveRequest(),
  };
}
