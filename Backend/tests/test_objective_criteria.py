"""Objective criteria and shared OpenLayers parity fixture checks."""

from __future__ import annotations

import json
from pathlib import Path
import unittest
from pydantic import ValidationError

from app.objective_comparisons import ObjectiveComparisonRequest

from app.objective_criteria import (
    CRITERION_BY_ID,
    OBJECTIVE_CRITERIA,
    OBJECTIVE_CRITERIA_CATALOG_VERSION,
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
