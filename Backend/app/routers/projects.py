"""REST endpoints for persistent projects and their GeoJSON geometries."""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import re
from collections.abc import AsyncIterator
from typing import Any
from uuid import UUID

import psycopg
from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response, status
from psycopg import AsyncConnection

from app.database import api_connection
from app.auth import Principal


def current_principal(request: Request) -> Principal:
    principal = getattr(request.state, "principal", None)
    if not isinstance(principal, Principal):
        raise HTTPException(status_code=401, detail="A valid DSS session is required.")
    return principal
from app.project_models import (
    GeometryCreate,
    GeometryOut,
    GeometryPage,
    GeometryPatch,
    ProjectCreate,
    ProjectOut,
    ProjectPatch,
    ProjectPage,
)


logger = logging.getLogger("cretevalleygis.projects")
router = APIRouter(prefix="/api/projects", tags=["projects"])

PROJECT_COLUMNS = "id, name, description, created_at, updated_at"
PROJECT_WITH_COUNT = """
    p.id, p.name, p.description, p.created_at, p.updated_at,
    count(g.id)::int AS geometry_count
"""
PROJECT_LIST_QUERY = """
    WITH project_page AS MATERIALIZED (
        SELECT id, name, description, created_at, updated_at
        FROM gis.projects
        WHERE (%s = 'admin' OR owner_user_id = %s)
        ORDER BY created_at, id
        LIMIT %s OFFSET %s
    ), geometry_counts AS (
        SELECT g.project_id, count(*)::int AS geometry_count
        FROM gis.geometries AS g
        JOIN project_page AS p ON p.id = g.project_id
        GROUP BY g.project_id
    )
    SELECT p.id, p.name, p.description, p.created_at, p.updated_at,
           COALESCE(c.geometry_count, 0)::int AS geometry_count
    FROM project_page AS p
    LEFT JOIN geometry_counts AS c ON c.project_id = p.id
    ORDER BY p.created_at, p.id
"""
GEOMETRY_COLUMNS = """
    id, project_id, name, public.ST_AsGeoJSON(geometry, 17, 0) AS geojson,
    geometry_revision, created_at, updated_at, public.ST_AsEWKB(geometry) AS ewkb
"""
LOCKED_GEOMETRY_COLUMNS = """
    id, project_id, name, geometry_revision, created_at, updated_at,
    public.ST_AsEWKB(geometry) AS ewkb
"""
MAX_OFFSET = 2_147_483_647


async def get_database() -> AsyncIterator[AsyncConnection]:
    async with api_connection() as connection:
        yield connection


def project_out(row: dict[str, Any]) -> ProjectOut:
    values = dict(row)
    values.setdefault("geometry_count", 0)
    values["version"] = _project_version(values)
    return ProjectOut(**values)


def _project_version(row: dict[str, Any]) -> str:
    """Strong metadata version; geometry activity does not change it."""
    digest = hashlib.sha256()
    digest.update(row["id"].bytes)
    for value in (row["name"], row["description"], row["updated_at"].isoformat()):
        encoded = b"\x00" if value is None else b"\x01" + str(value).encode("utf-8")
        digest.update(len(encoded).to_bytes(4, "big"))
        digest.update(encoded)
    payload = row["id"].bytes + digest.digest()
    return base64.urlsafe_b64encode(payload).rstrip(b"=").decode("ascii")


def _project_etag(row: dict[str, Any]) -> str:
    return f'"{_project_version(row)}"'


def _version(row: dict[str, Any]) -> str:
    """Strong content version that detects name and geometry updates."""
    digest = hashlib.sha256()
    digest.update(row["id"].bytes)
    digest.update(row["project_id"].bytes)
    for value in (row["name"], str(row["geometry_revision"]), row["updated_at"].isoformat()):
        encoded = value.encode("utf-8")
        digest.update(len(encoded).to_bytes(4, "big"))
        digest.update(encoded)
    digest.update(bytes(row["ewkb"]))
    payload = row["id"].bytes + digest.digest()
    return base64.urlsafe_b64encode(payload).rstrip(b"=").decode("ascii")


def _geometry_out(row: dict[str, Any]) -> GeometryOut:
    geometry = row.get("geojson")
    if isinstance(geometry, str):
        geometry = json.loads(geometry)
    return GeometryOut(
        id=row["id"],
        project_id=row["project_id"],
        name=row["name"],
        geometry=geometry,
        geometry_revision=row["geometry_revision"],
        created_at=row["created_at"],
        updated_at=row["updated_at"],
        version=_version(row),
    )


