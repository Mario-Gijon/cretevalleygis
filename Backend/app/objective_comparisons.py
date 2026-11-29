"""Server-calculated, revision-bound objective comparison workspaces."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any
from uuid import UUID

import psycopg
from fastapi import APIRouter, Depends, Header, HTTPException, Response, status
from pydantic import BaseModel, ConfigDict, Field, StrictStr, model_validator
from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from app.analysis_persistence import _persistent_analysis_algorithm_compatible, canonical_json_bytes, geometry_sha256
from app.database import api_connection
from app.objective_criteria import (
    CRITERION_BY_ID,
    OBJECTIVE_CRITERIA_CATALOG_VERSION,
    analysis_variable,
    criterion_value,
    catalog_response,
)


router = APIRouter(tags=["objective comparisons"])
MAX_ALTERNATIVES = 8
MAX_CRITERIA = 21
MAX_GEOMETRY_BYTES = 512 * 1024
MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
MAX_RESPONSE_BYTES = 6 * 1024 * 1024
ETAG_RE = re.compile(r'^"([1-9][0-9]*)"$')
ANALYTIC_CATEGORIES = {"elevation", "slope", "aspect"}


class ObjectiveAlternative(BaseModel):
    model_config = ConfigDict(extra="forbid")
    geometry_id: UUID
    geometry_revision: int = Field(strict=True, gt=0, le=2_147_483_647)
    analysis_id: UUID | None = None
    # Omitted/null analysis_id retains the 03B.5B.1 auto-select behavior for
    # existing API clients. The GIS UI can explicitly request no analysis.
    analysis_selection: str | None = Field(default=None, pattern=r"^(auto|none)$")

    @model_validator(mode="after")
    def validate_analysis_selection(self) -> "ObjectiveAlternative":
        if self.analysis_id is not None and self.analysis_selection == "none":
            raise ValueError("analysis_id cannot be combined with analysis_selection=none")
        return self


class ObjectiveComparisonRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    alternatives: list[ObjectiveAlternative] = Field(min_length=1, max_length=MAX_ALTERNATIVES)
    criteria: list[StrictStr] = Field(min_length=1, max_length=MAX_CRITERIA)
    # Optional for backward compatibility. New clients provide the content
    # digest of the matrix they reviewed; PUT checks it after recalculation.
    expected_content_fingerprint: str | None = Field(default=None, pattern=r"^[0-9a-f]{64}$")

    @model_validator(mode="after")
    def validate_unique_selections(self) -> "ObjectiveComparisonRequest":
        geometry_ids = [item.geometry_id for item in self.alternatives]
        if len(set(geometry_ids)) != len(geometry_ids):
            raise ValueError("alternative geometry IDs must be unique")
        if len(set(self.criteria)) != len(self.criteria):
            raise ValueError("criterion IDs must be unique")
        unknown = sorted(set(self.criteria) - set(CRITERION_BY_ID))
        if unknown:
            raise ValueError("unknown objective criterion")
        return self


async def get_database():
    async with api_connection() as connection:
        yield connection


def _runtime():
    import app.main as main
    return main


def _database_error(error: psycopg.Error) -> HTTPException:
    code = error.sqlstate or ""
    if code in {"3F000", "42P01"}:
        return HTTPException(status_code=503, detail="Objective comparison persistence is not prepared yet.")
    if code.startswith(("08", "57")) or isinstance(error, (psycopg.OperationalError, psycopg.InterfaceError)):
        return HTTPException(status_code=503, detail="GIS persistence is temporarily unavailable.")
    if code in {"55P03", "57014"}:
        return HTTPException(status_code=409, detail="The database is busy. Retry the request.")
    return HTTPException(status_code=500, detail="The objective comparison request could not be completed.")


def _etag(version: int) -> str:
    return f'"{version}"'


def _fingerprint(payload: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json_bytes(payload)).hexdigest()


def _iso(value: Any) -> str | None:
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value is not None else None)


def _analysis_compatible(row: dict[str, Any], main: Any) -> bool:
    return _persistent_analysis_algorithm_compatible(row, main)


async def _geometries(
    connection: AsyncConnection,
    project_id: UUID,
    selected: list[ObjectiveAlternative],
    *,
    lock: bool,
) -> dict[UUID, dict[str, Any]]:
    ids = [item.geometry_id for item in selected]
    # ORDER BY UUID establishes a stable lock order for concurrent comparisons.
    lock_clause = " FOR SHARE OF g" if lock else ""
    cursor = await connection.execute(
        "SELECT g.id, g.project_id, g.name, g.geometry_revision, "
        "public.ST_GeometryType(g.geometry) AS geometry_type, "
        "public.ST_AsGeoJSON(g.geometry, 17, 0) AS geometry_geojson, "
        "public.ST_AsEWKB(g.geometry) AS geometry_ewkb "
        "FROM gis.geometries AS g WHERE g.project_id = %s AND g.id = ANY(%s) "
        "ORDER BY g.id" + lock_clause,
        (project_id, ids),
    )
    rows = await cursor.fetchall()
    geometries = {row["id"]: row for row in rows}
    if len(geometries) != len(ids):
        raise HTTPException(status_code=422, detail="Every alternative must be a persistent geometry in this project.")
    for item in selected:
        row = geometries[item.geometry_id]
        if row["geometry_type"] not in {"ST_Polygon", "ST_MultiPolygon"}:
            raise HTTPException(status_code=422, detail="Objective alternatives must be Polygon or MultiPolygon geometries.")
        if row["geometry_revision"] != item.geometry_revision:
            raise HTTPException(status_code=412, detail="An alternative geometry revision changed. Refresh the project and retry.")
        geometry = row["geometry_geojson"]
        if isinstance(geometry, str):
            geometry = json.loads(geometry)
        row["geometry_object"] = geometry
        encoded = canonical_json_bytes(geometry)
        if len(encoded) > MAX_GEOMETRY_BYTES:
            raise HTTPException(status_code=413, detail="An alternative geometry exceeds the comparison size limit.")
        row["geometry_snapshot_bytes"] = encoded
        row["geometry_fingerprint"] = geometry_sha256(bytes(row["geometry_ewkb"]))
    if sum(len(row["geometry_snapshot_bytes"]) for row in geometries.values()) > MAX_SNAPSHOT_BYTES:
        raise HTTPException(status_code=413, detail="The selected geometry snapshots exceed the comparison size limit.")
    return geometries


async def _analysis_rows(
    connection: AsyncConnection,
    project_id: UUID,
    selected: list[ObjectiveAlternative],
) -> dict[UUID, list[dict[str, Any]]]:
    geometry_ids = [item.geometry_id for item in selected]
    revisions = [item.geometry_revision for item in selected]
    cursor = await connection.execute(
        "SELECT a.id, a.geometry_id, a.geometry_revision, a.analysis_type, a.analysis_job_id, "
        "a.analysis_schema_version, a.analysis_algorithm_version, a.source, a.resolution_m, "
        "a.horizontal_crs, a.data_status, a.result_payload, a.provenance, a.geometry_fingerprint, "
        "a.result_fingerprint, a.calculated_at, a.created_at "
        "FROM unnest(%s::uuid[], %s::integer[]) AS selected(geometry_id, geometry_revision) "
        "JOIN gis.geometry_analyses AS a ON a.geometry_id = selected.geometry_id "
        "AND a.geometry_revision = selected.geometry_revision "
        "JOIN gis.geometries AS g ON g.id = a.geometry_id WHERE g.project_id = %s "
        "ORDER BY a.geometry_id, a.geometry_revision DESC, a.calculated_at DESC, a.created_at DESC, a.id DESC",
        (geometry_ids, revisions, project_id),
    )
    rows = await cursor.fetchall()
    result: dict[UUID, list[dict[str, Any]]] = {item.geometry_id: [] for item in selected}
    for row in rows:
        result[row["geometry_id"]].append(row)
    return result


def _latest_for_current_revision(
    item: ObjectiveAlternative,
    rows: list[dict[str, Any]],
    explicit_id: UUID | None,
    main: Any,
) -> tuple[dict[str, Any] | None, bool]:
    current = [row for row in rows if row["geometry_revision"] == item.geometry_revision]
    if explicit_id is not None:
        match = next((row for row in current if row["id"] == explicit_id), None)
        if match is None:
            raise HTTPException(status_code=422, detail="The selected analysis does not belong to this geometry revision.")
        if not _analysis_compatible(match, main):
            raise HTTPException(status_code=409, detail={
                "code": "analysis_incompatible",
                "message": "The selected terrain analysis uses an incompatible configuration.",
            })
        return match, False
    for row in current:
        if _analysis_compatible(row, main):
            return row, False
    return (current[0], True) if current else (None, False)


def _quality(variable: dict[str, Any] | None) -> dict[str, Any] | None:
    if not isinstance(variable, dict):
        return None
    quality = variable.get("quality")
    distribution = variable.get("distribution")
    if not isinstance(quality, dict):
        return None
    return {
        "valid_coverage_percent": quality.get("valid_coverage_percent"),
        "valid_pixel_count": quality.get("valid_pixel_count"),
        "included_pixel_count": quality.get("included_pixel_count"),
        "valid_surface_area_m2": quality.get("valid_surface_area_m2"),
        "resolution_m": quality.get("resolution_m"),
        "crs": quality.get("crs"),
        "source": quality.get("source"),
        "denominator_pixel_count": (
            distribution.get("denominator_pixel_count") if isinstance(distribution, dict) else None
        ),
        "warnings": list(variable.get("warnings", [])) if isinstance(variable.get("warnings", []), list) else [],
    }


def _cell(
    item: ObjectiveAlternative,
    criterion_id: str,
    geometry_row: dict[str, Any],
    analysis: dict[str, Any] | None,
    incompatible: bool,
) -> dict[str, Any]:
    criterion = CRITERION_BY_ID[criterion_id]
    analysis_result = analysis["result_payload"] if analysis else None
    value = criterion_value(criterion, geometry_row["geometry_object"], analysis_result)
    dependency = criterion.dependencies[0] if criterion.dependencies else None
    variable = analysis_variable(analysis_result, dependency) if dependency else None

    if dependency is None:
        cell_status = "available" if value is not None else "insufficient_data"
        quality = None
    elif incompatible:
        cell_status = "incompatible"
        value = None
        quality = None
    elif analysis is None:
        cell_status = "incompatible" if incompatible else "pending"
        value = None
        quality = None
    elif analysis["data_status"] == "no_valid_data" or (isinstance(variable, dict) and variable.get("status") == "no_data") or value is None:
        cell_status = "insufficient_data"
        value = None
        quality = _quality(variable)
    else:
        cell_status = "available"
        quality = _quality(variable)

    provenance: dict[str, Any] = {
        "method": criterion.method if dependency is None else "stored-zonal-statistics-and-pixel-counts",
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "criterion_definition_version": criterion.definition_version,
        "geometry_id": str(item.geometry_id),
        "geometry_revision": item.geometry_revision,
        "geometry_fingerprint": geometry_row["geometry_fingerprint"],
        "geometry_type": geometry_row["geometry_object"]["type"],
    }
    if analysis is not None and dependency is not None:
        provenance.update({
            "analysis_uuid": str(analysis["id"]),
            "analysis_job_id": analysis["analysis_job_id"],
            "analysis_result_fingerprint": analysis["result_fingerprint"].strip(),
            "analysis_schema_version": analysis["analysis_schema_version"],
            "analysis_algorithm_version": analysis["analysis_algorithm_version"],
            "source": analysis["source"],
            "resolution_m": analysis["resolution_m"],
            "crs": analysis["horizontal_crs"],
            "data_status": analysis["data_status"],
            "quality": quality,
            "warnings": list(analysis_result.get("warnings", [])) + list(variable.get("warnings", [])) if isinstance(variable, dict) else list(analysis_result.get("warnings", [])),
        })
    return {
        "criterion_id": criterion.id,
        "definition_version": criterion.definition_version,
        "value": value,
        "unit": criterion.unit,
        "status": cell_status,
        "quality": quality,
        "provenance": provenance,
    }


async def _calculate(
    connection: AsyncConnection,
    project_id: UUID,
    payload: ObjectiveComparisonRequest,
    *,
    lock_geometries: bool,
) -> dict[str, Any]:
    geometries = await _geometries(connection, project_id, payload.alternatives, lock=lock_geometries)
    needs_analyses = any(CRITERION_BY_ID[criterion_id].dependencies for criterion_id in payload.criteria)
    analyses_by_geometry = (
        await _analysis_rows(connection, project_id, payload.alternatives)
        if needs_analyses else {item.geometry_id: [] for item in payload.alternatives}
    )
    main = _runtime()
    alternatives: list[dict[str, Any]] = []
    for selected in payload.alternatives:
        row = geometries[selected.geometry_id]
        if selected.analysis_selection == "none" and selected.analysis_id is None:
            analysis, incompatible = None, False
        elif needs_analyses:
            analysis, incompatible = _latest_for_current_revision(
                selected, analyses_by_geometry[selected.geometry_id], selected.analysis_id, main
            )
        else:
            analysis, incompatible = None, False
        alternatives.append({
            "geometry_id": str(selected.geometry_id),
            "geometry_revision": selected.geometry_revision,
            "name": row["name"],
            "geometry_type": row["geometry_object"]["type"],
            "geometry_fingerprint": row["geometry_fingerprint"],
            "geometry_snapshot": row["geometry_object"],
            "analysis_id": str(analysis["id"]) if analysis else None,
            "analysis_result_fingerprint": analysis["result_fingerprint"].strip() if analysis else None,
            "cells": [
                _cell(selected, criterion_id, row, analysis, incompatible)
                for criterion_id in payload.criteria
            ],
        })
    return {
        "schema_version": "objective-comparison-1.0",
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "project_id": str(project_id),
        "selection": {
            "alternatives": [
                {"geometry_id": item["geometry_id"], "geometry_revision": item["geometry_revision"],
                 "analysis_id": item["analysis_id"]}
                for item in alternatives
            ],
            "criteria": list(payload.criteria),
        },
        "alternatives": alternatives,
    }


def _assert_response_size(body: dict[str, Any], maximum_bytes: int = MAX_RESPONSE_BYTES) -> None:
    try:
        length = len(json.dumps(body, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8"))
    except (TypeError, ValueError) as error:
        raise HTTPException(status_code=500, detail="The comparison result is not serializable.") from error
    if length > maximum_bytes:
        raise HTTPException(status_code=413, detail="The comparison response exceeds the size limit.")


def _set_response_headers(response: Response, version: int | None = None) -> None:
    response.headers["Cache-Control"] = "no-store"
    if version is not None:
        response.headers["ETag"] = _etag(version)


@router.get("/api/objective-criteria")
async def get_objective_criteria() -> dict[str, Any]:
    return catalog_response()


@router.post("/api/projects/{project_id}/objective-comparison/preview")
async def preview_objective_comparison(
    project_id: UUID,
    payload: ObjectiveComparisonRequest,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            project = await connection.execute("SELECT id FROM gis.projects WHERE id = %s", (project_id,))
            if await project.fetchone() is None:
                raise HTTPException(status_code=404, detail="Project not found.")
            body = await _calculate(connection, project_id, payload, lock_geometries=False)
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_error(error) from error
    _assert_response_size(body)
    body["content_fingerprint"] = _fingerprint(body)
    _assert_response_size(body)
    _set_response_headers(response)
    return body


@router.put("/api/projects/{project_id}/objective-comparison")
async def save_objective_comparison(
    project_id: UUID,
    payload: ObjectiveComparisonRequest,
    response: Response,
    if_match: str | None = Header(default=None, alias="If-Match"),
    if_none_match: str | None = Header(default=None, alias="If-None-Match"),
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            project_cursor = await connection.execute("SELECT id FROM gis.projects WHERE id = %s FOR UPDATE", (project_id,))
            if await project_cursor.fetchone() is None:
                raise HTTPException(status_code=404, detail="Project not found.")
            current_cursor = await connection.execute(
                "SELECT id, version FROM gis.objective_comparisons WHERE project_id = %s FOR UPDATE", (project_id,)
            )
            current = await current_cursor.fetchone()
            if current is None:
                if if_match is not None:
                    raise HTTPException(status_code=412, detail="No comparison exists for the supplied If-Match version.")
                if if_none_match != "*":
                    raise HTTPException(status_code=428, detail="Create a comparison with If-None-Match: *.")
                next_version = 1
            else:
                if if_none_match is not None:
                    raise HTTPException(status_code=412, detail="A comparison already exists for this project.")
                if if_match is None:
                    raise HTTPException(status_code=428, detail="If-Match with the current comparison ETag is required.")
                match = ETAG_RE.fullmatch(if_match)
                if match is None:
                    raise HTTPException(status_code=400, detail="If-Match must contain the strong comparison ETag.")
                if int(match.group(1)) != current["version"]:
                    raise HTTPException(status_code=412, detail="The comparison changed since it was read.")
                next_version = current["version"] + 1

            document = await _calculate(connection, project_id, payload, lock_geometries=True)
            _assert_response_size(document, MAX_RESPONSE_BYTES - 2 * 1024)
            # Store immutable geometry snapshots in the JSONB work draft so a
            # deleted/revised geometry remains intelligible; analyses stay as
            # UUID/fingerprint references and their full payloads are not copied.
            content_fingerprint = _fingerprint(document)
            if payload.expected_content_fingerprint is not None and payload.expected_content_fingerprint != content_fingerprint:
                raise HTTPException(status_code=409, detail={
                    "code": "preview_changed",
                    "message": "La matriz cambió desde la última previsualización. Revisa los nuevos valores antes de guardarla.",
                    "preview": {**document, "content_fingerprint": content_fingerprint},
                })
            if current is None:
                cursor = await connection.execute(
                    "INSERT INTO gis.objective_comparisons "
                    "(project_id, catalog_version, comparison_payload, content_fingerprint, version) "
                    "VALUES (%s, %s, %s, %s, %s) RETURNING id, version, created_at, updated_at",
                    (project_id, OBJECTIVE_CRITERIA_CATALOG_VERSION, Jsonb(document), content_fingerprint, next_version),
                )
                created = True
            else:
                cursor = await connection.execute(
                    "UPDATE gis.objective_comparisons SET catalog_version = %s, comparison_payload = %s, "
                    "content_fingerprint = %s, version = %s, updated_at = pg_catalog.clock_timestamp() "
                    "WHERE project_id = %s AND version = %s RETURNING id, version, created_at, updated_at",
                    (OBJECTIVE_CRITERIA_CATALOG_VERSION, Jsonb(document), content_fingerprint,
                     next_version, project_id, current["version"]),
                )
                created = False
            saved = await cursor.fetchone()
            if saved is None:
                raise HTTPException(status_code=412, detail="The comparison changed during the update.")
            cell_states = {
                cell["status"]
                for alternative in document["alternatives"]
                for cell in alternative["cells"]
            }
            validity_state = (
                "incompatible" if "incompatible" in cell_states
                else "invalidated" if "invalidated" in cell_states
                else "pending" if cell_states & {"pending", "running", "error"}
                else "current"
            )
            body = {
                **document,
                "id": str(saved["id"]),
                "content_fingerprint": content_fingerprint,
                "version": saved["version"],
                "created_at": _iso(saved["created_at"]),
                "updated_at": _iso(saved["updated_at"]),
                "created": created,
                "validity": {"state": validity_state, "catalog_compatible": True},
            }
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_error(error) from error
    _assert_response_size(body)
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    _set_response_headers(response, next_version)
    return body


@router.get("/api/projects/{project_id}/objective-comparison")
async def get_objective_comparison(
    project_id: UUID,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    try:
        async with connection.transaction():
            await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            cursor = await connection.execute(
                "SELECT c.id, c.catalog_version, c.comparison_payload, c.content_fingerprint, c.version, "
                "c.created_at, c.updated_at FROM gis.objective_comparisons c "
                "JOIN gis.projects p ON p.id = c.project_id WHERE c.project_id = %s",
                (project_id,),
            )
            saved = await cursor.fetchone()
            if saved is None:
                project = await connection.execute("SELECT 1 FROM gis.projects WHERE id = %s", (project_id,))
                if await project.fetchone() is None:
                    raise HTTPException(status_code=404, detail="Project not found.")
                raise HTTPException(status_code=404, detail="No objective comparison has been saved for this project.")
            document = saved["comparison_payload"]
            if isinstance(document, str):
                document = json.loads(document)
            geometry_status: dict[str, dict[str, Any]] = {}
            selection = document.get("selection", {}).get("alternatives", [])
            ids = [UUID(item["geometry_id"]) for item in selection]
            if ids:
                current_cursor = await connection.execute(
                    "SELECT id, geometry_revision FROM gis.geometries WHERE project_id = %s AND id = ANY(%s)",
                    (project_id, ids),
                )
                current_geometries = {row["id"]: row for row in await current_cursor.fetchall()}
                for item in selection:
                    geometry_id = UUID(item["geometry_id"])
                    current = current_geometries.get(geometry_id)
                    geometry_status[str(geometry_id)] = {
                        "state": "missing" if current is None else (
                            "current" if current["geometry_revision"] == item["geometry_revision"] else "revision_changed"
                        ),
                        "stored_revision": item["geometry_revision"],
                        "current_revision": current["geometry_revision"] if current else None,
                    }
            analysis_ids = sorted({
                UUID(alternative["analysis_id"])
                for alternative in document.get("alternatives", [])
                if alternative.get("analysis_id")
            }, key=str)
            analysis_rows: dict[UUID, dict[str, Any]] = {}
            if analysis_ids:
                analysis_cursor = await connection.execute(
                    "SELECT a.id, a.geometry_id, a.geometry_revision, a.analysis_schema_version, "
                    "a.analysis_algorithm_version, a.provenance FROM gis.geometry_analyses a "
                    "JOIN gis.geometries g ON g.id = a.geometry_id JOIN gis.projects p ON p.id = g.project_id "
                    "WHERE p.id = %s AND a.id = ANY(%s)",
                    (project_id, analysis_ids),
                )
                analysis_rows = {row["id"]: row for row in await analysis_cursor.fetchall()}
            main = _runtime()
            analysis_status: dict[str, dict[str, Any]] = {}
            for analysis_id in analysis_ids:
                row = analysis_rows.get(analysis_id)
                selected_alt = next((alt for alt in document.get("alternatives", []) if alt.get("analysis_id") == str(analysis_id)), None)
                expected_geometry_id = selected_alt.get("geometry_id") if selected_alt else None
                expected_revision = selected_alt.get("geometry_revision") if selected_alt else None
                belongs = row is not None and str(row["geometry_id"]) == expected_geometry_id and row["geometry_revision"] == expected_revision
                analysis_status[str(analysis_id)] = {
                    "state": "missing" if row is None else ("incompatible" if not belongs else (
                        "compatible" if _analysis_compatible(row, main) else "incompatible"
                    )),
                    "geometry_id": str(row["geometry_id"]) if row else None,
                    "geometry_revision": row["geometry_revision"] if row else None,
                }
            criteria_status = {
                criterion_id: {
                    "state": "current" if criterion_id in CRITERION_BY_ID
                    and CRITERION_BY_ID[criterion_id].definition_version == cell_version else "incompatible",
                    "stored_definition_version": cell_version,
                    "current_definition_version": CRITERION_BY_ID[criterion_id].definition_version
                    if criterion_id in CRITERION_BY_ID else None,
                }
                for criterion_id, cell_version in {
                    (cell["criterion_id"], cell["definition_version"])
                    for alternative in document.get("alternatives", []) for cell in alternative.get("cells", [])
                }
            }
            cell_validity: list[dict[str, Any]] = []
            for alternative in document.get("alternatives", []):
                geometry_id = alternative["geometry_id"]
                geometry_freshness = geometry_status.get(geometry_id, {}).get("state", "missing")
                analysis_id = alternative.get("analysis_id")
                analysis_freshness = analysis_status.get(analysis_id, {}).get("state") if analysis_id else None
                for cell in alternative.get("cells", []):
                    criterion_id = cell["criterion_id"]
                    definition_freshness = criteria_status.get(criterion_id, {}).get("state", "incompatible")
                    if geometry_freshness != "current":
                        freshness = "invalidated"
                    elif definition_freshness != "current":
                        freshness = "incompatible"
                    elif criterion_id in CRITERION_BY_ID and CRITERION_BY_ID[criterion_id].category in ANALYTIC_CATEGORIES:
                        freshness = {
                            "missing": "invalidated",
                            "incompatible": "incompatible",
                            "compatible": "current",
                        }.get(analysis_freshness, "pending")
                    else:
                        freshness = "current"
                    cell_validity.append({
                        "geometry_id": geometry_id,
                        "criterion_id": criterion_id,
                        "state": freshness,
                        "stored_status": cell.get("status"),
                    })
            validity_states = {item["state"] for item in cell_validity}
            if any(item["state"] in {"missing", "revision_changed"} for item in geometry_status.values()):
                global_state = "invalidated"
            elif not (saved["catalog_version"] == OBJECTIVE_CRITERIA_CATALOG_VERSION) or "incompatible" in validity_states:
                global_state = "incompatible"
            elif "invalidated" in validity_states:
                global_state = "invalidated"
            elif "pending" in validity_states:
                global_state = "pending"
            else:
                global_state = "current"
            body = {
                **document,
                "id": str(saved["id"]),
                "content_fingerprint": saved["content_fingerprint"].strip(),
                "version": saved["version"],
                "created_at": _iso(saved["created_at"]),
                "updated_at": _iso(saved["updated_at"]),
                "validity": {
                    "state": global_state,
                    "catalog_compatible": saved["catalog_version"] == OBJECTIVE_CRITERIA_CATALOG_VERSION,
                    "geometries": geometry_status,
                    "analyses": analysis_status,
                    "criteria": criteria_status,
                    "cells": cell_validity,
                },
            }
    except HTTPException:
        raise
    except (psycopg.Error, ValueError, KeyError, TypeError) as error:
        if isinstance(error, psycopg.Error):
            raise _database_error(error) from error
        raise HTTPException(status_code=500, detail="The saved objective comparison is invalid.") from error
    _assert_response_size(body)
    _set_response_headers(response, saved["version"])
    return body
