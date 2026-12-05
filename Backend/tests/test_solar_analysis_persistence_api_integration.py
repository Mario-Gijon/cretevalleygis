"""Real authenticated solar persistence tests against a disposable PostGIS API."""

from __future__ import annotations

import json
import os
from pathlib import Path
from threading import Barrier
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import uuid4

from http_fixture_session import fixture_headers
from solar_products import PRODUCTS


BASE_URL = os.environ.get("API_TEST_BASE_URL", "").rstrip("/")
KEEP_RESTART_FIXTURE = os.environ.get("KEEP_SOLAR_FIXTURE_FOR_RESTART_CHECK") == "1"
RESTART_FIXTURE_PATH = os.environ.get("SOLAR_RESTART_FIXTURE_PATH", "")


def http_request(method: str, path: str, payload=None, headers=None, *, authenticated: bool = True):
    body = None if payload is None else json.dumps(payload, allow_nan=False, separators=(",", ":")).encode("utf-8")
    request_headers = {"Accept": "application/json"}
    if authenticated:
        request_headers.update(fixture_headers())
    request_headers.update(headers or {})
    if body is not None:
        request_headers["Content-Type"] = "application/json"
    request = Request(BASE_URL + path, data=body, headers=request_headers, method=method)
    try:
        response = urlopen(request, timeout=60)
    except HTTPError as error:
        response = error
    except URLError as error:
        raise AssertionError("The disposable GIS API server is unreachable") from error
    with response:
        raw = response.read()
        return response.status, response.headers, json.loads(raw) if raw else None


def rectangle(west: float, south: float, east: float, north: float) -> dict:
    return {"type": "Polygon", "coordinates": [[
        [west, south], [east, south], [east, north], [west, north], [west, south],
    ]]}


def irradiation_product(source: str, plane: str = "horizontal") -> str:
    for product_id, (archive, raster) in PRODUCTS.items():
        if archive.key == "irradiation" and raster.source == source and raster.plane == plane:
            return product_id
    raise AssertionError(f"missing fixed irradiation product {source}/{plane}")


