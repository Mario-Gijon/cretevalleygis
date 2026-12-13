from __future__ import annotations

import asyncio
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
import copy
from dataclasses import dataclass, field
from datetime import datetime, timezone
import hashlib
import json
import logging
import math
import os
from pathlib import Path
import re
import subprocess
import threading
import tempfile
from typing import Any, Literal
from uuid import UUID, uuid4
from urllib.parse import urlencode

from fastapi import FastAPI, HTTPException, Query, Request, status
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.responses import JSONResponse
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from osgeo import gdal
from app.database import DatabaseUnavailable, check_database
from app.auth import Principal, assert_project_access, current_principal, shared_auth_middleware
from app.analysis_persistence import router as analysis_persistence_router
from app.objective_comparisons import router as objective_comparisons_router
from app.issue_preparation import router as issue_preparation_router
from app.dss_issue_view import router as dss_issue_view_router
from app.routers.projects import router as projects_router
from app.solar_catalog import router as solar_catalog_router
from app.solar_analysis_persistence import router as solar_analysis_persistence_router
from app.solar_zonal_api import router as solar_zonal_statistics_router

from terrain_request import (
    MAX_BBOX_SPAN_DEGREES,
    MAX_RASTER_PIXELS,
    MAX_TILES_PER_RUN,
    PROCESSING_RESOLUTION_M,
    LEGACY_TERRAIN_PREPARATION_VERSION,
    PREVIOUS_TERRAIN_PREPARATION_VERSION,
    TERRAIN_PREPARATION_VERSION,
    selected_tiles,
    validate_bbox_values,
)
from terrain_derivative_config import (
    DERIVATIVE_STYLE_VERSION,
    LEGACY_DERIVATIVE_STYLE_VERSION,
    PREVIOUS_DERIVATIVE_STYLE_VERSION,
)
from terrain_style_config import REGIONAL_ELEVATION_STYLE_VERSION, regional_elevation_style
from app.zonal_statistics import SCHEMA_VERSION as ZONAL_STATISTICS_SCHEMA_VERSION
from app.zonal_statistics import calculate_zonal_terrain_statistics, geometry_bbox_wgs84
from app.terrain_model import (
    COPERNICUS_SOURCE as TERRAIN_MODEL_SOURCE,
    DEFAULT_MAX_DIMENSION as DEFAULT_TERRAIN_MODEL_MAX_DIMENSION,
    MAX_MAX_DIMENSION as MAX_TERRAIN_MODEL_MAX_DIMENSION,
    MIN_MAX_DIMENSION as MIN_TERRAIN_MODEL_MAX_DIMENSION,
    SCHEMA_VERSION as TERRAIN_MODEL_SCHEMA_VERSION,
    TerrainModelError,
    extract_terrain_model,
    validate_geometry as validate_terrain_model_geometry,
)
from app.geometry_operations import (
    MAX_BUFFER_DISTANCE_M,
    MAX_SPLIT_CUT_GEOMETRIES,
    MAX_SIMPLIFY_TOLERANCE_M,
    GeometryEngineUnavailable,
    GeometryOperationError,
    create_buffer,
    create_convex_hull,
    create_multiple_overlay,
    create_overlay,
    create_surface_split,
    create_topology_preserving_simplification,
)
from app.place_search import PlaceSearchUnavailable, SOURCE_LABEL as PLACE_SEARCH_SOURCE, search_places


REGION_ROOT = Path(os.environ.get("TERRAIN_REGION_ROOT", "/io/data/terrain/regions"))
SCRIPT_PATH = Path(os.environ.get("TERRAIN_SCRIPT_PATH", "/io/scripts/prepare-terrain.py"))
STYLE_REFRESH_SCRIPT_PATH = Path(os.environ.get(
    "TERRAIN_STYLE_REFRESH_SCRIPT_PATH", "/io/scripts/refresh-terrain-style.py"
))
WMS_URL = os.environ.get("PUBLIC_QGIS_WMS_URL", "http://localhost:8085/ogc/world")
ANALYSIS_ROOT = Path(os.environ.get("TERRAIN_ANALYSIS_ROOT", str(REGION_ROOT.parent / "analyses")))
LEGACY_ANALYSIS_SCHEMA_VERSION = (
    f"terrain-zonal-{ZONAL_STATISTICS_SCHEMA_VERSION}-{LEGACY_DERIVATIVE_STYLE_VERSION}"
)
PREVIOUS_ANALYSIS_SCHEMA_VERSION = (
    f"terrain-zonal-{ZONAL_STATISTICS_SCHEMA_VERSION}-{PREVIOUS_DERIVATIVE_STYLE_VERSION}-"
    f"{PREVIOUS_TERRAIN_PREPARATION_VERSION}"
)
ANALYSIS_SCHEMA_VERSION = (
    f"terrain-zonal-{ZONAL_STATISTICS_SCHEMA_VERSION}-{DERIVATIVE_STYLE_VERSION}-{TERRAIN_PREPARATION_VERSION}"
)
SUPPORTED_ANALYSIS_SCHEMA_VERSIONS = {
    LEGACY_ANALYSIS_SCHEMA_VERSION: LEGACY_TERRAIN_PREPARATION_VERSION,
    PREVIOUS_ANALYSIS_SCHEMA_VERSION: PREVIOUS_TERRAIN_PREPARATION_VERSION,
    ANALYSIS_SCHEMA_VERSION: TERRAIN_PREPARATION_VERSION,
    # Keep immutable results from earlier zonal contracts readable. These
    # entries are read compatibility only; new analyses use the current schema.
    f"terrain-zonal-1.3-{LEGACY_DERIVATIVE_STYLE_VERSION}": LEGACY_TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.3-{PREVIOUS_DERIVATIVE_STYLE_VERSION}-{PREVIOUS_TERRAIN_PREPARATION_VERSION}": PREVIOUS_TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.3-{DERIVATIVE_STYLE_VERSION}-{TERRAIN_PREPARATION_VERSION}": TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.2-{LEGACY_DERIVATIVE_STYLE_VERSION}": LEGACY_TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.2-{PREVIOUS_DERIVATIVE_STYLE_VERSION}-{PREVIOUS_TERRAIN_PREPARATION_VERSION}": PREVIOUS_TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.2-{DERIVATIVE_STYLE_VERSION}-{TERRAIN_PREPARATION_VERSION}": TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.1-{LEGACY_DERIVATIVE_STYLE_VERSION}": LEGACY_TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.1-{PREVIOUS_DERIVATIVE_STYLE_VERSION}-{PREVIOUS_TERRAIN_PREPARATION_VERSION}": PREVIOUS_TERRAIN_PREPARATION_VERSION,
    f"terrain-zonal-1.1-{DERIVATIVE_STYLE_VERSION}-{TERRAIN_PREPARATION_VERSION}": TERRAIN_PREPARATION_VERSION,
}
SUPPORTED_ANALYSIS_ZONAL_SCHEMA_VERSIONS = {
    schema: schema.split("-", 3)[2]
    for schema in SUPPORTED_ANALYSIS_SCHEMA_VERSIONS
}
COPERNICUS_SOURCE = "Copernicus DEM GLO-30 Public"
ANALYSIS_ID_PATTERN = re.compile(r"^[0-9a-f]{16}$")
ANALYSIS_STATUS_LABELS = {
    "queued": "Pendiente",
    "checking_data": "Comprobando datos",
    "preparing_elevation": "Preparando elevaciones",
    "generating_derivatives": "Generando pendientes y orientación",
    "calculating_statistics": "Calculando estadísticas",
    "completed": "Completado",
    "failed": "Error",
}


def positive_timeout(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, default))
    except ValueError as error:
        raise RuntimeError(f"{name} must be a positive integer") from error
    if value <= 0:
        raise RuntimeError(f"{name} must be a positive integer")
    return value


JOB_TIMEOUT_SECONDS = positive_timeout("TERRAIN_JOB_TIMEOUT_SECONDS", 1800)
STYLE_REFRESH_TIMEOUT_SECONDS = positive_timeout("TERRAIN_STYLE_REFRESH_TIMEOUT_SECONDS", 120)

REGION_ROOT.mkdir(parents=True, exist_ok=True)
ANALYSIS_ROOT.mkdir(parents=True, exist_ok=True)


class TerrainPreparationRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)

    area_name: str = Field(min_length=1, max_length=80)
    bbox_wgs84: tuple[float, float, float, float]

    @field_validator("bbox_wgs84")
    @classmethod
    def validate_extent(cls, value: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
        bbox = validate_bbox_values(tuple(round(coordinate, 8) for coordinate in value))
        selected_tiles(bbox)
        return bbox


class TerrainAnalysisRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)

    area_name: str = Field(min_length=1, max_length=120)
    geometry: dict[str, Any]

    @field_validator("geometry")
    @classmethod
    def validate_geometry(cls, value: dict[str, Any]) -> dict[str, Any]:
        bbox = geometry_bbox_wgs84(value)
        selected_tiles(tuple(round(coordinate, 8) for coordinate in bbox))
        return value


class GeometryBufferRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    geometry: dict[str, Any]
    distance_m: float = Field(gt=0, le=MAX_BUFFER_DISTANCE_M, strict=True)
    direction: Literal["outward", "inward"] = "outward"


class GeometryOverlayRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    operation: Literal["union", "intersection", "difference"]
    geometry_a: dict[str, Any]
    geometry_b: dict[str, Any]


class GeometryOverlayMultipleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    operation: Literal["union", "intersection", "difference", "symmetric_difference"]
    geometries: list[dict[str, Any]]


class GeometryConvexHullRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    geometries: list[dict[str, Any]] = Field(min_length=1, max_length=20)


class GeometrySimplifyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    geometry: dict[str, Any]
    tolerance_m: float = Field(gt=0, le=MAX_SIMPLIFY_TOLERANCE_M)

    @field_validator("tolerance_m", mode="before")
    @classmethod
    def validate_tolerance_number(cls, value: Any) -> Any:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("tolerance_m must be a finite positive number")
        if not math.isfinite(value):
            raise ValueError("tolerance_m must be a finite positive number")
        return value


class GeometrySplitRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        strict=True,
        allow_inf_nan=False,
        json_schema_extra={
            "examples": [{
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
                },
                "cut_lines": [{
                    "type": "LineString",
                    "coordinates": [[0.5, -0.1], [0.5, 1.1]],
                }],
            }],
        },
    )

    geometry: dict[str, Any] = Field(description="GeoJSON WGS84 Polygon o MultiPolygon que se dividirá.")
    cut_lines: list[dict[str, Any]] = Field(
        min_length=1,
        max_length=MAX_SPLIT_CUT_GEOMETRIES,
        description="Entre 1 y 20 geometrías LineString/MultiLineString; máximo 20 líneas internas.",
    )


class TerrainModelPoint(BaseModel):
    east: float
    north: float


class TerrainModelOrigin(BaseModel):
    projected_m: TerrainModelPoint
    local_m: TerrainModelPoint
    definition: str


class TerrainModelGrid(BaseModel):
    columns: int = Field(ge=2, le=MAX_TERRAIN_MODEL_MAX_DIMENSION)
    rows: int = Field(ge=2, le=MAX_TERRAIN_MODEL_MAX_DIMENSION)
    first_sample_local_m: TerrainModelPoint
    sample_spacing_m: TerrainModelPoint
    column_order: Literal["west_to_east"]
    row_order: Literal["north_to_south"]
    position_convention: str
    sampling_method: Literal["native_pixel_centres", "bilinear_at_cell_centres"]
    values_m: list[list[float | None]]

    @model_validator(mode="after")
    def validate_grid_dimensions(self) -> "TerrainModelGrid":
        if len(self.values_m) != self.rows or any(len(row) != self.columns for row in self.values_m):
            raise ValueError("terrain grid values must match the declared rows and columns")
        return self


