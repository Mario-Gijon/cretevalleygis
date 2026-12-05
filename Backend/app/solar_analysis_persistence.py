"""Immutable, geometry-revision-bound solar result snapshots."""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
from collections.abc import AsyncIterator
from datetime import datetime, timezone
from typing import Any, Literal
from uuid import UUID

import psycopg
from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from pydantic import BaseModel, ConfigDict, Field
from psycopg import AsyncConnection
from psycopg.types.json import Jsonb

from app.auth import Principal, can_access_owned_resource, current_principal
from app.database import api_connection
from app.solar_catalog import solar_catalog
from app.solar_zonal_api import (
    SolarZonalStatisticsResponse,
    calculate_solar_result,
    solar_calculation_http_error,
)
from app.solar_zonal_fingerprints import (
    FINGERPRINT_FORMAT,
    canonical_json_bytes,
    geometry_fingerprint,
)
from solar_products import PRODUCTS


logger = logging.getLogger("cretevalleygis.solar_analysis_persistence")
router = APIRouter(prefix="/api/projects", tags=["solar analysis persistence"])
PERSISTENCE_SCHEMA_VERSION = "1.0"
MAX_OFFSET = 2_147_483_647


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class SaveSolarAnalysisRequest(StrictModel):
    geometry_revision: int = Field(ge=1, le=2_147_483_647, strict=True)
    product_id: str = Field(min_length=1, max_length=128, strict=True)
    execution_fingerprint: str = Field(pattern=r"^[0-9a-f]{64}$", strict=True)


class SolarAnalysisCoverage(StrictModel):
    total_geometry_area_m2: float
    within_raster_area_m2: float
    valid_surface_area_m2: float
    nodata_area_m2: float
    outside_raster_area_m2: float
    raster_extent_percent: float
    valid_surface_percent: float
    valid_within_extent_percent: float


class SolarAnalysisSummary(StrictModel):
    id: UUID
    project_id: UUID
    geometry_id: UUID
    geometry_name: str
    geometry_revision: int
    current_geometry_revision: int
    is_current_revision: bool
    is_latest_for_revision_and_product: bool
    product_id: str
    source: str
    plane: str
    period: str
    unit: str
    data_status: Literal["available", "partial_data", "no_data"]
    coverage: SolarAnalysisCoverage
    result_schema_version: str
    algorithm_version: str
    calculated_at: datetime
    saved_at: datetime
    source_availability: str


class SolarAnalysisPage(StrictModel):
    items: list[SolarAnalysisSummary]
    limit: int
    offset: int
    has_more: bool
    next_offset: int | None


class SolarAnalysisDetail(SolarAnalysisSummary):
    persistence_schema_version: str
    geometry_crs: Literal["EPSG:4326"]
    geometry_fingerprint: str
    execution_fingerprint_format: Literal["solar-execution-v1"]
    execution_fingerprint: str
    content_fingerprint: str
    geometry_snapshot: dict[str, Any]
    result: SolarZonalStatisticsResponse


class SolarAnalysisError(StrictModel):
    detail: str


async def get_database() -> AsyncIterator[AsyncConnection]:
    async with api_connection() as connection:
        yield connection


def _database_http_error(error: psycopg.Error) -> HTTPException:
    code = error.sqlstate or ""
    if code in {"3F000", "42P01"}:
        return HTTPException(status_code=503, detail="Solar persistence is not prepared yet.")
    if code in {"55P03", "40P01", "40001"}:
        return HTTPException(status_code=503, detail="Solar persistence is busy; retry the request.")
    if code.startswith(("08", "57")) or isinstance(error, (psycopg.OperationalError, psycopg.InterfaceError)):
        return HTTPException(status_code=503, detail="Solar persistence is temporarily unavailable.")
    if code == "23503":
        return HTTPException(status_code=404, detail="The requested project or geometry was not found.")
    if code.startswith("22") or code in {"23502", "23514"}:
        return HTTPException(status_code=422, detail="The solar result violates the storage contract.")
    if code.startswith("23"):
        return HTTPException(status_code=409, detail="The solar result conflicts with stored data.")
    logger.error("Solar persistence query failed (SQLSTATE %s, %s)", code or "unknown", type(error).__name__)
    return HTTPException(status_code=500, detail="The solar persistence request could not be completed.")


def _parse_geojson(value: Any) -> dict[str, Any]:
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise ValueError("database geometry is not a GeoJSON object")
    return value


