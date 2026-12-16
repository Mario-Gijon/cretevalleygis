"""Build revision-bound Issue matrices from the authenticated user's GIS projects."""

from __future__ import annotations

import hashlib
import hmac
import json
import math
from typing import Any
from uuid import UUID, NAMESPACE_URL, uuid5

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from psycopg import AsyncConnection, Error
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.auth import Principal, can_access_owned_resource, current_principal, verified_dss_user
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
    _mark_cross_alternative_incomparability,
    _publication_analysis_snapshots,
    publication_document,
    canonical_json_bytes,
    get_database,
    geometry_sha256,
    MAX_MATRIX_CELLS,
)
from app.objective_criteria import (
    CRITERION_BY_ID, OBJECTIVE_CRITERIA_CATALOG_VERSION,
    OBJECTIVE_EVALUATION_POLICY_VERSION, catalog_response, evaluation_policy,
)
from app.routers.projects import _version
from app.solar_objective_criteria import (
    SOLAR_OBJECTIVE_CRITERIA_BY_ID,
    SOLAR_OBJECTIVE_CATALOG_VERSION,
    SolarObjectiveAlternative,
    resolve_solar_objective_criteria,
    solar_objective_criteria_catalog,
    POSTGIS_GEOMETRY_FINGERPRINT_FORMAT,
    SOLAR_GEOMETRY_FINGERPRINT_FORMAT,
    SOLAR_CONTENT_FINGERPRINT_FORMAT,
)
from app.solar_zonal_fingerprints import geometry_fingerprint as solar_geometry_fingerprint


router = APIRouter(prefix="/api/issue-preparation", tags=["Issue preparation"])
PREPARATION_FINGERPRINT_FORMAT = "issue-preparation-sha256-v2"
PREPARATION_FINGERPRINT_RE = r"^[0-9a-f]{64}$"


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


