"""Internal solar criterion identity, eligibility and set compatibility."""

from __future__ import annotations

import copy
from datetime import datetime, timezone
import hashlib
import unittest
from uuid import uuid4

from fastapi import HTTPException

from app.solar_objective_criteria import (
    POSTGIS_GEOMETRY_FINGERPRINT_FORMAT,
    SOLAR_GEOMETRY_FINGERPRINT_FORMAT,
    SOLAR_IRRADIATION_PRODUCT_IDS,
    SOLAR_OBJECTIVE_CRITERIA,
    SOLAR_OBJECTIVE_ELIGIBILITY_POLICY_ID,
    SolarObjectiveAlternative,
    SolarSnapshotContractError,
    _compatibility_body,
    _resolve_comparability,
    _snapshot_cell,
    _unavailable_cell,
    _validate_result_semantics,
    solar_objective_criteria_catalog,
    _expected_product_fields,
    resolve_solar_objective_criteria,
)
from app.solar_zonal_fingerprints import geometry_fingerprint, solar_execution_fingerprint
from app.analysis_persistence import canonical_json_bytes
from app.auth import Principal
from solar_products import DATASET_RELEASE, PRODUCTS, PROVIDER_PRODUCT


GEOMETRY = {
    "type": "Polygon",
    "coordinates": [[[-3.7, 37.7], [-3.6, 37.7], [-3.6, 37.8], [-3.7, 37.7]]],
}
ALGORITHM_AREA = {
    "1.0.1": "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0)",
    "1.0.2": "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0), locally translated to the geometry envelope center for overlays",
    "1.0.3": "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0), locally translated to the geometry envelope center for overlays",
}


def criterion(source: str = "SARAH3", plane: str = "horizontal"):
    return next(item for item in SOLAR_OBJECTIVE_CRITERIA if item.source == source and item.plane == plane)