async def _current_source_availability(product_ids: set[str]) -> dict[str, str]:
    """Report current installation independently from immutable historical data."""
    states: dict[str, str] = {}
    for product_id in product_ids:
        product = solar_catalog.products_by_id.get(product_id)
        if product is None:
            states[product_id] = "no_longer_in_catalog"
            continue
        archive, _ = product
        try:
            availability = await asyncio.to_thread(solar_catalog._availability, archive)
            states[product_id] = availability.state
        except Exception as error:
            logger.warning("Solar source availability check failed (%s)", type(error).__name__)
            states[product_id] = "storage_unavailable"
    return states


def _summary(row: dict[str, Any], availability: str) -> SolarAnalysisSummary:
    result = row["result_payload"]
    if isinstance(result, str):
        result = json.loads(result)
    return SolarAnalysisSummary(
        id=row["id"],
        project_id=row["project_id"],
        geometry_id=row["geometry_id"],
        geometry_name=row["area_name_snapshot"],
        geometry_revision=row["geometry_revision"],
        current_geometry_revision=row["current_geometry_revision"],
        is_current_revision=row["geometry_revision"] == row["current_geometry_revision"],
        is_latest_for_revision_and_product=row["latest_rank"] == 1,
        product_id=row["product_id"],
        source=row["source"],
        plane=row["plane"],
        period=row["period"],
        unit=row["unit"],
        data_status=row["data_status"],
        coverage=result["coverage"],
        result_schema_version=row["result_schema_version"],
        algorithm_version=row["algorithm_version"],
        calculated_at=row["calculated_at"],
        saved_at=row["saved_at"],
        source_availability=availability,
    )


def _check_owner(row: dict[str, Any] | None, principal: Principal) -> None:
    if row is None or not can_access_owned_resource(row["owner_user_id"], principal):
        raise HTTPException(status_code=404, detail="Project or geometry not found.")


async def _geometry_row(
    connection: AsyncConnection,
    project_id: UUID,
    geometry_id: UUID,
    *,
    lock: bool = False,
) -> dict[str, Any] | None:
    lock_clause = " FOR UPDATE OF g, p" if lock else ""
    cursor = await connection.execute(
        "SELECT p.id AS project_id, p.owner_user_id, g.id AS geometry_id, g.name, "
        "g.geometry_revision, public.ST_AsGeoJSON(g.geometry, 17, 0) AS geometry_geojson "
        "FROM gis.projects AS p JOIN gis.geometries AS g ON g.project_id = p.id "
        f"WHERE p.id = %s AND g.id = %s{lock_clause}",
        (project_id, geometry_id),
    )
    return await cursor.fetchone()


def _analysis_values(
    *,
    geometry_row: dict[str, Any],
    geometry: dict[str, Any],
    product_id: str,
    result: dict[str, Any],
    geometry_fp: str,
    execution_fp: str,
    calculated_at: datetime,
) -> dict[str, Any]:
    product = result["product"]
    content_identity = {
        "persistence_schema_version": PERSISTENCE_SCHEMA_VERSION,
        "geometry_id": str(geometry_row["geometry_id"]),
        "geometry_revision": geometry_row["geometry_revision"],
        "geometry_crs": "EPSG:4326",
        "geometry_fingerprint": geometry_fp,
        "product_id": product_id,
        "execution_fingerprint_format": FINGERPRINT_FORMAT,
        "execution_fingerprint": execution_fp,
    }
    content_fp = hashlib.sha256(canonical_json_bytes(content_identity)).hexdigest()
    return {
        "geometry_id": geometry_row["geometry_id"],
        "geometry_revision": geometry_row["geometry_revision"],
        "area_name_snapshot": geometry_row["name"],
        "geometry_crs": "EPSG:4326",
        "geometry_snapshot": Jsonb(geometry),
        "geometry_fingerprint": geometry_fp,
        "product_id": product_id,
        "source": product["source"],
        "plane": product["plane"],
        "period": product["period"],
        "unit": product["unit"],
        "grid_resolution_degrees": product["resolution_degrees"],
        "persistence_schema_version": PERSISTENCE_SCHEMA_VERSION,
        "result_schema_version": result["schema_version"],
        "algorithm_version": result["algorithm_version"],
        "data_status": result["status"],
        "result_payload": Jsonb(result),
        "execution_fingerprint_format": FINGERPRINT_FORMAT,
        "execution_fingerprint": execution_fp,
        "content_fingerprint": content_fp,
        "calculated_at": calculated_at,
    }


