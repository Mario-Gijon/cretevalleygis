"""Read-only GIS snapshots for DSS issues, authorized by the DSS service."""

from __future__ import annotations

import asyncio
import json
import math
import os
import re
import urllib.error
import urllib.request
from typing import Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request, Response

from app.database import DatabaseUnavailable, api_connection
from app.terrain_model import DEFAULT_MAX_DIMENSION, MAX_MAX_DIMENSION, MIN_MAX_DIMENSION

router = APIRouter()
OBJECT_ID_RE = re.compile(r"^[0-9a-f]{24}$", re.IGNORECASE)
MAX_CONTEXT_BYTES = 8 * 1024 * 1024
ANALYSIS_ID_RE = re.compile(r"^[0-9a-f]{16}$", re.IGNORECASE)
SOLAR_CRITERION_IDS = {
    "solar-irradiation-mean-pvgis6-era5-horizontal-2014-2024",
    "solar-irradiation-mean-pvgis6-era5-optimal-2014-2024",
    "solar-irradiation-mean-pvgis6-sarah3-horizontal-2014-2024",
    "solar-irradiation-mean-pvgis6-sarah3-optimal-2014-2024",
}
SHA256_RE = re.compile(r"^[a-f0-9]{64}$")


def _decision_result(value: Any) -> dict[str, Any] | None:
    """Validate the optional, model-independent saved decision view."""
    if value is None:
        return None

    def finite_number(number: Any) -> bool:
        return type(number) in (int, float) and math.isfinite(number)

    if not isinstance(value, dict) or value.get("version") != 1 or not isinstance(value.get("ranking"), list) or not isinstance(value.get("criteria"), list):
        raise HTTPException(status_code=502, detail="DSS returned an invalid decision result.")
    ranking = value["ranking"]
    criteria = value["criteria"]
    if "discriminates" in value and type(value["discriminates"]) is not bool:
        raise HTTPException(status_code=502, detail="DSS returned invalid decision diagnostics.")
    if any(not isinstance(item, dict) or not isinstance(item.get("alternativeId"), str)
           or not isinstance(item.get("name"), str) or not finite_number(item.get("score"))
           or type(item.get("rank")) is not int or item["rank"] < 1 for item in ranking):
        raise HTTPException(status_code=502, detail="DSS returned an invalid decision ranking.")
    if any(not isinstance(item, dict) or not isinstance(item.get("id"), str)
           or not isinstance(item.get("name"), str) or item.get("evaluationMode") not in ("objective", "expert")
           or not finite_number(item.get("weight")) or not 0 <= item["weight"] <= 1
           or not (item.get("unit") is None or isinstance(item.get("unit"), str)) for item in criteria):
        raise HTTPException(status_code=502, detail="DSS returned invalid decision criteria.")
    return {
        "version": 1,
        **({"discriminates": value["discriminates"]} if "discriminates" in value else {}),
        "ranking": [{key: item[key] for key in ("alternativeId", "name", "score", "rank")} for item in ranking],
        "criteria": [{key: item.get(key) for key in ("id", "name", "type", "evaluationMode", "unit", "weight")} for item in criteria],
    }


async def _dss_issue_context(issue_id: str, actor_id: str) -> dict[str, Any]:
    token = os.environ.get("GIS_SERVICE_TOKEN", "")
    base = os.environ.get("DSS_GIS_ISSUE_CONTEXT_URL", "").rstrip("/")
    if not base or len(token) < 24:
        raise HTTPException(status_code=503, detail="DSS issue access is not configured.")
    request = urllib.request.Request(
        f"{base}/{issue_id}/alternatives",
        headers={
            "X-GIS-Service-Token": token,
            "X-GIS-Actor-User": actor_id,
            "Accept": "application/json",
        },
    )
    try:
        response = await asyncio.to_thread(urllib.request.urlopen, request, timeout=5)
        payload = json.loads(response.read(MAX_CONTEXT_BYTES + 1))
    except urllib.error.HTTPError as error:
        if error.code in (401, 403, 404):
            raise HTTPException(status_code=error.code, detail="This DSS issue is not available to the current user.") from error
        raise HTTPException(status_code=503, detail="DSS could not provide this issue context.") from error
    except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as error:
        raise HTTPException(status_code=503, detail="DSS is temporarily unavailable.") from error
    if len(json.dumps(payload, separators=(",", ":")).encode("utf-8")) > MAX_CONTEXT_BYTES:
        raise HTTPException(status_code=413, detail="The issue context is too large to display.")
    if payload.get("success") is not True or not isinstance(payload.get("data"), dict):
        raise HTTPException(status_code=502, detail="DSS returned an invalid issue context.")
    return payload["data"]


