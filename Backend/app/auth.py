"""DSS-issued shared sessions and GIS project ownership checks."""

from __future__ import annotations

from dataclasses import dataclass
import hmac
import os
import re
from typing import Any
from uuid import UUID

import jwt
from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
import psycopg

from app.database import DatabaseUnavailable, api_connection

ACCESS_COOKIE = "dssAccessToken"
USER_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
PROJECT_PATH_RE = re.compile(r"^/api/projects/([^/]+)(?:/|$)")


@dataclass(frozen=True)
class Principal:
    user_id: str
    role: str
    source: str = "dss_cookie"


def principal_from_request(request: Request) -> Principal:
    configured_service_token = os.environ.get("GIS_SERVICE_TOKEN", "")
    service_token = request.headers.get("x-gis-service-token", "")
    if service_token:
        valid_service = (
            len(configured_service_token) >= 24
            and len(service_token) == len(configured_service_token)
            and hmac.compare_digest(service_token, configured_service_token)
        )
        actor_id = request.headers.get("x-gis-actor-user", "")
        if not valid_service or not USER_ID_RE.fullmatch(actor_id):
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
    service_publication = path == "/api/issue-preparation/publications" and bool(request.headers.get("x-gis-service-token"))
    if request.method.upper() in {"POST", "PUT", "PATCH", "DELETE"} and not service_publication:
        expected_origin = os.environ.get("GIS_FRONTEND_ORIGIN", "http://localhost:5177")
        supplied_origin = request.headers.get("origin", "")
        if not supplied_origin or not hmac.compare_digest(supplied_origin, expected_origin):
            return JSONResponse({"detail": "GIS request origin is not allowed."}, status_code=403)
    try:
        principal = principal_from_request(request)
        await authorize_project(request, principal)
        request.state.principal = principal
    except HTTPException as error:
        return JSONResponse({"detail": error.detail}, status_code=error.status_code)
    response = await call_next(request)
    if path.startswith("/api/dss/issues/"):
        response.headers["Cache-Control"] = "no-store"
    return response
