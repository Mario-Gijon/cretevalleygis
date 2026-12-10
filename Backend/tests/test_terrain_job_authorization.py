"""Synthetic-user regressions for private regional terrain job handles."""

from __future__ import annotations

import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi import HTTPException, Request

from app.auth import Principal
import app.main as main


USER_A = "a" * 24
USER_B = "b" * 24
REQUEST = main.TerrainPreparationRequest(
    area_name="Private Basin",
    bbox_wgs84=(24.80, 35.10, 24.90, 35.20),
)


def request_for(user_id: str, method: str = "GET") -> Request:
    request = Request({"type": "http", "method": method, "path": "/api/terrain/jobs", "headers": []})
    request.state.principal = Principal(user_id=user_id, role="user")
    return request


class TerrainJobAuthorizationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory(prefix="gis-private-terrain-jobs-")
        self.region_root = Path(self.temporary.name) / "regions"
        self.old_root = main.REGION_ROOT
        main.REGION_ROOT = self.region_root
        with main.jobs_lock:
            main.jobs.clear()
            main.user_terrain_jobs.clear()
            main.analysis_jobs.clear()
            main.active_job_id = None

    def tearDown(self) -> None:
        with main.jobs_lock:
            main.jobs.clear()
            main.user_terrain_jobs.clear()
            main.analysis_jobs.clear()
            main.active_job_id = None
        main.REGION_ROOT = self.old_root
        self.temporary.cleanup()

    def _complete_preparation(self, job: main.TerrainJob) -> None:
        cache_id = job.cache_id or job.job_id
        folder = main.region_directory(cache_id)
        folder.mkdir(parents=True, exist_ok=True)
        paths = {}
        for key, filename in (
            ("project_file", "terrain.qgs"),
            ("elevation_raster", "elevation.tif"),
            ("hillshade_raster", "hillshade.tif"),
        ):
            path = folder / filename
            path.write_bytes(b"synthetic public terrain cache")
            paths[key] = str(path)
        job.result = {
            "coverage": {
                "area_name": job.area_name,
                "extent_wgs84": list(job.bbox_wgs84),
                "elevation_min_m": 10,
                "elevation_max_m": 20,
                "elevation_style": {"version": main.REGIONAL_ELEVATION_STYLE_VERSION},
                "resolution_m": 30,
                "horizontal_crs": "EPSG:32635",
                "processing_version": main.TERRAIN_PREPARATION_VERSION,
            },
            "storage": paths,
            "cartography": {"layers": {}},
            "preparation": {
                "reused": False,
                "processing_version": main.TERRAIN_PREPARATION_VERSION,
            },
        }
        job.status = "completed"
        job.completed_at = datetime.now(timezone.utc).isoformat()
        main.write_persisted_job(job)
        main.active_job_id = None

    def _complete_derivatives(self, job: main.TerrainJob) -> None:
        folder = main.region_directory(job.cache_id or job.job_id)
        for key, filename in (
            ("slope_raster", "slope.tif"),
            ("aspect_raster", "aspect.tif"),
            ("aspect_display_raster", "aspect-display.tif"),
        ):
            path = folder / filename
            path.write_bytes(b"synthetic public terrain derivative")
            job.result["storage"][key] = str(path)
        job.result["derivatives"] = {
            "algorithm": "Horn",
            "source": "Copernicus DEM GLO-30 Public",
            "version": main.DERIVATIVE_STYLE_VERSION,
            "preparation_version": main.TERRAIN_PREPARATION_VERSION,
        }
        job.derivatives_status = "completed"
        job.derivatives_completed_at = datetime.now(timezone.utc).isoformat()
        main.write_persisted_job(job)
        main.active_job_id = None

    def _create_as(self, owner_id: str, payload: main.TerrainPreparationRequest = REQUEST):
        with patch.object(main.executor, "submit", side_effect=lambda worker, job: worker(job)):
            response = main.create_terrain_job(payload, request_for(owner_id, "POST"))
        return response.status_code, json.loads(response.body)

    def test_other_user_cannot_read_or_change_a_private_job_handle(self) -> None:
        with patch.object(main, "execute_job", side_effect=self._complete_preparation):
            status_code, created = self._create_as(USER_A)
        self.assertEqual(status_code, 202)
        job_id = created["job_id"]
        self.assertEqual(len(job_id), 32)
        self.assertNotIn(REQUEST.area_name, job_id)

        for action in (
            lambda: main.get_terrain_job(job_id, request_for(USER_B)),
            lambda: main.get_terrain_job_result(job_id, request_for(USER_B)),
            lambda: main.create_terrain_derivatives_job(job_id, request_for(USER_B, "POST")),
        ):
            with self.subTest(action=action), self.assertRaises(HTTPException) as denied:
                action()
            self.assertEqual(denied.exception.status_code, 404)

        self.assertEqual(main.get_terrain_job(job_id, request_for(USER_A))["area_name"], REQUEST.area_name)
        result = main.get_terrain_job_result(job_id, request_for(USER_A))
        self.assertEqual(result["result"]["coverage"]["extent_wgs84"], list(REQUEST.bbox_wgs84))

        with patch.object(main, "execute_derivative_job", side_effect=self._complete_derivatives):
            with patch.object(main.executor, "submit", side_effect=lambda worker, job: worker(job)):
                accepted = main.create_terrain_derivatives_job(job_id, request_for(USER_A, "POST"))
        self.assertEqual(accepted.status_code, 202)
        with self.assertRaises(HTTPException) as denied_after_update:
            main.get_terrain_job_result(job_id, request_for(USER_B))
        self.assertEqual(denied_after_update.exception.status_code, 404)

    def test_users_get_private_handles_while_reusing_the_public_terrain_cache(self) -> None:
        with patch.object(main, "execute_job", side_effect=self._complete_preparation):
            _, first = self._create_as(USER_A)

        differently_cased = main.TerrainPreparationRequest(
            area_name="private basin",
            bbox_wgs84=REQUEST.bbox_wgs84,
        )
        status_code, second = self._create_as(USER_B, differently_cased)
        self.assertEqual(status_code, 200)
        self.assertTrue(second["reused"])
        self.assertNotEqual(first["job_id"], second["job_id"])
        self.assertEqual(second["area_name"], "private basin")
        self.assertEqual(second["result"]["coverage"]["area_name"], "private basin")
        self.assertEqual(second["result"]["preparation"]["reused"], True)

        with patch.object(main, "execute_derivative_job", side_effect=self._complete_derivatives):
            with patch.object(main.executor, "submit", side_effect=lambda worker, job: worker(job)):
                main.create_terrain_derivatives_job(first["job_id"], request_for(USER_A, "POST"))

        shared_update = main.get_terrain_job(second["job_id"], request_for(USER_B))
        self.assertEqual(shared_update["area_name"], "private basin")
        self.assertEqual(shared_update["result"]["coverage"]["area_name"], "private basin")
        self.assertEqual(shared_update["result"]["coverage"]["extent_wgs84"], list(REQUEST.bbox_wgs84))
        self.assertEqual(shared_update["derivatives"]["status"], "completed")
        persisted_cache = main.load_persisted_job(main.request_id(REQUEST))
        self.assertIsNotNone(persisted_cache)
        self.assertNotEqual(
            shared_update["derivatives"]["completed_at"],
            persisted_cache.derivatives_completed_at,
        )

        with self.assertRaises(HTTPException) as denied:
            main.get_terrain_job(first["job_id"], request_for(USER_B))
        self.assertEqual(denied.exception.status_code, 404)
        self.assertEqual(main.get_terrain_job(first["job_id"], request_for(USER_A))["job_id"], first["job_id"])

    def test_conflict_does_not_disclose_another_active_job_identifier(self) -> None:
        other_request = main.TerrainPreparationRequest(
            area_name="Other private basin",
            bbox_wgs84=(25.00, 35.10, 25.10, 35.20),
        )
        main.active_job_id = "private-other-user-handle"
        with self.assertRaises(HTTPException) as conflict:
            main.create_terrain_job(other_request, request_for(USER_B, "POST"))
        self.assertEqual(conflict.exception.status_code, 409)
        self.assertNotIn("active_job_id", conflict.exception.detail)
        self.assertNotIn("private-other-user-handle", str(conflict.exception.detail))

    def test_malformed_job_identifiers_cannot_select_filesystem_paths(self) -> None:
        with self.assertRaises(HTTPException) as denied:
            main.get_terrain_job("../../secret", request_for(USER_A))
        self.assertEqual(denied.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