@unittest.skipUnless(BASE_URL, "set API_TEST_BASE_URL to an API instance using disposable PostGIS")
class SolarAnalysisPersistenceIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        status_code, _, self.project = http_request("POST", "/api/projects", {
            "name": f"Solar persistence integration {uuid4()}",
            "description": "temporary disposable solar persistence fixture",
        })
        self.assertEqual(status_code, 201, self.project)
        self.base_path = f"/api/projects/{self.project['id']}"
        self.geometry_paths: list[str] = []

    def tearDown(self) -> None:
        if KEEP_RESTART_FIXTURE:
            return
        for path in reversed(self.geometry_paths):
            status_code, headers, _ = http_request("GET", path)
            if status_code == 200:
                http_request("DELETE", path, headers={"If-Match": headers["ETag"]})
        status_code, headers, _ = http_request("GET", self.base_path)
        if status_code == 200:
            http_request("DELETE", self.base_path, headers={"If-Match": headers["ETag"]})

    def create_geometry(self, geometry: dict, name: str = "Solar test surface") -> tuple[str, dict]:
        status_code, _, created = http_request(
            "POST", f"{self.base_path}/geometries", {"name": name, "geometry": geometry}
        )
        self.assertEqual(status_code, 201, created)
        path = f"{self.base_path}/geometries/{created['id']}"
        self.geometry_paths.append(path)
        return path, created

    def temporal(self, geometry: dict, product_id: str) -> tuple[dict, str]:
        status_code, headers, result = http_request(
            "POST", "/api/solar/zonal-statistics", {"geometry": geometry, "product_id": product_id}
        )
        self.assertEqual(status_code, 200, result)
        fingerprint = headers.get("X-Solar-Execution-Fingerprint")
        self.assertRegex(fingerprint or "", r"^[0-9a-f]{64}$")
        self.assertEqual(headers.get("Cache-Control"), "no-store")
        return result, fingerprint

    def save(self, path: str, revision: int, product_id: str, execution_fingerprint: str, **extra):
        return http_request("POST", f"{path}/solar-analyses", {
            "geometry_revision": revision,
            "product_id": product_id,
            "execution_fingerprint": execution_fingerprint,
            **extra,
        })

    def test_solar_and_topographic_snapshots_coexist_for_one_geometry(self) -> None:
        product_id = irradiation_product("SARAH3")
        path, created = self.create_geometry(
            rectangle(-3.795, 37.765, -3.785, 37.775), "Solar and terrain"
        )

        temporal_result, execution_fingerprint = self.temporal(created["geometry"], product_id)
        solar_status, _, solar_saved = self.save(
            path, created["geometry_revision"], product_id, execution_fingerprint
        )
        self.assertEqual(solar_status, 201, solar_saved)
        self.assertEqual(solar_saved["result"], temporal_result)

        start_status, _, started = http_request(
            "POST", f"{path}/analysis/jobs", {"geometry_revision": created["geometry_revision"]}
        )
        self.assertIn(start_status, (200, 202), started)
        analysis_id = started["analysis_id"]
        deadline = time.monotonic() + 240
        while started["status"] != "completed" and time.monotonic() < deadline:
            time.sleep(0.25)
            status, _, started = http_request("GET", f"/api/analysis/jobs/{analysis_id}")
            self.assertEqual(status, 200, started)
            if started["status"] == "failed":
                self.fail(f"Real Copernicus analysis failed: {started.get('error')}")
        self.assertEqual(started["status"], "completed", started)

        result_status, _, terrain_result = http_request("GET", f"/api/analysis/jobs/{analysis_id}/result")
        self.assertEqual(result_status, 200, terrain_result)
        terrain_status, _, terrain_saved = http_request("POST", f"{path}/analyses", {
            "analysis_id": analysis_id,
            "geometry_revision": created["geometry_revision"],
            "execution_fingerprint": terrain_result["execution_fingerprint"],
        })
        self.assertEqual(terrain_status, 201, terrain_saved)

        solar_list_status, _, solar_history = http_request(
            "GET", f"{path}/solar-analyses?current_only=true&limit=20"
        )
        terrain_list_status, _, terrain_history = http_request(
            "GET", f"{path}/analyses?current_only=true&limit=20"
        )
        self.assertEqual(solar_list_status, 200, solar_history)
        self.assertEqual(terrain_list_status, 200, terrain_history)
        self.assertEqual([item["id"] for item in solar_history["items"]], [solar_saved["id"]])
        self.assertEqual([item["id"] for item in terrain_history["items"]], [terrain_saved["id"]])

    def test_round_trip_products_idempotence_pagination_and_client_rejection(self) -> None:
        geometry = rectangle(-3.795, 37.765, -3.785, 37.775)
        path, created = self.create_geometry(geometry)
        sarah_id = irradiation_product("SARAH3")
        era5_id = irradiation_product("ERA5")
        result, fingerprint = self.temporal(created["geometry"], sarah_id)
        self.assertIn(result["status"], {"available", "partial_data", "no_data"})

        rejected_status, _, rejected = self.save(
            path, 1, sarah_id, fingerprint, statistics={"weighted_mean": 999999}
        )
        self.assertEqual(rejected_status, 422, rejected)
        malformed_status, _, malformed = self.save(path, 1, sarah_id, "not-a-sha256")
        self.assertEqual(malformed_status, 422, malformed)
        mismatch_status, _, mismatch = self.save(path, 1, sarah_id, "0" * 64)
        self.assertEqual(mismatch_status, 409, mismatch)

        saved_status, _, saved = self.save(path, 1, sarah_id, fingerprint)
        self.assertEqual(saved_status, 201, saved)
        self.assertEqual(saved["geometry_revision"], 1)
        self.assertEqual(saved["geometry_crs"], "EPSG:4326")
        self.assertEqual(saved["geometry_snapshot"], created["geometry"])
        self.assertEqual(saved["geometry_fingerprint"].__len__(), 64)
        self.assertEqual(saved["execution_fingerprint_format"], "solar-execution-v1")
        self.assertEqual(saved["execution_fingerprint"], fingerprint)
        self.assertEqual(saved["result"], result)
        self.assertEqual(saved["data_status"], result["status"])
        self.assertEqual(saved["result"]["source_file_identity"], result["source_file_identity"])
        self.assertNotIn("/io/data", json.dumps(saved))
        self.assertEqual(saved["source_availability"], "installed_verified")

        duplicate_status, _, duplicate = self.save(path, 1, sarah_id, fingerprint)
        self.assertEqual(duplicate_status, 200, duplicate)
        self.assertEqual(duplicate["id"], saved["id"])
        self.assertEqual(duplicate["content_fingerprint"], saved["content_fingerprint"])

        other_result, other_fingerprint = self.temporal(created["geometry"], era5_id)
        other_status, _, other = self.save(path, 1, era5_id, other_fingerprint)
        self.assertEqual(other_status, 201, other)
        self.assertNotEqual(other["id"], saved["id"])
        self.assertEqual(other["result"], other_result)

        list_status, _, listing = http_request("GET", f"{path}/solar-analyses?limit=1&offset=0")
        self.assertEqual(list_status, 200, listing)
        self.assertEqual(len(listing["items"]), 1)
        self.assertTrue(listing["has_more"])
        self.assertTrue(listing["items"][0]["is_current_revision"])
        filtered_status, _, filtered = http_request(
            "GET", f"{path}/solar-analyses?product_id={sarah_id}&current_only=true&limit=10"
        )
        self.assertEqual(filtered_status, 200, filtered)
        self.assertEqual([item["id"] for item in filtered["items"]], [saved["id"]])
        self.assertTrue(filtered["items"][0]["is_latest_for_revision_and_product"])

        # A retired product ID remains a valid bounded history filter and simply returns no rows.
        retired_status, _, retired = http_request(
            "GET", f"{path}/solar-analyses?product_id=pvgis-retired-product-2020&limit=10"
        )
        self.assertEqual(retired_status, 200, retired)
        self.assertEqual(retired["items"], [])

        detail_status, _, detail = http_request("GET", f"{path}/solar-analyses/{saved['id']}")
        self.assertEqual(detail_status, 200, detail)
        self.assertEqual(detail["result"], result)
        self.assertEqual(detail["geometry_snapshot"], created["geometry"])

        unknown_status, _, _ = self.save(path, 1, "solar.unknown", fingerprint)
        self.assertEqual(unknown_status, 404)
        pending_id = next(product_id for product_id, (_, raster) in PRODUCTS.items()
                          if raster.semantic_status != "approved")
        pending_status, _, pending = self.save(path, 1, pending_id, fingerprint)
        self.assertEqual(pending_status, 409, pending)
        wrong_project_status, _, _ = http_request(
            "GET", f"/api/projects/{uuid4()}/geometries/{created['id']}/solar-analyses"
        )
        self.assertEqual(wrong_project_status, 404)

        foreign_project_status, _, foreign_project = http_request("POST", "/api/projects", {
            "name": f"Foreign geometry scope {uuid4()}",
            "description": "temporary second owned project",
        })
        self.assertEqual(foreign_project_status, 201, foreign_project)
        foreign_project_path = f"/api/projects/{foreign_project['id']}"
        foreign_geometry_status, _, foreign_geometry = http_request(
            "POST", f"{foreign_project_path}/geometries", {
                "name": "Geometry in a different project",
                "geometry": rectangle(-3.75, 37.75, -3.74, 37.76),
            },
        )
        self.assertEqual(foreign_geometry_status, 201, foreign_geometry)
        mismatch_scope_status, _, _ = http_request(
            "GET", f"{self.base_path}/geometries/{foreign_geometry['id']}/solar-analyses"
        )
        self.assertEqual(mismatch_scope_status, 404)
        foreign_geometry_path = f"{foreign_project_path}/geometries/{foreign_geometry['id']}"
        _, foreign_geometry_headers, _ = http_request("GET", foreign_geometry_path)
        http_request("DELETE", foreign_geometry_path, headers={"If-Match": foreign_geometry_headers["ETag"]})
        _, foreign_project_headers, _ = http_request("GET", foreign_project_path)
        http_request("DELETE", foreign_project_path, headers={"If-Match": foreign_project_headers["ETag"]})
        unauthorized_status, _, _ = http_request(
            "GET", f"{path}/solar-analyses", authenticated=False
        )
        self.assertEqual(unauthorized_status, 401)
        second_user = os.environ.get("API_TEST_SECOND_USER_ID")
        second_session = os.environ.get("API_TEST_SECOND_SESSION_ID")
        if second_user and second_session:
            from http_fixture_session import fixture_headers

            second_user_status, _, _ = http_request(
                "GET", f"{path}/solar-analyses",
                headers=fixture_headers(
                    subject=second_user,
                    session_id=second_session,
                    auth_version=int(os.environ.get("API_TEST_SECOND_AUTH_VERSION", "0")),
                ),
            )
            self.assertEqual(second_user_status, 404)

        # Two simultaneous identical saves may serialize at the shared raster lock
        # (503) or reach the unique constraint together (one 201, one 200).
        barrier = Barrier(2)

        def concurrent_save():
            barrier.wait(timeout=10)
            return self.save(path, 1, sarah_id, fingerprint)

        with ThreadPoolExecutor(max_workers=2) as workers:
            futures = [workers.submit(concurrent_save) for _ in range(2)]
            concurrent = [future.result(timeout=90) for future in futures]
        self.assertTrue(all(item[0] in {200, 201, 503} for item in concurrent), concurrent)
        retried_status, _, retried = self.save(path, 1, sarah_id, fingerprint)
        self.assertEqual(retried_status, 200, retried)
        all_status, _, all_rows = http_request("GET", f"{path}/solar-analyses?limit=100")
        self.assertEqual(all_status, 200, all_rows)
        self.assertEqual(sum(row["product_id"] == sarah_id for row in all_rows["items"]), 1)
        self.assertEqual(sum(row["product_id"] == era5_id for row in all_rows["items"]), 1)

    def test_revision_history_no_data_partial_and_geo_overlay(self) -> None:
        sarah_id = irradiation_product("SARAH3")
        jaen = rectangle(-3.795, 37.765, -3.785, 37.775)
        path, created = self.create_geometry(jaen, "Revision history")
        first_result, first_fingerprint = self.temporal(created["geometry"], sarah_id)
        first_status, _, first_saved = self.save(path, 1, sarah_id, first_fingerprint)
        self.assertEqual(first_status, 201, first_saved)

        geometry_status, geometry_headers, _ = http_request("GET", path)
        self.assertEqual(geometry_status, 200)
        moved = rectangle(-3.775, 37.765, -3.765, 37.775)
        edit_status, _, edited = http_request("PATCH", path, {"geometry": moved}, {
            "If-Match": geometry_headers["ETag"],
        })
        self.assertEqual(edit_status, 200, edited)
        self.assertEqual(edited["geometry_revision"], 2)
        stale_status, _, stale = self.save(path, 1, sarah_id, first_fingerprint)
        self.assertEqual(stale_status, 412, stale)

        second_result, second_fingerprint = self.temporal(edited["geometry"], sarah_id)
        second_status, _, second_saved = self.save(path, 2, sarah_id, second_fingerprint)
        self.assertEqual(second_status, 201, second_saved)
        self.assertEqual(second_saved["result"], second_result)
        history_status, _, history = http_request("GET", f"{path}/solar-analyses?limit=100")
        self.assertEqual(history_status, 200, history)
        self.assertEqual({row["geometry_revision"] for row in history["items"]}, {1, 2})
        self.assertTrue(any(row["id"] == first_saved["id"] and not row["is_current_revision"] for row in history["items"]))
        current_status, _, current = http_request("GET", f"{path}/solar-analyses?current_only=true")
        self.assertEqual(current_status, 200, current)
        self.assertEqual([row["id"] for row in current["items"]], [second_saved["id"]])
        revision_filter_status, _, revision_filter = http_request(
            "GET", f"{path}/solar-analyses?geometry_revision=1"
        )
        self.assertEqual(revision_filter_status, 200, revision_filter)
        self.assertEqual([row["id"] for row in revision_filter["items"]], [first_saved["id"]])

        # A small rectangle crossing the verified SARAH3 western edge yields
        # partial coverage while keeping the candidate window tightly bounded.
        partial_geometry = rectangle(-65.05, 0.0, -64.95, 0.05)
        partial_path, partial_created = self.create_geometry(partial_geometry, "Partial coverage")
        partial_result, partial_fingerprint = self.temporal(partial_created["geometry"], sarah_id)
        self.assertEqual(partial_result["status"], "partial_data", partial_result)
        partial_save_status, _, partial_saved = self.save(partial_path, 1, sarah_id, partial_fingerprint)
        self.assertEqual(partial_save_status, 201, partial_saved)
        self.assertEqual(partial_saved["data_status"], "partial_data")
        self.assertEqual(partial_saved["result"], partial_result)

        chile_path, chile = self.create_geometry(
            rectangle(-70.665, -33.455, -70.655, -33.445), "No SARAH3 data"
        )
        no_data, no_data_fp = self.temporal(chile["geometry"], sarah_id)
        self.assertEqual(no_data["status"], "no_data")
        no_data_status, _, no_data_saved = self.save(chile_path, 1, sarah_id, no_data_fp)
        self.assertEqual(no_data_status, 201, no_data_saved)
        self.assertEqual(no_data_saved["result"]["statistics"]["weighted_mean"], None)
        self.assertEqual(no_data_saved["data_status"], "no_data")

        first = rectangle(24.76, 35.17, 24.79, 35.20)
        second = rectangle(24.78, 35.18, 24.81, 35.21)
        overlay_status, _, overlay = http_request("POST", "/api/geometry/overlay", {
            "operation": "intersection", "geometry_a": first, "geometry_b": second,
        })
        self.assertEqual(overlay_status, 200, overlay)
        self.assertEqual(overlay["result_status"], "success")
        overlay_path, overlay_created = self.create_geometry(overlay["geometry"], "GEO intersection")
        overlay_result, overlay_fp = self.temporal(overlay_created["geometry"], sarah_id)
        overlay_save_status, _, overlay_saved = self.save(overlay_path, 1, sarah_id, overlay_fp)
        self.assertEqual(overlay_save_status, 201, overlay_saved)
        self.assertEqual(overlay_saved["result"], overlay_result)

    def test_concurrent_geometry_revision_is_never_mislabeled(self) -> None:
        geometry = rectangle(24.795, 35.195, 24.805, 35.205)
        path, created = self.create_geometry(geometry, "Concurrent edit")
        product_id = irradiation_product("ERA5")
        result, fingerprint = self.temporal(created["geometry"], product_id)
        geometry_status, geometry_headers, _ = http_request("GET", path)
        self.assertEqual(geometry_status, 200)
        barrier = Barrier(2)

        def save_request():
            barrier.wait(timeout=10)
            return self.save(path, 1, product_id, fingerprint)

        def edit_request():
            barrier.wait(timeout=10)
            changed = rectangle(24.80, 35.195, 24.81, 35.205)
            return http_request("PATCH", path, {"geometry": changed}, {
                "If-Match": geometry_headers["ETag"],
            })

        with ThreadPoolExecutor(max_workers=2) as workers:
            save_future = workers.submit(save_request)
            edit_future = workers.submit(edit_request)
            save_status, _, saved_or_error = save_future.result(timeout=90)
            edit_status, _, edited = edit_future.result(timeout=30)
        self.assertEqual(edit_status, 200, edited)
        self.assertEqual(edited["geometry_revision"], 2)
        self.assertIn(save_status, {201, 412, 503}, saved_or_error)
        if save_status == 201:
            self.assertEqual(saved_or_error["geometry_revision"], 1)
            self.assertEqual(saved_or_error["result"], result)
            detail_status, _, historical = http_request(
                "GET", f"{path}/solar-analyses/{saved_or_error['id']}"
            )
            self.assertEqual(detail_status, 200, historical)
            self.assertFalse(historical["is_current_revision"])

    def test_persist_one_snapshot_for_backend_restart_replay(self) -> None:
        if not KEEP_RESTART_FIXTURE or not RESTART_FIXTURE_PATH:
            self.skipTest("set KEEP_SOLAR_FIXTURE_FOR_RESTART_CHECK=1 and SOLAR_RESTART_FIXTURE_PATH")
        geometry = rectangle(24.795, 35.195, 24.805, 35.205)
        path, created = self.create_geometry(geometry, "Restart persistence")
        product_id = irradiation_product("ERA5")
        temporal, fingerprint = self.temporal(created["geometry"], product_id)
        save_status, _, saved = self.save(path, 1, product_id, fingerprint)
        self.assertEqual(save_status, 201, saved)
        fixture = {
            "project_id": self.project["id"],
            "geometry_id": created["id"],
            "analysis_id": saved["id"],
            "product_id": product_id,
            "execution_fingerprint": fingerprint,
            "geometry": created["geometry"],
            "result": temporal,
            "path": path,
        }
        output_path = Path(RESTART_FIXTURE_PATH)
        output_path.parent.mkdir(parents=True, exist_ok=True)
        output_path.write_text(json.dumps(fixture, separators=(",", ":")), encoding="utf-8")


