"""Bound the geometry cost before terrain analysis rasterization."""

from __future__ import annotations

import unittest

from app.zonal_statistics import MAX_ANALYSIS_GEOMETRY_VERTICES, geometry_bbox_wgs84


class ZonalGeometryValidationTests(unittest.TestCase):
    def test_accepts_a_small_wgs84_polygon(self) -> None:
        geometry = {
            "type": "Polygon",
            "coordinates": [[[24.8, 35.1], [24.9, 35.1], [24.9, 35.2], [24.8, 35.2], [24.8, 35.1]]],
        }
        self.assertEqual(geometry_bbox_wgs84(geometry), (24.8, 35.1, 24.9, 35.2))

    def test_rejects_analysis_geometry_above_the_existing_model_vertex_limit(self) -> None:
        ring = [[24.8, 35.1]] * (MAX_ANALYSIS_GEOMETRY_VERTICES + 1)
        geometry = {"type": "Polygon", "coordinates": [ring]}
        with self.assertRaisesRegex(ValueError, "50,000-vertex analysis limit"):
            geometry_bbox_wgs84(geometry)


if __name__ == "__main__":
    unittest.main()
