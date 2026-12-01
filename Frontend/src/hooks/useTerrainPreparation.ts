import { protectedFetch } from "../auth/protectedFetch.ts";
import { useCallback, useRef, useState } from "react";
import type { TerrainJobResponse, TerrainPreparationResult, TerrainPreparationView } from "@/lib/terrain-preparation";

type TerrainPreparationJobs = Record<string, TerrainPreparationView>;
type TerrainExtent = [number, number, number, number];
type ApiErrorBody = { detail?: string | { msg?: string }[] | { message?: string } };

const POLL_INTERVAL_MS = 1500;
const MAX_POLL_ATTEMPTS = 1200;

function apiErrorMessage(status: number, body: ApiErrorBody): string {
  const detail = typeof body.detail === "string"
    ? body.detail
    : Array.isArray(body.detail)
      ? body.detail.map((item) => item.msg ?? "").join(" ")
      : body.detail?.message ?? "";
  const normalized = detail.toLowerCase();

  if (status === 409) return "Hay otra preparación en curso. Espera a que termine y vuelve a intentarlo.";
  if (status === 422 && normalized.includes("extent exceeds")) {
    const maximum = detail.match(/maximum of ([\d.]+)° per side/i)?.[1] ?? "4";
    return `El área supera la extensión máxima de ${maximum}° por lado. Reduce el polígono y vuelve a intentarlo.`;
  }
  if (status === 422 && normalized.includes("copernicus tiles; limit is")) {
    const match = detail.match(/intersects (\d+) copernicus tiles; limit is (\d+)/i);
    return match
      ? `El área necesita ${match[1]} teselas de terreno y el límite es ${match[2]}. Reduce el polígono y vuelve a intentarlo.`
      : "El área supera el límite de teselas de terreno. Reduce el polígono y vuelve a intentarlo.";
  }
  if (status === 422 && normalized.includes("million pixels; limit is")) {
    const match = detail.match(/would contain ([\d.]+) million pixels; limit is ([\d.]+) million/i);
    return match
      ? `El ráster ocuparía ${match[1]} millones de píxeles y el límite es ${match[2]} millones. Reduce el área y vuelve a intentarlo.`
      : "El ráster supera el límite de tamaño. Reduce el área y vuelve a intentarlo.";
  }
  if (status === 422) return "La extensión no es válida. Dibuja un polígono dentro del mapa y vuelve a intentarlo.";
  if (status === 503) return "El servicio de preparación no está disponible ahora mismo. El mapa base sigue funcionando.";
  return "No se pudo enviar la solicitud de preparación. El mapa base sigue disponible.";
}

