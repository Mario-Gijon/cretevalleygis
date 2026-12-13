import type { SolarProduct, SolarPlane, SolarSource } from "./solar-products.ts";
import { isSolarProductAnalyticallyAvailable, type SolarZonalStatistics } from "./solar-zonal-analysis.ts";
import type { SolarAnalysisIdentity } from "./solar-zonal-analysis.ts";
import type { SolarAnalysisDetail } from "./solar-analysis-persistence.ts";

export type SolarObjectiveCriterion = {
  id: string;
  name: string;
  description: string;
  category: "solar";
  dependencies: readonly [];
  unit: "kWh/m²/año";
  productId: string;
  source: SolarSource;
  plane: SolarPlane;
  period: "2014-2024";
};

export type SolarObjectiveCellStatus = "available" | "partial_data" | "no_data" | "incompatible" | "unavailable" | "pending";

export type SolarObjectiveCellEvaluation = {
  status: SolarObjectiveCellStatus;
  value: number | null;
  coveragePercent: number | null;
  validCellCount: number | null;
  algorithmVersion: string | null;
  singleCell: boolean;
  result?: SolarZonalStatistics;
};

const solarCriterion = (source: SolarSource, plane: SolarPlane, label: string): SolarObjectiveCriterion => {
  const planeId = plane === "horizontal" ? "horizontal" : "optimal";
  const planeLabel = plane === "horizontal" ? "plano horizontal" : "inclinación óptima";
  const productId = `pvgis6.annual_irradiation.${source.toLowerCase()}.${plane}.${"2014-2024"}`;
  return {
    id: `solar-irradiation-mean-pvgis6-${source.toLowerCase()}-${planeId}-2014-2024`,
    name: `${source} · ${label}`,
    description: `Irradiación media anual ponderada de PVGIS ${source}, ${planeLabel}, para el período 2014–2024.`,
    category: "solar",
    dependencies: [],
    unit: "kWh/m²/año",
    productId,
    source,
    plane,
    period: "2014-2024",
  };
};

export const SOLAR_OBJECTIVE_CRITERIA: readonly SolarObjectiveCriterion[] = [
  solarCriterion("ERA5", "horizontal", "Horizontal"),
  solarCriterion("ERA5", "optimal_surface_tilt", "Inclinación óptima"),
  solarCriterion("SARAH3", "horizontal", "Horizontal"),
  solarCriterion("SARAH3", "optimal_surface_tilt", "Inclinación óptima"),
];

export const SOLAR_OBJECTIVE_CATEGORY = { id: "solar", name: "Energía solar" } as const;

export const SINGLE_CELL_SOLAR_COMPARISON_HELP = "La superficie con datos válidos está representada por una única celda solar. El resultado permite estimar la irradiación media de esa superficie, pero no distinguir pequeñas variaciones dentro del terreno.";

export function defaultComparisonCriterionIds(terrainCriterionIds: readonly string[], includeSolar: boolean): string[] {
  return includeSolar
    ? [...terrainCriterionIds, ...SOLAR_OBJECTIVE_CRITERIA.map((criterion) => criterion.id)]
    : [...terrainCriterionIds];
}

export function isCurrentSolarComparisonRun(run: AbortController, activeRun: AbortController | null): boolean {
  return activeRun === run && !run.signal.aborted;
}

export function haveCompatibleSolarAlgorithmVersions(evaluations: readonly { status: string; value: number | null; algorithmVersion: string | null }[]): boolean {
  const versions = new Set(evaluations
    .filter((cell) => (cell.status === "available" || cell.status === "partial_data") && cell.value !== null)
    .map((cell) => cell.algorithmVersion)
    .filter((version): version is string => Boolean(version)));
  return versions.size <= 1;
}

/** Compares a stored result with the version reported by the running analysis engine. */
export function isSolarAlgorithmVersionOutdated(resultVersion: string | null, currentVersion: string | null | undefined): boolean {
  return Boolean(resultVersion && currentVersion && resultVersion !== currentVersion);
}

