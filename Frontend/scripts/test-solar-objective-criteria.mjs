import assert from "node:assert/strict";
import { defaultComparisonCriterionIds, evaluateSolarObjectiveCell, haveCompatibleSolarAlgorithmVersions, isCurrentSolarComparisonRun, isCurrentSolarSnapshotForIdentity, isSolarAlgorithmVersionOutdated, SINGLE_CELL_SOLAR_COMPARISON_HELP, SOLAR_OBJECTIVE_CRITERIA } from "../src/lib/solar-objective-criteria.ts";
import { OBJECTIVE_CRITERIA, OBJECTIVE_CRITERION_CATEGORIES } from "../src/lib/objective-criteria.ts";

const product = {
  id: "pvgis6.annual_irradiation.era5.horizontal.2014-2024",
  title: "ERA5 annual irradiation",
  provider: "PVGIS",
  provider_version: "6.0",
  dataset_release: "2024",
  source: "ERA5",
  variable: "global_solar_irradiation",
  plane: "horizontal",
  period: "2014-2024",
  analytical_unit: "kWh/m²/year",
  catalog_unit: "kWh/m²/year",
  analytical_eligible: true,
  availability: { state: "installed_verified", installed: true, verified: true },
  geotiff_unit: "kWh/m²/year",
  nodata: -9999,
  pixel_interpretation: "area",
  crs: "EPSG:4326",
  grid_resolution_degrees: 0.1,
  license: "CC BY 4.0",
  attribution: "PVGIS",
  provenance_url: "https://example.test/pvgis",
  data_type: "Float32",
};
const result = {
  schema_version: "1.0",
  algorithm_version: "solar-zonal-2.0",
  status: "available",
  product: {
    id: product.id,
    title: product.title,
    provider: product.provider,
    provider_version: product.provider_version,
    dataset_release: product.dataset_release,
    source: product.source,
    variable: product.variable,
    plane: product.plane,
    period: product.period,
    unit: product.analytical_unit,
    catalog_unit: product.catalog_unit,
    catalog_expected_geotiff_unit_tag: product.geotiff_unit,
    nodata_value: product.nodata,
    pixel_interpretation: product.pixel_interpretation,
    crs: product.crs,
    resolution_degrees: product.grid_resolution_degrees,
    license: product.license,
    attribution: product.attribution,
    provenance_url: product.provenance_url,
    assumptions: [],
  },
  statistics: { weighted_mean: 0, minimum: 0, maximum: 0, population_weighted_variance: 0, population_weighted_standard_deviation: 0 },
  coverage: { valid_surface_percent: 100 },
  quality: { valid_cell_count: 1 },
  representativeness: { state: "single_cell" },
};
const criterion = SOLAR_OBJECTIVE_CRITERIA[0];
const identity = {
  contextKey: "project-session",
  key: "current-area-revision",
  surfaceId: "area-local-id",
  geometryType: "Polygon",
  geometryRevision: 4,
  persistentIdentity: { projectId: "project-1", geometryId: "geometry-1", geometryRevision: 12 },
};
const binding = { geometryId: "geometry-1", geometryRevision: 12, geometryChangesPending: false, eligible: true };
const savedDetail = {
  project_id: "project-1",
  geometry_id: "geometry-1",
  geometry_revision: 12,
  current_geometry_revision: 12,
  is_current_revision: true,
  is_latest_for_revision_and_product: true,
  product_id: product.id,
  source: product.source,
  plane: product.plane,
  period: product.period,
  unit: product.analytical_unit,
  algorithm_version: result.algorithm_version,
  data_status: result.status,
  source_availability: product.availability.state,
  result,
};

