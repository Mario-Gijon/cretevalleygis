"""Server-calculated, revision-bound objective comparison workspaces."""

from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any
from uuid import UUID, uuid4

import psycopg
from fastapi import APIRouter, Depends, Header, HTTPException, Request, Response, status
from pydantic import BaseModel, ConfigDict, Field, StrictStr, model_validator
from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from app.analysis_persistence import _persistent_analysis_algorithm_compatible, canonical_json_bytes, geometry_sha256
from app.database import api_connection
from app.auth import Principal, can_access_owned_resource, verified_dss_user
from app.objective_criteria import (
    CRITERION_BY_ID,
    OBJECTIVE_CRITERIA_CATALOG_VERSION,
    analysis_variable,
    criterion_value,
    catalog_response,
    evaluation_policy,
    OBJECTIVE_EVALUATION_POLICY_VERSION,
)


router = APIRouter(tags=["objective comparisons"])
MAX_GEOMETRY_BYTES = 512 * 1024
MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024
MAX_RESPONSE_BYTES = 6 * 1024 * 1024
# Bound matrix allocation independently from the number of definitions in the catalog.
MAX_MATRIX_CELLS = 20_000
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
    alternatives: list[ObjectiveAlternative] = Field(min_length=1)
    criteria: list[StrictStr] = Field(min_length=1)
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
        "effective_valid_coverage_percent": quality.get("effective_valid_coverage_percent"),
        "coverage_state": quality.get("coverage_state"),
        "coverage_method": quality.get("coverage_method"),
        "center_sample_surface_estimate_percent": quality.get("center_sample_surface_estimate_percent"),
        "valid_pixel_fraction_of_included_percent": quality.get("valid_pixel_fraction_of_included_percent"),
        "valid_pixel_count": quality.get("valid_pixel_count"),
        "included_pixel_count": quality.get("included_pixel_count"),
        "valid_surface_area_m2": quality.get("valid_surface_area_m2"),
        "representativeness": quality.get("representativeness"),
        "direction_pixel_count": quality.get("direction_pixel_count"),
        "raster_footprint_coverage_percent": quality.get("raster_footprint_coverage_percent"),
        "resolution_m": quality.get("resolution_m"),
        "crs": quality.get("crs"),
        "source": quality.get("source"),
        "source_version": quality.get("source_version"),
        "source_date": quality.get("source_date"),
        "source_reference_period": quality.get("source_reference_period"),
        "technical_generation_timestamp": quality.get("technical_generation_timestamp"),
        "nodata": quality.get("nodata"),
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
    geometry = geometry_row["geometry_object"]
    geometry_compatible = geometry["type"] in criterion.geometry_types
    analysis_result = analysis["result_payload"] if analysis else None
    value = criterion_value(criterion, geometry, analysis_result) if geometry_compatible else None
    dependency = criterion.dependencies[0] if criterion.dependencies else None
    variable = analysis_variable(analysis_result, dependency) if dependency else None

    policy = evaluation_policy(criterion_id)
    if not geometry_compatible:
        cell_status = "incompatible"
        data_status = "incompatible"
        quality = None
    elif dependency is None:
        cell_status = "available" if value is not None else "insufficient_data"
        data_status = "available" if value is not None else "insufficient_data"
        quality = None
    elif incompatible:
        cell_status = "incompatible"
        data_status = "incompatible"
        value = None
        quality = None
    elif analysis is None:
        cell_status = "incompatible" if incompatible else "pending"
        data_status = "incompatible" if incompatible else "pending"
        value = None
        quality = None
    elif analysis["data_status"] == "no_valid_data" or (isinstance(variable, dict) and variable.get("status") == "no_data") or value is None:
        cell_status = "insufficient_data"
        data_status = "insufficient_data"
        if value is None:
            value = None
        quality = _quality(variable)
    elif isinstance(variable, dict) and variable.get("status") == "partial_data" and not (
        isinstance(variable.get("quality"), dict)
        and variable["quality"].get("coverage_state") == "unverified"
    ):
        cell_status = "partial_data"
        data_status = "partial_data"
        quality = _quality(variable)
    elif isinstance(variable, dict) and (
        variable.get("status") == "coverage_unverified"
        or isinstance(variable.get("quality"), dict)
        and variable["quality"].get("coverage_state") == "unverified"
    ):
        # Keep a measured value available for consultation, while explicitly
        # preventing unknown coverage from becoming a complete/evaluable cell.
        cell_status = "available"
        data_status = "coverage_unverified"
        quality = _quality(variable)
    else:
        cell_status = "available"
        data_status = "available"
        quality = _quality(variable)

    # Directional aspect percentages have no physical meaning on a completely
    # flat surface. The flat-area proportion remains a separate valid criterion.
    if (criterion_id.startswith("aspect-") and criterion_id != "aspect-flat-percent"
        and cell_status == "available" and isinstance(quality, dict)
        and quality.get("direction_pixel_count") == 0):
        cell_status = "not_applicable"
        data_status = "not_applicable"
        value = None

    evaluation_reason: str | None = None
    if not geometry_compatible:
        evaluation_reason = "geometry_incompatible"
    elif dependency is None:
        evaluation_reason = None if value is not None else "missing_reference_value"
    elif cell_status == "pending":
        evaluation_reason = "analysis_pending"
    elif cell_status == "incompatible":
        evaluation_reason = "analysis_configuration_incompatible"
    elif cell_status == "not_applicable":
        evaluation_reason = "physical_variable_undefined"
    elif cell_status == "insufficient_data":
        evaluation_reason = "insufficient_data"
    elif cell_status == "partial_data":
        coverage_state = (quality or {}).get("coverage_state")
        evaluation_reason = "coverage_unverified" if coverage_state == "unverified" else "incomplete_coverage"
    elif not isinstance(quality, dict) or quality.get("coverage_state") != "complete":
        evaluation_reason = "coverage_unverified" if isinstance(quality, dict) and quality.get("coverage_state") == "unverified" else "incomplete_coverage"
    elif int(quality.get("valid_pixel_count") or 0) < int(policy["minimum_valid_samples"]):
        evaluation_reason = "insufficient_representative_samples"
    elif policy["requires_directional_samples"] and int(quality.get("direction_pixel_count") or 0) == 0:
        evaluation_reason = "physical_variable_undefined"

    evaluation_eligible = evaluation_reason is None and value is not None
    if evaluation_reason is None and not evaluation_eligible:
        evaluation_reason = "missing_reference_value"

    provenance: dict[str, Any] = {
        "method": criterion.method if dependency is None else "stored-zonal-statistics-and-pixel-counts",
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "criterion_definition_version": criterion.definition_version,
        "evaluation_policy_id": policy["policy_id"],
        "evaluation_policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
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
            "calculated_at": _iso(analysis.get("calculated_at")),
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
        "eligibility_policy_id": policy["policy_id"],
        "eligibility_policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
        "value": value,
        "reference_value": value,
        "evaluation_value": value if evaluation_eligible else None,
        "evaluation_eligible": evaluation_eligible,
        "evaluation_reason": evaluation_reason,
        "data_status": data_status,
        "representativeness": (quality or {}).get("representativeness") if quality else None,
        "comparability": {"state": "comparable", "reason": None},
        "unit": criterion.unit,
        "status": cell_status,
        "quality": quality,
        "provenance": provenance,
    }