def _etag(row: dict[str, Any]) -> str:
    return f'"{_version(row)}"'


def _check_project_if_match(value: str | None, row: dict[str, Any]) -> None:
    if value is None:
        raise HTTPException(
            status_code=428,
            detail="If-Match is required for project updates and deletion.",
        )
    if not re.fullmatch(r'"[A-Za-z0-9_-]{64}"', value):
        raise HTTPException(status_code=400, detail="If-Match must contain one strong project version.")
    if value != _project_etag(row):
        raise HTTPException(
            status_code=status.HTTP_412_PRECONDITION_FAILED,
            detail="The project metadata changed since it was retrieved. Fetch it again before retrying.",
        )


def _check_if_match(value: str | None, row: dict[str, Any]) -> None:
    if value is None:
        raise HTTPException(
            status_code=428,
            detail="If-Match is required for geometry updates and deletion.",
        )
    if not re.fullmatch(r'"[A-Za-z0-9_-]{64}"', value):
        raise HTTPException(status_code=400, detail="If-Match must contain one strong geometry version.")
    if value != _etag(row):
        raise HTTPException(
            status_code=status.HTTP_412_PRECONDITION_FAILED,
            detail="The geometry changed since it was retrieved. Fetch it again before retrying.",
        )


def _db_http_error(error: psycopg.Error) -> HTTPException:
    code = error.sqlstate or ""
    if code in {"3F000", "42P01"}:
        return HTTPException(status_code=503, detail="GIS persistence is not prepared yet. Contact the administrator.")
    if code.startswith("22") or code in {"23502", "23514"}:
        return HTTPException(status_code=422, detail="The submitted data violates the GIS storage contract.")
    if code == "23503":
        return HTTPException(status_code=404, detail="The requested project or geometry was not found.")
    if code == "23505" or code.startswith("23"):
        return HTTPException(status_code=409, detail="The request conflicts with stored GIS data.")
    if code == "55P03":
        return HTTPException(status_code=409, detail="The database is busy. Retry the request.")
    if isinstance(error, (psycopg.OperationalError, psycopg.InterfaceError)) or code.startswith(("08", "57")):
        return HTTPException(status_code=503, detail="GIS persistence is temporarily unavailable.")
    logger.error("GIS persistence query failed (SQLSTATE %s, %s)", code or "unknown", type(error).__name__)
    return HTTPException(status_code=500, detail="The GIS persistence request could not be completed.")


async def _project_exists(connection: AsyncConnection, project_id: UUID) -> bool:
    cursor = await connection.execute("SELECT 1 FROM gis.projects WHERE id = %s", (project_id,))
    return await cursor.fetchone() is not None


async def _project_with_count(connection: AsyncConnection, project_id: UUID) -> dict[str, Any] | None:
    cursor = await connection.execute(
        f"SELECT {PROJECT_WITH_COUNT} FROM gis.projects AS p "
        "LEFT JOIN gis.geometries AS g ON g.project_id = p.id "
        "WHERE p.id = %s GROUP BY p.id",
        (project_id,),
    )
    return await cursor.fetchone()


async def _locked_project(connection: AsyncConnection, project_id: UUID) -> dict[str, Any] | None:
    cursor = await connection.execute(
        f"SELECT {PROJECT_COLUMNS} FROM gis.projects WHERE id = %s FOR UPDATE",
        (project_id,),
    )
    return await cursor.fetchone()


@router.get("", response_model=ProjectPage)
async def list_projects(
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=MAX_OFFSET),
    connection: AsyncConnection = Depends(get_database),
    principal: Principal = Depends(current_principal),
) -> ProjectPage:
    try:
        async with connection.transaction():
            cursor = await connection.execute(
                PROJECT_LIST_QUERY,
                (principal.role, principal.user_id, limit + 1, offset),
            )
            rows = await cursor.fetchall()
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    return ProjectPage(
        items=[project_out(row) for row in page_rows],
        limit=limit,
        offset=offset,
        has_more=has_more,
        next_offset=offset + limit if has_more else None,
    )