async def _authorized_issue_context(issue_id: str, request: Request) -> dict[str, Any]:
    principal = getattr(request.state, "principal", None)
    if principal is None or principal.source != "dss_cookie":
        raise HTTPException(status_code=401, detail="A valid DSS user session is required.")
    if not OBJECT_ID_RE.fullmatch(issue_id):
        raise HTTPException(status_code=404, detail="DSS issue not found.")
    return await _dss_issue_context(issue_id, principal.user_id)


def _check_frozen_reference(source: dict[str, Any], document: dict[str, Any], candidate: dict[str, Any]) -> None:
    publication = document.get("source", {})
    expected = {
        "projectId": publication.get("project_id"),
        "geometryType": candidate.get("geometry_type") or candidate.get("geometry_snapshot", {}).get("type"),
        "geometryRevision": candidate.get("geometry_revision"),
        "geometryFingerprint": candidate.get("geometry_fingerprint"),
    }
    if any(source.get(field) is not None and source[field] != actual for field, actual in expected.items()):
        raise HTTPException(status_code=409, detail="A frozen geographic reference no longer matches the Issue.")


def _issue_solar_references(context: dict[str, Any], alternative_id: str) -> list[dict[str, Any]]:
    references: list[dict[str, Any]] = []
    for criterion in context.get("criteria", []):
        if not isinstance(criterion, dict) or criterion.get("criterionId") not in SOLAR_CRITERION_IDS:
            continue
        for value in criterion.get("values", []):
            if not isinstance(value, dict) or value.get("alternativeId") != alternative_id:
                continue
            numeric = value.get("value")
            if value.get("status") != "available" \
                    or isinstance(numeric, bool) or not isinstance(numeric, (int, float)) or not math.isfinite(numeric):
                raise HTTPException(status_code=409, detail="A frozen solar Issue value is unavailable or inconsistent.")
            provenance = value.get("provenance")
            if not isinstance(provenance, dict) or provenance.get("kind") != "solar_analysis_snapshot" \
                    or provenance.get("criterionId") != criterion.get("criterionId"):
                raise HTTPException(status_code=409, detail="The frozen solar Issue reference is missing its exact provenance.")
            references.append({
                "criterionId": criterion["criterionId"],
                "geometryId": value.get("geometryId"),
                "value": numeric,
                "provenance": provenance,
            })
    return references


