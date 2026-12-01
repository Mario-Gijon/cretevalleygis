"""Build revision-bound Issue matrices from the authenticated user's GIS projects."""

from __future__ import annotations

import json
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from psycopg import AsyncConnection, Error
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.auth import Principal, can_access_owned_resource, current_principal
from app.objective_comparisons import (
    MAX_GEOMETRY_BYTES,
    MAX_SNAPSHOT_BYTES,
    ObjectiveAlternative,
    ObjectiveComparisonRequest,
    _assert_response_size,
    _calculate,
    _database_error,
    canonical_json_bytes,
    get_database,
    geometry_sha256,
)
from app.objective_criteria import CRITERION_BY_ID, OBJECTIVE_CRITERIA_CATALOG_VERSION
from app.routers.projects import _version


router = APIRouter(prefix="/api/issue-preparation", tags=["Issue preparation"])


class GeometryReference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: UUID = Field(alias="projectId")
    geometry_id: UUID = Field(alias="geometryId")
    version: str = Field(pattern=r"^[A-Za-z0-9_-]{64}$")


class IssuePreparationSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    alternatives: list[GeometryReference] = Field(min_length=1, max_length=200)
    criteria: list[str] = Field(max_length=100)

    @model_validator(mode="after")
    def check_uniqueness(self) -> IssuePreparationSelection:
        if len({item.geometry_id for item in self.alternatives}) != len(self.alternatives):
            raise ValueError("Alternative geometry identifiers must be unique.")
        if len(set(self.criteria)) != len(self.criteria) or set(self.criteria) - CRITERION_BY_ID.keys():
            raise ValueError("Criterion identifiers must be unique and currently supported.")
        return self


async def prepare_issue_comparisons(
    connection: AsyncConnection, principal: Principal, selection: IssuePreparationSelection, *, lock: bool,
) -> dict[UUID, dict[str, Any]]:
    project_ids = sorted({item.project_id for item in selection.alternatives})
    projects = await connection.execute(
        "SELECT id, owner_user_id FROM gis.projects WHERE id = ANY(%s) ORDER BY id"
        + (" FOR SHARE" if lock else ""),
        (project_ids,),
    )
    project_rows = await projects.fetchall()
    if len(project_rows) != len(project_ids) or any(
        not can_access_owned_resource(row["owner_user_id"], principal) for row in project_rows
    ):
        raise HTTPException(status_code=404, detail="A selected GIS project is not available.")

    cursor = await connection.execute(
        "SELECT id, project_id, name, geometry_revision, updated_at, "
        "public.ST_AsGeoJSON(geometry, 17, 0) AS geojson, public.ST_AsEWKB(geometry) AS ewkb "
        "FROM gis.geometries WHERE project_id = ANY(%s) AND id = ANY(%s) ORDER BY id"
        + (" FOR SHARE" if lock else ""),
        (project_ids, [item.geometry_id for item in selection.alternatives]),
    )
    rows = {row["id"]: row for row in await cursor.fetchall()}
    grouped: dict[UUID, list[ObjectiveAlternative]] = {project_id: [] for project_id in project_ids}
    total_bytes = 0
    for reference in selection.alternatives:
        row = rows.get(reference.geometry_id)
        if row is None or row["project_id"] != reference.project_id:
            raise HTTPException(status_code=404, detail="A selected GIS geometry is not available.")
        if _version(row) != reference.version:
            raise HTTPException(status_code=412, detail="A selected GIS geometry changed. Review it before continuing.")
        geometry = json.loads(row["geojson"]) if isinstance(row["geojson"], str) else row["geojson"]
        size = len(canonical_json_bytes(geometry))
        total_bytes += size
        if size > MAX_GEOMETRY_BYTES or total_bytes > MAX_SNAPSHOT_BYTES:
            raise HTTPException(status_code=413, detail="The selected geometries exceed the snapshot size limit.")
        row["geometry_object"] = geometry
        row["geometry_fingerprint"] = geometry_sha256(bytes(row["ewkb"]))
        grouped[reference.project_id].append(
            ObjectiveAlternative(geometry_id=reference.geometry_id, geometry_revision=row["geometry_revision"])
        )

    result = {}
    for project_id, alternatives in grouped.items():
        subset = {item.geometry_id: rows[item.geometry_id] for item in alternatives}
        payload = ObjectiveComparisonRequest.model_construct(alternatives=alternatives, criteria=selection.criteria)
        result[project_id] = await _calculate(connection, project_id, payload, lock_geometries=lock, geometries=subset)
    return result


@router.post("/preview")
async def preview_issue_preparation(
    payload: IssuePreparationSelection,
    request: Request,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    principal = current_principal(request)
    try:
        async with connection.transaction():
            await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            comparisons = await prepare_issue_comparisons(connection, principal, payload, lock=False)
    except Error as error:
        raise _database_error(error) from error
    coverage = {
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "alternatives": [
            {
                "projectId": str(project_id),
                "geometryId": alternative["geometry_id"],
                "cells": [
                    {field: cell[field] for field in ("criterion_id", "unit", "status", "value")}
                    for cell in alternative["cells"]
                ],
            }
            for project_id, comparison in comparisons.items()
            for alternative in comparison["alternatives"]
        ],
    }
    _assert_response_size(coverage)
    response.headers["Cache-Control"] = "no-store"
    return coverage