def _validate_publication_selection(criteria: list[str], alternatives: list[GeometryReference]) -> None:
    supported = CRITERION_BY_ID.keys() | SOLAR_OBJECTIVE_CRITERIA_BY_ID.keys()
    if len(set(criteria)) != len(criteria) or set(criteria) - supported:
        raise ValueError("Criterion identifiers must be unique and currently supported for publication.")
    if len(alternatives) * len(criteria) > MAX_MATRIX_CELLS:
        raise ValueError(f"The publication exceeds the technical matrix limit of {MAX_MATRIX_CELLS} cells.")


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
    _mark_cross_alternative_incomparability(
        [alternative for comparison in result.values() for alternative in comparison["alternatives"]],
        selection.criteria,
    )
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
            "publication_available": True,
        }
        for criterion in solar["criteria"]
    ]
    return {
        "schema_version": "issue-preparation-catalog-1.0.0",
        "catalog_version": traditional["catalog_version"],
        "evaluation_policy_version": traditional["evaluation_policy_version"],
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
                    "project_id", "geometry_id", "geometry_fingerprint", "geometry_fingerprint_format",
                    "solar_geometry_fingerprint", "solar_geometry_fingerprint_format", "solar_snapshot_id",
                    "solar_execution_fingerprint_format", "solar_execution_fingerprint",
                    "solar_content_fingerprint_format", "solar_content_fingerprint",
                    "product_id", "provider", "provider_product", "provider_version", "dataset_release",
                    "source", "variable", "plane", "period", "unit", "raster_resolution_degrees",
                    "raster_crs", "pixel_interpretation", "source_filename", "source_size_bytes",
                    "source_raster_sha256", "catalog_manifest_sha256", "license", "attribution",
                    "provenance_url", "persistence_schema_version", "result_schema_version",
                    "algorithm_version", "method", "calculated_at", "saved_at",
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


def _criterion_identity(criterion_id: str) -> dict[str, Any]:
    traditional = CRITERION_BY_ID.get(criterion_id)
    if traditional is not None:
        policy = evaluation_policy(criterion_id)
        return {
            "id": traditional.id,
            "definition_version": traditional.definition_version,
            "unit": traditional.unit,
            "category": traditional.category,
            "dependencies": list(traditional.dependencies),
            "method": traditional.method,
            "geometry_types": list(traditional.geometry_types),
            "eligibility_policy_id": policy["policy_id"],
            "eligibility_policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
        }
    solar = SOLAR_OBJECTIVE_CRITERIA_BY_ID[criterion_id]
    return {
        "id": solar.id,
        "definition_version": solar.definition_version,
        "eligibility_policy_id": solar.eligibility_policy_id,
        "product_id": solar.product_id,
        "unit": solar.unit,
        "method": solar.method,
        "extraction_method": solar.extraction_method,
        "geometry_types": list(solar.geometry_types),
    }


def _preparation_fingerprint_payload(
    principal: Principal,
    selection: _IssueSelection,
    comparisons: dict[UUID, dict[str, Any]],
    solar_resolved: dict[str, Any] | None,
) -> dict[str, Any]:
    traditional_ids = [criterion_id for criterion_id in selection.criteria if criterion_id in CRITERION_BY_ID]
    solar_ids = [criterion_id for criterion_id in selection.criteria if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID]
    comparisons_by_geometry = {
        UUID(alternative["geometry_id"]): alternative
        for comparison in comparisons.values()
        for alternative in comparison["alternatives"]
    }
    solar_by_geometry = {
        UUID(alternative["geometry_id"]): alternative
        for alternative in (solar_resolved or {}).get("alternatives", [])
    }
    alternatives = []
    traditional_cells = []
    solar_cells = []
    for selected in selection.alternatives:
        comparison_alt = comparisons_by_geometry[selected.geometry_id]
        solar_alt = solar_by_geometry.get(selected.geometry_id)
        alternatives.append({
            "project_id": str(selected.project_id),
            "geometry_id": str(selected.geometry_id),
            "selection_version": selected.version,
            "geometry_revision": comparison_alt["geometry_revision"],
            "geometry_fingerprint": comparison_alt.get("geometry_fingerprint"),
            "geometry_fingerprint_format": POSTGIS_GEOMETRY_FINGERPRINT_FORMAT,
            "solar_geometry_fingerprint": (solar_alt or {}).get("solar_geometry_fingerprint"),
            "solar_geometry_fingerprint_format": SOLAR_GEOMETRY_FINGERPRINT_FORMAT if solar_alt else None,
        })
        traditional_by_id = {cell["criterion_id"]: cell for cell in comparison_alt.get("cells", [])}
        for criterion_id in traditional_ids:
            cell = traditional_by_id[criterion_id]
            # These are reviewed computational values and their source identities;
            # presentation labels and translated text do not participate.
            traditional_cells.append({
                "project_id": str(selected.project_id),
                "geometry_id": str(selected.geometry_id),
                "criterion_id": criterion_id,
                "value": cell.get("value"),
                "unit": cell.get("unit"),
                "status": cell.get("status"),
                "reference_value": cell.get("reference_value"),
                "evaluation_value": cell.get("evaluation_value"),
                "evaluation_eligible": cell.get("evaluation_eligible"),
                "evaluation_reason": cell.get("evaluation_reason"),
                "eligibility_policy_id": cell.get("eligibility_policy_id"),
                "eligibility_policy_version": cell.get("eligibility_policy_version"),
                "data_status": cell.get("data_status"),
                "representativeness": cell.get("representativeness"),
                "comparability": cell.get("comparability"),
                "quality": cell.get("quality"),
                "provenance": cell.get("provenance"),
            })
        if solar_alt is not None:
            solar_by_id = {cell["criterion_id"]: cell for cell in solar_alt.get("cells", [])}
            for criterion_id in solar_ids:
                cell = solar_by_id[criterion_id]
                provenance = cell.get("provenance") or {}
                solar_cells.append({
                    "project_id": str(selected.project_id),
                    "geometry_id": str(selected.geometry_id),
                    "criterion_id": criterion_id,
                    "product_id": SOLAR_OBJECTIVE_CRITERIA_BY_ID[criterion_id].product_id,
                    "snapshot_id": provenance.get("solar_snapshot_id"),
                    "geometry_revision": provenance.get("geometry_revision", provenance.get("requested_geometry_revision")),
                    "solar_geometry_fingerprint": provenance.get("solar_geometry_fingerprint"),
                    "solar_geometry_fingerprint_format": provenance.get("solar_geometry_fingerprint_format"),
                    "execution_fingerprint_format": provenance.get("solar_execution_fingerprint_format"),
                    "execution_fingerprint": provenance.get("solar_execution_fingerprint"),
                    "content_fingerprint_format": provenance.get("solar_content_fingerprint_format"),
                    "content_fingerprint": provenance.get("solar_content_fingerprint"),
                    "reference_value": cell.get("reference_value"),
                    "evaluation_value": cell.get("evaluation_value"),
                    "evaluation_eligible": cell.get("evaluation_eligible"),
                    "individual_eligibility": cell.get("individual_eligibility"),
                    "compatibility": cell.get("compatibility"),
                    "status": cell.get("status"),
                    "data_status": cell.get("data_status"),
                })

    compatibility = {}
    if solar_resolved:
        for criterion_id in solar_ids:
            current = solar_resolved["compatibility"][criterion_id]
            compatibility[criterion_id] = {
                key: current.get(key) for key in (
                    "state", "reason", "evaluation_eligible", "compatibility_sha256",
                    "alternative_count", "snapshot_count",
                )
            }
    return {
        "format_version": PREPARATION_FINGERPRINT_FORMAT,
        "actor_user_id": principal.user_id,
        "selection": {
            "alternatives": alternatives,
            "criteria": [
                {"id": criterion_id, **_criterion_identity(criterion_id)}
                for criterion_id in selection.criteria
            ],
        },
        "catalog_versions": {
            "objective": OBJECTIVE_CRITERIA_CATALOG_VERSION,
            "solar": SOLAR_OBJECTIVE_CATALOG_VERSION if solar_ids else None,
        },
        "objective_policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
        "solar_policy_id": next(iter(SOLAR_OBJECTIVE_CRITERIA_BY_ID.values())).eligibility_policy_id if solar_ids else None,
        "traditional_reviewed_cells_identity": {
            "canonicalization": "sha256-canonical-json-v1",
            "sha256": hashlib.sha256(canonical_json_bytes(traditional_cells)).hexdigest(),
            "count": len(traditional_cells),
        },
        "solar_global_compatibility": compatibility,
        "solar_reviewed_cells": solar_cells,
    }


def _preparation_fingerprint(body: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json_bytes(body)).hexdigest()


def _comparison_fingerprint(body: dict[str, Any]) -> str:
    """Fingerprint final comparison content while excluding its own fingerprint field."""
    return _fingerprint({key: value for key, value in body.items() if key != "content_fingerprint"})


def _solar_publication_eligibility(resolved: dict[str, Any] | None, solar_ids: list[str]) -> dict[str, Any]:
    if not solar_ids:
        return {"state": "not_requested", "eligible": True, "reasons": []}
    reasons = []
    if resolved is None:
        return {"state": "blocked", "eligible": False, "reasons": [{"reason": "solar_resolution_unavailable"}]}
    for criterion_id in solar_ids:
        global_state = resolved["compatibility"][criterion_id]
        if global_state.get("state") != "compatible" or not global_state.get("evaluation_eligible"):
            reasons.append({
                "criterion_id": criterion_id,
                "reason": global_state.get("reason") or global_state.get("state"),
            })
        for alternative in resolved["alternatives"]:
            cell = next(cell for cell in alternative["cells"] if cell["criterion_id"] == criterion_id)
            if cell.get("evaluation_eligible") is not True or cell.get("evaluation_value") is None:
                reasons.append({
                    "criterion_id": criterion_id,
                    "geometry_id": alternative["geometry_id"],
                    "reason": cell.get("evaluation_reason") or cell.get("status"),
                })
    return {"state": "eligible" if not reasons else "blocked", "eligible": not reasons, "reasons": reasons}


def _objective_publication_eligibility(
    comparisons: dict[UUID, dict[str, Any]], selection: _IssueSelection, criterion_ids: list[str],
) -> dict[str, Any]:
    if not criterion_ids:
        return {"state": "not_requested", "eligible": True, "reasons": []}
    alternatives = {
        UUID(item["geometry_id"]): item
        for comparison in comparisons.values() for item in comparison["alternatives"]
    }
    reasons = []
    for selected in selection.alternatives:
        alternative = alternatives[selected.geometry_id]
        for criterion_id in criterion_ids:
            cell = next(cell for cell in alternative["cells"] if cell["criterion_id"] == criterion_id)
            if cell.get("evaluation_eligible") is not True:
                reasons.append({
                    "criterion_id": criterion_id,
                    "geometry_id": str(selected.geometry_id),
                    "reason": cell.get("evaluation_reason") or cell.get("status"),
                    "message": (cell.get("comparability") or {}).get("message"),
                })
    return {"state": "eligible" if not reasons else "blocked", "eligible": not reasons, "reasons": reasons}


def _published_solar_cell(cell: dict[str, Any]) -> dict[str, Any]:
    value = cell.get("evaluation_value")
    if cell.get("evaluation_eligible") is not True or isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise HTTPException(status_code=422, detail={"code": "solar_value_not_evaluable", "message": "Every published solar cell must contain an eligible finite evaluation value."})
    return {
        "criterion_id": cell["criterion_id"],
        "definition_version": cell["definition_version"],
        "eligibility_policy_id": cell["eligibility_policy_id"],
        "product_id": cell["provenance"].get("product_id"),
        "unit": cell["unit"],
        "value": value,
        "reference_value": cell.get("reference_value"),
        "evaluation_value": value,
        "status": cell["status"],
        "data_status": cell.get("data_status"),
        "evaluation_eligible": True,
        "individual_eligibility": cell["individual_eligibility"],
        "compatibility": cell["compatibility"],
        "quality": cell.get("quality"),
        "provenance": {"source_kind": "solar_analysis_snapshot", **cell["provenance"]},
    }


def _preparation_identity(fingerprint: str, fingerprint_body: dict[str, Any]) -> dict[str, Any]:
    return {
        "format_version": PREPARATION_FINGERPRINT_FORMAT,
        "algorithm": "sha256-canonical-json-v1",
        "fingerprint": fingerprint,
        "actor_user_id": fingerprint_body["actor_user_id"],
        "selection": fingerprint_body["selection"],
        "catalog_versions": fingerprint_body["catalog_versions"],
        "objective_policy_version": fingerprint_body["objective_policy_version"],
        "solar_policy_id": fingerprint_body["solar_policy_id"],
        "traditional_reviewed_cells_identity": fingerprint_body["traditional_reviewed_cells_identity"],
        "solar_global_compatibility": fingerprint_body["solar_global_compatibility"],
        "solar_reviewed_cells": fingerprint_body["solar_reviewed_cells"],
    }


def _merge_solar_publication_cells(
    comparisons: dict[UUID, dict[str, Any]],
    selection: _IssueSelection,
    solar_resolved: dict[str, Any],
) -> None:
    solar_ids = [criterion_id for criterion_id in selection.criteria if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID]
    solar_by_geometry = {
        UUID(alternative["geometry_id"]): alternative for alternative in solar_resolved["alternatives"]
    }
    definitions = {
        criterion_id: CRITERION_BY_ID[criterion_id].as_dict()
        if criterion_id in CRITERION_BY_ID
        else SOLAR_OBJECTIVE_CRITERIA_BY_ID[criterion_id].as_dict()
        for criterion_id in selection.criteria
    }
    for comparison in comparisons.values():
        for alternative in comparison["alternatives"]:
            geometry_id = UUID(alternative["geometry_id"])
            solar_alternative = solar_by_geometry[geometry_id]
            solar_cells = {cell["criterion_id"]: cell for cell in solar_alternative["cells"]}
            current_cells = {cell["criterion_id"]: cell for cell in alternative.get("cells", [])}
            alternative["cells"] = [
                _published_solar_cell(solar_cells[criterion_id])
                if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID
                else current_cells[criterion_id]
                for criterion_id in selection.criteria
            ]
        comparison["criteria"] = [definitions[criterion_id] for criterion_id in selection.criteria]
        comparison["selection"]["criteria"] = list(selection.criteria)
        comparison["schema_version"] = "issue-preparation-comparison-1.0"


def _iso(value: Any) -> str | None:
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value is not None else None)


