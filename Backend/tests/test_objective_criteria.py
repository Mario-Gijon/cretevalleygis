"""Objective criteria and shared OpenLayers parity fixture checks."""

from __future__ import annotations

import json
from pathlib import Path
import unittest
from datetime import datetime, timezone
from uuid import UUID
from pydantic import ValidationError

from app.objective_comparisons import (
    ObjectiveAlternative,
    ObjectiveComparisonRequest,
    _cell,
    _mark_cross_alternative_incomparability,
    publication_document,
)

from app.objective_criteria import (
    CRITERION_BY_ID,
    OBJECTIVE_CRITERIA,
    OBJECTIVE_CRITERIA_CATALOG_VERSION,
    OBJECTIVE_EVALUATION_POLICIES,
    OBJECTIVE_EVALUATION_POLICY_VERSION,
    catalog_response,
    criterion_value,
    spherical_area_m2,
    spherical_perimeter_m,
)


FIXTURE = json.loads((Path(__file__).parent / "fixtures" / "objective_criteria_parity.json").read_text())
TOLERANCE_RELATIVE = 1e-11
TOLERANCE_ABSOLUTE = 1e-9


class ObjectiveCriteriaTests(unittest.TestCase):
    def assertClose(self, actual: float, expected: float) -> None:  # noqa: N802
        self.assertAlmostEqual(actual, expected, delta=max(TOLERANCE_ABSOLUTE, abs(expected) * TOLERANCE_RELATIVE))

    def test_catalog_is_versioned_and_matches_the_shared_stable_ids(self) -> None:
        catalog = catalog_response()
        self.assertEqual(catalog["catalog_version"], OBJECTIVE_CRITERIA_CATALOG_VERSION)
        self.assertEqual(len(OBJECTIVE_CRITERIA), 21)
        self.assertEqual([item.id for item in OBJECTIVE_CRITERIA], FIXTURE["criterion_ids"])
        self.assertEqual(set(CRITERION_BY_ID), set(FIXTURE["criterion_ids"]))
        self.assertTrue(all(item["definition_version"] for item in catalog["criteria"]))
        self.assertEqual(len(OBJECTIVE_EVALUATION_POLICIES), 21)
        self.assertTrue(all(item["eligibility_policy"]["policy_version"] == OBJECTIVE_EVALUATION_POLICY_VERSION
                            for item in catalog["criteria"]))
        self.assertEqual(OBJECTIVE_EVALUATION_POLICIES["elevation-mean-m"]["minimum_valid_samples"], 1)
        self.assertEqual(OBJECTIVE_EVALUATION_POLICIES["slope-mean-percent"]["minimum_valid_samples"], 1)
        self.assertEqual(OBJECTIVE_EVALUATION_POLICIES["elevation-standard-deviation-m"]["minimum_valid_samples"], 2)

    def test_spherical_geometry_metrics_match_openlayers_10_11(self) -> None:
        for label, geometry in FIXTURE["geometries"].items():
            with self.subTest(geometry=label):
                self.assertClose(spherical_area_m2(geometry), geometry["expected_area_m2"])
                self.assertClose(spherical_perimeter_m(geometry), geometry["expected_perimeter_m"])
                self.assertClose(criterion_value(CRITERION_BY_ID["geometry-area-ha"], geometry, None), geometry["expected_area_m2"] / 10_000)
                self.assertClose(criterion_value(CRITERION_BY_ID["geometry-perimeter-m"], geometry, None), geometry["expected_perimeter_m"])

    def test_nineteen_analytic_criteria_use_unrounded_stored_statistics_and_counts(self) -> None:
        geometry = FIXTURE["geometries"]["polygon_with_hole"]
        for criterion_id, expected in FIXTURE["expected_values"].items():
            with self.subTest(criterion=criterion_id):
                actual = criterion_value(CRITERION_BY_ID[criterion_id], geometry, FIXTURE["analysis_result"])
                self.assertIsNotNone(actual)
                self.assertClose(actual, expected)
        self.assertEqual(criterion_value(CRITERION_BY_ID["slope-minimum-percent"], geometry, FIXTURE["analysis_result"]), 0)
        self.assertEqual(criterion_value(CRITERION_BY_ID["elevation-minimum-m"], geometry, FIXTURE["analysis_result"]), -12.5)
        self.assertEqual(criterion_value(CRITERION_BY_ID["slope-up-to-15-percent"], geometry, FIXTURE["analysis_result"]), 50)

    def test_zero_null_missing_categories_and_zero_denominator_remain_distinct(self) -> None:
        geometry = FIXTURE["geometries"]["polygon_with_hole"]
        result = json.loads(json.dumps(FIXTURE["analysis_result"]))
        self.assertEqual(criterion_value(CRITERION_BY_ID["slope-minimum-percent"], geometry, result), 0)
        self.assertEqual(criterion_value(CRITERION_BY_ID["aspect-flat-percent"], geometry, result), 0)
        result["elevation"]["statistics"] = None
        self.assertIsNone(criterion_value(CRITERION_BY_ID["elevation-minimum-m"], geometry, result))
        result["slope"]["distribution"]["denominator_pixel_count"] = 0
        self.assertIsNone(criterion_value(CRITERION_BY_ID["slope-up-to-15-percent"], geometry, result))
        result["aspect"]["distribution"]["categories"] = [
            category for category in result["aspect"]["distribution"]["categories"] if category["id"] != "aspect-flat"
        ]
        self.assertIsNone(criterion_value(CRITERION_BY_ID["aspect-flat-percent"], geometry, result))
        self.assertEqual(result["elevation"]["quality"]["valid_coverage_percent"], 70)

    def test_partial_measurement_keeps_its_value_and_quality_in_the_published_cell(self) -> None:
        geometry = FIXTURE["geometries"]["polygon_with_hole"]
        row = {"geometry_object": geometry, "geometry_fingerprint": "a" * 64}
        analysis = {
            "id": UUID("11111111-1111-4111-8111-111111111111"),
            "analysis_job_id": "synthetic-job",
            "analysis_schema_version": "terrain-zonal-1.1-style-v1",
            "analysis_algorithm_version": "synthetic-zonal-v1",
            "source": "Synthetic terrain fixture",
            "resolution_m": 30,
            "horizontal_crs": "EPSG:32635",
            "data_status": "partial_data",
            "result_fingerprint": "b" * 64,
            "calculated_at": datetime(2026, 12, 1, tzinfo=timezone.utc),
            "result_payload": {
                "elevation": {
                    "status": "partial_data",
                    "statistics": {"mean": 0},
                    "quality": {
                        "valid_pixel_count": 3,
                        "included_pixel_count": 4,
                        "valid_coverage_percent": 75,
                        "raster_footprint_coverage_percent": 100,
                        "resolution_m": {"x": 30, "y": 30},
                        "crs": "EPSG:32635",
                        "source": "Synthetic terrain fixture",
                        "source_version": "fixture-v1",
                    },
                    "warnings": ["One pixel is NoData."],
                },
            },
        }

        cell = _cell(
            ObjectiveAlternative(
                geometry_id=UUID("22222222-2222-4222-8222-222222222222"),
                geometry_revision=1,
            ),
            "elevation-mean-m",
            row,
            analysis,
            False,
        )

        self.assertEqual(cell["status"], "partial_data")
        self.assertEqual(cell["value"], 0)
        self.assertEqual(cell["unit"], "m")
        self.assertEqual(cell["quality"]["valid_pixel_count"], 3)
        self.assertEqual(cell["provenance"]["calculated_at"], "2026-12-01T00:00:00+00:00")

    def test_unverified_coverage_keeps_informational_value_but_is_not_dss_eligible(self) -> None:
        geometry = FIXTURE["geometries"]["polygon_with_hole"]
        row = {"geometry_object": geometry, "geometry_fingerprint": "a" * 64}
        result = json.loads(json.dumps(FIXTURE["analysis_result"]))
        result["elevation"]["status"] = "coverage_unverified"
        result["elevation"]["quality"].update({
            "coverage_state": "unverified",
            "valid_coverage_percent": None,
            "effective_valid_coverage_percent": None,
            "valid_surface_area_m2": None,
        })
        analysis = {
            "id": UUID("11111111-1111-4111-8111-111111111111"),
            "analysis_job_id": "unverified-coverage",
            "analysis_schema_version": "terrain-zonal-1.3-style-v1",
            "analysis_algorithm_version": "synthetic-zonal-v3",
            "source": "Synthetic terrain fixture",
            "resolution_m": 30,
            "horizontal_crs": "EPSG:32635",
            "data_status": "coverage_unverified",
            "result_fingerprint": "b" * 64,
            "calculated_at": datetime(2026, 12, 1, tzinfo=timezone.utc),
            "result_payload": result,
        }

        cell = _cell(
            ObjectiveAlternative(
                geometry_id=UUID("22222222-2222-4222-8222-222222222222"),
                geometry_revision=1,
            ),
            "elevation-mean-m",
            row,
            analysis,
            False,
        )

        self.assertEqual(cell["status"], "available")
        self.assertEqual(cell["data_status"], "coverage_unverified")
        self.assertEqual(cell["evaluation_reason"], "coverage_unverified")
        self.assertFalse(cell["evaluation_eligible"])
        self.assertIsNone(cell["evaluation_value"])
        self.assertIsNotNone(cell["value"])
        self.assertIsNone(cell["quality"]["valid_coverage_percent"])

    def test_different_known_resolutions_require_manual_review(self) -> None:
        alternatives = [
            {"cells": [{
                "criterion_id": "elevation-mean-m", "value": 10.0, "status": "available",
                "reference_value": 10.0, "evaluation_value": 10.0, "evaluation_eligible": True,
                "evaluation_reason": None, "data_status": "available",
                "comparability": {"state": "comparable", "reason": None},
                "quality": {"resolution_m": {"x": resolution, "y": resolution}, "source": "DEM"},
                "provenance": {},
            }]}
            for resolution in (30, 90)
        ]

        _mark_cross_alternative_incomparability(alternatives, ["elevation-mean-m"])

        self.assertEqual([item["cells"][0]["status"] for item in alternatives], ["available", "available"])
        self.assertEqual([item["cells"][0]["data_status"] for item in alternatives], ["available", "available"])
        self.assertEqual([item["cells"][0]["evaluation_eligible"] for item in alternatives], [False, False])
        self.assertEqual(alternatives[0]["cells"][0]["comparability"]["different_properties"], ["resolution_m"])

    def test_identical_source_scales_remain_available(self) -> None:
        alternatives = [
            {"cells": [{
                "criterion_id": "elevation-mean-m", "value": 10.0, "status": "available",
                "reference_value": 10.0, "evaluation_value": 10.0, "evaluation_eligible": True,
                "evaluation_reason": None, "data_status": "available",
                "comparability": {"state": "comparable", "reason": None},
                "quality": {"resolution_m": {"x": 30, "y": 30}, "source": "DEM", "crs": crs},
                "provenance": {},
            }]}
            for crs in ("EPSG:32635", "EPSG:32636")
        ]

        _mark_cross_alternative_incomparability(alternatives, ["elevation-mean-m"])

        self.assertEqual([item["cells"][0]["status"] for item in alternatives], ["available", "available"])

    def test_different_known_source_dates_require_manual_review(self) -> None:
        alternatives = [
            {"cells": [{
                "criterion_id": "elevation-mean-m", "value": 10.0, "status": "available",
                "reference_value": 10.0, "evaluation_value": 10.0, "evaluation_eligible": True,
                "evaluation_reason": None, "data_status": "available",
                "comparability": {"state": "comparable", "reason": None},
                "quality": {
                    "resolution_m": {"x": 30, "y": 30}, "source": "DEM",
                    "source_date": source_date,
                },
                "provenance": {},
            }]}
            for source_date in ("2025-01-01", "2026-01-01")
        ]

        _mark_cross_alternative_incomparability(alternatives, ["elevation-mean-m"])

        self.assertEqual([item["cells"][0]["status"] for item in alternatives], ["available", "available"])
        self.assertEqual([item["cells"][0]["comparability"]["state"] for item in alternatives], ["incompatible", "incompatible"])
        self.assertEqual(
            alternatives[0]["cells"][0]["comparability"]["different_properties"],
            ["source_date"],
        )

    def test_technical_generation_timestamp_and_crs_do_not_make_sources_incomparable(self) -> None:
        alternatives = [
            {"cells": [{
                "criterion_id": "elevation-mean-m", "value": 10.0, "status": "available",
                "reference_value": 10.0, "evaluation_value": 10.0, "evaluation_eligible": True,
                "evaluation_reason": None, "data_status": "available",
                "comparability": {"state": "comparable", "reason": None},
                "quality": {"resolution_m": {"x": 30, "y": 30}, "source": "DEM",
                            "technical_generation_timestamp": generated, "crs": crs},
                "provenance": {},
            }]}
            for generated, crs in (("2026-01-01T10:00:00Z", "EPSG:32635"), ("2026-02-02T10:00:00Z", "EPSG:32636"))
        ]
        _mark_cross_alternative_incomparability(alternatives, ["elevation-mean-m"])
        self.assertEqual([item["cells"][0]["comparability"]["state"] for item in alternatives], ["comparable", "comparable"])
        self.assertEqual([item["cells"][0]["status"] for item in alternatives], ["available", "available"])

    def test_zonal_coverage_schema_changes_do_not_create_false_incomparability(self) -> None:
        def cell(schema: str, *, coverage: str = "complete", derivative_version: str = "derivatives-4") -> dict:
            eligible = coverage == "complete"
            return {
                "criterion_id": "elevation-mean-m",
                "value": 515.3,
                "reference_value": 515.3,
                "evaluation_value": 515.3 if eligible else None,
                "evaluation_eligible": eligible,
                "evaluation_reason": None if eligible else "coverage_unverified",
                "data_status": "available" if eligible else "coverage_unverified",
                "status": "available",
                "comparability": {"state": "comparable", "reason": None},
                "quality": {
                    "resolution_m": {"x": 30, "y": 30},
                    "source": "Copernicus DEM GLO-30 Public",
                    "coverage_state": coverage,
                },
                "provenance": {
                    "analysis_schema_version": f"terrain-zonal-{schema}-horn-{derivative_version}-prep-v2",
                    "analysis_algorithm_version": f"zonal:{schema};derivatives:{derivative_version};Horn;preparation:prep-v2",
                },
            }

        alternatives = [{"cells": [cell("1.2")]}, {"cells": [cell("1.4")]}]
        _mark_cross_alternative_incomparability(alternatives, ["elevation-mean-m"])
        self.assertEqual([item["cells"][0]["comparability"]["state"] for item in alternatives], ["comparable", "comparable"])
        self.assertTrue(all(item["cells"][0]["evaluation_eligible"] for item in alternatives))

        unverified = [{"cells": [cell("1.2", coverage="unverified")]}, {"cells": [cell("1.4")]}]
        _mark_cross_alternative_incomparability(unverified, ["elevation-mean-m"])
        self.assertEqual(unverified[0]["cells"][0]["data_status"], "coverage_unverified")
        self.assertEqual(unverified[0]["cells"][0]["evaluation_reason"], "coverage_unverified")
        self.assertFalse(unverified[0]["cells"][0]["evaluation_eligible"])
        self.assertTrue(unverified[1]["cells"][0]["evaluation_eligible"])
        self.assertEqual([item["cells"][0]["comparability"]["state"] for item in unverified], ["comparable", "comparable"])

        changed_recipe = [{"cells": [cell("1.2")]}, {"cells": [cell("1.4", derivative_version="derivatives-5")]}]
        _mark_cross_alternative_incomparability(changed_recipe, ["elevation-mean-m"])
        self.assertEqual([item["cells"][0]["comparability"]["state"] for item in changed_recipe], ["incompatible", "incompatible"])

    def test_single_sample_means_are_estimates_but_variability_and_extrema_are_blocked(self) -> None:
        from copy import deepcopy

        geometry = FIXTURE["geometries"]["polygon_with_hole"]
        result = deepcopy(FIXTURE["analysis_result"])
        for key in ("elevation", "slope", "aspect"):
            result[key]["status"] = "available"
            result[key]["quality"].update({
                "coverage_state": "complete", "valid_coverage_percent": 100,
                "effective_valid_coverage_percent": 100, "valid_pixel_count": 1,
                "representativeness": {"state": "single_sample", "sample_count": 1},
            })
        result["aspect"]["quality"]["direction_pixel_count"] = 0
        analysis = {
            "id": UUID("11111111-1111-4111-8111-111111111111"), "analysis_job_id": "single-sample",
            "analysis_schema_version": "terrain-zonal-1.2-style-v1", "analysis_algorithm_version": "synthetic-zonal-v2",
            "source": "Synthetic DEM", "resolution_m": 30, "horizontal_crs": "EPSG:32635",
            "data_status": "available", "result_fingerprint": "b" * 64,
            "calculated_at": datetime(2026, 12, 1, tzinfo=timezone.utc), "result_payload": result,
        }
        row = {"geometry_object": geometry, "geometry_fingerprint": "a" * 64}
        item = ObjectiveAlternative(geometry_id=UUID("22222222-2222-4222-8222-222222222222"), geometry_revision=1)
        mean = _cell(item, "elevation-mean-m", row, analysis, False)
        deviation = _cell(item, "elevation-standard-deviation-m", row, analysis, False)
        maximum = _cell(item, "elevation-maximum-m", row, analysis, False)
        self.assertTrue(mean["evaluation_eligible"])
        self.assertEqual(mean["representativeness"]["state"], "single_sample")
        self.assertFalse(deviation["evaluation_eligible"])
        self.assertFalse(maximum["evaluation_eligible"])
        self.assertEqual(deviation["evaluation_reason"], "insufficient_representative_samples")
        self.assertEqual(_cell(item, "aspect-north-percent", row, analysis, False)["status"], "not_applicable")

    def test_publication_summary_separates_partial_values_from_empty_cells(self) -> None:
        geometry_id = UUID("33333333-3333-4333-8333-333333333333")
        document = {
            "alternatives": [{
                "geometry_id": str(geometry_id),
                "geometry_revision": 1,
                "cells": [
                    {"criterion_id": "elevation-mean-m", "value": 0, "status": "partial_data"},
                    {"criterion_id": "elevation-maximum-m", "value": None, "status": "insufficient_data"},
                    {"criterion_id": "slope-mean-percent", "value": 10.0, "status": "available", "data_status": "coverage_unverified"},
                ],
            }],
            "selection": {"criteria": ["elevation-mean-m", "elevation-maximum-m"]},
        }

        result = publication_document(document, {}, {geometry_id: {"geometry_revision": 1}}, [])

        self.assertEqual(result["completeness"]["partial_value_count"], 1)
        self.assertEqual(result["completeness"]["null_value_count"], 1)
        self.assertEqual(result["completeness"]["coverage_unverified_count"], 1)
        self.assertTrue(result["completeness"]["partial"])

        unverified_only = {
            "alternatives": [{
                "geometry_id": str(geometry_id),
                "geometry_revision": 1,
                "cells": [{"criterion_id": "slope-mean-percent", "value": 10.0,
                           "status": "available", "data_status": "coverage_unverified"}],
            }],
            "selection": {"criteria": ["slope-mean-percent"]},
        }
        unknown_result = publication_document(unverified_only, {}, {geometry_id: {"geometry_revision": 1}}, [])
        self.assertEqual(unknown_result["completeness"]["coverage_unverified_count"], 1)
        self.assertFalse(unknown_result["completeness"]["partial"])

    def test_comparison_selection_rejects_duplicates_unknown_ids_and_client_values(self) -> None:
        geometry_id = "11111111-1111-4111-8111-111111111111"
        request = ObjectiveComparisonRequest.model_validate({
            "alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1}],
            "criteria": ["geometry-area-ha"],
        })
        self.assertEqual(request.alternatives[0].geometry_revision, 1)
        explicit_none = ObjectiveComparisonRequest.model_validate({
            "alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1, "analysis_selection": "none"}],
            "criteria": ["elevation-minimum-m"],
            "expected_content_fingerprint": "a" * 64,
        })
        self.assertEqual(explicit_none.alternatives[0].analysis_selection, "none")
        self.assertEqual(explicit_none.expected_content_fingerprint, "a" * 64)
        invalid_inputs = [
            {"alternatives": [
                {"geometry_id": geometry_id, "geometry_revision": 1},
                {"geometry_id": geometry_id, "geometry_revision": 1},
            ], "criteria": ["geometry-area-ha"]},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1}], "criteria": ["not-a-criterion"]},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1}], "criteria": ["geometry-area-ha"], "values": [99]},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": True}], "criteria": ["geometry-area-ha"]},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1}], "criteria": ["geometry-area-ha", "geometry-area-ha"]},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1, "analysis_id": "33333333-3333-4333-8333-333333333333", "analysis_selection": "none"}], "criteria": ["geometry-area-ha"]},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1}], "criteria": ["geometry-area-ha"], "expected_content_fingerprint": "not-a-sha"},
            {"alternatives": [{"geometry_id": geometry_id, "geometry_revision": 1, "analysis_selection": "latest"}], "criteria": ["geometry-area-ha"]},
        ]
        for payload in invalid_inputs:
            with self.subTest(payload=payload), self.assertRaises(ValidationError):
                ObjectiveComparisonRequest.model_validate(payload)


if __name__ == "__main__":
    unittest.main()
