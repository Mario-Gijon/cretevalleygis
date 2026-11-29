"""HTTP integration checks. API_TEST_BASE_URL must target a disposable PostGIS DB."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import os
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4


BASE_URL = os.environ.get("API_TEST_BASE_URL", "").rstrip("/")


def http_request(method: str, path: str, payload=None, headers=None):
    body = None if payload is None else (
        payload if isinstance(payload, bytes) else json.dumps(payload, allow_nan=False).encode("utf-8")
    )
    request_headers = {"Accept": "application/json", **(headers or {})}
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
        status, _, body = http_request(
            "POST",
            "/api/projects",
            {"name": f"API integration {uuid4()}", "description": "temporary disposable test"},
        )
        self.assertEqual(status, 201, body)
        self.project = body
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


if __name__ == "__main__":
    unittest.main()
