"""HTTP integration checks. API_TEST_BASE_URL must target a disposable PostGIS DB."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4


from http_fixture_session import fixture_headers


BASE_URL = os.environ.get("API_TEST_BASE_URL", "").rstrip("/")


def http_request(method: str, path: str, payload=None, headers=None):
    body = None if payload is None else (
        payload if isinstance(payload, bytes) else json.dumps(payload, allow_nan=False).encode("utf-8")
    )
    request_headers = {"Accept": "application/json", **fixture_headers(), **(headers or {})}
    if body is not None:
        request_headers["Content-Type"] = "application/json"
    request = Request(BASE_URL + path, data=body, headers=request_headers, method=method)
    try:
        response = urlopen(request, timeout=15)
    except HTTPError as error:
        response = error
    except URLError as error:
        raise AssertionError("The disposable API server is unreachable") from error
    with response:
        raw = response.read()
        try:
            parsed = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            parsed = None
        return response.status, response.headers, parsed


@unittest.skipUnless(BASE_URL, "set API_TEST_BASE_URL to an API instance using a disposable PostGIS database")
class ProjectsAPIIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        status, headers, body = http_request(
            "POST",
            "/api/projects",
            {"name": f"API integration {uuid4()}", "description": "temporary disposable test"},
        )
        self.assertEqual(status, 201, body)
        self.project = body
        self.project_etag = headers.get("ETag")
        self.assertEqual(self.project_etag, f'"{body["version"]}"')
        self.geometries: list[tuple[str, str]] = []

    def tearDown(self) -> None:
        # Geometry cleanup uses the same public conditional-delete contract.
        for path, geometry_id in self.geometries:
            status, headers, _ = http_request("GET", path)
            if status == 200:
                http_request("DELETE", path, headers={"If-Match": headers["ETag"]})

    def create_geometry(self, name: str, geometry: dict):
        status, headers, body = http_request(
            "POST",
            f"/api/projects/{self.project['id']}/geometries",
            {"name": name, "geometry": geometry},
        )
        self.assertEqual(status, 201, body)
        self.assertIn("ETag", headers)
        path = f"/api/projects/{self.project['id']}/geometries/{body['id']}"
        self.geometries.append((path, body["id"]))
        return path, headers["ETag"], body

    def test_project_create_list_get_and_name_limits(self) -> None:
        for index in range(2):
            status, _, _ = http_request("POST", "/api/projects", {"name": f"page fixture {index} {uuid4()}"})
            self.assertEqual(status, 201)
        status, _, body = http_request("GET", "/api/projects?limit=1&offset=0")
        self.assertEqual(status, 200)
        self.assertIn("has_more", body)
        self.assertTrue(body["has_more"])
        self.assertEqual(body["next_offset"], 1)
        status, _, fetched = http_request("GET", f"/api/projects/{self.project['id']}")
        self.assertEqual(status, 200)
        self.assertEqual(fetched["id"], self.project["id"])
        for invalid in (
            {"name": " \t\n ", "description": None},
            {"name": "n" * 121},
            {"name": "allowed", "description": "d" * 2001},
            {"name": "allowed", "extra": "forbidden"},
        ):
            status, _, error = http_request("POST", "/api/projects", invalid)
            self.assertEqual(status, 422, error)
            self.assertNotIn("input", json.dumps(error))
        status, _, _ = http_request("GET", f"/api/projects/{uuid4()}")
        self.assertEqual(status, 404)

    def test_supported_geometries_holes_multipolygons_and_precision_round_trip(self) -> None:
        geometries = [
            ("precision", {"type": "Point", "coordinates": [-3.703800000000011, 40.41680000000007]}),
            ("line", {"type": "LineString", "coordinates": [[-3.7, 40.4], [-3.6, 40.5], [-3.5, 40.6]]}),
            (
                "polygon hole",
                {"type": "Polygon", "coordinates": [
                    [[0, 0], [4, 0], [4, 4], [0, 4], [0, 0]],
                    [[1, 1], [1, 2], [2, 2], [2, 1], [1, 1]],
                ]},
            ),
            (
                "multipolygon",
                {"type": "MultiPolygon", "coordinates": [
                    [[[10, 10], [14, 10], [14, 14], [10, 14], [10, 10]],
                     [[11, 11], [11, 12], [12, 12], [12, 11], [11, 11]]],
                    [[[20, 20], [22, 20], [22, 22], [20, 22], [20, 20]]],
                ]},
            ),
        ]
        for name, geometry in geometries:
            with self.subTest(geometry=geometry["type"]):
                path, _, created = self.create_geometry(name, geometry)
                status, headers, fetched = http_request("GET", path)
                self.assertEqual(status, 200)
                self.assertEqual(created["geometry"], fetched["geometry"])
                self.assertEqual(fetched["geometry"], geometry)
                self.assertEqual(created["geometry_revision"], 1)
                self.assertEqual(headers["ETag"], f'"{fetched["version"]}"')
                self.assertEqual(len(fetched["geometry"].get("coordinates", [])), len(geometry["coordinates"]))

                # Identical GeoJSON must preserve EWKB and the trigger revision.
                status, headers, identical = http_request(
                    "PATCH", path, {"geometry": fetched["geometry"]}, {"If-Match": headers["ETag"]}
                )
                self.assertEqual(status, 200, identical)
                self.assertEqual(identical["geometry_revision"], 1)

    def test_geometry_buffer_api_directions_empty_validation_auth_and_body_limit(self) -> None:
        source = {
            "type": "Polygon",
            "coordinates": [[[-3.71, 40.39], [-3.69, 40.39], [-3.69, 40.41], [-3.71, 40.41], [-3.71, 40.39]]],
        }
        original = json.loads(json.dumps(source))
        status, _, outward = http_request("POST", "/api/geometry/buffer", {"geometry": source, "distance_m": 100})
        self.assertEqual(status, 200, outward)
        self.assertEqual(outward["direction"], "outward")
        self.assertEqual(outward["result_status"], "success")
        self.assertEqual(outward["result_geometry_type"], outward["geometry"]["type"])

        status, _, inward = http_request(
            "POST", "/api/geometry/buffer", {"geometry": source, "distance_m": 100, "direction": "inward"}
        )
        self.assertEqual(status, 200, inward)
        self.assertEqual(inward["direction"], "inward")
        self.assertEqual(inward["result_status"], "success")
        self.assertEqual(inward["result_geometry_type"], "Polygon")
        self.assertEqual(source, original)

        tiny = {
            "type": "Polygon",
            "coordinates": [[[-3.70005, 40.39995], [-3.69995, 40.39995], [-3.69995, 40.40005], [-3.70005, 40.40005], [-3.70005, 40.39995]]],
        }
        status, _, empty = http_request(
            "POST", "/api/geometry/buffer", {"geometry": tiny, "distance_m": 100, "direction": "inward"}
        )
        self.assertEqual(status, 200, empty)
        self.assertEqual(empty["result_status"], "empty")
        self.assertIsNone(empty["geometry"])
        self.assertIsNone(empty["result_geometry_type"])
        self.assertTrue(empty["warnings"])

        for invalid in (
            {"geometry": source, "distance_m": 0},
            {"geometry": source, "distance_m": -1},
            {"geometry": source, "distance_m": True},
            {"geometry": source, "distance_m": 100, "direction": "sideways"},
            {"geometry": {"type": "Point", "coordinates": [-3.7, 40.4]}, "distance_m": 100, "direction": "inward"},
        ):
            status, _, error = http_request("POST", "/api/geometry/buffer", invalid)
            self.assertEqual(status, 422, error)

        status, _, unauthorized = http_request(
            "POST", "/api/geometry/buffer", {"geometry": source, "distance_m": 100}, headers={"Cookie": ""}
        )
        self.assertEqual(status, 401, unauthorized)

        status, _, too_large = http_request(
            "POST",
            "/api/geometry/buffer",
            headers={"Content-Type": "application/json", "Content-Length": str(8 * 1024 * 1024 + 1)},
        )
        self.assertEqual(status, 413, too_large)

    def test_buffer_result_can_be_persisted_loaded_and_reused(self) -> None:
        source = {
            "type": "Polygon",
            "coordinates": [[[-3.71, 40.39], [-3.69, 40.39], [-3.69, 40.41], [-3.71, 40.41], [-3.71, 40.39]]],
        }
        source_path, _, _ = self.create_geometry("buffer source", source)
        status, _, response = http_request(
            "POST", "/api/geometry/buffer", {"geometry": source, "distance_m": 100, "direction": "inward"}
        )
        self.assertEqual(status, 200, response)
        self.assertEqual(response["result_status"], "success")

        result_path, _, saved_result = self.create_geometry("interior buffer", response["geometry"])
        status, _, reloaded_source = http_request("GET", source_path)
        self.assertEqual(status, 200, reloaded_source)
        self.assertEqual(reloaded_source["geometry"], source)
        status, _, reloaded_result = http_request("GET", result_path)
        self.assertEqual(status, 200, reloaded_result)
        self.assertEqual(reloaded_result["geometry"], saved_result["geometry"])
        self.assertEqual(reloaded_result["geometry"]["type"], "Polygon")

        third_area = {
            "type": "Polygon",
            "coordinates": [[[-3.70, 40.40], [-3.68, 40.40], [-3.68, 40.42], [-3.70, 40.42], [-3.70, 40.40]]],
        }
        status, _, reused = http_request(
            "POST",
            "/api/geometry/overlay/multiple",
            {"operation": "union", "geometries": [reloaded_result["geometry"], third_area]},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")
        self.assertIn(reused["result_geometry_type"], {"Polygon", "MultiPolygon"})

    def test_convex_hull_api_validates_security_cardinality_and_degeneracy(self) -> None:
        points = [
            {"type": "Point", "coordinates": [0, 0]},
            {"type": "Point", "coordinates": [2, 0]},
            {"type": "Point", "coordinates": [0, 2]},
        ]
        status, _, result = http_request("POST", "/api/geometry/convex-hull", {"geometries": points})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["operation"], "convex_hull")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["geometry"]["type"], "Polygon")
        self.assertEqual(result["result_geometry_type"], "Polygon")
        self.assertEqual(result["processing_crs"], "EPSG:3857")
        self.assertGreaterEqual(result["result_vertex_count"], 4)

        status, _, empty = http_request(
            "POST", "/api/geometry/convex-hull", {"geometries": [points[0], points[0]]}
        )
        self.assertEqual(status, 200, empty)
        self.assertEqual(empty["result_status"], "empty")
        self.assertIsNone(empty["geometry"])
        self.assertIsNone(empty["result_geometry_type"])

        for geometries in ([], points * 7):
            status, _, error = http_request("POST", "/api/geometry/convex-hull", {"geometries": geometries})
            self.assertEqual(status, 422, error)
            self.assertNotIn("coordinates", json.dumps(error))

        status, _, invalid = http_request(
            "POST", "/api/geometry/convex-hull", {"geometries": [{"type": "Point", "coordinates": ["not-a-number", 0]}]}
        )
        self.assertEqual(status, 422, invalid)

        status, _, unauthenticated = http_request(
            "POST", "/api/geometry/convex-hull", {"geometries": points}, headers={"Cookie": ""}
        )
        self.assertEqual(status, 401, unauthenticated)
        status, _, wrong_origin = http_request(
            "POST", "/api/geometry/convex-hull", {"geometries": points}, headers={"Origin": "https://invalid.example"}
        )
        self.assertEqual(status, 403, wrong_origin)

        status, _, overlay_rejects_points = http_request(
            "POST", "/api/geometry/overlay/multiple", {"operation": "union", "geometries": points[:2]}
        )
        self.assertEqual(status, 422, overlay_rejects_points)

        status, _, too_large = http_request(
            "POST",
            "/api/geometry/convex-hull",
            headers={"Content-Type": "application/json", "Content-Length": str(8 * 1024 * 1024 + 1)},
        )
        self.assertEqual(status, 413, too_large)

    def test_convex_hull_can_be_saved_reloaded_and_reused_without_changing_sources(self) -> None:
        sources = [
            {"type": "Point", "coordinates": [0, 0]},
            {"type": "Point", "coordinates": [2, 0]},
            {"type": "Point", "coordinates": [0, 2]},
        ]
        source_paths = [self.create_geometry(f"hull point {index}", geometry)[0] for index, geometry in enumerate(sources)]
        status, _, result = http_request("POST", "/api/geometry/convex-hull", {"geometries": sources})
        self.assertEqual(status, 200, result)
        result_path, _, saved_result = self.create_geometry("convex hull", result["geometry"])

        for path, source in zip(source_paths, sources, strict=True):
            status, _, reloaded_source = http_request("GET", path)
            self.assertEqual(status, 200, reloaded_source)
            self.assertEqual(reloaded_source["geometry"], source)

        status, _, reloaded_result = http_request("GET", result_path)
        self.assertEqual(status, 200, reloaded_result)
        self.assertEqual(reloaded_result["geometry"], saved_result["geometry"])

    def test_simplification_api_security_validation_persistence_and_reuse(self) -> None:
        ring = [
            [-3.7 + 0.1 * math.cos(2 * math.pi * index / 120), 40.4 + 0.1 * math.sin(2 * math.pi * index / 120)]
            for index in range(120)
        ]
        source = {"type": "Polygon", "coordinates": [ring + [ring[0]] ]}
        source_path, _, _ = self.create_geometry("simplification source", source)
        status, _, result = http_request(
            "POST", "/api/geometry/simplify", {"geometry": source, "tolerance_m": 250}
        )
        self.assertEqual(status, 200, result)
        self.assertEqual(result["operation"], "simplify")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["processing_crs"], "EPSG:3857")
        self.assertEqual(result["tolerance_m"], 250)
        self.assertLess(result["result_vertex_count"], result["input_vertex_count"])
        self.assertIn(result["result_geometry_type"], {"Polygon", "MultiPolygon"})

        for invalid in (
            {"geometry": source, "tolerance_m": 0},
            {"geometry": source, "tolerance_m": -1},
            {"geometry": source, "tolerance_m": True},
            {"geometry": source, "tolerance_m": "100"},
            {"geometry": source, "tolerance_m": 50_001},
            {"geometry": source, "tolerance_m": 100, "extra": "forbidden"},
            {"geometry": {"type": "Point", "coordinates": [0, 0]}, "tolerance_m": 100},
        ):
            status, _, error = http_request("POST", "/api/geometry/simplify", invalid)
            self.assertEqual(status, 422, error)
            self.assertNotIn("coordinates", json.dumps(error))

        status, _, unauthenticated = http_request(
            "POST", "/api/geometry/simplify", {"geometry": source, "tolerance_m": 100}, headers={"Cookie": ""}
        )
        self.assertEqual(status, 401, unauthenticated)
        status, _, wrong_origin = http_request(
            "POST", "/api/geometry/simplify", {"geometry": source, "tolerance_m": 100},
            headers={"Origin": "https://invalid.example"},
        )
        self.assertEqual(status, 403, wrong_origin)
        status, _, too_large = http_request(
            "POST", "/api/geometry/simplify",
            headers={"Content-Type": "application/json", "Content-Length": str(8 * 1024 * 1024 + 1)},
        )
        self.assertEqual(status, 413, too_large)

        result_path, _, saved_result = self.create_geometry("simplified area", result["geometry"])
        status, _, reloaded_source = http_request("GET", source_path)
        self.assertEqual(status, 200, reloaded_source)
        self.assertEqual(reloaded_source["geometry"], source)
        status, _, reloaded_result = http_request("GET", result_path)
        self.assertEqual(status, 200, reloaded_result)
        self.assertEqual(reloaded_result["geometry"], saved_result["geometry"])

        additional = {"type": "Polygon", "coordinates": [[[-3.4, 40.3], [-3.3, 40.3], [-3.3, 40.4], [-3.4, 40.4], [-3.4, 40.3]]]}
        status, _, reused = http_request(
            "POST", "/api/geometry/overlay/multiple",
            {"operation": "union", "geometries": [reloaded_result["geometry"], additional]},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")
        self.assertEqual(reloaded_result["geometry"]["type"], "Polygon")

        adjacent_area = {
            "type": "Polygon",
            "coordinates": [[[1, 0], [3, 0], [3, 1], [1, 1], [1, 0]]],
        }
        status, _, reused = http_request(
            "POST",
            "/api/geometry/overlay/multiple",
            {"operation": "union", "geometries": [reloaded_result["geometry"], adjacent_area]},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")

        status, _, buffered = http_request(
            "POST", "/api/geometry/buffer", {"geometry": reloaded_result["geometry"], "distance_m": 100}
        )
        self.assertEqual(status, 200, buffered)
        self.assertEqual(buffered["result_status"], "success")

    def test_surface_split_api_security_persistence_and_geometry_reuse(self) -> None:
        source = {
            "type": "Polygon",
            "coordinates": [[[-3.71, 40.39], [-3.69, 40.39], [-3.69, 40.41], [-3.71, 40.41], [-3.71, 40.39]]],
        }
        cutter = {"type": "LineString", "coordinates": [[-3.70, 40.38], [-3.70, 40.42]]}
        source_path, _, _ = self.create_geometry("split source", source)

        status, _, result = http_request("POST", "/api/geometry/split", {"geometry": source, "cut_lines": [cutter]})
        self.assertEqual(status, 200, result)
        self.assertEqual(result["operation"], "split")
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["source_geometry_type"], "Polygon")
        self.assertEqual(result["source_component_count"], 1)
        self.assertEqual(result["processing_crs"], "EPSG:3857")
        self.assertEqual(result["piece_count"], 2)
        self.assertEqual(result["total_vertex_count"], sum(piece["vertex_count"] for piece in result["pieces"]))
        self.assertTrue(all(piece["geometry"]["type"] == "Polygon" for piece in result["pieces"]))

        status, _, no_split = http_request(
            "POST", "/api/geometry/split",
            {"geometry": source, "cut_lines": [{"type": "LineString", "coordinates": [[5, 5], [6, 6]]}]},
        )
        self.assertEqual(status, 200, no_split)
        self.assertEqual(no_split["result_status"], "no_split")
        self.assertEqual(no_split["piece_count"], 0)
        self.assertEqual(no_split["pieces"], [])
        self.assertNotIn("geometry", no_split)

        for invalid in (
            {"geometry": source, "cut_lines": []},
            {"geometry": source, "cut_lines": [cutter], "extra": "forbidden"},
            {"geometry": source, "cut_lines": [{"type": "LineString", "coordinates": [["private data", 2], [3, 4]]}]},
            {"geometry": {"type": "Point", "coordinates": [0, 0]}, "cut_lines": [cutter]},
            {"geometry": source, "cut_lines": [cutter] * 21},
        ):
            status, _, error = http_request("POST", "/api/geometry/split", invalid)
            self.assertEqual(status, 422, error)
            self.assertNotIn("private data", json.dumps(error))

        high_interaction_cut = {
            "type": "LineString",
            "coordinates": [[-3.705, 40.4] if index % 2 == 0 else [-3.695, 40.4] for index in range(2_001)],
        }
        status, _, complex_error = http_request(
            "POST", "/api/geometry/split", {"geometry": source, "cut_lines": [high_interaction_cut]},
        )
        self.assertEqual(status, 422, complex_error)
        self.assertIn("Complejidad excesiva", complex_error["detail"])
        self.assertIn("parejas de segmentos", complex_error["detail"])
        self.assertNotIn("coordinates", json.dumps(complex_error))

        status, _, unauthenticated = http_request(
            "POST", "/api/geometry/split", {"geometry": source, "cut_lines": [cutter]}, headers={"Cookie": ""}
        )
        self.assertEqual(status, 401, unauthenticated)
        status, _, wrong_origin = http_request(
            "POST", "/api/geometry/split", {"geometry": source, "cut_lines": [cutter]},
            headers={"Origin": "https://invalid.example"},
        )
        self.assertEqual(status, 403, wrong_origin)
        status, _, too_large = http_request(
            "POST", "/api/geometry/split",
            headers={"Content-Type": "application/json", "Content-Length": str(8 * 1024 * 1024 + 1)},
        )
        self.assertEqual(status, 413, too_large)

        piece_records = []
        for index, piece in enumerate(result["pieces"], start=1):
            path, _, saved = self.create_geometry(f"split piece {index}", piece["geometry"])
            piece_records.append((path, saved))
            status, _, reloaded = http_request("GET", path)
            self.assertEqual(status, 200, reloaded)
            self.assertEqual(reloaded["id"], saved["id"])
            self.assertEqual(reloaded["project_id"], self.project["id"])
            self.assertEqual(reloaded["name"], f"split piece {index}")
            self.assertEqual(reloaded["geometry"]["type"], "Polygon")
            self.assertEqual(reloaded["geometry"], saved["geometry"])

        status, _, reloaded_source = http_request("GET", source_path)
        self.assertEqual(status, 200, reloaded_source)
        self.assertEqual(reloaded_source["project_id"], self.project["id"])
        self.assertEqual(reloaded_source["name"], "split source")
        self.assertEqual(reloaded_source["geometry"]["type"], "Polygon")
        self.assertEqual(reloaded_source["geometry"], source)
        self.assertEqual(len({saved["id"] for _, saved in piece_records}), len(piece_records))
        piece_geometries = [http_request("GET", path)[2]["geometry"] for path, _ in piece_records]

        status, _, reused = http_request("POST", "/api/geometry/overlay", {
            "operation": "intersection", "geometry_a": source, "geometry_b": piece_geometries[0],
        })
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")
        self.assertEqual(reused["geometry"]["type"], "Polygon")

        status, _, difference_piece = http_request("POST", "/api/geometry/overlay", {
            "operation": "difference", "geometry_a": source, "geometry_b": piece_geometries[0],
        })
        self.assertEqual(status, 200, difference_piece)
        self.assertEqual(difference_piece["result_status"], "success")
        for operation, first, second in (
            ("difference", difference_piece["geometry"], piece_geometries[1]),
            ("difference", piece_geometries[1], difference_piece["geometry"]),
        ):
            status, _, comparison = http_request(
                "POST", "/api/geometry/overlay", {"operation": operation, "geometry_a": first, "geometry_b": second}
            )
            self.assertEqual(status, 200, comparison)
            self.assertEqual(comparison["result_status"], "empty")

        status, _, reloaded_pieces = http_request("POST", "/api/geometry/overlay/multiple", {
            "operation": "union",
            "geometries": piece_geometries,
        })
        self.assertEqual(status, 200, reloaded_pieces)
        self.assertEqual(reloaded_pieces["result_status"], "success")
        for operation, first, second in (
            ("difference", source, reloaded_pieces["geometry"]),
            ("difference", reloaded_pieces["geometry"], source),
        ):
            status, _, reconstruction = http_request(
                "POST", "/api/geometry/overlay", {"operation": operation, "geometry_a": first, "geometry_b": second}
            )
            self.assertEqual(status, 200, reconstruction)
            self.assertEqual(reconstruction["result_status"], "empty")

        status, _, reused = http_request("POST", "/api/geometry/convex-hull", {"geometries": piece_geometries})
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")
        status, _, reused = http_request("POST", "/api/geometry/buffer", {
            "geometry": piece_geometries[0], "distance_m": 10,
        })
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")
        status, _, reused = http_request("POST", "/api/geometry/simplify", {
            "geometry": piece_geometries[0], "tolerance_m": 1,
        })
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")

    def test_surface_split_openapi_contract(self) -> None:
        status, _, schema = http_request("GET", "/openapi.json")
        self.assertEqual(status, 200)
        self.assertIn("/api/geometry/split", schema["paths"])
        request_schema = schema["components"]["schemas"]["GeometrySplitRequest"]
        self.assertFalse(request_schema["additionalProperties"])
        self.assertEqual(request_schema["properties"]["cut_lines"]["minItems"], 1)
        self.assertEqual(request_schema["properties"]["cut_lines"]["maxItems"], 20)

    def test_single_component_multipolygon_simplification_contract_and_reuse(self) -> None:
        outer = [
            [12.0 + 0.1 * math.cos(2 * math.pi * index / 120), 48.0 + 0.1 * math.sin(2 * math.pi * index / 120)]
            for index in range(120)
        ]
        hole = [
            [12.0 + 0.025 * math.cos(2 * math.pi * index / 48), 48.0 + 0.025 * math.sin(2 * math.pi * index / 48)]
            for index in range(48)
        ]
        source = {"type": "MultiPolygon", "coordinates": [[outer + [outer[0]], hole + [hole[0]]]]}
        source_path, _, _ = self.create_geometry("single-component multipolygon source", source)

        status, _, result = http_request(
            "POST", "/api/geometry/simplify", {"geometry": source, "tolerance_m": 500}
        )
        self.assertEqual(status, 200, result)
        self.assertEqual(result["result_status"], "success")
        self.assertEqual(result["result_geometry_type"], "MultiPolygon")
        self.assertEqual(result["geometry"]["type"], "MultiPolygon")
        self.assertEqual(len(result["geometry"]["coordinates"]), 1)
        self.assertEqual(len(result["geometry"]["coordinates"][0]), 2)
        self.assertEqual(result["input_vertex_count"], len(outer) + 1 + len(hole) + 1)
        result_vertex_count = sum(len(ring) for ring in result["geometry"]["coordinates"][0])
        self.assertEqual(result["result_vertex_count"], result_vertex_count)
        self.assertLess(result_vertex_count, result["input_vertex_count"])

        result_path, _, saved_result = self.create_geometry(
            "single-component multipolygon simplified", result["geometry"]
        )
        status, _, reloaded_source = http_request("GET", source_path)
        self.assertEqual(status, 200, reloaded_source)
        self.assertEqual(reloaded_source["geometry"], source)
        status, _, reloaded_result = http_request("GET", result_path)
        self.assertEqual(status, 200, reloaded_result)
        self.assertEqual(reloaded_result["geometry"], saved_result["geometry"])
        self.assertEqual(reloaded_result["geometry"]["type"], "MultiPolygon")

        additional = {
            "type": "Polygon",
            "coordinates": [[[12.2, 47.9], [12.3, 47.9], [12.3, 48.0], [12.2, 48.0], [12.2, 47.9]]],
        }
        status, _, reused = http_request(
            "POST", "/api/geometry/overlay/multiple",
            {"operation": "union", "geometries": [reloaded_result["geometry"], additional]},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")
        self.assertEqual(reused["result_geometry_type"], "MultiPolygon")
        self.assertEqual(reused["geometry"]["type"], "MultiPolygon")
        self.assertEqual(
            set(reused),
            {"operation", "geometry", "result_geometry_type", "result_status", "processing_crs", "warnings"},
        )

        status, _, reused = http_request(
            "POST", "/api/geometry/overlay",
            {"operation": "union", "geometry_a": reloaded_result["geometry"], "geometry_b": additional},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_geometry_type"], "MultiPolygon")
        self.assertEqual(reused["geometry"]["type"], "MultiPolygon")
        self.assertEqual(
            set(reused),
            {"operation", "geometry", "result_geometry_type", "result_status", "processing_crs", "warnings"},
        )

    def test_large_overlay_result_can_be_persisted_loaded_and_reused(self) -> None:
        area_a = {
            "type": "Polygon",
            "coordinates": [[[-6, 40], [-2, 40], [-2, 41.5], [-6, 41.5], [-6, 40]]],
        }
        area_b = {
            "type": "Polygon",
            "coordinates": [[[-4, 40.9], [0, 40.9], [0, 41.9], [-4, 41.9], [-4, 40.9]]],
        }
        status, _, overlay = http_request(
            "POST",
            "/api/geometry/overlay",
            {"operation": "union", "geometry_a": area_a, "geometry_b": area_b},
        )
        self.assertEqual(status, 200, overlay)
        self.assertEqual(overlay["processing_crs"], "EPSG:3857")
        saved_path, etag, saved = self.create_geometry("union over four degrees", overlay["geometry"])
        status, response_headers, loaded = http_request("GET", saved_path)
        self.assertEqual(status, 200, loaded)
        self.assertEqual(response_headers.get("ETag"), etag)
        self.assertEqual(loaded["geometry"], saved["geometry"])

        third_area = {
            "type": "Polygon",
            "coordinates": [[[0, 41.5], [1, 41.5], [1, 42.5], [0, 42.5], [0, 41.5]]],
        }
        status, _, reused = http_request(
            "POST",
            "/api/geometry/overlay",
            {"operation": "union", "geometry_a": loaded["geometry"], "geometry_b": third_area},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")

    def test_multiple_overlay_result_can_be_saved_loaded_and_reused(self) -> None:
        areas = [
            {"type": "Polygon", "coordinates": [[[0, 0], [3, 0], [3, 3], [0, 3], [0, 0]]]},
            {"type": "Polygon", "coordinates": [[[2, 0], [5, 0], [5, 3], [2, 3], [2, 0]]]},
            {"type": "Polygon", "coordinates": [[[4, 1], [6, 1], [6, 4], [4, 4], [4, 1]]]},
        ]
        status, _, overlay = http_request(
            "POST",
            "/api/geometry/overlay/multiple",
            {"operation": "union", "geometries": areas},
        )
        self.assertEqual(status, 200, overlay)
        self.assertEqual(overlay["operation"], "union")
        self.assertEqual(overlay["processing_crs"], "EPSG:3857")
        saved_path, _, saved = self.create_geometry("multiple union fixture", overlay["geometry"])
        status, _, loaded = http_request("GET", saved_path)
        self.assertEqual(status, 200, loaded)
        self.assertEqual(loaded["geometry"], saved["geometry"])

        status, _, reused = http_request(
            "POST",
            "/api/geometry/overlay/multiple",
            {"operation": "difference", "geometries": [loaded["geometry"], areas[0], areas[1]]},
        )
        self.assertEqual(status, 200, reused)
        self.assertEqual(reused["result_status"], "success")

        status, _, invalid = http_request(
            "POST",
            "/api/geometry/overlay/multiple",
            {"operation": "symmetric_difference", "geometries": areas},
        )
        self.assertEqual(status, 422, invalid)

    def test_binary_overlay_http_contract_requires_named_operands_and_authentication(self) -> None:
        area_a = {
            "type": "Polygon",
            "coordinates": [[[-3.71, 40.39], [-3.69, 40.39], [-3.69, 40.41], [-3.71, 40.41], [-3.71, 40.39]]],
        }
        area_b = {
            "type": "Polygon",
            "coordinates": [[[-3.70, 40.40], [-3.68, 40.40], [-3.68, 40.42], [-3.70, 40.42], [-3.70, 40.40]]],
        }
        status, _, result = http_request(
            "POST", "/api/geometry/overlay",
            {"operation": "union", "geometry_a": area_a, "geometry_b": area_b},
        )
        self.assertEqual(status, 200, result)
        self.assertEqual(result["operation"], "union")
        self.assertEqual(result["result_status"], "success")

        for missing_operand in ("geometry_a", "geometry_b"):
            payload = {"operation": "union", "geometry_a": area_a, "geometry_b": area_b}
            payload.pop(missing_operand)
            status, _, error = http_request("POST", "/api/geometry/overlay", payload)
            self.assertEqual(status, 422, error)
            self.assertEqual(error["detail"], "Request body or parameters are invalid for this GIS operation.")
            self.assertNotIn("exactamente 2", json.dumps(error))
            self.assertNotIn("geometries", json.dumps(error))
            self.assertNotIn("coordinates", json.dumps(error))

        status, _, missing_list = http_request(
            "POST", "/api/geometry/overlay/multiple", {"operation": "union"},
        )
        self.assertEqual(status, 422, missing_list)
        self.assertEqual(missing_list["detail"], "Request body or parameters are invalid for this GIS operation.")

        status, _, too_few_geometries = http_request(
            "POST", "/api/geometry/overlay/multiple", {"operation": "union", "geometries": []},
        )
        self.assertEqual(status, 422, too_few_geometries)
        self.assertIn("entre 2 y 20", too_few_geometries["detail"])

        status, _, wrong_cardinality = http_request(
            "POST", "/api/geometry/overlay/multiple",
            {"operation": "symmetric_difference", "geometries": [area_a, area_b, area_a]},
        )
        self.assertEqual(status, 422, wrong_cardinality)
        self.assertIn("exactamente 2", wrong_cardinality["detail"])

        valid_payload = {"operation": "union", "geometry_a": area_a, "geometry_b": area_b}
        status, _, unauthorized = http_request(
            "POST", "/api/geometry/overlay", valid_payload, headers={"Cookie": ""},
        )
        self.assertEqual(status, 401, unauthorized)
        status, _, wrong_origin = http_request(
            "POST", "/api/geometry/overlay", valid_payload,
            headers={"Origin": "https://invalid.example"},
        )
        self.assertEqual(status, 403, wrong_origin)

    def test_raster_extent_limit_is_reported_separately_from_vector_validity(self) -> None:
        extensive = {
            "type": "Polygon",
            "coordinates": [[[-10, 30], [0, 30], [0, 40], [-10, 40], [-10, 30]]],
        }
        status, _, error = http_request(
            "POST",
            "/api/analysis/jobs",
            {"area_name": "Región extensa de prueba", "geometry": extensive},
        )
        self.assertEqual(status, 422, error)
        self.assertIn("geometría vectorial puede guardarse", error["detail"])
        self.assertIn("límites del análisis de terreno", error["detail"])

    def test_rejects_invalid_geometry_and_rolls_back(self) -> None:
        path, etag, original = self.create_geometry("valid", {"type": "Point", "coordinates": [1, 2]})
        status, _, invalid_patch = http_request(
            "PATCH", path,
            {"geometry": {"type": "Polygon", "coordinates": [[[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]]]}},
            {"If-Match": etag},
        )
        self.assertEqual(status, 422, invalid_patch)
        status, headers, unchanged = http_request("GET", path)
        self.assertEqual(status, 200)
        self.assertEqual(headers["ETag"], etag)
        self.assertEqual(unchanged["geometry"], original["geometry"])
        self.assertEqual(unchanged["geometry_revision"], original["geometry_revision"])
        invalid_geometries = [
            {"type": "MultiPoint", "coordinates": [[1, 2]]},
            {"type": "Point", "coordinates": [1, 2, 3]},
            {"type": "Point", "coordinates": [True, 2]},
            {"type": "Point", "coordinates": [181, 2]},
            {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1]]]},
            {"type": "Polygon", "coordinates": [[[0, 0], [2, 2], [0, 2], [2, 0], [0, 0]]]},
        ]
        for geometry in invalid_geometries:
            status, _, error = http_request("POST", f"/api/projects/{self.project['id']}/geometries", {
                "name": "invalid", "geometry": geometry,
            })
            self.assertEqual(status, 422, error)
        status, _, _ = http_request("PATCH", path, {})
        self.assertEqual(status, 422)
        status, _, _ = http_request("PATCH", path, {"name": None}, {"If-Match": etag})
        self.assertEqual(status, 422)
        status, _, _ = http_request(
            "POST", f"/api/projects/{uuid4()}/geometries",
            {"name": "orphan", "geometry": {"type": "Point", "coordinates": [0, 0]}},
        )
        self.assertEqual(status, 404)
        status, _, nan_error = http_request(
            "POST", f"/api/projects/{self.project['id']}/geometries",
            b'{"name":"nan","geometry":{"type":"Point","coordinates":[NaN,0]}}',
        )
        self.assertEqual(status, 422, nan_error)
        status, _, error = http_request(
            "PATCH", path, {"geometry": {"type": "Point", "coordinates": [5, 5]}}, {"If-Match": etag}
        )
        self.assertEqual(status, 200, error)
        status, _, current = http_request("GET", path)
        self.assertEqual(status, 200)
        self.assertEqual(current["geometry"], {"type": "Point", "coordinates": [5, 5]})
        self.assertEqual(current["geometry_revision"], original["geometry_revision"] + 1)

    def test_scoping_pagination_and_delete_contract(self) -> None:
        paths = [
            self.create_geometry(f"point {index}", {"type": "Point", "coordinates": [index, index]})[0]
            for index in range(3)
        ]
        status, _, first = http_request("GET", f"/api/projects/{self.project['id']}/geometries?limit=2")
        self.assertEqual(status, 200)
        self.assertEqual(len(first["items"]), 2)
        self.assertTrue(first["has_more"])
        status, _, second = http_request(
            "GET", f"/api/projects/{self.project['id']}/geometries?limit=2&offset={first['next_offset']}"
        )
        self.assertEqual(status, 200)
        self.assertGreaterEqual(len(second["items"]), 1)
        self.assertEqual(len({item["id"] for item in first["items"] + second["items"]}), 3)
        status, _, all_items = http_request("GET", f"/api/projects/{self.project['id']}/geometries?limit=50")
        self.assertEqual(status, 200)
        expected_order = sorted(all_items["items"], key=lambda item: (item["created_at"], item["id"]))
        self.assertEqual([item["id"] for item in all_items["items"]], [item["id"] for item in expected_order])
        self.assertEqual([item["id"] for item in first["items"] + second["items"]], [item["id"] for item in expected_order])

        wrong_project = str(uuid4())
        wrong_path = paths[0].replace(self.project["id"], wrong_project)
        status, _, _ = http_request("GET", wrong_path)
        self.assertEqual(status, 404)
        status, _, _ = http_request("GET", f"/api/projects/{wrong_project}/geometries")
        self.assertEqual(status, 404)
        status, _, _ = http_request("PATCH", paths[0], {"project_id": wrong_project}, {"If-Match": '"' + "x" * 64 + '"'})
        self.assertEqual(status, 422)
        status, _, _ = http_request("PATCH", wrong_path, {"name": "cross project"}, {"If-Match": '"' + "x" * 64 + '"'})
        self.assertEqual(status, 404)
        status, _, _ = http_request("DELETE", wrong_path, headers={"If-Match": '"' + "x" * 64 + '"'})
        self.assertEqual(status, 404)
        status, _, scoped = http_request("GET", paths[0])
        self.assertEqual(status, 200)
        self.assertEqual(scoped["name"], "point 0")

        status, _, _ = http_request("DELETE", paths[0])
        self.assertEqual(status, 428)
        status, _, _ = http_request("DELETE", paths[0], headers={"If-Match": '"' + "x" * 64 + '"'})
        self.assertEqual(status, 412)
        status, headers, _ = http_request("GET", paths[0])
        status, _, _ = http_request("DELETE", paths[0], headers={"If-Match": headers["ETag"]})
        self.assertEqual(status, 204)
        status, _, _ = http_request("GET", paths[0])
        self.assertEqual(status, 404)

    def test_if_match_covers_renames_geometry_edits_and_concurrent_writes(self) -> None:
        path, etag, item = self.create_geometry("before", {"type": "Point", "coordinates": [1, 2]})
        status, headers, renamed = http_request("PATCH", path, {"name": "after"}, {"If-Match": etag})
        self.assertEqual(status, 200)
        self.assertEqual(renamed["geometry_revision"], item["geometry_revision"])
        status, _, stale = http_request("PATCH", path, {"name": "stale"}, {"If-Match": etag})
        self.assertEqual(status, 412, stale)
        new_etag = headers["ETag"]
        status, headers, moved = http_request(
            "PATCH", path, {"geometry": {"type": "Point", "coordinates": [2, 3]}}, {"If-Match": new_etag}
        )
        self.assertEqual(status, 200)
        self.assertEqual(moved["geometry_revision"], item["geometry_revision"] + 1)
        new_etag = headers["ETag"]

        def rename(name: str):
            return http_request("PATCH", path, {"name": name}, {"If-Match": new_etag})[0]

        with ThreadPoolExecutor(max_workers=2) as workers:
            statuses = list(workers.map(rename, ("concurrent A", "concurrent B")))
        self.assertCountEqual(statuses, [200, 412])
        status, headers, before_combined = http_request("GET", path)
        self.assertEqual(status, 200)
        status, _, combined = http_request(
            "PATCH", path,
            {"name": "combined update", "geometry": {"type": "Point", "coordinates": [4, 5]}},
            {"If-Match": headers["ETag"]},
        )
        self.assertEqual(status, 200)
        self.assertEqual(combined["name"], "combined update")
        self.assertEqual(combined["geometry_revision"], before_combined["geometry_revision"] + 1)

        status, headers, _ = http_request("GET", path)
        self.assertEqual(status, 200)

        def delete_with_same_version():
            return http_request("DELETE", path, headers={"If-Match": headers["ETag"]})[0]

        with ThreadPoolExecutor(max_workers=2) as workers:
            delete_statuses = list(workers.map(lambda _: delete_with_same_version(), range(2)))
        self.assertCountEqual(delete_statuses, [204, 404])

    def test_project_metadata_patch_etags_counts_and_geometry_revision(self) -> None:
        project_path = f"/api/projects/{self.project['id']}"
        status, headers, current = http_request("GET", project_path)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("ETag"), f'"{current["version"]}"')
        self.assertEqual(current["geometry_count"], 0)

        status, _, no_precondition = http_request("PATCH", project_path, {"name": "missing header"})
        self.assertEqual(status, 428, no_precondition)
        status, _, malformed = http_request("PATCH", project_path, {"name": "bad token"}, {"If-Match": "*"})
        self.assertEqual(status, 400, malformed)
        for invalid in (
            {},
            {"name": None},
            {"name": "  \t"},
            {"name": "x" * 121},
            {"description": "x" * 2001},
            {"updated_at": "2026-01-01T00:00:00Z"},
        ):
            status, _, error = http_request("PATCH", project_path, invalid, {"If-Match": self.project_etag})
            self.assertEqual(status, 422, error)

        path, _, geometry = self.create_geometry("revision stable", {"type": "Point", "coordinates": [-3.7, 37.8]})
        status, headers, with_geometry = http_request("GET", project_path)
        self.assertEqual(with_geometry["geometry_count"], 1)
        status, _, list_page = http_request("GET", "/api/projects?limit=100")
        catalog_row = next(item for item in list_page["items"] if item["id"] == self.project["id"])
        self.assertEqual(catalog_row["geometry_count"], 1)
        self.assertEqual(catalog_row["version"], with_geometry["version"])

        status, headers, updated = http_request(
            "PATCH", project_path, {"name": "Renombrado", "description": "Descripción nueva"},
            {"If-Match": headers["ETag"]},
        )
        self.assertEqual(status, 200, updated)
        self.assertEqual(updated["name"], "Renombrado")
        self.assertEqual(updated["description"], "Descripción nueva")
        self.assertNotEqual(updated["version"], with_geometry["version"])
        status, _, still_same_geometry = http_request("GET", path)
        self.assertEqual(still_same_geometry["geometry_revision"], geometry["geometry_revision"])
        status, _, cleared = http_request("PATCH", project_path, {"description": None}, {"If-Match": headers["ETag"]})
        self.assertEqual(status, 200, cleared)
        self.assertIsNone(cleared["description"])
        status, _, stale = http_request("PATCH", project_path, {"name": "Stale"}, {"If-Match": self.project_etag})
        self.assertEqual(status, 412, stale)

        current_version = cleared["version"]
        def rename_project(name: str) -> int:
            return http_request("PATCH", project_path, {"name": name}, {"If-Match": f'"{current_version}"'})[0]
        with ThreadPoolExecutor(max_workers=2) as workers:
            statuses = list(workers.map(rename_project, ("Concurrent project A", "Concurrent project B")))
        self.assertCountEqual(statuses, [200, 412])

    def test_empty_project_delete_and_geometry_rejection(self) -> None:
        project_path = f"/api/projects/{self.project['id']}"
        status, _, missing_precondition = http_request("DELETE", project_path)
        self.assertEqual(status, 428, missing_precondition)
        status, _, stale_precondition = http_request("DELETE", project_path, headers={"If-Match": '"' + "x" * 64 + '"'})
        self.assertEqual(status, 412, stale_precondition)

        path, _, _ = self.create_geometry("kept while rejecting project delete", {"type": "Point", "coordinates": [1, 2]})
        status, _, blocked = http_request("DELETE", project_path, headers={"If-Match": self.project_etag})
        self.assertEqual(status, 409, blocked)
        self.assertIn("geographic item", blocked["detail"])
        status, _, still_present = http_request("GET", project_path)
        self.assertEqual(status, 200)
        self.assertEqual(still_present["geometry_count"], 1)
        status, _, still_geometry = http_request("GET", path)
        self.assertEqual(status, 200, still_geometry)

        status, headers, _ = http_request("DELETE", path, headers={"If-Match": http_request("GET", path)[1]["ETag"]})
        self.assertEqual(status, 204)
        status, _, empty_again = http_request("GET", project_path)
        self.assertEqual(empty_again["geometry_count"], 0)
        status, _, _ = http_request("DELETE", project_path, headers={"If-Match": f'"{empty_again["version"]}"'})
        self.assertEqual(status, 204)
        status, _, missing = http_request("GET", project_path)
        self.assertEqual(status, 404, missing)

    def test_concurrent_project_delete_and_geometry_insert_preserve_foreign_key(self) -> None:
        project_path = f"/api/projects/{self.project['id']}"
        status, headers, current = http_request("GET", project_path)
        project_etag = headers["ETag"]

        def insert_geometry():
            return http_request("POST", f"{project_path}/geometries", {
                "name": "racing insert", "geometry": {"type": "Point", "coordinates": [2, 3]},
            })

        def delete_project():
            return http_request("DELETE", project_path, headers={"If-Match": project_etag})[0]

        with ThreadPoolExecutor(max_workers=2) as workers:
            insert = workers.submit(insert_geometry)
            deletion = workers.submit(delete_project)
            insert_status, _, inserted = insert.result()
            delete_status = deletion.result()

        if insert_status == 201:
            self.geometries.append((f"{project_path}/geometries/{inserted['id']}", inserted["id"]))

        self.assertIn(insert_status, (201, 404))
        self.assertIn(delete_status, (204, 409))
        self.assertFalse(insert_status == 201 and delete_status == 204)
        project_status, _, _ = http_request("GET", project_path)
        if delete_status == 204:
            self.assertEqual(project_status, 404)
        else:
            self.assertEqual(project_status, 200)
            status, _, page = http_request("GET", f"{project_path}/geometries")
            self.assertEqual(status, 200)
            self.assertEqual(len(page["items"]), 1)


if __name__ == "__main__":
    unittest.main()