assert.equal(SOLAR_OBJECTIVE_CRITERIA.length, 4);
assert.equal(OBJECTIVE_CRITERIA.length, 21);
assert.equal(OBJECTIVE_CRITERIA.length + SOLAR_OBJECTIVE_CRITERIA.length, 25);
assert.equal(defaultComparisonCriterionIds(OBJECTIVE_CRITERIA.map((item) => item.id), true).length, 25, "the independent GIS comparison defaults to all 25 criteria");
assert.deepEqual(defaultComparisonCriterionIds(OBJECTIVE_CRITERIA.map((item) => item.id), false), OBJECTIVE_CRITERIA.map((item) => item.id), "the formal DSS criterion selection remains the original 21");
assert.deepEqual([...OBJECTIVE_CRITERION_CATEGORIES.map((item) => item.id), "solar"], ["geometry", "elevation", "slope", "aspect", "solar"]);
assert.deepEqual(SOLAR_OBJECTIVE_CRITERIA.map((item) => item.name), [
  "ERA5 · Horizontal", "ERA5 · Inclinación óptima", "SARAH3 · Horizontal", "SARAH3 · Inclinación óptima",
]);
assert.equal(criterion.category, "solar");
assert.equal(criterion.unit, "kWh/m²/año");
assert.equal(isCurrentSolarSnapshotForIdentity(identity, binding, savedDetail, product), true, "local and server revision counters can differ while the exact persisted binding remains current");
assert.equal(isCurrentSolarSnapshotForIdentity(identity, { ...binding, geometryRevision: 13 }, savedDetail, product), false, "a snapshot from a different server revision is stale");
assert.equal(isCurrentSolarSnapshotForIdentity(identity, { ...binding, geometryChangesPending: true }, savedDetail, product), false, "unsaved geometry edits invalidate the persisted solar value");
assert.equal(evaluateSolarObjectiveCell(criterion, product, undefined).status, "pending", "an absent analysis remains pending, not no-data");

const singleCell = evaluateSolarObjectiveCell(criterion, product, result);
assert.equal(singleCell.status, "available");
assert.equal(singleCell.value, 0, "zero is a valid solar value");
assert.equal(singleCell.singleCell, true, "single-cell representativeness does not invalidate a complete mean");
assert.equal(SINGLE_CELL_SOLAR_COMPARISON_HELP, "La superficie con datos válidos está representada por una única celda solar. El resultado permite estimar la irradiación media de esa superficie, pero no distinguir pequeñas variaciones dentro del terreno.");

const partial = evaluateSolarObjectiveCell(criterion, product, { ...result, status: "partial_data" });
assert.equal(partial.status, "partial_data");
assert.equal(partial.value, 0);

const noData = evaluateSolarObjectiveCell(criterion, product, { ...result, status: "no_data", statistics: { ...result.statistics, weighted_mean: null }, quality: { valid_cell_count: 0 } });
assert.equal(noData.status, "no_data");
assert.equal(noData.value, null, "missing solar values are never replaced with zero");

assert.equal(evaluateSolarObjectiveCell(criterion, { ...product, plane: "optimal_surface_tilt" }, result).status, "incompatible");
assert.equal(evaluateSolarObjectiveCell(criterion, product, { ...result, product: { ...result.product, unit: "kWh/m²" } }).status, "incompatible");
assert.equal(evaluateSolarObjectiveCell(criterion, product, { ...result, algorithm_version: "" }).status, "incompatible");
assert.equal(haveCompatibleSolarAlgorithmVersions([singleCell, { ...singleCell, algorithmVersion: "solar-zonal-3.0" }]), false, "areas from different scientific versions cannot share one criterion row");
assert.equal(haveCompatibleSolarAlgorithmVersions([singleCell, { ...singleCell, algorithmVersion: "solar-zonal-2.0" }]), true);
assert.equal(isSolarAlgorithmVersionOutdated("solar-zonal-1.0", "solar-zonal-current"), true);
assert.equal(isSolarAlgorithmVersionOutdated("solar-zonal-current", "solar-zonal-current"), false);
assert.equal(isSolarAlgorithmVersionOutdated("solar-zonal-1.0", null), false, "unknown current version never triggers an invented upgrade");
const oldVersionCell = evaluateSolarObjectiveCell(criterion, product, { ...result, algorithm_version: "solar-zonal-old" });
assert.equal(oldVersionCell.status, "available");
assert.equal(oldVersionCell.value, 0, "an older valid value remains available while comparability is reported separately");
assert.equal(isSolarAlgorithmVersionOutdated(oldVersionCell.algorithmVersion, "solar-zonal-current"), true);
const firstRun = new AbortController();
const secondRun = new AbortController();
assert.equal(isCurrentSolarComparisonRun(firstRun, firstRun), true);
assert.equal(isCurrentSolarComparisonRun(firstRun, secondRun), false, "an older calculation cannot update a newer run");
firstRun.abort();
assert.equal(isCurrentSolarComparisonRun(firstRun, firstRun), false, "a stopped calculation cannot update run state");
assert.equal(evaluateSolarObjectiveCell(criterion, { ...product, availability: { state: "not_installed", installed: false, verified: false } }, result).status, "unavailable");

console.log("Solar objective comparison product, version, coverage, no-data, and single-cell regressions passed.");