def _validate_issue_solar_publication(
    reference: dict[str, Any], source: dict[str, Any], geometry_id: str,
    publication: dict[str, Any],
) -> dict[str, Any]:
    provenance = reference["provenance"]
    publication_id = provenance.get("publicationId")
    snapshot_id = provenance.get("snapshotId")
    if publication.get("publication_schema_version") not in {
        "objective-comparison-publication-1.2", "objective-comparison-publication-1.3"
    } \
            or str(publication.get("id")) != publication_id \
            or reference.get("geometryId") != geometry_id:
        raise HTTPException(status_code=409, detail="The referenced solar publication does not match the Issue source.")

    project_id = publication.get("source", {}).get("project_id")
    if not project_id or project_id != provenance.get("projectId") \
            or (source.get("projectId") is not None and project_id != source.get("projectId")):
        raise HTTPException(status_code=409, detail="The solar project does not match the frozen Issue alternative.")

    candidate = next((item for item in publication.get("comparison", {}).get("alternatives", [])
                      if isinstance(item, dict) and str(item.get("geometry_id")) == geometry_id), None)
    expected_revision = source.get("geometryRevision")
    expected_fingerprint = source.get("geometryFingerprint")
    if candidate is None or not isinstance(candidate.get("geometry_snapshot"), dict) \
            or candidate.get("geometry_revision") != expected_revision \
            or candidate.get("geometry_fingerprint") != expected_fingerprint \
            or provenance.get("geometryRevision") != expected_revision \
            or provenance.get("geometryFingerprintFormat") != "sha256-postgis-ewkb-v1" \
            or provenance.get("geometryFingerprint") != expected_fingerprint \
            or not SHA256_RE.fullmatch(str(expected_fingerprint or "")):
        raise HTTPException(status_code=409, detail="The solar snapshot does not match the frozen geometry revision.")

    snapshot = next((item for item in publication.get("solar_analyses", [])
                     if isinstance(item, dict) and item.get("snapshot_id") == snapshot_id), None)
    criterion_id = reference["criterionId"]
    product_id = provenance.get("productId")
    criterion_definition = next((item for item in publication.get("criteria", [])
                                 if isinstance(item, dict) and item.get("id") == criterion_id), None)
    if snapshot is None or snapshot.get("criterion_id") != criterion_id \
            or snapshot.get("geometry_id") != geometry_id or snapshot.get("project_id") != project_id \
            or snapshot.get("geometry_revision") != expected_revision or snapshot.get("product_id") != product_id \
            or criterion_definition is None or criterion_definition.get("product_id") != product_id \
            or publication.get("preparation_identity", {}).get("fingerprint") != provenance.get("preparationFingerprint") \
            or snapshot.get("execution_fingerprint") != provenance.get("executionFingerprint") \
            or snapshot.get("content_fingerprint") != provenance.get("contentFingerprint") \
            or snapshot.get("source") != provenance.get("source") \
            or snapshot.get("plane") != provenance.get("plane") \
            or snapshot.get("period") != provenance.get("period") \
            or snapshot.get("unit") != provenance.get("unit") \
            or snapshot.get("algorithm_version") != provenance.get("algorithmVersion") \
            or snapshot.get("result_schema_version") != provenance.get("resultSchemaVersion") \
            or snapshot.get("persistence_schema_version") != provenance.get("persistenceSchemaVersion"):
        raise HTTPException(status_code=409, detail="The exact solar snapshot referenced by the Issue is unavailable.")

    cell = next((item for item in candidate.get("cells", [])
                 if isinstance(item, dict) and item.get("criterion_id") == criterion_id), None)
    cell_provenance = cell.get("provenance", {}) if isinstance(cell, dict) else {}
    identity = snapshot.get("geometry_identity", {})
    if not isinstance(cell, dict) or cell.get("status") != "available" \
            or cell.get("evaluation_eligible") is not True or cell.get("value") != reference["value"] \
            or cell.get("evaluation_value") != reference["value"] \
            or cell_provenance.get("source_kind") != "solar_analysis_snapshot" \
            or cell_provenance.get("solar_snapshot_id") != snapshot_id \
            or cell_provenance.get("compatibility_sha256") != provenance.get("compatibilitySha256") \
            or cell_provenance.get("solar_execution_fingerprint") != provenance.get("executionFingerprint") \
            or cell_provenance.get("solar_content_fingerprint") != provenance.get("contentFingerprint") \
            or snapshot.get("result", {}).get("statistics", {}).get("weighted_mean") != reference["value"] \
            or identity.get("postgis_ewkb_fingerprint_format") != provenance.get("geometryFingerprintFormat") \
            or identity.get("postgis_ewkb_fingerprint") != expected_fingerprint \
            or identity.get("solar_geojson_fingerprint_format") != provenance.get("solarGeometryFingerprintFormat") \
            or identity.get("solar_geojson_fingerprint") != provenance.get("solarGeometryFingerprint"):
        raise HTTPException(status_code=409, detail="The solar result does not match the frozen Issue value.")
    return snapshot