function preparationFailureMessage(detail: string): string {
  const normalized = detail.toLowerCase();
  if (/time limit|exceeded the \d+-minute|timeout|timed out/.test(normalized)) {
    return "La preparación superó el tiempo límite. El servicio ya está libre; puedes reducir el área e intentarlo de nuevo.";
  }
  if (/http error (403|404)|nosuchkey|not found|no such key/.test(normalized)) {
    return "No hay datos Copernicus disponibles para esta extensión.";
  }
  if (/temporary failure|urlopen error/.test(normalized)) {
    return "No se pudo acceder a los datos del terreno. Inténtalo más tarde.";
  }
  return "No se pudo preparar el terreno para esta extensión. El mapa base sigue disponible.";
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

export function useTerrainPreparation() {
  const [jobs, setJobs] = useState<TerrainPreparationJobs>({});
  const jobsRef = useRef<TerrainPreparationJobs>({});
  const jobVersionsRef = useRef(new Map<string, number>());

  const updateJob = useCallback((elementId: string, job: TerrainPreparationView, version?: number) => {
    if (version !== undefined && jobVersionsRef.current.get(elementId) !== version) return;
    const updated = { ...jobsRef.current, [elementId]: job };
    jobsRef.current = updated;
    setJobs(updated);
  }, []);

  const removeJob = useCallback((elementId: string) => {
    jobVersionsRef.current.set(elementId, (jobVersionsRef.current.get(elementId) ?? 0) + 1);
    if (!(elementId in jobsRef.current)) return;
    const updated = { ...jobsRef.current };
    delete updated[elementId];
    jobsRef.current = updated;
    setJobs(updated);
  }, []);

  const prepareTerrain = useCallback(async (
    elementId: string,
    areaName: string,
    bboxWgs84: TerrainExtent,
  ) => {
    const current = jobsRef.current[elementId];
    if (current?.state === "submitting" || current?.state === "running") return;

    const version = (jobVersionsRef.current.get(elementId) ?? 0) + 1;
    jobVersionsRef.current.set(elementId, version);
    updateJob(elementId, { state: "submitting", message: "Enviando la solicitud…" }, version);
    try {
      const response = await protectedFetch("/api/terrain/jobs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ area_name: areaName, bbox_wgs84: bboxWgs84 }),
      });
      const data = await response.json() as TerrainJobResponse & ApiErrorBody;
      if (jobVersionsRef.current.get(elementId) !== version) return;
      if (!response.ok) {
        updateJob(elementId, { state: "error", message: apiErrorMessage(response.status, data) }, version);
        return;
      }

      if (data.status === "completed") {
        const result = data.result ?? await readResult(data.job_id);
        updateJob(elementId, {
          state: "completed",
          jobId: data.job_id,
          message: data.reused || result.preparation.reused ? "Terreno preparado · datos reutilizados." : "Terreno preparado.",
          result,
          reused: data.reused || result.preparation.reused,
        }, version);
        return;
      }

      updateJob(elementId, {
        state: "running",
        jobId: data.job_id,
        message: "Preparando el terreno. Puedes seguir usando el mapa.",
      }, version);

      for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
        await wait(POLL_INTERVAL_MS);
        if (jobVersionsRef.current.get(elementId) !== version) return;
        const statusResponse = await protectedFetch(`/api/terrain/jobs/${encodeURIComponent(data.job_id)}`);
        if (!statusResponse.ok) throw new Error("status-unavailable");
        const status = await statusResponse.json() as TerrainJobResponse;
        if (jobVersionsRef.current.get(elementId) !== version) return;

        if (status.status === "failed") {
          updateJob(elementId, {
            state: "error",
            jobId: data.job_id,
            message: preparationFailureMessage(status.error ?? ""),
          }, version);
          return;
        }
        if (status.status === "completed") {
          const result = status.result ?? await readResult(data.job_id);
          updateJob(elementId, {
            state: "completed",
            jobId: data.job_id,
            message: status.reused || result.preparation.reused ? "Terreno preparado · datos reutilizados." : "Terreno preparado.",
            result,
            reused: status.reused || result.preparation.reused,
          }, version);
          return;
        }
      }
      throw new Error("preparation-timeout");
    } catch (error) {
      if (jobVersionsRef.current.get(elementId) !== version) return;
      const detail = error instanceof Error ? error.message : "";
      const message = detail === "preparation-timeout"
        ? "La preparación está tardando más de lo esperado. Puedes volver a consultar esta área más tarde."
        : "No se pudo conectar con el servicio de preparación. El mapa base y las herramientas siguen funcionando.";
      updateJob(elementId, { state: "error", message }, version);
    }
  }, [updateJob]);

  const prepareDerivatives = useCallback(async (
    elementId: string,
    jobId: string,
  ): Promise<TerrainPreparationResult | null> => {
    const current = jobsRef.current[elementId];
    if (!current || current.state !== "completed" || !current.result) return null;
    const version = jobVersionsRef.current.get(elementId);
    if (version === undefined || current.jobId !== jobId) return null;
    if (current.derivatives?.state === "submitting" || current.derivatives?.state === "queued" || current.derivatives?.state === "running") {
      return null;
    }

    const updateDerivatives = (
      state: NonNullable<TerrainPreparationView["derivatives"]>["state"],
      message: string,
      options: { result?: TerrainPreparationResult; error?: string } = {},
    ) => {
      const previous = jobsRef.current[elementId];
      if (!previous || jobVersionsRef.current.get(elementId) !== version || previous.jobId !== jobId) return;
      const next = {
        ...previous,
        ...(options.result ? { result: options.result } : {}),
        derivatives: { state, message, ...(options.error ? { error: options.error } : {}) },
      };
      jobsRef.current = { ...jobsRef.current, [elementId]: next };
      setJobs(jobsRef.current);
    };

    updateDerivatives("submitting", "Enviando la solicitud de pendientes y orientación…");
    try {
      const response = await protectedFetch(`/api/terrain/jobs/${encodeURIComponent(jobId)}/derivatives`, { method: "POST" });
      const data = await response.json() as TerrainJobResponse & ApiErrorBody;
      if (jobVersionsRef.current.get(elementId) !== version) return null;
      if (!response.ok) {
        const message = apiErrorMessage(response.status, data);
        updateDerivatives("error", message, { error: message });
        return null;
      }

      if (data.derivatives?.status === "completed") {
        const result = data.result ?? await readResult(jobId);
        if (jobVersionsRef.current.get(elementId) !== version) return null;
        if (!result.derivatives) throw new Error("derivative-result-unavailable");
        const message = result.derivatives.reused
          ? "Pendientes y orientación disponibles · productos reutilizados."
          : "Pendientes y orientación preparadas.";
        updateDerivatives("completed", message, { result });
        return result;
      }
      if (data.derivatives?.status === "failed") {
        const message = "No se pudieron preparar las pendientes y la orientación. La elevación y el relieve siguen disponibles.";
        updateDerivatives("error", message, { error: data.derivatives.error ?? message });
        return null;
      }

      updateDerivatives("running", "Calculando pendientes y orientación. Puedes seguir usando el mapa.");
      for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
        await wait(POLL_INTERVAL_MS);
        if (jobVersionsRef.current.get(elementId) !== version) return null;
        const statusResponse = await protectedFetch(`/api/terrain/jobs/${encodeURIComponent(jobId)}`);
        if (!statusResponse.ok) throw new Error("status-unavailable");
        const status = await statusResponse.json() as TerrainJobResponse;
        if (jobVersionsRef.current.get(elementId) !== version) return null;
        const derivativeStatus = status.derivatives;
        if (derivativeStatus?.status === "failed") {
          const message = "No se pudieron preparar las pendientes y la orientación. La elevación y el relieve siguen disponibles.";
          updateDerivatives("error", message, { error: derivativeStatus.error ?? message });
          return null;
        }
        if (derivativeStatus?.status === "completed") {
          const result = status.result ?? await readResult(jobId);
          if (jobVersionsRef.current.get(elementId) !== version) return null;
          if (!result.derivatives) throw new Error("derivative-result-unavailable");
          const message = result.derivatives.reused
            ? "Pendientes y orientación disponibles · productos reutilizados."
            : "Pendientes y orientación preparadas.";
          updateDerivatives("completed", message, { result });
          return result;
        }
        if (derivativeStatus?.status === "queued") {
          updateDerivatives("queued", "Pendientes y orientación en cola. Puedes seguir usando el mapa.");
        }
      }
      throw new Error("derivative-preparation-timeout");
    } catch (error) {
      if (jobVersionsRef.current.get(elementId) !== version) return null;
      const message = error instanceof Error && error.message === "derivative-preparation-timeout"
        ? "El cálculo superó el tiempo de espera. La elevación y el relieve siguen disponibles."
        : "No se pudieron preparar las capas derivadas. La elevación y el relieve siguen disponibles.";
      updateDerivatives("error", message, { error: message });
      return null;
    }
  }, []);

  return { jobs, prepareTerrain, prepareDerivatives, removeJob };
}

async function readResult(jobId: string): Promise<TerrainPreparationResult> {
  const response = await protectedFetch(`/api/terrain/jobs/${encodeURIComponent(jobId)}/result`);
  if (!response.ok) throw new Error("result-unavailable");
  const data = await response.json() as { result: TerrainPreparationResult };
  return data.result;
}