def _resolution_signature(value: Any) -> tuple[float, float] | None:
    if not isinstance(value, dict):
        return None
    x, y = value.get("x"), value.get("y")
    if (isinstance(x, bool) or not isinstance(x, (int, float)) or not math.isfinite(x)
        or isinstance(y, bool) or not isinstance(y, (int, float)) or not math.isfinite(y)):
        return None
    return round(float(x), 6), round(float(y), 6)


def _comparison_version_signature(value: Any) -> Any:
    """Normalize zonal schema labels whose only change was coverage accounting.

    Zonal 1.2–1.4 retain the same pixel-center samples and numeric statistics;
    their differences concern footprint coverage measurement/classification,
    which is evaluated per cell below. Keep the rest of each version string so
    derivative or terrain-preparation changes still require review.
    """
    if not isinstance(value, str):
        return value
    value = re.sub(
        r"^terrain-zonal-1\.(?:2|3|4)(?=-)",
        "terrain-zonal-pixel-center-statistics-v1",
        value,
    )
    return re.sub(
        r"^zonal:1\.(?:2|3|4)(?=;)",
        "zonal:pixel-center-statistics-v1",
        value,
    )


def _mark_cross_alternative_incomparability(
    alternatives: list[dict[str, Any]], criterion_ids: list[str]
) -> None:
    """Resolve scientific comparability without changing spatial data status."""
    compared_fields = {
        "resolution_m": lambda cell: _resolution_signature((cell.get("quality") or {}).get("resolution_m")),
        "source": lambda cell: (cell.get("quality") or {}).get("source"),
        "source_version": lambda cell: (cell.get("quality") or {}).get("source_version"),
        "source_date": lambda cell: (cell.get("quality") or {}).get("source_date"),
        "source_reference_period": lambda cell: (cell.get("quality") or {}).get("source_reference_period"),
        "analysis_schema_version": lambda cell: _comparison_version_signature(
            (cell.get("provenance") or {}).get("analysis_schema_version")
        ),
        "analysis_algorithm_version": lambda cell: _comparison_version_signature(
            (cell.get("provenance") or {}).get("analysis_algorithm_version")
        ),
    }
    for criterion_id in criterion_ids:
        definition = CRITERION_BY_ID[criterion_id]
        if not definition.dependencies:
            continue
        cells = [
            cell
            for alternative in alternatives
            for cell in alternative.get("cells", [])
            if cell.get("criterion_id") == criterion_id
            and cell.get("status") in {"available", "partial_data"}
            and isinstance(cell.get("reference_value", cell.get("value")), (int, float))
            and not isinstance(cell.get("reference_value", cell.get("value")), bool)
            and math.isfinite(cell.get("reference_value", cell.get("value")))
        ]
        if len(cells) < 2:
            continue
        different_fields = []
        for field, read_value in compared_fields.items():
            values = [read_value(cell) for cell in cells]
            known_values = [value for value in values if value is not None]
            if len(known_values) > 1 and len(set(known_values)) > 1:
                different_fields.append(field)
        if not different_fields:
            continue
        warning = "Las alternativas usan distintas procedencias científicas en: " + ", ".join(different_fields) + "."
        for cell in cells:
            cell["evaluation_eligible"] = False
            cell["evaluation_value"] = None
            cell["evaluation_reason"] = "incomparable_scientific_sources"
            cell["comparability"] = {
                "state": "incompatible",
                "reason": "different_scientific_sources",
                "different_properties": different_fields,
                "message": warning,
            }
            quality = cell.get("quality")
            if isinstance(quality, dict):
                quality["comparability"] = {
                    "status": "incompatible",
                    "different_properties": different_fields,
                }
            provenance = cell.get("provenance")
            if isinstance(provenance, dict):
                provenance["comparability"] = "incompatible"