async def _published_alternative(issue_id: str, alternative_id: str, request: Request) -> dict[str, Any]:
    if not OBJECT_ID_RE.fullmatch(alternative_id):
        raise HTTPException(status_code=404, detail="DSS alternative not found.")
    context = await _authorized_issue_context(issue_id, request)
    alternatives = context.get("alternatives")
    if not isinstance(alternatives, list):
        raise HTTPException(status_code=502, detail="DSS returned an invalid alternative list.")
    alternative = next((item for item in alternatives if isinstance(item, dict) and str(item.get("id")) == alternative_id), None)
    if alternative is None:
        raise HTTPException(status_code=404, detail="DSS alternative not found.")
    source = alternative.get("source")
    if not isinstance(source, dict):
        raise HTTPException(status_code=422, detail="This manual alternative has no published geography.")
    try:
        publication_id = str(UUID(str(source.get("publicationId"))))
        geometry_id = str(UUID(str(source.get("geometryId"))))
    except (ValueError, TypeError, AttributeError) as error:
        raise HTTPException(status_code=502, detail="DSS returned an invalid GIS source reference.") from error
    try:
        solar_references = _issue_solar_references(context, alternative_id)
        solar_publication_ids = []
        for reference in solar_references:
            provenance = reference["provenance"]
            try:
                solar_publication_id = str(UUID(str(provenance.get("publicationId"))))
                UUID(str(provenance.get("snapshotId")))
            except (ValueError, TypeError, AttributeError) as error:
                raise HTTPException(status_code=502, detail="DSS returned an invalid frozen solar reference.") from error
            if not SHA256_RE.fullmatch(str(provenance.get("executionFingerprint") or "")) \
                    or not SHA256_RE.fullmatch(str(provenance.get("contentFingerprint") or "")) \
                    or not SHA256_RE.fullmatch(str(provenance.get("compatibilitySha256") or "")) \
                    or not SHA256_RE.fullmatch(str(provenance.get("preparationFingerprint") or "")):
                raise HTTPException(status_code=502, detail="DSS returned incomplete frozen solar provenance.")
            solar_publication_ids.append(solar_publication_id)
        requested_publication_ids = list(dict.fromkeys([publication_id, *solar_publication_ids]))
        async with api_connection() as connection:
            cursor = await connection.execute(
                "SELECT id, created_at, publication_payload FROM gis.objective_comparison_publications WHERE id = ANY(%s::uuid[])",
                ([UUID(item) for item in requested_publication_ids],),
            )
            rows = await cursor.fetchall()
    except DatabaseUnavailable as error:
        raise HTTPException(status_code=503, detail="GIS publication storage is temporarily unavailable.") from error
    publication_rows = {str(row["id"]): row for row in rows}
    row = publication_rows.get(publication_id)
    if row is None:
        raise HTTPException(status_code=404, detail="The GIS publication referenced by this issue is unavailable.")
    publication = row["publication_payload"]
    if isinstance(publication, str):
        publication = json.loads(publication)
    candidates = publication.get("comparison", {}).get("alternatives", [])
    published = next((item for item in candidates if str(item.get("geometry_id")) == geometry_id), None)
    if published is None or not isinstance(published.get("geometry_snapshot"), dict):
        raise HTTPException(status_code=404, detail="The published geometry referenced by this issue is unavailable.")
    _check_frozen_reference(source, publication, published)
    geometry = published["geometry_snapshot"]
    geometry_revision = published.get("geometry_revision")
    archived_analyses = [
        item for item in publication.get("analyses", [])
        if isinstance(item, dict)
        and str(item.get("geometry_id")) == geometry_id
        and (geometry_revision is None or item.get("geometry_revision") == geometry_revision)
    ]
    archived_solar_analyses = []
    solar_seen: set[tuple[str, str]] = set()
    for reference in solar_references:
        provenance = reference["provenance"]
        solar_publication_id = str(UUID(str(provenance["publicationId"])))
        solar_row = publication_rows.get(solar_publication_id)
        if solar_row is None:
            raise HTTPException(status_code=409, detail="A solar publication referenced by this Issue is unavailable.")
        solar_publication = solar_row["publication_payload"]
        if isinstance(solar_publication, str):
            solar_publication = json.loads(solar_publication)
        # The immutable JSON payload omits its table key.  The publication GET
        # contract adds that key from the row, so restore it before validating
        # the DSS-persisted reference against the exact document.
        solar_publication["id"] = solar_publication_id
        snapshot = _validate_issue_solar_publication(reference, source, geometry_id, solar_publication)
        key = (solar_publication_id, snapshot["snapshot_id"])
        if key not in solar_seen:
            solar_seen.add(key)
            archived_solar_analyses.append(snapshot)
    return {
        "issue": context.get("issue"),
        "alternative": {
            "id": alternative_id,
            "name": str(alternative.get("name", "Alternative")),
            "description": alternative.get("description"),
            "position": alternative.get("position", 0),
        },
        "geometry": geometry,
        "geometryId": geometry_id,
        "geometryRevision": geometry_revision,
        "geometryFingerprint": published.get("geometry_fingerprint"),
        "publicationId": publication_id,
        "publicationCreatedAt": row["created_at"].isoformat() if hasattr(row["created_at"], "isoformat") else row["created_at"],
        "sourceName": published.get("name"),
        "analysisSnapshots": archived_analyses,
        "solarAnalysisSnapshots": archived_solar_analyses,
        "publicationSchemaVersion": publication.get("publication_schema_version"),
    }