class TerrainModelCoverage(BaseModel):
    availability: Literal["available", "partial", "no_data", "insufficient_data"]
    valid_samples: int = Field(ge=0)
    missing_samples: int = Field(ge=0)
    valid_sample_fraction: float = Field(ge=0.0, le=1.0)


class TerrainModelExtent(BaseModel):
    west: float
    south: float
    east: float
    north: float


class TerrainModelElevationRange(BaseModel):
    minimum: float
    maximum: float


class TerrainModelContext(BaseModel):
    requested_margin_m: float = Field(ge=0.0)
    was_clipped_to_coverage: bool


class TerrainModelResponse(BaseModel):
    schema_version: Literal["1.0"] = TERRAIN_MODEL_SCHEMA_VERSION
    analysis_id: str
    source: Literal["Copernicus DEM GLO-30 Public"]
    model_type: Literal["DSM"]
    horizontal_crs: str
    vertical_reference: str | None
    units: dict[Literal["horizontal", "vertical"], str]
    source_resolution_m: TerrainModelPoint
    source_nodata: float | None
    extent_projected_m: TerrainModelExtent
    local_origin: TerrainModelOrigin
    geometry_local_m: dict[str, Any]
    grid: TerrainModelGrid
    coverage: TerrainModelCoverage
    sampled_elevation_range_m: TerrainModelElevationRange | None
    context: TerrainModelContext
    warnings: list[str]

    @model_validator(mode="after")
    def validate_grid_coverage(self) -> "TerrainModelResponse":
        total = self.grid.rows * self.grid.columns
        if self.coverage.valid_samples + self.coverage.missing_samples != total:
            raise ValueError("terrain grid coverage counts do not match its dimensions")
        expected_fraction = self.coverage.valid_samples / total
        if not math.isclose(self.coverage.valid_sample_fraction, expected_fraction, abs_tol=1e-6):
            raise ValueError("terrain grid valid fraction does not match its sample counts")
        return self


