"""Synthetic raster tests for coverage, NoData, and pixel inclusion semantics."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import numpy as np
from osgeo import gdal, osr

from app.main import analysis_data_status
from app.zonal_statistics import calculate_zonal_terrain_statistics


NODATA = -9999.0
ORIGIN_X = 500_000.0
ORIGIN_Y = 3_890_000.0
CRS_EPSG = 32635


class ZonalStatisticsTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.directory = Path(self.temporary.name)
        self.projected = osr.SpatialReference()
        self.projected.ImportFromEPSG(CRS_EPSG)
        self.projected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        self.wgs84 = osr.SpatialReference()
        self.wgs84.ImportFromEPSG(4326)
        self.wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        self.to_wgs84 = osr.CoordinateTransformation(self.projected, self.wgs84)

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def geometry(self, polygons: list[list[list[tuple[float, float]]]]) -> dict:
        converted = [
            [[list(self.to_wgs84.TransformPoint(x, y)[:2]) for x, y in ring] for ring in rings]
            for rings in polygons
        ]
        if len(converted) == 1:
            return {"type": "Polygon", "coordinates": converted[0]}
        return {"type": "MultiPolygon", "coordinates": converted}

    @staticmethod
    def rectangle(x0: float, y0: float, x1: float, y1: float) -> list[tuple[float, float]]:
        return [(x0, y0), (x1, y0), (x1, y1), (x0, y1), (x0, y0)]

    def write_rasters(
        self,
        *,
        size: int = 4,
        resolution: float = 30,
        elevation: np.ndarray | None = None,
        slope: np.ndarray | None = None,
        aspect: np.ndarray | None = None,
    ) -> tuple[Path, Path, Path]:
        shape = (size, size)
        arrays = {
            "elevation": elevation if elevation is not None else np.arange(size * size, dtype=np.float32).reshape(shape),
            "slope": slope if slope is not None else np.full(shape, 5, dtype=np.float32),
            "aspect": aspect if aspect is not None else np.full(shape, 90, dtype=np.float32),
        }
        paths = []
        driver = gdal.GetDriverByName("GTiff")
        for label, values in arrays.items():
            path = self.directory / f"{label}.tif"
            dataset = driver.Create(str(path), size, size, 1, gdal.GDT_Float32)
            dataset.SetGeoTransform((ORIGIN_X, resolution, 0, ORIGIN_Y, 0, -resolution))
            dataset.SetProjection(self.projected.ExportToWkt())
            dataset.SetMetadata({
                "SOURCE_PRODUCT": "Synthetic terrain fixture",
                "PRODUCT_VERSION": "fixture-v1",
                "DATA_DATE": "2026-01-01",
            })
            band = dataset.GetRasterBand(1)
            band.SetNoDataValue(NODATA)
            band.WriteArray(values.astype(np.float32, copy=False))
            dataset.FlushCache()
            dataset = None
            paths.append(path)
        return tuple(paths)

    def calculate(self, geometry: dict, **rasters: np.ndarray) -> dict:
        paths = self.write_rasters(**rasters)
        return calculate_zonal_terrain_statistics(geometry, *paths)

    def test_zero_is_valid_and_complete_coverage_is_available(self) -> None:
        values = np.arange(16, dtype=np.float32).reshape((4, 4))
        values[1, 1] = 0
        geometry = self.geometry([[self.rectangle(ORIGIN_X + 30, ORIGIN_Y - 90, ORIGIN_X + 90, ORIGIN_Y - 30)]])

        result = self.calculate(geometry, elevation=values)

        elevation = result["elevation"]
        self.assertEqual(elevation["status"], "available")
        self.assertEqual(elevation["quality"]["valid_pixel_count"], 4)
        self.assertEqual(elevation["quality"]["included_pixel_count"], 4)
        self.assertEqual(elevation["statistics"]["minimum"], 0)
        self.assertEqual(elevation["statistics"]["mean"], 6.25)
        self.assertEqual(elevation["quality"]["resolution_m"], {"x": 30.0, "y": 30.0})
        self.assertEqual(elevation["quality"]["crs"], "EPSG:32635")
        self.assertEqual(elevation["quality"]["source_version"], "fixture-v1")
        self.assertEqual(elevation["quality"]["source_date"], "2026-01-01")

    def test_partial_nodata_keeps_statistics_and_marks_only_the_affected_metric(self) -> None:
        elevation = np.arange(16, dtype=np.float32).reshape((4, 4))
        elevation[1, 1] = 0
        elevation[2, 2] = NODATA
        geometry = self.geometry([[self.rectangle(ORIGIN_X + 30, ORIGIN_Y - 90, ORIGIN_X + 90, ORIGIN_Y - 30)]])

        result = self.calculate(geometry, elevation=elevation)

        self.assertEqual(result["elevation"]["status"], "partial_data")
        self.assertEqual(result["elevation"]["quality"]["valid_pixel_count"], 3)
        self.assertEqual(result["elevation"]["statistics"]["mean"], 5.0)
        self.assertEqual(result["slope"]["status"], "available")
        self.assertEqual(result["aspect"]["status"], "available")
        self.assertEqual(analysis_data_status(result), "partial_data")

    def test_nodata_in_separate_row_blocks_remains_partial_for_each_variable(self) -> None:
        size = 700
        elevation = np.ones((size, size), dtype=np.float32)
        slope = np.full((size, size), 5, dtype=np.float32)
        aspect = np.full((size, size), 90, dtype=np.float32)
        elevation[100, 100] = NODATA
        elevation[300, 300] = NODATA
        slope[400, 200] = NODATA
        aspect[600, 500] = NODATA
        geometry = self.geometry([[
            self.rectangle(ORIGIN_X, ORIGIN_Y - size * 30, ORIGIN_X + size * 30, ORIGIN_Y)
        ]])

        result = self.calculate(
            geometry, size=size, elevation=elevation, slope=slope, aspect=aspect,
        )

        expected_counts = {"elevation": size * size - 2, "slope": size * size - 1, "aspect": size * size - 1}
        for name, expected_count in expected_counts.items():
            with self.subTest(variable=name):
                variable = result[name]
                self.assertEqual(variable["status"], "partial_data")
                self.assertEqual(variable["quality"]["valid_pixel_count"], expected_count)
                self.assertEqual(variable["quality"]["coverage_state"], "partial")
                self.assertLess(variable["quality"]["valid_coverage_percent"], 100)
                self.assertEqual(
                    variable["quality"]["coverage_method"],
                    "valid-pixel-footprint-intersection-raster-crs-area-ratio-v1",
                )

    def test_unverified_coverage_is_not_reported_as_confirmed_partial_data(self) -> None:
        legacy_result = {
            name: {
                "status": "partial_data",
                "quality": {"coverage_state": "unverified", "valid_coverage_percent": None},
            }
            for name in ("elevation", "slope", "aspect")
        }

        self.assertEqual(analysis_data_status(legacy_result), "coverage_unverified")

    def test_internal_raster_mask_excludes_cells_even_when_their_values_are_finite(self) -> None:
        geometry = self.geometry([[self.rectangle(ORIGIN_X + 30, ORIGIN_Y - 90, ORIGIN_X + 90, ORIGIN_Y - 30)]])
        paths = self.write_rasters()
        dataset = gdal.Open(str(paths[0]), gdal.GA_Update)
        band = dataset.GetRasterBand(1)
        band.CreateMaskBand(gdal.GMF_PER_DATASET)
        mask = np.full((4, 4), 255, dtype=np.uint8)
        mask[1, 1] = 0
        band.GetMaskBand().WriteArray(mask)
        dataset.FlushCache()
        dataset = None

        result = calculate_zonal_terrain_statistics(geometry, *paths)

        self.assertEqual(result["elevation"]["status"], "partial_data")
        self.assertEqual(result["elevation"]["quality"]["valid_pixel_count"], 3)
        self.assertEqual(result["elevation"]["quality"]["included_pixel_count"], 4)
        self.assertEqual(result["slope"]["status"], "available")

    def test_total_nodata_stays_unavailable(self) -> None:
        values = np.full((4, 4), NODATA, dtype=np.float32)
        geometry = self.geometry([[self.rectangle(ORIGIN_X + 30, ORIGIN_Y - 90, ORIGIN_X + 90, ORIGIN_Y - 30)]])

        result = self.calculate(geometry, elevation=values, slope=values, aspect=values)

        for name in ("elevation", "slope", "aspect"):
            self.assertEqual(result[name]["status"], "no_data")
            self.assertIsNone(result[name]["statistics"])
            self.assertEqual(result[name]["quality"]["valid_pixel_count"], 0)
        self.assertEqual(analysis_data_status(result), "no_valid_data")

    def test_large_window_above_previous_two_million_cell_cap_verifies_full_coverage(self) -> None:
        size = 1_415
        values = np.ones((size, size), dtype=np.float32)
        geometry = self.geometry([[
            self.rectangle(ORIGIN_X, ORIGIN_Y - size * 30, ORIGIN_X + size * 30, ORIGIN_Y)
        ]])

        result = self.calculate(geometry, size=size, elevation=values, slope=values, aspect=values)

        self.assertGreater(result["pixel_inclusion"]["window_cell_count"], 2_000_000)
        self.assertEqual(result["pixel_inclusion"]["window_width_pixels"], size)
        self.assertEqual(result["pixel_inclusion"]["window_height_pixels"], size)
        for variable in ("elevation", "slope", "aspect"):
            with self.subTest(variable=variable):
                self.assertEqual(result[variable]["status"], "available")
                self.assertEqual(result[variable]["quality"]["coverage_state"], "complete")
                self.assertEqual(result[variable]["quality"]["valid_pixel_count"], size * size)
        self.assertEqual(analysis_data_status(result), "available")

    def test_flat_terrain_has_valid_aspect_coverage_but_no_directional_samples(self) -> None:
        geometry = self.geometry([[
            self.rectangle(ORIGIN_X, ORIGIN_Y - 120, ORIGIN_X + 120, ORIGIN_Y)
        ]])
        slopes = np.zeros((4, 4), dtype=np.float32)
        aspects = np.full((4, 4), NODATA, dtype=np.float32)

        result = self.calculate(geometry, slope=slopes, aspect=aspects)
        aspect = result["aspect"]

        self.assertEqual(aspect["status"], "available")
        self.assertEqual(aspect["quality"]["coverage_state"], "complete")
        self.assertEqual(aspect["quality"]["valid_pixel_count"], 16)
        self.assertEqual(aspect["quality"]["direction_pixel_count"], 0)
        self.assertEqual(aspect["flat_pixel_count"], 16)

    def test_one_pixel_inside_its_full_footprint_is_available_but_limited(self) -> None:
        geometry = self.geometry([[self.rectangle(ORIGIN_X, ORIGIN_Y - 30, ORIGIN_X + 30, ORIGIN_Y)]])
        result = self.calculate(geometry)

        elevation = result["elevation"]
        self.assertEqual(elevation["quality"]["valid_coverage_percent"], 100.0)
        self.assertGreater(elevation["quality"]["center_sample_surface_estimate_percent"], 99.9)
        self.assertLess(elevation["quality"]["center_sample_surface_estimate_percent"], 100.0)
        self.assertEqual(elevation["quality"]["coverage_state"], "complete")
        self.assertEqual(elevation["quality"]["representativeness"]["state"], "single_sample")
        self.assertEqual(elevation["status"], "available")
        self.assertTrue(any("One valid elevation sample" in item for item in elevation["warnings"]))

    def test_one_pixel_center_estimate_is_not_used_as_spatial_coverage(self) -> None:
        geometry = self.geometry([[self.rectangle(ORIGIN_X + 1, ORIGIN_Y - 39, ORIGIN_X + 29, ORIGIN_Y)]])
        result = self.calculate(geometry)

        elevation = result["elevation"]
        self.assertEqual(elevation["quality"]["valid_pixel_count"], 1)
        self.assertEqual(elevation["quality"]["coverage_state"], "complete")
        self.assertEqual(elevation["quality"]["valid_coverage_percent"], 100.0)
        self.assertLess(elevation["quality"]["center_sample_surface_estimate_percent"], 100.0)

    def test_geometry_crossing_raster_edge_is_partial_even_when_all_sampled_pixels_are_valid(self) -> None:
        geometry = self.geometry([[self.rectangle(ORIGIN_X, ORIGIN_Y - 30, ORIGIN_X + 120, ORIGIN_Y)]])
        result = self.calculate(geometry, size=2)

        elevation = result["elevation"]
        self.assertEqual(elevation["quality"]["valid_pixel_count"], 2)
        self.assertEqual(elevation["quality"]["included_pixel_count"], 2)
        self.assertAlmostEqual(elevation["quality"]["raster_footprint_coverage_percent"], 50, places=4)
        self.assertEqual(elevation["status"], "partial_data")

    def test_polygon_hole_and_multipolygon_use_center_inclusion(self) -> None:
        outer = self.rectangle(ORIGIN_X, ORIGIN_Y - 90, ORIGIN_X + 90, ORIGIN_Y)
        hole = self.rectangle(ORIGIN_X + 30, ORIGIN_Y - 60, ORIGIN_X + 60, ORIGIN_Y - 30)
        hole.reverse()
        polygon_with_hole = self.geometry([[outer, hole]])
        result_with_hole = self.calculate(polygon_with_hole)
        self.assertEqual(result_with_hole["pixel_inclusion"]["included_pixel_count"], 8)

        left = self.rectangle(ORIGIN_X, ORIGIN_Y - 30, ORIGIN_X + 30, ORIGIN_Y)
        right = self.rectangle(ORIGIN_X + 60, ORIGIN_Y - 30, ORIGIN_X + 90, ORIGIN_Y)
        multipolygon = self.geometry([[left], [right]])
        result_multipolygon = self.calculate(multipolygon)
        self.assertEqual(result_multipolygon["geometry_type"], "MultiPolygon")
        self.assertEqual(result_multipolygon["pixel_inclusion"]["included_pixel_count"], 2)

    def test_native_raster_resolution_is_reported_in_metres(self) -> None:
        geometry = self.geometry([[self.rectangle(ORIGIN_X, ORIGIN_Y - 30, ORIGIN_X + 30, ORIGIN_Y)]])
        result = self.calculate(geometry, resolution=15)

        self.assertEqual(result["crs"]["resolution_m"], {"x": 15.0, "y": 15.0})
        self.assertEqual(result["elevation"]["quality"]["resolution_m"], {"x": 15.0, "y": 15.0})


if __name__ == "__main__":
    unittest.main()
