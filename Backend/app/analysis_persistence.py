"""PostGIS persistence for immutable, revision-bound terrain analysis results."""

from __future__ import annotations

import asyncio
from datetime import datetime
import hashlib
import json
import logging
import math
from pathlib import Path
import re
from typing import Any
from uuid import UUID

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field
from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from app.auth import current_principal
from app.database import api_connection
from app.ewkb_geojson import geojson_from_ewkb


logger = logging.getLogger("cretevalleygis.analysis-persistence")
router = APIRouter(prefix="/api/projects", tags=["persistent terrain analyses"])
ANALYSIS_TYPE = "terrain_zonal"
ANALYSIS_ID_RE = re.compile(r"^[0-9a-f]{16}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_OFFSET = 2_147_483_647


class GeometryAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    geometry_revision: int = Field(strict=True, gt=0)


class PersistedAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    analysis_id: str = Field(pattern=r"^[0-9a-f]{16}$")
    geometry_revision: int = Field(strict=True, gt=0)
    execution_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$")


def canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def geometry_sha256(ewkb: bytes) -> str:
    return hashlib.sha256(ewkb).hexdigest()


def analysis_content_fingerprint(
    *,
    geometry_id: UUID | str,
    geometry_revision: int,
    geometry_fingerprint: str,
    analysis_type: str,
    analysis_schema_version: str,
    analysis_algorithm_version: str,
    source: str,
    resolution_m: float,
    horizontal_crs: str,
    data_status: str,
    result_payload: dict[str, Any],
    provenance: dict[str, Any],
) -> str:
    """Hash stable analytic content, excluding presentation and file-stat metadata."""
    stable_provenance = dict(provenance)
    # This identifies the in-memory response that authorized a save. It is
    # intentionally not part of analytic-content deduplication.
    stable_provenance.pop("execution_fingerprint", None)
    artifacts = stable_provenance.get("raster_artifacts")
    if isinstance(artifacts, dict):
        stable_provenance["raster_artifacts"] = {
            role: {key: value for key, value in artifact.items() if key != "file_fingerprint"}
            if isinstance(artifact, dict) else artifact
            for role, artifact in artifacts.items()
        }
    content = {
        "geometry_id": str(geometry_id),
        "geometry_revision": geometry_revision,
        "geometry_fingerprint": geometry_fingerprint,
        "analysis_type": analysis_type,
        "analysis_schema_version": analysis_schema_version,
        "analysis_algorithm_version": analysis_algorithm_version,
        "source": source,
        "resolution_m": resolution_m,
        "horizontal_crs": horizontal_crs,
        "data_status": data_status,
        "result_payload": result_payload,
        "provenance": stable_provenance,
    }
    return hashlib.sha256(canonical_json_bytes(content)).hexdigest()


def _runtime():
    # Imported only while handling a request to avoid a router/main import cycle.
    import app.main as main

    return main


def _database_error(error: psycopg.Error) -> HTTPException:
    code = error.sqlstate or ""
    if code in {"3F000", "42P01"}:
        return HTTPException(status_code=503, detail="GIS analysis persistence is not prepared yet.")
    if code.startswith(("08", "57")) or isinstance(error, (psycopg.OperationalError, psycopg.InterfaceError)):
        return HTTPException(status_code=503, detail="GIS persistence is temporarily unavailable.")
    if code == "55P03":
        return HTTPException(status_code=409, detail="The database is busy. Retry the request.")
    logger.error("GIS analysis persistence query failed (SQLSTATE %s, %s)", code or "unknown", type(error).__name__)
    return HTTPException(status_code=500, detail="The GIS analysis persistence request could not be completed.")


async def get_database():
    async with api_connection() as connection:
        yield connection


async def _persisted_geometry(
    connection: AsyncConnection,
    project_id: UUID,
    geometry_id: UUID,
    *,
    lock: bool = False,
) -> dict[str, Any] | None:
    suffix = " FOR UPDATE OF g" if lock else " FOR SHARE OF g"
    cursor = await connection.execute(
        "SELECT g.id, g.project_id, g.name, g.geometry_revision, "
        "public.ST_GeometryType(g.geometry) AS geometry_type, "
        "public.ST_AsEWKB(g.geometry) AS geometry_ewkb "
        "FROM gis.geometries AS g JOIN gis.projects AS p ON p.id = g.project_id "
        "WHERE p.id = %s AND g.id = %s" + suffix,
        (project_id, geometry_id),
    )
    return await cursor.fetchone()


def _geometry_object(row: dict[str, Any]) -> dict[str, Any]:
    return geojson_from_ewkb(row["geometry_ewkb"])


def _job_snapshot(analysis_id: str, *, validate_current: bool = True):
    main = _runtime()
    with main.jobs_lock:
        current = main.analysis_jobs.get(analysis_id)
        snapshot = main.copy_analysis_job(current) if current is not None else None
    if snapshot is None:
        snapshot = main.load_persisted_analysis(analysis_id)
        if snapshot is not None:
            with main.jobs_lock:
                current = main.analysis_jobs.setdefault(analysis_id, snapshot)
                snapshot = main.copy_analysis_job(current)
    if snapshot is None:
        raise HTTPException(status_code=404, detail="Completed terrain analysis job was not found.")
    if snapshot.status != "completed":
        if snapshot.status in {"queued", "checking_data", "preparing_elevation", "generating_derivatives", "calculating_statistics"}:
            raise HTTPException(status_code=409, detail={"code": "analysis_in_progress", "message": "Terrain analysis has not completed."})
        raise HTTPException(status_code=422, detail={"code": "analysis_failed", "message": "Terrain analysis did not complete successfully."})
    if validate_current and not main.analysis_job_data_is_current(snapshot):
        raise HTTPException(status_code=409, detail={"code": "analysis_sources_unavailable", "message": "The analysis source data is no longer available or compatible."})
    return snapshot


def _job_and_terrain_snapshot(analysis_id: str):
    main = _runtime()
    job = _job_snapshot(analysis_id)
    terrain = main.copy_terrain_job_for_analysis(job.terrain_job_id)
    if terrain is None or not isinstance(terrain.result, dict):
        raise HTTPException(status_code=409, detail={"code": "analysis_sources_unavailable", "message": "Terrain preparation metadata is unavailable."})
    return job, terrain


def _hash_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(2 * 1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class ProvenanceUnavailable(Exception):
    """The real preparation manifest cannot support an accurate provenance record."""


def build_provenance(job: Any, terrain_result: dict[str, Any]) -> dict[str, Any]:
    """Capture verified metadata; file paths stay private and out of PostgreSQL/API."""
    main = _runtime()
    derivatives = terrain_result.get("derivatives")
    coverage = terrain_result.get("coverage")
    if not isinstance(derivatives, dict) or not isinstance(coverage, dict):
        raise ProvenanceUnavailable
    source_elevation_sha256 = derivatives.get("source_elevation_sha256")
    if not isinstance(source_elevation_sha256, str) or not SHA256_RE.fullmatch(source_elevation_sha256):
        raise ProvenanceUnavailable
    paths = job.raster_paths or {}
    fingerprints = job.raster_fingerprints or {}
    elevation_path = paths.get("elevation")
    if not isinstance(elevation_path, str):
        raise ProvenanceUnavailable
    manifest_path = Path(elevation_path).parent / "terrain-derivatives.json"
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        raise ProvenanceUnavailable from None
    products = manifest.get("products") if isinstance(manifest, dict) else None
    if (
        not isinstance(products, dict)
        or manifest.get("source_elevation_sha256") != source_elevation_sha256
        or manifest.get("version") != derivatives.get("version")
        or manifest.get("preparation_version") != main.TERRAIN_PREPARATION_VERSION
        or derivatives.get("preparation_version") != main.TERRAIN_PREPARATION_VERSION
        or main.terrain_preparation_version(terrain_result) != main.TERRAIN_PREPARATION_VERSION
    ):
        raise ProvenanceUnavailable

    artifacts: dict[str, Any] = {}
    for role in ("elevation", "slope", "aspect"):
        path_text = paths.get(role)
        fingerprint = fingerprints.get(role)
        if not isinstance(path_text, str) or not isinstance(fingerprint, dict):
            raise ProvenanceUnavailable
        path = Path(path_text)
        try:
            before = path.stat()
        except OSError:
            raise ProvenanceUnavailable from None
        if before.st_size != fingerprint.get("size_bytes") or before.st_mtime_ns != fingerprint.get("modified_ns"):
            raise ProvenanceUnavailable
        if role == "elevation":
            # A save is an explicit, infrequent operation: verify the potentially
            # large source once here, never on detail/list reads.
            try:
                actual_hash = _hash_file(path)
                after = path.stat()
            except OSError:
                raise ProvenanceUnavailable from None
            if (
                actual_hash != source_elevation_sha256
                or before.st_size != after.st_size
                or before.st_mtime_ns != after.st_mtime_ns
            ):
                raise ProvenanceUnavailable
            sha256 = actual_hash
            verification = "sha256_rechecked_at_persistence"
        else:
            product_name = "slope" if role == "slope" else "aspect"
            entry = products.get(product_name)
            if not isinstance(entry, dict) or entry.get("file") != path.name or entry.get("bytes") != before.st_size:
                raise ProvenanceUnavailable
            recorded_hash = entry.get("sha256")
            if not isinstance(recorded_hash, str) or not SHA256_RE.fullmatch(recorded_hash):
                raise ProvenanceUnavailable
            try:
                actual_hash = _hash_file(path)
                after = path.stat()
            except OSError:
                raise ProvenanceUnavailable from None
            if (
                actual_hash != recorded_hash
                or before.st_size != after.st_size
                or before.st_mtime_ns != after.st_mtime_ns
            ):
                raise ProvenanceUnavailable
            sha256 = actual_hash
            verification = "sha256_rechecked_at_persistence"
        artifacts[role] = {
            "sha256": sha256,
            "sha256_verification": verification,
            "file_fingerprint": {
                "kind": "private_path_size_mtime",
                "size_bytes": before.st_size,
                "modified_ns": before.st_mtime_ns,
            },
        }

    result = job.result if isinstance(job.result, dict) else {}
    return {
        "provider": job.source,
        "product": "Copernicus DEM GLO-30 Public",
        "elevation_model": "DSM",
        "source_resolution_m": coverage.get("resolution_m"),
        "processing_resolution_m": job.resolution_m,
        "vertical_reference": coverage.get("vertical_datum"),
        "horizontal_crs": job.horizontal_crs,
        "horizontal_units": result.get("crs", {}).get("horizontal_units"),
        "vertical_units": "m",
        "derivative_algorithm": derivatives.get("algorithm"),
        "terrain_preparation_version": main.terrain_preparation_version(terrain_result),
        "derivative_configuration_version": derivatives.get("version"),
        "derivative_source_elevation_sha256": source_elevation_sha256,
        "zonal_statistics_schema_version": result.get("schema_version"),
        "analysis_configuration_version": _runtime().ANALYSIS_SCHEMA_VERSION,
        "terrain_preparation_job_id": job.terrain_job_id,
        "terrain_coverage": {
            "area_name": coverage.get("area_name"),
            "extent_wgs84": coverage.get("extent_wgs84"),
            "resolution_m": coverage.get("resolution_m"),
            "elevation_min_m": coverage.get("elevation_min_m"),
            "elevation_max_m": coverage.get("elevation_max_m"),
            "nodata": coverage.get("nodata"),
        },
        "pixel_inclusion": (result.get("pixel_inclusion") or {}).get("method"),
        "raster_artifacts": artifacts,
        "reproducibility_limit": "GeoTIFF files remain in the shared file volume and are not archived by this record.",
    }


def _snapshot_summary(row: dict[str, Any]) -> dict[str, Any]:
    main = _runtime()
    return {
        "id": str(row["id"]),
        "project_id": str(row["project_id"]),
        "geometry_id": str(row["geometry_id"]),
        "geometry_revision": row["geometry_revision"],
        "current_geometry_revision": row["current_geometry_revision"],
        "is_current": row["geometry_revision"] == row["current_geometry_revision"],
        "analysis_type": row["analysis_type"],
        "analysis_job_id": row["analysis_job_id"],
        "area_name_snapshot": row["area_name_snapshot"],
        "analysis_schema_version": row["analysis_schema_version"],
        "analysis_algorithm_version": row["analysis_algorithm_version"],
        "source": row["source"],
        "resolution_m": row["resolution_m"],
        "horizontal_crs": row["horizontal_crs"],
        "data_status": main.analysis_data_status(row.get("result_payload")) or row["data_status"],
        "result_fingerprint": row["result_fingerprint"].strip(),
        "calculated_at": row["calculated_at"],
        "created_at": row["created_at"],
        "is_latest_current_for_type": (
            row["geometry_revision"] == row["current_geometry_revision"]
            and row["is_latest_for_revision_type"]
        ),
        "compatible_with_current_analysis": row["analysis_schema_version"] == main.ANALYSIS_SCHEMA_VERSION,
        "detail_url": f"/api/projects/{row['project_id']}/geometries/{row['geometry_id']}/analyses/{row['id']}",
    }


def _detail_response(row: dict[str, Any]) -> dict[str, Any]:
    summary = _snapshot_summary(row)
    summary.update({
        "geometry_fingerprint": row["geometry_fingerprint"].strip(),
        "geometry_snapshot": row["geometry_snapshot"],
        "result": row["result_payload"],
        "provenance": row["provenance"],
        "execution_fingerprint": (
            row["provenance"].get("execution_fingerprint")
            if isinstance(row["provenance"], dict) else None
        ),
        "terrain_model_availability_url": (
            f"/api/projects/{row['project_id']}/geometries/{row['geometry_id']}"
            f"/analyses/{row['id']}/model-availability"
        ),
    })
    return summary


def _persistent_analysis_algorithm_compatible(row: dict[str, Any], main: Any) -> bool:
    schema_version = row["analysis_schema_version"]
    expected_preparation_version = main.SUPPORTED_ANALYSIS_SCHEMA_VERSIONS.get(schema_version)
    if expected_preparation_version is None:
        return False
    provenance = row["provenance"] if isinstance(row["provenance"], dict) else {}
    derivative_version = provenance.get("derivative_configuration_version")
    derivative_algorithm = provenance.get("derivative_algorithm")
    preparation_version = provenance.get("terrain_preparation_version", main.LEGACY_TERRAIN_PREPARATION_VERSION)
    if preparation_version != expected_preparation_version:
        return False
    expected_algorithm_version = (
        f"zonal:{main.SUPPORTED_ANALYSIS_ZONAL_SCHEMA_VERSIONS.get(schema_version, main.ZONAL_STATISTICS_SCHEMA_VERSION)};"
        f"derivatives:{derivative_version};{derivative_algorithm}"
    )
    if expected_preparation_version != main.LEGACY_TERRAIN_PREPARATION_VERSION:
        expected_algorithm_version += f";preparation:{preparation_version}"
    return row["analysis_algorithm_version"] == expected_algorithm_version


def _persistent_model_job_match(row: dict[str, Any], job: Any, main: Any) -> tuple[bool, str | None]:
    """Compare the exact versioned source job with its immutable DB snapshot."""
    expected_preparation_version = main.SUPPORTED_ANALYSIS_SCHEMA_VERSIONS.get(row["analysis_schema_version"])
    if expected_preparation_version is None:
        return False, "analysis_configuration_changed"
    if not _persistent_analysis_algorithm_compatible(row, main):
        return False, "analysis_algorithm_changed"
    provenance = row["provenance"] if isinstance(row["provenance"], dict) else {}
    if (
        job.status != "completed"
        or job.processing_version != expected_preparation_version
        or canonical_json_bytes(job.geometry) != canonical_json_bytes(row["geometry_snapshot"])
        or job.result != row["result_payload"]
        or job.source != row["source"]
        or job.source != provenance.get("provider")
        or float(job.resolution_m or 0) != float(row["resolution_m"])
        or job.horizontal_crs != row["horizontal_crs"]
        or job.terrain_job_id != provenance.get("terrain_preparation_job_id")
    ):
        return False, "analysis_job_content_mismatch"
    try:
        completed_at = datetime.fromisoformat(job.completed_at)
    except (TypeError, ValueError):
        return False, "analysis_job_timestamp_missing"
    if completed_at != row["calculated_at"]:
        return False, "analysis_job_execution_changed"

    bindings = job.persistent_geometry_bindings or (
        [{"geometry_id": job.persistent_geometry_id, "geometry_revision": job.persistent_geometry_revision}]
        if job.persistent_geometry_id is not None else []
    )
    expected_binding = {"geometry_id": str(row["geometry_id"]), "geometry_revision": row["geometry_revision"]}
    if bindings and expected_binding not in bindings:
        return False, "analysis_job_geometry_binding_mismatch"

    stored_artifacts = provenance.get("raster_artifacts", {})
    live_fingerprints = job.raster_fingerprints or {}
    if not all(
        isinstance(stored_artifacts.get(role), dict)
        and stored_artifacts[role].get("file_fingerprint", {}).get("size_bytes") == live_fingerprints.get(role, {}).get("size_bytes")
        and stored_artifacts[role].get("file_fingerprint", {}).get("modified_ns") == live_fingerprints.get(role, {}).get("modified_ns")
        for role in ("elevation", "slope", "aspect")
    ):
        return False, "analysis_job_raster_fingerprints_mismatch"
    terrain = main.copy_terrain_job_for_analysis(job.terrain_job_id)
    terrain_derivatives = terrain.result.get("derivatives", {}) if terrain and isinstance(terrain.result, dict) else {}
    if terrain_derivatives.get("source_elevation_sha256") != provenance.get("derivative_source_elevation_sha256"):
        return False, "analysis_derivative_source_mismatch"
    if main.terrain_preparation_version(terrain.result if terrain else None) != expected_preparation_version:
        return False, "analysis_preparation_version_mismatch"
    return True, None


@router.post("/{project_id}/geometries/{geometry_id}/analysis/jobs")
async def start_persisted_geometry_analysis(
    project_id: UUID,
    geometry_id: UUID,
    payload: GeometryAnalysisRequest,
    request: Request,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            row = await _persisted_geometry(connection, project_id, geometry_id)
    except psycopg.Error as error:
        raise _database_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Project geometry was not found.")
    if row["geometry_revision"] != payload.geometry_revision:
        raise HTTPException(status_code=412, detail="The geometry revision changed. Fetch the current geometry before analyzing it.")
    if row["geometry_type"] not in {"ST_Polygon", "ST_MultiPolygon"}:
        raise HTTPException(status_code=422, detail="Terrain zonal analysis requires a Polygon or MultiPolygon.")

    main = _runtime()
    try:
        geometry = _geometry_object(row)
    except ValueError as error:
        raise HTTPException(status_code=422, detail="The stored geometry is outside the terrain analysis contract.") from error
    try:
        principal = current_principal(request)
        job, response_status = await asyncio.to_thread(
            main.create_terrain_analysis_job, row["name"], geometry,
            access_scope=f"user:{principal.user_id}", project_id=str(project_id),
        )
    except ValueError as error:
        raise HTTPException(status_code=422, detail="The persisted geometry is outside the terrain analysis contract.") from error
    job = await asyncio.to_thread(
        main.bind_analysis_job_to_persistent_geometry,
        job.analysis_id,
        str(geometry_id),
        row["geometry_revision"],
    )
    response.status_code = response_status
    result = main.analysis_status_response(job)
    result.update({
        "project_id": str(project_id),
        "geometry_id": str(geometry_id),
        "geometry_revision": row["geometry_revision"],
        "canonical_geometry": geometry,
        "persistence_url": f"/api/projects/{project_id}/geometries/{geometry_id}/analyses",
    })
    return result


@router.post("/{project_id}/geometries/{geometry_id}/analyses")
async def persist_geometry_analysis(
    project_id: UUID,
    geometry_id: UUID,
    payload: PersistedAnalysisRequest,
    request: Request,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    main = _runtime()
    job, terrain = await asyncio.to_thread(_job_and_terrain_snapshot, payload.analysis_id)
    principal = current_principal(request)
    if job.access_scope != f"user:{principal.user_id}" or job.project_id not in (None, str(project_id)):
        raise HTTPException(status_code=404, detail="Analysis job not found.")
    execution_fingerprint = main.analysis_execution_fingerprint(job)
    if payload.execution_fingerprint != execution_fingerprint:
        raise HTTPException(
            status_code=409,
            detail={"code": "analysis_execution_changed", "message": "The completed analysis content changed after it was received. Fetch the current result before saving."},
        )
    bindings = job.persistent_geometry_bindings or (
        [{"geometry_id": job.persistent_geometry_id, "geometry_revision": job.persistent_geometry_revision}]
        if job.persistent_geometry_id is not None else []
    )
    expected_binding = {"geometry_id": str(geometry_id), "geometry_revision": payload.geometry_revision}
    if not isinstance(job.result, dict) or job.result.get("schema_version") != main.ZONAL_STATISTICS_SCHEMA_VERSION:
        raise HTTPException(status_code=409, detail={"code": "analysis_schema_incompatible", "message": "The completed analysis result is not compatible with the persistent terrain schema."})
    if job.source != main.COPERNICUS_SOURCE or not job.terrain_job_id:
        raise HTTPException(status_code=409, detail={"code": "analysis_provenance_incomplete", "message": "The analysis has no supported terrain provenance."})
    if job.geometry.get("type") not in {"Polygon", "MultiPolygon"}:
        raise HTTPException(status_code=422, detail="Terrain zonal analysis requires a Polygon or MultiPolygon.")
    try:
        provenance = await asyncio.to_thread(build_provenance, job, terrain.result)
        provenance["execution_fingerprint"] = execution_fingerprint
    except ProvenanceUnavailable as error:
        raise HTTPException(status_code=409, detail={"code": "analysis_sources_unavailable", "message": "The verified terrain source manifest or raster artifacts are unavailable."}) from error
    except (TypeError, ValueError, OSError) as error:
        raise HTTPException(status_code=409, detail={"code": "analysis_provenance_invalid", "message": "The terrain provenance could not be verified."}) from error

    if not isinstance(job.completed_at, str):
        raise HTTPException(status_code=409, detail={"code": "analysis_timestamp_missing", "message": "The completed analysis has no calculation timestamp."})
    try:
        calculated_at = datetime.fromisoformat(job.completed_at)
        if calculated_at.tzinfo is None:
            raise ValueError("timestamp must include timezone")
    except ValueError as error:
        raise HTTPException(status_code=409, detail={"code": "analysis_timestamp_invalid", "message": "The completed analysis timestamp is invalid."}) from error

    try:
        async with connection.transaction():
            row = await _persisted_geometry(connection, project_id, geometry_id, lock=True)
            if row is None:
                raise HTTPException(status_code=404, detail="Project geometry was not found.")
            if row["geometry_revision"] != payload.geometry_revision:
                raise HTTPException(status_code=412, detail="The geometry revision changed before the analysis could be saved.")
            if row["geometry_type"] not in {"ST_Polygon", "ST_MultiPolygon"}:
                raise HTTPException(status_code=422, detail="Terrain zonal analysis requires a Polygon or MultiPolygon.")

            snapshot_geometry = _geometry_object(row)
            # Rebuild EWKB from the exact binary64 coordinates used by the job.
            # The decoder preserves every stored double; fixed decimal-place
            # GeoJSON formatting can round small WGS84 coordinates.
            ewkb_cursor = await connection.execute(
                "SELECT public.ST_AsEWKB(public.ST_SetSRID(public.ST_GeomFromGeoJSON(%s), 4326)) AS ewkb",
                (canonical_json_bytes(job.geometry).decode("utf-8"),),
            )
            job_ewkb = (await ewkb_cursor.fetchone())["ewkb"]
            if bytes(job_ewkb) != bytes(row["geometry_ewkb"]):
                raise HTTPException(status_code=409, detail="The exact coordinate structure does not match the stored geometry revision.")
            if bindings and expected_binding not in bindings:
                raise HTTPException(status_code=409, detail={"code": "analysis_geometry_binding_mismatch", "message": "The analysis job was started for another persisted geometry revision."})

            fingerprint = geometry_sha256(bytes(row["geometry_ewkb"]))
            data_status = main.analysis_data_status(job.result)
            if data_status not in {"available", "partial_data", "coverage_unverified", "no_valid_data"}:
                raise HTTPException(status_code=409, detail={"code": "analysis_result_invalid", "message": "The completed analysis has no valid data status."})
            resolution = float(job.resolution_m or 0)
            if not math.isfinite(resolution) or resolution <= 0 or not job.horizontal_crs:
                raise HTTPException(status_code=409, detail={"code": "analysis_metadata_invalid", "message": "The completed analysis metadata is incomplete."})

            algorithm_version = (
                f"zonal:{main.ZONAL_STATISTICS_SCHEMA_VERSION};"
                f"derivatives:{provenance.get('derivative_configuration_version')};"
                f"{provenance.get('derivative_algorithm')};"
                f"preparation:{provenance.get('terrain_preparation_version')}"
            )
            content_fingerprint = analysis_content_fingerprint(
                geometry_id=geometry_id,
                geometry_revision=payload.geometry_revision,
                geometry_fingerprint=fingerprint,
                analysis_type=ANALYSIS_TYPE,
                analysis_schema_version=main.ANALYSIS_SCHEMA_VERSION,
                analysis_algorithm_version=algorithm_version,
                source=job.source,
                resolution_m=resolution,
                horizontal_crs=job.horizontal_crs,
                data_status=data_status,
                result_payload=job.result,
                provenance=provenance,
            )
            columns = (
                "id, project_id, geometry_id, geometry_revision, current_geometry_revision, "
                "analysis_type, analysis_job_id, area_name_snapshot, analysis_schema_version, "
                "analysis_algorithm_version, source, resolution_m, horizontal_crs, data_status, "
                "geometry_fingerprint, geometry_snapshot, result_fingerprint, result_payload, "
                "provenance, calculated_at, created_at, is_latest_for_revision_type"
            )
            insert = await connection.execute(
                "INSERT INTO gis.geometry_analyses (geometry_id, geometry_revision, analysis_type, "
                "analysis_job_id, area_name_snapshot, geometry_snapshot, geometry_fingerprint, "
                "analysis_schema_version, analysis_algorithm_version, source, resolution_m, horizontal_crs, "
                "data_status, result_payload, provenance, result_fingerprint, calculated_at) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s) "
                "ON CONFLICT (geometry_id, geometry_revision, analysis_type, result_fingerprint) DO NOTHING "
                "RETURNING id",
                (
                    geometry_id, payload.geometry_revision, ANALYSIS_TYPE, job.analysis_id,
                    job.area_name[:120], Jsonb(snapshot_geometry), fingerprint,
                    main.ANALYSIS_SCHEMA_VERSION, algorithm_version, job.source, resolution,
                    job.horizontal_crs, data_status, Jsonb(job.result), Jsonb(provenance),
                    content_fingerprint, calculated_at,
                ),
            )
            inserted = await insert.fetchone()
            if inserted is None:
                cursor = await connection.execute(
                    "SELECT id FROM gis.geometry_analyses WHERE geometry_id = %s AND geometry_revision = %s "
                    "AND analysis_type = %s AND result_fingerprint = %s",
                    (geometry_id, payload.geometry_revision, ANALYSIS_TYPE, content_fingerprint),
                )
                inserted = await cursor.fetchone()
            if inserted is None:
                raise HTTPException(status_code=409, detail="The analysis result changed while it was being saved. Retry with the current completed job.")
            detail_cursor = await connection.execute(
                "SELECT a.id, p.id AS project_id, a.geometry_id, a.geometry_revision, "
                "g.geometry_revision AS current_geometry_revision, a.analysis_type, a.analysis_job_id, "
                "a.area_name_snapshot, a.analysis_schema_version, a.analysis_algorithm_version, a.source, "
                "a.resolution_m, a.horizontal_crs, a.data_status, a.geometry_fingerprint, "
                "a.geometry_snapshot, a.result_fingerprint, a.result_payload, a.provenance, "
                "a.calculated_at, a.created_at, NOT EXISTS (SELECT 1 FROM gis.geometry_analyses newer "
                "WHERE newer.geometry_id = a.geometry_id AND newer.geometry_revision = a.geometry_revision "
                "AND newer.analysis_type = a.analysis_type AND (newer.calculated_at, newer.created_at, newer.id) "
                "> (a.calculated_at, a.created_at, a.id)) AS is_latest_for_revision_type "
                "FROM gis.geometry_analyses AS a JOIN gis.geometries AS g ON g.id = a.geometry_id "
                "JOIN gis.projects AS p ON p.id = g.project_id WHERE a.id = %s",
                (inserted["id"],),
            )
            saved_row = await detail_cursor.fetchone()
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_error(error) from error

    response.status_code = status.HTTP_201_CREATED if insert.rowcount else status.HTTP_200_OK
    detail = _detail_response(saved_row)
    # A content-identical earlier row may be returned by the unique constraint.
    # Its analytic content fingerprint proves this same stable execution digest.
    detail["execution_fingerprint"] = execution_fingerprint
    return detail


@router.get("/{project_id}/geometries/{geometry_id}/analyses")
async def list_geometry_analyses(
    project_id: UUID,
    geometry_id: UUID,
    limit: int = Query(default=20, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=MAX_OFFSET),
    current_only: bool = Query(default=False),
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            geometry_cursor = await connection.execute(
                "SELECT geometry_revision FROM gis.geometries WHERE id = %s AND project_id = %s",
                (geometry_id, project_id),
            )
            geometry_row = await geometry_cursor.fetchone()
            if geometry_row is None:
                raise HTTPException(status_code=404, detail="Project geometry was not found.")
            cursor = await connection.execute(
                "SELECT a.id, p.id AS project_id, a.geometry_id, a.geometry_revision, "
                "g.geometry_revision AS current_geometry_revision, a.analysis_type, a.analysis_job_id, "
                "a.area_name_snapshot, a.analysis_schema_version, a.analysis_algorithm_version, a.source, "
                "a.resolution_m, a.horizontal_crs, a.data_status, a.result_payload, a.result_fingerprint, a.calculated_at, "
                "a.created_at, row_number() OVER (PARTITION BY a.geometry_revision, a.analysis_type "
                "ORDER BY a.calculated_at DESC, a.created_at DESC, a.id DESC) = 1 AS is_latest_for_revision_type "
                "FROM gis.geometry_analyses AS a JOIN gis.geometries AS g ON g.id = a.geometry_id "
                "JOIN gis.projects AS p ON p.id = g.project_id WHERE p.id = %s AND g.id = %s "
                "AND (%s = false OR a.geometry_revision = g.geometry_revision) "
                "ORDER BY a.calculated_at DESC, a.created_at DESC, a.id DESC LIMIT %s OFFSET %s",
                (project_id, geometry_id, current_only, limit + 1, offset),
            )
            rows = await cursor.fetchall()
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_error(error) from error
    has_more = len(rows) > limit
    items = rows[:limit]
    return {
        "items": [_snapshot_summary(row) for row in items],
        "limit": limit,
        "offset": offset,
        "has_more": has_more,
        "next_offset": offset + limit if has_more else None,
        "current_geometry_revision": geometry_row["geometry_revision"],
        "latest_policy": "Newest calculated_at, then created_at, then UUID descending within each geometry revision and analysis type.",
    }


@router.get("/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}")
async def get_geometry_analysis(
    project_id: UUID,
    geometry_id: UUID,
    analysis_uuid: UUID,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            cursor = await connection.execute(
                "SELECT a.id, p.id AS project_id, a.geometry_id, a.geometry_revision, "
                "g.geometry_revision AS current_geometry_revision, a.analysis_type, a.analysis_job_id, "
                "a.area_name_snapshot, a.analysis_schema_version, a.analysis_algorithm_version, a.source, "
                "a.resolution_m, a.horizontal_crs, a.data_status, a.geometry_fingerprint, "
                "a.geometry_snapshot, a.result_fingerprint, a.result_payload, a.provenance, "
                "a.calculated_at, a.created_at, NOT EXISTS (SELECT 1 FROM gis.geometry_analyses newer "
                "WHERE newer.geometry_id = a.geometry_id AND newer.geometry_revision = a.geometry_revision "
                "AND newer.analysis_type = a.analysis_type AND (newer.calculated_at, newer.created_at, newer.id) "
                "> (a.calculated_at, a.created_at, a.id)) AS is_latest_for_revision_type "
                "FROM gis.geometry_analyses AS a JOIN gis.geometries AS g ON g.id = a.geometry_id "
                "JOIN gis.projects AS p ON p.id = g.project_id "
                "WHERE p.id = %s AND g.id = %s AND a.id = %s",
                (project_id, geometry_id, analysis_uuid),
            )
            row = await cursor.fetchone()
    except psycopg.Error as error:
        raise _database_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Persistent geometry analysis was not found.")
    return _detail_response(row)


@router.get("/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}/model-availability")
async def get_persisted_analysis_model_availability(
    project_id: UUID,
    geometry_id: UUID,
    analysis_uuid: UUID,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            cursor = await connection.execute(
                "SELECT a.id, a.geometry_revision, g.geometry_revision AS current_geometry_revision, "
                "a.geometry_id, a.analysis_job_id, a.analysis_schema_version, a.analysis_algorithm_version, "
                "a.geometry_snapshot, a.provenance, a.data_status, a.result_payload, a.source, a.resolution_m, "
                "a.horizontal_crs, a.calculated_at FROM gis.geometry_analyses AS a "
                "JOIN gis.geometries AS g ON g.id = a.geometry_id "
                "JOIN gis.projects AS p ON p.id = g.project_id "
                "WHERE p.id = %s AND g.id = %s AND a.id = %s",
                (project_id, geometry_id, analysis_uuid),
            )
            row = await cursor.fetchone()
    except psycopg.Error as error:
        raise _database_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Persistent geometry analysis was not found.")

    main = _runtime()
    geometry_revision_status = "current" if row["geometry_revision"] == row["current_geometry_revision"] else "historical"
    try:
        job = await asyncio.to_thread(_job_snapshot, row["analysis_job_id"], validate_current=False)
        content_matches, mismatch_reason = await asyncio.to_thread(_persistent_model_job_match, row, job, main)
        source_current = content_matches and await asyncio.to_thread(main.analysis_job_source_files_available, job)
    except HTTPException:
        job = None
        content_matches = False
        mismatch_reason = "analysis_job_or_source_files_unavailable"
        source_current = False

    if job is None:
        source_status = "unavailable"
        model_status = "unavailable"
        compatibility = "compatible" if _persistent_analysis_algorithm_compatible(row, main) else "incompatible"
        reason = mismatch_reason
    else:
        analysis_compatible = (
            _persistent_analysis_algorithm_compatible(row, main)
            and mismatch_reason not in {
                "analysis_algorithm_changed",
                "analysis_configuration_changed",
                "analysis_preparation_version_mismatch",
            }
        )
        compatibility = "compatible" if analysis_compatible else "incompatible"
        source_status = "available" if source_current else "unavailable" if content_matches else "incompatible"
        model_status = "available" if source_current and analysis_compatible and row["data_status"] != "no_valid_data" else (
            "no_valid_data" if source_current and analysis_compatible else "incompatible" if not analysis_compatible else "unavailable"
        )
        reason = None if source_current and analysis_compatible else mismatch_reason or "analysis_configuration_changed"

    return {
        "persistent_analysis_id": str(analysis_uuid),
        "geometry_revision_status": geometry_revision_status,
        "geometry_revision": row["geometry_revision"],
        "current_geometry_revision": row["current_geometry_revision"],
        "analysis_compatibility": compatibility,
        "source_data_availability": source_status,
        "terrain_model_availability": model_status,
        "reason": reason,
        "check_performed_at": datetime.now().astimezone().isoformat(),
        "note": "This reports availability only; no files are downloaded and this endpoint does not generate a model.",
    }


@router.get("/{project_id}/geometries/{geometry_id}/analyses/{analysis_uuid}/terrain-model")
async def get_persisted_analysis_terrain_model(
    project_id: UUID,
    geometry_id: UUID,
    analysis_uuid: UUID,
    max_dimension: int = Query(default=128, ge=16, le=256),
    include_derivatives: bool = Query(default=True),
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    """Extract only from the exact result snapshot, under the shared terrain reservation."""
    try:
        async with connection.transaction():
            cursor = await connection.execute(
                "SELECT a.id, p.id AS project_id, a.geometry_id, a.geometry_revision, "
                "g.geometry_revision AS current_geometry_revision, "
                "a.analysis_job_id, a.analysis_schema_version, a.analysis_algorithm_version, a.geometry_snapshot, "
                "a.provenance, a.data_status, a.result_payload, a.source, a.resolution_m, a.horizontal_crs, "
                "a.calculated_at, a.result_fingerprint FROM gis.geometry_analyses AS a "
                "JOIN gis.geometries AS g ON g.id = a.geometry_id JOIN gis.projects AS p ON p.id = g.project_id "
                "WHERE p.id = %s AND g.id = %s AND a.id = %s",
                (project_id, geometry_id, analysis_uuid),
            )
            row = await cursor.fetchone()
    except psycopg.Error as error:
        raise _database_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Persistent geometry analysis was not found.")
    if row["data_status"] == "no_valid_data":
        raise HTTPException(status_code=409, detail={"code": "persistent_analysis_no_valid_data", "message": "This persisted result has no valid terrain samples for a 3D model."})

    main = _runtime()
    try:
        job = await asyncio.to_thread(_job_snapshot, row["analysis_job_id"], validate_current=False)
    except HTTPException as error:
        raise HTTPException(status_code=409, detail={"code": "persistent_model_unavailable", "message": "The source job or its terrain files are no longer available."}) from error
    matches, reason = await asyncio.to_thread(_persistent_model_job_match, row, job, main)
    if not matches:
        code = "analysis_configuration_changed" if reason in {"analysis_configuration_changed", "analysis_algorithm_changed"} else "persistent_model_incompatible"
        raise HTTPException(status_code=409, detail={"code": code, "message": "The current job no longer matches this persisted analysis snapshot."})

    try:
        model = await asyncio.to_thread(
            main.extract_terrain_model_for_analysis,
            job,
            geometry=row["geometry_snapshot"],
            max_dimension=max_dimension,
            include_derivatives=include_derivatives,
            reservation_id=f"persistent-terrain-model:{analysis_uuid}",
        )
    except HTTPException:
        raise

    # A geometry deletion cascades working analyses. Recheck the immutable row
    # after extraction so a removed result is never returned by this route.
    try:
        async with connection.transaction():
            verify_cursor = await connection.execute(
                "SELECT 1 FROM gis.geometry_analyses AS a "
                "JOIN gis.geometries AS g ON g.id = a.geometry_id "
                "JOIN gis.projects AS p ON p.id = g.project_id "
                "WHERE a.id = %s AND p.id = %s AND g.id = %s AND a.geometry_revision = %s "
                "AND a.result_fingerprint = %s",
                (analysis_uuid, project_id, geometry_id, row["geometry_revision"], row["result_fingerprint"]),
            )
            still_persisted = await verify_cursor.fetchone()
    except psycopg.Error as error:
        raise _database_error(error) from error
    if still_persisted is None:
        raise HTTPException(status_code=404, detail="Persistent geometry analysis is no longer available.")
    return model
