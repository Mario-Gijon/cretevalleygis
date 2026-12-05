"""Authenticated HTTP adapter for bounded solar zonal statistics."""

from __future__ import annotations

import logging
import threading
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Response, status
from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.auth import Principal, current_principal
from app.geojson_validation import GeoJSONValidationError, validate_geojson_geometry
from app.solar_zonal_statistics import SolarZonalStatisticsError, calculate_solar_zonal_statistics
from app.solar_zonal_fingerprints import geometry_fingerprint, solar_execution_fingerprint
from solar_products import PRODUCTS


router = APIRouter(prefix="/api/solar", tags=["solar statistics"])
logger = logging.getLogger("cretevalleygis.solar_zonal_statistics_api")

# One non-queueing guard per application process. Synchronous route functions
# are run by FastAPI in its worker pool, so the raster calculation never blocks
# the event loop. The worker keeps the lock until the native work actually ends.
_solar_calculation_lock = threading.Lock()


class SolarZonalStatisticsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)

    geometry: dict[str, Any]
    product_id: str = Field(min_length=1, max_length=128, strict=True)

    @field_validator("geometry")
    @classmethod
    def validate_polygon_geometry(cls, value: dict[str, Any]) -> dict[str, Any]:
        try:
            validate_geojson_geometry(value)
        except (GeoJSONValidationError, RecursionError) as error:
            raise ValueError("Invalid GeoJSON geometry.") from error
        if value.get("type") not in {"Polygon", "MultiPolygon"}:
            raise ValueError("Solar zonal statistics requires a Polygon or MultiPolygon.")
        return value


