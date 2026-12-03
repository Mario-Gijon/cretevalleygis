"""Regression coverage for bounded, map-aligned OGR/GEOS vector overlays."""

from __future__ import annotations

import json
import math
import unittest
from unittest import mock

from osgeo import ogr, osr

from app.geometry_operations import (
    MAX_BUFFER_INPUT_VERTICES,
    MAX_BUFFER_DISTANCE_M,
    MAX_GEOMETRY_VERTICES,
    MAX_OVERLAY_INPUT_VERTICES,
    GeometryOperationError,
    create_buffer,
    create_multiple_overlay,
    create_overlay,
)
from app.geojson_validation import GeoJSONValidationError, validate_geojson_geometry
from terrain_request import selected_tiles, validate_bbox_values


def rectangle(west: float, south: float, east: float, north: float) -> dict:
    return {
        "type": "Polygon",
        "coordinates": [[
            [west, south], [east, south], [east, north], [west, north], [west, south],
        ]],
    }


def polygon(outer: list[list[float]], *holes: list[list[float]]) -> dict:
    return {"type": "Polygon", "coordinates": [outer, *holes]}


def multipolygon(*polygons: dict) -> dict:
    return {
        "type": "MultiPolygon",
        "coordinates": [geometry["coordinates"] for geometry in polygons],
    }


def regular_polygon(vertex_count: int, center: tuple[float, float] = (-3.7, 40.4), radius: float = 0.01) -> dict:
    unique_count = vertex_count - 1
    ring = [
        [
            center[0] + radius * math.cos(2 * math.pi * index / unique_count),
            center[1] + radius * math.sin(2 * math.pi * index / unique_count),
        ]
        for index in range(unique_count)
    ]
    ring.append(ring[0])
    return polygon(ring)


def projected_area(geojson: dict, target_epsg: int = 3857) -> float:
    geometry = ogr.CreateGeometryFromJson(json.dumps(geojson))
    geographic = osr.SpatialReference()
    projected = osr.SpatialReference()
    geographic.ImportFromEPSG(4326)
    projected.ImportFromEPSG(target_epsg)
    geographic.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    projected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    geometry.Transform(osr.CoordinateTransformation(geographic, projected))
    return geometry.GetArea()


def projected_geometry(geojson: dict, target_epsg: int) -> ogr.Geometry:
    geometry = ogr.CreateGeometryFromJson(json.dumps(geojson))
    geographic = osr.SpatialReference()
    projected = osr.SpatialReference()
    geographic.ImportFromEPSG(4326)
    projected.ImportFromEPSG(target_epsg)
    geographic.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    projected.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    geometry.Transform(osr.CoordinateTransformation(geographic, projected))
    return geometry