@router.post(
    "/{project_id}/geometries/{geometry_id}/solar-analyses",
    response_model=SolarAnalysisDetail,
    status_code=status.HTTP_201_CREATED,
    responses={
        200: {"model": SolarAnalysisDetail, "description": "The identical immutable snapshot already existed."},
        401: {"model": SolarAnalysisError, "description": "A valid DSS session is required."},
        403: {"model": SolarAnalysisError, "description": "The GIS request origin is not allowed."},
        404: {"model": SolarAnalysisError, "description": "The resource or fixed solar product was not found."},
        409: {"model": SolarAnalysisError, "description": "The recalculated result or product is incompatible."},
        412: {"model": SolarAnalysisError, "description": "The saved geometry revision changed."},
        413: {"model": SolarAnalysisError, "description": "A solar analysis resource limit was exceeded."},
        422: {"model": SolarAnalysisError, "description": "The request body is invalid."},
        503: {"model": SolarAnalysisError, "description": "The solar calculation slot or persistence service is busy."},
        500: {"model": SolarAnalysisError, "description": "The request could not be completed."},
    },
    summary="Recalculate and persist a verified solar analysis for a saved geometry revision",
)
async def save_solar_analysis(
    project_id: UUID,
    geometry_id: UUID,
    payload: SaveSolarAnalysisRequest,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
    principal: Principal = Depends(current_principal),
) -> SolarAnalysisDetail:
    """Recalculate from database geometry, then save an immutable exact snapshot."""
    if payload.product_id not in PRODUCTS:
        raise HTTPException(status_code=404, detail="Unknown solar product ID.")

    try:
        async with connection.transaction():
            geometry_row = await _geometry_row(connection, project_id, geometry_id)
            _check_owner(geometry_row, principal)
            assert geometry_row is not None
            if geometry_row["geometry_revision"] != payload.geometry_revision:
                raise HTTPException(
                    status_code=412,
                    detail="The geometry changed. Fetch the saved geometry and recalculate before saving.",
                )
            geometry = _parse_geojson(geometry_row["geometry_geojson"])
            before_geometry_fp = geometry_fingerprint(geometry)
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_http_error(error) from error
    except (ValueError, TypeError, RecursionError) as error:
        logger.error("Saved solar geometry could not be canonicalized (%s)", type(error).__name__)
        raise HTTPException(status_code=409, detail="The saved geometry must be retrieved and recalculated.") from error

    # Raster/GEOS work runs outside the event loop and outside any DB transaction.
    try:
        result, calculated_geometry_fp, execution_fp = await asyncio.to_thread(
            calculate_solar_result, geometry, payload.product_id
        )
    except Exception as error:
        raise solar_calculation_http_error(error) from error
    if calculated_geometry_fp != before_geometry_fp or not hmac.compare_digest(
        execution_fp, payload.execution_fingerprint
    ):
        raise HTTPException(
            status_code=409,
            detail="The recalculated result differs from the analyzed result. Fetch the geometry and recalculate before saving.",
        )

    values = _analysis_values(
        geometry_row=geometry_row,
        geometry=geometry,
        product_id=payload.product_id,
        result=result,
        geometry_fp=calculated_geometry_fp,
        execution_fp=execution_fp,
        calculated_at=datetime.now(timezone.utc),
    )
    try:
        async with connection.transaction():
            locked = await _geometry_row(connection, project_id, geometry_id, lock=True)
            _check_owner(locked, principal)
            assert locked is not None
            if locked["geometry_revision"] != payload.geometry_revision:
                raise HTTPException(
                    status_code=412,
                    detail="The geometry changed during analysis. Fetch it and recalculate before saving.",
                )
            try:
                latest_geometry = _parse_geojson(locked["geometry_geojson"])
                latest_geometry_fp = geometry_fingerprint(latest_geometry)
            except (ValueError, TypeError, RecursionError) as error:
                raise HTTPException(
                    status_code=412,
                    detail="The geometry changed during analysis. Fetch it and recalculate before saving.",
                ) from error
            if latest_geometry_fp != calculated_geometry_fp:
                raise HTTPException(
                    status_code=412,
                    detail="The geometry changed during analysis. Fetch it and recalculate before saving.",
                )

            inserted = await connection.execute(
                "INSERT INTO gis.geometry_solar_analyses "
                "(geometry_id, geometry_revision, area_name_snapshot, geometry_crs, geometry_snapshot, geometry_fingerprint, "
                "product_id, source, plane, period, unit, grid_resolution_degrees, persistence_schema_version, "
                "result_schema_version, algorithm_version, data_status, result_payload, execution_fingerprint_format, "
                "execution_fingerprint, content_fingerprint, calculated_at) "
                "VALUES (%(geometry_id)s, %(geometry_revision)s, %(area_name_snapshot)s, %(geometry_crs)s, %(geometry_snapshot)s, "
                "%(geometry_fingerprint)s, %(product_id)s, %(source)s, %(plane)s, %(period)s, %(unit)s, "
                "%(grid_resolution_degrees)s, %(persistence_schema_version)s, %(result_schema_version)s, "
                "%(algorithm_version)s, %(data_status)s, %(result_payload)s, %(execution_fingerprint_format)s, "
                "%(execution_fingerprint)s, "
                "%(content_fingerprint)s, %(calculated_at)s) "
                "ON CONFLICT (geometry_id, geometry_revision, product_id, content_fingerprint) DO NOTHING "
                "RETURNING id",
                values,
            )
            inserted_row = await inserted.fetchone()
            created = inserted_row is not None
            if created:
                analysis_id = inserted_row["id"]
            else:
                existing = await connection.execute(
                    "SELECT id FROM gis.geometry_solar_analyses WHERE geometry_id = %s "
                    "AND geometry_revision = %s AND product_id = %s AND content_fingerprint = %s",
                    (geometry_id, payload.geometry_revision, payload.product_id, values["content_fingerprint"]),
                )
                existing_row = await existing.fetchone()
                if existing_row is None:
                    raise HTTPException(status_code=409, detail="The identical solar result could not be recovered; retry.")
                analysis_id = existing_row["id"]

            detail_cursor = await connection.execute(
                _DETAIL_QUERY,
                (project_id, geometry_id, analysis_id),
            )
            detail_row = await detail_cursor.fetchone()
            if detail_row is None:
                raise HTTPException(status_code=404, detail="Solar analysis not found.")
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_http_error(error) from error

    availability = (await _current_source_availability({payload.product_id}))[payload.product_id]
    response.status_code = status.HTTP_201_CREATED if created else status.HTTP_200_OK
    response.headers["Cache-Control"] = "no-store"
    return _detail(detail_row, availability)