class TerrainModelDerivativeCoverage(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    availability: Literal["available", "partial", "no_data"]
    total_samples: int = Field(ge=1, le=MAX_TERRAIN_MODEL_MAX_DIMENSION**2)
    valid_samples: int = Field(ge=0)
    missing_samples: int = Field(ge=0)
    valid_sample_fraction: float = Field(ge=0.0, le=1.0)
    invalid_domain_samples: int = Field(ge=0)
    valid_with_elevation_samples: int = Field(ge=0)
    valid_with_elevation_fraction: float = Field(ge=0.0, le=1.0)
    elevation_valid_samples: int = Field(ge=0)
    fraction_of_elevation_samples_covered: float = Field(ge=0.0, le=1.0)

    @model_validator(mode="after")
    def validate_counts(self) -> "TerrainModelDerivativeCoverage":
        if self.valid_samples + self.missing_samples != self.total_samples:
            raise ValueError("derivative coverage counts do not match the target grid")
        if self.invalid_domain_samples > self.missing_samples:
            raise ValueError("invalid-domain samples must be included in missing samples")
        if self.valid_with_elevation_samples > min(self.valid_samples, self.elevation_valid_samples):
            raise ValueError("derivative/elevation overlap exceeds valid sample counts")
        expected_valid = self.valid_samples / self.total_samples
        expected_joint = self.valid_with_elevation_samples / self.total_samples
        expected_elevation_fraction = (
            self.valid_with_elevation_samples / self.elevation_valid_samples
            if self.elevation_valid_samples else 0.0
        )
        if (
            not math.isclose(self.valid_sample_fraction, expected_valid, abs_tol=1e-7)
            or not math.isclose(self.valid_with_elevation_fraction, expected_joint, abs_tol=1e-7)
            or not math.isclose(self.fraction_of_elevation_samples_covered, expected_elevation_fraction, abs_tol=1e-7)
        ):
            raise ValueError("derivative coverage fractions do not match their sample counts")
        expected_availability = "no_data" if self.valid_samples == 0 else "partial" if self.missing_samples else "available"
        if self.availability != expected_availability:
            raise ValueError("derivative availability does not match its sample counts")
        return self


class TerrainModelAspectCoverage(TerrainModelDerivativeCoverage):
    directional_samples: int = Field(ge=0)
    flat_samples: int = Field(ge=0)

    @model_validator(mode="after")
    def validate_aspect_counts(self) -> "TerrainModelAspectCoverage":
        if self.directional_samples + self.flat_samples != self.valid_samples:
            raise ValueError("aspect directional and flat counts do not match valid samples")
        return self


class TerrainModelSlopeGrid(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    unit: Literal["percent"]
    values_percent: list[list[float | None]]
    coverage: TerrainModelDerivativeCoverage


class TerrainModelAspectGrid(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    unit: Literal["degrees"]
    reference: Literal["grid_north"]
    values_degrees: list[list[float | None]]
    flat_mask: list[list[bool]]
    coverage: TerrainModelAspectCoverage


class TerrainModelDerivatives(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    source: Literal["Copernicus DEM GLO-30 Public"]
    algorithm: Literal["Horn"]
    derivative_version: str
    analysis_manifest_version: str
    source_elevation_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    source_resolution_m: TerrainModelPoint
    source_horizontal_crs: str
    source_horizontal_units: Literal["m"]
    target_grid: Literal["grid"]
    sampling_method: Literal["native_pixel_centres", "nearest_neighbor_at_common_cell_centres"]
    resampling_policy: str
    slope: TerrainModelSlopeGrid
    aspect: TerrainModelAspectGrid
    flat_slope_threshold_percent: float = Field(ge=0.0)
    warnings: list[str]


class TerrainModelDerivativesResponse(TerrainModelResponse):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    schema_version: Literal["1.1"] = "1.1"
    derivatives: TerrainModelDerivatives

    @model_validator(mode="after")
    def validate_derivative_grids(self) -> "TerrainModelDerivativesResponse":
        rows = self.grid.rows
        columns = self.grid.columns
        elevation = self.grid.values_m
        slope = self.derivatives.slope.values_percent
        aspect = self.derivatives.aspect.values_degrees
        flat = self.derivatives.aspect.flat_mask
        total = rows * columns
        elevation_valid = sum(sample is not None for row in elevation for sample in row)
        if elevation_valid != self.coverage.valid_samples:
            raise ValueError("elevation coverage counts do not match its matrix")

        for name, matrix in (("slope", slope), ("aspect", aspect), ("aspect flat mask", flat)):
            if len(matrix) != rows or any(len(row) != columns for row in matrix):
                raise ValueError(f"{name} grid dimensions do not match the elevation grid")

        slope_coverage = self.derivatives.slope.coverage
        slope_samples = [sample for row in slope for sample in row if sample is not None]
        if (
            slope_coverage.total_samples != total
            or len(slope_samples) != slope_coverage.valid_samples
            or slope_coverage.elevation_valid_samples != elevation_valid
            or any(sample < 0 for sample in slope_samples)
        ):
            raise ValueError("slope matrix contradicts its coverage or domain")
        slope_overlap = sum(
            slope[row][column] is not None and elevation[row][column] is not None
            for row in range(rows) for column in range(columns)
        )
        if slope_overlap != slope_coverage.valid_with_elevation_samples:
            raise ValueError("slope/elevation overlap does not match the matrices")

        aspect_coverage = self.derivatives.aspect.coverage
        direction_samples = [sample for row in aspect for sample in row if sample is not None]
        flat_samples = sum(is_flat for row in flat for is_flat in row)
        if (
            aspect_coverage.total_samples != total
            or len(direction_samples) + flat_samples != aspect_coverage.valid_samples
            or aspect_coverage.elevation_valid_samples != elevation_valid
            or aspect_coverage.directional_samples != len(direction_samples)
            or aspect_coverage.flat_samples != flat_samples
            or any(sample < 0 or sample > 360 for sample in direction_samples)
        ):
            raise ValueError("aspect matrix contradicts its coverage or domain")
        if any(flat[row][column] and aspect[row][column] is not None for row in range(rows) for column in range(columns)):
            raise ValueError("flat aspect samples cannot also contain a direction")
        aspect_overlap = sum(
            (aspect[row][column] is not None or flat[row][column]) and elevation[row][column] is not None
            for row in range(rows) for column in range(columns)
        )
        if aspect_overlap != aspect_coverage.valid_with_elevation_samples:
            raise ValueError("aspect/elevation overlap does not match the matrices")
        if self.derivatives.source_horizontal_crs != self.horizontal_crs:
            raise ValueError("derivative CRS does not match the elevation grid")
        if self.derivatives.sampling_method == "native_pixel_centres" and self.grid.sampling_method != "native_pixel_centres":
            raise ValueError("native derivative sampling requires a native elevation grid")
        if self.derivatives.sampling_method == "nearest_neighbor_at_common_cell_centres" and self.grid.sampling_method != "bilinear_at_cell_centres":
            raise ValueError("nearest derivative sampling requires the reduced elevation grid")
        return self


@dataclass
class TerrainJob:
    job_id: str
    area_name: str
    bbox_wgs84: tuple[float, float, float, float]
    cache_id: str | None = None
    owner_user_id: str | None = None
    status: str = "queued"
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    started_at: str | None = None
    completed_at: str | None = None
    result: dict[str, Any] | None = None
    error: str | None = None
    reused: bool = False
    derivatives_status: str = "idle"
    derivatives_started_at: str | None = None
    derivatives_completed_at: str | None = None
    derivatives_error: str | None = None


@dataclass
class TerrainAnalysisJob:
    analysis_id: str
    area_name: str
    geometry: dict[str, Any]
    bbox_wgs84: tuple[float, float, float, float]
    processing_version: str = TERRAIN_PREPARATION_VERSION
    status: str = "queued"
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    started_at: str | None = None
    completed_at: str | None = None
    result: dict[str, Any] | None = None
    source: str | None = None
    resolution_m: int | None = None
    horizontal_crs: str | None = None
    terrain_job_id: str | None = None
    raster_paths: dict[str, str] | None = None
    raster_fingerprints: dict[str, dict[str, Any]] | None = None
    terrain_reused: bool = False
    derivatives_reused: bool = False
    reused: bool = False
    error: dict[str, str] | None = None
    persistent_geometry_id: str | None = None
    persistent_geometry_revision: int | None = None
    persistent_geometry_bindings: list[dict[str, Any]] = field(default_factory=list)
    execution_generation: str = field(default_factory=lambda: uuid4().hex)
    access_scope: str | None = None
    project_id: str | None = None


jobs: dict[str, TerrainJob] = {}
user_terrain_jobs: OrderedDict[str, TerrainJob] = OrderedDict()
analysis_jobs: dict[str, TerrainAnalysisJob] = {}
jobs_lock = threading.Lock()
geometry_split_lock = threading.Lock()
analysis_manifest_locks_guard = threading.Lock()
analysis_manifest_locks: dict[str, threading.RLock] = {}
terrain_model_lock = threading.Lock()
active_job_id: str | None = None
executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="terrain-preparation")
MAX_USER_TERRAIN_JOB_HANDLES = 1024

logger = logging.getLogger("cretevalleygis.analysis")


class ApiRequestBodyLimit:
    """Bound request buffering for GIS API mutations before JSON parsing."""

    def __init__(self, app, maximum_bytes: int = 8 * 1024 * 1024):
        self.app = app
        self.maximum_bytes = maximum_bytes

    async def __call__(self, scope, receive, send):
        if (
            scope.get("type") != "http"
            or not scope.get("path", "").startswith("/api/")
            or scope.get("method") not in {"POST", "PATCH", "PUT"}
        ):
            await self.app(scope, receive, send)
            return

        headers = dict(scope.get("headers", []))
        raw_length = headers.get(b"content-length")
        if raw_length is not None:
            try:
                if int(raw_length) > self.maximum_bytes:
                    await JSONResponse(
                        {"detail": "Request body exceeds the 8 MiB GIS API limit."},
                        status_code=413,
                    )(scope, receive, send)
                    return
            except ValueError:
                await JSONResponse(
                    {"detail": "Invalid Content-Length header."}, status_code=400
                )(scope, receive, send)
                return

        chunks: list[bytes] = []
        size = 0
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                return
            chunk = message.get("body", b"")
            size += len(chunk)
            if size > self.maximum_bytes:
                await JSONResponse(
                    {"detail": "Request body exceeds the 8 MiB GIS API limit."},
                    status_code=413,
                )(scope, receive, send)
                return
            chunks.append(chunk)
            if not message.get("more_body", False):
                break

        replayed = False

        async def replay_body():
            nonlocal replayed
            if not replayed:
                replayed = True
                return {"type": "http.request", "body": b"".join(chunks), "more_body": False}
            return await receive()

        await self.app(scope, replay_body, send)


@asynccontextmanager
async def lifespan(_: FastAPI):
    yield
    executor.shutdown(wait=False, cancel_futures=True)


app = FastAPI(
    title="Crete Valley GIS Backend",
    version="0.1.0",
    description=(
        "Local GIS API for terrain preparation and analysis, plus optional PostGIS persistence "
        "for projects, GeoJSON geometries, immutable analysis results, server-calculated objective comparison drafts, "
        "and immutable comparison publications."
    ),
    lifespan=lifespan,
)
app.middleware("http")(shared_auth_middleware)


@app.get("/api/auth/me")
def shared_dss_session(request: Request) -> dict[str, Any]:
    principal = getattr(request.state, "principal", None)
    if not isinstance(principal, Principal):
        raise HTTPException(status_code=401, detail="A valid DSS session is required.")
    return {"user_id": principal.user_id, "role": principal.role, "source": principal.source}


app.include_router(projects_router)
app.include_router(analysis_persistence_router)
app.include_router(objective_comparisons_router)
app.include_router(issue_preparation_router)
app.include_router(dss_issue_view_router)
app.include_router(solar_catalog_router)
app.include_router(solar_zonal_statistics_router)
app.include_router(solar_analysis_persistence_router)
app.add_middleware(ApiRequestBodyLimit)


@app.exception_handler(DatabaseUnavailable)
async def database_unavailable_handler(_: Request, __: DatabaseUnavailable) -> JSONResponse:
    return JSONResponse(
        {"detail": "GIS persistence is temporarily unavailable."},
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
    )


@app.exception_handler(RequestValidationError)
async def request_validation_handler(request: Request, error: RequestValidationError) -> JSONResponse:
    if request.url.path.startswith("/api/projects") or request.url.path in {
        "/api/analysis/jobs",
        "/api/terrain/jobs",
        "/api/geometry/buffer",
        "/api/geometry/overlay",
        "/api/geometry/overlay/multiple",
        "/api/geometry/convex-hull",
        "/api/geometry/simplify",
        "/api/geometry/split",
        "/api/solar/zonal-statistics",
    }:
        # Do not echo submitted geometry fragments or parser internals.
        if request.url.path in {"/api/analysis/jobs", "/api/terrain/jobs"}:
            validation_messages = []
            for item in error.errors():
                context = item.get("ctx")
                validation_messages.append(str(
                    context.get("error", item.get("msg", ""))
                    if isinstance(context, dict) else item.get("msg", "")
                ))
            raster_limit_terms = (
                "extent exceeds the configured maximum",
                "area intersects",
                "projected raster at",
            )
            if any(term in message.lower() for message in validation_messages for term in raster_limit_terms):
                return JSONResponse(
                    {
                        "detail": (
                            "La geometría vectorial puede guardarse, pero supera los límites del análisis de terreno "
                            "por extensión, teselas o píxeles."
                        )
                    },
                    status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
                )
        return JSONResponse(
            {"detail": "Request body or parameters are invalid for this GIS operation."},
            status_code=status.HTTP_422_UNPROCESSABLE_CONTENT,
        )
    return await request_validation_exception_handler(request, error)


def request_id_for(area_name: str, bbox_wgs84: tuple[float, float, float, float]) -> str:
    return request_id_for_version(area_name, bbox_wgs84, TERRAIN_PREPARATION_VERSION)


def request_id_for_version(
    area_name: str,
    bbox_wgs84: tuple[float, float, float, float],
    processing_version: str,
) -> str:
    canonical = {
        "area_name": area_name.casefold(),
        "bbox_wgs84": [round(value, 8) for value in bbox_wgs84],
        "processing_version": processing_version,
    }
    payload = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def legacy_request_id_for(area_name: str, bbox_wgs84: tuple[float, float, float, float]) -> str:
    """Recreate the pre-buffer cache key only to load immutable history."""
    canonical = {
        "area_name": area_name.casefold(),
        "bbox_wgs84": [round(value, 8) for value in bbox_wgs84],
    }
    payload = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def request_id(request: TerrainPreparationRequest) -> str:
    return request_id_for(request.area_name, request.bbox_wgs84)


def user_terrain_job_id(owner_user_id: str, cache_id: str) -> str:
    identity = f"terrain-job:{owner_user_id}:{cache_id}".encode("utf-8")
    return hashlib.sha256(identity).hexdigest()[:32]


def remember_user_terrain_job(job: TerrainJob) -> None:
    if job.owner_user_id is None:
        return
    user_terrain_jobs[job.job_id] = job
    user_terrain_jobs.move_to_end(job.job_id)
    while len(user_terrain_jobs) > MAX_USER_TERRAIN_JOB_HANDLES:
        expired_id = next(
            (
                candidate_id for candidate_id, candidate in user_terrain_jobs.items()
                if candidate.status in {"completed", "failed"} and candidate_id != active_job_id
            ),
            None,
        )
        if expired_id is None:
            break
        del user_terrain_jobs[expired_id]


def user_job_from_cache(
    cached: TerrainJob,
    request: TerrainPreparationRequest,
    owner_user_id: str,
) -> TerrainJob:
    cache_id = cached.cache_id or cached.job_id
    job = copy.deepcopy(cached)
    job.job_id = user_terrain_job_id(owner_user_id, cache_id)
    job.cache_id = cache_id
    job.owner_user_id = owner_user_id
    job.area_name = request.area_name
    job.bbox_wgs84 = request.bbox_wgs84
    now = datetime.now(timezone.utc).isoformat()
    job.created_at = now
    job.started_at = None
    job.completed_at = now
    job.reused = True
    job.error = None
    job.derivatives_started_at = None
    job.derivatives_completed_at = now if derivatives_are_ready(job.result) else None
    job.derivatives_error = None
    job.derivatives_status = "completed" if derivatives_are_ready(job.result) else "idle"
    if isinstance(job.result, dict):
        coverage = job.result.get("coverage")
        if isinstance(coverage, dict):
            coverage["area_name"] = request.area_name
            coverage["extent_wgs84"] = list(request.bbox_wgs84)
        job.result.setdefault("preparation", {})["reused"] = True
    return job


def region_directory(job_id: str) -> Path:
    return REGION_ROOT / job_id


def persist_path(job_id: str) -> Path:
    return region_directory(job_id) / "result.json"


def result_is_ready(result: Any) -> bool:
    if not isinstance(result, dict):
        return False
    files = result.get("storage", {})
    return all(
        isinstance(files.get(key), str) and Path(files[key]).is_file()
        for key in ("project_file", "elevation_raster", "hillshade_raster")
    )


def derivatives_are_ready(result: Any) -> bool:
    if not isinstance(result, dict) or not isinstance(result.get("derivatives"), dict):
        return False
    files = result.get("storage", {})
    return all(
        isinstance(files.get(key), str) and Path(files[key]).is_file()
        for key in ("slope_raster", "aspect_raster", "aspect_display_raster")
    )


def discard_broken_derivative_references(result: dict[str, Any]) -> bool:
    if derivatives_are_ready(result):
        return True
    result.pop("derivatives", None)
    storage = result.get("storage", {})
    for key in ("slope_raster", "aspect_raster", "aspect_display_raster"):
        storage.pop(key, None)
    layers = result.get("cartography", {}).get("layers", {})
    for key in ("slope", "aspect"):
        layers.pop(key, None)
    return False


def make_cartography_reference(project_path: Path, script_result: dict[str, Any], reused: bool) -> dict[str, Any]:
    project = str(project_path)
    capabilities_query = urlencode({
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetCapabilities",
        "MAP": project,
    })
    map_query = urlencode({
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetMap",
        "MAP": project,
        "LAYERS": "terrain_hillshade,terrain_elevation",
        "STYLES": "",
        "CRS": script_result["crs"],
        "BBOX": "<xmin>,<ymin>,<xmax>,<ymax>",
        "WIDTH": "1024",
        "HEIGHT": "768",
        "FORMAT": "image/png",
        "TRANSPARENT": "TRUE",
    })
    return {
        "coverage": {
            "area_name": script_result["area_name"],
            "extent_wgs84": script_result["bbox_wgs84"],
            "resolution_m": script_result["resolution_m"],
            "elevation_min_m": script_result["elevation_min_m"],
            "elevation_max_m": script_result["elevation_max_m"],
            "elevation_style": script_result["elevation_style"],
            "horizontal_crs": script_result["crs"],
            "vertical_datum": script_result["vertical_datum"],
            "nodata": script_result["nodata"],
            "processing_version": script_result["processing_version"],
            "processing_halo_m": script_result["processing_halo_m"],
            "processing_bounds_projected": script_result["processing_bounds_projected"],
            "processing_grid_dimensions": script_result["processing_grid_dimensions"],
        },
        "storage": {
            "project_file": project,
            "elevation_raster": script_result["elevation_path"],
            "hillshade_raster": script_result["hillshade_path"],
        },
        "cartography": {
            "service_url": WMS_URL,
            "map_parameter": project,
            "get_capabilities_url": f"{WMS_URL}?{capabilities_query}",
            "get_map_template": f"{WMS_URL}?{map_query}",
            "layers": {
                "hillshade": "terrain_hillshade",
                "elevation": "terrain_elevation",
            },
        },
        "preparation": {
            "processing_version": script_result["processing_version"],
            "processing_halo_m": script_result["processing_halo_m"],
            "processing_bounds_projected": script_result["processing_bounds_projected"],
            "processing_grid_dimensions": script_result["processing_grid_dimensions"],
            "source_tile_count": script_result["source_tile_count"],
            "source_downloaded_bytes": script_result["source_downloaded_bytes"],
            "reused": reused,
        },
    }


def job_response(job: TerrainJob) -> dict[str, Any]:
    body: dict[str, Any] = {
        "job_id": job.job_id,
        "status": job.status,
        "area_name": job.area_name,
        "bbox_wgs84": list(job.bbox_wgs84),
        "created_at": job.created_at,
        "started_at": job.started_at,
        "completed_at": job.completed_at,
        "reused": job.reused,
        "status_url": f"/api/terrain/jobs/{job.job_id}",
        "result_url": f"/api/terrain/jobs/{job.job_id}/result" if job.status == "completed" else None,
        "derivatives": {
            "status": job.derivatives_status,
            "started_at": job.derivatives_started_at,
            "completed_at": job.derivatives_completed_at,
            "error": job.derivatives_error,
            "result": job.result.get("derivatives") if derivatives_are_ready(job.result) else None,
        },
    }
    if job.result is not None:
        body["result"] = job.result
    if job.error is not None:
        body["error"] = job.error
    return body


def owned_terrain_job(request: Request, job_id: str) -> TerrainJob:
    principal = current_principal(request)
    if not re.fullmatch(r"[0-9a-f]{32}", job_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="terrain job not found")
    with jobs_lock:
        job = user_terrain_jobs.get(job_id)
        if job is None or job.owner_user_id != principal.user_id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="terrain job not found")
        user_terrain_jobs.move_to_end(job_id)
        return job


def sync_user_job_derivatives(job: TerrainJob) -> None:
    if job.status != "completed" or job.derivatives_status in {"queued", "running"} or not job.cache_id:
        return
    cached = load_persisted_job(job.cache_id)
    if cached is None or not derivatives_are_ready(cached.result):
        return
    with jobs_lock:
        current = user_terrain_jobs.get(job.job_id)
        if current is not job or current.derivatives_status in {"queued", "running"}:
            return
        result = copy.deepcopy(cached.result)
        coverage = result.get("coverage")
        if isinstance(coverage, dict):
            coverage["area_name"] = current.area_name
            coverage["extent_wgs84"] = list(current.bbox_wgs84)
        preparation = result.setdefault("preparation", {})
        preparation["reused"] = True
        preparation["derivatives_reused"] = True
        result["derivatives"]["reused"] = True
        current.result = result
        current.derivatives_status = "completed"
        current.derivatives_completed_at = datetime.now(timezone.utc).isoformat()
        current.derivatives_error = None


def sync_internal_terrain_cache(job: TerrainJob) -> None:
    """Keep the shared analysis cache aligned when a user handle updates its public DEM cache."""
    cache_id = job.cache_id or job.job_id
    shared = jobs.get(cache_id)
    if shared is None or shared is job:
        return
    shared.result = copy.deepcopy(job.result)
    shared.status = job.status
    shared.completed_at = job.completed_at
    shared.reused = job.reused
    shared.derivatives_status = job.derivatives_status
    shared.derivatives_started_at = job.derivatives_started_at
    shared.derivatives_completed_at = job.derivatives_completed_at
    shared.derivatives_error = job.derivatives_error


def terrain_preparation_version(result: Any) -> str:
    if not isinstance(result, dict):
        return LEGACY_TERRAIN_PREPARATION_VERSION
    preparation = result.get("preparation")
    coverage = result.get("coverage")
    version = (
        preparation.get("processing_version")
        if isinstance(preparation, dict) else None
    ) or (
        coverage.get("processing_version")
        if isinstance(coverage, dict) else None
    )
    return version if isinstance(version, str) else LEGACY_TERRAIN_PREPARATION_VERSION


def load_persisted_job(job_id: str) -> TerrainJob | None:
    if not re.fullmatch(r"[0-9a-f]{16}", job_id):
        return None
    path = persist_path(job_id)
    if not path.is_file():
        return None
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        result = saved.get("result")
        if not result_is_ready(result):
            return None
        coverage = result["coverage"]
        area_name = coverage["area_name"]
        bbox = validate_bbox_values(coverage["extent_wgs84"])
        processing_version = terrain_preparation_version(result)
        expected_job_id = (
            legacy_request_id_for(area_name, bbox)
            if processing_version == LEGACY_TERRAIN_PREPARATION_VERSION
            else request_id_for_version(area_name, bbox, processing_version)
            if processing_version in {
                PREVIOUS_TERRAIN_PREPARATION_VERSION,
                TERRAIN_PREPARATION_VERSION,
            }
            else None
        )
        if saved.get("job_id") != job_id or expected_job_id != job_id:
            return None
        result.setdefault("preparation", {})["reused"] = True
        derivatives_status = "completed" if discard_broken_derivative_references(result) else "idle"
        return TerrainJob(
            job_id=job_id,
            area_name=area_name,
            bbox_wgs84=bbox,
            cache_id=job_id,
            status="completed",
            created_at=saved.get("created_at", datetime.now(timezone.utc).isoformat()),
            completed_at=saved.get("completed_at", datetime.now(timezone.utc).isoformat()),
            result=result,
            reused=True,
            derivatives_status=derivatives_status,
        )
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError):
        return None


def write_persisted_job(job: TerrainJob) -> None:
    cache_id = job.cache_id or job.job_id
    path = persist_path(cache_id)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(".json.tmp")
    temporary.write_text(
        json.dumps({
            "job_id": cache_id,
            "created_at": job.created_at,
            "completed_at": job.completed_at,
            "result": job.result,
        }, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, path)


def execute_job(job: TerrainJob) -> None:
    global active_job_id
    with jobs_lock:
        job.status = "running"
        job.started_at = datetime.now(timezone.utc).isoformat()

    cache_id = job.cache_id or job.job_id
    project_path = region_directory(cache_id) / "terrain.qgs"
    command = [
        "/usr/bin/python3",
        str(SCRIPT_PATH),
        f"--bbox={','.join(f'{value:.8f}' for value in job.bbox_wgs84)}",
        "--name",
        job.area_name,
        "--project-path",
        str(project_path),
    ]
    environment = os.environ.copy()
    environment.update({"QGIS_PREFIX_PATH": "/usr", "QT_QPA_PLATFORM": "offscreen", "PYTHONUNBUFFERED": "1"})
    try:
        completed = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=environment,
            timeout=JOB_TIMEOUT_SECONDS,
        )
        if completed.returncode != 0:
            diagnostic = (completed.stderr or completed.stdout or "Terrain preparation failed.").strip()
            raise RuntimeError(diagnostic[-3000:])
        result_line = next(
            (line.removeprefix("RESULT_JSON=") for line in reversed(completed.stdout.splitlines()) if line.startswith("RESULT_JSON=")),
            None,
        )
        if not result_line:
            raise RuntimeError("Terrain preparation finished without its result metadata.")
        script_result = json.loads(result_line)
        if script_result.get("processing_version") != TERRAIN_PREPARATION_VERSION:
            raise RuntimeError("Terrain preparation returned an unsupported processing version.")
        result = make_cartography_reference(project_path, script_result, reused=False)
        if not result_is_ready(result):
            raise RuntimeError("Terrain preparation did not produce its project and both rasters.")
        with jobs_lock:
            job.result = result
            job.status = "completed"
            job.completed_at = datetime.now(timezone.utc).isoformat()
            write_persisted_job(job)
            sync_internal_terrain_cache(job)
    except subprocess.TimeoutExpired:
        with jobs_lock:
            job.status = "failed"
            job.completed_at = datetime.now(timezone.utc).isoformat()
            job.error = f"Terrain preparation exceeded the {JOB_TIMEOUT_SECONDS // 60}-minute time limit."
    except Exception as error:  # Keep the failure visible through the polling API.
        with jobs_lock:
            job.status = "failed"
            job.completed_at = datetime.now(timezone.utc).isoformat()
            job.error = str(error)[:3000]
    finally:
        with jobs_lock:
            if active_job_id == job.job_id:
                active_job_id = None


def refresh_cached_job_style(job: TerrainJob) -> None:
    """Restyle a cached project without downloading or rebuilding its rasters."""
    global active_job_id
    with jobs_lock:
        job.status = "running"
        job.started_at = datetime.now(timezone.utc).isoformat()

    try:
        if not STYLE_REFRESH_SCRIPT_PATH.is_file():
            raise RuntimeError("regional terrain style refresh script is unavailable")
        if job.result is None:
            raise RuntimeError("cached terrain result is missing")
        coverage = job.result["coverage"]
        style = regional_elevation_style(
            coverage["elevation_min_m"], coverage["elevation_max_m"]
        )
        command = [
            "/usr/bin/python3",
            str(STYLE_REFRESH_SCRIPT_PATH),
            "--project-path",
            str(job.result["storage"]["project_file"]),
            "--minimum-m",
            str(coverage["elevation_min_m"]),
            "--maximum-m",
            str(coverage["elevation_max_m"]),
        ]
        environment = os.environ.copy()
        environment.update({"QGIS_PREFIX_PATH": "/usr", "QT_QPA_PLATFORM": "offscreen", "PYTHONUNBUFFERED": "1"})
        completed = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=environment,
            timeout=STYLE_REFRESH_TIMEOUT_SECONDS,
        )
        if completed.returncode != 0:
            diagnostic = (completed.stderr or completed.stdout or "Regional style refresh failed.").strip()
            raise RuntimeError(diagnostic[-3000:])
        style_line = next(
            (line.removeprefix("RESULT_STYLE_JSON=") for line in reversed(completed.stdout.splitlines()) if line.startswith("RESULT_STYLE_JSON=")),
            None,
        )
        if not style_line:
            raise RuntimeError("Regional style refresh finished without style metadata.")
        style = json.loads(style_line)
        if style.get("version") != REGIONAL_ELEVATION_STYLE_VERSION:
            raise RuntimeError("Regional style refresh returned an unsupported style version.")

        with jobs_lock:
            coverage["elevation_style"] = style
            job.result.setdefault("preparation", {})["style_refreshed"] = True
            job.status = "completed"
            job.reused = True
            job.completed_at = datetime.now(timezone.utc).isoformat()
            write_persisted_job(job)
            sync_internal_terrain_cache(job)
    except subprocess.TimeoutExpired:
        with jobs_lock:
            job.status = "failed"
            job.completed_at = datetime.now(timezone.utc).isoformat()
            job.error = "The cached terrain project took too long to update its style."
    except Exception as error:
        with jobs_lock:
            job.status = "failed"
            job.completed_at = datetime.now(timezone.utc).isoformat()
            job.error = str(error)[:3000]
    finally:
        with jobs_lock:
            if active_job_id == job.job_id:
                active_job_id = None