@router.get("/api/dss/issues/{issue_id}/alternatives")
async def get_issue_alternatives(issue_id: str, request: Request) -> dict[str, Any]:
    context = await _authorized_issue_context(issue_id, request)
    alternatives = context.get("alternatives")
    if not isinstance(alternatives, list) or any(not isinstance(item, dict) for item in alternatives):
        raise HTTPException(status_code=502, detail="DSS returned an unsupported alternative list.")

    alternatives = [item for item in alternatives if isinstance(item.get("source"), dict)]
    source_refs: dict[str, dict[str, dict[str, Any]]] = {}
    for alternative in alternatives:
        source = alternative["source"]
        try:
            publication_id = str(UUID(str(source.get("publicationId"))))
            geometry_id = str(UUID(str(source.get("geometryId"))))
        except (ValueError, TypeError, AttributeError):
            raise HTTPException(status_code=502, detail="DSS returned an invalid GIS source reference.")
        source_refs.setdefault(publication_id, {})[geometry_id] = source

    snapshots: dict[tuple[str, str], dict[str, Any]] = {}
    if source_refs:
        try:
            async with api_connection() as connection:
                cursor = await connection.execute(
                    "SELECT id, publication_payload FROM gis.objective_comparison_publications WHERE id = ANY(%s::uuid[])",
                    (list(UUID(item) for item in source_refs),),
                )
                rows = await cursor.fetchall()
        except DatabaseUnavailable as error:
            raise HTTPException(status_code=503, detail="GIS publication storage is temporarily unavailable.") from error

        found = {str(row["id"]): row for row in rows}
        for publication_id, references in source_refs.items():
            row = found.get(publication_id)
            if row is None:
                raise HTTPException(status_code=404, detail="A published GIS snapshot referenced by this issue is unavailable.")
            payload = row["publication_payload"]
            if isinstance(payload, str):
                payload = json.loads(payload)
            candidates = payload.get("comparison", {}).get("alternatives", [])
            for geometry in candidates:
                geometry_id = str(geometry.get("geometry_id", ""))
                if geometry_id in references and isinstance(geometry.get("geometry_snapshot"), dict):
                    _check_frozen_reference(references[geometry_id], payload, geometry)
                    snapshots[(publication_id, geometry_id)] = {
                        "geometry": geometry["geometry_snapshot"],
                        "sourceName": geometry.get("name"),
                        "publicationId": publication_id,
                        "geometryId": geometry_id,
                    }
            missing = references.keys() - {geometry_id for pub_id, geometry_id in snapshots if pub_id == publication_id}
            if missing:
                raise HTTPException(status_code=404, detail="A published geometry referenced by this issue is unavailable.")

    result_alternatives = []
    for alternative in alternatives:
        source = alternative.get("source")
        snapshot = None
        if isinstance(source, dict):
            key = (str(UUID(str(source["publicationId"]))), str(UUID(str(source["geometryId"]))))
            snapshot = snapshots.get(key)
        result_alternatives.append({
            "id": str(alternative.get("id", "")),
            "name": str(alternative.get("name", "Alternative")),
            "description": alternative.get("description"),
            "position": alternative.get("position", 0),
            "geographic": snapshot is not None,
            **(snapshot or {}),
        })

    geographic_ids = {item["id"] for item in result_alternatives}
    result = {
        "issue": context.get("issue"),
        "alternatives": result_alternatives,
        "criteria": [
            {
                **criterion,
                "values": [value for value in criterion.get("values", []) if value.get("alternativeId") in geographic_ids],
            }
            for criterion in context.get("criteria", [])
        ],
        "snapshot": "frozen_issue_sources",
        "terrainModel": "current_cartography",
    }
    decision_result = _decision_result(context.get("decisionResult"))
    if decision_result is not None:
        result["decisionResult"] = decision_result
    encoded = json.dumps(result, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_CONTEXT_BYTES:
        raise HTTPException(status_code=413, detail="The combined issue geometry snapshots are too large to display.")
    return result


@router.get("/api/dss/issues/{issue_id}/alternatives/{alternative_id}")
async def get_issue_alternative_details(issue_id: str, alternative_id: str, request: Request) -> dict[str, Any]:
    result = await _published_alternative(issue_id, alternative_id, request)
    encoded = json.dumps(result, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_CONTEXT_BYTES:
        raise HTTPException(status_code=413, detail="The archived alternative details exceed the display size limit.")
    return result


ISSUE_TERRAIN_ROUTE = "/api/dss/issues/{issue_id}/alternatives/{alternative_id}/terrain-model"


def _issue_model_scope(issue_id: str, alternative_id: str) -> str:
    return f"issue:{issue_id.lower()}:{alternative_id.lower()}"


def _matches_archived_model(archived: dict[str, Any], job: Any, geometry: dict[str, Any]) -> bool:
    return (
        archived.get("analysis_job_id") == job.analysis_id
        and archived.get("availability") == "available"
        and archived.get("data_status") != "no_valid_data"
        and job.status == "completed"
        and job.geometry == geometry
        and job.result == archived.get("result_payload")
        and job.source == archived.get("source")
        and job.horizontal_crs == archived.get("horizontal_crs")
        and float(job.resolution_m or 0) == float(archived.get("resolution_m") or 0)
    )


@router.get(ISSUE_TERRAIN_ROUTE + "/{analysis_id}")
async def get_issue_alternative_model(
    issue_id: str, alternative_id: str, analysis_id: str, request: Request,
    status_only: bool = Query(default=False),
    max_dimension: int = Query(default=DEFAULT_MAX_DIMENSION, ge=MIN_MAX_DIMENSION, le=MAX_MAX_DIMENSION),
    include_derivatives: bool = Query(default=False),
) -> dict[str, Any]:
    from app.main import analysis_status_response, build_analysis_terrain_model, get_analysis_job_or_404

    snapshot = await _published_alternative(issue_id, alternative_id, request)
    job = await asyncio.to_thread(get_analysis_job_or_404, analysis_id, validate_current=not include_derivatives)
    if job.access_scope != _issue_model_scope(issue_id, alternative_id) and not any(
        _matches_archived_model(item, job, snapshot["geometry"]) for item in snapshot["analysisSnapshots"]
    ):
        raise HTTPException(status_code=404, detail="This model is not available for the issue alternative.")
    if status_only:
        return analysis_status_response(job)
    return await asyncio.to_thread(build_analysis_terrain_model, job, max_dimension, include_derivatives)


@router.post(ISSUE_TERRAIN_ROUTE)
async def prepare_issue_alternative_model(issue_id: str, alternative_id: str, request: Request, response: Response) -> dict[str, Any]:
    snapshot = await _published_alternative(issue_id, alternative_id, request)
    geometry = snapshot["geometry"]
    if geometry.get("type") not in {"Polygon", "MultiPolygon"}:
        raise HTTPException(status_code=422, detail="A 3D terrain model requires a published polygon.")

    # Reuse an archived analysis job only when it is still available and its
    # geometry and analytic payload exactly match the immutable publication.
    from app.main import analysis_status_response, create_terrain_analysis_job, get_analysis_job_or_404

    for archived in snapshot["analysisSnapshots"]:
        analysis_id = str(archived.get("analysis_job_id") or "")
        if (
            archived.get("availability") != "available"
            or archived.get("data_status") == "no_valid_data"
            or not ANALYSIS_ID_RE.fullmatch(analysis_id)
        ):
            continue
        try:
            job = await asyncio.to_thread(get_analysis_job_or_404, analysis_id)
        except HTTPException:
            continue
        if _matches_archived_model(archived, job, geometry):
            return {
                "analysis_id": job.analysis_id,
                "status": "completed",
                "stage": "Modelo recuperado del análisis publicado",
                "model_origin": "published_analysis",
                "archived_analysis_id": archived.get("analysis_id"),
            }

    try:
        job, response_status = await asyncio.to_thread(
            create_terrain_analysis_job,
            snapshot["alternative"]["name"][:120] or "Alternativa publicada",
            geometry,
            access_scope=_issue_model_scope(issue_id, alternative_id),
        )
    except HTTPException:
        raise
    except ValueError as error:
        raise HTTPException(status_code=422, detail=str(error)) from error
    response.status_code = response_status
    return {
        **analysis_status_response(job),
        "model_origin": "current_visualization",
        "archived_analysis_id": None,
    }
