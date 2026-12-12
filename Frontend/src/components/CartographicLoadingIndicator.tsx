import { useEffect, useRef, useState } from "react";
import { Clock3, LoaderCircle } from "lucide-react";
import {
  CartographicLoadPresentationController,
  type CartographicLoad,
  type CartographicLoadingPresentation,
} from "@/lib/cartographic-loading";

export function CartographicLoadingIndicator({
  loads,
  className = "",
}: {
  loads: readonly CartographicLoad[];
  className?: string;
}) {
  const [presentation, setPresentation] = useState<CartographicLoadingPresentation | null>(null);
  const controllerRef = useRef<CartographicLoadPresentationController | null>(null);

  useEffect(() => {
    const controller = new CartographicLoadPresentationController(setPresentation);
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) controllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    controllerRef.current?.update(loads);
  }, [loads]);

  if (!presentation) return null;
  return <div
    className={`cartographic-loading-indicator${className ? ` ${className}` : ""}`}
    role="status"
    aria-live="polite"
    aria-atomic="true"
    data-prolonged={presentation.prolonged ? "true" : undefined}
  >
    {presentation.uncertain
      ? <Clock3 size={15} className="cartographic-loading-indicator__uncertain" aria-hidden="true" />
      : <LoaderCircle size={15} className="cartographic-loading-indicator__spinner" aria-hidden="true" />}
    <span>{presentation.message}</span>
  </div>;
}