def execute_derivative_job(job: TerrainJob) -> None:
    """Add derived rasters to a completed region without rebuilding its DEM."""
    global active_job_id
    with jobs_lock:
        job.derivatives_status = "running"
        job.derivatives_started_at = datetime.now(timezone.utc).isoformat()
        job.derivatives_completed_at = None
        job.derivatives_error = None

    try:
        if job.result is None or not result_is_ready(job.result):
            raise RuntimeError("The prepared elevation and regional project are not available.")
        coverage = job.result["coverage"]
        storage = job.result["storage"]
        command = [
            "/usr/bin/python3",
            str(SCRIPT_PATH),
            "--derive-slope-aspect",
            "--elevation-path",
            storage["elevation_raster"],
            "--horizontal-crs",
            coverage["horizontal_crs"],
            f"--bbox={','.join(f'{value:.8f}' for value in coverage['extent_wgs84'])}",
            "--name",
            coverage["area_name"],
            "--project-path",
            storage["project_file"],
        ]
        environment = os.environ.copy()
        environment.update({"QGIS_PREFIX_PATH": "/usr", "QT_QPA_PLATFORM": "offscreen", "PYTHONUNBUFFERED": "1"})
        completed = subprocess.run(
            command,
            check=False,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=environment,
            timeout=JOB_TIMEOUT_SECONDS,
        )
        if completed.returncode != 0:
            diagnostic = (completed.stderr or completed.stdout or "Terrain derivative processing failed.").strip()
            raise RuntimeError(diagnostic[-3000:])
        result_line = next(
            (
                line.removeprefix("DERIVATIVE_RESULT_JSON=")
                for line in reversed(completed.stdout.splitlines())
                if line.startswith("DERIVATIVE_RESULT_JSON=")
            ),
            None,
        )
        if not result_line:
            raise RuntimeError("Terrain derivative processing finished without result metadata.")
        derived = json.loads(result_line)
        metadata = derived["metadata"]
        if metadata.get("algorithm") != "Horn" or metadata.get("horizontal_crs") != coverage["horizontal_crs"]:
            raise RuntimeError("Terrain derivative metadata does not match the prepared region.")
        if metadata.get("resolution_m") != coverage["resolution_m"]:
            raise RuntimeError("Terrain derivative resolution does not match the prepared elevation.")
        derivative_paths = {
            "slope_raster": derived["slope_path"],
            "aspect_raster": derived["aspect_path"],
            "aspect_display_raster": derived["aspect_display_path"],
        }
        if not all(Path(path).is_file() for path in derivative_paths.values()):
            raise RuntimeError("Terrain derivative processing did not produce all three raster products.")

        with jobs_lock:
            job.result["storage"].update(derivative_paths)
            job.result["cartography"]["layers"].update({
                "slope": metadata["slope"]["wms_layer"],
                "aspect": metadata["aspect"]["wms_layer"],
            })
            job.result["derivatives"] = metadata
            job.result.setdefault("preparation", {})["derivatives_reused"] = bool(derived.get("reused"))
            job.derivatives_status = "completed"
            job.derivatives_completed_at = datetime.now(timezone.utc).isoformat()
            job.derivatives_error = None
            write_persisted_job(job)
            sync_internal_terrain_cache(job)
    except subprocess.TimeoutExpired:
        with jobs_lock:
            job.derivatives_status = "failed"
            job.derivatives_completed_at = datetime.now(timezone.utc).isoformat()
            job.derivatives_error = (
                f"Terrain derivative processing exceeded the {JOB_TIMEOUT_SECONDS // 60}-minute time limit. "
                "The prepared elevation and hillshade remain available."
            )
            write_persisted_job(job)
            sync_internal_terrain_cache(job)
    except Exception as error:  # Preserve the completed base terrain on derivative failures.
        with jobs_lock:
            job.derivatives_status = "failed"
            job.derivatives_completed_at = datetime.now(timezone.utc).isoformat()
            job.derivatives_error = f"{str(error)[:2800]} The prepared elevation and hillshade remain available."
            write_persisted_job(job)
            sync_internal_terrain_cache(job)
    finally:
        with jobs_lock:
            if active_job_id == job.job_id:
                active_job_id = None


