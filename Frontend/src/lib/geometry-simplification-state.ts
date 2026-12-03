export const MAX_SIMPLIFICATION_TOLERANCE_M = 50_000;

export type SimplificationToleranceUnit = "m" | "km";

export function normalizeSimplificationTolerance(
  value: string | number,
  unit: SimplificationToleranceUnit,
): number | null {
  if (typeof value === "string" && value.trim() === "") return null;
  const numeric = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const meters = numeric * (unit === "km" ? 1000 : 1);
  if (!Number.isFinite(meters) || meters > MAX_SIMPLIFICATION_TOLERANCE_M) return null;
  return Math.round(meters * 1000) / 1000;
}

export function convertSimplificationToleranceValue(
  value: string,
  from: SimplificationToleranceUnit,
  to: SimplificationToleranceUnit,
): string {
  if (from === to || value.trim() === "") return value;
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return value;
  const converted = from === "m" ? numeric / 1000 : numeric * 1000;
  return String(Number(converted.toPrecision(12)));
}

export type SimplificationMetrics = {
  inputVertices: number;
  resultVertices: number;
  removedVertices: number;
  reductionPercent: number;
  areaDelta: number;
  areaDeltaPercent: number;
};

export function getSimplificationMetrics(
  inputVertices: number,
  resultVertices: number,
  inputArea: number,
  resultArea: number,
): SimplificationMetrics | null {
  if (
    !Number.isInteger(inputVertices)
    || !Number.isInteger(resultVertices)
    || inputVertices < 1
    || resultVertices < 1
    || resultVertices > inputVertices
    || !Number.isFinite(inputArea)
    || !Number.isFinite(resultArea)
    || inputArea <= 0
    || resultArea <= 0
  ) return null;
  const removedVertices = inputVertices - resultVertices;
  const areaDelta = resultArea - inputArea;
  return {
    inputVertices,
    resultVertices,
    removedVertices,
    reductionPercent: removedVertices / inputVertices * 100,
    areaDelta,
    areaDeltaPercent: areaDelta / inputArea * 100,
  };
}