async def _publication_solar_snapshots(
    connection: AsyncConnection,
    selection: _IssueSelection,
    comparisons: dict[UUID, dict[str, Any]],
    solar_resolved: dict[str, Any],
) -> list[dict[str, Any]]:
    solar_ids = [criterion_id for criterion_id in selection.criteria if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID]
    alternatives = {
        UUID(alternative["geometry_id"]): alternative
        for comparison in comparisons.values()
        for alternative in comparison["alternatives"]
    }
    resolved_by_geometry = {
        UUID(alternative["geometry_id"]): alternative for alternative in solar_resolved["alternatives"]
    }
    expected: dict[str, dict[str, Any]] = {}
    for selected in selection.alternatives:
        resolved_alt = resolved_by_geometry[selected.geometry_id]
        for cell in resolved_alt["cells"]:
            if cell["criterion_id"] not in solar_ids:
                continue
            provenance = cell.get("provenance") or {}
            snapshot_id = provenance.get("solar_snapshot_id")
            if not isinstance(snapshot_id, str):
                raise HTTPException(status_code=409, detail={"code": "solar_snapshot_missing", "criterion_id": cell["criterion_id"]})
            expected[snapshot_id] = {
                "selection": selected,
                "alternative": alternatives[selected.geometry_id],
                "solar_alternative": resolved_alt,
                "cell": cell,
            }
    ids = [UUID(snapshot_id) for snapshot_id in sorted(expected)]
    cursor = await connection.execute(
        "SELECT id, geometry_id, geometry_revision, area_name_snapshot, geometry_crs, geometry_fingerprint, "
        "product_id, source, plane, period, unit, grid_resolution_degrees, persistence_schema_version, "
        "result_schema_version, algorithm_version, data_status, result_payload, execution_fingerprint_format, "
        "execution_fingerprint, content_fingerprint, calculated_at, saved_at "
        "FROM gis.geometry_solar_analyses WHERE id = ANY(%s) ORDER BY id",
        (ids,),
    )
    rows = {str(row["id"]): row for row in await cursor.fetchall()}
    if set(rows) != set(expected):
        raise HTTPException(status_code=409, detail={"code": "solar_snapshot_changed", "message": "A reviewed solar snapshot is no longer available."})

    snapshots = []
    for snapshot_id in sorted(expected):
        item = expected[snapshot_id]
        selected = item["selection"]
        alternative = item["alternative"]
        solar_alt = item["solar_alternative"]
        cell = item["cell"]
        row = rows[snapshot_id]
        provenance = cell["provenance"]
        geometry = alternative["geometry_snapshot"]
        try:
            frozen_solar_fp = solar_geometry_fingerprint(geometry)
        except (ValueError, TypeError, RecursionError) as error:
            raise HTTPException(status_code=409, detail={"code": "solar_geometry_identity_invalid"}) from error
        result = row["result_payload"]
        if isinstance(result, str):
            result = json.loads(result)
        result_stats = result.get("statistics") if isinstance(result, dict) else None
        if (
            row["geometry_id"] != selected.geometry_id
            or row["geometry_revision"] != alternative["geometry_revision"]
            or row["product_id"] != SOLAR_OBJECTIVE_CRITERIA_BY_ID[cell["criterion_id"]].product_id
            or row["geometry_crs"] != "EPSG:4326"
            or row["geometry_fingerprint"].strip() != frozen_solar_fp
            or solar_alt.get("solar_geometry_fingerprint") != frozen_solar_fp
            or row["execution_fingerprint"].strip() != provenance.get("solar_execution_fingerprint")
            or row["content_fingerprint"].strip() != provenance.get("solar_content_fingerprint")
            or not isinstance(result_stats, dict)
            or result_stats.get("weighted_mean") != cell.get("evaluation_value")
            or cell.get("evaluation_value") != cell.get("value")
        ):
            raise HTTPException(status_code=409, detail={"code": "solar_snapshot_identity_mismatch", "criterion_id": cell["criterion_id"], "geometry_id": str(selected.geometry_id)})
        snapshots.append({
            "snapshot_id": snapshot_id,
            "criterion_id": cell["criterion_id"],
            "project_id": str(selected.project_id),
            "geometry_id": str(selected.geometry_id),
            "geometry_revision": row["geometry_revision"],
            "area_name_snapshot": row["area_name_snapshot"],
            "product_id": row["product_id"],
            "source": row["source"],
            "plane": row["plane"],
            "period": row["period"],
            "unit": row["unit"],
            "grid_resolution_degrees": row["grid_resolution_degrees"],
            "geometry_crs": row["geometry_crs"],
            "persistence_schema_version": row["persistence_schema_version"],
            "result_schema_version": row["result_schema_version"],
            "algorithm_version": row["algorithm_version"],
            "data_status": row["data_status"],
            "geometry_identity": {
                "postgis_ewkb_fingerprint_format": POSTGIS_GEOMETRY_FINGERPRINT_FORMAT,
                "postgis_ewkb_fingerprint": alternative["geometry_fingerprint"],
                "solar_geojson_fingerprint_format": SOLAR_GEOMETRY_FINGERPRINT_FORMAT,
                "solar_geojson_fingerprint": row["geometry_fingerprint"].strip(),
            },
            "geometry_snapshot_reference": {
                "comparison_alternative_geometry_id": str(selected.geometry_id),
                "comparison_alternative_project_id": str(selected.project_id),
                "comparison_alternative_geometry_revision": row["geometry_revision"],
                "comparison_alternative_geometry_fingerprint": alternative["geometry_fingerprint"],
                "comparison_alternative_solar_geometry_fingerprint": frozen_solar_fp,
            },
            "execution_fingerprint_format": row["execution_fingerprint_format"],
            "execution_fingerprint": row["execution_fingerprint"].strip(),
            "content_fingerprint_format": SOLAR_CONTENT_FINGERPRINT_FORMAT,
            "content_fingerprint": row["content_fingerprint"].strip(),
            "calculated_at": _iso(row["calculated_at"]),
            "saved_at": _iso(row["saved_at"]),
            "result": result,
        })
    return snapshots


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
    fingerprint_body = _preparation_fingerprint_payload(principal, payload, comparisons, solar_resolved)
    objective_ids = [criterion_id for criterion_id in payload.criteria if criterion_id in CRITERION_BY_ID]
    objective_eligibility = _objective_publication_eligibility(comparisons, payload, objective_ids)
    solar_eligibility = _solar_publication_eligibility(solar_resolved, solar_ids)
    coverage = {
        "schema_version": "issue-preparation-preview-1.1.0",
        "preparation_format_version": PREPARATION_FINGERPRINT_FORMAT,
        "preparation_fingerprint": _preparation_fingerprint(fingerprint_body),
        "solar_publication_eligibility": solar_eligibility,
        "objective_publication_eligibility": objective_eligibility,
        "objective_policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "solar_catalog_version": SOLAR_OBJECTIVE_CATALOG_VERSION if solar_ids else None,
        "criteria": list(payload.criteria),
        "compatibility": _solar_compatibility_summary(solar_resolved) if solar_resolved else {},
        "alternatives": [
            {
                "projectId": str(item.project_id),
                "geometryId": str(item.geometry_id),
                "geometryRevision": comparison_alternatives[item.geometry_id]["geometry_revision"],
                "cells": [
                    (
                        _compact_solar_cell(next(
                            cell for cell in solar_alternatives_by_geometry[item.geometry_id]["cells"]
                            if cell["criterion_id"] == criterion_id
                        ))
                        if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID
                        else next(
                            {field: cell.get(field) for field in (
                                "criterion_id", "definition_version", "eligibility_policy_id",
                                "eligibility_policy_version", "unit", "status", "data_status", "value",
                                "reference_value", "evaluation_value", "evaluation_eligible",
                                "evaluation_reason", "representativeness", "comparability", "quality", "provenance",
                            )}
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


class IssuePublicationSelection(_IssueSelection):
    draft_id: UUID = Field(alias="draftId")
    draft_version: int = Field(alias="draftVersion", strict=True, gt=0, le=2_147_483_647)
    preparation_fingerprint: str | None = Field(default=None, alias="preparationFingerprint", pattern=PREPARATION_FINGERPRINT_RE)

    @model_validator(mode="after")
    def check_publication_criteria(self) -> IssuePublicationSelection:
        _validate_publication_selection(self.criteria, self.alternatives)
        if (
            any(item in SOLAR_OBJECTIVE_CRITERIA_BY_ID for item in self.criteria)
            and self.preparation_fingerprint is None
        ):
            raise ValueError("preparationFingerprint is required when solar criteria are selected.")
        return self


def publication_identity(principal: Principal, request: IssuePublicationSelection) -> dict[UUID, UUID]:
    # A missing optional field preserves legacy traditional UUIDs. A current
    # client-provided fingerprint binds traditional retries to the reviewed data.
    content = request.model_dump(mode="json", by_alias=True, exclude_none=True)
    identity = _fingerprint({"owner": principal.user_id, "request": content})
    return {
        item.project_id: uuid5(NAMESPACE_URL, f"cretevalley:issue-preparation:{identity}:{item.project_id}")
        for item in request.alternatives
    }


def publication_lock_key(principal: Principal, request: IssuePublicationSelection) -> int:
    identity = canonical_json_bytes({
        "owner": principal.user_id,
        "draft_id": str(request.draft_id),
        "draft_version": request.draft_version,
    })
    return int.from_bytes(hashlib.sha256(identity).digest()[:8], "big", signed=True)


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
    traditional_ids = [criterion_id for criterion_id in payload.criteria if criterion_id in CRITERION_BY_ID]
    solar_ids = [criterion_id for criterion_id in payload.criteria if criterion_id in SOLAR_OBJECTIVE_CRITERIA_BY_ID]
    comparison_selection = payload.model_copy(update={"criteria": traditional_ids})
    identities = publication_identity(principal, payload)
    publication_ids = list(identities.values())
    result_identities = identities
    legacy_identities = None
    if payload.preparation_fingerprint is not None and not solar_ids:
        legacy_request = payload.model_copy(update={"preparation_fingerprint": None})
        legacy_identities = publication_identity(principal, legacy_request)
    expected_identity_sets = [set(publication_ids)]
    if legacy_identities is not None:
        legacy_identity_set = set(legacy_identities.values())
        if legacy_identity_set != expected_identity_sets[0]:
            expected_identity_sets.append(legacy_identity_set)
    query_publication_ids = list(dict.fromkeys(
        publication_ids + (list(legacy_identities.values()) if legacy_identities is not None else [])
    ))
    # Both publication modes serialize on the same logical draft version.
    lock_key = publication_lock_key(principal, payload)

    try:
        async with connection.transaction():
            await connection.execute("SELECT pg_catalog.pg_advisory_xact_lock(%s)", (lock_key,))
            existing_cursor = await connection.execute(
                "SELECT id, source_project_id, publication_payload FROM gis.objective_comparison_publications "
                "WHERE owner_user_id = %s AND ("
                "(source_comparison_id = %s AND source_comparison_version = %s "
                "AND publication_payload->'source'->>'kind' = 'issue_preparation') OR id = ANY(%s))",
                (principal.user_id, payload.draft_id, payload.draft_version, query_publication_ids),
            )
            existing = await existing_cursor.fetchall()
            if existing:
                existing_by_id = {row["id"]: _json_document(row["publication_payload"]) for row in existing}
                existing_ids = set(existing_by_id)
                matching_identity = next(
                    (candidate for candidate in expected_identity_sets if candidate == existing_ids),
                    None,
                )
                if matching_identity is None:
                    if payload.preparation_fingerprint is not None and not solar_ids:
                        current_comparisons = await prepare_issue_comparisons(
                            connection, principal, comparison_selection, lock=True,
                        )
                        current_fingerprint_body = _preparation_fingerprint_payload(
                            principal, payload, current_comparisons, None,
                        )
                        if not hmac.compare_digest(
                            _preparation_fingerprint(current_fingerprint_body),
                            payload.preparation_fingerprint,
                        ):
                            raise HTTPException(status_code=409, detail={
                                "code": "preparation_changed",
                                "message": "La preparación cambió desde la revisión. Actualiza y revisa de nuevo los valores antes de publicar.",
                                "preparation_format_version": PREPARATION_FINGERPRINT_FORMAT,
                            })
                    raise HTTPException(status_code=409, detail={
                        "code": "publication_set_conflict",
                        "message": "This draft version already has a different or incomplete immutable GIS publication set.",
                    })
                if legacy_identities is not None and matching_identity == set(legacy_identities.values()):
                    result_identities = legacy_identities
                if solar_ids and any(
                    (document.get("preparation_identity") or {}).get("fingerprint") != payload.preparation_fingerprint
                    for document in existing_by_id.values()
                ):
                    raise HTTPException(status_code=409, detail={
                        "code": "preparation_fingerprint_conflict",
                        "message": "This draft version was already published from a different reviewed preparation.",
                    })
                if (
                    legacy_identities is not None
                    and existing_ids == set(legacy_identities.values())
                    and existing_ids != set(publication_ids)
                ):
                    # Publications made before traditional fingerprints were
                    # part of their UUID may be recovered only when the current
                    # review still matches both the supplied fingerprint and
                    # the immutable archived comparison.
                    comparisons = await prepare_issue_comparisons(
                        connection, principal, comparison_selection, lock=True,
                    )
                    fingerprint_body = _preparation_fingerprint_payload(
                        principal, payload, comparisons, None,
                    )
                    computed_fingerprint = _preparation_fingerprint(fingerprint_body)
                    if not hmac.compare_digest(computed_fingerprint, payload.preparation_fingerprint):
                        raise HTTPException(status_code=409, detail={
                            "code": "preparation_changed",
                            "message": "La preparación cambió desde la revisión. Actualiza y revisa de nuevo los valores antes de publicar.",
                            "preparation_format_version": PREPARATION_FINGERPRINT_FORMAT,
                        })
                    for project_id, comparison in comparisons.items():
                        legacy_document = existing_by_id[legacy_identities[project_id]]
                        archived_comparison = legacy_document.get("comparison")
                        if (
                            not isinstance(archived_comparison, dict)
                            or archived_comparison.get("content_fingerprint") != _comparison_fingerprint(comparison)
                        ):
                            raise HTTPException(status_code=409, detail={
                                "code": "preparation_fingerprint_conflict",
                                "message": "La publicación histórica no coincide con la preparación revisada actual.",
                            })
                published = existing_by_id
            else:
                comparisons = await prepare_issue_comparisons(connection, principal, comparison_selection, lock=True)
                solar_resolved = None
                if solar_ids:
                    project_rows = await connection.execute(
                        "SELECT owner_user_id FROM gis.projects WHERE id = ANY(%s)",
                        (sorted({item.project_id for item in payload.alternatives}),),
                    )
                    solar_principal = principal
                    if any(row["owner_user_id"] is None for row in await project_rows.fetchall()):
                        actor = await verified_dss_user(principal.user_id)
                        solar_principal = Principal(principal.user_id, actor["role"], principal.source)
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
                        connection, solar_principal, solar_alternatives, solar_ids,
                    )
                fingerprint_body = _preparation_fingerprint_payload(principal, payload, comparisons, solar_resolved)
                computed_fingerprint = _preparation_fingerprint(fingerprint_body)
                if (
                    payload.preparation_fingerprint is not None
                    and not hmac.compare_digest(computed_fingerprint, payload.preparation_fingerprint)
                ):
                    raise HTTPException(status_code=409, detail={
                        "code": "preparation_changed",
                        "message": "La preparación cambió desde la revisión. Actualiza y revisa de nuevo los valores antes de publicar.",
                        "preparation_format_version": PREPARATION_FINGERPRINT_FORMAT,
                    })
                solar_eligibility = _solar_publication_eligibility(solar_resolved, solar_ids)
                objective_ids = [criterion_id for criterion_id in payload.criteria if criterion_id in CRITERION_BY_ID]
                objective_eligibility = _objective_publication_eligibility(comparisons, payload, objective_ids)
                if not objective_eligibility["eligible"]:
                    raise HTTPException(status_code=422, detail={
                        "code": "objective_criteria_not_evaluable",
                        "message": "Hay criterios GIS seleccionados que no pueden evaluarse automáticamente en todas las alternativas.",
                        "reasons": objective_eligibility["reasons"],
                    })
                if solar_ids and not solar_eligibility["eligible"]:
                    raise HTTPException(status_code=422, detail={
                        "code": "solar_criteria_not_publishable",
                        "message": "Every selected solar criterion must be automatically evaluable for every selected GIS alternative.",
                        "reasons": solar_eligibility["reasons"],
                    })

                solar_snapshots = []
                preparation_identity = _preparation_identity(computed_fingerprint, fingerprint_body) if payload.criteria else None
                # Reviewed traditional selections use the same verified policy
                # contract as solar selections. Unreviewed legacy clients retain 1.1.
                use_policy_contract = bool(solar_ids or payload.preparation_fingerprint)
                if solar_ids:
                    solar_snapshots = await _publication_solar_snapshots(
                        connection, payload, comparisons, solar_resolved,
                    )
                    _merge_solar_publication_cells(comparisons, payload, solar_resolved)

                documents: dict[UUID, dict[str, Any]] = {}
                archived_bytes = 0
                for project_id, comparison in comparisons.items():
                    if any(
                        alternative["geometry_type"] not in CRITERION_BY_ID[candidate].geometry_types
                        for alternative in comparison["alternatives"] for candidate in traditional_ids
                    ):
                        raise HTTPException(status_code=422, detail="The selected criteria must support every geometry type.")
                    if solar_ids:
                        comparison["solar_catalog_version"] = SOLAR_OBJECTIVE_CATALOG_VERSION
                    fingerprint = _comparison_fingerprint(comparison)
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
                    project_solar_snapshots = [
                        item for item in solar_snapshots if item["project_id"] == str(project_id)
                    ]
                    document = publication_document(
                        comparison, source, geometry_rows, analyses,
                        solar_analyses=project_solar_snapshots,
                        solar_compatibility=(fingerprint_body["solar_global_compatibility"] if solar_ids else None),
                        preparation_identity=preparation_identity if use_policy_contract else None,
                    )
                    if not use_policy_contract:
                        document["publication_schema_version"] = "objective-comparison-publication-1.1"
                    _assert_response_size(document)
                    archived_bytes += len(canonical_json_bytes(document))
                    if archived_bytes > 8 * 1024 * 1024 - 4096:
                        raise HTTPException(status_code=413, detail="The combined publications exceed the Issue size limit.")
                    documents[project_id] = document

                # All documents, limits and cross-project identities are checked
                # before the first append-only insert. The transaction is atomic.
                published = {}
                for project_id, document in documents.items():
                    publication_id = identities[project_id]
                    await connection.execute(
                        "INSERT INTO gis.objective_comparison_publications "
                        "(id, source_project_id, source_comparison_id, source_comparison_version, content_fingerprint, publication_payload, owner_user_id) "
                        "VALUES (%s, %s, %s, %s, %s, %s, %s)",
                        (publication_id, project_id, payload.draft_id, payload.draft_version, _fingerprint(document), Jsonb(document), principal.user_id),
                    )
                    published[publication_id] = document
            result_ids = list(result_identities.values())
            body = {"publications": [_draft_publication_result(item, published[item]) for item in result_ids]}
            _assert_response_size(body)
    except Error as error:
        raise _database_error(error) from error
    response.headers["Cache-Control"] = "no-store"
    return body