@unittest.skipUnless(BASE_URL and RESTART_FIXTURE_PATH, "set API_TEST_BASE_URL and SOLAR_RESTART_FIXTURE_PATH")
class SolarAnalysisRestartReadIntegrationTests(unittest.TestCase):
    def test_snapshot_survives_backend_recreation_without_raster_mount(self) -> None:
        fixture = json.loads(Path(RESTART_FIXTURE_PATH).read_text(encoding="utf-8"))
        status_code, _, detail = http_request(
            "GET", f"{fixture['path']}/solar-analyses/{fixture['analysis_id']}"
        )
        self.assertEqual(status_code, 200, detail)
        self.assertEqual(detail["result"], fixture["result"])
        self.assertEqual(detail["geometry_snapshot"], fixture["geometry"])
        self.assertEqual(detail["geometry_id"], fixture["geometry_id"])
        self.assertEqual(detail["geometry_crs"], "EPSG:4326")
        self.assertEqual(detail["execution_fingerprint_format"], "solar-execution-v1")
        self.assertEqual(detail["source_availability"], "not_installed")
        save_status, _, unavailable = http_request("POST", f"{fixture['path']}/solar-analyses", {
            "geometry_revision": 1,
            "product_id": fixture["product_id"],
            "execution_fingerprint": fixture["execution_fingerprint"],
        })
        self.assertEqual(save_status, 409, unavailable)

        status_code, headers, _ = http_request("GET", fixture["path"])
        if status_code == 200:
            http_request("DELETE", fixture["path"], headers={"If-Match": headers["ETag"]})
        status_code, headers, _ = http_request("GET", f"/api/projects/{fixture['project_id']}")
        if status_code == 200:
            http_request("DELETE", f"/api/projects/{fixture['project_id']}", headers={"If-Match": headers["ETag"]})


if __name__ == "__main__":
    unittest.main()
