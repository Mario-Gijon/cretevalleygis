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
    MAX_SPLIT_CUT_LINES,
    MAX_SPLIT_CUT_VERTICES,
    MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS,
    MAX_SPLIT_PREFLIGHT_COMPARISONS,
    MAX_SPLIT_INTERMEDIATE_VERTICES,
    MAX_SPLIT_RESULT_JSON_BYTES,
    MAX_SPLIT_RESULT_PIECES,
    MAX_SPLIT_RESULT_VERTICES,
    MAX_SIMPLIFY_TOLERANCE_M,
    GeometryOperationError,
    SplitComplexityLimitError,
    _estimate_split_interactions,
    _serialize_split_piece,
    _split_area_tolerance,
    _split_has_overlapping_interiors,
    _validate_split_partition,
    _web_mercator_spatial_reference,
    create_buffer,
    create_convex_hull,
    create_multiple_overlay,
    create_overlay,
    create_surface_split,
    create_topology_preserving_simplification,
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


def point(longitude: float, latitude: float) -> dict:
    return {"type": "Point", "coordinates": [longitude, latitude]}


def line(*coordinates: tuple[float, float]) -> dict:
    return {"type": "LineString", "coordinates": [list(coordinate) for coordinate in coordinates]}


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


def single_component_multipolygon_with_hole() -> dict:
    outer = regular_polygon(121, center=(12.0, 48.0), radius=0.1)["coordinates"][0]
    hole = regular_polygon(61, center=(12.0, 48.0), radius=0.025)["coordinates"][0]
    return multipolygon(polygon(outer, hole))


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

    def convex_hull(self, *geometries: dict) -> dict:
        return create_convex_hull(list(geometries))

    def split(self, source: dict, *cuts: dict) -> dict:
        return create_surface_split(source, list(cuts))

    def assert_split_pieces_reconstruct(self, source: dict, result: dict, expected_count: int) -> None:
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["piece_count"], expected_count)
        self.assertEqual(len(result["pieces"]), expected_count)
        pieces = []
        for index, item in enumerate(result["pieces"], start=1):
            self.assertEqual(item["piece_index"], index)
            self.assertEqual(item["result_geometry_type"], "Polygon")
            self.assertEqual(item["geometry"]["type"], "Polygon")
            self.assertGreaterEqual(item["vertex_count"], 4)
            piece = projected_geometry(item["geometry"], 3857)
            self.assertTrue(piece.IsValid())
            self.assertGreater(piece.GetArea(), 0)
            pieces.append(piece)
        merged = pieces[0].Clone()
        summed_area = 0.0
        for piece in pieces:
            summed_area += piece.GetArea()
        for piece in pieces[1:]:
            merged = merged.Union(piece)
        source_projected = projected_geometry(source, 3857)
        difference = source_projected.SymDifference(merged)
        self.assertLessEqual(difference.GetArea(), max(1e-3, source_projected.GetArea() * 1e-12))
        self.assertLessEqual(summed_area - merged.GetArea(), max(1e-3, source_projected.GetArea() * 1e-12))
        self.assertEqual(result["total_vertex_count"], sum(item["vertex_count"] for item in result["pieces"]))
        self.assertEqual(result["source_component_count"], 1 if source["type"] == "Polygon" else len(source["coordinates"]))

    def assert_hull_contains(self, source: dict, result: dict) -> None:
        projected_source = projected_geometry(source, 3857)
        projected_hull = projected_geometry(result["geometry"], 3857)
        uncovered = projected_source.Difference(projected_hull)
        self.assertTrue(uncovered.IsEmpty(), "the hull must contain every selected geometry in EPSG:3857")

    def hull_is_convex(self, result: dict) -> bool:
        projected_hull = projected_geometry(result["geometry"], 3857)
        convex_hull = projected_hull.ConvexHull()
        symmetric_difference = projected_hull.SymDifference(convex_hull)
        area_tolerance = max(1e-4, convex_hull.GetArea() * 1e-12)
        return symmetric_difference.IsEmpty() or symmetric_difference.GetArea() <= area_tolerance

    def assert_hull_is_convex(self, result: dict) -> None:
        self.assertTrue(self.hull_is_convex(result), "the output must equal its convex hull in EPSG:3857")

    def test_convexity_assertion_detects_a_concave_polygon(self) -> None:
        concave = polygon([
            [0, 0], [4, 0], [4, 4], [2, 1], [0, 4], [0, 0],
        ])
        self.assertFalse(self.hull_is_convex({"geometry": concave}))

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

    def test_existing_overlay_response_contract_is_unchanged(self) -> None:
        first = rectangle(-3.71, 40.40, -3.69, 40.42)
        second = rectangle(-3.70, 40.41, -3.68, 40.43)
        expected_keys = {"operation", "geometry", "result_geometry_type", "result_status", "processing_crs", "warnings"}
        for result in (self.overlay("union", first, second), self.multiple("union", first, second)):
            self.assertEqual(set(result), expected_keys)
            self.assertEqual(result["result_geometry_type"], "Polygon")
            self.assertEqual(result["geometry"]["type"], "Polygon")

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

    def test_convex_hull_preserves_a_convex_polygon_and_contains_its_input(self) -> None:
        source = rectangle(-3.71, 40.39, -3.69, 40.41)
        original = json.loads(json.dumps(source))
        result = self.convex_hull(source)
        self.assertEqual(source, original)
        self.assertEqual(result["operation"], "convex_hull")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "Polygon")
        self.assertEqual(result["processing_crs"], "EPSG:3857")
        self.assertEqual(result["result_vertex_count"], 5)
        self.assertTrue(math.isclose(projected_area(result["geometry"]), projected_area(source), rel_tol=1e-9))
        source_projected = projected_geometry(source, 3857)
        result_projected = projected_geometry(result["geometry"], 3857)
        self.assertTrue(source_projected.SymDifference(result_projected).IsEmpty())
        self.assert_hull_is_convex(result)

    def test_convex_hull_fills_concavity_and_polygon_holes(self) -> None:
        concave = polygon([
            [-3.72, 40.39], [-3.68, 40.39], [-3.68, 40.40], [-3.70, 40.40],
            [-3.70, 40.42], [-3.72, 40.42], [-3.72, 40.39],
        ])
        concave_result = self.convex_hull(concave)
        self.assertGreater(projected_area(concave_result["geometry"]), projected_area(concave))
        self.assert_hull_contains(concave, concave_result)
        self.assert_hull_is_convex(concave_result)

        holed = polygon(
            [[-3.72, 40.39], [-3.68, 40.39], [-3.68, 40.43], [-3.72, 40.43], [-3.72, 40.39]],
            [[-3.71, 40.40], [-3.71, 40.42], [-3.69, 40.42], [-3.69, 40.40], [-3.71, 40.40]],
        )
        hole_result = self.convex_hull(holed)
        self.assertEqual(hole_result["geometry"]["type"], "Polygon")
        self.assertEqual(len(hole_result["geometry"]["coordinates"]), 1)
        self.assertTrue(math.isclose(projected_area(hole_result["geometry"]), projected_area({"type": "Polygon", "coordinates": [holed["coordinates"][0]]}), rel_tol=1e-9))
        self.assert_hull_contains(holed, hole_result)

    def test_convex_hull_encloses_multipolygons_and_multiple_surfaces(self) -> None:
        separated = multipolygon(rectangle(-3.72, 40.39, -3.71, 40.40), rectangle(-3.69, 40.41, -3.68, 40.42))
        separated_result = self.convex_hull(separated)
        self.assertEqual(separated_result["result_geometry_type"], "Polygon")
        self.assertGreater(projected_area(separated_result["geometry"]), projected_area(separated))
        self.assert_hull_contains(separated, separated_result)

        area_a = rectangle(-3.72, 40.39, -3.71, 40.40)
        area_b = rectangle(-3.69, 40.41, -3.68, 40.42)
        multiple_result = self.convex_hull(area_a, area_b)
        self.assertEqual(multiple_result["result_geometry_type"], "Polygon")
        self.assert_hull_contains(area_a, multiple_result)
        self.assert_hull_contains(area_b, multiple_result)
        self.assert_hull_is_convex(multiple_result)

    def test_convex_hull_supports_point_clouds_lines_mixed_geometries_and_duplicates(self) -> None:
        triangle = [point(0, 0), point(2, 0), point(0, 2), point(0.25, 0.25)]
        points_result = self.convex_hull(*triangle)
        self.assertEqual(points_result["result_geometry_type"], "Polygon")
        self.assertEqual(points_result["geometry"]["type"], "Polygon")
        self.assert_hull_is_convex(points_result)
        for source in triangle:
            self.assert_hull_contains(source, points_result)

        non_collinear_line = line((0, 0), (1, 1), (2, 0))
        line_result = self.convex_hull(non_collinear_line)
        self.assertEqual(line_result["result_geometry_type"], "Polygon")
        self.assert_hull_contains(non_collinear_line, line_result)

        area = rectangle(3, 0, 4, 1)
        mixed = [point(0, 0), line((1, 0), (2, 1)), area]
        mixed_result = self.convex_hull(*mixed)
        self.assertEqual(mixed_result["result_status"], "success")
        for source in mixed:
            self.assert_hull_contains(source, mixed_result)

        duplicate_points = [point(0, 0), point(2, 0), point(0, 2), point(0, 0), point(2, 0)]
        duplicate_result = self.convex_hull(*duplicate_points)
        self.assertEqual(duplicate_result["result_status"], "success")
        self.assert_hull_is_convex(duplicate_result)

    def test_convex_hull_spans_multiple_utm_zones_in_web_mercator(self) -> None:
        sources = [point(-10, 36), point(5, 45), point(20, 41)]
        result = self.convex_hull(*sources)
        self.assertEqual(result["processing_crs"], "EPSG:3857")
        self.assertEqual(result["result_geometry_type"], "Polygon")
        for source in sources:
            self.assert_hull_contains(source, result)

    def test_convex_hull_returns_explicit_empty_for_degenerate_inputs(self) -> None:
        cases = (
            [point(0, 0)],
            [point(0, 0), point(1, 1)],
            [point(0, 1), point(1, 1), point(2, 1)],
            [point(0, 0), point(0, 0), point(0, 0)],
            [line((0, 0), (1, 0), (2, 0))],
        )
        for geometries in cases:
            with self.subTest(geometries=geometries):
                result = create_convex_hull(geometries)
                self.assertEqual(result["operation"], "convex_hull")
                self.assertEqual(result["result_status"], "empty")
                self.assertIsNone(result["geometry"])
                self.assertIsNone(result["result_geometry_type"])
                self.assertEqual(result["result_vertex_count"], 0)
                self.assertIn("no delimitan una superficie", result["warnings"][0])

    def test_convex_hull_rejects_bad_cardinality_types_coordinates_topology_and_world_bounds(self) -> None:
        area = rectangle(0, 0, 1, 1)
        with self.assertRaisesRegex(GeometryOperationError, "entre 1 y 20"):
            create_convex_hull([])
        with self.assertRaisesRegex(GeometryOperationError, "entre 1 y 20"):
            create_convex_hull([area] * 21)
        with self.assertRaisesRegex(GeometryOperationError, "Geometría inválida"):
            self.convex_hull({"type": "GeometryCollection", "geometries": []})
        with self.assertRaisesRegex(GeometryOperationError, "finite|números finitos|numéricos"):
            self.convex_hull(point(float("nan"), 0))
        invalid_area = polygon([[0, 0], [1, 1], [0, 1], [1, 0], [0, 0]])
        with self.assertRaisesRegex(GeometryOperationError, "Geometría inválida"):
            self.convex_hull(invalid_area)
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            self.convex_hull(line((179, 0), (-179, 0)))
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            self.convex_hull(point(179, 10), point(-179, 10), point(179, 11))
        with self.assertRaisesRegex(GeometryOperationError, "latitudes fuera de ±"):
            self.convex_hull(point(0, 85.1))

    def test_convex_hull_enforces_input_output_and_serialized_persistence_budgets(self) -> None:
        area = rectangle(0, 0, 1, 1)
        triangle = polygon([[2, 0], [3, 0], [2, 1], [2, 0]])
        with mock.patch("app.geometry_operations.MAX_CONVEX_HULL_INPUT_VERTICES", 9):
            self.assertEqual(self.convex_hull(area, triangle)["result_status"], "success")
            with self.assertRaisesRegex(GeometryOperationError, "límite conjunto de 9"):
                self.convex_hull(area, area)
            invalid = polygon([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]])
            with self.assertRaisesRegex(GeometryOperationError, "límite conjunto"):
                self.convex_hull(invalid, area)

        oversized_line = line(*[(0, 0)] * (MAX_GEOMETRY_VERTICES + 1))
        with self.assertRaisesRegex(GeometryOperationError, "límite de entrada de esta operación"):
            self.convex_hull(oversized_line)

        with mock.patch("app.geometry_operations.MAX_CONVEX_HULL_RESULT_VERTICES", 4):
            with self.assertRaisesRegex(GeometryOperationError, "envolvente supera el límite de persistencia"):
                self.convex_hull(area)

        original_validator = validate_geojson_geometry
        validation_calls = 0

        def reject_serialized_result(geometry: dict):
            nonlocal validation_calls
            validation_calls += 1
            if validation_calls == 2:
                raise GeoJSONValidationError("geometry exceeds the size limit")
            return original_validator(geometry)

        with mock.patch("app.geometry_operations.validate_geojson_geometry", side_effect=reject_serialized_result):
            with self.assertRaisesRegex(GeometryOperationError, "resultado supera el límite de persistencia"):
                self.convex_hull(area)

    def test_simplification_reduces_complex_polygon_and_keeps_source_unchanged(self) -> None:
        source = regular_polygon(201, center=(12.0, 48.0), radius=0.1)
        original = json.loads(json.dumps(source))
        result = create_topology_preserving_simplification(source, 250)

        self.assertEqual(source, original)
        self.assertEqual(result["operation"], "simplify")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["processing_crs"], "EPSG:3857")
        self.assertEqual(result["tolerance_m"], 250.0)
        self.assertEqual(result["geometry"]["type"], "Polygon")
        self.assertEqual(result["input_vertex_count"], 201)
        self.assertLess(result["result_vertex_count"], result["input_vertex_count"])
        self.assertTrue(projected_geometry(result["geometry"], 3857).IsValid())
        self.assertEqual(len(result["geometry"]["coordinates"]), 1)

    def test_simplification_without_reduction_is_a_successful_result(self) -> None:
        source = rectangle(-3.71, 40.39, -3.69, 40.41)
        result = create_topology_preserving_simplification(source, 1)
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["input_vertex_count"], result["result_vertex_count"])
        self.assertTrue(any("no redujo" in warning for warning in result["warnings"]))

    def test_simplification_preserves_single_component_multipolygon_type_holes_vertices_and_source(self) -> None:
        source = single_component_multipolygon_with_hole()
        original = json.loads(json.dumps(source))
        expected_input_vertices = sum(
            len(ring)
            for polygon_coordinates in source["coordinates"]
            for ring in polygon_coordinates
        )

        raw_engine_result = projected_geometry(source, 3857).SimplifyPreserveTopology(500)
        self.assertIn(raw_engine_result.GetGeometryName().upper(), {"POLYGON", "MULTIPOLYGON"})
        raw_result_wgs84 = raw_engine_result.Clone()
        web_mercator = osr.SpatialReference()
        geographic = osr.SpatialReference()
        web_mercator.ImportFromEPSG(3857)
        geographic.ImportFromEPSG(4326)
        web_mercator.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        geographic.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        raw_result_wgs84.Transform(osr.CoordinateTransformation(web_mercator, geographic))
        raw_polygon_coordinates = json.loads(raw_result_wgs84.ExportToJson())["coordinates"]

        result = create_topology_preserving_simplification(source, 500)
        self.assertEqual(source, original)
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertEqual(result["geometry"]["type"], "MultiPolygon")
        self.assertEqual(len(result["geometry"]["coordinates"]), 1)
        self.assertEqual(result["geometry"]["coordinates"][0], raw_polygon_coordinates)
        self.assertEqual(result["input_vertex_count"], expected_input_vertices)
        expected_result_vertices = sum(
            len(ring)
            for polygon_coordinates in result["geometry"]["coordinates"]
            for ring in polygon_coordinates
        )
        self.assertEqual(result["result_vertex_count"], expected_result_vertices)
        self.assertLess(result["result_vertex_count"], result["input_vertex_count"])

        projected_result = projected_geometry(result["geometry"], 3857)
        self.assertTrue(projected_result.IsValid())
        self.assertEqual(projected_result.GetGeometryCount(), 1)
        self.assertEqual(projected_result.GetGeometryRef(0).GetGeometryCount() - 1, 1)

    def test_single_component_multipolygon_without_reduction_keeps_geojson_type(self) -> None:
        source = multipolygon(rectangle(-3.71, 40.39, -3.69, 40.41))
        result = create_topology_preserving_simplification(source, 1)

        self.assertEqual(result["geometry"]["type"], "MultiPolygon")
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertEqual(result["input_vertex_count"], 5)
        self.assertEqual(result["result_vertex_count"], 5)
        self.assertTrue(any("no redujo" in warning for warning in result["warnings"]))

    def test_simplification_preserves_concavity_holes_components_and_hole_membership(self) -> None:
        concave = polygon([
            [-3.8, 40.3], [-3.6, 40.3], [-3.6, 40.5], [-3.7, 40.39], [-3.8, 40.5], [-3.8, 40.3],
        ])
        concave_result = create_topology_preserving_simplification(concave, 500)
        self.assertEqual(concave_result["result_geometry_type"], "Polygon")
        self.assertTrue(projected_geometry(concave_result["geometry"], 3857).IsValid())

        first = polygon(
            [[-4.0, 39.0], [-2.0, 39.0], [-2.0, 41.0], [-4.0, 41.0], [-4.0, 39.0]],
            [[-3.7, 39.4], [-3.7, 40.6], [-2.3, 40.6], [-2.3, 39.4], [-3.7, 39.4]],
        )
        second = rectangle(-1.5, 39.0, -0.5, 41.0)
        source = multipolygon(first, second)
        result = create_topology_preserving_simplification(source, 100)
        self.assertEqual(result["geometry"]["type"], "MultiPolygon")
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertEqual(len(result["geometry"]["coordinates"]), 2)
        self.assertEqual(result["input_vertex_count"], 15)
        self.assertEqual(result["result_vertex_count"], 15)
        result_geometry = ogr.CreateGeometryFromJson(json.dumps(result["geometry"]))
        self.assertEqual([result_geometry.GetGeometryRef(i).GetGeometryCount() - 1 for i in range(2)], [1, 0])
        self.assertTrue(result_geometry.IsValid())

    def test_simplification_keeps_national_extents_multipolygon_and_narrow_details_valid(self) -> None:
        sources = (
            rectangle(-10, 35, 18, 60),  # spans several UTM zones and remains within Web Mercator
            multipolygon(rectangle(-8, 37, -7, 38), rectangle(8, 54, 9, 55)),
            polygon([
                [-3.72, 40.39], [-3.68, 40.39], [-3.68, 40.41], [-3.6999, 40.401],
                [-3.7001, 40.401], [-3.72, 40.41], [-3.72, 40.39],
            ]),
        )
        for source in sources:
            with self.subTest(geometry=source["type"]):
                result = create_topology_preserving_simplification(source, 100)
                self.assertEqual(result["geometry"]["type"], source["type"])
                self.assertTrue(projected_geometry(result["geometry"], 3857).IsValid())

    def test_simplification_rejects_bad_types_tolerances_world_edges_and_complexity(self) -> None:
        area = rectangle(-3.71, 40.39, -3.69, 40.41)
        for geometry in (point(0, 0), line((0, 0), (1, 1))):
            with self.subTest(geometry=geometry["type"]):
                with self.assertRaisesRegex(GeometryOperationError, "Polygon y MultiPolygon"):
                    create_topology_preserving_simplification(geometry, 10)
        invalid = polygon([[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]])
        with self.assertRaisesRegex(GeometryOperationError, "Geometría inválida"):
            create_topology_preserving_simplification(invalid, 10)
        for tolerance in (0, -1, float("nan"), float("inf"), True, "10", MAX_SIMPLIFY_TOLERANCE_M + 1):
            with self.subTest(tolerance=tolerance):
                with self.assertRaises(GeometryOperationError):
                    create_topology_preserving_simplification(area, tolerance)
        self.assertEqual(create_topology_preserving_simplification(area, MAX_SIMPLIFY_TOLERANCE_M)["result_status"], "success")

        over_limit = regular_polygon(MAX_GEOMETRY_VERTICES + 1)
        with self.assertRaisesRegex(GeometryOperationError, "límite de entrada"):
            create_topology_preserving_simplification(over_limit, 1)

        antimeridian_slab = polygon([
            [-170, -10], [0, -10], [170, -10], [170, 10], [0, 10], [-170, 10], [-170, -10],
        ])
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            create_topology_preserving_simplification(antimeridian_slab, 1)

    def test_simplification_rejects_invalid_engine_result_and_output_budget(self) -> None:
        source = regular_polygon(101)
        invalid_result = ogr.CreateGeometryFromJson(json.dumps(polygon([
            [-3.7, 40.4], [-3.6, 40.5], [-3.7, 40.5], [-3.6, 40.4], [-3.7, 40.4],
        ])))
        with mock.patch("app.geometry_operations._simplify_preserving_topology", return_value=invalid_result):
            with self.assertRaisesRegex(GeometryOperationError, "no es una superficie válida"):
                create_topology_preserving_simplification(source, 100)

        with mock.patch("app.geometry_operations.MAX_SIMPLIFY_RESULT_VERTICES", 4):
            with self.assertRaisesRegex(GeometryOperationError, "límite de 4 vértices"):
                create_topology_preserving_simplification(rectangle(-3, 40, -2, 41), 1)

    def test_all_existing_overlay_operations_still_reject_points_and_lines(self) -> None:
        first = point(0, 0)
        second = line((1, 1), (2, 2))
        for operation in ("union", "intersection", "difference"):
            with self.subTest(operation=operation):
                with self.assertRaisesRegex(GeometryOperationError, "Polygon o MultiPolygon"):
                    create_overlay(operation, first, second)
        for operation in ("union", "intersection", "difference", "symmetric_difference"):
            with self.subTest(operation=operation):
                with self.assertRaisesRegex(GeometryOperationError, "Polygon o MultiPolygon"):
                    create_multiple_overlay(operation, [first, second])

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

    def test_split_returns_deterministic_independent_polygons_for_basic_and_crossing_cuts(self) -> None:
        source = rectangle(0, 0, 1, 1)
        original = json.loads(json.dumps(source))
        cases = (
            ("vertical", (line((0.5, -0.1), (0.5, 1.1)),), 2),
            ("horizontal", (line((-0.1, 0.5), (1.1, 0.5)),), 2),
            ("diagonal", (line((-0.1, -0.1), (1.1, 1.1)),), 2),
            ("partial boundary overlap", (line((-0.1, 0), (0.5, 0), (0.5, 1.1)),), 2),
            ("self-crossing cutter", (line((-0.1, -0.1), (1.1, 1.1), (-0.1, 1.1), (1.1, -0.1)),), 4),
            ("three pieces", (line((0.33, -0.1), (0.33, 1.1)), line((0.66, -0.1), (0.66, 1.1))), 3),
            ("four crossed pieces", (line((0.5, -0.1), (0.5, 1.1)), line((-0.1, 0.5), (1.1, 0.5))), 4),
        )
        for label, cuts, expected_count in cases:
            with self.subTest(case=label):
                result = self.split(source, *cuts)
                self.assert_split_pieces_reconstruct(source, result, expected_count)
                self.assertEqual(source, original)
                self.assertEqual(result, self.split(source, *cuts), "equivalent requests must keep a deterministic piece order")

    def test_split_small_irregular_area_survives_wgs84_serialization_round_trip(self) -> None:
        source = polygon([
            [-3.814402327543487, 37.76959054835319],
            [-3.8120413341356993, 37.76959054835319],
            [-3.81311451355289, 37.77094697575319],
            [-3.814402327543487, 37.76959054835319],
        ])
        cutter = line((-3.815, 37.7703), (-3.8115, 37.7703))
        original = json.loads(json.dumps(source))

        result = self.split(source, cutter)

        self.assert_split_pieces_reconstruct(source, result, 2)
        self.assertEqual(source, original)

    def test_split_handles_closed_cuts_duplicates_and_multilinestring_equivalence(self) -> None:
        source = rectangle(0, 0, 1, 1)
        closed = line((0.25, 0.25), (0.75, 0.25), (0.75, 0.75), (0.25, 0.75), (0.25, 0.25))
        result = self.split(source, closed)
        self.assert_split_pieces_reconstruct(source, result, 2)
        self.assertEqual(sorted(len(item["geometry"]["coordinates"]) for item in result["pieces"]), [1, 2])

        crossing = line((0.5, -0.1), (0.5, 1.1))
        duplicate = self.split(source, crossing, crossing)
        self.assert_split_pieces_reconstruct(source, duplicate, 2)
        multiline = {"type": "MultiLineString", "coordinates": [crossing["coordinates"]]}
        self.assertEqual(self.split(source, multiline), self.split(source, crossing))

    def test_split_noding_keeps_cut_endpoints_connected_on_densified_polygon_boundaries(self) -> None:
        for vertex_count, radius in ((1_000, 0.1), (10_000, 0.01), (25_000, 0.1), (45_000, 0.01)):
            cutter = line((-3.7, 40.4 - 2 * radius), (-3.7, 40.4 + 2 * radius))
            source = regular_polygon(vertex_count, center=(-3.7, 40.4), radius=radius)
            with self.subTest(input_vertices=vertex_count):
                result = self.split(source, cutter)
                self.assert_split_pieces_reconstruct(source, result, 2)

    def test_split_preflight_keeps_dense_boundary_with_one_simple_cut_bounded(self) -> None:
        source_json = regular_polygon(45_000, center=(-3.7, 40.4), radius=0.01)
        source = ogr.CreateGeometryFromJson(json.dumps(source_json))
        cutter = ogr.CreateGeometryFromJson(json.dumps(line((-3.7, 40.38), (-3.7, 40.42))))

        estimate = _estimate_split_interactions(source, [cutter])

        self.assertEqual(estimate.segment_count, 45_000)
        self.assertLess(estimate.candidate_pairs, 10)
        self.assertLess(estimate.comparisons, MAX_SPLIT_PREFLIGHT_COMPARISONS)
        self.assertEqual(self.split(source_json, line((-3.7, 40.38), (-3.7, 40.42)))['piece_count'], 2)

    def test_split_preflight_counts_cut_self_crossings_holes_and_duplicate_lines(self) -> None:
        source_json = polygon(
            [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
            [[1, 1], [1, 3], [3, 3], [3, 1], [1, 1]],
        )
        source = ogr.CreateGeometryFromJson(json.dumps(source_json))
        vertical = ogr.CreateGeometryFromJson(json.dumps(line((2, -1), (2, 5))))
        horizontal = ogr.CreateGeometryFromJson(json.dumps(line((-1, 2), (5, 2))))
        crossed = _estimate_split_interactions(source, [vertical, horizontal])
        self.assertGreaterEqual(crossed.candidate_pairs, 9)

        self_crossing = ogr.CreateGeometryFromJson(json.dumps(line(
            (-1, -1), (5, 5), (-1, 5), (5, -1),
        )))
        self_crossing_estimate = _estimate_split_interactions(source, [self_crossing])
        self.assertGreater(self_crossing_estimate.candidate_pairs, 0)
        self.assertGreater(self_crossing_estimate.comparisons, 0)

        duplicate_estimate = _estimate_split_interactions(source, [vertical, vertical.Clone()])
        self.assertGreater(duplicate_estimate.candidate_pairs, 0)

        monotonic_dense_cut = ogr.CreateGeometryFromJson(json.dumps(line(*[
            (0.5, 0.1 + 0.8 * index / 9_999) for index in range(10_000)
        ])))
        dense_cut_estimate = _estimate_split_interactions(
            ogr.CreateGeometryFromJson(json.dumps(rectangle(0, 0, 1, 1))),
            [monotonic_dense_cut],
        )
        self.assertLess(dense_cut_estimate.candidate_pairs, MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS)
        self.assertLess(dense_cut_estimate.comparisons, MAX_SPLIT_PREFLIGHT_COMPARISONS)

    def test_split_preflight_budget_rejects_before_intersection_or_noding(self) -> None:
        source = rectangle(0, 0, 1, 1)
        cuts = (line((0.5, -0.1), (0.5, 1.1)), line((-0.1, 0.5), (1.1, 0.5)))
        with (
            mock.patch("app.geometry_operations.MAX_SPLIT_PREFLIGHT_COMPARISONS", 1),
            mock.patch.object(ogr.Geometry, "Intersection", autospec=True) as intersection,
            mock.patch.object(ogr.Geometry, "Union", autospec=True) as union,
            mock.patch.object(ogr.Geometry, "Polygonize", autospec=True) as polygonize,
        ):
            with self.assertRaises(SplitComplexityLimitError) as raised:
                self.split(source, *cuts)

        self.assertEqual(raised.exception.estimate.comparisons, 2)
        self.assertLessEqual(raised.exception.estimate.candidate_pairs, 1)
        intersection.assert_not_called()
        union.assert_not_called()
        polygonize.assert_not_called()

        with mock.patch("app.geometry_operations.MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS", 1):
            with self.assertRaisesRegex(GeometryOperationError, "parejas de segmentos"):
                self.split(source, *cuts)

        self.assertEqual(MAX_SPLIT_PREFLIGHT_COMPARISONS, 250_000)
        self.assertEqual(MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS, 10_000)

    def test_split_revalidates_serialized_geojson_topology_and_geographic_limits(self) -> None:
        projected = projected_geometry(rectangle(-3.7, 40.3, -3.6, 40.4), 3857)
        invalid_topology = ogr.CreateGeometryFromJson(json.dumps(polygon(
            [[0, 0], [1, 1], [0, 1], [1, 0], [0, 0]],
        )))
        outside_web_mercator = ogr.CreateGeometryFromJson(json.dumps(rectangle(-1, 85.2, 1, 85.3)))

        for serialized_geometry, expected_message in (
            (invalid_topology, "topológicamente válido"),
            (outside_web_mercator, "latitud polar fuera de EPSG:3857"),
        ):
            with self.subTest(expected_message=expected_message):
                with mock.patch("app.geometry_operations.ogr.CreateGeometryFromJson", return_value=serialized_geometry):
                    with self.assertRaisesRegex(GeometryOperationError, expected_message):
                        _serialize_split_piece(projected, _web_mercator_spatial_reference())

    def test_split_preserves_holes_and_splits_only_when_cut_network_closes_faces(self) -> None:
        source = polygon(
            [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
            [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]],
            [[2.5, 1], [2.5, 1.5], [3, 1.5], [3, 1], [2.5, 1]],
        )
        hole_crossing = self.split(source, line((1.5, -1), (1.5, 5)))
        self.assert_split_pieces_reconstruct(source, hole_crossing, 2)
        self.assertEqual(
            sorted(len(item["geometry"]["coordinates"]) - 1 for item in hole_crossing["pieces"]),
            [0, 1],
            "the original holes must remain unfilled when a cut reaches their boundary",
        )

        split = self.split(source, line((-1, 3.5), (5, 3.5)))
        self.assert_split_pieces_reconstruct(source, split, 2)
        hole_counts = sorted(len(item["geometry"]["coordinates"]) - 1 for item in split["pieces"])
        self.assertEqual(hole_counts, [0, 2])

    def test_split_returns_untouched_components_for_partial_multipolygon_partition(self) -> None:
        source = multipolygon(rectangle(0, 0, 2, 2), rectangle(5, 0, 6, 1))
        result = self.split(source, line((1, -1), (1, 3)))
        self.assert_split_pieces_reconstruct(source, result, 3)
        self.assertEqual(result["source_geometry_type"], "MultiPolygon")
        untouched = rectangle(5, 0, 6, 1)
        self.assertTrue(any(
            projected_geometry(piece["geometry"], 3857).SymDifference(projected_geometry(untouched, 3857)).GetArea() < 1e-3
            for piece in result["pieces"]
        ))

        unsplit = self.split(source, line((8, 0), (8, 2)))
        self.assertEqual(unsplit["result_status"], "no_split")
        self.assertEqual(unsplit["source_component_count"], 2)
        self.assertEqual(unsplit["pieces"], [])

    def test_split_reports_no_split_for_outside_tangent_boundary_and_open_interior_lines(self) -> None:
        source = rectangle(0, 0, 1, 1)
        lines = (
            line((-2, 0.2), (-1, 0.8)),
            line((-1, -1), (0, 0)),
            line((0, 0), (1, 0)),
            line((0.5, 0.5), (1, 0.5)),
            line((0.2, 0.5), (0.8, 0.5)),
        )
        for cutter in lines:
            with self.subTest(cutter=cutter):
                result = self.split(source, cutter)
                self.assertEqual(result["result_status"], "no_split")
                self.assertEqual(result["piece_count"], 0)
                self.assertEqual(result["total_vertex_count"], 0)
                self.assertEqual(result["pieces"], [])

    def test_split_keeps_small_narrow_parts_and_handles_national_and_high_mercator_extents(self) -> None:
        cases = (
            (rectangle(0, 0, 1e-6, 1e-6), line((1e-9, -1e-8), (1e-9, 2e-6))),
            (rectangle(-10, 35, 18, 60), line((0, 34), (0, 61))),  # several UTM zones
            (rectangle(-1, 84.9, 1, 85.0), line((0, 84.8), (0, 85.05))),
        )
        for source, cutter in cases:
            with self.subTest(source_bounds=source["coordinates"][0][0]):
                result = self.split(source, cutter)
                self.assert_split_pieces_reconstruct(source, result, 2)

        tiny_piece_source = rectangle(0, 0, 1e-6, 1e-6)
        tiny_piece = self.split(tiny_piece_source, line((1e-10, -1e-8), (1e-10, 2e-6)))
        self.assert_split_pieces_reconstruct(tiny_piece_source, tiny_piece, 2)
        tiny_areas = sorted(projected_geometry(item["geometry"], 3857).GetArea() for item in tiny_piece["pieces"])
        self.assertGreater(tiny_areas[0], 0)
        self.assertLess(tiny_areas[0], 1e-3)

    def test_split_validates_source_and_cut_structure_geography_and_cardinality(self) -> None:
        source = rectangle(0, 0, 1, 1)
        with self.assertRaisesRegex(GeometryOperationError, "Polygon o MultiPolygon"):
            self.split(point(0, 0), line((0, 0), (1, 1)))
        invalid_source = polygon([[0, 0], [1, 1], [0, 1], [1, 0], [0, 0]])
        with self.assertRaisesRegex(GeometryOperationError, "topología"):
            self.split(invalid_source, line((0.5, -1), (0.5, 2)))
        for cutter in (
            {"type": "Point", "coordinates": [0, 0]},
            {"type": ["LineString"], "coordinates": [[0, 0], [1, 1]]},
            {"type": "LineString", "coordinates": [[0, 0], [0, 0]]},
            {"type": "LineString", "coordinates": [[0, 0]]},
            {"type": "LineString", "coordinates": [[179, 0], [-179, 1]]},
            {"type": "LineString", "coordinates": [[0, 85.1], [1, 85.1]]},
            {"type": "LineString", "coordinates": [[0, 0, 1], [1, 1, 1]]},
            {"type": "LineString", "coordinates": [[0, 0], [1, 1]], "private": "ignored"},
        ):
            with self.subTest(cutter_type=cutter.get("type")):
                with self.assertRaises(GeometryOperationError):
                    self.split(source, cutter)
        for count in (0, 21):
            with self.subTest(cutter_count=count):
                with self.assertRaisesRegex(GeometryOperationError, "geometrías de corte"):
                    create_surface_split(source, [line((0, 0), (1, 1))] * count)
        twenty_internal_lines = {
            "type": "MultiLineString",
            "coordinates": [line((0.5, -0.1), (0.5, 1.1))["coordinates"] for _ in range(MAX_SPLIT_CUT_LINES)],
        }
        self.assertEqual(self.split(source, twenty_internal_lines)["piece_count"], 2)

        antimeridian_source = polygon([[179, 10], [-179, 10], [-179, 11], [179, 11], [179, 10]])
        with self.assertRaisesRegex(GeometryOperationError, "antimeridiano"):
            self.split(antimeridian_source, line((179.5, 9), (179.5, 12)))
        with self.assertRaisesRegex(GeometryOperationError, "latitudes fuera"):
            self.split(rectangle(-1, 85.1, 1, 85.2), line((0, 85), (0, 86)))

    def test_split_enforces_aggregate_line_vertex_intermediate_face_and_output_budgets(self) -> None:
        source = rectangle(0, 0, 1, 1)
        two_lines = {"type": "MultiLineString", "coordinates": [
            [[0.25, -0.1], [0.25, 1.1]], [[0.75, -0.1], [0.75, 1.1]],
        ]}
        with mock.patch("app.geometry_operations.MAX_SPLIT_CUT_LINES", 1):
            with self.assertRaisesRegex(GeometryOperationError, "componentes internos"):
                self.split(source, two_lines)
        with mock.patch("app.geometry_operations.MAX_SPLIT_CUT_VERTICES", 1):
            with self.assertRaisesRegex(GeometryOperationError, "vértices"):
                self.split(source, line((0.5, -0.1), (0.5, 1.1)))
        with mock.patch("app.geometry_operations.MAX_SPLIT_CUT_VERTICES", 2):
            self.assertEqual(self.split(source, line((0.5, -0.1), (0.5, 1.1)))["piece_count"], 2)
        with mock.patch("app.geometry_operations.MAX_SPLIT_INTERMEDIATE_VERTICES", 4):
            with self.assertRaisesRegex(GeometryOperationError, "vértices intermedios"):
                self.split(source, line((0.5, -0.1), (0.5, 1.1)))
        with mock.patch("app.geometry_operations.MAX_SPLIT_RESULT_PIECES", 3):
            with self.assertRaisesRegex(GeometryOperationError, "más de 3 caras candidatas"):
                self.split(source, line((0.5, -0.1), (0.5, 1.1)), line((-0.1, 0.5), (1.1, 0.5)))
        with mock.patch("app.geometry_operations.MAX_SPLIT_RESULT_VERTICES", 9):
            with self.assertRaisesRegex(GeometryOperationError, "límite agregado de 9"):
                self.split(source, line((0.5, -0.1), (0.5, 1.1)))
        with mock.patch("app.geometry_operations.MAX_SPLIT_RESULT_JSON_BYTES", 100):
            with self.assertRaisesRegex(GeometryOperationError, "respuesta agregada"):
                self.split(source, line((0.5, -0.1), (0.5, 1.1)))
        self.assertGreater(MAX_SPLIT_RESULT_JSON_BYTES, 100)
        self.assertEqual(MAX_SPLIT_RESULT_PIECES, 100)
        self.assertEqual(MAX_SPLIT_RESULT_VERTICES, MAX_GEOMETRY_VERTICES)
        self.assertEqual(MAX_SPLIT_CUT_LINES, 20)
        self.assertEqual(MAX_SPLIT_CUT_VERTICES, 10_000)
        self.assertEqual(MAX_SPLIT_INTERMEDIATE_VERTICES, 100_000)

    def test_split_rejects_deliberate_partition_loss_expansion_and_overlap(self) -> None:
        source = projected_geometry(rectangle(0, 0, 1, 1), 3857)
        self.assertEqual(_split_area_tolerance(0), 0)
        self.assertEqual(_split_area_tolerance(1e5), 1e-6)
        self.assertEqual(_split_area_tolerance(1e12), 1e-3)
        incomplete = projected_geometry(rectangle(0, 0, 0.5, 1), 3857)
        expanded = projected_geometry(rectangle(-0.1, 0, 1.1, 1), 3857)
        for label, pieces in (
            ("loss", [incomplete]),
            ("expansion", [expanded]),
            ("overlap", [source, source]),
        ):
            with self.subTest(partition=label):
                with self.assertRaisesRegex(GeometryOperationError, "pierden, añaden o solapan"):
                    _validate_split_partition(source, pieces, label="fixture")

    def test_split_accepts_shared_edges_and_vertices_but_rejects_tiny_duplicate_pieces(self) -> None:
        square = ogr.CreateGeometryFromJson(json.dumps(rectangle(0, 0, 1, 1)))
        diagonal_halves = [
            ogr.CreateGeometryFromJson(json.dumps(polygon([[0, 0], [1, 0], [1, 1], [0, 0]]))),
            ogr.CreateGeometryFromJson(json.dumps(polygon([[0, 0], [1, 1], [0, 1], [0, 0]]))),
        ]
        self.assertTrue(all(piece.IsValid() for piece in diagonal_halves))
        self.assertFalse(_split_has_overlapping_interiors(diagonal_halves, 1e-12))
        _validate_split_partition(square, diagonal_halves, label="shared diagonal edge")

        vertex_only = [
            ogr.CreateGeometryFromJson(json.dumps(polygon([[-3, -2], [3, 4], [0, 0], [-3, -2]]))),
            ogr.CreateGeometryFromJson(json.dumps(polygon([[-3, -4], [3, 2], [0, 0], [-3, -4]]))),
        ]
        self.assertTrue(all(piece.IsValid() for piece in vertex_only))
        first_envelope, second_envelope = (piece.GetEnvelope() for piece in vertex_only)
        self.assertLess(max(first_envelope[0], second_envelope[0]), min(first_envelope[1], second_envelope[1]))
        self.assertLess(max(first_envelope[2], second_envelope[2]), min(first_envelope[3], second_envelope[3]))
        self.assertFalse(_split_has_overlapping_interiors(vertex_only, 1e-12))
        source_with_vertex_contact = ogr.Geometry(ogr.wkbMultiPolygon)
        for piece in vertex_only:
            source_with_vertex_contact.AddGeometry(piece)
        self.assertTrue(source_with_vertex_contact.IsValid())
        _validate_split_partition(source_with_vertex_contact, vertex_only, label="shared vertex")

        tiny = ogr.CreateGeometryFromJson(json.dumps(rectangle(0, 0, 1e-7, 1e-7)))
        self.assertEqual(_split_area_tolerance(tiny.GetArea()), tiny.GetArea() * 1e-6)
        tiny_reordered = ogr.CreateGeometryFromJson(json.dumps(polygon(
            [[1e-7, 1e-7], [1e-7, 0], [0, 0], [0, 1e-7], [1e-7, 1e-7]],
        )))
        self.assertGreater(tiny.GetArea(), _split_area_tolerance(tiny.GetArea()))
        self.assertTrue(tiny.SymDifference(tiny_reordered).IsEmpty())
        self.assertTrue(_split_has_overlapping_interiors([tiny.Clone(), tiny_reordered], 1e-12))
        with self.assertRaisesRegex(GeometryOperationError, "solapan"):
            _validate_split_partition(tiny, [tiny.Clone(), tiny_reordered], label="tiny duplicate")
        missing_half = ogr.CreateGeometryFromJson(json.dumps(rectangle(0, 0, 0.5e-7, 1e-7)))
        with self.assertRaisesRegex(GeometryOperationError, "pierden, añaden o solapan"):
            _validate_split_partition(tiny, [missing_half], label="tiny incomplete partition")

    def test_split_checks_pairwise_overlap_even_when_area_residual_is_negative(self) -> None:
        source = ogr.CreateGeometryFromJson(json.dumps(rectangle(0, 0, 3, 3)))
        first = ogr.CreateGeometryFromJson(json.dumps(rectangle(0, 0, 2, 2)))
        second = ogr.CreateGeometryFromJson(json.dumps(rectangle(1, 1, 3, 3)))
        self.assertLess(math.fsum((first.GetArea(), second.GetArea())) - source.GetArea(), 0)
        with mock.patch("app.geometry_operations._union_split_pieces", return_value=source.Clone()):
            with self.assertRaisesRegex(GeometryOperationError, "solapan"):
                _validate_split_partition(source, [first, second], label="negative residual overlap")

    def test_split_accumulates_many_subtolerance_pair_overlaps_with_fsum(self) -> None:
        pieces = [
            ogr.CreateGeometryFromJson(json.dumps(rectangle(index * 0.8, 0, index * 0.8 + 1, 1)))
            for index in range(7)
        ]
        individual_areas = [pieces[index].Intersection(pieces[index + 1]).GetArea() for index in range(6)]
        self.assertTrue(all(area <= 1.0 for area in individual_areas))
        self.assertGreater(math.fsum(individual_areas), 1.0)
        self.assertTrue(_split_has_overlapping_interiors(pieces, 1.0))

    def test_split_checks_aggregate_cutter_budgets_before_source_topology(self) -> None:
        invalid_source = polygon([[0, 0], [1, 1], [0, 1], [1, 0], [0, 0]])
        with mock.patch("app.geometry_operations.MAX_SPLIT_CUT_VERTICES", 1):
            with self.assertRaisesRegex(GeometryOperationError, "vértices"):
                self.split(invalid_source, line((0.5, -0.1), (0.5, 1.1)))
        with self.assertRaisesRegex(GeometryOperationError, "topología"):
            self.split(invalid_source, line((0.5, -0.1), (0.5, 1.1)))

    def test_split_rejects_invalid_polygonize_result_and_oversized_source(self) -> None:
        source = rectangle(0, 0, 1, 1)
        empty_polygon = ogr.Geometry(ogr.wkbPolygon)
        with mock.patch("app.geometry_operations._split_polygon_members", return_value=([empty_polygon], 0)):
            with self.assertRaisesRegex(GeometryOperationError, "cara vacía"):
                self.split(source, line((0.5, -0.1), (0.5, 1.1)))

        over_limit = regular_polygon(MAX_GEOMETRY_VERTICES + 1)
        with self.assertRaisesRegex(GeometryOperationError, "límite de entrada"):
            self.split(over_limit, line((0, 0), (1, 1)))

    def test_raster_extent_tile_and_pixel_caps_remain_unchanged(self) -> None:
        with self.assertRaisesRegex(ValueError, "maximum of 4°"):
            validate_bbox_values((-6, 40, 0, 42))
        with self.assertRaisesRegex(ValueError, "limit is 30 million"):
            selected_tiles((-4, 0, 0, 4))


if __name__ == "__main__":
    unittest.main()
