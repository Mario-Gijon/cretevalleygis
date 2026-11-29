"""Concurrency checks for completed analysis manifests and retries."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier
from unittest.mock import patch
import unittest
from uuid import uuid4

from app import main


class AnalysisManifestConcurrencyTests(unittest.TestCase):
    def completed_job(self, analysis_id: str) -> main.TerrainAnalysisJob:
        return main.TerrainAnalysisJob(
            analysis_id=analysis_id,
            area_name="fixture",
            geometry={"type": "Polygon", "coordinates": [[[-3, 37], [-2.99, 37], [-2.99, 37.01], [-3, 37.01], [-3, 37]]]},
            bbox_wgs84=(-3, 37, -2.99, 37.01),
            status="completed",
            result={"schema_version": "fixture", "elevation": {"mean": None}},
            source="fixture",
            resolution_m=30,
            horizontal_crs="EPSG:32630",
            completed_at="2026-11-29T00:00:00+00:00",
            raster_paths={"elevation": "/not-read-by-manifest-writer.tif"},
            raster_fingerprints={},
        )

    def test_concurrent_bindings_keep_all_associations_and_unique_tempfiles(self) -> None:
        analysis_id = "a" * 16
        job = self.completed_job(analysis_id)
        stale_snapshot = main.copy_analysis_job(job)
        with TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(main, "analysis_jobs", {analysis_id: job}), patch.object(
                main, "analysis_persist_path", side_effect=lambda value: root / f"{value}.json"
            ):
                worker_count = 8
                start = Barrier(worker_count + 1)

                def bind(index: int) -> None:
                    start.wait(timeout=5)
                    main.bind_analysis_job_to_persistent_geometry(analysis_id, str(uuid4()), index + 1)

                with ThreadPoolExecutor(max_workers=worker_count) as pool:
                    futures = [pool.submit(bind, index) for index in range(worker_count)]
                    start.wait(timeout=5)
                    for future in futures:
                        future.result(timeout=15)

                # A delayed old caller must serialize the newest in-memory snapshot.
                main.persist_analysis_job(stale_snapshot)
                manifest = json.loads((root / f"{analysis_id}.json").read_text(encoding="utf-8"))
                self.assertEqual(len(manifest["persistent_geometry_bindings"]), worker_count)
                self.assertEqual({binding["geometry_revision"] for binding in manifest["persistent_geometry_bindings"]}, set(range(1, worker_count + 1)))
                self.assertEqual(list(root.glob("*.tmp")), [])

    def test_old_execution_generation_cannot_replace_new_manifest(self) -> None:
        analysis_id = "b" * 16
        older = self.completed_job(analysis_id)
        newer = self.completed_job(analysis_id)
        with TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(main, "analysis_jobs", {analysis_id: newer}), patch.object(
                main, "analysis_persist_path", side_effect=lambda value: root / f"{value}.json"
            ):
                main.persist_analysis_job(older)
                self.assertFalse((root / f"{analysis_id}.json").exists())

    def test_failed_analysis_can_be_retried_with_a_new_job_object(self) -> None:
        geometry = {
            "type": "Polygon",
            "coordinates": [[[-3, 37], [-2.99, 37], [-2.99, 37.01], [-3, 37.01], [-3, 37]]],
        }
        analysis_id = main.analysis_id_for("retry fixture", geometry)
        failed = main.TerrainAnalysisJob(
            analysis_id=analysis_id,
            area_name="retry fixture",
            geometry=geometry,
            bbox_wgs84=(-3, 37, -2.99, 37.01),
            status="failed",
            error={"code": "analysis_failed", "message": "fixture"},
        )
        with patch.object(main, "analysis_jobs", {analysis_id: failed}), patch.object(main, "active_job_id", None), patch.object(main.executor, "submit") as submit:
            retried, response_status = main.create_terrain_analysis_job("retry fixture", geometry)
            self.assertIsNot(retried, failed)
            self.assertEqual(retried.status, "queued")
            self.assertEqual(response_status, 202)
            submit.assert_called_once()
            self.assertEqual(main.active_job_id, f"analysis:{analysis_id}")


if __name__ == "__main__":
    unittest.main()
