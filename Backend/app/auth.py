"""DSS-issued shared sessions and GIS project ownership checks."""

from __future__ import annotations

from dataclasses import dataclass
import asyncio
from collections import OrderedDict
import hmac
import json
import os
import re
import threading
from time import monotonic
from typing import Any
import urllib.error
import urllib.parse
import urllib.request
from uuid import UUID

import jwt
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
import psycopg

from app.database import DatabaseUnavailable, api_connection

ACCESS_COOKIE = "dssAccessToken"
USER_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
PROJECT_PATH_RE = re.compile(r"^/api/projects/([^/]+)(?:/|$)")
GIS_PUBLICATION_PATH_RE = re.compile(
    r"^/api/objective-comparison-publications/"
    r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$",
    re.IGNORECASE,
)
GIS_ACTOR_ID_RE = re.compile(r"^[a-f0-9]{24}$", re.IGNORECASE)
DSS_USER_AUTH_CACHE_TTL_SECONDS = 15
DSS_USER_AUTH_CACHE_MAX_ENTRIES = 4096
_DSS_USER_AUTH_CACHE: OrderedDict[str, tuple[float, dict[str, str]]] = OrderedDict()
_DSS_USER_AUTH_CACHE_LOCK = threading.Lock()


@dataclass(frozen=True)
class Principal:
    user_id: str
    role: str
    source: str = "dss_cookie"


def _service_token_is_valid(request: Request) -> bool:
    configured = os.environ.get("GIS_SERVICE_TOKEN", "")
    supplied = request.headers.get("x-gis-service-token", "")
    return (
        len(configured) >= 24
        and len(supplied) == len(configured)
        and hmac.compare_digest(supplied, configured)
    )


def _service_route_is_allowed(request: Request) -> bool:
    method = request.method.upper()
    path = request.url.path
    return (method == "GET" and GIS_PUBLICATION_PATH_RE.fullmatch(path) is not None) or (
        method == "POST" and path == "/api/issue-preparation/publications"
    )


def clear_dss_user_auth_cache() -> None:
    """Clear the bounded authorization cache (also useful for isolated tests)."""
    with _DSS_USER_AUTH_CACHE_LOCK:
        _DSS_USER_AUTH_CACHE.clear()


def _fetch_dss_user(user_id: str) -> dict[str, str]:
    base = os.environ.get("DSS_AUTH_SERVICE_URL", "").rstrip("/")
    token = os.environ.get("GIS_SERVICE_TOKEN", "")
    if not base or len(token) < 24:
        raise HTTPException(status_code=503, detail="DSS user verification is not configured.")
    url = f"{base}/{urllib.parse.quote(user_id, safe='')}"
    req = urllib.request.Request(
        url,
        headers={"X-GIS-Service-Token": token, "Accept": "application/json"},
    )
    try:
        response = urllib.request.urlopen(req, timeout=3)
        try:
            payload = json.loads(response.read(16_384))
        finally:
            response.close()
    except urllib.error.HTTPError as error:
        if error.code == 404:
            raise HTTPException(status_code=401, detail="DSS account is no longer active.") from error
        raise HTTPException(status_code=503, detail="DSS user verification is unavailable.") from error
    except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as error:
        raise HTTPException(status_code=503, detail="DSS user verification is unavailable.") from error
    user = payload.get("data") if isinstance(payload, dict) else None
    verified_id = user.get("userId") if isinstance(user, dict) else None
    role = user.get("role") if isinstance(user, dict) else None
    if (not isinstance(payload, dict) or payload.get("success") is not True
        or not isinstance(verified_id, str) or verified_id.lower() != user_id.lower()
        or role not in {"user", "admin"}):
        raise HTTPException(status_code=503, detail="DSS user verification returned an invalid response.")
    return {"userId": verified_id, "role": role}


async def verified_dss_user(user_id: str) -> dict[str, str]:
    """Resolve current DSS account state; expired cache entries fail closed on upstream errors."""
    normalized_id = str(user_id).lower()
    if not GIS_ACTOR_ID_RE.fullmatch(normalized_id):
        raise HTTPException(status_code=401, detail="A current DSS account is required.")
    now = monotonic()
    with _DSS_USER_AUTH_CACHE_LOCK:
        cached = _DSS_USER_AUTH_CACHE.get(normalized_id)
        if cached and cached[0] > now:
            _DSS_USER_AUTH_CACHE.move_to_end(normalized_id)
            return dict(cached[1])
        _DSS_USER_AUTH_CACHE.pop(normalized_id, None)

    current = await asyncio.to_thread(_fetch_dss_user, normalized_id)
    with _DSS_USER_AUTH_CACHE_LOCK:
        _DSS_USER_AUTH_CACHE[normalized_id] = (
            monotonic() + DSS_USER_AUTH_CACHE_TTL_SECONDS,
            dict(current),
        )
        _DSS_USER_AUTH_CACHE.move_to_end(normalized_id)
        while len(_DSS_USER_AUTH_CACHE) > DSS_USER_AUTH_CACHE_MAX_ENTRIES:
            _DSS_USER_AUTH_CACHE.popitem(last=False)
    return current


