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
    MAX_MATRIX_CELLS,
)
from app.objective_criteria import CRITERION_BY_ID, OBJECTIVE_CRITERIA_CATALOG_VERSION, catalog_response
from app.routers.projects import _version
from app.solar_objective_criteria import (
    SOLAR_OBJECTIVE_CRITERIA_BY_ID,
    SOLAR_OBJECTIVE_CATALOG_VERSION,
    SolarObjectiveAlternative,
    resolve_solar_objective_criteria,
    solar_objective_criteria_catalog,
)


router = APIRouter(prefix="/api/issue-preparation", tags=["Issue preparation"])


class GeometryReference(BaseModel):
    model_config = ConfigDict(extra="forbid")
    project_id: UUID = Field(alias="projectId")
    geometry_id: UUID = Field(alias="geometryId")
    version: str = Field(pattern=r"^[A-Za-z0-9_-]{64}$")


class _IssueSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    alternatives: list[GeometryReference] = Field(min_length=1, max_length=200)
    criteria: list[str] = Field(max_length=100)

    @model_validator(mode="after")
    def check_alternatives_unique(self) -> _IssueSelection:
        if len({item.geometry_id for item in self.alternatives}) != len(self.alternatives):
            raise ValueError("Alternative geometry identifiers must be unique.")
        return self


class IssuePreparationSelection(_IssueSelection):
    @model_validator(mode="after")
    def check_traditional_criteria(self) -> IssuePreparationSelection:
        if len(set(self.criteria)) != len(self.criteria) or set(self.criteria) - CRITERION_BY_ID.keys():
            raise ValueError("Criterion identifiers must be unique and currently supported.")
        return self


class IssuePreviewSelection(_IssueSelection):
    @model_validator(mode="after")
    def check_preview_criteria(self) -> IssuePreviewSelection:
        supported = CRITERION_BY_ID.keys() | SOLAR_OBJECTIVE_CRITERIA_BY_ID.keys()
        if len(set(self.criteria)) != len(self.criteria) or set(self.criteria) - supported:
            raise ValueError("Criterion identifiers must be unique and currently supported for preview.")
        if len(self.alternatives) * len(self.criteria) > MAX_MATRIX_CELLS:
            raise ValueError(f"The preview exceeds the technical matrix limit of {MAX_MATRIX_CELLS} cells.")
        return self