class StrictResponse(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class SolarProductIdentity(StrictResponse):
    id: str
    title: str
    provider: str
    provider_version: str
    dataset_release: str
    source: Literal["ERA5", "SARAH3"]
    variable: str
    plane: Literal["horizontal", "optimal_surface_tilt"]
    period: str
    unit: str
    catalog_unit: str
    catalog_expected_geotiff_unit_tag: str
    nodata_value: float
    pixel_interpretation: str
    crs: Literal["EPSG:4326"]
    resolution_degrees: float
    license: str
    attribution: str
    provenance_url: str
    assumptions: list[str]


class SolarRasterMetadata(StrictResponse):
    observed_unit_tag: str | None
    pixel_interpretation: str
    data_type: str


class SolarFileIdentity(StrictResponse):
    filename: str
    size_bytes: int
    sha256: str
    catalog_manifest_sha256: str
    verification: str


class SolarMinimumIntersectionArea(StrictResponse):
    absolute: float
    relative_to_cell: float
    relative_to_total_geometry: float


class SolarAreaTolerance(StrictResponse):
    absolute_cap_m2: float
    relative: float
    ulp_multiplier: float
    formula: str


class SolarMethod(StrictResponse):
    weighting: str
    area: str
    raster_read: str
    boundary_semantics: str
    accumulation: str
    edge_densification: str
    sampled_projected_edge_deviation_tolerance_m: float
    minimum_cell_intersection_area_m2: SolarMinimumIntersectionArea
    area_reconciliation_tolerance: SolarAreaTolerance


class SolarStatistics(StrictResponse):
    weighted_mean: float | None
    minimum: float | None
    maximum: float | None
    population_weighted_variance: float | None
    population_weighted_standard_deviation: float | None


class SolarCoverage(StrictResponse):
    total_geometry_area_m2: float
    within_raster_area_m2: float
    valid_surface_area_m2: float
    nodata_area_m2: float
    outside_raster_area_m2: float
    raster_extent_percent: float
    valid_surface_percent: float
    valid_within_extent_percent: float


class SolarQuality(StrictResponse):
    intersected_unique_cell_count: int
    candidate_cell_count: int
    valid_cell_count: int
    nodata_cell_count: int


class SolarCellDimensions(StrictResponse):
    east_west_m: float
    north_south_m: float


class SolarRepresentativeness(StrictResponse):
    state: Literal["none", "single_cell", "multiple_cells"]
    native_grid_resolution_degrees: float
    approximate_cell_dimensions_at_intersection_centroid_m: SolarCellDimensions | None
    warnings: list[str]


class SolarZonalStatisticsResponse(StrictResponse):
    schema_version: Literal["1.0"]
    algorithm_version: str
    status: Literal["available", "partial_data", "no_data"]
    product: SolarProductIdentity
    source_raster_metadata: SolarRasterMetadata
    source_file_identity: SolarFileIdentity
    method: SolarMethod
    statistics: SolarStatistics
    coverage: SolarCoverage
    quality: SolarQuality
    representativeness: SolarRepresentativeness
    warnings: list[str]


class SolarApiError(StrictResponse):
    detail: str


_PUBLIC_ENGINE_ERRORS = {
    "invalid_input": (422, "The geometry or request is invalid for solar zonal statistics."),
    "unsupported_product": (409, "This known solar product is not approved for numerical analysis."),
    "product_unavailable": (409, "The selected solar product is unavailable or unverified."),
    "budget_exceeded": (413, "The request exceeds a solar analysis resource limit."),
    "processing_error": (500, "Solar zonal statistics could not be calculated."),
}


class SolarCalculationBusy(Exception):
    """The process-wide solar calculation slot is already occupied."""


def calculate_solar_result(
    geometry: dict[str, Any],
    product_id: str,
) -> tuple[dict[str, Any], str, str]:
    """Run one validated calculation under the shared temporal/persistent lock."""
    if not _solar_calculation_lock.acquire(blocking=False):
        raise SolarCalculationBusy
    try:
        raw_result = calculate_solar_zonal_statistics(geometry, product_id)
        result = SolarZonalStatisticsResponse.model_validate(raw_result).model_dump(mode="json")
        return (
            result,
            geometry_fingerprint(geometry),
            solar_execution_fingerprint(geometry, product_id, result),
        )
    finally:
        _solar_calculation_lock.release()


def solar_calculation_http_error(error: Exception) -> HTTPException:
    """Map calculation errors to sanitized public responses shared by both routes."""
    if isinstance(error, SolarCalculationBusy):
        return HTTPException(
            status_code=503,
            detail="Solar zonal analysis is already running; retry later.",
            headers={"Retry-After": "5"},
        )
    if isinstance(error, SolarZonalStatisticsError):
        code, message = _PUBLIC_ENGINE_ERRORS.get(
            error.code, (500, "Solar zonal statistics could not be calculated.")
        )
        if code == 500:
            logger.error("Solar zonal statistics failed with internal code %s", error.code)
        return HTTPException(status_code=code, detail=message)
    logger.error("Unexpected solar zonal statistics failure (%s)", type(error).__name__)
    return HTTPException(
        status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
        detail="Solar zonal statistics could not be calculated.",
    )


@router.post(
    "/zonal-statistics",
    response_model=SolarZonalStatisticsResponse,
    summary="Calculate area-weighted solar statistics for a geometry",
    responses={
        200: {
            "description": "Validated solar zonal statistics.",
            "headers": {
                "X-Solar-Execution-Fingerprint": {
                    "description": "Server-generated exact execution identity for comparing a later persistence recalculation.",
                    "schema": {"type": "string", "pattern": "^[0-9a-f]{64}$"},
                },
            },
        },
        401: {"model": SolarApiError, "description": "A valid DSS session is required."},
        403: {"model": SolarApiError, "description": "The GIS request origin is not allowed."},
        404: {"model": SolarApiError, "description": "The product ID is not in the fixed solar catalog."},
        409: {"model": SolarApiError, "description": "The product is known but not eligible or unavailable."},
        413: {"model": SolarApiError, "description": "The body or analysis exceeds a configured resource limit."},
        422: {"model": SolarApiError, "description": "The request is invalid."},
        500: {"model": SolarApiError, "description": "Solar statistics could not be calculated."},
        503: {"model": SolarApiError, "description": "A solar analysis is already running in this process."},
    },
)
def calculate_solar_zonal_statistics_endpoint(
    request: SolarZonalStatisticsRequest,
    response: Response,
    _: Principal = Depends(current_principal),
) -> SolarZonalStatisticsResponse:
    """Use only the server's verified original raster for a fixed product ID."""
    if request.product_id not in PRODUCTS:
        raise HTTPException(status_code=404, detail="Unknown solar product ID.")
    try:
        result, _, execution_fingerprint = calculate_solar_result(request.geometry, request.product_id)
    except Exception as error:
        raise solar_calculation_http_error(error) from error
    response.headers["X-Solar-Execution-Fingerprint"] = execution_fingerprint
    response.headers["Cache-Control"] = "no-store"
    return SolarZonalStatisticsResponse.model_validate(result)