def result_fixture(
    definition=None,
    *,
    algorithm: str = "1.0.2",
    data_status: str = "available",
    cells: int = 2,
    value: float = 0.0,
    source_sha: str = "a" * 64,
    manifest_sha: str = "b" * 64,
) -> dict:
    definition = definition or criterion()
    archive, raster = PRODUCTS[definition.product_id]
    result = {
        "schema_version": "1.0",
        "algorithm_version": algorithm,
        "status": data_status,
        "product": {
            **_expected_product_fields(definition),
            "assumptions": list(archive.assumptions),
        },
        "source_raster_metadata": {
            "observed_unit_tag": raster.expected_gdal_unit,
            "pixel_interpretation": raster.pixel_interpretation,
            "data_type": raster.data_type,
        },
        "source_file_identity": {
            "filename": raster.filename,
            "size_bytes": raster.raster_bytes,
            "sha256": source_sha,
            "catalog_manifest_sha256": manifest_sha,
            "verification": "verified solar catalog bundle",
        },
        "method": {
            "weighting": "native-cell polygon intersection area in square metres",
            "area": ALGORITHM_AREA[algorithm],
            "raster_read": "original GeoTIFF at native resolution; no overviews or resampling",
            "boundary_semantics": (
                "intersections above the numerical area floor count; subthreshold overlaps are retained when their combined area exceeds area reconciliation tolerance; shared edges count once at most"
                if algorithm == "1.0.3"
                else "intersections above the numerical area floor count; shared edges count once at most"
            ),
            "accumulation": "Float64 math.fsum with a centered weighted mean and population variance",
            "edge_densification": "source lon/lat segments recursively subdivided until quarter, midpoint and three-quarter probes fit the chord tolerance",
            "sampled_projected_edge_deviation_tolerance_m": 0.1,
            "minimum_cell_intersection_area_m2": {
                "absolute": 1e-6,
                "relative_to_cell": 1e-12,
                "relative_to_total_geometry": 1e-12,
            },
            "area_reconciliation_tolerance": {
                "absolute_cap_m2": 1e-6,
                "relative": 5e-9,
                "ulp_multiplier": 64.0,
                "formula": "human-readable area tolerance description",
            },
        },
        "statistics": {
            "weighted_mean": None if data_status == "no_data" else value,
            "minimum": None if data_status == "no_data" else value,
            "maximum": None if data_status == "no_data" else value,
            "population_weighted_variance": None if data_status == "no_data" else 0.0,
            "population_weighted_standard_deviation": None if data_status == "no_data" else 0.0,
        },
        "coverage": {},
        "quality": {},
        "representativeness": {},
        "warnings": [],
    }
    if data_status == "no_data":
        total, within, valid, nodata, outside = 100.0, 0.0, 0.0, 0.0, 100.0
        intersected = valid_cells = nodata_cells = 0
        rep_state = "none"
    elif data_status == "partial_data":
        total, within, valid, nodata, outside = 100.0, 50.0, 50.0, 0.0, 50.0
        valid_cells = max(1, cells)
        nodata_cells = 0
        intersected = valid_cells
        rep_state = "single_cell" if valid_cells == 1 else "multiple_cells"
    else:
        total, within, valid, nodata, outside = 100.0, 100.0, 100.0, 0.0, 0.0
        valid_cells = cells
        nodata_cells = 0
        intersected = valid_cells
        rep_state = "single_cell" if valid_cells == 1 else "multiple_cells"
    result["coverage"] = {
        "total_geometry_area_m2": total,
        "within_raster_area_m2": within,
        "valid_surface_area_m2": valid,
        "nodata_area_m2": nodata,
        "outside_raster_area_m2": outside,
        "raster_extent_percent": within,
        "valid_surface_percent": valid,
        "valid_within_extent_percent": 0.0 if within == 0 else 100.0 * valid / within,
    }
    result["quality"] = {
        "intersected_unique_cell_count": intersected,
        "candidate_cell_count": max(1, intersected),
        "valid_cell_count": valid_cells,
        "nodata_cell_count": nodata_cells,
    }
    result["representativeness"] = {
        "state": rep_state,
        "native_grid_resolution_degrees": raster.pixel_size_degrees,
        "approximate_cell_dimensions_at_intersection_centroid_m": None if rep_state == "none" else {
            "east_west_m": 1000.0,
            "north_south_m": 1000.0,
        },
        "warnings": [],
    }
    if rep_state == "single_cell":
        warning = "One native raster cell represents the valid surface; full coverage does not describe within-cell variability."
        result["representativeness"]["warnings"].append(warning)
        result["warnings"].append(warning)
    if data_status == "partial_data":
        result["warnings"].append("Part of the geometry is outside the product extent or overlaps NoData.")
    if data_status == "no_data":
        result["warnings"].append("No positive-area valid raster cells intersect the geometry.")
    return result


def snapshot_row(definition=None, *, result=None, geometry=None, snapshot_id=None) -> tuple[dict, dict]:
    definition = definition or criterion()
    geometry = copy.deepcopy(geometry or GEOMETRY)
    result = copy.deepcopy(result or result_fixture(definition))
    geometry_id = uuid4()
    project_id = uuid4()
    row = {
        "solar_id": snapshot_id or uuid4(),
        "project_id": project_id,
        "geometry_id": geometry_id,
        "geometry_revision": 1,
        "current_geometry_revision": 1,
        "product_id": definition.product_id,
        "source": definition.source,
        "plane": definition.plane,
        "period": definition.period,
        "unit": definition.unit,
        "persistence_schema_version": "1.0",
        "result_schema_version": "1.0",
        "algorithm_version": result["algorithm_version"],
        "data_status": result["status"],
        "result_payload": result,
        "geometry_crs": "EPSG:4326",
        "geometry_snapshot": geometry,
        "geometry_fingerprint": geometry_fingerprint(geometry),
        "execution_fingerprint_format": "solar-execution-v1",
        "content_fingerprint": "0" * 64,
        "calculated_at": datetime(2026, 12, 5, tzinfo=timezone.utc),
        "saved_at": datetime(2026, 12, 5, tzinfo=timezone.utc),
    }
    row["execution_fingerprint"] = solar_execution_fingerprint(geometry, definition.product_id, result)
    from app.solar_objective_criteria import _content_fingerprint

    row["content_fingerprint"] = _content_fingerprint(row)
    alternative = {
        "project_id": project_id,
        "geometry_id": geometry_id,
        "geometry_revision": 1,
        "current_geometry_revision": 1,
        "geometry_type": geometry["type"],
        "geometry_fingerprint": hashlib.sha256(b"postgis-ewkb synthetic").hexdigest(),
        "solar_geometry_fingerprint": geometry_fingerprint(geometry),
    }
    return row, alternative


