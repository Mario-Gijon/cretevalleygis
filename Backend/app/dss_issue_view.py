"""Read-only GIS snapshots for DSS issues, authorized by the DSS service."""

from __future__ import annotations

import asyncio
import json
import os
import re
import urllib.error
import urllib.request
from typing import Any
from uuid import UUID

from fastapi import APIRouter, HTTPException, Request

from app.database import DatabaseUnavailable, api_connection

router = APIRouter()
OBJECT_ID_RE = re.compile(r"^[0-9a-f]{24}$", re.IGNORECASE)
MAX_CONTEXT_BYTES = 8 * 1024 * 1024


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


@router.get("/api/dss/issues/{issue_id}/alternatives")
async def get_issue_alternatives(issue_id: str, request: Request) -> dict[str, Any]:
    principal = getattr(request.state, "principal", None)
    if principal is None or principal.source != "dss_cookie":
        raise HTTPException(status_code=401, detail="A valid DSS user session is required.")
    if not OBJECT_ID_RE.fullmatch(issue_id):
        raise HTTPException(status_code=404, detail="DSS issue not found.")

    context = await _dss_issue_context(issue_id, principal.user_id)
    alternatives = context.get("alternatives")
    if not isinstance(alternatives, list) or len(alternatives) > 100:
        raise HTTPException(status_code=502, detail="DSS returned an unsupported alternative list.")

    source_refs: dict[str, set[str]] = {}
    for alternative in alternatives:
        source = alternative.get("source") if isinstance(alternative, dict) else None
        if not isinstance(source, dict):
            continue
        try:
            publication_id = str(UUID(str(source.get("publicationId"))))
            geometry_id = str(UUID(str(source.get("geometryId"))))
        except (ValueError, TypeError, AttributeError):
            raise HTTPException(status_code=502, detail="DSS returned an invalid GIS source reference.")
        source_refs.setdefault(publication_id, set()).add(geometry_id)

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
        for publication_id, geometry_ids in source_refs.items():
            row = found.get(publication_id)
            if row is None:
                raise HTTPException(status_code=404, detail="A published GIS snapshot referenced by this issue is unavailable.")
            payload = row["publication_payload"]
            if isinstance(payload, str):
                payload = json.loads(payload)
            candidates = payload.get("comparison", {}).get("alternatives", [])
            for geometry in candidates:
                geometry_id = str(geometry.get("geometry_id", ""))
                if geometry_id in geometry_ids and isinstance(geometry.get("geometry_snapshot"), dict):
                    snapshots[(publication_id, geometry_id)] = {
                        "geometry": geometry["geometry_snapshot"],
                        "sourceName": geometry.get("name"),
                        "publicationId": publication_id,
                        "geometryId": geometry_id,
                    }
            missing = geometry_ids - {geometry_id for pub_id, geometry_id in snapshots if pub_id == publication_id}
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

    result = {
        "issue": context.get("issue"),
        "alternatives": result_alternatives,
        "criteria": context.get("criteria", []),
        "snapshot": "frozen_issue_sources",
        "terrainModel": "current_cartography",
    }
    encoded = json.dumps(result, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(encoded) > MAX_CONTEXT_BYTES:
        raise HTTPException(status_code=413, detail="The combined issue geometry snapshots are too large to display.")
    return result