class AnalysisProcessingError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.public_message = message


def analysis_id_for(
    area_name: str,
    geometry: dict[str, Any],
    access_scope: str | None = None,
    project_id: str | None = None,
    *,
    schema_version: str = ANALYSIS_SCHEMA_VERSION,
) -> str:
    canonical_geometry = {"type": geometry["type"], "coordinates": geometry["coordinates"]}
    content = {"area_name": area_name.casefold(), "geometry": canonical_geometry, "version": schema_version}
    if access_scope is not None:
        content.update({"access_scope": access_scope, "project_id": project_id})
    payload = json.dumps(
        content,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]


def analysis_persist_path(analysis_id: str) -> Path:
    return ANALYSIS_ROOT / f"{analysis_id}.json"


def analysis_raster_paths(result: Any) -> dict[str, str] | None:
    if not isinstance(result, dict):
        return None
    storage = result.get("storage", {})
    paths = {
        "elevation": storage.get("elevation_raster"),
        "slope": storage.get("slope_raster"),
        "aspect": storage.get("aspect_raster"),
    }
    if not all(isinstance(path, str) and Path(path).is_file() for path in paths.values()):
        return None
    return paths  # The numeric aspect raster is used, never aspect_display_raster.


def raster_fingerprints(paths: dict[str, str]) -> dict[str, dict[str, Any]] | None:
    fingerprints: dict[str, dict[str, Any]] = {}
    try:
        for name, raw_path in paths.items():
            file_path = Path(raw_path)
            file_stat = file_path.stat()
            fingerprints[name] = {
                "path": str(file_path),
                "size_bytes": file_stat.st_size,
                "modified_ns": file_stat.st_mtime_ns,
            }
    except OSError:
        return None
    return fingerprints


def _terrain_covers_bbox(job: TerrainJob, bbox: tuple[float, float, float, float]) -> bool:
    if job.status != "completed" or not result_is_ready(job.result):
        return False
    try:
        west, south, east, north = bbox
        region = validate_bbox_values(job.result["coverage"]["extent_wgs84"])
        return (
            region[0] <= west + 1e-8
            and region[1] <= south + 1e-8
            and region[2] >= east - 1e-8
            and region[3] >= north - 1e-8
        )
    except (KeyError, TypeError, ValueError):
        return False


def _terrain_source_compatible(
    job: TerrainJob,
    processing_version: str = TERRAIN_PREPARATION_VERSION,
) -> bool:
    if not result_is_ready(job.result):
        return False
    try:
        coverage = job.result["coverage"]
        if terrain_preparation_version(job.result) != processing_version:
            return False
        if not math.isclose(float(coverage["resolution_m"]), PROCESSING_RESOLUTION_M, abs_tol=1e-6):
            return False
        dataset = gdal.Open(job.result["storage"]["elevation_raster"], gdal.GA_ReadOnly)
        if dataset is None or dataset.RasterCount != 1:
            return False
        spatial_ref = dataset.GetSpatialRef()
        band = dataset.GetRasterBand(1)
        transform = dataset.GetGeoTransform()
        return bool(
            spatial_ref is not None
            and spatial_ref.IsProjected()
            and math.isclose(spatial_ref.GetLinearUnits(), 1.0, rel_tol=0.0, abs_tol=1e-9)
            and band.DataType == gdal.GDT_Float32
            and band.GetUnitType() in ("m", "metre", "meter", "metres", "meters")
            and dataset.GetMetadataItem("COPERNICUS_SOURCE") == COPERNICUS_SOURCE
            and (
                dataset.GetMetadataItem("TERRAIN_PREPARATION_VERSION") == TERRAIN_PREPARATION_VERSION
                if processing_version == TERRAIN_PREPARATION_VERSION
                else dataset.GetMetadataItem("TERRAIN_PREPARATION_VERSION") in {None, processing_version}
            )
            and math.isclose(abs(transform[1]), PROCESSING_RESOLUTION_M, abs_tol=1e-6)
            and math.isclose(abs(transform[5]), PROCESSING_RESOLUTION_M, abs_tol=1e-6)
        )
    except (KeyError, TypeError, ValueError, RuntimeError):
        return False


def _derivatives_compatible(
    job: TerrainJob,
    processing_version: str = TERRAIN_PREPARATION_VERSION,
) -> bool:
    if not derivatives_are_ready(job.result):
        return False
    try:
        metadata = job.result["derivatives"]
        coverage = job.result["coverage"]
        expected_derivative_version = {
            LEGACY_TERRAIN_PREPARATION_VERSION: LEGACY_DERIVATIVE_STYLE_VERSION,
            PREVIOUS_TERRAIN_PREPARATION_VERSION: PREVIOUS_DERIVATIVE_STYLE_VERSION,
            TERRAIN_PREPARATION_VERSION: DERIVATIVE_STYLE_VERSION,
        }.get(processing_version)
        if expected_derivative_version is None:
            return False
        return (
            metadata.get("version") == expected_derivative_version
            and metadata.get("preparation_version", LEGACY_TERRAIN_PREPARATION_VERSION) == processing_version
            and terrain_preparation_version(job.result) == processing_version
            and metadata.get("source") == COPERNICUS_SOURCE
            and metadata.get("algorithm") == "Horn"
            and metadata.get("resolution_m") == PROCESSING_RESOLUTION_M
            and metadata.get("horizontal_crs") == coverage.get("horizontal_crs")
            and metadata.get("slope", {}).get("unit") == "percent"
            and metadata.get("aspect", {}).get("unit") == "degrees"
            and metadata.get("aspect", {}).get("north_reference") == "grid_north"
        )
    except (AttributeError, TypeError):
        return False


def terrain_compatible_for_analysis(
    job: TerrainJob,
    bbox: tuple[float, float, float, float],
    *,
    require_derivatives: bool = False,
    processing_version: str = TERRAIN_PREPARATION_VERSION,
) -> bool:
    if not _terrain_covers_bbox(job, bbox) or not _terrain_source_compatible(job, processing_version):
        return False
    return not require_derivatives or _derivatives_compatible(job, processing_version)


def find_covering_terrain_job(bbox: tuple[float, float, float, float]) -> TerrainJob | None:
    candidates: dict[str, TerrainJob] = {}
    with jobs_lock:
        candidates.update({job.job_id: job for job in jobs.values()})
    for directory in REGION_ROOT.iterdir():
        if not directory.is_dir() or not re.fullmatch(r"[0-9a-f]{16}", directory.name):
            continue
        if directory.name not in candidates:
            persisted = load_persisted_job(directory.name)
            if persisted is not None:
                candidates[persisted.job_id] = persisted

    matches = [
        candidate
        for candidate in candidates.values()
        if terrain_compatible_for_analysis(candidate, bbox, require_derivatives=True)
    ]
    if not matches:
        return None

    def preference(job: TerrainJob) -> tuple[int, float]:
        west, south, east, north = job.result["coverage"]["extent_wgs84"]
        return (0 if _derivatives_compatible(job) else 1, (east - west) * (north - south))

    selected = min(matches, key=preference)
    with jobs_lock:
        return jobs.setdefault(selected.job_id, selected)


def automatic_terrain_name(bbox: tuple[float, float, float, float]) -> str:
    payload = json.dumps([round(value, 8) for value in bbox], separators=(",", ":"))
    return f"Analysis terrain {hashlib.sha256(payload.encode('utf-8')).hexdigest()[:12]}"


def get_or_create_terrain_job(bbox: tuple[float, float, float, float]) -> tuple[TerrainJob, bool]:
    area_name = automatic_terrain_name(bbox)
    request = TerrainPreparationRequest(area_name=area_name, bbox_wgs84=bbox)
    job_id = request_id(request)
    while True:
        with jobs_lock:
            current = jobs.get(job_id)
            current_snapshot = copy.deepcopy(current) if current is not None else None
        if current_snapshot is not None:
            if current_snapshot.status != "completed":
                return current, False
            reusable = terrain_compatible_for_analysis(current_snapshot, bbox)
            with jobs_lock:
                if jobs.get(job_id) is not current:
                    continue
                if reusable:
                    return current, True
                replacement = TerrainJob(job_id=job_id, area_name=area_name, bbox_wgs84=bbox)
                jobs[job_id] = replacement
                return replacement, False

        # Loading and validating a persisted terrain manifest remains outside
        # jobs_lock; only the final in-memory install is protected.
        persisted = load_persisted_job(job_id)
        reusable = (
            persisted is not None
            and persisted.status == "completed"
            and terrain_compatible_for_analysis(persisted, bbox)
        )
        with jobs_lock:
            if job_id in jobs:
                continue
            if reusable and persisted is not None:
                jobs[job_id] = persisted
                return persisted, True
            replacement = TerrainJob(job_id=job_id, area_name=area_name, bbox_wgs84=bbox)
            jobs[job_id] = replacement
            return replacement, False


def analysis_status_response(job: TerrainAnalysisJob) -> dict[str, Any]:
    return {
        "analysis_id": job.analysis_id,
        "status": job.status,
        "stage": ANALYSIS_STATUS_LABELS.get(job.status, job.status),
        "data_status": analysis_data_status(job.result) if job.status == "completed" else None,
        "area_name": job.area_name,
        "bbox_wgs84": list(job.bbox_wgs84),
        "created_at": job.created_at,
        "started_at": job.started_at,
        "completed_at": job.completed_at,
        "reused": job.reused,
        "status_url": f"/api/analysis/jobs/{job.analysis_id}",
        "result_url": f"/api/analysis/jobs/{job.analysis_id}/result" if job.status == "completed" else None,
        "error": job.error,
    }


def analysis_result_response(job: TerrainAnalysisJob) -> dict[str, Any]:
    return {
        "analysis_id": job.analysis_id,
        "status": job.status,
        "data_status": analysis_data_status(job.result),
        "area_name": job.area_name,
        "geometry": job.geometry,
        "bbox_wgs84": list(job.bbox_wgs84),
        "calculated_at": job.completed_at,
        "schema_version": job.result.get("schema_version") if job.result else None,
        "source": job.source,
        "resolution_m": job.resolution_m,
        "horizontal_crs": job.horizontal_crs,
        "terrain_reused": job.terrain_reused,
        "derivatives_reused": job.derivatives_reused,
        "result": job.result,
        "execution_fingerprint": analysis_execution_fingerprint(job),
        "reused": job.reused,
    }