class SolarObjectiveDefinitionTests(unittest.TestCase):
    def test_exact_four_versioned_product_definitions(self):
        catalog = solar_objective_criteria_catalog()
        self.assertEqual(len(catalog["criteria"]), 4)
        self.assertEqual({item.id for item in SOLAR_OBJECTIVE_CRITERIA}, {
            "solar-irradiation-mean-pvgis6-era5-horizontal-2014-2024",
            "solar-irradiation-mean-pvgis6-era5-optimal-2014-2024",
            "solar-irradiation-mean-pvgis6-sarah3-horizontal-2014-2024",
            "solar-irradiation-mean-pvgis6-sarah3-optimal-2014-2024",
        })
        self.assertEqual(len({item.id for item in SOLAR_OBJECTIVE_CRITERIA}), 4)
        self.assertTrue(all(len(item.id) <= 128 for item in SOLAR_OBJECTIVE_CRITERIA))
        self.assertEqual({item.product_id for item in SOLAR_OBJECTIVE_CRITERIA}, set(SOLAR_IRRADIATION_PRODUCT_IDS))
        self.assertTrue(all(item.category == "solar" and item.category_name == "Energía solar" and item.unit == "kWh/m²/year" for item in SOLAR_OBJECTIVE_CRITERIA))
        self.assertTrue(all(item.period == "2014-2024" and item.recommended_optimization == "maximize" for item in SOLAR_OBJECTIVE_CRITERIA))
        self.assertTrue(all(item.definition_version == "1.0.0" for item in SOLAR_OBJECTIVE_CRITERIA))
        self.assertTrue(all(item.eligibility_policy_id == SOLAR_OBJECTIVE_ELIGIBILITY_POLICY_ID for item in SOLAR_OBJECTIVE_CRITERIA))
        self.assertTrue(all(item.extraction_method == "result.statistics.weighted_mean" for item in SOLAR_OBJECTIVE_CRITERIA))
        for item in SOLAR_OBJECTIVE_CRITERIA:
            archive, raster = PRODUCTS[item.product_id]
            self.assertEqual(item.source, raster.source)
            self.assertEqual(item.plane, raster.plane)
            self.assertEqual(item.provider_product, PROVIDER_PRODUCT)
            self.assertEqual(item.dataset_release, DATASET_RELEASE)
            self.assertEqual(set(item.geometry_types), {"Polygon", "MultiPolygon"})

    def test_product_and_plane_are_part_of_each_stable_identity(self):
        self.assertEqual(len({(item.product_id, item.plane) for item in SOLAR_OBJECTIVE_CRITERIA}), 4)
        self.assertEqual(len({item.source for item in SOLAR_OBJECTIVE_CRITERIA}), 2)
        self.assertEqual(len({item.plane for item in SOLAR_OBJECTIVE_CRITERIA}), 2)