_BASE_FIELDS = """
    a.id, p.id AS project_id, a.geometry_id, a.area_name_snapshot,
    a.geometry_revision, g.geometry_revision AS current_geometry_revision,
    a.product_id, a.source, a.plane, a.period, a.unit, a.data_status,
    a.result_schema_version, a.algorithm_version, a.calculated_at, a.saved_at,
    a.result_payload, a.persistence_schema_version, a.geometry_crs, a.geometry_fingerprint,
    a.execution_fingerprint_format, a.execution_fingerprint, a.content_fingerprint, a.geometry_snapshot
"""
_DETAIL_QUERY = f"""
    SELECT {_BASE_FIELDS}, 1 + (
        SELECT count(*) FROM gis.geometry_solar_analyses AS newer
        WHERE newer.geometry_id = a.geometry_id
          AND newer.geometry_revision = a.geometry_revision
          AND newer.product_id = a.product_id
          AND (
              newer.calculated_at > a.calculated_at
              OR (newer.calculated_at = a.calculated_at AND newer.saved_at > a.saved_at)
              OR (newer.calculated_at = a.calculated_at AND newer.saved_at = a.saved_at AND newer.id > a.id)
          )
    )::bigint AS latest_rank
    FROM gis.geometry_solar_analyses AS a
    JOIN gis.geometries AS g ON g.id = a.geometry_id
    JOIN gis.projects AS p ON p.id = g.project_id
    WHERE p.id = %s AND g.id = %s AND a.id = %s
"""


def _detail(row: dict[str, Any], availability: str) -> SolarAnalysisDetail:
    values = _summary(row, availability).model_dump()
    result = row["result_payload"]
    geometry = row["geometry_snapshot"]
    if isinstance(result, str):
        result = json.loads(result)
    if isinstance(geometry, str):
        geometry = json.loads(geometry)
    return SolarAnalysisDetail(
        **values,
        persistence_schema_version=row["persistence_schema_version"],
        geometry_crs=row["geometry_crs"],
        geometry_fingerprint=row["geometry_fingerprint"].strip(),
        execution_fingerprint_format=row["execution_fingerprint_format"],
        execution_fingerprint=row["execution_fingerprint"].strip(),
        content_fingerprint=row["content_fingerprint"].strip(),
        geometry_snapshot=geometry,
        result=result,
    )