async def prepare_issue_comparisons(
    connection: AsyncConnection, principal: Principal, selection: _IssueSelection, *, lock: bool,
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


def _preparation_catalog() -> dict[str, Any]:
    traditional = catalog_response()
    solar = solar_objective_criteria_catalog()
    criteria = [
        {**criterion, "preview_available": True, "publication_available": True}
        for criterion in traditional["criteria"]
    ] + [
        {
            **criterion,
            "dependencies": criterion.get("dependencies") or [],
            "preview_available": True,
            "publication_available": False,
            "capability_reason": "Solar values are preview-only until GIS publication freezes their snapshots and compatibility identity.",
        }
        for criterion in solar["criteria"]
    ]
    return {
        "schema_version": "issue-preparation-catalog-1.0.0",
        "catalog_version": traditional["catalog_version"],
        "solar_catalog_version": solar["catalog_version"],
        "categories": [*traditional["categories"], {"id": "solar", "name": "Energía solar"}],
        "criteria": criteria,
    }


@router.get("/catalog")
async def get_issue_preparation_catalog() -> dict[str, Any]:
    return _preparation_catalog()


def _compact_solar_cell(cell: dict[str, Any]) -> dict[str, Any]:
    provenance = cell.get("provenance") or {}
    definition = SOLAR_OBJECTIVE_CRITERIA_BY_ID[cell["criterion_id"]]
    return {
        "criterion_id": cell["criterion_id"],
        "definition_version": cell["definition_version"],
        "eligibility_policy_id": cell["eligibility_policy_id"],
        "product_id": definition.product_id,
        "unit": cell["unit"],
        "status": cell["status"],
        "data_status": cell.get("data_status"),
        "value": cell["reference_value"],
        "reference_value": cell["reference_value"],
        "evaluation_eligible": cell["evaluation_eligible"],
        "evaluation_value": cell["evaluation_value"],
        "evaluation_reason": cell["evaluation_reason"],
        "individual_eligibility": cell["individual_eligibility"],
        "compatibility": cell["compatibility"],
        "quality": cell["quality"],
        "provenance": {
            **{
                key: provenance.get(key) for key in (
                    "solar_snapshot_id", "solar_execution_fingerprint",
                    "solar_content_fingerprint", "algorithm_version", "source", "plane", "period",
                    "calculated_at", "saved_at",
                )
            },
            "geometry_revision": provenance.get("geometry_revision", provenance.get("requested_geometry_revision")),
        },
    }


def _solar_compatibility_summary(resolved: dict[str, Any]) -> dict[str, Any]:
    summaries = {}
    for criterion_id, global_state in resolved["compatibility"].items():
        cells = [
            cell for alternative in resolved["alternatives"] for cell in alternative["cells"]
            if cell["criterion_id"] == criterion_id
        ]
        summaries[criterion_id] = {
            **global_state,
            "individual_available_count": sum(cell["status"] == "available" for cell in cells),
            "individual_eligible_count": sum(cell["individual_eligibility"]["state"] == "eligible" for cell in cells),
            "evaluation_eligible_count": sum(cell["evaluation_eligible"] for cell in cells),
            "partial_count": sum(cell["status"] == "partial_data" for cell in cells),
            "insufficient_data_count": sum(cell["status"] == "insufficient_data" for cell in cells),
            "pending_count": sum(cell["status"] == "pending" for cell in cells),
            "incompatible_count": sum(cell["status"] == "incompatible" for cell in cells),
        }
    return summaries


@router.post("/preview")
async def preview_issue_preparation(
    payload: IssuePreviewSelection,
    request: Request,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    principal = current_principal(request)
    traditional_ids = [criterion_id for criterion_id in payload.criteria if criterion_id in CRITERION_BY_ID]
    solar_ids = [criterion_id for criterion_id in payload.criteria if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID]
    comparison_selection = payload.model_copy(update={"criteria": traditional_ids})
    solar_resolved = None
    try:
        async with connection.transaction():
            await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            comparisons = await prepare_issue_comparisons(connection, principal, comparison_selection, lock=False)
            if solar_ids:
                revisions_by_geometry = {
                    UUID(alternative["geometry_id"]): alternative["geometry_revision"]
                    for comparison in comparisons.values()
                    for alternative in comparison["alternatives"]
                }
                solar_alternatives = [
                    SolarObjectiveAlternative(
                        project_id=item.project_id,
                        geometry_id=item.geometry_id,
                        geometry_revision=revisions_by_geometry[item.geometry_id],
                    )
                    for item in payload.alternatives
                ]
                solar_resolved = await resolve_solar_objective_criteria(
                    connection, principal, solar_alternatives, solar_ids
                )
    except Error as error:
        raise _database_error(error) from error
    comparison_alternatives = {
        UUID(alternative["geometry_id"]): alternative
        for comparison in comparisons.values()
        for alternative in comparison["alternatives"]
    }
    solar_alternatives_by_geometry = {
        UUID(alternative["geometry_id"]): alternative
        for alternative in (solar_resolved or {}).get("alternatives", [])
    }
    coverage = {
        "schema_version": "issue-preparation-preview-1.0.0",
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "solar_catalog_version": SOLAR_OBJECTIVE_CATALOG_VERSION if solar_ids else None,
        "criteria": list(payload.criteria),
        "compatibility": _solar_compatibility_summary(solar_resolved) if solar_resolved else {},
        "alternatives": [
            {
                "projectId": str(item.project_id),
                "geometryId": str(item.geometry_id),
                "geometryRevision": revisions_by_geometry[item.geometry_id] if solar_ids else comparison_alternatives[item.geometry_id]["geometry_revision"],
                "cells": [
                    (
                        _compact_solar_cell(next(
                            cell for cell in solar_alternatives_by_geometry[item.geometry_id]["cells"]
                            if cell["criterion_id"] == criterion_id
                        ))
                        if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID
                        else next(
                            {field: cell[field] for field in ("criterion_id", "unit", "status", "value")}
                            for cell in comparison_alternatives[item.geometry_id]["cells"]
                            if cell["criterion_id"] == criterion_id
                        )
                    )
                    for criterion_id in payload.criteria
                ],
            }
            for item in payload.alternatives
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