class SolarObjectiveEligibilityTests(unittest.TestCase):
    def test_complete_multiple_cells_and_zero_are_eligible_without_rounding(self):
        definition = criterion()
        row, alternative = snapshot_row(definition, result=result_fixture(definition, cells=3, value=0.0))
        cell = _snapshot_cell(row, alternative, definition)
        self.assertEqual(cell["status"], "available")
        self.assertEqual(cell["value"], 0.0)
        self.assertEqual(cell["reference_value"], 0.0)
        self.assertEqual(cell["individual_eligibility"]["state"], "eligible")
        self.assertEqual(cell["provenance"]["geometry_fingerprint_format"], POSTGIS_GEOMETRY_FINGERPRINT_FORMAT)
        self.assertEqual(cell["provenance"]["solar_geometry_fingerprint_format"], SOLAR_GEOMETRY_FINGERPRINT_FORMAT)
        self.assertNotEqual(cell["provenance"]["geometry_fingerprint"], cell["provenance"]["solar_geometry_fingerprint"])

    def test_single_cell_is_eligible_with_mandatory_warning(self):
        definition = criterion()
        row, alternative = snapshot_row(definition, result=result_fixture(definition, cells=1, value=1200.0))
        cell = _snapshot_cell(row, alternative, definition)
        self.assertEqual(cell["individual_eligibility"], {"state": "eligible", "reason": "single_cell_warning"})
        self.assertTrue(any("One native raster cell" in warning for warning in cell["quality"]["warnings"]))
        self.assertEqual(cell["quality"]["representativeness"]["state"], "single_cell")

    def test_partial_value_is_informative_but_never_an_evaluation_value(self):
        definition = criterion()
        row, alternative = snapshot_row(definition, result=result_fixture(definition, data_status="partial_data", value=1800.125))
        cell = _snapshot_cell(row, alternative, definition)
        self.assertEqual(cell["status"], "partial_data")
        self.assertEqual(cell["value"], 1800.125)
        self.assertEqual(cell["individual_eligibility"]["reason"], "partial_coverage")
        self.assertIsNone(cell["evaluation_value"])

    def test_no_data_never_becomes_zero(self):
        definition = criterion()
        row, alternative = snapshot_row(definition, result=result_fixture(definition, data_status="no_data"))
        cell = _snapshot_cell(row, alternative, definition)
        self.assertEqual(cell["status"], "insufficient_data")
        self.assertIsNone(cell["value"])
        self.assertEqual(cell["individual_eligibility"]["reason"], "no_data")

    def test_partial_label_with_complete_area_partition_is_rejected(self):
        definition = criterion()
        result = result_fixture(definition, data_status="partial_data")
        result["coverage"].update({
            "within_raster_area_m2": 100.0,
            "valid_surface_area_m2": 100.0,
            "outside_raster_area_m2": 0.0,
            "raster_extent_percent": 100.0,
            "valid_surface_percent": 100.0,
            "valid_within_extent_percent": 100.0,
        })
        row, _ = snapshot_row(definition, result=result)
        with self.assertRaisesRegex(SolarSnapshotContractError, "partial_coverage_incoherent"):
            _validate_result_semantics(row, definition, result)

    def test_invalid_nonfinite_or_null_measurements_are_not_eligible(self):
        definition = criterion()
        for invalid in (None, float("nan"), float("inf")):
            result = result_fixture(definition)
            result["statistics"]["weighted_mean"] = invalid
            # Invalid values must reach the semantic validator directly. NaN
            # cannot be represented in canonical JSON or PostgreSQL JSONB.
            row, _ = snapshot_row(definition)
            with self.assertRaises(SolarSnapshotContractError):
                _validate_result_semantics(row, definition, result)

    def test_coverage_surfaces_and_percentages_must_reconcile(self):
        definition = criterion()
        result = result_fixture(definition)
        result["coverage"]["outside_raster_area_m2"] = 20.0
        row, _ = snapshot_row(definition, result=result)
        with self.assertRaisesRegex(SolarSnapshotContractError, "coverage_incoherent"):
            _validate_result_semantics(row, definition, result)

    def test_unbounded_tolerances_are_rejected_but_formula_prose_is_not_identity(self):
        definition = criterion()
        result = result_fixture(definition)
        result["method"]["area_reconciliation_tolerance"]["relative"] = 0.02
        row, _ = snapshot_row(definition, result=result)
        with self.assertRaisesRegex(SolarSnapshotContractError, "tolerance_incompatible"):
            _validate_result_semantics(row, definition, result)

        allowed = result_fixture(definition)
        allowed["method"]["area_reconciliation_tolerance"]["formula"] = "Different explanatory wording"
        row, _ = snapshot_row(definition, result=allowed)
        resolved, signature, *_ = _validate_result_semantics(row, definition, allowed)
        self.assertEqual(resolved["method"]["area_reconciliation_tolerance"]["formula"], "Different explanatory wording")
        self.assertEqual(len(signature["sha256"]), 64)

    def test_geometry_fingerprint_must_match_exact_current_geojson(self):
        definition = criterion()
        row, alternative = snapshot_row(definition)
        alternative["solar_geometry_fingerprint"] = "f" * 64
        with self.assertRaisesRegex(SolarSnapshotContractError, "geometry_fingerprint_incompatible"):
            _snapshot_cell(row, alternative, definition)
        alternative["solar_geometry_fingerprint"] = None
        with self.assertRaisesRegex(SolarSnapshotContractError, "geometry_fingerprint_incompatible"):
            _snapshot_cell(row, alternative, definition)

    def test_content_and_execution_fingerprints_are_both_checked(self):
        definition = criterion()
        row, alternative = snapshot_row(definition)
        changed_content = dict(row, content_fingerprint="f" * 64)
        with self.assertRaisesRegex(SolarSnapshotContractError, "content_fingerprint_incompatible"):
            _snapshot_cell(changed_content, alternative, definition)

        changed_execution = dict(row, execution_fingerprint="f" * 64)
        from app.solar_objective_criteria import _content_fingerprint
        changed_execution["content_fingerprint"] = _content_fingerprint(changed_execution)
        with self.assertRaisesRegex(SolarSnapshotContractError, "execution_fingerprint_incompatible"):
            _snapshot_cell(changed_execution, alternative, definition)

    def test_wrong_criterion_product_is_rejected(self):
        definition = criterion()
        wrong_definition = criterion("ERA5", "horizontal")
        wrong_result = result_fixture(wrong_definition)
        row, _ = snapshot_row(wrong_definition, result=wrong_result)
        with self.assertRaisesRegex(SolarSnapshotContractError, "product_incompatible"):
            _validate_result_semantics(row, definition, wrong_result)

    def test_historical_algorithms_remain_resolvable_but_not_mixed(self):
        definition = criterion()
        row_old, alternative_old = snapshot_row(definition, result=result_fixture(definition, algorithm="1.0.1"))
        old_cell = _snapshot_cell(row_old, alternative_old, definition)
        row_new, alternative_new = snapshot_row(definition, result=result_fixture(definition, algorithm="1.0.2"))
        new_cell = _snapshot_cell(row_new, alternative_new, definition)
        row_fixed, alternative_fixed = snapshot_row(definition, result=result_fixture(definition, algorithm="1.0.3"))
        fixed_cell = _snapshot_cell(row_fixed, alternative_fixed, definition)
        self.assertEqual(old_cell["individual_eligibility"]["state"], "eligible")
        self.assertEqual(new_cell["individual_eligibility"]["state"], "eligible")
        self.assertEqual(fixed_cell["individual_eligibility"]["state"], "eligible")
        row_new_for_fixed, alternative_new_for_fixed = snapshot_row(
            definition, result=result_fixture(definition, algorithm="1.0.2")
        )
        new_cell_for_fixed = _snapshot_cell(row_new_for_fixed, alternative_new_for_fixed, definition)
        new_comparison = _resolve_comparability([new_cell_for_fixed, fixed_cell])
        self.assertEqual(new_comparison["state"], "incompatible")
        self.assertFalse(new_comparison["evaluation_eligible"])
        comparison = _resolve_comparability([old_cell, new_cell])
        self.assertEqual(comparison["state"], "incompatible")
        self.assertFalse(comparison["evaluation_eligible"])
        self.assertIsNone(old_cell["evaluation_value"])
        self.assertIsNone(new_cell["evaluation_value"])

    def test_same_version_across_projects_is_globally_comparable(self):
        definition = criterion()
        cells = []
        for _ in range(2):
            row, alternative = snapshot_row(definition, result=result_fixture(definition, cells=2, value=1500.0))
            cells.append(_snapshot_cell(row, alternative, definition))
        comparison = _resolve_comparability(cells)
        self.assertEqual(comparison["state"], "compatible")
        self.assertTrue(comparison["evaluation_eligible"])
        self.assertTrue(all(cell["evaluation_value"] == 1500.0 for cell in cells))

    def test_product_source_plane_unit_period_and_raster_hash_are_in_signature(self):
        definition = criterion()
        result = result_fixture(definition)
        from app.solar_objective_criteria import _method_contract
        base = _compatibility_body(definition, result, _method_contract(result, "1.0.2"))
        variants = []
        for key, value in (
            ("product_id", "pvgis6.annual_irradiation.era5.horizontal.2014-2024"),
            ("source", "ERA5"),
            ("plane", "optimal_surface_tilt"),
            ("unit", "kWh/m²"),
            ("period", "2013-2023"),
            ("criterion_method", "unreviewed-method/2.0"),
            ("extraction_method", "client-supplied-value"),
            ("catalog_unit", "kWh/m2"),
            ("nodata_value", -8888.0),
            ("source_raster_sha256", "c" * 64),
            ("catalog_manifest_sha256", "d" * 64),
        ):
            variants.append({**base, key: value})
        signatures = {hashlib.sha256(canonical_json_bytes(item)).hexdigest() for item in [base, *variants]}
        self.assertEqual(len(signatures), len(variants) + 1)

    def test_missing_and_stale_snapshots_have_distinct_reasons(self):
        definition = criterion()
        alternative = {
            "project_id": uuid4(), "geometry_id": uuid4(), "geometry_revision": 2,
            "current_geometry_revision": 2, "geometry_fingerprint": "a" * 64,
            "solar_geometry_fingerprint": "b" * 64,
        }
        missing = _unavailable_cell(definition, alternative=alternative, status_value="pending", reason="snapshot_missing")
        stale = _unavailable_cell(definition, alternative=alternative, status_value="incompatible", reason="stale_snapshot_revision")
        self.assertEqual(missing["individual_eligibility"]["reason"], "snapshot_missing")
        self.assertEqual(stale["individual_eligibility"]["reason"], "stale_snapshot_revision")