@router.get(
    "/{project_id}/geometries/{geometry_id}/solar-analyses",
    response_model=SolarAnalysisPage,
    responses={
        401: {"model": SolarAnalysisError},
        403: {"model": SolarAnalysisError},
        404: {"model": SolarAnalysisError},
        503: {"model": SolarAnalysisError},
        500: {"model": SolarAnalysisError},
    },
    summary="List solar analysis snapshots for a saved geometry",
)
async def list_solar_analyses(
    project_id: UUID,
    geometry_id: UUID,
    response: Response,
    limit: int = Query(default=50, ge=1, le=100),
    offset: int = Query(default=0, ge=0, le=MAX_OFFSET),
    product_id: str | None = Query(default=None, min_length=1, max_length=128),
    current_only: bool = Query(default=False),
    geometry_revision: int | None = Query(default=None, ge=1, le=2_147_483_647),
    connection: AsyncConnection = Depends(get_database),
    principal: Principal = Depends(current_principal),
) -> SolarAnalysisPage:
    # Historical snapshots remain addressable by their stored product ID even
    # after that product has been retired from the live catalog. The query is
    # still bounded and authorization is checked against the owning geometry.
    try:
        async with connection.transaction():
            geometry_row = await _geometry_row(connection, project_id, geometry_id)
            _check_owner(geometry_row, principal)
            assert geometry_row is not None
            cursor = await connection.execute(
                "WITH ranked AS ("
                " SELECT a.*, g.project_id, g.geometry_revision AS current_geometry_revision, "
                " row_number() OVER (PARTITION BY a.geometry_revision, a.product_id "
                " ORDER BY a.calculated_at DESC, a.saved_at DESC, a.id DESC) AS latest_rank "
                " FROM gis.geometry_solar_analyses AS a "
                " JOIN gis.geometries AS g ON g.id = a.geometry_id "
                " WHERE g.id = %s AND g.project_id = %s"
                ") SELECT "
                " id, project_id, geometry_id, area_name_snapshot, geometry_revision, current_geometry_revision, "
                " product_id, source, plane, period, unit, data_status, result_schema_version, algorithm_version, "
                " calculated_at, saved_at, result_payload, latest_rank "
                "FROM ranked WHERE (%s::text IS NULL OR product_id = %s) "
                "AND (%s::boolean = false OR geometry_revision = current_geometry_revision) "
                "AND (%s::integer IS NULL OR geometry_revision = %s) "
                "ORDER BY calculated_at DESC, saved_at DESC, id DESC LIMIT %s OFFSET %s",
                (geometry_id, project_id, product_id, product_id, current_only, geometry_revision,
                 geometry_revision, limit + 1, offset),
            )
            rows = await cursor.fetchall()
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_http_error(error) from error

    has_more = len(rows) > limit
    page_rows = rows[:limit]
    states = await _current_source_availability({row["product_id"] for row in page_rows})
    response.headers["Cache-Control"] = "no-store"
    return SolarAnalysisPage(
        items=[_summary(row, states[row["product_id"]]) for row in page_rows],
        limit=limit,
        offset=offset,
        has_more=has_more,
        next_offset=offset + limit if has_more else None,
    )


@router.get(
    "/{project_id}/geometries/{geometry_id}/solar-analyses/{analysis_uuid}",
    response_model=SolarAnalysisDetail,
    responses={
        401: {"model": SolarAnalysisError},
        403: {"model": SolarAnalysisError},
        404: {"model": SolarAnalysisError},
        503: {"model": SolarAnalysisError},
        500: {"model": SolarAnalysisError},
    },
    summary="Retrieve an immutable solar analysis snapshot",
)
async def get_solar_analysis(
    project_id: UUID,
    geometry_id: UUID,
    analysis_uuid: UUID,
    response: Response,
    connection: AsyncConnection = Depends(get_database),
    principal: Principal = Depends(current_principal),
) -> SolarAnalysisDetail:
    try:
        async with connection.transaction():
            geometry_row = await _geometry_row(connection, project_id, geometry_id)
            _check_owner(geometry_row, principal)
            assert geometry_row is not None
            cursor = await connection.execute(_DETAIL_QUERY, (project_id, geometry_id, analysis_uuid))
            row = await cursor.fetchone()
    except HTTPException:
        raise
    except psycopg.Error as error:
        raise _database_http_error(error) from error
    if row is None:
        raise HTTPException(status_code=404, detail="Solar analysis not found.")
    availability = (await _current_source_availability({row["product_id"]}))[row["product_id"]]
    response.headers["Cache-Control"] = "no-store"
    return _detail(row, availability)
