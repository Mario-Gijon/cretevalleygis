"""Canonical geometry and exact solar execution identities."""

from __future__ import annotations

import math
import unittest

from app.solar_zonal_fingerprints import (
    canonical_geometry,
    geometry_fingerprint,
    solar_execution_fingerprint,
)


POLYGON = {
    "type": "Polygon",
    "coordinates": [[[-3.7, 37], [-3.6, 37], [-3.6, 37.1], [-3.7, 37.1], [-3.7, 37]]],
}


def result(mean: float = 12.5) -> dict:
    return {
        "schema_version": "1.0",
        "algorithm_version": "1.0.1",
        "product": {"id": "solar.fixture"},
        "statistics": {"weighted_mean": mean},
        "source_file_identity": {"sha256": "a" * 64, "catalog_manifest_sha256": "b" * 64},
    }


class SolarFingerprintTests(unittest.TestCase):
    def test_numeric_spellings_and_geojson_key_order_are_canonical(self) -> None:
        equivalent = {
            "coordinates": [[[-3.7, 37.0], [-3.6, 37.0], [-3.6, 37.1], [-3.7, 37.1], [-3.7, 37.0]]],
            "type": "Polygon",
        }
        self.assertEqual(geometry_fingerprint(POLYGON), geometry_fingerprint(equivalent))

    def test_signed_zero_is_normalized_and_geometry_order_is_preserved(self) -> None:
        positive_zero = {
            "type": "Polygon",
            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]],
        }
        negative_zero = {
            "type": "Polygon",
            "coordinates": [[[-0.0, -0.0], [1.0, 0.0], [1.0, 1.0], [-0.0, -0.0]]],
        }
        self.assertEqual(geometry_fingerprint(positive_zero), geometry_fingerprint(negative_zero))
        rotated_ring = {
            "type": "Polygon",
            "coordinates": [[[1, 0], [1, 1], [0, 0], [1, 0]]],
        }
        self.assertNotEqual(geometry_fingerprint(positive_zero), geometry_fingerprint(rotated_ring))

    def test_one_binary64_ulp_is_a_different_geometry(self) -> None:
        changed = {
            "type": "Polygon",
            "coordinates": [[
                [math.nextafter(-3.7, math.inf), 37], [-3.6, 37], [-3.6, 37.1], [-3.7, 37.1],
                [math.nextafter(-3.7, math.inf), 37],
            ]],
        }
        self.assertNotEqual(geometry_fingerprint(POLYGON), geometry_fingerprint(changed))
        self.assertIn("0x", canonical_geometry(POLYGON)["coordinates"][0][0][0])

    def test_execution_identity_covers_result_product_algorithm_and_geometry(self) -> None:
        baseline = solar_execution_fingerprint(POLYGON, "solar.fixture", result())
        self.assertEqual(baseline, solar_execution_fingerprint(POLYGON, "solar.fixture", result()))
        self.assertNotEqual(baseline, solar_execution_fingerprint(POLYGON, "solar.fixture", result(12.6)))
        self.assertNotEqual(baseline, solar_execution_fingerprint(POLYGON, "solar.other", {**result(), "product": {"id": "solar.other"}}))
        changed = {**result(), "algorithm_version": "1.0.2"}
        self.assertNotEqual(baseline, solar_execution_fingerprint(POLYGON, "solar.fixture", changed))
        changed_geometry = {"type": "Polygon", "coordinates": [[[-3.7, 37], [-3.6, 37], [-3.6, 37.2], [-3.7, 37.1], [-3.7, 37]]]}
        self.assertNotEqual(baseline, solar_execution_fingerprint(changed_geometry, "solar.fixture", result()))


if __name__ == "__main__":
    unittest.main()
