import { useCallback, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { protectedFetch } from "@/auth/protectedFetch";
import type { SolarAnalysisIdentity } from "@/lib/solar-zonal-analysis";
import { SolarAnalysisPersistenceController } from "@/lib/solar-analysis-persistence-controller";
export type {
  SolarHydrationState,
  SolarHistoricalDetailState,
  SolarHistoryState,
  SolarIdentityCurrentCheck,
  SolarPersistenceIdentityState,
  SolarSaveState,
} from "@/lib/solar-analysis-persistence-controller";

export function useSolarAnalysisPersistence(contextKey: string, identities: readonly SolarAnalysisIdentity[]) {
  const controllerRef = useRef<SolarAnalysisPersistenceController | null>(null);
  if (!controllerRef.current) controllerRef.current = new SolarAnalysisPersistenceController((input, init) => protectedFetch(String(input), init));
  const controller = controllerRef.current;
  useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useLayoutEffect(() => controller.updateSnapshot(contextKey, identities), [controller, contextKey, identities]);
  useEffect(() => () => controller.dispose(), [controller]);
  const stateFor = useCallback((identity: SolarAnalysisIdentity, productId: string) => controller.stateFor(identity, productId), [controller]);
  return {
    controller,
    stateFor,
    currentProductsFor: controller.currentProductsFor.bind(controller),
    hydrate: controller.hydrate.bind(controller),
    save: controller.save.bind(controller),
    loadHistory: controller.loadHistory.bind(controller),
    selectHistory: controller.selectHistory.bind(controller),
    returnToCurrent: controller.returnToCurrent.bind(controller),
    retrySave: controller.retrySave.bind(controller),
    hasActiveSave: controller.hasActiveSave.bind(controller),
  };
}