class SolarObjectiveResolverBoundaryTests(unittest.IsolatedAsyncioTestCase):
    async def test_authorization_failure_is_hidden_as_not_found(self):
        class NoRowsCursor:
            async def fetchall(self):
                return []

        class Connection:
            async def execute(self, query, params):
                self.query = query
                self.params = params
                return NoRowsCursor()

        connection = Connection()
        with self.assertRaises(HTTPException) as raised:
            await resolve_solar_objective_criteria(
                connection,
                Principal("b" * 24, "user"),
                [SolarObjectiveAlternative(uuid4(), uuid4(), 1)],
                [criterion().id],
            )
        self.assertEqual(raised.exception.status_code, 404)
        self.assertIn("saved.calculated_at DESC, saved.saved_at DESC, saved.id DESC LIMIT 1", connection.query)
        self.assertIn("owner_user_id = %s", connection.query)

    async def test_duplicate_and_unknown_criteria_fail_before_query(self):
        class Connection:
            async def execute(self, *args, **kwargs):
                raise AssertionError("invalid selection must not query PostgreSQL")

        alternative = SolarObjectiveAlternative(uuid4(), uuid4(), 1)
        with self.assertRaises(HTTPException) as duplicate:
            await resolve_solar_objective_criteria(Connection(), Principal("a" * 24, "user"), [alternative], [criterion().id, criterion().id])
        self.assertEqual(duplicate.exception.status_code, 422)
        with self.assertRaises(HTTPException) as unknown:
            await resolve_solar_objective_criteria(Connection(), Principal("a" * 24, "user"), [alternative], ["geometry-area-ha"])
        self.assertEqual(unknown.exception.status_code, 422)


if __name__ == "__main__":
    unittest.main()