def analysis_execution_fingerprint(job: TerrainAnalysisJob) -> str:
    """Identify completed analytic content independently of its 16-char job key.

    Timestamps and private paths are excluded. Geometry binding, exact stored
    result JSON, source configuration, source DEM digest, derivative manifest
    version, and raster size/mtime fingerprints detect a reused job ID whose
    inputs or output changed without reading raster files during a GET.
    """
    terrain = copy_terrain_job_for_analysis(job.terrain_job_id)
    terrain_result = terrain.result if terrain is not None and isinstance(terrain.result, dict) else {}
    derivatives = terrain_result.get("derivatives", {}) if isinstance(terrain_result.get("derivatives"), dict) else {}
    bindings = job.persistent_geometry_bindings or (
        [{"geometry_id": job.persistent_geometry_id, "geometry_revision": job.persistent_geometry_revision}]
        if job.persistent_geometry_id else []
    )
    artifacts = {
        role: {key: value for key, value in item.items() if key in {"size_bytes", "modified_ns"}}
        for role, item in (job.raster_fingerprints or {}).items()
    }
    content = {
        "geometry": job.geometry,
        "persistent_geometry_bindings": sorted(bindings, key=lambda item: (str(item.get("geometry_id")), int(item.get("geometry_revision") or 0))),
        "analysis_schema_version": ANALYSIS_SCHEMA_VERSION,
        "terrain_preparation_version": terrain_preparation_version(terrain_result),
        "zonal_schema_version": ZONAL_STATISTICS_SCHEMA_VERSION,
        "source": job.source,
        "resolution_m": job.resolution_m,
        "horizontal_crs": job.horizontal_crs,
        "data_status": analysis_data_status(job.result),
        "result": job.result,
        "terrain_preparation_job_id": job.terrain_job_id,
        "source_elevation_sha256": derivatives.get("source_elevation_sha256"),
        "derivative_configuration_version": derivatives.get("version"),
        "derivative_algorithm": derivatives.get("algorithm"),
        "raster_artifacts": artifacts,
    }
    encoded = json.dumps(content, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def analysis_data_status(result: dict[str, Any] | None) -> str | None:
    if not isinstance(result, dict):
        return None
    states: list[str | None] = []
    for variable in ("elevation", "slope", "aspect"):
        value = result.get(variable)
        if not isinstance(value, dict):
            continue
        quality = value.get("quality")
        state = value.get("status")
        if state != "no_data" and isinstance(quality, dict) and quality.get("coverage_state") == "unverified":
            state = "coverage_unverified"
        states.append(state)
    if not states:
        return None
    if all(state == "no_data" for state in states):
        return "no_valid_data"
    if any(state in {"no_data", "partial_data"} for state in states):
        return "partial_data"
    if any(state == "coverage_unverified" for state in states):
        return "coverage_unverified"
    return "available"


def analysis_manifest_lock(analysis_id: str) -> threading.RLock:
    with analysis_manifest_locks_guard:
        lock = analysis_manifest_locks.get(analysis_id)
        if lock is None:
            lock = threading.RLock()
            analysis_manifest_locks[analysis_id] = lock
        return lock


def persist_analysis_job(job: TerrainAnalysisJob) -> None:
    """Atomically write the latest completed snapshot for one job generation."""
    with analysis_manifest_lock(job.analysis_id):
        # Callers may hold an older deep copy. Read the latest bindings while
        # serialized per job, and never let a finished older execution replace
        # a newer execution that reused the same 16-character cache key.
        with jobs_lock:
            current = analysis_jobs.get(job.analysis_id)
            if current is not None and current.execution_generation != job.execution_generation:
                return
            snapshot = copy.deepcopy(current if current is not None else job)
        if snapshot.status != "completed":
            return

        path = analysis_persist_path(snapshot.analysis_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "analysis_id": snapshot.analysis_id,
            "analysis_version": ANALYSIS_SCHEMA_VERSION,
            "processing_version": snapshot.processing_version,
            "area_name": snapshot.area_name,
            "access_scope": snapshot.access_scope,
            "project_id": snapshot.project_id,
            "geometry": snapshot.geometry,
            "bbox_wgs84": list(snapshot.bbox_wgs84),
            "created_at": snapshot.created_at,
            "started_at": snapshot.started_at,
            "completed_at": snapshot.completed_at,
            "source": snapshot.source,
            "resolution_m": snapshot.resolution_m,
            "horizontal_crs": snapshot.horizontal_crs,
            "terrain_job_id": snapshot.terrain_job_id,
            "raster_paths": snapshot.raster_paths,
            "raster_fingerprints": snapshot.raster_fingerprints,
            "terrain_reused": snapshot.terrain_reused,
            "derivatives_reused": snapshot.derivatives_reused,
            "persistent_geometry_id": snapshot.persistent_geometry_id,
            "persistent_geometry_revision": snapshot.persistent_geometry_revision,
            "persistent_geometry_bindings": snapshot.persistent_geometry_bindings,
            "result": snapshot.result,
        }
        temporary_path: str | None = None
        try:
            descriptor, temporary_path = tempfile.mkstemp(
                prefix=f".{snapshot.analysis_id}.", suffix=".json.tmp", dir=path.parent,
            )
            with os.fdopen(descriptor, "w", encoding="utf-8") as temporary:
                json.dump(payload, temporary, ensure_ascii=False, indent=2, allow_nan=False)
                temporary.write("\n")
                temporary.flush()
                os.fsync(temporary.fileno())
            os.replace(temporary_path, path)
            temporary_path = None
        finally:
            if temporary_path is not None:
                try:
                    os.unlink(temporary_path)
                except FileNotFoundError:
                    pass


def load_persisted_analysis(analysis_id: str) -> TerrainAnalysisJob | None:
    if not ANALYSIS_ID_PATTERN.fullmatch(analysis_id):
        return None
    path = analysis_persist_path(analysis_id)
    if not path.is_file():
        return None
    try:
        saved = json.loads(path.read_text(encoding="utf-8"))
        area_name = saved["area_name"]
        geometry = saved["geometry"]
        saved_schema_version = saved.get("analysis_version")
        processing_version = SUPPORTED_ANALYSIS_SCHEMA_VERSIONS.get(saved_schema_version)
        if (
            saved.get("analysis_id") != analysis_id
            or processing_version is None
            or analysis_id_for(
                area_name,
                geometry,
                saved.get("access_scope"),
                saved.get("project_id"),
                schema_version=saved_schema_version,
            ) != analysis_id
        ):
            return None
        bbox = geometry_bbox_wgs84(geometry)
        bbox = validate_bbox_values(tuple(round(value, 8) for value in bbox))
        if tuple(saved.get("bbox_wgs84", ())) != bbox:
            return None
        result = saved.get("result")
        expected_zonal_schema = SUPPORTED_ANALYSIS_ZONAL_SCHEMA_VERSIONS.get(saved_schema_version)
        if not isinstance(result, dict) or result.get("schema_version") != expected_zonal_schema:
            return None
        terrain_job_id = saved.get("terrain_job_id")
        if not isinstance(terrain_job_id, str) or not re.fullmatch(r"[0-9a-f]{16}", terrain_job_id):
            return None
        terrain_job = jobs.get(terrain_job_id) or load_persisted_job(terrain_job_id)
        if terrain_job is None or not terrain_compatible_for_analysis(
            terrain_job,
            bbox,
            require_derivatives=True,
            processing_version=processing_version,
        ):
            return None
        raster_paths = analysis_raster_paths(terrain_job.result)
        if raster_paths is None or saved.get("raster_paths") != raster_paths:
            return None
        fingerprints = raster_fingerprints(raster_paths)
        if fingerprints is None or saved.get("raster_fingerprints") != fingerprints:
            return None
        derivatives = terrain_job.result["derivatives"]
        source = derivatives.get("source")
        resolution = derivatives.get("resolution_m")
        horizontal_crs = derivatives.get("horizontal_crs")
        if (
            saved.get("source") != source
            or saved.get("resolution_m") != resolution
            or saved.get("horizontal_crs") != horizontal_crs
        ):
            return None
        old_geometry_id = saved.get("persistent_geometry_id")
        old_geometry_revision = saved.get("persistent_geometry_revision")
        bindings = saved.get("persistent_geometry_bindings")
        if not isinstance(bindings, list):
            bindings = []
        if old_geometry_id and isinstance(old_geometry_revision, int) and old_geometry_revision > 0:
            legacy_binding = {"geometry_id": old_geometry_id, "geometry_revision": old_geometry_revision}
            if legacy_binding not in bindings:
                bindings.append(legacy_binding)
        return TerrainAnalysisJob(
            analysis_id=analysis_id,
            area_name=area_name,
            geometry=geometry,
            bbox_wgs84=bbox,
            processing_version=processing_version,
            status="completed",
            created_at=saved.get("created_at", datetime.now(timezone.utc).isoformat()),
            started_at=saved.get("started_at"),
            completed_at=saved.get("completed_at"),
            result=result,
            source=source,
            resolution_m=resolution,
            horizontal_crs=horizontal_crs,
            terrain_job_id=terrain_job_id,
            raster_paths=raster_paths,
            raster_fingerprints=fingerprints,
            terrain_reused=bool(saved.get("terrain_reused")),
            derivatives_reused=bool(saved.get("derivatives_reused")),
            reused=True,
            persistent_geometry_id=old_geometry_id,
            persistent_geometry_revision=old_geometry_revision,
            persistent_geometry_bindings=bindings,
            access_scope=saved.get("access_scope"),
            project_id=saved.get("project_id"),
        )
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, RuntimeError):
        return None


def analysis_job_source_files_available(job: TerrainAnalysisJob) -> bool:
    if job.status != "completed" or not job.terrain_job_id or not job.raster_paths or not job.raster_fingerprints:
        return False
    terrain_job = jobs.get(job.terrain_job_id) or load_persisted_job(job.terrain_job_id)
    if terrain_job is None or not terrain_compatible_for_analysis(
        terrain_job,
        job.bbox_wgs84,
        require_derivatives=True,
        processing_version=job.processing_version,
    ):
        return False
    paths = analysis_raster_paths(terrain_job.result)
    return paths == job.raster_paths and raster_fingerprints(paths or {}) == job.raster_fingerprints


def analysis_job_data_is_current(job: TerrainAnalysisJob) -> bool:
    return (
        job.processing_version == TERRAIN_PREPARATION_VERSION
        and analysis_job_source_files_available(job)
    )


def _set_analysis_status(job: TerrainAnalysisJob, stage: str) -> None:
    with jobs_lock:
        job.status = stage
        if stage == "checking_data" and job.started_at is None:
            job.started_at = datetime.now(timezone.utc).isoformat()


def _fail_analysis(job: TerrainAnalysisJob, code: str, message: str) -> None:
    with jobs_lock:
        job.status = "failed"
        job.completed_at = datetime.now(timezone.utc).isoformat()
        job.error = {"code": code, "message": message}


