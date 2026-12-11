from __future__ import annotations

import json
import math
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from osgeo import gdal, ogr, osr

from app.solar_zonal_statistics import (
    SolarZonalStatisticsError,
    _cell_intersection_area,
    _calculate_dataset,
    _make_wgs84_geometry,
    _area_tolerance,
    MAX_CHORD_DEVIATION_M,
    calculate_solar_zonal_statistics,
)


NODATA = -9999.0
SOURCE_IDENTITY = {
    "filename": "synthetic.tif",
    "size_bytes": 64,
    "sha256": "0" * 64,
    "catalog_manifest_sha256": "1" * 64,
    "verification": "synthetic verified fixture",
}


def rectangle(x0: float, y0: float, x1: float, y1: float) -> dict:
    return {"type": "Polygon", "coordinates": [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]]}


def polygon_with_hole() -> dict:
    return {
        "type": "Polygon",
        "coordinates": [
            [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]],
            [[0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75], [0.25, 0.25]],
        ],
    }


def polygon_spec(width=2, height=2, resolution=1.0, origin=(-1.0, 2.0)):
    return SimpleNamespace(
        product_id="pvgis6.fixture.era5.horizontal.2014-2024",
        source="ERA5",
        variable="global_solar_irradiation",
        plane="horizontal",
        analytical_unit="kWh/m²/year",
        pixel_size_degrees=resolution,
        width=width,
        height=height,
        extent=(origin[0], origin[1] - height * resolution, origin[0] + width * resolution, origin[1]),
        nodata=NODATA,
    )


def expected_cea_y(latitude: float) -> float:
    """Independent WGS84 ellipsoidal CEA formula, used only for test oracles."""
    a = 6_378_137.0
    e2 = 6.6943799901413165e-3
    e = math.sqrt(e2)
    sine = math.sin(math.radians(latitude))
    return a * (1.0 - e2) / 2.0 * (
        sine / (1.0 - e2 * sine * sine) + math.atanh(e * sine) / e
    )


def expected_rectangle_area(x0, y0, x1, y1):
    return 6_378_137.0 * math.radians(x1 - x0) * (expected_cea_y(y1) - expected_cea_y(y0))


def independent_cea_ring_area(coordinates, subdivisions=4096):
    """Independent dense shoelace oracle using the analytic ellipsoidal CEA equations."""
    points = []
    for first, second in zip(coordinates, coordinates[1:]):
        for index in range(subdivisions):
            fraction = index / subdivisions
            longitude = first[0] + (second[0] - first[0]) * fraction
            latitude = first[1] + (second[1] - first[1]) * fraction
            points.append((6_378_137.0 * math.radians(longitude), expected_cea_y(latitude)))
    cross_terms = (
        points[index][0] * points[(index + 1) % len(points)][1]
        - points[(index + 1) % len(points)][0] * points[index][1]
        for index in range(len(points))
    )
    return abs(math.fsum(cross_terms) / 2.0)


def independent_cea_ring_perimeter(coordinates, subdivisions=4096):
    points = []
    for first, second in zip(coordinates, coordinates[1:]):
        for index in range(subdivisions):
            fraction = index / subdivisions
            longitude = first[0] + (second[0] - first[0]) * fraction
            latitude = first[1] + (second[1] - first[1]) * fraction
            points.append((6_378_137.0 * math.radians(longitude), expected_cea_y(latitude)))
    return math.fsum(
        math.hypot(points[(index + 1) % len(points)][0] - point[0], points[(index + 1) % len(points)][1] - point[1])
        for index, point in enumerate(points)
    )


def independent_cea_polygon_area(rings):
    return independent_cea_ring_area(rings[0]) - math.fsum(independent_cea_ring_area(ring) for ring in rings[1:])


def independent_cea_polygon_perimeter(rings):
    return math.fsum(independent_cea_ring_perimeter(ring) for ring in rings)


