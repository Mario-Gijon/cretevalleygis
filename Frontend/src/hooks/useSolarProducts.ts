import { useCallback, useEffect, useRef, useState } from "react";
import { protectedFetch } from "@/auth/protectedFetch";
import { isLatestSolarRequest, parseSolarProductCatalog, type SolarCatalogState } from "@/lib/solar-products";

const INITIAL_STATE: SolarCatalogState = {
  status: "loading",
  products: [],
  message: "Consultando el catálogo solar…",
};

export function useSolarProducts() {
  const [state, setState] = useState<SolarCatalogState>(INITIAL_STATE);
  const [revision, setRevision] = useState(0);
  const requestIdRef = useRef(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    const requestId = ++requestIdRef.current;
    setState(INITIAL_STATE);

    void protectedFetch("/api/solar/products", {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    }).then(async (response) => {
      if (!isLatestSolarRequest(requestId, requestIdRef.current, controller.signal.aborted)) return;
      if (response.status === 401) {
        setState({ status: "session-invalid", products: [], message: "La sesión GIS ha caducado. Inicia sesión de nuevo para consultar las capas solares." });
        return;
      }
      if (response.status === 403) {
        setState({ status: "not-authorized", products: [], message: "La sesión actual no puede consultar el catálogo solar." });
        return;
      }
      if (!response.ok) {
        setState({ status: "network-error", products: [], message: "No se pudo consultar el catálogo solar." });
        return;
      }
      let payload: unknown;
      try { payload = await response.json(); }
      catch {
        if (isLatestSolarRequest(requestId, requestIdRef.current, controller.signal.aborted)) {
          setState({ status: "invalid-response", products: [], message: "El catálogo solar devolvió una respuesta ilegible." });
        }
        return;
      }
      try {
        const catalog = parseSolarProductCatalog(payload);
        if (isLatestSolarRequest(requestId, requestIdRef.current, controller.signal.aborted)) {
          setState({ status: "available", products: catalog.products, analysisAlgorithmVersion: catalog.analysis_algorithm_version, message: "" });
        }
      } catch {
        if (isLatestSolarRequest(requestId, requestIdRef.current, controller.signal.aborted)) {
          setState({ status: "invalid-response", products: [], message: "El catálogo solar no coincide con el contrato esperado." });
        }
      }
    }).catch(() => {
      if (!isLatestSolarRequest(requestId, requestIdRef.current, controller.signal.aborted)) return;
      setState({ status: "network-error", products: [], message: "No se pudo conectar con el catálogo solar." });
    });

    return () => {
      controller.abort();
      requestIdRef.current += 1;
    };
  }, [revision]);

  return { ...state, refresh };
}