def execute_analysis_job(job: TerrainAnalysisJob) -> None:
    global active_job_id
    _set_analysis_status(job, "checking_data")
    try:
        terrain_job = find_covering_terrain_job(job.bbox_wgs84)
        if terrain_job is None:
            _set_analysis_status(job, "preparing_elevation")
            terrain_job, terrain_reused = get_or_create_terrain_job(job.bbox_wgs84)
            if terrain_job.status != "completed":
                execute_job(terrain_job)
            if terrain_job.status != "completed" or not terrain_compatible_for_analysis(
                terrain_job, job.bbox_wgs84
            ):
                raise AnalysisProcessingError(
                    "terrain_preparation_failed",
                    "Copernicus elevation data could not be prepared for this area. Retry later or choose another region.",
                )
            job.terrain_reused = terrain_reused
        else:
            job.terrain_reused = True

        job.terrain_job_id = terrain_job.job_id
        derivatives_reused = _derivatives_compatible(terrain_job)
        if not derivatives_reused:
            _set_analysis_status(job, "generating_derivatives")
            execute_derivative_job(terrain_job)
            if terrain_job.derivatives_status != "completed" or not _derivatives_compatible(terrain_job):
                raise AnalysisProcessingError(
                    "derivative_generation_failed",
                    "Slope and aspect data could not be generated for this area.",
                )
            derivatives_reused = bool(
                terrain_job.result.get("preparation", {}).get("derivatives_reused")
            )
        job.derivatives_reused = derivatives_reused

        raster_paths = analysis_raster_paths(terrain_job.result)
        if raster_paths is None:
            raise AnalysisProcessingError(
                "terrain_data_unavailable",
                "Required numeric terrain data is not available for this area.",
            )
        _set_analysis_status(job, "calculating_statistics")
        result = calculate_zonal_terrain_statistics(
            job.geometry,
            raster_paths["elevation"],
            raster_paths["slope"],
            raster_paths["aspect"],
        )
        derivatives = terrain_job.result["derivatives"]
        source = result["elevation"]["quality"].get("source") or derivatives.get("source")
        resolution_x = float(result["crs"]["resolution_m"]["x"])
        resolution_y = float(result["crs"]["resolution_m"]["y"])
        if (
            source != COPERNICUS_SOURCE
            or not math.isclose(resolution_x, PROCESSING_RESOLUTION_M, abs_tol=1e-6)
            or not math.isclose(resolution_y, PROCESSING_RESOLUTION_M, abs_tol=1e-6)
        ):
            raise AnalysisProcessingError(
                "incompatible_terrain_data",
                "The prepared terrain does not match the supported Copernicus analysis configuration.",
            )

        fingerprints = raster_fingerprints(raster_paths)
        if fingerprints is None:
            raise AnalysisProcessingError(
                "terrain_data_unavailable",
                "Required numeric terrain data is not available for this area.",
            )
        job.result = result
        job.source = source
        job.resolution_m = PROCESSING_RESOLUTION_M
        job.horizontal_crs = result["crs"]["code"]
        job.raster_paths = raster_paths
        job.raster_fingerprints = fingerprints
        job.completed_at = datetime.now(timezone.utc).isoformat()
        with jobs_lock:
            job.status = "completed"
            saved_job = copy.deepcopy(job)
        # Filesystem writes are intentionally outside jobs_lock. In-memory
        # readers can use the completed snapshot while this small manifest is
        # atomically written to the shared volume.
        persist_analysis_job(saved_job)
    except AnalysisProcessingError as error:
        _fail_analysis(job, error.code, error.public_message)
    except Exception:
        logger.exception("Terrain analysis %s failed", job.analysis_id)
        _fail_analysis(
            job,
            "analysis_failed",
            "The geospatial analysis could not be completed. No internal server details are exposed.",
        )
    finally:
        with jobs_lock:
            if active_job_id == f"analysis:{job.analysis_id}" and analysis_jobs.get(job.analysis_id) is job:
                active_job_id = None


@app.get("/health")
def health() -> dict[str, str]:
    if not REGION_ROOT.is_dir() or not os.access(REGION_ROOT, os.W_OK):
        raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="terrain storage is not writable")
    return {"status": "ok", "terrain_storage": "available"}


@app.get("/health/database")
async def database_health() -> dict[str, str]:
    health_state = await check_database()
    if health_state.postgresql_available and health_state.postgis_available:
        return {"status": "ok", "postgresql": "available", "postgis": "available"}

    raise HTTPException(
        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
        detail={
            "status": "unavailable",
            "postgresql": "available" if health_state.postgresql_available else "unavailable",
            "postgis": "available" if health_state.postgis_available else "unavailable",
        },
    )


@app.get("/api/search/places")
def search_place_endpoint(q: str = Query(min_length=2, max_length=80)) -> dict[str, Any]:
    query = q.strip()
    if len(query) < 2:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail="query must contain at least 2 characters")
    try:
        results = search_places(query)
    except PlaceSearchUnavailable as error:
        logger.warning("Natural Earth place search is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="The local Natural Earth place catalog is unavailable.",
        ) from error
    return {"query": query, "source": PLACE_SEARCH_SOURCE, "results": results}


@app.post("/api/geometry/buffer")
def create_geometry_buffer_endpoint(request: GeometryBufferRequest) -> dict[str, Any]:
    try:
        return create_buffer(request.geometry, request.distance_m, request.direction)
    except GeometryEngineUnavailable as error:
        logger.error("The local geometry engine is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="El motor geométrico no está disponible en este momento.",
        ) from error
    except GeometryOperationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(error),
        ) from error


@app.post("/api/geometry/overlay")
def create_geometry_overlay_endpoint(request: GeometryOverlayRequest) -> dict[str, Any]:
    try:
        return create_overlay(request.operation, request.geometry_a, request.geometry_b)
    except GeometryEngineUnavailable as error:
        logger.error("The local geometry engine is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="El motor geométrico no está disponible en este momento.",
        ) from error
    except GeometryOperationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(error),
        ) from error


@app.post("/api/geometry/overlay/multiple")
def create_geometry_overlay_multiple_endpoint(request: GeometryOverlayMultipleRequest) -> dict[str, Any]:
    try:
        return create_multiple_overlay(request.operation, request.geometries)
    except GeometryEngineUnavailable as error:
        logger.error("The local geometry engine is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="El motor geométrico no está disponible en este momento.",
        ) from error
    except GeometryOperationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(error),
        ) from error


@app.post("/api/geometry/convex-hull")
def create_geometry_convex_hull_endpoint(request: GeometryConvexHullRequest) -> dict[str, Any]:
    try:
        return create_convex_hull(request.geometries)
    except GeometryEngineUnavailable as error:
        logger.error("The local geometry engine is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="El motor geométrico no está disponible en este momento.",
        ) from error
    except GeometryOperationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(error),
        ) from error


@app.post("/api/geometry/simplify")
def create_geometry_simplify_endpoint(request: GeometrySimplifyRequest) -> dict[str, Any]:
    try:
        return create_topology_preserving_simplification(request.geometry, request.tolerance_m)
    except GeometryEngineUnavailable as error:
        logger.error("The local geometry engine is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="El motor geométrico no está disponible en este momento.",
        ) from error
    except GeometryOperationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(error),
        ) from error


@app.post(
    "/api/geometry/split",
    summary="Divide una superficie mediante líneas de corte",
    description=(
        "Divide una geometría Polygon o MultiPolygon WGS84 mediante hasta 20 líneas LineString o "
        "MultiLineString. El cálculo local OGR/GEOS usa EPSG:3857 y devuelve cada pieza como Polygon "
        "independiente. La operación no persiste resultados; si no se produce una división, devuelve "
        "result_status=no_split y una lista de piezas vacía."
    ),
)
def create_geometry_split_endpoint(request: GeometrySplitRequest) -> dict[str, Any]:
    if not geometry_split_lock.acquire(blocking=False):
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="La operación de división está temporalmente ocupada.",
        )
    try:
        return create_surface_split(request.geometry, request.cut_lines)
    except GeometryEngineUnavailable as error:
        logger.error("The local geometry engine is unavailable: %s", error)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="El motor geométrico no está disponible en este momento.",
        ) from error
    except GeometryOperationError as error:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=str(error),
        ) from error
    finally:
        geometry_split_lock.release()


@app.post("/api/terrain/jobs")
def create_terrain_job(payload: TerrainPreparationRequest, request: Request) -> JSONResponse:
    global active_job_id
    principal = current_principal(request)
    cache_id = request_id(payload)
    job_id = user_terrain_job_id(principal.user_id, cache_id)
    with jobs_lock:
        existing = user_terrain_jobs.get(job_id)
        if existing is not None:
            if existing.status != "failed":
                if existing.status == "completed":
                    existing.reused = True
                    if existing.result is not None:
                        existing.result.setdefault("preparation", {})["reused"] = True
                return JSONResponse(
                    status_code=status.HTTP_200_OK if existing.status == "completed" else status.HTTP_202_ACCEPTED,
                    content=job_response(existing),
                )
            del user_terrain_jobs[job_id]

        shared = jobs.get(cache_id)
        if shared is not None and shared.status in {"queued", "running"}:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"message": "Another terrain preparation or analysis is currently running."},
            )
        if shared is not None and shared.status == "failed":
            del jobs[cache_id]
            shared = None
        cached = copy.deepcopy(shared) if shared and shared.status == "completed" and result_is_ready(shared.result) else None
        if cached is None:
            cached = load_persisted_job(cache_id)
        if cached is not None:
            job = user_job_from_cache(cached, payload, principal.user_id)
            style = job.result["coverage"].get("elevation_style") if job.result else None
            if isinstance(style, dict) and style.get("version") == REGIONAL_ELEVATION_STYLE_VERSION:
                remember_user_terrain_job(job)
                return JSONResponse(status_code=status.HTTP_200_OK, content=job_response(job))
            if active_job_id is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={"message": "Another terrain preparation or analysis is currently running."},
                )
            if not STYLE_REFRESH_SCRIPT_PATH.is_file():
                raise HTTPException(
                    status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                    detail="regional terrain style refresh script is unavailable",
                )
            job.status = "queued"
            job.started_at = None
            job.completed_at = None
            job.error = None
            remember_user_terrain_job(job)
            active_job_id = job_id
            executor.submit(refresh_cached_job_style, job)
            return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_response(job))

        if active_job_id is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"message": "Another terrain preparation or analysis is currently running."},
            )

        if not SCRIPT_PATH.is_file():
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="terrain preparation script is unavailable")
        job = TerrainJob(
            job_id=job_id,
            area_name=payload.area_name,
            bbox_wgs84=payload.bbox_wgs84,
            cache_id=cache_id,
            owner_user_id=principal.user_id,
        )
        remember_user_terrain_job(job)
        active_job_id = job_id
        executor.submit(execute_job, job)
        return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_response(job))


@app.post("/api/terrain/jobs/{job_id}/derivatives")
def create_terrain_derivatives_job(job_id: str, request: Request) -> JSONResponse:
    """Generate slope/aspect from an existing region's stored elevation raster."""
    global active_job_id
    job = owned_terrain_job(request, job_id)
    sync_user_job_derivatives(job)
    with jobs_lock:
        if job.status != "completed" or not result_is_ready(job.result):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="the base terrain must finish preparing before derivatives can be generated",
            )
        if derivatives_are_ready(job.result):
            job.derivatives_status = "completed"
            job.derivatives_error = None
            job.result["derivatives"]["reused"] = True
            job.result.setdefault("preparation", {})["derivatives_reused"] = True
            write_persisted_job(job)
            return JSONResponse(status_code=status.HTTP_200_OK, content=job_response(job))
        if job.derivatives_status in {"queued", "running"}:
            return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_response(job))
        if active_job_id is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"message": "Another terrain preparation or analysis is currently running."},
            )
        if not SCRIPT_PATH.is_file():
            raise HTTPException(status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="terrain processing script is unavailable")

        job.derivatives_status = "queued"
        job.derivatives_started_at = None
        job.derivatives_completed_at = None
        job.derivatives_error = None
        active_job_id = job_id
        executor.submit(execute_derivative_job, job)
        return JSONResponse(status_code=status.HTTP_202_ACCEPTED, content=job_response(job))


@app.get("/api/terrain/jobs/{job_id}")
def get_terrain_job(job_id: str, request: Request) -> dict[str, Any]:
    job = owned_terrain_job(request, job_id)
    sync_user_job_derivatives(job)
    with jobs_lock:
        return job_response(job)


@app.get("/api/terrain/jobs/{job_id}/result")
def get_terrain_job_result(job_id: str, request: Request) -> dict[str, Any]:
    job = owned_terrain_job(request, job_id)
    sync_user_job_derivatives(job)
    with jobs_lock:
        if job.status in {"queued", "running"}:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="terrain job is still running")
        if job.status == "failed":
            raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY, detail=job.error or "terrain preparation failed")
        return {"job_id": job.job_id, "status": job.status, "result": job.result, "reused": job.reused}


