"""Real Copernicus/API workflow tests. API_TEST_BASE_URL must use a disposable PostGIS DB."""

from __future__ import annotations

import json
import os
from threading import Barrier
import time
import unittest
from urllib.error import HTTPError, URLError
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen
from uuid import uuid4


from http_fixture_session import fixture_headers


BASE_URL = os.environ.get("API_TEST_BASE_URL", "").rstrip("/")
KEEP_FIXTURE_FOR_RESTART_CHECK = os.environ.get("KEEP_ANALYSIS_FIXTURE_FOR_RESTART_CHECK") == "1"


def http_request(method: str, path: str, payload=None, headers=None):
    body = None if payload is None else json.dumps(payload, allow_nan=False).encode("utf-8")
    request_headers = {"Accept": "application/json", **fixture_headers(), **(headers or {})}
    if body is not None:
        request_headers["Content-Type"] = "application/json"
    request = Request(BASE_URL + path, data=body, headers=request_headers, method=method)
    try:
        response = urlopen(request, timeout=15)
    except HTTPError as error:
        response = error
    except URLError as error:
        raise AssertionError("The disposable GIS API server is unreachable") from error
    with response:
        raw = response.read()
        return response.status, response.headers, json.loads(raw) if raw else None


@unittest.skipUnless(BASE_URL, "set API_TEST_BASE_URL to an API instance using a disposable PostGIS DB")
class PersistentTerrainAnalysisIntegrationTests(unittest.TestCase):
    """One bounded real analysis exercises geometry fidelity and revision history."""

    def setUp(self) -> None:
        status, _, self.project = http_request("POST", "/api/projects", {
            "name": f"Persistent analysis integration {uuid4()}",
            "description": "temporary disposable integration fixture",
        })
        self.assertEqual(status, 201, self.project)
        self.geometry = {
            "type": "MultiPolygon",
            "coordinates": [
                [
                    [[24.72, 35.18], [24.735, 35.18], [24.735, 35.195], [24.72, 35.195], [24.72, 35.18]],
                    [[24.725, 35.185], [24.728, 35.185], [24.728, 35.188], [24.725, 35.188], [24.725, 35.185]],
                ],
                [[[24.75, 35.18], [24.765, 35.18], [24.765, 35.195], [24.75, 35.195], [24.75, 35.18]]],
            ],
        }
        status, headers, self.geometry_out = http_request(
            "POST", f"/api/projects/{self.project['id']}/geometries",
            {"name": "Copernicus multipolygon with hole", "geometry": self.geometry},
        )
        self.assertEqual(status, 201, self.geometry_out)
        self.geometry_path = f"/api/projects/{self.project['id']}/geometries/{self.geometry_out['id']}"
        self.geometry_etag = headers["ETag"]
        self.extra_geometries: list[tuple[str, str]] = []

    def tearDown(self) -> None:
        if KEEP_FIXTURE_FOR_RESTART_CHECK:
            return
        for path, _ in self.extra_geometries:
            status, headers, _ = http_request("GET", path)
            if status == 200:
                http_request("DELETE", path, headers={"If-Match": headers["ETag"]})
        status, headers, _ = http_request("GET", self.geometry_path)
        if status == 200:
            http_request("DELETE", self.geometry_path, headers={"If-Match": headers["ETag"]})
        status, headers, _ = http_request("GET", f"/api/projects/{self.project['id']}")
        if status == 200:
            http_request("DELETE", f"/api/projects/{self.project['id']}", headers={"If-Match": headers["ETag"]})

    def start_real_analysis(self) -> tuple[str, dict]:
        project_id = self.project["id"]
        geometry_id = self.geometry_out["id"]
        status, _, started = http_request(
            "POST",
            f"/api/projects/{project_id}/geometries/{geometry_id}/analysis/jobs",
            {"geometry_revision": self.geometry_out["geometry_revision"]},
        )
        self.assertIn(status, (200, 202), started)
        analysis_id = started["analysis_id"]
        deadline = time.monotonic() + 240
        while started["status"] != "completed" and time.monotonic() < deadline:
            time.sleep(1)
            status, _, started = http_request("GET", f"/api/analysis/jobs/{analysis_id}")
            self.assertEqual(status, 200, started)
            if started["status"] == "failed":
                self.fail(f"Real Copernicus analysis failed: {started.get('error')}")
        self.assertEqual(started["status"], "completed", started)
        result_status, _, result = http_request("GET", f"/api/analysis/jobs/{analysis_id}/result")
        self.assertEqual(result_status, 200, result)
        result_status, _, result = http_request("GET", f"/api/analysis/jobs/{analysis_id}/result")
        self.assertEqual(result_status, 200, result)
        self.assertEqual(result["geometry"], self.geometry)
        return analysis_id, result

    def test_concurrent_geometry_edit_cannot_attach_analysis_to_new_revision(self) -> None:
        project_id = self.project["id"]
        status, headers, geometry = http_request(
            "POST", f"/api/projects/{project_id}/geometries",
            {"name": "Copernicus multipolygon with hole", "geometry": self.geometry},
        )
        self.assertEqual(status, 201, geometry)
        path = f"/api/projects/{project_id}/geometries/{geometry['id']}"
        self.extra_geometries.append((path, geometry["id"]))
        start_status, _, started = http_request(
            "POST", f"{path}/analysis/jobs", {"geometry_revision": 1}
        )
        self.assertIn(start_status, (200, 202), started)
        analysis_id = started["analysis_id"]
        deadline = time.monotonic() + 240
        while started["status"] != "completed" and time.monotonic() < deadline:
            time.sleep(1)
            status, _, started = http_request("GET", f"/api/analysis/jobs/{analysis_id}")
            self.assertEqual(status, 200, started)
            if started["status"] == "failed":
                self.fail(f"Real Copernicus analysis failed: {started.get('error')}")
        self.assertEqual(started["status"], "completed", started)

        result_status, _, result = http_request("GET", f"/api/analysis/jobs/{analysis_id}/result")
        self.assertEqual(result_status, 200, result)
        changed = {
            "type": "Polygon",
            "coordinates": [[
                [24.72, 35.18], [24.735, 35.18], [24.735, 35.195], [24.72, 35.195], [24.72, 35.18],
            ]],
        }
        barrier = Barrier(2)

        def save_result():
            barrier.wait(timeout=5)
            return http_request("POST", f"{path}/analyses", {
                "analysis_id": analysis_id,
                "geometry_revision": 1,
                "execution_fingerprint": result["execution_fingerprint"],
            })

        def edit_geometry():
            barrier.wait(timeout=5)
            return http_request("PATCH", path, {"geometry": changed}, {"If-Match": headers["ETag"]})

        with ThreadPoolExecutor(max_workers=2) as workers:
            save_future = workers.submit(save_result)
            edit_future = workers.submit(edit_geometry)
            save_status, _, saved_or_error = save_future.result(timeout=30)
            edit_status, _, edited = edit_future.result(timeout=30)

        self.assertEqual(edit_status, 200, edited)
        self.assertEqual(edited["geometry_revision"], 2)
        self.assertIn(save_status, (201, 412), saved_or_error)
        if save_status == 201:
            detail_status, _, detail = http_request(
                "GET", f"{path}/analyses/{saved_or_error['id']}"
            )
            self.assertEqual(detail_status, 200, detail)
            self.assertEqual(detail["geometry_revision"], 1)
            self.assertFalse(detail["is_current"])

    def test_real_copernicus_persist_idempotence_rename_history_and_delete_policy(self) -> None:
        project_id = self.project["id"]
        geometry_id = self.geometry_out["id"]
        base = f"/api/projects/{project_id}/geometries/{geometry_id}"
        analysis_id, result = self.start_real_analysis()

        stale_execution_status, _, stale_execution = http_request("POST", f"{base}/analyses", {
            "analysis_id": analysis_id,
            "geometry_revision": 1,
            "execution_fingerprint": "0" * 64,
        })
        self.assertEqual(stale_execution_status, 409, stale_execution)

        missing_status, _, _ = http_request("POST", f"{base}/analyses", {
            "analysis_id": "f" * 16,
            "geometry_revision": 1,
            "execution_fingerprint": "a" * 64,
        })
        self.assertEqual(missing_status, 404)
        wrong_project_status, _, _ = http_request("POST", f"/api/projects/{uuid4()}/geometries/{geometry_id}/analyses", {
            "analysis_id": analysis_id,
            "geometry_revision": 1,
            "execution_fingerprint": result["execution_fingerprint"],
        })
        self.assertEqual(wrong_project_status, 404)

        different_geometry = {
            "type": "Polygon",
            "coordinates": [[
                [24.70, 35.16], [24.71, 35.16], [24.71, 35.17], [24.70, 35.17], [24.70, 35.16],
            ]],
        }
        status, _, other = http_request("POST", f"/api/projects/{project_id}/geometries", {
            "name": "Different geometry must not be linked",
            "geometry": different_geometry,
        })
        self.assertEqual(status, 201, other)
        wrong_geometry_status, _, _ = http_request(
            "POST", f"/api/projects/{project_id}/geometries/{other['id']}/analyses",
            {"analysis_id": analysis_id, "geometry_revision": 1, "execution_fingerprint": result["execution_fingerprint"]},
        )
        self.assertEqual(wrong_geometry_status, 409)
        other_path = f"/api/projects/{project_id}/geometries/{other['id']}"
        status, headers, _ = http_request("GET", other_path)
        http_request("DELETE", other_path, headers={"If-Match": headers["ETag"]})

        status, _, saved = http_request("POST", f"{base}/analyses", {
            "analysis_id": analysis_id,
            "geometry_revision": 1,
            "execution_fingerprint": result["execution_fingerprint"],
        })
        self.assertEqual(status, 201, saved)
        self.assertEqual(saved["geometry_snapshot"], self.geometry)
        self.assertEqual(saved["geometry_fingerprint"].__len__(), 64)
        self.assertEqual(saved["result"], result["result"])
        self.assertEqual(saved["data_status"], result["data_status"])
        self.assertEqual(saved["provenance"]["provider"], "Copernicus DEM GLO-30 Public")
        self.assertNotIn("/io/data", json.dumps(saved["provenance"]))
        self.assertEqual(saved["geometry_revision"], 1)
        self.assertTrue(saved["is_current"])

        duplicate_status, _, duplicate = http_request("POST", f"{base}/analyses", {
            "analysis_id": analysis_id,
            "geometry_revision": 1,
            "execution_fingerprint": result["execution_fingerprint"],
        })
        self.assertEqual(duplicate_status, 200, duplicate)
        self.assertEqual(duplicate["id"], saved["id"])
        detail_status, _, detail = http_request("GET", f"{base}/analyses/{saved['id']}")
        self.assertEqual(detail_status, 200, detail)
        self.assertEqual(detail["result"], result["result"])

        list_status, _, listing = http_request("GET", f"{base}/analyses?limit=1&offset=0")
        self.assertEqual(list_status, 200, listing)
        self.assertEqual(len(listing["items"]), 1)
        self.assertTrue(listing["items"][0]["is_current"])
        empty_status, _, current_listing = http_request("GET", f"{base}/analyses?current_only=true&limit=1")
        self.assertEqual(empty_status, 200, current_listing)
        self.assertEqual([item["id"] for item in current_listing["items"]], [saved["id"]])

        model_status, _, model_availability = http_request("GET", f"{base}/analyses/{saved['id']}/model-availability")
        self.assertEqual(model_status, 200, model_availability)
        self.assertEqual(model_availability["source_data_availability"], "available")
        self.assertIn(model_availability["terrain_model_availability"], {"available", "no_valid_data"})
        if model_availability["terrain_model_availability"] == "available":
            terrain_model_status, _, terrain_model = http_request(
                "GET", f"{base}/analyses/{saved['id']}/terrain-model?max_dimension=16&include_derivatives=true"
            )
            self.assertEqual(terrain_model_status, 200, terrain_model)
            self.assertIn(terrain_model["schema_version"], {"1.0", "1.1"})
            self.assertEqual(terrain_model["analysis_id"], analysis_id)
            self.assertEqual(terrain_model["geometry_local_m"]["type"], saved["geometry_snapshot"]["type"])

            # A recycled job id with changed provenance must never satisfy the
            # exact snapshot match used by the persistent model endpoint.
            from app import main
            from app.analysis_persistence import _persistent_model_job_match
            import copy
            from datetime import datetime

            original_job = main.load_persisted_analysis(analysis_id)
            self.assertIsNotNone(original_job)
            changed_job = copy.deepcopy(original_job)
            changed_job.source = "Different source"
            saved_row = dict(saved)
            saved_row["result_payload"] = saved_row.pop("result")
            saved_row["calculated_at"] = datetime.fromisoformat(saved_row["calculated_at"])
            matches, reason = _persistent_model_job_match(saved_row, changed_job, main)
            self.assertFalse(matches)
            self.assertEqual(reason, "analysis_job_content_mismatch")

        status, geometry_headers, renamed = http_request(
            "PATCH", self.geometry_path, {"name": "Renamed without revision change"}, {"If-Match": self.geometry_etag}
        )
        self.assertEqual(status, 200, renamed)
        self.geometry_etag = geometry_headers["ETag"]
        renamed_detail_status, _, renamed_detail = http_request("GET", f"{base}/analyses/{saved['id']}")
        self.assertEqual(renamed_detail_status, 200)
        self.assertTrue(renamed_detail["is_current"])

        edited_geometry = {
            "type": "MultiPolygon",
            "coordinates": [
                [
                    [[24.721, 35.18], [24.736, 35.18], [24.736, 35.195], [24.721, 35.195], [24.721, 35.18]],
                    [[24.725, 35.185], [24.728, 35.185], [24.728, 35.188], [24.725, 35.188], [24.725, 35.185]],
                ],
                [[[24.75, 35.18], [24.765, 35.18], [24.765, 35.195], [24.75, 35.195], [24.75, 35.18]]],
            ],
        }
        status, geometry_headers, edited = http_request(
            "PATCH", self.geometry_path, {"geometry": edited_geometry}, {"If-Match": self.geometry_etag}
        )
        self.assertEqual(status, 200, edited)
        self.assertEqual(edited["geometry_revision"], 2)
        self.geometry_etag = geometry_headers["ETag"]
        historical_status, _, historical = http_request("GET", f"{base}/analyses/{saved['id']}")
        self.assertEqual(historical_status, 200)
        self.assertFalse(historical["is_current"])
        old_status, _, old_page = http_request("GET", f"{base}/analyses?limit=1")
        self.assertEqual(old_status, 200)
        self.assertFalse(old_page["items"][0]["is_current"])
        current_status, _, current_page = http_request("GET", f"{base}/analyses?current_only=true")
        self.assertEqual(current_status, 200)
        self.assertEqual(current_page["items"], [])
        self.assertEqual(current_page["current_geometry_revision"], 2)
        stale_status, _, _ = http_request("POST", f"{base}/analyses", {
            "analysis_id": analysis_id,
            "geometry_revision": 1,
            "execution_fingerprint": result["execution_fingerprint"],
        })
        self.assertEqual(stale_status, 412)
        stale_start_status, _, _ = http_request("POST", f"{base}/analysis/jobs", {"geometry_revision": 1})
        self.assertEqual(stale_start_status, 412)

        if KEEP_FIXTURE_FOR_RESTART_CHECK:
            print("RESTART_FIXTURE=" + json.dumps({
                "project_id": project_id,
                "geometry_id": geometry_id,
                "analysis_uuid": saved["id"],
                "analysis_job_id": analysis_id,
                "geometry_revision": edited["geometry_revision"],
            }), flush=True)
        else:
            status, headers, _ = http_request("DELETE", self.geometry_path, headers={"If-Match": self.geometry_etag})
            self.assertEqual(status, 204)
            get_deleted_status, _, _ = http_request("GET", f"{base}/analyses/{saved['id']}")
            self.assertEqual(get_deleted_status, 404)


if __name__ == "__main__":
    unittest.main()
