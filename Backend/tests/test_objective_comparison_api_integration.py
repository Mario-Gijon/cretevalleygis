"""Bounded live API workflow; API_TEST_BASE_URL must target a disposable DB."""

from __future__ import annotations

import json
import os
import time
import unittest
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4


BASE_URL = os.environ.get("API_TEST_BASE_URL", "").rstrip("/")


def http_request(method: str, path: str, payload=None, headers=None):
    body = None if payload is None else json.dumps(payload, allow_nan=False).encode("utf-8")
    request_headers = {"Accept": "application/json", **(headers or {})}
    if body is not None:
        request_headers["Content-Type"] = "application/json"
    request = Request(BASE_URL + path, data=body, headers=request_headers, method=method)
    try:
        response = urlopen(request, timeout=15)
    except HTTPError as error:
        response = error
    except URLError as error:
        raise AssertionError("The disposable objective-comparison API is unreachable") from error
    with response:
        raw = response.read()
        return response.status, response.headers, json.loads(raw) if raw else None


@unittest.skipUnless(BASE_URL, "set API_TEST_BASE_URL to a GIS API instance using a disposable PostGIS DB")
class ObjectiveComparisonApiIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        status, headers, self.project = http_request("POST", "/api/projects", {
            "name": f"Objective comparison fixture {uuid4()}",
            "description": "temporary disposable objective comparison integration fixture",
        })
        self.assertEqual(status, 201, self.project)
        self.project_etag = headers["ETag"]
        self.geometries: list[tuple[str, str, str]] = []
        self.geometry_a = {
            "type": "Polygon",
            "coordinates": [[
                [24.72, 35.18], [24.735, 35.18], [24.735, 35.195], [24.72, 35.195], [24.72, 35.18],
            ]],
        }
        self.geometry_b = {
            "type": "MultiPolygon",
            "coordinates": [[
                [[24.75, 35.18], [24.765, 35.18], [24.765, 35.195], [24.75, 35.195], [24.75, 35.18]],
            ]],
        }
        self.geometry_a_out = self.create_geometry("Area analizada", self.geometry_a)
        self.geometry_b_out = self.create_geometry("Área pendiente", self.geometry_b)

    def create_geometry(self, name, geometry):
        status, headers, result = http_request("POST", f"/api/projects/{self.project['id']}/geometries", {
            "name": name, "geometry": geometry,
        })
        self.assertEqual(status, 201, result)
        path = f"/api/projects/{self.project['id']}/geometries/{result['id']}"
        self.geometries.append((path, result["id"], headers["ETag"]))
        return result

    def tearDown(self) -> None:
        for path, _, etag in reversed(self.geometries):
            status, headers, _ = http_request("GET", path)
            if status == 200:
                http_request("DELETE", path, headers={"If-Match": headers["ETag"] or etag})
        status, headers, _ = http_request("GET", f"/api/projects/{self.project['id']}")
        if status == 200:
            http_request("DELETE", f"/api/projects/{self.project['id']}", headers={"If-Match": headers["ETag"]})

    def complete_and_persist_analysis(self, geometry: dict) -> dict:
        project_id = self.project["id"]
        geometry_id = geometry["id"]
        path = f"/api/projects/{project_id}/geometries/{geometry_id}"
        status, _, job = http_request("POST", f"{path}/analysis/jobs", {"geometry_revision": geometry["geometry_revision"]})
        self.assertIn(status, (200, 202), job)
        deadline = time.monotonic() + 240
        while job["status"] != "completed" and time.monotonic() < deadline:
            time.sleep(1)
            status, _, job = http_request("GET", f"/api/analysis/jobs/{job['analysis_id']}")
            self.assertEqual(status, 200, job)
        self.assertEqual(job["status"], "completed", job)
        status, _, result = http_request("GET", f"/api/analysis/jobs/{job['analysis_id']}/result")
        self.assertEqual(status, 200, result)
        self.assertRegex(result["execution_fingerprint"], r"^[0-9a-f]{64}$")
        status, _, saved = http_request("POST", f"{path}/analyses", {
            "analysis_id": job["analysis_id"],
            "geometry_revision": geometry["geometry_revision"],
            "execution_fingerprint": result["execution_fingerprint"],
        })
        self.assertEqual(status, 201, saved)
        return saved

    def test_catalog_preview_save_freshness_etag_and_delete_lifecycle(self) -> None:
        saved_analysis_a = self.complete_and_persist_analysis(self.geometry_a_out)
        saved_analysis_b = self.complete_and_persist_analysis(self.geometry_b_out)
        project_id = self.project["id"]
        geometry_a_id = self.geometry_a_out["id"]
        geometry_b_id = self.geometry_b_out["id"]
        criteria = ["geometry-area-ha", "geometry-perimeter-m", "elevation-minimum-m", "slope-up-to-15-percent"]
        payload = {
            "alternatives": [
                {"geometry_id": geometry_a_id, "geometry_revision": 1, "analysis_id": saved_analysis_a["id"]},
                {"geometry_id": geometry_b_id, "geometry_revision": 1, "analysis_id": saved_analysis_b["id"]},
            ],
            "criteria": criteria,
        }

        status, _, catalog = http_request("GET", "/api/objective-criteria")
        self.assertEqual(status, 200)
        self.assertEqual(len(catalog["criteria"]), 21)
        self.assertEqual(len(set(item["id"] for item in catalog["criteria"])), 21)

        comparison_path = f"/api/projects/{project_id}/objective-comparison"
        missing_status, _, _ = http_request("GET", comparison_path)
        self.assertEqual(missing_status, 404)
        invalid_status, _, _ = http_request("POST", f"{comparison_path}/preview", {
            **payload, "criteria": ["unknown-criterion"],
        })
        self.assertEqual(invalid_status, 422)
        duplicate_status, _, _ = http_request("POST", f"{comparison_path}/preview", {
            **payload, "alternatives": [payload["alternatives"][0], payload["alternatives"][0]],
        })
        self.assertEqual(duplicate_status, 422)
        wrong_analysis_status, _, _ = http_request("POST", f"{comparison_path}/preview", {
            **payload,
            "alternatives": [payload["alternatives"][0], {
                "geometry_id": geometry_b_id,
                "geometry_revision": 1,
                "analysis_id": saved_analysis_a["id"],
            }],
        })
        self.assertEqual(wrong_analysis_status, 422)

        preview_status, _, preview = http_request("POST", f"{comparison_path}/preview", payload)
        self.assertEqual(preview_status, 200, preview)
        self.assertEqual([item["geometry_id"] for item in preview["alternatives"]], [geometry_a_id, geometry_b_id])
        analyzed_cells = {cell["criterion_id"]: cell for cell in preview["alternatives"][0]["cells"]}
        second_cells = {cell["criterion_id"]: cell for cell in preview["alternatives"][1]["cells"]}
        self.assertEqual(analyzed_cells["geometry-area-ha"]["status"], "available")
        self.assertNotIn("analysis_uuid", analyzed_cells["geometry-area-ha"]["provenance"])
        self.assertNotIn("source", analyzed_cells["geometry-area-ha"]["provenance"])
        self.assertEqual(analyzed_cells["elevation-minimum-m"]["provenance"]["analysis_uuid"], saved_analysis_a["id"])
        self.assertIn(analyzed_cells["slope-up-to-15-percent"]["status"], {"available", "insufficient_data"})
        self.assertEqual(second_cells["elevation-minimum-m"]["provenance"]["analysis_uuid"], saved_analysis_b["id"])
        self.assertEqual(preview["selection"]["alternatives"][1]["analysis_id"], saved_analysis_b["id"])

        geometry_only = {"alternatives": [
            {"geometry_id": geometry_a_id, "geometry_revision": 1, "analysis_selection": "none"},
            {"geometry_id": geometry_b_id, "geometry_revision": 1, "analysis_selection": "none"},
        ], "criteria": ["geometry-area-ha"]}
        geometry_only_status, _, geometry_only_preview = http_request("POST", f"{comparison_path}/preview", geometry_only)
        self.assertEqual(geometry_only_status, 200, geometry_only_preview)
        self.assertTrue(all(item["analysis_id"] is None for item in geometry_only_preview["selection"]["alternatives"]))
        self.assertEqual(geometry_only_preview["alternatives"][0]["cells"][0]["status"], "available")

        missing_precondition, _, _ = http_request("PUT", comparison_path, payload)
        self.assertEqual(missing_precondition, 428)
        mismatched_preview, _, mismatch_body = http_request(
            "PUT", comparison_path,
            {**payload, "expected_content_fingerprint": "0" * 64},
            {"If-None-Match": "*"},
        )
        self.assertEqual(mismatched_preview, 409, mismatch_body)
        self.assertEqual(mismatch_body["detail"]["code"], "preview_changed")
        self.assertRegex(mismatch_body["detail"]["preview"]["content_fingerprint"], r"^[0-9a-f]{64}$")
        still_missing, _, _ = http_request("GET", comparison_path)
        self.assertEqual(still_missing, 404, "mismatched content rolls back the transaction and writes nothing")
        create_status, create_headers, created = http_request(
            "PUT", comparison_path,
            {**payload, "expected_content_fingerprint": preview["content_fingerprint"]},
            {"If-None-Match": "*"},
        )
        self.assertEqual(create_status, 201, created)
        self.assertEqual(created["content_fingerprint"], preview["content_fingerprint"])
        self.assertEqual(create_headers["ETag"], '"1"')
        self.assertEqual(created["alternatives"], preview["alternatives"])

        read_status, read_headers, recovered = http_request("GET", comparison_path)
        self.assertEqual(read_status, 200, recovered)
        self.assertEqual(read_headers["ETag"], '"1"')
        self.assertEqual(recovered["alternatives"], created["alternatives"])
        self.assertEqual(recovered["validity"]["geometries"][geometry_a_id]["state"], "current")
        self.assertEqual(recovered["validity"]["analyses"][saved_analysis_a["id"]]["state"], "compatible")
        self.assertEqual(recovered["validity"]["analyses"][saved_analysis_b["id"]]["state"], "compatible")

        stale_status, _, _ = http_request("PUT", comparison_path, payload, {"If-Match": '"99"'})
        self.assertEqual(stale_status, 412)
        update_status, update_headers, updated = http_request("PUT", comparison_path, payload, {"If-Match": '"1"'})
        self.assertEqual(update_status, 200, updated)
        self.assertEqual(update_headers["ETag"], '"2"')

        geometry_a_path = f"/api/projects/{project_id}/geometries/{geometry_a_id}"
        status, headers, _ = http_request("PATCH", geometry_a_path, {"name": "Renombrada"}, {"If-Match": self.geometries[0][2]})
        self.assertEqual(status, 200)
        self.geometries[0] = (self.geometries[0][0], geometry_a_id, headers["ETag"])
        _, _, after_rename = http_request("GET", comparison_path)
        self.assertEqual(after_rename["validity"]["geometries"][geometry_a_id]["state"], "current")

        edited = {
            "type": "Polygon",
            "coordinates": [[
                [24.751, 35.18], [24.766, 35.18], [24.766, 35.195], [24.751, 35.195], [24.751, 35.18],
            ]],
        }
        geometry_b_path = f"/api/projects/{project_id}/geometries/{geometry_b_id}"
        status, headers, changed = http_request("PATCH", geometry_b_path, {"geometry": edited}, {"If-Match": self.geometries[1][2]})
        self.assertEqual(status, 200)
        self.assertEqual(changed["geometry_revision"], 2)
        self.geometries[1] = (self.geometries[1][0], geometry_b_id, headers["ETag"])
        _, _, stale = http_request("GET", comparison_path)
        self.assertEqual(stale["alternatives"], created["alternatives"], "GET does not silently recalculate stored values")
        self.assertEqual(stale["validity"]["geometries"][geometry_a_id]["state"], "current")
        self.assertEqual(stale["validity"]["geometries"][geometry_b_id]["state"], "revision_changed")

        refreshed = {
            **payload,
            "alternatives": [payload["alternatives"][0], {"geometry_id": geometry_b_id, "geometry_revision": 2}],
        }
        refresh_status, _, refresh = http_request("PUT", comparison_path, refreshed, {"If-Match": '"2"'})
        self.assertEqual(refresh_status, 200, refresh)
        self.assertIsNone(refresh["alternatives"][1]["analysis_id"])
        self.assertEqual(refresh["alternatives"][1]["cells"][0]["status"], "available")
        self.assertEqual(refresh["alternatives"][1]["cells"][2]["status"], "pending")
        self.assertEqual(refresh["validity"]["state"], "pending")

        status, headers, _ = http_request("DELETE", geometry_b_path, headers={"If-Match": self.geometries[1][2]})
        self.assertEqual(status, 204)
        self.geometries.pop(1)
        _, _, after_delete = http_request("GET", comparison_path)
        self.assertEqual(after_delete["validity"]["geometries"][geometry_b_id]["state"], "missing")


if __name__ == "__main__":
    unittest.main()
