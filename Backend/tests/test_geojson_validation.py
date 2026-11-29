"""Fast structural checks for the persistent GeoJSON contract."""

from __future__ import annotations

import math
import unittest

from app.geojson_validation import GeoJSONValidationError, validate_geojson_geometry


class GeoJSONValidationTests(unittest.TestCase):
    def assert_invalid(self, geometry) -> None:
        with self.assertRaises(GeoJSONValidationError):
            validate_geojson_geometry(geometry)

    def test_accepts_all_supported_geometries_with_holes_and_components(self) -> None:
        geometries = [
            {"type": "Point", "coordinates": [24.85, 35.2]},
            {"type": "LineString", "coordinates": [[-3.7, 40.4], [-3.6, 40.5]]},
            {
                "type": "Polygon",
                "coordinates": [
                    [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
                    [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]],
                ],
            },
            {
                "type": "MultiPolygon",
                "coordinates": [
                    [[[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
                     [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]]],
                    [[[10, 10], [12, 10], [12, 12], [10, 12], [10, 10]]],
                ],
            },
        ]
        for geometry in geometries:
            with self.subTest(kind=geometry["type"]):
                self.assertIs(validate_geojson_geometry(geometry), geometry)

    def test_rejects_unhandled_types_features_crs_and_unknown_members(self) -> None:
        for geometry in (
            {"type": "MultiPoint", "coordinates": [[0, 0]]},
            {"type": "GeometryCollection", "geometries": []},
            {"type": "Feature", "geometry": {"type": "Point", "coordinates": [0, 0]}},
            {"type": "Point", "coordinates": [0, 0], "crs": {"type": "name"}},
            {"type": "Point", "coordinates": [0, 0], "properties": {}},
            {"type": [], "coordinates": [0, 0]},
        ):
            with self.subTest(geometry=geometry):
                self.assert_invalid(geometry)

    def test_rejects_non_numeric_non_finite_out_of_range_and_non_2d_positions(self) -> None:
        invalid_positions = (
            [True, 0],
            ["1", 0],
            [math.nan, 0],
            [math.inf, 0],
            [180.00001, 0],
            [0, -90.00001],
            [0, 0, 100],
            [0],
        )
        for coordinates in invalid_positions:
            with self.subTest(coordinates=coordinates):
                self.assert_invalid({"type": "Point", "coordinates": coordinates})

    def test_rejects_short_lines_open_or_short_rings_and_empty_polygons(self) -> None:
        self.assert_invalid({"type": "LineString", "coordinates": [[0, 0]]})
        self.assert_invalid({"type": "Polygon", "coordinates": []})
        self.assert_invalid({"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [0, 0]]]})
        self.assert_invalid({
            "type": "Polygon",
            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1]]],
        })
        self.assert_invalid({"type": "MultiPolygon", "coordinates": []})

    def test_enforces_vertex_limit_without_rounding_or_mutating_coordinates(self) -> None:
        coordinates = [[float(index % 170), float((index // 170) % 80)] for index in range(50_001)]
        self.assert_invalid({"type": "LineString", "coordinates": coordinates})
        original = {"type": "Point", "coordinates": [-3.703800000000011, 40.41680000000007]}
        validated = validate_geojson_geometry(original)
        self.assertEqual(validated["coordinates"], original["coordinates"])


if __name__ == "__main__":
    unittest.main()
