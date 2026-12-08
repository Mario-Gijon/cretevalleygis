import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import {
  SurfaceAnalysisCoordinator,
  type SurfaceAnalysisPlan,
  type SurfaceAnalysisRunOptions,
} from "@/lib/surface-analysis-coordinator";

export function useSurfaceAnalysisCoordinator() {
  const coordinatorRef = useRef<SurfaceAnalysisCoordinator | null>(null);
  if (!coordinatorRef.current) coordinatorRef.current = new SurfaceAnalysisCoordinator();
  const coordinator = coordinatorRef.current;
  const state = useSyncExternalStore(coordinator.subscribe, coordinator.getSnapshot, coordinator.getSnapshot);
  useEffect(() => () => coordinator.dispose(), [coordinator]);

  const run = useCallback((plan: SurfaceAnalysisPlan, options?: SurfaceAnalysisRunOptions) => (
    coordinator.run(plan, options)
  ), [coordinator]);
  const cancel = useCallback(() => coordinator.cancel(), [coordinator]);
  const isRunning = useCallback(() => coordinator.isRunning(), [coordinator]);

  return { state, run, cancel, isRunning };
}