def principal_from_request(request: Request) -> Principal:
    service_token = request.headers.get("x-gis-service-token", "")
    if service_token:
        actor_id = request.headers.get("x-gis-actor-user", "")
        if not _service_token_is_valid(request) or not GIS_ACTOR_ID_RE.fullmatch(actor_id):
            raise HTTPException(status_code=401, detail="GIS service authentication is invalid.")
        return Principal(user_id=actor_id, role="service", source="dss_service")

    secret = os.environ.get("DSS_JWT_SECRET", "")
    if not secret:
        raise HTTPException(status_code=503, detail="Shared DSS authentication is not configured.")
    token = request.cookies.get(ACCESS_COOKIE)
    if not token:
        raise HTTPException(status_code=401, detail="A valid DSS session is required.")
    try:
        claims = jwt.decode(token, secret, algorithms=["HS256"], options={"require": ["exp", "uid"]})
    except jwt.ExpiredSignatureError as error:
        raise HTTPException(status_code=401, detail="DSS session expired.") from error
    except jwt.InvalidTokenError as error:
        raise HTTPException(status_code=401, detail="DSS session is invalid.") from error
    user_id = str(claims.get("uid", ""))
    role = claims.get("role", "user")
    if not USER_ID_RE.fullmatch(user_id) or not isinstance(role, str) or not role:
        raise HTTPException(status_code=401, detail="DSS session claims are invalid.")
    return Principal(user_id=user_id, role=role)


def current_principal(request: Request) -> Principal:
    principal = getattr(request.state, "principal", None)
    if not isinstance(principal, Principal):
        raise HTTPException(status_code=401, detail="A valid DSS session is required.")
    return principal


def can_access_owned_resource(owner_id: str | None, principal: Principal) -> bool:
    return owner_id == principal.user_id or (owner_id is None and principal.role == "admin")


async def assert_project_access(project_id: UUID, principal: Principal) -> None:
    try:
        async with api_connection() as connection:
            cursor = await connection.execute(
                "SELECT owner_user_id FROM gis.projects WHERE id = %s",
                (project_id,),
            )
            row = await cursor.fetchone()
    except (DatabaseUnavailable, psycopg.Error) as error:
        raise HTTPException(status_code=503, detail="GIS project authorization is temporarily unavailable.") from error
    if row is None or not can_access_owned_resource(row["owner_user_id"], principal):
        raise HTTPException(status_code=404, detail="Project not found.")


async def authorize_project(request: Request, principal: Principal) -> None:
    match = PROJECT_PATH_RE.match(request.url.path)
    if not match:
        return
    try:
        project_id = UUID(match.group(1))
    except ValueError as error:
        raise HTTPException(status_code=404, detail="Project not found.") from error
    await assert_project_access(project_id, principal)


async def shared_auth_middleware(request: Request, call_next: Any):
    path = request.url.path
    if not path.startswith("/api/") or path == "/api/health":
        return await call_next(request)
    has_service_token = bool(request.headers.get("x-gis-service-token"))
    service_request = has_service_token and _service_route_is_allowed(request) and _service_token_is_valid(request)
    if has_service_token and not service_request:
        return JSONResponse({"detail": "GIS service authentication is invalid for this route."}, status_code=401)
    if request.method.upper() in {"POST", "PUT", "PATCH", "DELETE"} and not service_request:
        expected_origin = os.environ.get("GIS_FRONTEND_ORIGIN", "http://localhost:5177")
        supplied_origin = request.headers.get("origin", "")
        if not supplied_origin or not hmac.compare_digest(supplied_origin, expected_origin):
            return JSONResponse({"detail": "GIS request origin is not allowed."}, status_code=403)
    try:
        principal = principal_from_request(request)
        verified = await verified_dss_user(principal.user_id)
        if principal.source == "dss_cookie":
            principal = Principal(user_id=principal.user_id, role=verified["role"])
        await authorize_project(request, principal)
        request.state.principal = principal
    except HTTPException as error:
        return JSONResponse({"detail": error.detail}, status_code=error.status_code)
    response = await call_next(request)
    if path.startswith("/api/dss/issues/"):
        response.headers["Cache-Control"] = "no-store"
    return response