export function isCurrentSolarSnapshotForIdentity(
  identity: SolarAnalysisIdentity,
  binding: { geometryId: string; geometryRevision: number; geometryChangesPending: boolean; eligible: boolean } | null | undefined,
  detail: SolarAnalysisDetail,
  product: SolarProduct,
): boolean {
  const persistent = identity.persistentIdentity;
  return Boolean(persistent && binding?.eligible && !binding.geometryChangesPending
    && binding.geometryId === persistent.geometryId
    && binding.geometryRevision === persistent.geometryRevision
    && detail.project_id === persistent.projectId
    && detail.geometry_id === persistent.geometryId
    && detail.geometry_revision === persistent.geometryRevision
    && detail.current_geometry_revision === persistent.geometryRevision
    && detail.is_current_revision
    && detail.is_latest_for_revision_and_product
    && detail.product_id === product.id
    && detail.source === product.source
    && detail.plane === product.plane
    && detail.period === product.period
    && detail.unit === product.analytical_unit
    && detail.algorithm_version === detail.result.algorithm_version
    && detail.data_status === detail.result.status
    && detail.source_availability === product.availability.state);
}

function productMatchesCriterion(product: SolarProduct, criterion: SolarObjectiveCriterion): boolean {
  return product.id === criterion.productId
    && product.source === criterion.source
    && product.plane === criterion.plane
    && product.variable === "global_solar_irradiation"
    && product.period === criterion.period
    && product.analytical_unit === "kWh/m²/year"
    && product.analytical_eligible;
}

function resultMatchesProduct(result: SolarZonalStatistics, product: SolarProduct): boolean {
  const identity = result.product;
  return result.schema_version === "1.0"
    && typeof result.algorithm_version === "string" && result.algorithm_version.trim().length > 0
    && identity.id === product.id
    && identity.source === product.source
    && identity.plane === product.plane
    && identity.variable === product.variable
    && identity.period === product.period
    && identity.unit === product.analytical_unit
    && identity.catalog_unit === product.catalog_unit
    && identity.provider === product.provider
    && identity.provider_version === product.provider_version
    && identity.dataset_release === product.dataset_release
    && identity.crs === product.crs
    && identity.resolution_degrees === product.grid_resolution_degrees
    && identity.license === product.license
    && identity.attribution === product.attribution
    && identity.provenance_url === product.provenance_url
    && Number.isFinite(result.coverage.valid_surface_percent)
    && result.coverage.valid_surface_percent >= 0 && result.coverage.valid_surface_percent <= 100
    && Number.isInteger(result.quality.valid_cell_count) && result.quality.valid_cell_count >= 0;
}

/** Validates the exact product and scientific metadata before exposing its weighted mean in the GIS matrix. */
export function evaluateSolarObjectiveCell(
  criterion: SolarObjectiveCriterion,
  product: SolarProduct | undefined,
  result: SolarZonalStatistics | undefined,
): SolarObjectiveCellEvaluation {
  if (!product || !isSolarProductAnalyticallyAvailable(product)) {
    return { status: "unavailable", value: null, coveragePercent: null, validCellCount: null, algorithmVersion: null, singleCell: false };
  }
  if (!productMatchesCriterion(product, criterion)) {
    return { status: "incompatible", value: null, coveragePercent: null, validCellCount: null, algorithmVersion: null, singleCell: false };
  }
  if (!result) {
    return { status: "pending", value: null, coveragePercent: null, validCellCount: null, algorithmVersion: null, singleCell: false };
  }
  if (!resultMatchesProduct(result, product)) {
    return { status: "incompatible", value: null, coveragePercent: null, validCellCount: null, algorithmVersion: null, singleCell: false };
  }
  const coveragePercent = result.coverage.valid_surface_percent;
  const validCellCount = result.quality.valid_cell_count;
  const algorithmVersion = result.algorithm_version;
  const singleCell = result.representativeness.state === "single_cell";
  if (result.status === "no_data") {
    return { status: "no_data", value: null, coveragePercent, validCellCount, algorithmVersion, singleCell, result };
  }
  const value = result.statistics.weighted_mean;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || validCellCount < 1) {
    return { status: "incompatible", value: null, coveragePercent, validCellCount, algorithmVersion, singleCell, result };
  }
  return {
    status: result.status === "partial_data" ? "partial_data" : "available",
    value,
    coveragePercent,
    validCellCount,
    algorithmVersion,
    singleCell,
    result,
  };
}