class GeometryOperationTests(unittest.TestCase):
    def overlay(self, operation: str, a: dict, b: dict) -> dict:
        return create_overlay(operation, a, b)

    def multiple(self, operation: str, *geometries: dict) -> dict:
        return create_multiple_overlay(operation, list(geometries))

    def assert_overlay_areas(self, a: dict, b: dict) -> None:
        before_a = json.loads(json.dumps(a))
        before_b = json.loads(json.dumps(b))
        union = self.overlay("union", a, b)
        intersection = self.overlay("intersection", a, b)
        difference = self.overlay("difference", a, b)

        self.assertEqual((a, b), (before_a, before_b), "source geometries must not be mutated")
        self.assertEqual(union["result_status"], "success")
        self.assertEqual(union["processing_crs"], "EPSG:3857")
        self.assertTrue(math.isclose(
            projected_area(union["geometry"]),
            projected_area(a) + projected_area(b) - projected_area(intersection["geometry"]),
            rel_tol=1e-8,
        ))
        self.assertTrue(math.isclose(
            projected_area(difference["geometry"]),
            projected_area(a) - projected_area(intersection["geometry"]),
            rel_tol=1e-8,
        ))
        for result in (union, intersection, difference):
            if result["geometry"] is not None:
                self.assertIs(validate_geojson_geometry(result["geometry"]), result["geometry"])

    def test_small_areas_keep_previous_overlay_behavior(self) -> None:
        self.assert_overlay_areas(rectangle(-3.71, 40.40, -3.69, 40.42), rectangle(-3.70, 40.41, -3.68, 40.43))

    def test_central_spain_areas_can_have_a_joint_extent_over_four_degrees(self) -> None:
        # Approx. 56,000 km² and 37,000 km² around central Spain; together they span 6°.
        area_a = rectangle(-6.0, 40.0, -2.0, 41.5)
        area_b = rectangle(-4.0, 40.9, 0.0, 41.9)
        result = self.overlay("union", area_a, area_b)
        self.assertEqual(result["result_status"], "success")
        output = ogr.CreateGeometryFromJson(json.dumps(result["geometry"]))
        self.assertGreater(output.GetEnvelope()[1] - output.GetEnvelope()[0], 5.9)
        self.assertLessEqual(len(json.dumps(result["geometry"])), 6 * 1024 * 1024)
        self.assert_overlay_areas(area_a, area_b)

    def test_overlay_crosses_multiple_utm_zones_without_selecting_one_zone(self) -> None:
        self.assert_overlay_areas(rectangle(1.0, 47.0, 7.0, 49.0), rectangle(4.0, 48.0, 10.0, 50.0))

    def test_province_and_national_scale_regions_are_allowed(self) -> None:
        province_scale = (rectangle(-5.0, 37.0, 0.0, 42.0), rectangle(-1.0, 40.0, 4.0, 44.0))
        national_scale = (rectangle(-12.0, 31.0, 2.0, 45.0), rectangle(-3.0, 39.0, 18.0, 51.0))
        for a, b in (province_scale, national_scale):
            with self.subTest(extent=(a["coordinates"][0][0], b["coordinates"][0][0])):
                self.assert_overlay_areas(a, b)

    def test_separated_areas_return_multipolygon_and_empty_intersection(self) -> None:
        a = rectangle(-4.0, 40.0, -3.0, 41.0)
        b = rectangle(2.0, 40.0, 3.0, 41.0)
        union = self.overlay("union", a, b)
        self.assertEqual(union["result_geometry_type"], "MultiPolygon")
        self.assertEqual(len(union["geometry"]["coordinates"]), 2)
        self.assertEqual(self.overlay("intersection", a, b)["result_status"], "empty")
        difference = self.overlay("difference", a, b)
        self.assertTrue(math.isclose(projected_area(difference["geometry"]), projected_area(a), rel_tol=1e-8))

    def test_edge_and_vertex_only_intersections_are_empty_surfaces(self) -> None:
        a = rectangle(0, 0, 1, 1)
        edge = rectangle(1, 0, 2, 1)
        vertex = rectangle(1, 1, 2, 2)
        for other in (edge, vertex):
            result = self.overlay("intersection", a, other)
            self.assertEqual(result["result_status"], "empty")
            self.assertIn("borde o vértice", result["warnings"][0])

    def test_containment_and_holes_are_preserved(self) -> None:
        outer = rectangle(0, 0, 4, 4)
        inner = rectangle(1, 1, 2, 2)
        intersection = self.overlay("intersection", outer, inner)
        self.assertTrue(math.isclose(projected_area(intersection["geometry"]), projected_area(inner), rel_tol=1e-8))
        difference = self.overlay("difference", outer, inner)
        self.assertEqual(difference["result_geometry_type"], "Polygon")
        self.assertEqual(len(difference["geometry"]["coordinates"]), 2)

        holed = polygon(
            [[0, 0], [5, 0], [5, 5], [0, 5], [0, 0]],
            [[1, 1], [1, 4], [4, 4], [4, 1], [1, 1]],
        )
        separate = rectangle(7, 0, 8, 1)
        union = self.overlay("union", holed, separate)
        self.assertEqual(union["result_geometry_type"], "MultiPolygon")
        self.assertTrue(any(len(component) == 2 for component in union["geometry"]["coordinates"]))
        self.assertEqual(self.overlay("intersection", holed, separate)["result_status"], "empty")
        self.assertTrue(math.isclose(
            projected_area(union["geometry"]),
            projected_area(holed) + projected_area(separate),
            rel_tol=1e-8,
        ))

    def test_multipolygon_components_survive_union_and_reuse(self) -> None:
        source = multipolygon(rectangle(-4, 40, -3, 41), rectangle(2, 40, 3, 41))
        nearby = rectangle(-3.5, 40.5, -2.5, 41.5)
        union = self.overlay("union", source, nearby)
        self.assertEqual(union["result_geometry_type"], "MultiPolygon")
        self.assertEqual(len(union["geometry"]["coordinates"]), 2)
        second = self.overlay("union", union["geometry"], rectangle(4, 40, 5, 41))
        self.assertEqual(second["result_geometry_type"], "MultiPolygon")
        self.assertEqual(len(second["geometry"]["coordinates"]), 3)
        self.assertIs(validate_geojson_geometry(union["geometry"]), union["geometry"])

    def test_antimeridian_crossings_and_polar_regions_are_explicitly_rejected(self) -> None:
        crossing = rectangle(179, 10, 181, 11)
        # GeoJSON longitude validation rejects 181° before the operation can wrap it.
        with self.assertRaisesRegex(GeometryOperationError, "WGS84"):
            self.overlay("union", crossing, rectangle(178, 10, 179, 11))
        crossing_ring = polygon([[179, 10], [-179, 10], [-179, 11], [179, 11], [179, 10]])
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            self.overlay("union", crossing_ring, rectangle(178, 10, 179, 11))
        polar = rectangle(-1, 85.1, 1, 85.2)
        with self.assertRaisesRegex(GeometryOperationError, "Región geográfica no compatible"):
            self.overlay("union", polar, rectangle(0, 84.8, 2, 85.0))

    def test_high_latitude_below_web_mercator_limit_is_supported(self) -> None:
        self.assert_overlay_areas(rectangle(-10, 78, -8, 79), rectangle(-9, 78.5, -7, 79.5))
        self.assert_overlay_areas(rectangle(20, -76, 22, -75), rectangle(21, -75.5, 23, -74.5))

    def test_excess_vertices_are_rejected_before_topology_validation(self) -> None:
        too_many = {"type": "LineString", "coordinates": [[index / 1_000_000, 0] for index in range(50_001)]}
        with self.assertRaisesRegex(GeometryOperationError, "Complejidad excesiva"):
            self.overlay("union", too_many, rectangle(0, 0, 1, 1))

    def test_invalid_geometry_and_unknown_operation_are_rejected(self) -> None:
        self_crossing = polygon([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]])
        with self.assertRaisesRegex(GeometryOperationError, "Geometría inválida"):
            self.overlay("union", self_crossing, rectangle(0, 0, 1, 1))
        with self.assertRaisesRegex(GeometryOperationError, "La operación debe ser"):
            self.overlay("buffer", rectangle(0, 0, 1, 1), rectangle(0, 0, 1, 1))

    def test_antimeridian_side_multipolygon_remains_separate_and_reusable(self) -> None:
        far_apart = multipolygon(rectangle(169, 10, 171, 11), rectangle(-171, 10, -169, 11))
        result = self.overlay("union", far_apart, rectangle(170, 10, 172, 11))
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertEqual(len(result["geometry"]["coordinates"]), 2)
        self.assertIs(validate_geojson_geometry(result["geometry"]), result["geometry"])

    def test_buffer_keeps_local_metric_extent_distance_and_output_limits(self) -> None:
        result = create_buffer({"type": "Point", "coordinates": [-3.7, 40.4]}, 1000)
        self.assertEqual(result["processing_crs"], "EPSG:32630")
        self.assertEqual(result["result_geometry_type"], "Polygon")
        self.assertEqual(result["direction"], "outward")
        self.assertEqual(result["result_status"], "success")
        with self.assertRaisesRegex(GeometryOperationError, "extensión máxima"):
            create_buffer(rectangle(-5, 40, 0, 41), 1000)
        with self.assertRaisesRegex(GeometryOperationError, "distancia máxima"):
            create_buffer({"type": "Point", "coordinates": [-3.7, 40.4]}, 50_001)
        with self.assertRaisesRegex(GeometryOperationError, "extensión procesada"):
            create_buffer(rectangle(0, 0, 4, 0.5), 50_000)

    def test_outward_buffer_supports_all_existing_types_and_preserves_sources(self) -> None:
        geometries = (
            {"type": "Point", "coordinates": [-3.7, 40.4]},
            {"type": "LineString", "coordinates": [[-3.71, 40.4], [-3.69, 40.4]]},
            rectangle(-3.71, 40.39, -3.69, 40.41),
            multipolygon(rectangle(-3.71, 40.39, -3.705, 40.395), rectangle(-3.695, 40.405, -3.69, 40.41)),
        )
        for geometry in geometries:
            with self.subTest(geometry_type=geometry["type"]):
                original = json.loads(json.dumps(geometry))
                legacy = create_buffer(geometry, 100)
                explicit = create_buffer(geometry, 100, "outward")
                self.assertEqual(geometry, original)
                self.assertEqual(legacy["geometry"], explicit["geometry"])
                self.assertEqual(legacy["direction"], "outward")
                self.assertEqual(legacy["result_status"], "success")
                self.assertIn(legacy["result_geometry_type"], {"Polygon", "MultiPolygon"})
                target_epsg = int(legacy["processing_crs"].split(":")[1])
                source_area = projected_area(geometry, target_epsg) if geometry["type"] in {"Polygon", "MultiPolygon"} else 0
                output_area = projected_area(legacy["geometry"], target_epsg)
                self.assertGreater(output_area, source_area)
                self.assertTrue(projected_geometry(geometry, target_epsg).Difference(
                    projected_geometry(legacy["geometry"], target_epsg),
                ).IsEmpty())

    def test_inward_buffer_reduces_surface_in_its_local_metric_crs(self) -> None:
        source = rectangle(-3.71, 40.39, -3.69, 40.41)
        original = json.loads(json.dumps(source))
        result = create_buffer(source, 100, "inward")
        self.assertEqual(source, original)
        self.assertEqual(result["direction"], "inward")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "Polygon")
        target_epsg = int(result["processing_crs"].split(":")[1])
        source_area = projected_area(source, target_epsg)
        output_area = projected_area(result["geometry"], target_epsg)
        self.assertGreater(output_area, 0)
        self.assertLess(output_area, source_area)
        self.assertTrue(projected_geometry(result["geometry"], target_epsg).Difference(
            projected_geometry(source, target_epsg),
        ).IsEmpty())

    def test_inward_buffer_expands_holes_without_repairing_geometry(self) -> None:
        outer = [[-3.71, 40.39], [-3.69, 40.39], [-3.69, 40.41], [-3.71, 40.41], [-3.71, 40.39]]
        hole = [[-3.705, 40.395], [-3.705, 40.405], [-3.695, 40.405], [-3.695, 40.395], [-3.705, 40.395]]
        source = polygon(outer, hole)
        original = json.loads(json.dumps(source))
        result = create_buffer(source, 100, "inward")
        self.assertEqual(source, original)
        self.assertEqual(result["result_geometry_type"], "Polygon")
        self.assertEqual(len(result["geometry"]["coordinates"]), 2)
        target_epsg = int(result["processing_crs"].split(":")[1])
        initial_hole_area = projected_area({"type": "Polygon", "coordinates": [hole]}, target_epsg)
        resulting_hole_area = projected_area({"type": "Polygon", "coordinates": [result["geometry"]["coordinates"][1]]}, target_epsg)
        self.assertGreater(resulting_hole_area, initial_hole_area)

    def test_inward_buffer_can_drop_small_multipolygon_components(self) -> None:
        large = rectangle(-3.72, 40.39, -3.70, 40.41)
        small = rectangle(-3.695, 40.399, -3.6948, 40.3992)
        source = multipolygon(large, small)
        result = create_buffer(source, 100, "inward")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "Polygon")
        target_epsg = int(result["processing_crs"].split(":")[1])
        self.assertLess(projected_area(result["geometry"], target_epsg), projected_area(source, target_epsg))

    def test_inward_buffer_can_split_a_surface_across_a_narrow_neck(self) -> None:
        dumbbell = polygon([
            [-3.72, 40.40], [-3.70, 40.40], [-3.70, 40.4095], [-3.69, 40.4095],
            [-3.69, 40.40], [-3.67, 40.40], [-3.67, 40.42], [-3.69, 40.42],
            [-3.69, 40.4105], [-3.70, 40.4105], [-3.70, 40.42], [-3.72, 40.42],
            [-3.72, 40.40],
        ])
        result = create_buffer(dumbbell, 100, "inward")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertEqual(len(result["geometry"]["coordinates"]), 2)

    def test_inward_buffer_reports_empty_surface_without_invalid_geometry(self) -> None:
        tiny = rectangle(-3.70005, 40.39995, -3.69995, 40.40005)
        result = create_buffer(tiny, 100, "inward")
        self.assertEqual(result["result_status"], "empty")
        self.assertEqual(result["direction"], "inward")
        self.assertIsNone(result["geometry"])
        self.assertIsNone(result["result_geometry_type"])
        self.assertIn("eliminó toda la superficie", result["warnings"][0])

    def test_inward_buffer_rejects_points_and_lines(self) -> None:
        for geometry in (
            {"type": "Point", "coordinates": [-3.7, 40.4]},
            {"type": "LineString", "coordinates": [[-3.71, 40.4], [-3.69, 40.4]]},
        ):
            with self.subTest(geometry_type=geometry["type"]):
                with self.assertRaisesRegex(GeometryOperationError, "solo admite geometrías Polygon y MultiPolygon"):
                    create_buffer(geometry, 100, "inward")

    def test_inward_buffer_preserves_input_and_output_geographic_limits(self) -> None:
        with self.assertRaisesRegex(GeometryOperationError, "extensión máxima"):
            create_buffer(rectangle(-5, 40, 0, 41), 100, "inward")
        with self.assertRaisesRegex(GeometryOperationError, "latitudes polares"):
            create_buffer(rectangle(-1, 84, 1, 84.5), 100, "inward")
        crossing = polygon([[179.8, 10], [-179.8, 10], [-179.8, 10.1], [179.8, 10.1], [179.8, 10]])
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            create_buffer(crossing, 100, "inward")

    def test_buffer_rejects_invalid_direction_distance_and_geometry(self) -> None:
        point = {"type": "Point", "coordinates": [-3.7, 40.4]}
        for distance in (0, -1, float("nan"), float("inf"), MAX_BUFFER_DISTANCE_M + 1):
            with self.subTest(distance=distance):
                with self.assertRaises(GeometryOperationError):
                    create_buffer(point, distance)
        with self.assertRaisesRegex(GeometryOperationError, "dirección del buffer"):
            create_buffer(point, 100, "sideways")
        invalid = polygon([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]])
        with self.assertRaisesRegex(GeometryOperationError, "Geometría inválida"):
            create_buffer(invalid, 100, "inward")

    def test_buffer_rejects_generated_results_over_persistence_limits(self) -> None:
        point = {"type": "Point", "coordinates": [-3.7, 40.4]}
        with mock.patch("app.geometry_operations.MAX_PERSISTED_GEOMETRY_VERTICES", 4):
            with self.assertRaisesRegex(GeometryOperationError, "resultado del buffer supera el límite de persistencia"):
                create_buffer(point, 100)

        source = rectangle(-3.71, 40.39, -3.69, 40.41)
        with mock.patch(
            "app.geometry_operations.validate_geojson_geometry",
            side_effect=(source, GeoJSONValidationError("geometry exceeds the size limit")),
        ):
            with self.assertRaisesRegex(GeometryOperationError, "GeoJSON resultante del buffer supera el límite de persistencia"):
                create_buffer(source, 100)

    def test_buffer_vertex_limit_is_10k_and_exact_boundary_is_supported(self) -> None:
        at_limit = regular_polygon(MAX_BUFFER_INPUT_VERTICES)
        result = create_buffer(at_limit, 1)
        self.assertEqual(result["result_geometry_type"], "Polygon")

        over_limit = regular_polygon(MAX_BUFFER_INPUT_VERTICES + 1)
        with self.assertRaisesRegex(GeometryOperationError, r"límite de entrada.*10,000 vértices"):
            create_buffer(over_limit, 1)

        beyond_persistence_limit = regular_polygon(MAX_GEOMETRY_VERTICES + 1)
        with self.assertRaisesRegex(GeometryOperationError, r"límite de entrada.*10,000 vértices"):
            create_buffer(beyond_persistence_limit, 1)

    def test_overlay_keeps_50k_per_geometry_limit_independent_of_buffer(self) -> None:
        detailed_area = regular_polygon(MAX_BUFFER_INPUT_VERTICES + 1)
        contained = rectangle(-3.705, 40.395, -3.695, 40.405)
        result = self.overlay("union", detailed_area, contained)
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "Polygon")

        too_detailed = regular_polygon(MAX_GEOMETRY_VERTICES + 1)
        with self.assertRaisesRegex(GeometryOperationError, r"límite de entrada.*50,000 vértices"):
            self.overlay("union", too_detailed, contained)

    def test_symmetric_difference_overlap_disjoint_identical_and_contained(self) -> None:
        a = rectangle(0, 0, 4, 4)
        b = rectangle(2, 0, 6, 4)
        result = self.multiple("symmetric_difference", a, b)
        intersection = self.overlay("intersection", a, b)
        self.assertEqual(result["operation"], "symmetric_difference")
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertTrue(math.isclose(
            projected_area(result["geometry"]),
            projected_area(a) + projected_area(b) - 2 * projected_area(intersection["geometry"]),
            rel_tol=1e-8,
        ))

        disjoint = self.multiple("symmetric_difference", a, rectangle(8, 0, 9, 1))
        self.assertTrue(math.isclose(
            projected_area(disjoint["geometry"]),
            projected_area(a) + projected_area(rectangle(8, 0, 9, 1)),
            rel_tol=1e-8,
        ))
        identical = self.multiple("symmetric_difference", a, a)
        self.assertEqual(identical["result_status"], "empty")
        self.assertIn("idénticas", identical["warnings"][0])

        inner = rectangle(1, 1, 2, 2)
        contained = self.multiple("symmetric_difference", a, inner)
        self.assertEqual(contained["result_geometry_type"], "Polygon")
        self.assertEqual(len(contained["geometry"]["coordinates"]), 2)
        self.assertTrue(math.isclose(
            projected_area(contained["geometry"]),
            projected_area(a) - projected_area(inner),
            rel_tol=1e-8,
        ))

    def test_three_area_union_and_intersection_use_surface_set_semantics(self) -> None:
        a = rectangle(0, 0, 3, 3)
        b = rectangle(1, 0, 4, 3)
        c = rectangle(2, 1, 5, 4)
        union = self.multiple("union", a, b, c)
        pairwise = self.overlay("union", self.overlay("union", a, b)["geometry"], c)
        self.assertTrue(math.isclose(projected_area(union["geometry"]), projected_area(pairwise["geometry"]), rel_tol=1e-8))

        intersection = self.multiple("intersection", rectangle(0, 0, 4, 4), rectangle(1, 1, 5, 5), rectangle(2, 2, 6, 6))
        self.assertTrue(math.isclose(projected_area(intersection["geometry"]), projected_area(rectangle(2, 2, 4, 4)), rel_tol=1e-8))
        empty = self.multiple("intersection", a, rectangle(3, 0, 4, 3), c)
        self.assertEqual(empty["result_status"], "empty")
        edge = self.multiple("intersection", a, rectangle(3, 0, 4, 3), rectangle(2, 0, 5, 3))
        self.assertEqual(edge["result_status"], "empty")
        vertex = self.multiple("intersection", a, rectangle(3, 3, 4, 4), rectangle(0, 0, 5, 5))
        self.assertEqual(vertex["result_status"], "empty")

    def test_multi_difference_unions_exclusions_and_preserves_originals(self) -> None:
        main = rectangle(0, 0, 10, 10)
        exclusion_a = rectangle(1, 1, 6, 6)
        exclusion_b = rectangle(4, 4, 8, 8)
        outside = rectangle(12, 12, 13, 13)
        original = json.loads(json.dumps([main, exclusion_a, exclusion_b, outside]))
        result = self.multiple("difference", main, exclusion_a, exclusion_b, outside)
        unioned_exclusions = self.overlay("union", exclusion_a, exclusion_b)
        expected = self.overlay("difference", main, unioned_exclusions["geometry"])
        self.assertTrue(math.isclose(projected_area(result["geometry"]), projected_area(expected["geometry"]), rel_tol=1e-8))
        self.assertEqual([main, exclusion_a, exclusion_b, outside], original)
        fully_removed = self.multiple("difference", main, main, rectangle(20, 20, 21, 21))
        self.assertEqual(fully_removed["result_status"], "empty")

    def test_multiple_union_keeps_holes_multipolygons_and_regional_inputs(self) -> None:
        holed = polygon(
            [[0, 0], [5, 0], [5, 5], [0, 5], [0, 0]],
            [[1, 1], [1, 4], [4, 4], [4, 1], [1, 1]],
        )
        separated = multipolygon(rectangle(7, 0, 8, 1), rectangle(10, 0, 11, 1))
        result = self.multiple("union", holed, separated, rectangle(13, 0, 14, 1))
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertTrue(any(len(component) == 2 for component in result["geometry"]["coordinates"]))

        # A combined request spans multiple UTM zones and remains in map-aligned Web Mercator.
        national = self.multiple(
            "intersection",
            rectangle(-12, 31, 18, 51),
            rectangle(-8, 35, 7, 48),
            rectangle(-2, 37, 5, 46),
        )
        self.assertEqual(national["processing_crs"], "EPSG:3857")
        self.assertTrue(math.isclose(projected_area(national["geometry"]), projected_area(rectangle(-2, 37, 5, 46)), rel_tol=1e-8))

    def test_multiple_overlay_rejects_bad_cardinality_types_and_operations(self) -> None:
        area = rectangle(0, 0, 1, 1)
        with self.assertRaisesRegex(GeometryOperationError, "entre 2 y 20"):
            create_multiple_overlay("union", [area])
        with self.assertRaisesRegex(GeometryOperationError, "entre 2 y 20"):
            create_multiple_overlay("union", [area] * 21)
        with self.assertRaisesRegex(GeometryOperationError, "exactamente 2"):
            self.multiple("symmetric_difference", area, area, area)
        with self.assertRaisesRegex(GeometryOperationError, "symmetric_difference"):
            self.multiple("bad", area, area)
        with self.assertRaisesRegex(GeometryOperationError, "Polygon o MultiPolygon"):
            self.multiple("union", area, {"type": "Point", "coordinates": [0, 0]})
        with self.assertRaisesRegex(GeometryOperationError, "Geometría inválida"):
            self.multiple("union", polygon([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]]), area)
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            self.multiple("union", polygon([[179, 10], [-179, 10], [-179, 11], [179, 11], [179, 10]]), area)

    def test_multiple_overlay_combined_and_intermediate_vertex_budgets(self) -> None:
        area = rectangle(0, 0, 1, 1)
        with mock.patch("app.geometry_operations.MAX_OVERLAY_INPUT_VERTICES", 9):
            with self.assertRaisesRegex(GeometryOperationError, "límite conjunto de 9"):
                self.multiple("union", area, area)
        with mock.patch("app.geometry_operations.MAX_OVERLAY_INPUT_VERTICES", 10):
            self.assertEqual(self.multiple("union", area, area)["result_status"], "success")
        with mock.patch("app.geometry_operations.MAX_OVERLAY_INTERMEDIATE_VERTICES", 4):
            with self.assertRaisesRegex(GeometryOperationError, "resultado intermedio"):
                self.multiple("union", area, rectangle(0.5, 0, 1.5, 1))

    def test_multiple_overlay_checks_aggregate_budget_before_topology_validation(self) -> None:
        invalid_ring = [[0, 0], [2, 2], [0, 2], [2, 0]] * 10_000 + [[0, 0]]
        invalid_area = polygon(invalid_ring)
        details = [invalid_area, regular_polygon(40_001, center=(10, 10)), regular_polygon(40_001, center=(20, 20))]
        with self.assertRaisesRegex(GeometryOperationError, "límite conjunto"):
            create_multiple_overlay("union", details)

    def test_multiple_union_rejects_output_over_persistence_vertex_limit(self) -> None:
        details = [regular_polygon(5_001, center=(-3.7 + index * 0.1, 40.4), radius=0.01) for index in range(11)]
        with self.assertRaisesRegex(GeometryOperationError, "resultado supera el límite de 50,000"):
            create_multiple_overlay("union", details)

    def test_buffers_accept_point_line_and_polygon_and_reject_antimeridian_crossing(self) -> None:
        geometries = (
            {"type": "Point", "coordinates": [-3.7, 40.4]},
            {"type": "LineString", "coordinates": [[-3.71, 40.4], [-3.69, 40.4]]},
            rectangle(-3.71, 40.39, -3.69, 40.41),
        )
        for geometry in geometries:
            with self.subTest(geometry_type=geometry["type"]):
                result = create_buffer(geometry, 100)
                self.assertEqual(result["result_geometry_type"], "Polygon")

        crossing_input = polygon([
            [179.8, 10.0], [-179.8, 10.0], [-179.8, 10.1], [179.8, 10.1], [179.8, 10.0],
        ])
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            create_buffer(crossing_input, 1000)
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            create_buffer({"type": "Point", "coordinates": [179.9, 10]}, 50_000)

    def test_raster_extent_tile_and_pixel_caps_remain_unchanged(self) -> None:
        with self.assertRaisesRegex(ValueError, "maximum of 4°"):
            validate_bbox_values((-6, 40, 0, 42))
        with self.assertRaisesRegex(ValueError, "limit is 30 million"):
            selected_tiles((-4, 0, 0, 4))


if __name__ == "__main__":
    unittest.main()