class SolarZonalStatisticsTests(unittest.TestCase):
    def setUp(self) -> None:
        gdal.UseExceptions()
        ogr.UseExceptions()
        self.temporary = tempfile.TemporaryDirectory()
        self.path = Path(self.temporary.name) / "fixture.tif"
        self.spec = polygon_spec()

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def write_raster(self, values=None, *, spec=None, mask=None, nodata=NODATA):
        spec = spec or self.spec
        values = np.asarray(values if values is not None else [[10, 20], [30, 40]], dtype=np.float32)
        driver = gdal.GetDriverByName("GTiff")
        dataset = driver.Create(str(self.path), spec.width, spec.height, 1, gdal.GDT_Float32)
        x0, y0 = spec.extent[0], spec.extent[3]
        dataset.SetGeoTransform((x0, spec.pixel_size_degrees, 0.0, y0, 0.0, -spec.pixel_size_degrees))
        wgs84 = osr.SpatialReference()
        wgs84.ImportFromEPSG(4326)
        wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        dataset.SetProjection(wgs84.ExportToWkt())
        band = dataset.GetRasterBand(1)
        if nodata is not None:
            band.SetNoDataValue(nodata)
        band.WriteArray(values)
        if mask is not None:
            band.CreateMaskBand(gdal.GMF_PER_DATASET)
            band.GetMaskBand().WriteArray(np.asarray(mask, dtype=np.uint8))
        dataset.FlushCache()
        dataset = None
        return gdal.Open(str(self.path), gdal.GA_ReadOnly)

    def calculate(self, geometry, values=None, **options):
        spec = options.get("spec") or self.spec
        dataset = self.write_raster(values, **options)
        try:
            wgs84 = _make_wgs84_geometry(geometry)
            return _calculate_dataset(wgs84, dataset, spec, SOURCE_IDENTITY)
        finally:
            dataset = None

    def test_exact_cell_inside_one_pixel(self):
        exact = self.calculate(rectangle(-1, 1, 0, 2), [[7, 9], [11, 13]])
        self.assertEqual(exact["status"], "available")
        self.assertEqual(exact["statistics"]["weighted_mean"], 7.0)
        self.assertEqual(exact["quality"]["valid_cell_count"], 1)
        self.assertEqual(exact["representativeness"]["state"], "single_cell")
        self.assertAlmostEqual(exact["coverage"]["valid_surface_percent"], 100.0)

    def test_accumulated_subthreshold_era5_edge_overlaps_reconcile(self):
        # Reproduces Alpha's global ERA5 grid alignment: each western-edge
        # sliver is below the per-cell floor, but together they exceed the
        # strict 1e-6 m² conservation tolerance and cannot be discarded.
        spec = polygon_spec(width=2048, height=401, resolution=0.1, origin=(-180.0, 75.0))
        values = np.ones((401, 2048), dtype=np.float32)
        geometry = rectangle(24.6, 35.195, 24.61, 35.205)
        result = self.calculate(geometry, values, spec=spec)

        self.assertEqual(result["status"], "available")
        self.assertEqual(result["algorithm_version"], "1.0.3")
        self.assertEqual(result["quality"]["candidate_cell_count"], 4)
        self.assertEqual(result["quality"]["intersected_unique_cell_count"], 4)
        self.assertEqual(result["quality"]["valid_cell_count"], 4)
        coverage = result["coverage"]
        self.assertAlmostEqual(coverage["valid_surface_percent"], 100.0)
        self.assertLessEqual(
            abs(coverage["valid_surface_area_m2"] - coverage["within_raster_area_m2"]),
            _area_tolerance(coverage["within_raster_area_m2"]),
        )

    def test_accumulated_subthreshold_era5_edge_reconciles_with_valid_and_nodata_pixels(self):
        spec = polygon_spec(width=2048, height=401, resolution=0.1, origin=(-180.0, 75.0))
        values = np.ones((401, 2048), dtype=np.float32)
        # This cell has a material overlap; the other subthreshold edge slivers
        # remain present, so conservation includes both valid data and NoData.
        values[398, 2046] = NODATA
        geometry = rectangle(24.6, 35.195, 24.61, 35.205)

        result = self.calculate(geometry, values, spec=spec)

        self.assertEqual(result["status"], "partial_data")
        self.assertEqual(result["algorithm_version"], "1.0.3")
        coverage = result["coverage"]
        quality = result["quality"]
        self.assertGreater(coverage["valid_surface_area_m2"], 0)
        self.assertGreater(coverage["nodata_area_m2"], 0)
        self.assertAlmostEqual(
            coverage["valid_surface_area_m2"] + coverage["nodata_area_m2"],
            coverage["within_raster_area_m2"],
            delta=_area_tolerance(coverage["within_raster_area_m2"]),
        )
        self.assertAlmostEqual(
            coverage["valid_surface_area_m2"] + coverage["nodata_area_m2"] + coverage["outside_raster_area_m2"],
            coverage["total_geometry_area_m2"],
            delta=_area_tolerance(coverage["total_geometry_area_m2"]),
        )
        self.assertEqual(result["statistics"]["weighted_mean"], 1.0)
        self.assertGreater(quality["valid_cell_count"], 0)
        self.assertGreater(quality["nodata_cell_count"], 0)

    def test_subpixel_polygon_uses_its_intersection_area(self):
        subcell = self.calculate(rectangle(-0.5, 1.5, 0, 2), [[7, 9], [11, 13]])
        self.assertEqual(subcell["statistics"]["weighted_mean"], 7.0)
        self.assertEqual(subcell["quality"]["valid_cell_count"], 1)
        self.assertAlmostEqual(
            subcell["coverage"]["valid_surface_area_m2"], expected_rectangle_area(-0.5, 1.5, 0, 2), delta=0.1
        )

    def test_equal_intersection_weights(self):
        equal = self.calculate(rectangle(-1, 1, 1, 2), [[2, 6], [0, 0]])
        self.assertAlmostEqual(equal["statistics"]["weighted_mean"], 4.0, places=10)
        self.assertEqual(equal["quality"]["valid_cell_count"], 2)

    def test_unequal_intersection_weights(self):
        unequal = self.calculate(rectangle(-0.5, 1, 0.75, 2), [[2, 6], [0, 0]])
        self.assertAlmostEqual(unequal["statistics"]["weighted_mean"], 4.4, places=9)
        self.assertEqual(unequal["quality"]["valid_cell_count"], 2)

    def test_cell_surface_changes_with_latitude(self):
        spec = polygon_spec(width=1, height=2, resolution=1.0, origin=(0.0, 2.0))
        values = [[10], [20]]
        result = self.calculate(rectangle(0, 0, 1, 2), values, spec=spec)
        north_area = expected_rectangle_area(0, 1, 1, 2)
        south_area = expected_rectangle_area(0, 0, 1, 1)
        self.assertAlmostEqual(result["statistics"]["weighted_mean"], (10 * north_area + 20 * south_area) / (north_area + south_area), places=8)
        self.assertNotEqual(north_area, south_area)

    def test_hole_is_excluded_from_area_and_samples(self):
        spec = polygon_spec(width=1, height=1, resolution=1.0, origin=(0.0, 1.0))
        result = self.calculate(polygon_with_hole(), [[5]], spec=spec)
        expected = expected_rectangle_area(0, 0, 1, 1) - expected_rectangle_area(0.25, 0.25, 0.75, 0.75)
        self.assertAlmostEqual(result["coverage"]["valid_surface_area_m2"], expected, delta=0.2)
        self.assertEqual(result["quality"]["valid_cell_count"], 1)

    def test_multipolygon_disconnected_components(self):
        separated = {
            "type": "MultiPolygon",
            "coordinates": [
                rectangle(-0.9, 1.1, -0.6, 1.9)["coordinates"],
                rectangle(0.6, 0.1, 0.9, 0.9)["coordinates"],
            ],
        }
        result = self.calculate(separated, [[2, 4], [6, 8]])
        self.assertEqual(result["quality"]["valid_cell_count"], 2)
        first_area = expected_rectangle_area(-0.9, 1.1, -0.6, 1.9)
        second_area = expected_rectangle_area(0.6, 0.1, 0.9, 0.9)
        self.assertAlmostEqual(result["statistics"]["weighted_mean"], (2 * first_area + 8 * second_area) / (first_area + second_area), places=8)

    def test_multiple_multipolygon_components_in_one_cell_count_once(self):
        same_cell = {
            "type": "MultiPolygon",
            "coordinates": [
                rectangle(-0.9, 1.1, -0.7, 1.8)["coordinates"],
                rectangle(-0.4, 1.1, -0.2, 1.8)["coordinates"],
            ],
        }
        unique = self.calculate(same_cell, [[2, 4], [6, 8]])
        self.assertEqual(unique["quality"]["valid_cell_count"], 1)
        self.assertEqual(unique["quality"]["intersected_unique_cell_count"], 1)
        self.assertEqual(unique["statistics"]["weighted_mean"], 2.0)

    def test_shared_edge_has_zero_area_in_neighbor(self):
        result = self.calculate(rectangle(0, 0, 0.5, 0.5), [[1, 2], [3, 4]])
        self.assertEqual(result["quality"]["intersected_unique_cell_count"], 1)
        self.assertEqual(result["statistics"]["weighted_mean"], 4.0)

    def test_rounding_sliver_below_cell_area_floor_is_not_counted(self):
        spec = polygon_spec(width=1, height=3, resolution=1.0, origin=(0.0, 2.0))
        result = self.calculate(rectangle(0, -3e-15, 1, 2), [[1], [2], [3]], spec=spec)
        self.assertEqual(result["quality"]["candidate_cell_count"], 3)
        self.assertEqual(result["quality"]["intersected_unique_cell_count"], 2)
        self.assertEqual(result["quality"]["valid_cell_count"], 2)
        self.assertEqual(result["quality"]["nodata_cell_count"], 0)

    def test_tiny_positive_surface_below_cell_floor_is_not_reported_as_nodata(self):
        tiny = self.calculate(rectangle(-0.5000000005, 1.4999999995, -0.5, 1.5), [[7, 9], [11, 13]])
        self.assertEqual(tiny["status"], "available")
        self.assertEqual(tiny["statistics"]["weighted_mean"], 7.0)
        self.assertGreater(tiny["coverage"]["valid_surface_area_m2"], 0.0)
        self.assertAlmostEqual(tiny["coverage"]["valid_surface_percent"], 100.0)

    def test_tiny_partial_surface_retains_area_and_fractional_coverage(self):
        tiny_across_cell_edge = rectangle(-5e-10, 1.5, 5e-10, 1.500000001)
        partial = self.calculate(tiny_across_cell_edge, [[NODATA, 20], [30, 40]])
        self.assertEqual(partial["status"], "partial_data")
        self.assertEqual(partial["quality"]["valid_cell_count"], 1)
        self.assertEqual(partial["quality"]["nodata_cell_count"], 1)
        self.assertAlmostEqual(partial["coverage"]["valid_surface_percent"], 50.0, delta=0.01)
        self.assertGreater(partial["coverage"]["valid_surface_area_m2"], 0.0)

    def test_partial_nodata_keeps_valid_statistics(self):
        values = [[NODATA, 20], [0, 40]]
        partial = self.calculate(rectangle(-1, 1, 1, 2), values)
        self.assertEqual(partial["status"], "partial_data")
        self.assertEqual(partial["statistics"]["weighted_mean"], 20.0)
        self.assertAlmostEqual(partial["coverage"]["valid_within_extent_percent"], 50.0)
        self.assertAlmostEqual(partial["coverage"]["valid_surface_area_m2"] + partial["coverage"]["nodata_area_m2"], partial["coverage"]["within_raster_area_m2"], delta=0.1)

    def test_complete_nodata_returns_null_statistics(self):
        complete = self.calculate(rectangle(-1, 1, 0, 2), [[NODATA, 20], [0, 40]])
        self.assertEqual(complete["status"], "no_data")
        self.assertIsNone(complete["statistics"]["weighted_mean"])

    def test_zero_is_a_valid_raster_value(self):
        zero = self.calculate(rectangle(-1, 1, 0, 2), [[0, 20], [30, 40]])
        self.assertEqual(zero["statistics"]["weighted_mean"], 0.0)
        self.assertEqual(zero["quality"]["valid_cell_count"], 1)

    def test_raster_mask_can_exclude_a_non_nodata_value(self):
        masked = self.calculate(rectangle(-1, 1, 0, 2), [[5, 20], [30, 40]], mask=[[0, 255], [255, 255]])
        self.assertEqual(masked["status"], "no_data")

    def test_nan_and_infinite_values_are_invalid(self):
        invalid_values = np.asarray([[np.nan, np.inf], [30, 40]], dtype=np.float32)
        invalid = self.calculate(rectangle(-1, 1, 1, 2), invalid_values)
        self.assertEqual(invalid["quality"]["valid_cell_count"], 0)
        self.assertIsNone(invalid["statistics"]["minimum"])

    def test_geometry_partly_outside_product_extent(self):
        partial = self.calculate(rectangle(-2.0, 1.0, -0.5, 2.0), [[10, 20], [30, 40]])
        self.assertEqual(partial["status"], "partial_data")
        self.assertAlmostEqual(partial["coverage"]["raster_extent_percent"], 100.0 / 3.0, places=6)
        self.assertAlmostEqual(partial["coverage"]["outside_raster_area_m2"], 2.0 * partial["coverage"]["within_raster_area_m2"], delta=0.2)

    def test_geometry_fully_outside_product_extent(self):
        outside = self.calculate(rectangle(-3.0, 1.0, -2.0, 2.0), [[10, 20], [30, 40]])
        self.assertEqual(outside["status"], "no_data")
        self.assertEqual(outside["quality"]["intersected_unique_cell_count"], 0)
        self.assertAlmostEqual(outside["coverage"]["outside_raster_area_m2"], outside["coverage"]["total_geometry_area_m2"], delta=0.1)

    def test_topologically_invalid_polygon_is_rejected(self):
        bowtie = {"type": "Polygon", "coordinates": [[[-1, 1], [0, 2], [0, 1], [-1, 2], [-1, 1]]]}
        with self.assertRaises(SolarZonalStatisticsError) as invalid:
            calculate_solar_zonal_statistics(bowtie, "unknown")
        self.assertEqual(invalid.exception.code, "invalid_input")

    def test_non_polygon_geometry_is_rejected(self):
        with self.assertRaises(SolarZonalStatisticsError) as unsupported:
            calculate_solar_zonal_statistics({"type": "LineString", "coordinates": [[0, 0], [1, 1]]}, "unknown")
        self.assertEqual(unsupported.exception.code, "invalid_input")

    def test_unknown_product_is_rejected(self):
        with self.assertRaises(SolarZonalStatisticsError) as unknown:
            calculate_solar_zonal_statistics(rectangle(0, 0, 1, 1), "unknown")
        self.assertEqual(unknown.exception.code, "unsupported_product")

    def test_photovoltaic_yield_product_is_not_authorized(self):
        with self.assertRaises(SolarZonalStatisticsError) as yield_product:
            calculate_solar_zonal_statistics(rectangle(0, 0, 1, 1), "pvgis6.pv_energy_yield.era5.horizontal.2014-2024")
        self.assertEqual(yield_product.exception.code, "unsupported_product")

    def test_unavailable_product_failure_is_sanitized(self):
        with patch("app.solar_zonal_statistics.resolve_solar_raster", side_effect=ValueError("private path details")):
            with self.assertRaises(SolarZonalStatisticsError) as unavailable:
                calculate_solar_zonal_statistics(rectangle(0, 0, 1, 1), "pvgis6.annual_irradiation.era5.horizontal.2014-2024")
        self.assertEqual(unavailable.exception.code, "product_unavailable")
        self.assertNotIn("private path", str(unavailable.exception))

    def test_candidate_budget_rejects_without_partial_result(self):
        dataset = self.write_raster([[1, 2], [3, 4]])
        try:
            geometry = _make_wgs84_geometry(rectangle(-1, 1, 1, 2))
            with patch("app.solar_zonal_statistics.MAX_CANDIDATE_CELLS", 1):
                with self.assertRaises(SolarZonalStatisticsError) as exceeded:
                    _calculate_dataset(geometry, dataset, self.spec, SOURCE_IDENTITY)
            self.assertEqual(exceeded.exception.code, "budget_exceeded")
        finally:
            dataset = None

    def test_budget_is_checked_after_native_coverage_intersection(self):
        dataset = self.write_raster([[1, 2], [3, 4]])
        geometry_wgs84 = _make_wgs84_geometry(rectangle(-0.5, 1.5, 0.5, 2.0))
        projected = _make_wgs84_geometry(rectangle(-0.5, 1.5, 0.5, 2.0))
        projected.AssignSpatialReference(osr.SpatialReference())
        try:
            with patch("app.solar_zonal_statistics._project_polygonal_geometry", return_value=projected), patch(
                "app.solar_zonal_statistics.time.monotonic", side_effect=[0.0, 1.0, 1.0, 1.0, 1.0, 16.0]
            ):
                with self.assertRaises(SolarZonalStatisticsError) as exceeded:
                    _calculate_dataset(geometry_wgs84, dataset, self.spec, SOURCE_IDENTITY)
            self.assertEqual(exceeded.exception.code, "budget_exceeded")
        finally:
            dataset = None

    def test_budget_expiry_after_each_cell_overlay_stage_stays_budget_exceeded(self):
        class FakeIntersection:
            def IsEmpty(self):
                return False

            def GetArea(self):
                return 12.0

        class FakeClipped:
            def Intersects(self, _cell):
                return True

            def Intersection(self, _cell):
                return FakeIntersection()

        cell = object()
        for deadline_check in (1, 2, 3):
            calls = 0

            def controlled_monotonic():
                nonlocal calls
                calls += 1
                return 16.0 if calls == deadline_check else 1.0

            with self.subTest(deadline_check=deadline_check), patch(
                "app.solar_zonal_statistics.time.monotonic", side_effect=controlled_monotonic
            ):
                with self.assertRaises(SolarZonalStatisticsError) as exceeded:
                    _cell_intersection_area(FakeClipped(), cell, 15.0)
            self.assertEqual(exceeded.exception.code, "budget_exceeded")

    def test_cell_overlay_native_errors_remain_processing_errors(self):
        class NativeFailure:
            def Intersects(self, _cell):
                raise RuntimeError("GEOS native failure")

        with self.assertRaises(SolarZonalStatisticsError) as failed:
            _cell_intersection_area(NativeFailure(), object(), 15.0)
        self.assertEqual(failed.exception.code, "processing_error")
        self.assertNotIn("GEOS", str(failed.exception))

    def test_regional_grid_overlay_reconciles_against_independent_cea_rectangle(self):
        spec = polygon_spec(width=100, height=100, resolution=0.01, origin=(-5.0, 45.0))
        values = np.ones((100, 100), dtype=np.float32)
        geometry = rectangle(-5.0, 44.0, -4.0, 45.0)
        result = self.calculate(geometry, values, spec=spec)
        expected = expected_rectangle_area(-5.0, 44.0, -4.0, 45.0)
        coverage = result["coverage"]
        self.assertEqual(result["status"], "available")
        self.assertEqual(result["quality"]["candidate_cell_count"], 10_000)
        self.assertAlmostEqual(coverage["total_geometry_area_m2"], expected, delta=0.02)
        self.assertLessEqual(
            abs(coverage["valid_surface_area_m2"] - coverage["total_geometry_area_m2"]),
            _area_tolerance(coverage["total_geometry_area_m2"]),
        )

    def test_area_tolerance_keeps_tiny_surface_protection_and_has_documented_scale(self):
        tiny = 1e-12
        regional = 1e12
        self.assertAlmostEqual(_area_tolerance(tiny), tiny * 5e-9)
        self.assertEqual(_area_tolerance(regional), math.ulp(regional) * 64)
        self.assertLess(_area_tolerance(regional), regional * 1e-9)

    def test_regional_oblique_hole_and_multipolygon_areas_reconcile(self):
        spec = polygon_spec(width=100, height=100, resolution=0.01, origin=(-5.0, 45.0))
        values = np.ones((100, 100), dtype=np.float32)
        oblique_with_hole = {
            "type": "Polygon",
            "coordinates": [
                [[-4.95, 44.05], [-4.08, 44.12], [-4.21, 44.94], [-4.70, 44.85], [-4.95, 44.05]],
                [[-4.62, 44.31], [-4.42, 44.31], [-4.42, 44.49], [-4.62, 44.49], [-4.62, 44.31]],
            ],
        }
        multipolygon = {
            "type": "MultiPolygon",
            "coordinates": [
                [[[-4.92, 44.10], [-4.55, 44.15], [-4.60, 44.62], [-4.92, 44.10]]],
                [[[-4.43, 44.34], [-4.12, 44.42], [-4.20, 44.89], [-4.43, 44.34]]],
            ],
        }
        cases = [
            (
                oblique_with_hole,
                independent_cea_polygon_area(oblique_with_hole["coordinates"]),
                independent_cea_polygon_perimeter(oblique_with_hole["coordinates"]),
            ),
            (
                multipolygon,
                math.fsum(independent_cea_polygon_area(polygon) for polygon in multipolygon["coordinates"]),
                math.fsum(independent_cea_polygon_perimeter(polygon) for polygon in multipolygon["coordinates"]),
            ),
        ]
        for geometry, expected_area, projected_perimeter in cases:
            with self.subTest(geometry=geometry["type"]):
                result = self.calculate(geometry, values, spec=spec)
                coverage = result["coverage"]
                self.assertEqual(result["status"], "available")
                self.assertEqual(result["algorithm_version"], "1.0.3")
                self.assertEqual(
                    result["method"]["area_reconciliation_tolerance"]["formula"],
                    "max(64 × ulp(área), min(1e-6 m², 5e-9 × área))",
                )
                self.assertGreater(result["quality"]["candidate_cell_count"], 2_000)
                # The engine approximates transformed edges with chords bounded by
                # MAX_CHORD_DEVIATION_M; the independent dense oracle follows the
                # analytic CEA curves. Bound their area difference by perimeter × deviation.
                edge_approximation_bound = projected_perimeter * MAX_CHORD_DEVIATION_M * 1.1 + 0.02
                self.assertAlmostEqual(
                    coverage["total_geometry_area_m2"],
                    expected_area,
                    delta=edge_approximation_bound,
                )
                self.assertLessEqual(
                    abs(coverage["valid_surface_area_m2"] - coverage["total_geometry_area_m2"]),
                    _area_tolerance(coverage["total_geometry_area_m2"]),
                )

    def test_regional_partial_coverage_uses_independent_area_reference(self):
        spec = polygon_spec(width=100, height=100, resolution=0.01, origin=(-5.0, 45.0))
        values = np.ones((100, 100), dtype=np.float32)
        geometry = rectangle(-5.1, 44.3, -4.9, 44.7)
        result = self.calculate(geometry, values, spec=spec)
        coverage = result["coverage"]
        expected_total = expected_rectangle_area(-5.1, 44.3, -4.9, 44.7)
        expected_inside = expected_rectangle_area(-5.0, 44.3, -4.9, 44.7)
        self.assertEqual(result["status"], "partial_data")
        self.assertAlmostEqual(coverage["total_geometry_area_m2"], expected_total, delta=0.02)
        self.assertAlmostEqual(coverage["within_raster_area_m2"], expected_inside, delta=0.02)
        self.assertAlmostEqual(coverage["valid_surface_percent"], 50.0, delta=1e-8)

    def test_partial_oblique_hole_multipolygon_pixel_edges_and_nodata_reconcile(self):
        spec = polygon_spec(width=20, height=20, resolution=0.1, origin=(0.0, 2.0))
        values = np.ones((20, 20), dtype=np.float32)
        values[11, 1] = NODATA
        geometry = {
            "type": "MultiPolygon",
            "coordinates": [
                [
                    [[-0.20, 0.22], [0.42, 0.31], [0.36, 1.34], [-0.16, 1.24], [-0.20, 0.22]],
                    [[-0.045, 0.52], [0.105, 0.535], [0.095, 0.705], [-0.035, 0.69], [-0.045, 0.52]],
                ],
                [
                    [[1.14, 0.35], [1.71, 0.405], [1.66, 0.96], [1.185, 0.91], [1.14, 0.35]],
                ],
            ],
        }
        result = self.calculate(geometry, values, spec=spec)
        coverage = result["coverage"]
        quality = result["quality"]
        self.assertEqual(result["status"], "partial_data")
        self.assertEqual(result["algorithm_version"], "1.0.3")
        self.assertGreater(coverage["outside_raster_area_m2"], 0)
        self.assertGreater(coverage["nodata_area_m2"], 0)
        self.assertGreater(coverage["valid_surface_area_m2"], 0)
        self.assertAlmostEqual(
            coverage["valid_surface_area_m2"] + coverage["nodata_area_m2"] + coverage["outside_raster_area_m2"],
            coverage["total_geometry_area_m2"],
            delta=_area_tolerance(coverage["total_geometry_area_m2"]),
        )
        self.assertAlmostEqual(
            coverage["valid_surface_area_m2"] + coverage["nodata_area_m2"],
            coverage["within_raster_area_m2"],
            delta=_area_tolerance(coverage["within_raster_area_m2"]),
        )
        self.assertAlmostEqual(
            coverage["valid_surface_percent"],
            100 * coverage["valid_surface_area_m2"] / coverage["total_geometry_area_m2"],
            places=10,
        )
        self.assertEqual(quality["intersected_unique_cell_count"], quality["valid_cell_count"] + quality["nodata_cell_count"])
        self.assertGreater(quality["candidate_cell_count"], quality["intersected_unique_cell_count"])
        self.assertGreater(quality["valid_cell_count"], 0)
        self.assertGreater(quality["nodata_cell_count"], 0)

    def test_sarah3_west_edge_drawn_geometry_reconciles_in_local_cea_coordinates(self):
        # Equivalent to the OpenLayers → WGS84 → PostGIS geometry that returned
        # HTTP 500 in the synthetic browser project. Its CEA x coordinates are
        # about 7.2 million metres from zero, where global-coordinate GEOS area
        # sums previously differed by 7.99e-6 m² across only six cells.
        spec = polygon_spec(width=2, height=3, resolution=0.05, origin=(-65.0, 0.1))
        values = np.ones((3, 2), dtype=np.float32)
        geometry = rectangle(
            -65.05389401812786,
            -0.0021897741175394,
            -64.94707704526185,
            0.05121870549326957,
        )
        result = self.calculate(geometry, values, spec=spec)
        coverage = result["coverage"]
        expected_total = expected_rectangle_area(
            -65.05389401812786,
            -0.0021897741175394,
            -64.94707704526185,
            0.05121870549326957,
        )
        expected_inside = expected_rectangle_area(
            -65.0,
            -0.0021897741175394,
            -64.94707704526185,
            0.05121870549326957,
        )
        self.assertEqual(result["status"], "partial_data")
        self.assertEqual(result["algorithm_version"], "1.0.3")
        self.assertAlmostEqual(
            coverage["raster_extent_percent"],
            100.0 * expected_inside / expected_total,
            delta=1e-8,
        )
        self.assertAlmostEqual(coverage["total_geometry_area_m2"], expected_total, delta=1e-4)
        self.assertAlmostEqual(coverage["within_raster_area_m2"], expected_inside, delta=1e-4)
        self.assertGreater(coverage["outside_raster_area_m2"], 0.0)
        self.assertEqual(result["quality"]["valid_cell_count"], 6)
        self.assertLessEqual(
            abs(coverage["within_raster_area_m2"] - coverage["valid_surface_area_m2"]),
            _area_tolerance(coverage["within_raster_area_m2"]),
        )
        self.assertLessEqual(
            abs(coverage["total_geometry_area_m2"] - coverage["valid_surface_area_m2"] - coverage["outside_raster_area_m2"]),
            _area_tolerance(coverage["total_geometry_area_m2"]),
        )

    def test_web_mercator_draw_round_trip_keeps_wgs84_analysis_area(self):
        geometry_json = {
            "type": "Polygon",
            "coordinates": [[[24.72, 35.18], [24.735, 35.181], [24.734, 35.195], [24.721, 35.194], [24.72, 35.18]]],
        }
        geometry = ogr.CreateGeometryFromJson(json.dumps(geometry_json))
        wgs84 = osr.SpatialReference()
        wgs84.ImportFromEPSG(4326)
        wgs84.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        web_mercator = osr.SpatialReference()
        web_mercator.ImportFromEPSG(3857)
        web_mercator.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        geometry.AssignSpatialReference(wgs84)
        original = geometry.Clone()
        geometry.Transform(osr.CoordinateTransformation(wgs84, web_mercator))
        geometry.Transform(osr.CoordinateTransformation(web_mercator, wgs84))
        round_trip = json.loads(geometry.ExportToJson())
        for before, after in zip(geometry_json["coordinates"][0], round_trip["coordinates"][0]):
            self.assertAlmostEqual(before[0], after[0], delta=1e-10)
            self.assertAlmostEqual(before[1], after[1], delta=1e-10)

        spec = polygon_spec(width=100, height=100, resolution=0.01, origin=(24.6, 35.35))
        result = self.calculate(round_trip, np.ones((100, 100), dtype=np.float32), spec=spec)
        self.assertEqual(result["algorithm_version"], "1.0.3")
        self.assertEqual(result["status"], "available")
        self.assertAlmostEqual(
            result["coverage"]["valid_surface_area_m2"],
            result["coverage"]["total_geometry_area_m2"],
            delta=_area_tolerance(result["coverage"]["total_geometry_area_m2"]),
        )
        self.assertGreater(result["quality"]["valid_cell_count"], 1)

    def test_coverage_surfaces_reconcile(self):
        result = self.calculate(rectangle(-1, 1, 1, 2), [[1_000_000.0, 1_000_000.125], [0, 0]])
        coverage = result["coverage"]
        self.assertAlmostEqual(
            coverage["valid_surface_area_m2"] + coverage["nodata_area_m2"] + coverage["outside_raster_area_m2"],
            coverage["total_geometry_area_m2"], delta=0.1,
        )
        self.assertNotIn("path", result["source_file_identity"])
        self.assertEqual(result["method"]["raster_read"], "original GeoTIFF at native resolution; no overviews or resampling")

    def test_centered_float64_accumulation_is_stable(self):
        result = self.calculate(rectangle(-1, 1, 1, 2), [[1_000_000.0, 1_000_000.125], [0, 0]])
        self.assertEqual(result["statistics"]["weighted_mean"], 1_000_000.0625)
        self.assertEqual(result["statistics"]["population_weighted_variance"], 0.00390625)
        self.assertEqual(result["statistics"]["population_weighted_standard_deviation"], 0.0625)

    def test_antimeridian_is_explicitly_unsupported(self):
        crosses = {"type": "Polygon", "coordinates": [[[179, 1], [-179, 1], [-179, 2], [179, 2], [179, 1]]]}
        with self.assertRaises(SolarZonalStatisticsError) as error:
            calculate_solar_zonal_statistics(crosses, "unknown")
        self.assertEqual(error.exception.code, "invalid_input")

    def test_equal_area_projection_handles_polar_latitudes(self):
        polar = self.calculate(rectangle(0, 84, 1, 85), [[1, 2], [3, 4]])
        self.assertTrue(math.isfinite(polar["coverage"]["total_geometry_area_m2"]))
        self.assertGreater(polar["coverage"]["total_geometry_area_m2"], 0)


if __name__ == "__main__":
    unittest.main()