def create_terrain_analysis_job(
    area_name: str,
    geometry: dict[str, Any],
    *,
    access_scope: str | None = None,
    project_id: str | None = None,
) -> tuple[TerrainAnalysisJob, int]:
    global active_job_id
    request = TerrainAnalysisRequest(area_name=area_name, geometry=geometry)
    bbox = validate_bbox_values(tuple(round(value, 8) for value in geometry_bbox_wgs84(request.geometry)))
    analysis_id = analysis_id_for(request.area_name, request.geometry, access_scope, project_id)

    while True:
        with jobs_lock:
            existing = analysis_jobs.get(analysis_id)
            existing_snapshot = copy.deepcopy(existing) if existing is not None else None
        if existing_snapshot is not None:
            if existing_snapshot.status not in {"completed", "failed"}:
                return existing_snapshot, status.HTTP_202_ACCEPTED
            current = existing_snapshot.status == "completed" and analysis_job_data_is_current(existing_snapshot)
            with jobs_lock:
                if analysis_jobs.get(analysis_id) is not existing:
                    continue
                if current:
                    existing.area_name = request.area_name
                    existing.reused = True
                    return copy.deepcopy(existing), status.HTTP_200_OK
                del analysis_jobs[analysis_id]
            continue

        # Manifest and raster checks can perform filesystem work; keep them
        # outside the global job lock and the ASGI/database request critical path.
        persisted = load_persisted_analysis(analysis_id)
        if persisted is not None:
            with jobs_lock:
                existing = analysis_jobs.get(analysis_id)
                if existing is None:
                    persisted.area_name = request.area_name
                    persisted.reused = True
                    analysis_jobs[analysis_id] = persisted
                    return copy.deepcopy(persisted), status.HTTP_200_OK
            continue

        with jobs_lock:
            if analysis_id in analysis_jobs:
                continue
            if active_job_id is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={
                        "code": "processing_busy",
                        "message": "Another terrain preparation or analysis is currently running.",
                    },
                )
            job = TerrainAnalysisJob(
                analysis_id=analysis_id,
                area_name=request.area_name,
                geometry=request.geometry,
                bbox_wgs84=bbox,
                access_scope=access_scope,
                project_id=project_id,
            )
            analysis_jobs[analysis_id] = job
            active_job_id = f"analysis:{analysis_id}"
            executor.submit(execute_analysis_job, job)
            return copy.deepcopy(job), status.HTTP_202_ACCEPTED


def bind_analysis_job_to_persistent_geometry(
    analysis_id: str,
    geometry_id: str,
    geometry_revision: int,
) -> TerrainAnalysisJob:
    """Remember which persisted geometry initiated this analysis job."""
    with jobs_lock:
        job = analysis_jobs.get(analysis_id)
        if job is None:
            raise HTTPException(status_code=404, detail="Terrain analysis job was not found.")
        binding = {"geometry_id": geometry_id, "geometry_revision": geometry_revision}
        if binding not in job.persistent_geometry_bindings:
            job.persistent_geometry_bindings.append(binding)
        job.persistent_geometry_id = geometry_id
        job.persistent_geometry_revision = geometry_revision
        snapshot = copy.deepcopy(job)
    if snapshot.status == "completed":
        persist_analysis_job(snapshot)
    return snapshot


@app.post("/api/analysis/jobs")
def create_terrain_analysis(request: Request, payload: TerrainAnalysisRequest) -> JSONResponse:
    principal = current_principal(request)
    job, response_status = create_terrain_analysis_job(
        payload.area_name, payload.geometry, access_scope=f"user:{principal.user_id}",
    )
    return JSONResponse(status_code=response_status, content=analysis_status_response(job))


def copy_analysis_job(job: TerrainAnalysisJob) -> TerrainAnalysisJob:
    return copy.deepcopy(job)


def copy_terrain_job_for_analysis(terrain_job_id: str | None) -> TerrainJob | None:
    if terrain_job_id is None:
        return None
    with jobs_lock:
        terrain_job = jobs.get(terrain_job_id)
        terrain_snapshot = copy.deepcopy(terrain_job) if terrain_job is not None else None
    if terrain_snapshot is not None:
        return terrain_snapshot
    return load_persisted_job(terrain_job_id)


def get_analysis_job_or_404(analysis_id: str, *, validate_current: bool = True) -> TerrainAnalysisJob:
    if not ANALYSIS_ID_PATTERN.fullmatch(analysis_id):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="analysis job not found")
    with jobs_lock:
        job = analysis_jobs.get(analysis_id)
        snapshot = copy.deepcopy(job) if job is not None else None
    if snapshot is not None and validate_current and snapshot.status == "completed":
        if not analysis_job_data_is_current(snapshot):
            with jobs_lock:
                if analysis_jobs.get(analysis_id) is job:
                    del analysis_jobs[analysis_id]
            snapshot = None
    if snapshot is None:
        persisted = load_persisted_analysis(analysis_id)
        if persisted is not None:
            with jobs_lock:
                current = analysis_jobs.setdefault(analysis_id, persisted)
                snapshot = copy.deepcopy(current)
        if snapshot is None:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="analysis job not found or source data is unavailable")
    return snapshot


async def get_user_analysis_job(
    request: Request, analysis_id: str, *, validate_current: bool = True,
) -> TerrainAnalysisJob:
    principal = current_principal(request)
    job = await asyncio.to_thread(get_analysis_job_or_404, analysis_id, validate_current=validate_current)
    if job.access_scope != f"user:{principal.user_id}":
        raise HTTPException(status_code=404, detail="Analysis job not found.")
    if job.project_id is not None:
        await assert_project_access(UUID(job.project_id), principal)
    return job


@app.get("/api/analysis/jobs/{analysis_id}")
async def get_terrain_analysis(analysis_id: str, request: Request) -> dict[str, Any]:
    return analysis_status_response(await get_user_analysis_job(request, analysis_id))


@app.get("/api/analysis/jobs/{analysis_id}/result")
async def get_terrain_analysis_result(analysis_id: str, request: Request) -> dict[str, Any]:
    job = await get_user_analysis_job(request, analysis_id)
    if job.status in {"queued", "checking_data", "preparing_elevation", "generating_derivatives", "calculating_statistics"}:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "analysis_in_progress", "message": "Terrain analysis has not completed."},
        )
    if job.status == "failed":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=job.error or {"code": "analysis_failed", "message": "Terrain analysis failed."},
        )
    return analysis_result_response(job)


@app.get(
    "/api/analysis/jobs/{analysis_id}/terrain-model",
    response_model=TerrainModelResponse | TerrainModelDerivativesResponse,
)
async def get_analysis_terrain_model(
    analysis_id: str,
    request: Request,
    max_dimension: int = Query(
        default=DEFAULT_TERRAIN_MODEL_MAX_DIMENSION,
        ge=MIN_TERRAIN_MODEL_MAX_DIMENSION,
        le=MAX_TERRAIN_MODEL_MAX_DIMENSION,
    ),
    include_derivatives: bool = Query(default=False),
) -> dict[str, Any]:
    """Read an elevation grid and optionally aligned numeric derivatives for a completed analysis."""
    job = await get_user_analysis_job(request, analysis_id, validate_current=not include_derivatives)
    return await asyncio.to_thread(build_analysis_terrain_model, job, max_dimension, include_derivatives)


def build_analysis_terrain_model(job: TerrainAnalysisJob, max_dimension: int, include_derivatives: bool) -> dict[str, Any]:
    if job.status == "failed":
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=job.error or {"code": "analysis_failed", "message": "Terrain analysis failed."},
        )
    if job.status != "completed":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "analysis_in_progress", "message": "Terrain analysis has not completed."},
        )
    return extract_terrain_model_for_analysis(
        job,
        geometry=job.geometry,
        max_dimension=max_dimension,
        include_derivatives=include_derivatives,
        reservation_id=f"terrain-model:{job.analysis_id}",
    )


def extract_terrain_model_for_analysis(
    job: TerrainAnalysisJob,
    *,
    geometry: dict[str, Any],
    max_dimension: int,
    include_derivatives: bool,
    reservation_id: str,
) -> dict[str, Any]:
    """Extract a model from one immutable job snapshot under the shared processing reservation."""
    global active_job_id
    if not terrain_model_lock.acquire(blocking=False):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={"code": "terrain_model_busy", "message": "Another terrain extraction or processing job is active."},
        )
    reserved = False
    try:
        if job.status != "completed":
            raise HTTPException(status_code=409, detail={"code": "analysis_in_progress", "message": "Terrain analysis has not completed."})
        try:
            validate_terrain_model_geometry(geometry)
        except TerrainModelError as error:
            raise HTTPException(status_code=error.status_code, detail={"code": error.code, "message": error.public_message}) from error
        if not analysis_job_source_files_available(job):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "terrain_data_unavailable", "message": "The completed analysis data is no longer available."},
            )
        if job.source != TERRAIN_MODEL_SOURCE or not job.raster_paths or not job.terrain_job_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "terrain_data_unavailable", "message": "The completed analysis has no compatible elevation source."},
            )
        with jobs_lock:
            if active_job_id is not None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail={"code": "terrain_model_busy", "message": "Another terrain extraction or processing job is active."},
                )
            active_job_id = reservation_id
            reserved = True

        if include_derivatives:
            for variable in ("slope", "aspect"):
                derivative_path = (job.raster_paths or {}).get(variable)
                if not isinstance(derivative_path, str) or not Path(derivative_path).is_file():
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail={"code": f"{variable}_raster_unavailable", "message": f"The numeric {variable} raster is not available."},
                    )

        terrain_job = copy_terrain_job_for_analysis(job.terrain_job_id)
        vertical_reference = None
        derivative_provenance: dict[str, Any] | None = None
        if terrain_job and isinstance(terrain_job.result, dict):
            vertical_reference = terrain_job.result.get("coverage", {}).get("vertical_datum")
            raw_provenance = terrain_job.result.get("derivatives")
            if isinstance(raw_provenance, dict):
                derivative_provenance = raw_provenance
        if include_derivatives and (
            not derivative_provenance
            or derivative_provenance.get("algorithm") != "Horn"
            or derivative_provenance.get("source") != TERRAIN_MODEL_SOURCE
            or not isinstance(derivative_provenance.get("source_elevation_sha256"), str)
            or not isinstance(derivative_provenance.get("version"), str)
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "incompatible_derivative_provenance", "message": "The completed analysis has no compatible numeric derivative provenance."},
            )
        fingerprints_before = raster_fingerprints(job.raster_paths or {})
        if fingerprints_before is None or fingerprints_before != job.raster_fingerprints:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "terrain_data_unavailable", "message": "The completed analysis raster data is no longer current."},
            )
        model = extract_terrain_model(
            geometry,
            job.raster_paths["elevation"],
            max_dimension,
            analysis_id=job.analysis_id,
            source=job.source,
            vertical_reference=vertical_reference,
            expected_horizontal_crs=job.horizontal_crs,
            include_derivatives=include_derivatives,
            slope_raster=(job.raster_paths or {}).get("slope") if include_derivatives else None,
            aspect_raster=(job.raster_paths or {}).get("aspect") if include_derivatives else None,
            derivative_source_elevation_sha256=(derivative_provenance or {}).get("source_elevation_sha256") if include_derivatives else None,
            derivative_style_version=(derivative_provenance or {}).get("version") if include_derivatives else None,
        )
        fingerprints_after = raster_fingerprints(job.raster_paths or {})
        data_still_available = analysis_job_source_files_available(job)
        with jobs_lock:
            reservation_lost = active_job_id != reservation_id
        if reservation_lost or fingerprints_after != fingerprints_before or not data_still_available:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "terrain_data_changed", "message": "The elevation source changed during extraction; request the model again."},
            )
        return model
    except TerrainModelError as error:
        raise HTTPException(status_code=error.status_code, detail={"code": error.code, "message": error.public_message}) from error
    finally:
        if reserved:
            with jobs_lock:
                if active_job_id == reservation_id:
                    active_job_id = None
        terrain_model_lock.release()
