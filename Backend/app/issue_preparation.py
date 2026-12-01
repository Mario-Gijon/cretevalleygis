"""Build revision-bound Issue matrices from the authenticated user's GIS projects."""

from __future__ import annotations

import hashlib
import json
from typing import Any
from uuid import UUID, NAMESPACE_URL, uuid5

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from psycopg import AsyncConnection, Error
from psycopg.types.json import Jsonb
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
    _fingerprint,
    _json_document,
    _publication_analysis_snapshots,
    publication_document,
    verified_dss_user,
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
        "SELECT id, owner_user_id, name FROM gis.projects WHERE id = ANY(%s) ORDER BY id"
        + (" FOR SHARE" if lock else ""),
        (project_ids,),
    )
    project_rows = await projects.fetchall()
    if len(project_rows) != len(project_ids) or any(
        row["owner_user_id"] not in (None, principal.user_id) for row in project_rows
    ):
        raise HTTPException(status_code=404, detail="A selected GIS project is not available.")
    if principal.source == "dss_service" and any(row["owner_user_id"] is None for row in project_rows):
        actor = await verified_dss_user(principal.user_id)
        principal = Principal(principal.user_id, actor["role"], principal.source)
    if any(not can_access_owned_resource(row["owner_user_id"], principal) for row in project_rows):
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

    names_by_project = {row["id"]: row.get("name") for row in project_rows}
    result = {}
    for project_id, alternatives in grouped.items():
        subset = {item.geometry_id: rows[item.geometry_id] for item in alternatives}
        payload = ObjectiveComparisonRequest.model_construct(alternatives=alternatives, criteria=selection.criteria)
        result[project_id] = await _calculate(connection, project_id, payload, lock_geometries=lock, geometries=subset)
        result[project_id]["project_name"] = names_by_project[project_id]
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


class IssuePublicationSelection(IssuePreparationSelection):
    draft_id: UUID = Field(alias="draftId")
    draft_version: int = Field(alias="draftVersion", strict=True, gt=0, le=2_147_483_647)


def publication_identity(principal: Principal, request: IssuePublicationSelection) -> dict[UUID, UUID]:
    content = request.model_dump(mode="json", by_alias=True)
    identity = _fingerprint({"owner": principal.user_id, "request": content})
    return {
        item.project_id: uuid5(NAMESPACE_URL, f"cretevalley:issue-preparation:{identity}:{item.project_id}")
        for item in request.alternatives
    }


def _draft_publication_result(publication_id: UUID, payload: dict[str, Any]) -> dict[str, Any]:
    source = payload["source"]
    return {
        "id": str(publication_id),
        "projectId": source["project_id"],
        "projectName": source["project_name"],
        "criteria": payload["criteria"],
        "alternatives": [
            {
                "geometryId": item["geometry_id"],
                "name": item["name"],
                "type": item["geometry_type"],
                "geometryRevision": item["geometry_revision"],
                "geometryFingerprint": item["geometry_fingerprint"],
            }
            for item in payload["comparison"]["alternatives"]
        ],
    }


@router.post("/publications")
async def publish_issue_preparation(
    payload: IssuePublicationSelection,
    request: Request,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    principal = current_principal(request)
    if principal.source != "dss_service":
        raise HTTPException(status_code=403, detail="Only DSS may publish a verified Issue draft.")
    identities = publication_identity(principal, payload)
    publication_ids = list(identities.values())
    lock_key = int.from_bytes(hashlib.sha256(publication_ids[0].bytes).digest()[:8], "big", signed=True)

    try:
        async with connection.transaction():
            await connection.execute("SELECT pg_catalog.pg_advisory_xact_lock(%s)", (lock_key,))
            existing_cursor = await connection.execute(
                "SELECT id, publication_payload FROM gis.objective_comparison_publications "
                "WHERE owner_user_id = %s AND id = ANY(%s)",
                (principal.user_id, publication_ids),
            )
            existing = await existing_cursor.fetchall()
            if existing:
                if len(existing) != len(publication_ids):
                    raise HTTPException(status_code=409, detail="The prepared selection has an incomplete publication set.")
                published = {row["id"]: _json_document(row["publication_payload"]) for row in existing}
            else:
                comparisons = await prepare_issue_comparisons(connection, principal, payload, lock=True)
                published = {}
                archived_bytes = 0
                for project_id, comparison in comparisons.items():
                    if any(
                        alternative["geometry_type"] not in CRITERION_BY_ID[candidate].geometry_types
                        for alternative in comparison["alternatives"] for candidate in payload.criteria
                    ):
                        raise HTTPException(status_code=422, detail="The selected criteria must support every geometry type.")
                    fingerprint = _fingerprint(comparison)
                    comparison["content_fingerprint"] = fingerprint
                    source = {
                        "kind": "issue_preparation",
                        "project_id": str(project_id),
                        "project_name": comparison["project_name"],
                        "comparison_id": str(payload.draft_id),
                        "comparison_version": payload.draft_version,
                        "comparison_fingerprint": fingerprint,
                        "comparison_schema_version": comparison["schema_version"],
                        "catalog_version": comparison["catalog_version"],
                    }
                    analyses = await _publication_analysis_snapshots(connection, comparison)
                    geometry_rows = {
                        UUID(item["geometry_id"]): {"geometry_revision": item["geometry_revision"]}
                        for item in comparison["alternatives"]
                    }
                    document = publication_document(comparison, source, geometry_rows, analyses)
                    _assert_response_size(document)
                    archived_bytes += len(canonical_json_bytes(document))
                    if archived_bytes > 8 * 1024 * 1024 - 4096:
                        raise HTTPException(status_code=413, detail="The combined publications exceed the Issue size limit.")
                    publication_id = identities[project_id]
                    await connection.execute(
                        "INSERT INTO gis.objective_comparison_publications "
                        "(id, source_project_id, source_comparison_id, source_comparison_version, content_fingerprint, publication_payload, owner_user_id) "
                        "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                        (publication_id, project_id, payload.draft_id, payload.draft_version, _fingerprint(document), Jsonb(document), principal.user_id),
                    )
                    published[publication_id] = document
            body = {"publications": [_draft_publication_result(item, published[item]) for item in publication_ids]}
            _assert_response_size(body)
    except Error as error:
        raise _database_error(error) from error
    response.headers["Cache-Control"] = "no-store"
    return body