async def _calculate(
    connection: AsyncConnection,
    project_id: UUID,
    payload: ObjectiveComparisonRequest,
    *,
    lock_geometries: bool,
    geometries: dict[UUID, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if len(payload.alternatives) * len(payload.criteria) > MAX_MATRIX_CELLS:
        raise HTTPException(status_code=413, detail=(
            f"The comparison exceeds the technical matrix limit of {MAX_MATRIX_CELLS} cells."
        ))
    if geometries is None:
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
    _mark_cross_alternative_incomparability(alternatives, payload.criteria)
    return {
        "schema_version": "objective-comparison-1.2",
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "project_id": str(project_id),
        "criteria": [CRITERION_BY_ID[criterion_id].as_dict() for criterion_id in payload.criteria],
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


def _json_document(value: Any) -> Any:
    return json.loads(value) if isinstance(value, str) else value


def _publication_criteria(document: dict[str, Any]) -> list[dict[str, Any]]:
    saved_definitions = document.get("criteria")
    if isinstance(saved_definitions, list) and len(saved_definitions) == len(document["selection"]["criteria"]):
        return saved_definitions
    # Comparisons saved before this schema addition did not contain full
    # definitions. Preserve every field that was stored and fill names only
    # from an exactly matching current definition version.
    by_id: dict[str, dict[str, Any]] = {}
    for alternative in document.get("alternatives", []):
        for cell in alternative.get("cells", []):
            by_id.setdefault(cell["criterion_id"], cell)
    result = []
    for criterion_id in document["selection"]["criteria"]:
        cell = by_id.get(criterion_id, {})
        current = CRITERION_BY_ID.get(criterion_id)
        if current and current.definition_version == cell.get("definition_version"):
            result.append(current.as_dict())
        else:
            result.append({
                "id": criterion_id,
                "name": criterion_id,
                "description": "Definición archivada no disponible en el catálogo actual.",
                "category": "archived",
                "unit": cell.get("unit", ""),
                "dependencies": [],
                "method": cell.get("provenance", {}).get("method", "unknown"),
                "definition_version": cell.get("definition_version", "unknown"),
                "definition_available": False,
            })
    return result


def _has_current_objective_policy(document: dict[str, Any]) -> bool:
    if (document.get("schema_version") != "objective-comparison-1.2"
        or document.get("catalog_version") != OBJECTIVE_CRITERIA_CATALOG_VERSION):
        return False
    criterion_ids = document.get("selection", {}).get("criteria", [])
    for alternative in document.get("alternatives", []):
        by_id = {cell.get("criterion_id"): cell for cell in alternative.get("cells", [])}
        for criterion_id in criterion_ids:
            cell = by_id.get(criterion_id)
            policy = evaluation_policy(criterion_id)
            if (not isinstance(cell, dict)
                or cell.get("eligibility_policy_id") != policy["policy_id"]
                or cell.get("eligibility_policy_version") != OBJECTIVE_EVALUATION_POLICY_VERSION
                or cell.get("reference_value") != cell.get("value")
                or not isinstance(cell.get("evaluation_eligible"), bool)
                or (cell.get("evaluation_eligible") is True
                    and (cell.get("evaluation_value") != cell.get("reference_value")
                         or isinstance(cell.get("evaluation_value"), bool)
                         or not isinstance(cell.get("evaluation_value"), (int, float))
                         or not math.isfinite(cell["evaluation_value"])))
                or (cell.get("evaluation_eligible") is False and cell.get("evaluation_value") is not None)):
                return False
    return True


async def _publication_analysis_snapshots(
    connection: AsyncConnection,
    document: dict[str, Any],
) -> list[dict[str, Any]]:
    selected: dict[str, dict[str, Any]] = {}
    for alternative in document.get("alternatives", []):
        analysis_id = alternative.get("analysis_id")
        if analysis_id:
            selected[analysis_id] = alternative
    if not selected:
        return []
    ids = [UUID(value) for value in sorted(selected)]
    cursor = await connection.execute(
        "SELECT id, geometry_id, geometry_revision, analysis_type, analysis_job_id, "
        "analysis_schema_version, analysis_algorithm_version, source, resolution_m, "
        "horizontal_crs, data_status, result_payload, provenance, geometry_fingerprint, "
        "result_fingerprint, calculated_at, created_at "
        "FROM gis.geometry_analyses WHERE id = ANY(%s) ORDER BY id",
        (ids,),
    )
    rows = {str(row["id"]): row for row in await cursor.fetchall()}
    snapshots: list[dict[str, Any]] = []
    for analysis_id in sorted(selected):
        alternative = selected[analysis_id]
        row = rows.get(analysis_id)
        if row is None:
            snapshots.append({
                "analysis_id": analysis_id,
                "geometry_id": alternative["geometry_id"],
                "geometry_revision": alternative["geometry_revision"],
                "availability": "unavailable_at_publication",
                "result_fingerprint": alternative.get("analysis_result_fingerprint"),
            })
            continue
        snapshots.append({
            "analysis_id": analysis_id,
            "geometry_id": str(row["geometry_id"]),
            "geometry_revision": row["geometry_revision"],
            "availability": "available",
            "analysis_type": row["analysis_type"],
            "analysis_job_id": row["analysis_job_id"],
            "analysis_schema_version": row["analysis_schema_version"],
            "analysis_algorithm_version": row["analysis_algorithm_version"],
            "source": row["source"],
            "resolution_m": row["resolution_m"],
            "horizontal_crs": row["horizontal_crs"],
            "data_status": row["data_status"],
            "result_payload": _json_document(row["result_payload"]),
            "provenance": _json_document(row["provenance"]),
            "geometry_fingerprint": row["geometry_fingerprint"].strip(),
            "result_fingerprint": row["result_fingerprint"].strip(),
            "calculated_at": _iso(row["calculated_at"]),
            "created_at": _iso(row["created_at"]),
        })
    return snapshots


def _publication_freshness(document: dict[str, Any], geometry_rows: dict[UUID, dict[str, Any]], analysis_snapshots: list[dict[str, Any]]) -> dict[str, Any]:
    geometry_states = []
    for alternative in document.get("alternatives", []):
        geometry_id = UUID(alternative["geometry_id"])
        row = geometry_rows.get(geometry_id)
        geometry_states.append({
            "geometry_id": str(geometry_id),
            "stored_revision": alternative["geometry_revision"],
            "current_revision": row["geometry_revision"] if row else None,
            "state": "missing" if row is None else (
                "current" if row["geometry_revision"] == alternative["geometry_revision"] else "revision_changed"
            ),
        })
    analyses = [{
        "analysis_id": item["analysis_id"],
        "availability": item["availability"],
        "geometry_id": item["geometry_id"],
        "geometry_revision": item["geometry_revision"],
        "result_fingerprint": item.get("result_fingerprint"),
    } for item in analysis_snapshots]
    return {"geometries": geometry_states, "analyses": analyses}


def publication_document(
    document: dict[str, Any], source: dict[str, Any], geometry_rows: dict[UUID, dict[str, Any]],
    analyses: list[dict[str, Any]],
    *,
    solar_analyses: list[dict[str, Any]] | None = None,
    solar_compatibility: dict[str, Any] | None = None,
    preparation_identity: dict[str, Any] | None = None,
) -> dict[str, Any]:
    cells = [cell for alternative in document["alternatives"] for cell in alternative["cells"]]
    solar_cells = [
        cell for cell in cells
        if (cell.get("provenance") or {}).get("source_kind") == "solar_analysis_snapshot"
    ]
    null_value_count = sum(cell.get("value") is None for cell in cells)
    partial_value_count = sum(cell.get("status") == "partial_data" for cell in cells)
    completeness = {
        "alternative_count": len(document["alternatives"]),
        "criterion_count": len(document["selection"]["criteria"]),
        "cell_count": len(cells),
        "null_value_count": null_value_count,
        "partial_value_count": partial_value_count,
        "evaluation_ineligible_count": sum(cell.get("evaluation_eligible") is not True for cell in cells),
        "incomplete_coverage_count": sum(cell.get("data_status") == "partial_data" for cell in cells),
        "coverage_unverified_count": sum(cell.get("data_status") == "coverage_unverified" for cell in cells),
        "pending_data_count": sum(cell.get("data_status") == "pending" for cell in cells),
        "insufficient_data_count": sum(cell.get("data_status") == "insufficient_data" for cell in cells),
        "incomparable_count": sum((cell.get("comparability") or {}).get("state") == "incompatible" for cell in cells),
        "not_applicable_count": sum(cell.get("status") == "not_applicable" for cell in cells),
        "analysis_count": len(analyses),
        "analysis_results_available": sum(item["availability"] == "available" for item in analyses),
        "analysis_results_unavailable": sum(item["availability"] != "available" for item in analyses),
        "partial": any(
            cell.get("data_status") in {"partial_data", "pending"}
            or cell.get("status") in {"partial_data", "pending"}
            for cell in cells
        )
        or any(item["availability"] != "available" for item in analyses),
    }
    result = {
        "publication_schema_version": "objective-comparison-publication-1.3",
        "source": source,
        "criteria": _publication_criteria(document),
        "comparison": document,
        "analyses": analyses,
        "freshness_at_publication": _publication_freshness(document, geometry_rows, analyses),
        "completeness": completeness,
    }
    if solar_cells:
        snapshots = solar_analyses or []
        completeness.update({
            # analysis_count remains the count of topographic jobs in analyses.
            "solar_cell_count": len(solar_cells),
            "solar_snapshot_count": len(snapshots),
            "solar_evaluation_eligible_count": sum(
                cell.get("evaluation_eligible") is True and cell.get("evaluation_value") is not None
                for cell in solar_cells
            ),
            "solar_single_cell_warning_count": sum(
                ((cell.get("quality") or {}).get("representativeness") or {}).get("state") == "single_cell"
                for cell in solar_cells
            ),
        })
        result.update({"solar_analyses": snapshots, "solar_compatibility": solar_compatibility or {}})
    if preparation_identity is not None:
        result["preparation_identity"] = preparation_identity
    return result


def _publication_summary(row: dict[str, Any]) -> dict[str, Any]:
    payload = _json_document(row["publication_payload"])
    return {
        "id": str(row["id"]),
        "created_at": _iso(row["created_at"]),
        "content_fingerprint": row["content_fingerprint"].strip(),
        "publication_schema_version": payload["publication_schema_version"],
        "source": payload["source"],
        "completeness": payload["completeness"],
    }


@router.post("/api/projects/{project_id}/objective-comparison/publications", status_code=status.HTTP_201_CREATED)
async def create_objective_comparison_publication(
    project_id: UUID,
    response: Response,
    request: Request,
    if_match: str | None = Header(default=None, alias="If-Match"),
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    if if_match is None:
        raise HTTPException(status_code=428, detail="If-Match with the saved comparison ETag is required.")
    match = ETAG_RE.fullmatch(if_match)
    if match is None:
        raise HTTPException(status_code=400, detail="If-Match must contain the strong comparison ETag.")
    try:
        async with connection.transaction():
            await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            project_cursor = await connection.execute(
                "SELECT id, owner_user_id FROM gis.projects WHERE id = %s FOR SHARE", (project_id,)
            )
            project_row = await project_cursor.fetchone()
            if project_row is None:
                raise HTTPException(status_code=404, detail="Project not found.")
            principal: Principal = request.state.principal
            cursor = await connection.execute(
                "SELECT id, catalog_version, comparison_payload, content_fingerprint, version, created_at, updated_at "
                "FROM gis.objective_comparisons WHERE project_id = %s FOR SHARE", (project_id,)
            )
            saved = await cursor.fetchone()
            if saved is None:
                raise HTTPException(status_code=404, detail="No objective comparison has been saved for this project.")
            if int(match.group(1)) != saved["version"]:
                raise HTTPException(status_code=412, detail="The comparison changed since it was read.")
            document = _json_document(saved["comparison_payload"])
            document = {**document, "content_fingerprint": saved["content_fingerprint"].strip()}
            if not _has_current_objective_policy(document):
                raise HTTPException(status_code=409, detail={
                    "code": "comparison_review_required",
                    "message": "Recalcula y revisa la comparación con la política de elegibilidad actual antes de publicarla.",
                })
            geometry_ids = [UUID(item["geometry_id"]) for item in document["selection"]["alternatives"]]
            geometry_cursor = await connection.execute(
                "SELECT id, geometry_revision FROM gis.geometries WHERE project_id = %s AND id = ANY(%s)",
                (project_id, geometry_ids),
            )
            geometry_rows = {row["id"]: row for row in await geometry_cursor.fetchall()}
            analyses = await _publication_analysis_snapshots(connection, document)
            source = {
                "project_id": str(project_id),
                "comparison_id": str(saved["id"]),
                "comparison_version": saved["version"],
                "comparison_fingerprint": saved["content_fingerprint"].strip(),
                "comparison_schema_version": document.get("schema_version"),
                "catalog_version": saved["catalog_version"],
                "comparison_created_at": _iso(saved["created_at"]),
                "comparison_updated_at": _iso(saved["updated_at"]),
            }
            publication_payload = publication_document(document, source, geometry_rows, analyses)
            _assert_response_size(publication_payload)
            fingerprint = _fingerprint(publication_payload)
            publication_id = uuid4()
            insert = await connection.execute(
                "INSERT INTO gis.objective_comparison_publications "
                "(id, source_project_id, source_comparison_id, source_comparison_version, content_fingerprint, publication_payload, owner_user_id) "
                "VALUES (%s, %s, %s, %s, %s, %s, %s) RETURNING created_at",
                (publication_id, project_id, saved["id"], saved["version"], fingerprint, Jsonb(publication_payload), project_row["owner_user_id"] or principal.user_id),
            )
            created_at = _iso((await insert.fetchone())["created_at"])
            body = {"id": str(publication_id), "created_at": created_at,
                    "content_fingerprint": fingerprint, **publication_payload}
            # Check the complete response before committing the append-only row.
            _assert_response_size(body)
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_error(error) from error
    response.headers["Cache-Control"] = "no-store"
    response.headers["ETag"] = f'"{publication_id}"'
    response.headers["Location"] = f"/api/objective-comparison-publications/{publication_id}"
    return body


@router.get("/api/projects/{project_id}/objective-comparison/publications")
async def list_objective_comparison_publications(
    project_id: UUID,
    response: Response,
    request: Request,
    limit: int = 20,
    offset: int = 0,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    principal: Principal = request.state.principal
    if not 1 <= limit <= 100 or offset < 0:
        raise HTTPException(status_code=422, detail="Publication pagination is out of range.")
    try:
        cursor = await connection.execute(
            "SELECT id, created_at, content_fingerprint, publication_payload "
            "FROM gis.objective_comparison_publications WHERE source_project_id = %s "
            "AND (owner_user_id = %s OR (%s = 'admin' AND owner_user_id IS NULL)) "
            "AND (publication_payload->'source'->>'kind') IS DISTINCT FROM 'issue_preparation' "
            "ORDER BY created_at DESC, id DESC OFFSET %s LIMIT %s",
            (project_id, principal.user_id, principal.role, offset, limit + 1),
        )
        rows = await cursor.fetchall()
    except psycopg.Error as error:
        raise _database_error(error) from error
    has_more = len(rows) > limit
    items = [_publication_summary(row) for row in rows[:limit]]
    body = {"items": items, "limit": limit, "offset": offset, "has_more": has_more,
            "next_offset": offset + limit if has_more else None}
    response.headers["Cache-Control"] = "no-store"
    return body


@router.get("/api/objective-comparison-publications/{publication_id}")
async def get_objective_comparison_publication(
    publication_id: UUID,
    response: Response,
    request: Request,
    connection: AsyncConnection = Depends(get_database),
) -> dict[str, Any]:
    principal: Principal = request.state.principal
    try:
        cursor = await connection.execute(
            "SELECT id, owner_user_id, created_at, content_fingerprint, publication_payload "
            "FROM gis.objective_comparison_publications WHERE id = %s", (publication_id,)
        )
        row = await cursor.fetchone()
    except psycopg.Error as error:
        raise _database_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Publication not found.")
    if not can_access_owned_resource(row["owner_user_id"], principal):
        raise HTTPException(status_code=404, detail="Publication not found.")
    body = {"id": str(row["id"]), "created_at": _iso(row["created_at"]),
            "content_fingerprint": row["content_fingerprint"].strip(),
            **_json_document(row["publication_payload"])}
    _assert_response_size(body)
    response.headers["Cache-Control"] = "no-store"
    response.headers["ETag"] = f'"{row["id"]}"'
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