@router.post("", response_model=ProjectOut, status_code=status.HTTP_201_CREATED)
async def create_project(
    payload: ProjectCreate,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
    principal: Principal = Depends(current_principal),
) -> ProjectOut:
    try:
        async with connection.transaction():
            cursor = await connection.execute(
                "INSERT INTO gis.projects (name, description, owner_user_id) VALUES (%s, %s, %s) "
                f"RETURNING {PROJECT_COLUMNS}",
                (payload.name, payload.description, principal.user_id),
            )
            row = await cursor.fetchone()
            row["geometry_count"] = 0
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    response.headers["ETag"] = _project_etag(row)
    return project_out(row)


@router.get("/{project_id}", response_model=ProjectOut)
async def get_project(
    project_id: UUID,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> ProjectOut:
    try:
        async with connection.transaction():
            row = await _project_with_count(connection, project_id)
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    response.headers["ETag"] = _project_etag(row)
    return project_out(row)


@router.patch("/{project_id}", response_model=ProjectOut)
async def update_project(
    project_id: UUID,
    payload: ProjectPatch,
    response: Response,
    if_match: str | None = Header(default=None, alias="If-Match"),
    connection: AsyncConnection = Depends(get_database),
) -> ProjectOut:
    changes = payload.model_dump(exclude_unset=True)
    try:
        async with connection.transaction():
            current = await _locked_project(connection, project_id)
            if current is None:
                raise HTTPException(status_code=404, detail="Project not found.")
            _check_project_if_match(if_match, current)

            assignments: list[str] = []
            parameters: list[Any] = []
            if "name" in changes:
                assignments.append("name = %s")
                parameters.append(changes["name"])
            if "description" in changes:
                assignments.append("description = %s")
                parameters.append(changes["description"])
            parameters.append(project_id)
            await connection.execute(
                "UPDATE gis.projects SET " + ", ".join(assignments) + " WHERE id = %s",
                tuple(parameters),
            )
            row = await _project_with_count(connection, project_id)
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Project not found.")
    response.headers["ETag"] = _project_etag(row)
    return project_out(row)


@router.delete("/{project_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_project(
    project_id: UUID,
    if_match: str | None = Header(default=None, alias="If-Match"),
    connection: AsyncConnection = Depends(get_database),
) -> Response:
    try:
        async with connection.transaction():
            current = await _locked_project(connection, project_id)
            if current is None:
                raise HTTPException(status_code=404, detail="Project not found.")
            _check_project_if_match(if_match, current)

            count_cursor = await connection.execute(
                "SELECT count(*)::int AS geometry_count FROM gis.geometries WHERE project_id = %s",
                (project_id,),
            )
            geometry_count = (await count_cursor.fetchone())["geometry_count"]
            if geometry_count:
                raise HTTPException(
                    status_code=409,
                    detail=f"This project contains {geometry_count} geographic item(s) and cannot be deleted.",
                )
            try:
                await connection.execute("DELETE FROM gis.projects WHERE id = %s", (project_id,))
            except psycopg.errors.ForeignKeyViolation as error:
                # The FK is the final guard against a concurrent geometry insertion.
                raise HTTPException(
                    status_code=409,
                    detail="This project gained geographic items and can no longer be deleted.",
                ) from error
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{project_id}/geometries", response_model=GeometryPage)
async def list_geometries(
    project_id: UUID,
    limit: int = Query(default=20, ge=1, le=50),
    offset: int = Query(default=0, ge=0, le=MAX_OFFSET),
    connection: AsyncConnection = Depends(get_database),
) -> GeometryPage:
    try:
        async with connection.transaction():
            if not await _project_exists(connection, project_id):
                raise HTTPException(status_code=404, detail="Project not found.")
            cursor = await connection.execute(
                f"SELECT {GEOMETRY_COLUMNS} FROM gis.geometries WHERE project_id = %s "
                "ORDER BY created_at, id LIMIT %s OFFSET %s",
                (project_id, limit + 1, offset),
            )
            rows = await cursor.fetchall()
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    has_more = len(rows) > limit
    page_rows = rows[:limit]
    return GeometryPage(
        items=[_geometry_out(row) for row in page_rows],
        limit=limit,
        offset=offset,
        has_more=has_more,
        next_offset=offset + limit if has_more else None,
    )


@router.post(
    "/{project_id}/geometries",
    response_model=GeometryOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_geometry(
    project_id: UUID,
    payload: GeometryCreate,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> GeometryOut:
    geometry_text = json.dumps(payload.geometry, allow_nan=False, separators=(",", ":"))
    try:
        async with connection.transaction():
            if not await _project_exists(connection, project_id):
                raise HTTPException(status_code=404, detail="Project not found.")
            valid_cursor = await connection.execute(
                "SELECT public.ST_IsValid(public.ST_GeomFromGeoJSON(%s)) AS valid",
                (geometry_text,),
            )
            if not (await valid_cursor.fetchone())["valid"]:
                raise HTTPException(status_code=422, detail="The geometry is topologically invalid.")
            cursor = await connection.execute(
                "INSERT INTO gis.geometries (project_id, name, geometry) "
                "VALUES (%s, %s, public.ST_GeomFromGeoJSON(%s)) "
                f"RETURNING {GEOMETRY_COLUMNS}",
                (project_id, payload.name, geometry_text),
            )
            row = await cursor.fetchone()
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    result = _geometry_out(row)
    response.headers["ETag"] = _etag(row)
    return result


async def _locked_geometry(
    connection: AsyncConnection,
    project_id: UUID,
    geometry_id: UUID,
) -> dict[str, Any] | None:
    cursor = await connection.execute(
        f"SELECT {LOCKED_GEOMETRY_COLUMNS} FROM gis.geometries "
        "WHERE project_id = %s AND id = %s FOR UPDATE",
        (project_id, geometry_id),
    )
    return await cursor.fetchone()


@router.get("/{project_id}/geometries/{geometry_id}", response_model=GeometryOut)
async def get_geometry(
    project_id: UUID,
    geometry_id: UUID,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
) -> GeometryOut:
    try:
        async with connection.transaction():
            cursor = await connection.execute(
                f"SELECT {GEOMETRY_COLUMNS} FROM gis.geometries "
                "WHERE project_id = %s AND id = %s",
                (project_id, geometry_id),
            )
            row = await cursor.fetchone()
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Geometry not found in this project.")
    response.headers["ETag"] = _etag(row)
    return _geometry_out(row)


@router.patch("/{project_id}/geometries/{geometry_id}", response_model=GeometryOut)
async def update_geometry(
    project_id: UUID,
    geometry_id: UUID,
    payload: GeometryPatch,
    response: Response,
    if_match: str | None = Header(default=None, alias="If-Match"),
    connection: AsyncConnection = Depends(get_database),
) -> GeometryOut:
    changes = payload.model_dump(exclude_unset=True)
    try:
        async with connection.transaction():
            current = await _locked_geometry(connection, project_id, geometry_id)
            if current is None:
                raise HTTPException(status_code=404, detail="Geometry not found in this project.")
            _check_if_match(if_match, current)

            assignments: list[str] = []
            parameters: list[Any] = []
            if "name" in changes:
                assignments.append("name = %s")
                parameters.append(changes["name"])
            if "geometry" in changes:
                geometry_text = json.dumps(changes["geometry"], allow_nan=False, separators=(",", ":"))
                valid_cursor = await connection.execute(
                    "SELECT public.ST_IsValid(public.ST_GeomFromGeoJSON(%s)) AS valid",
                    (geometry_text,),
                )
                if not (await valid_cursor.fetchone())["valid"]:
                    raise HTTPException(status_code=422, detail="The geometry is topologically invalid.")
                assignments.append("geometry = public.ST_GeomFromGeoJSON(%s)")
                parameters.append(geometry_text)
            parameters.extend((project_id, geometry_id))
            cursor = await connection.execute(
                "UPDATE gis.geometries SET " + ", ".join(assignments) +
                " WHERE project_id = %s AND id = %s "
                f"RETURNING {GEOMETRY_COLUMNS}",
                tuple(parameters),
            )
            row = await cursor.fetchone()
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    result = _geometry_out(row)
    response.headers["ETag"] = _etag(row)
    return result


@router.delete("/{project_id}/geometries/{geometry_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_geometry(
    project_id: UUID,
    geometry_id: UUID,
    if_match: str | None = Header(default=None, alias="If-Match"),
    connection: AsyncConnection = Depends(get_database),
) -> Response:
    try:
        async with connection.transaction():
            current = await _locked_geometry(connection, project_id, geometry_id)
            if current is None:
                raise HTTPException(status_code=404, detail="Geometry not found in this project.")
            _check_if_match(if_match, current)
            await connection.execute(
                "DELETE FROM gis.geometries WHERE project_id = %s AND id = %s",
                (project_id, geometry_id),
            )
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _db_http_error(error) from error
    return Response(status_code=status.HTTP_204_NO_CONTENT)
