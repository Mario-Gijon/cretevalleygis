"""Stable content identity and provenance checks for persistent terrain results."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
import unittest
from uuid import UUID

import psycopg
from fastapi import HTTPException

from app.analysis_persistence import (
    ProvenanceUnavailable,
    _database_error,
    _snapshot_summary,
    _job_snapshot,
    analysis_content_fingerprint,
    build_provenance,
    geometry_sha256,
)


class AnalysisPersistenceUnitTests(unittest.TestCase):
    def fingerprint(self, *, result=None, provenance=None) -> str:
        return analysis_content_fingerprint(
            geometry_id=UUID("11111111-1111-1111-1111-111111111111"),
            geometry_revision=3,
            geometry_fingerprint="a" * 64,
            analysis_type="terrain_zonal",
            analysis_schema_version="terrain-zonal-1.0-Horn-v1",
            analysis_algorithm_version="zonal:1.0;derivatives:Horn-v1;Horn",
            source="Copernicus DEM GLO-30 Public",
            resolution_m=30,
            horizontal_crs="EPSG:32635",
            data_status="partial_data",
            result_payload=result if result is not None else {
                "elevation": {"status": "no_data", "statistics": None, "warnings": ["No valid pixels"]},
                "slope": {"status": "available", "statistics": {"mean": 12.5}},
            },
            provenance=provenance if provenance is not None else {"source_elevation_sha256": "b" * 64},
        )

    def test_content_fingerprint_is_stable_and_excludes_display_job_fields(self) -> None:
        first = self.fingerprint()
        second = self.fingerprint()
        self.assertEqual(first, second)
        self.assertEqual(len(first), 64)
        self.assertEqual(geometry_sha256(b"exact ewkb"), hashlib.sha256(b"exact ewkb").hexdigest())

    def test_content_fingerprint_changes_with_real_statistics_or_provenance(self) -> None:
        base_result = {"elevation": {"mean": None, "warnings": ["No valid data"]}}
        base_provenance = {"source_elevation_sha256": "b" * 64}
        base = self.fingerprint(result=base_result, provenance=base_provenance)
        changed_result = {"elevation": {"mean": 0, "warnings": ["No valid data"]}}
        changed_source = {"source_elevation_sha256": "c" * 64}
        self.assertNotEqual(base, self.fingerprint(result=changed_result, provenance=base_provenance))
        self.assertNotEqual(base, self.fingerprint(result=base_result, provenance=changed_source))

    def test_noncryptographic_file_timestamps_do_not_change_content_identity(self) -> None:
        provenance_a = {
            "raster_artifacts": {
                "slope": {
                    "sha256": "a" * 64,
                    "sha256_verification": "sha256_rechecked_at_persistence",
                    "file_fingerprint": {"kind": "private_path_size_mtime", "size_bytes": 10, "modified_ns": 100},
                }
            }
        }
        provenance_b = {
            "raster_artifacts": {
                "slope": {
                    "sha256": "a" * 64,
                    "sha256_verification": "sha256_rechecked_at_persistence",
                    "file_fingerprint": {"kind": "private_path_size_mtime", "size_bytes": 10, "modified_ns": 200},
                }
            }
        }
        self.assertEqual(self.fingerprint(provenance=provenance_a), self.fingerprint(provenance=provenance_b))

    def test_history_summary_reclassifies_legacy_unknown_coverage_without_mutating_snapshot(self) -> None:
        result_payload = {
            name: {
                "status": "partial_data",
                "quality": {"coverage_state": "unverified", "valid_coverage_percent": None},
            }
            for name in ("elevation", "slope", "aspect")
        }
        row = {
            "id": UUID("11111111-1111-4111-8111-111111111111"),
            "project_id": UUID("22222222-2222-4222-8222-222222222222"),
            "geometry_id": UUID("33333333-3333-4333-8333-333333333333"),
            "geometry_revision": 1,
            "current_geometry_revision": 1,
            "analysis_type": "terrain_zonal",
            "analysis_job_id": "a1b2c3d4e5f60708",
            "area_name_snapshot": "Área histórica",
            "analysis_schema_version": "terrain-zonal-1.2-style-v1",
            "analysis_algorithm_version": "zonal:1.2;derivatives:style-v1;Horn",
            "source": "Synthetic terrain fixture",
            "resolution_m": 30,
            "horizontal_crs": "EPSG:32635",
            "data_status": "partial_data",
            "result_payload": result_payload,
            "result_fingerprint": "f" * 64,
            "calculated_at": datetime.now().astimezone(),
            "created_at": datetime.now().astimezone(),
            "is_latest_for_revision_type": True,
        }

        summary = _snapshot_summary(row)

        self.assertEqual(summary["data_status"], "coverage_unverified")
        self.assertEqual(row["data_status"], "partial_data")
        self.assertTrue(all(item["status"] == "partial_data" for item in result_payload.values()))

    def test_execution_fingerprint_detects_reused_job_id_content_changes(self) -> None:
        import app.main as main

        terrain = SimpleNamespace(result={"derivatives": {
            "source_elevation_sha256": "a" * 64, "version": "Horn-v1", "algorithm": "Horn",
        }})
        job = main.TerrainAnalysisJob(
            analysis_id="0123456789abcdef",
            area_name="fixture",
            geometry={"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]},
            bbox_wgs84=(0, 0, 1, 1), status="completed", completed_at="2026-11-29T00:00:00+00:00",
            result={"schema_version": "1.0", "elevation": {"status": "available"},
                    "slope": {"status": "available"}, "aspect": {"status": "available"}},
            source="Copernicus DEM GLO-30 Public", resolution_m=30, horizontal_crs="EPSG:32635",
            terrain_job_id="terrain-fixture",
            raster_fingerprints={"elevation": {"size_bytes": 12, "modified_ns": 100}},
            persistent_geometry_id="11111111-1111-4111-8111-111111111111",
            persistent_geometry_revision=1,
        )
        with patch.object(main, "copy_terrain_job_for_analysis", return_value=terrain):
            baseline = main.analysis_execution_fingerprint(job)
            changed = main.copy_analysis_job(job)
            changed.analysis_id = "fedcba9876543210"
            self.assertEqual(main.analysis_execution_fingerprint(changed), baseline, "short job IDs are not the execution identity")
            changed.result["elevation"]["minimum"] = -1
            self.assertNotEqual(main.analysis_execution_fingerprint(changed), baseline)

    def test_execution_digest_is_not_part_of_content_deduplication(self) -> None:
        base = {"source_elevation_sha256": "b" * 64, "execution_fingerprint": "a" * 64}
        changed_digest = {**base, "execution_fingerprint": "c" * 64}
        self.assertEqual(self.fingerprint(provenance=base), self.fingerprint(provenance=changed_digest))

    def test_in_progress_and_failed_jobs_cannot_be_persisted(self) -> None:
        import app.main as main

        for state, expected_status in (("calculating_statistics", 409), ("failed", 422)):
            job_id = "1" * 16 if state == "calculating_statistics" else "2" * 16
            job = main.TerrainAnalysisJob(
                analysis_id=job_id,
                area_name="fixture",
                geometry={"type": "Polygon", "coordinates": []},
                bbox_wgs84=(0, 0, 1, 1),
                status=state,
            )
            with patch.object(main, "analysis_jobs", {job_id: job}):
                with self.assertRaises(HTTPException) as raised:
                    _job_snapshot(job_id)
            self.assertEqual(raised.exception.status_code, expected_status)

    def test_database_outage_and_unprepared_schema_are_nonrevealing(self) -> None:
        outage = _database_error(psycopg.OperationalError("private database endpoint"))
        missing_table = _database_error(psycopg.errors.UndefinedTable("private relation name"))
        self.assertEqual(outage.status_code, 503)
        self.assertEqual(outage.detail, "GIS persistence is temporarily unavailable.")
        self.assertEqual(missing_table.status_code, 503)
        self.assertEqual(missing_table.detail, "GIS analysis persistence is not prepared yet.")

    def test_provenance_uses_sha256_and_never_persists_private_paths(self) -> None:
        import app.main as main

        with TemporaryDirectory() as directory:
            root = Path(directory)
            paths = {
                "elevation": root / "elevation.tif",
                "slope": root / "slope-percent.tif",
                "aspect": root / "aspect-degrees.tif",
            }
            paths["elevation"].write_bytes(b"source DEM")
            paths["slope"].write_bytes(b"numeric slopes")
            paths["aspect"].write_bytes(b"numeric aspect")
            derivatives = {
                "version": main.DERIVATIVE_STYLE_VERSION,
                "preparation_version": main.TERRAIN_PREPARATION_VERSION,
                "source_elevation_sha256": hashlib.sha256(paths["elevation"].read_bytes()).hexdigest(),
                "algorithm": "Horn",
            }
            products = {}
            for role in ("slope", "aspect"):
                path = paths[role]
                products[role] = {
                    "file": path.name,
                    "bytes": path.stat().st_size,
                    "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
                }
            (root / "terrain-derivatives.json").write_text(json.dumps({
                "version": derivatives["version"],
                "preparation_version": main.TERRAIN_PREPARATION_VERSION,
                "source_elevation_sha256": derivatives["source_elevation_sha256"],
                "products": products,
            }), encoding="utf-8")
            fingerprints = {
                role: {"size_bytes": path.stat().st_size, "modified_ns": path.stat().st_mtime_ns}
                for role, path in paths.items()
            }
            job = SimpleNamespace(
                raster_paths={role: str(path) for role, path in paths.items()},
                raster_fingerprints=fingerprints,
                source="Copernicus DEM GLO-30 Public",
                resolution_m=30,
                horizontal_crs="EPSG:32635",
                terrain_job_id="1" * 16,
                completed_at="2026-11-29T10:00:00+00:00",
                result={
                    "schema_version": "1.0",
                    "crs": {"horizontal_units": "metre"},
                    "pixel_inclusion": {"method": "pixel_center_inside_polygon"},
                },
            )
            terrain = {
                "derivatives": derivatives,
                "coverage": {
                    "area_name": "Crete",
                    "extent_wgs84": [24.6, 35.1, 24.9, 35.3],
                    "resolution_m": 30,
                    "vertical_datum": "EGM2008",
                    "elevation_min_m": 0,
                    "elevation_max_m": 2450,
                    "nodata": -9999,
                    "processing_version": main.TERRAIN_PREPARATION_VERSION,
                },
                "preparation": {"processing_version": main.TERRAIN_PREPARATION_VERSION},
            }
            provenance = build_provenance(job, terrain)
            encoded = json.dumps(provenance)
            self.assertNotIn(directory, encoded)
            self.assertEqual(provenance["raster_artifacts"]["slope"]["sha256"], products["slope"]["sha256"])
            self.assertEqual(provenance["raster_artifacts"]["elevation"]["sha256"], derivatives["source_elevation_sha256"])
            self.assertEqual(provenance["raster_artifacts"]["elevation"]["sha256_verification"], "sha256_rechecked_at_persistence")
            self.assertIn("private_path_size_mtime", encoded)

            paths["elevation"].write_bytes(b"tampered source DEM")
            with self.assertRaises(ProvenanceUnavailable):
                build_provenance(job, terrain)

            paths["slope"].write_bytes(b"tampered")
            with self.assertRaises(ProvenanceUnavailable):
                build_provenance(job, terrain)


if __name__ == "__main__":
    unittest.main()
