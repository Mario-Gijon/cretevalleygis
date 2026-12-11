"""Bounded, area-weighted zonal statistics for approved PVGIS irradiation grids.

This module intentionally has no HTTP router. It reads only the native original
GeoTIFF selected by the verified solar catalogue and never returns its path.
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from pathlib import Path
from typing import Any

import numpy as np
from osgeo import gdal, ogr, osr

from app.geojson_validation import validate_geojson_geometry
from app.solar_catalog import resolve_solar_raster, solar_catalog
from app.zonal_statistics import _is_valid, _make_wgs84_geometry
from solar_products import (
    ATTRIBUTION,
    DATASET_RELEASE,
    LICENSE,
    PERIOD,
    PRODUCTS,
    PUBLISHER,
    PVGIS_VERSION,
    bundle_relative_parts,
    safe_bundle_file,
    validate_manifest_identity,
)


SCHEMA_VERSION = "1.0"
ALGORITHM_VERSION = "1.0.3"
AREA_METHOD = "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0), locally translated to the geometry envelope center for overlays"
WEIGHT_METHOD = "native-cell polygon intersection area in square metres"
RASTER_READ_METHOD = "original GeoTIFF at native resolution; no overviews or resampling"

MAX_CANDIDATE_CELLS = 100_000
MAX_DENSIFIED_VERTICES = 250_000
MAX_CALCULATION_SECONDS = 15.0
MAX_ESTIMATED_WORKING_SET_BYTES = 256 * 1024 * 1024
ESTIMATED_RUNTIME_ALLOWANCE_BYTES = 96 * 1024 * 1024
MAX_CHORD_DEVIATION_M = 0.10
AREA_RELATIVE_TOLERANCE = 5e-9
AREA_ABSOLUTE_TOLERANCE_M2 = 1e-6
AREA_TOLERANCE_ULP_MULTIPLIER = 64.0
MIN_CELL_AREA_RELATIVE_TOLERANCE = 1e-12
MIN_CELL_AREA_ABSOLUTE_TOLERANCE_M2 = 1e-6
TIME_CHECK_INTERVAL = 256

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()


class SolarZonalStatisticsError(ValueError):
    """Safe internal error with a stable category for a future HTTP adapter."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def _wgs84_reference() -> osr.SpatialReference:
    reference = osr.SpatialReference()
    if reference.ImportFromEPSG(4326) != 0:
        raise SolarZonalStatisticsError("processing_error", "Could not initialize WGS84.")
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return reference


def _cea_reference() -> osr.SpatialReference:
    reference = osr.SpatialReference()
    if reference.ImportFromProj4(
        "+proj=cea +lat_ts=0 +lon_0=0 +datum=WGS84 +units=m +no_defs +type=crs"
    ) != 0:
        raise SolarZonalStatisticsError("processing_error", "Could not initialize the area calculation CRS.")
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return reference


def _check_antimeridian(geometry: ogr.Geometry) -> None:
    if geometry.GetGeometryCount():
        for index in range(geometry.GetGeometryCount()):
            _check_antimeridian(geometry.GetGeometryRef(index))
        return
    if geometry.GetGeometryName().upper() not in {"LINEARRING", "LINESTRING"}:
        return
    points = geometry.GetPoints()
    for first, second in zip(points, points[1:]):
        if abs(float(second[0]) - float(first[0])) > 180.0:
            raise SolarZonalStatisticsError(
                "invalid_input", "Geometry segments that cross the antimeridian are not supported."
            )


def _vertex_count(geometry: ogr.Geometry) -> int:
    if geometry.GetGeometryCount():
        return sum(_vertex_count(geometry.GetGeometryRef(index)) for index in range(geometry.GetGeometryCount()))
    return int(geometry.GetPointCount())


def _geometry_from_ring(
    ring: ogr.Geometry,
    transform: osr.CoordinateTransformation,
    vertex_budget: list[int],
    deadline: float,
) -> ogr.Geometry:
    source_points = ring.GetPoints()
    if len(source_points) < 4:
        raise SolarZonalStatisticsError("invalid_input", "Polygon rings must contain at least four positions.")

    def project(point: tuple[float, ...]) -> tuple[float, float]:
        try:
            result = transform.TransformPoint(float(point[0]), float(point[1]))
        except (RuntimeError, ValueError) as error:
            raise SolarZonalStatisticsError("invalid_input", "Geometry cannot be projected for area calculation.") from error
        x, y = float(result[0]), float(result[1])
        if not math.isfinite(x) or not math.isfinite(y):
            raise SolarZonalStatisticsError("invalid_input", "Geometry cannot be projected for area calculation.")
        return x, y

    output: list[tuple[float, float]] = [project(source_points[0])]
    vertex_budget[0] += 1

    def append_segment(
        first: tuple[float, ...],
        last: tuple[float, ...],
        first_projected: tuple[float, float],
        last_projected: tuple[float, float],
        depth: int = 0,
    ) -> None:
        if time.monotonic() > deadline:
            raise SolarZonalStatisticsError(
                "budget_exceeded", "Solar geometry projection exceeded its cooperative time budget."
            )
        fractions = (0.25, 0.5, 0.75)
        deviations = []
        for fraction in fractions:
            sample = tuple(
                float(first[axis]) + (float(last[axis]) - float(first[axis])) * fraction
                for axis in (0, 1)
            )
            projected = project(sample)
            linear = (
                first_projected[0] + (last_projected[0] - first_projected[0]) * fraction,
                first_projected[1] + (last_projected[1] - first_projected[1]) * fraction,
            )
            deviations.append(math.hypot(projected[0] - linear[0], projected[1] - linear[1]))
        if max(deviations) <= MAX_CHORD_DEVIATION_M:
            output.append(last_projected)
            vertex_budget[0] += 1
            if vertex_budget[0] > MAX_DENSIFIED_VERTICES:
                raise SolarZonalStatisticsError(
                    "budget_exceeded", "Geometry exceeds the area calculation densification budget."
                )
            return
        if depth >= 28:
            raise SolarZonalStatisticsError(
                "budget_exceeded", "Geometry cannot meet the area approximation tolerance within budget."
            )
        midpoint = tuple((float(first[axis]) + float(last[axis])) / 2.0 for axis in (0, 1))
        projected_midpoint = project(midpoint)
        append_segment(first, midpoint, first_projected, projected_midpoint, depth + 1)
        append_segment(midpoint, last, projected_midpoint, last_projected, depth + 1)

    previous_projected = output[0]
    for first, last in zip(source_points, source_points[1:]):
        last_projected = project(last)
        append_segment(first, last, previous_projected, last_projected)
        previous_projected = last_projected

    projected_ring = ogr.Geometry(ogr.wkbLinearRing)
    for x, y in output:
        projected_ring.AddPoint_2D(x, y)
    return projected_ring


def _project_polygonal_geometry(
    geometry_wgs84: ogr.Geometry,
    cea: osr.SpatialReference,
    deadline: float,
) -> ogr.Geometry:
    transform = osr.CoordinateTransformation(_wgs84_reference(), cea)
    vertex_budget = [0]

    def polygon(source: ogr.Geometry) -> ogr.Geometry:
        destination = ogr.Geometry(ogr.wkbPolygon)
        for index in range(source.GetGeometryCount()):
            destination.AddGeometry(
                _geometry_from_ring(source.GetGeometryRef(index), transform, vertex_budget, deadline)
            )
        return destination

    kind = geometry_wgs84.GetGeometryName().upper()
    if kind == "POLYGON":
        projected = polygon(geometry_wgs84)
    elif kind == "MULTIPOLYGON":
        projected = ogr.Geometry(ogr.wkbMultiPolygon)
        for index in range(geometry_wgs84.GetGeometryCount()):
            projected.AddGeometry(polygon(geometry_wgs84.GetGeometryRef(index)))
    else:
        raise SolarZonalStatisticsError("invalid_input", "Geometry type must be Polygon or MultiPolygon.")
    projected.AssignSpatialReference(cea)
    is_empty = projected.IsEmpty()
    _check_deadline(deadline)
    is_valid = projected.IsValid()
    _check_deadline(deadline)
    if is_empty or not is_valid:
        raise SolarZonalStatisticsError("invalid_input", "Projected geometry is invalid for area calculation.")
    return projected


def _rectangle(x0: float, y0: float, x1: float, y1: float, reference: osr.SpatialReference) -> ogr.Geometry:
    ring = ogr.Geometry(ogr.wkbLinearRing)
    ring.AddPoint_2D(x0, y0)
    ring.AddPoint_2D(x1, y0)
    ring.AddPoint_2D(x1, y1)
    ring.AddPoint_2D(x0, y1)
    ring.AddPoint_2D(x0, y0)
    polygon = ogr.Geometry(ogr.wkbPolygon)
    polygon.AddGeometry(ring)
    polygon.AssignSpatialReference(reference)
    return polygon


def _projection_x(transform: osr.CoordinateTransformation, longitude: float) -> float:
    return float(transform.TransformPoint(longitude, 0.0)[0])


def _projection_y(transform: osr.CoordinateTransformation, latitude: float) -> float:
    return float(transform.TransformPoint(0.0, latitude)[1])


def _translate_geometry_coordinates(geometry: ogr.Geometry, offset_x: float, offset_y: float) -> None:
    if geometry.GetGeometryCount():
        for index in range(geometry.GetGeometryCount()):
            _translate_geometry_coordinates(geometry.GetGeometryRef(index), offset_x, offset_y)
        return
    for index in range(geometry.GetPointCount()):
        point = geometry.GetPoint(index)
        geometry.SetPoint_2D(index, float(point[0]) + offset_x, float(point[1]) + offset_y)


def _localize_projected_geometry(geometry: ogr.Geometry) -> tuple[float, float]:
    """Translate projected coordinates near zero before GEOS area overlays.

    CEA coordinates can be millions of metres from the origin. GEOS area
    calculations on those large ordinates lose small amounts to cancellation,
    especially when a clipped polygon is reconstructed from several cells.
    Translation preserves geometry and area while keeping overlay operands
    numerically local. The offset restores geographic centroids later.
    """
    min_x, max_x, min_y, max_y = geometry.GetEnvelope()
    origin_x = min_x + (max_x - min_x) / 2.0
    origin_y = min_y + (max_y - min_y) / 2.0
    _translate_geometry_coordinates(geometry, -origin_x, -origin_y)
    return origin_x, origin_y


def _validate_dataset(dataset: gdal.Dataset, raster_spec) -> None:
    if dataset.RasterCount != 1:
        raise SolarZonalStatisticsError("processing_error", "Solar raster has an unexpected band count.")
    band = dataset.GetRasterBand(1)
    if (
        dataset.RasterXSize != raster_spec.width
        or dataset.RasterYSize != raster_spec.height
        or band.DataType != gdal.GDT_Float32
    ):
        raise SolarZonalStatisticsError("processing_error", "Solar raster dimensions or data type do not match the catalogue.")
    if not dataset.GetProjectionRef():
        raise SolarZonalStatisticsError("processing_error", "Solar raster CRS is missing.")
    reference = osr.SpatialReference()
    try:
        if reference.ImportFromWkt(dataset.GetProjectionRef()) != 0:
            raise ValueError("bad WKT")
    except (RuntimeError, ValueError) as error:
        raise SolarZonalStatisticsError("processing_error", "Solar raster CRS is invalid.") from error
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    wgs84 = _wgs84_reference()
    if not reference.IsSame(wgs84):
        raise SolarZonalStatisticsError("processing_error", "Solar raster CRS does not match the catalogue.")
    transform = dataset.GetGeoTransform()
    west, south, east, north = raster_spec.extent
    expected = (west, raster_spec.pixel_size_degrees, 0.0, north, 0.0, -raster_spec.pixel_size_degrees)
    if any(not math.isclose(actual, target, rel_tol=0.0, abs_tol=1e-8) for actual, target in zip(transform, expected)):
        raise SolarZonalStatisticsError("processing_error", "Solar raster grid does not match the catalogue.")
    nodata = band.GetNoDataValue()
    if nodata is None or not math.isclose(float(nodata), float(raster_spec.nodata), rel_tol=0.0, abs_tol=1e-6):
        raise SolarZonalStatisticsError("processing_error", "Solar raster NoData metadata does not match the catalogue.")
    if dataset.GetMetadataItem("AREA_OR_POINT") != raster_spec.pixel_interpretation:
        raise SolarZonalStatisticsError("processing_error", "Solar raster pixel interpretation does not match the catalogue.")


def _source_raster_metadata(dataset: gdal.Dataset) -> dict[str, Any]:
    band = dataset.GetRasterBand(1)
    return {
        "observed_unit_tag": band.GetUnitType() or None,
        "pixel_interpretation": dataset.GetMetadataItem("AREA_OR_POINT"),
        "data_type": gdal.GetDataTypeName(band.DataType),
    }


def _pixel_window(geometry: ogr.Geometry, transform: tuple[float, ...], width: int, height: int):
    min_x, max_x, min_y, max_y = geometry.GetEnvelope()
    pixel_width = transform[1]
    pixel_height = -transform[5]
    x0 = max(0, math.floor((min_x - transform[0]) / pixel_width))
    x1 = min(width, math.ceil((max_x - transform[0]) / pixel_width))
    y0 = max(0, math.floor((transform[3] - max_y) / pixel_height))
    y1 = min(height, math.ceil((transform[3] - min_y) / pixel_height))
    if x1 <= x0 or y1 <= y0:
        return None
    candidates = (x1 - x0) * (y1 - y0)
    if candidates > MAX_CANDIDATE_CELLS:
        raise SolarZonalStatisticsError(
            "budget_exceeded",
            f"Raster window has {candidates:,} candidate cells; the limit is {MAX_CANDIDATE_CELLS:,}.",
        )
    return x0, y0, x1 - x0, y1 - y0


def _geographic_cell_size(latitude: float, resolution_degrees: float) -> dict[str, float]:
    # WGS84 radii of curvature give local east-west and north-south ground spacing.
    semi_major = 6_378_137.0
    eccentricity_squared = 6.6943799901413165e-3
    latitude_radians = math.radians(latitude)
    sine = math.sin(latitude_radians)
    denominator = 1.0 - eccentricity_squared * sine * sine
    prime_vertical = semi_major / math.sqrt(denominator)
    meridional = semi_major * (1.0 - eccentricity_squared) / (denominator ** 1.5)
    angular_step = math.radians(resolution_degrees)
    return {
        "east_west_m": prime_vertical * abs(math.cos(latitude_radians)) * angular_step,
        "north_south_m": meridional * angular_step,
    }


def _coverage_percentage(numerator: float, denominator: float) -> float:
    if denominator <= 0.0:
        return 0.0
    tolerance = _area_tolerance(denominator)
    if numerator < -tolerance or numerator > denominator + tolerance:
        raise SolarZonalStatisticsError("processing_error", "Coverage surfaces are outside their valid range.")
    if abs(numerator) <= tolerance:
        return 0.0
    if abs(denominator - numerator) <= tolerance:
        return 100.0
    return 100.0 * numerator / denominator


def _clean_area(value: float, reference_area: float) -> float:
    tolerance = _area_tolerance(reference_area)
    if value < -tolerance:
        raise SolarZonalStatisticsError("processing_error", "Area accounting produced a negative surface.")
    return 0.0 if abs(value) <= tolerance else float(value)


def _area_tolerance(reference_area: float) -> float:
    """Bound reconciliation tolerance while retaining scale for tiny surfaces.

    The accepted error is max(64 ulps, min(1e-6 m², 5e-9 × area)).
    """
    area = max(0.0, float(reference_area))
    scaled = area * AREA_RELATIVE_TOLERANCE
    bounded_absolute = min(AREA_ABSOLUTE_TOLERANCE_M2, scaled)
    return max(bounded_absolute, math.ulp(area) * AREA_TOLERANCE_ULP_MULTIPLIER)


def _cell_intersection_area(clipped: ogr.Geometry, cell: ogr.Geometry, deadline: float) -> float:
    """Return one native-cell overlap, keeping budget errors distinct from GEOS errors."""
    try:
        intersects = clipped.Intersects(cell)
        _check_deadline(deadline)
        if not intersects:
            return 0.0
        intersection = clipped.Intersection(cell)
        _check_deadline(deadline)
        area = float(intersection.GetArea()) if intersection is not None and not intersection.IsEmpty() else 0.0
        _check_deadline(deadline)
        return area
    except SolarZonalStatisticsError:
        raise
    except (RuntimeError, ValueError) as error:
        raise SolarZonalStatisticsError("processing_error", "Could not calculate a raster cell intersection.") from error


def _check_deadline(deadline: float) -> None:
    if time.monotonic() > deadline:
        raise SolarZonalStatisticsError(
            "budget_exceeded", "Solar zonal calculation exceeded its cooperative time budget."
        )


def _calculate_dataset(
    geometry_wgs84: ogr.Geometry,
    dataset: gdal.Dataset,
    raster_spec,
    source_identity: dict[str, Any],
) -> dict[str, Any]:
    started = time.monotonic()
    deadline = started + MAX_CALCULATION_SECONDS
    band = dataset.GetRasterBand(1)
    source_raster_metadata = _source_raster_metadata(dataset)
    _check_deadline(deadline)
    raster_transform = dataset.GetGeoTransform()
    west, south, east, north = raster_spec.extent
    # Reject large source-grid windows from the unprojected envelope before any
    # edge densification or GEOS overlay work.
    window = _pixel_window(geometry_wgs84, raster_transform, dataset.RasterXSize, dataset.RasterYSize)
    _check_deadline(deadline)
    candidate_cell_count = (window[2] * window[3]) if window is not None else 0
    estimated_memory = (
        ESTIMATED_RUNTIME_ALLOWANCE_BYTES
        + MAX_DENSIFIED_VERTICES * 160
        + candidate_cell_count * 128
        + _vertex_count(geometry_wgs84) * 128
    )
    if estimated_memory > MAX_ESTIMATED_WORKING_SET_BYTES:
        raise SolarZonalStatisticsError(
            "budget_exceeded", "Geometry and raster window exceed the estimated memory budget."
        )
    cea = _cea_reference()
    wgs_to_cea = osr.CoordinateTransformation(_wgs84_reference(), cea)
    cea_to_wgs = osr.CoordinateTransformation(cea, _wgs84_reference())
    geometry_cea = _project_polygonal_geometry(geometry_wgs84, cea, deadline)
    local_origin = _localize_projected_geometry(geometry_cea)
    total_area = float(geometry_cea.GetArea())
    _check_deadline(deadline)
    if not math.isfinite(total_area) or total_area <= 0.0:
        raise SolarZonalStatisticsError("invalid_input", "Geometry surface must be greater than zero.")

    west_x, east_x = _projection_x(wgs_to_cea, west), _projection_x(wgs_to_cea, east)
    south_y, north_y = _projection_y(wgs_to_cea, south), _projection_y(wgs_to_cea, north)
    footprint_cea = _rectangle(
        west_x - local_origin[0],
        south_y - local_origin[1],
        east_x - local_origin[0],
        north_y - local_origin[1],
        cea,
    )
    _check_deadline(deadline)
    try:
        clipped = geometry_cea.Intersection(footprint_cea)
    except (RuntimeError, ValueError) as error:
        raise SolarZonalStatisticsError("processing_error", "Could not intersect geometry with raster coverage.") from error
    _check_deadline(deadline)
    clipped_is_empty = clipped is None or clipped.IsEmpty()
    _check_deadline(deadline)
    if clipped_is_empty:
        inside_area = 0.0
        outside_area = total_area
        result = _empty_result(
            raster_spec, source_identity, total_area, inside_area, outside_area, 0, 0,
            candidate_cell_count=candidate_cell_count,
            source_raster_metadata=source_raster_metadata,
        )
        _check_deadline(deadline)
        return result
    inside_area = float(clipped.GetArea())
    _check_deadline(deadline)
    tolerance = _area_tolerance(total_area)
    if not math.isfinite(inside_area) or inside_area < 0 or inside_area > total_area + tolerance:
        raise SolarZonalStatisticsError("processing_error", "Area accounting exceeded the accepted tolerance.")
    outside_area = _clean_area(total_area - inside_area, total_area)
    if inside_area == 0.0:
        result = _empty_result(
            raster_spec, source_identity, total_area, 0.0, outside_area, 0, 0,
            candidate_cell_count=candidate_cell_count,
            source_raster_metadata=source_raster_metadata,
        )
        _check_deadline(deadline)
        return result

    if window is None:
        # A positive-area clip with no source-grid window indicates a grid/accounting inconsistency.
        raise SolarZonalStatisticsError("processing_error", "Raster window is inconsistent with the clipped geometry.")
    xoff, yoff, window_width, window_height = window
    values = band.ReadAsArray(xoff, yoff, window_width, window_height)
    if values is None or values.shape != (window_height, window_width):
        raise SolarZonalStatisticsError("processing_error", "Could not read the native solar raster window.")
    raster_mask = None
    if not band.GetMaskFlags() & gdal.GMF_ALL_VALID:
        raster_mask = band.GetMaskBand().ReadAsArray(xoff, yoff, window_width, window_height)
        if raster_mask is None or raster_mask.shape != values.shape:
            raise SolarZonalStatisticsError("processing_error", "Could not read the solar raster validity mask.")
    valid_mask = _is_valid(values, band.GetNoDataValue(), raster_mask)
    _check_deadline(deadline)

    pixel_size = float(raster_spec.pixel_size_degrees)
    x_projection = osr.CoordinateTransformation(_wgs84_reference(), cea)
    x_edges = []
    for offset in range(window_width + 1):
        if offset % TIME_CHECK_INTERVAL == 0:
            _check_deadline(deadline)
        x_edges.append(
            _projection_x(x_projection, raster_transform[0] + (xoff + offset) * pixel_size) - local_origin[0]
        )
    y_projection = osr.CoordinateTransformation(_wgs84_reference(), cea)
    y_edges = []
    for offset in range(window_height + 1):
        if offset % TIME_CHECK_INTERVAL == 0:
            _check_deadline(deadline)
        y_edges.append(
            _projection_y(y_projection, raster_transform[3] - (yoff + offset) * pixel_size) - local_origin[1]
        )
    _check_deadline(deadline)

    weights: list[float] = []
    samples: list[float] = []
    nodata_area_parts: list[float] = []
    intersected_cells = 0
    valid_cells = 0
    no_data_cells = 0
    candidates_examined = 0
    subthreshold_intersections: list[tuple[float, bool, float]] = []
    for row in range(window_height):
        y_top, y_bottom = y_edges[row], y_edges[row + 1]
        for column in range(window_width):
            candidates_examined += 1
            if candidates_examined % TIME_CHECK_INTERVAL == 0:
                _check_deadline(deadline)
            cell = _rectangle(x_edges[column], y_bottom, x_edges[column + 1], y_top, cea)
            cell_area = (x_edges[column + 1] - x_edges[column]) * (y_top - y_bottom)
            area = _cell_intersection_area(clipped, cell, deadline)
            if area == 0.0:
                continue
            if not math.isfinite(area) or area < 0:
                raise SolarZonalStatisticsError("processing_error", "Raster cell intersection area is invalid.")
            # PROJ/IEEE rounding can turn a shared edge into a tiny sliver.
            # Cap that floor by the whole geometry scale so a small valid
            # parcel is never erased merely because it is smaller than a cell.
            cell_area_floor = max(
                MIN_CELL_AREA_ABSOLUTE_TOLERANCE_M2,
                cell_area * MIN_CELL_AREA_RELATIVE_TOLERANCE,
            )
            if area <= min(cell_area_floor, total_area * MIN_CELL_AREA_RELATIVE_TOLERANCE):
                subthreshold_intersections.append((area, bool(valid_mask[row, column]), float(values[row, column])))
                continue
            intersected_cells += 1
            if valid_mask[row, column]:
                valid_cells += 1
                weights.append(area)
                samples.append(float(values[row, column]))
            else:
                no_data_cells += 1
                nodata_area_parts.append(area)

    # Individually negligible edge slivers may add up to more than the strict
    # area-reconciliation tolerance. Keep the floor for isolated contacts, but
    # retain the group when dropping it would break the coverage partition.
    subthreshold_area = math.fsum(item[0] for item in subthreshold_intersections)
    if subthreshold_area > _area_tolerance(inside_area):
        for area, is_valid, value in subthreshold_intersections:
            intersected_cells += 1
            if is_valid:
                valid_cells += 1
                weights.append(area)
                samples.append(value)
            else:
                no_data_cells += 1
                nodata_area_parts.append(area)

    valid_area = math.fsum(weights)
    nodata_area_from_cells = math.fsum(nodata_area_parts)
    reconstructed_inside = valid_area + nodata_area_from_cells
    if abs(reconstructed_inside - inside_area) > _area_tolerance(inside_area):
        raise SolarZonalStatisticsError(
            "processing_error", "Raster cell areas do not reconcile with the geometry inside the product extent."
        )
    nodata_area = _clean_area(inside_area - valid_area, inside_area)
    outside_area = _clean_area(total_area - inside_area, total_area)
    if abs((valid_area + nodata_area + outside_area) - total_area) > tolerance:
        raise SolarZonalStatisticsError("processing_error", "Coverage surfaces do not reconcile with the geometry area.")

    statistics = {"weighted_mean": None, "minimum": None, "maximum": None, "population_weighted_variance": None, "population_weighted_standard_deviation": None}
    if weights:
        reference_value = samples[0]
        total_weight = math.fsum(weights)
        mean = reference_value + math.fsum(weight * (sample - reference_value) for weight, sample in zip(weights, samples)) / total_weight
        variance = math.fsum(weight * (sample - mean) ** 2 for weight, sample in zip(weights, samples)) / total_weight
        statistics = {
            "weighted_mean": float(mean),
            "minimum": float(min(samples)),
            "maximum": float(max(samples)),
            "population_weighted_variance": float(max(0.0, variance)),
            "population_weighted_standard_deviation": float(math.sqrt(max(0.0, variance))),
        }

    result = _assemble_result(
        raster_spec=raster_spec,
        source_identity=source_identity,
        total_area=total_area,
        inside_area=inside_area,
        valid_area=valid_area,
        nodata_area=nodata_area,
        outside_area=outside_area,
        intersected_cells=intersected_cells,
        valid_cells=valid_cells,
        no_data_cells=no_data_cells,
        candidate_cell_count=candidate_cell_count,
        source_raster_metadata=source_raster_metadata,
        statistics=statistics,
        clipped=clipped,
        cea_to_wgs=cea_to_wgs,
        coordinate_offset=local_origin,
    )
    _check_deadline(deadline)
    return result


def _base_product_metadata(raster_spec) -> dict[str, Any]:
    selected = PRODUCTS.get(raster_spec.product_id)
    archive = selected[0] if selected is not None else None
    return {
        "id": raster_spec.product_id,
        "title": archive.title if archive is not None else None,
        "provider": PUBLISHER,
        "provider_version": PVGIS_VERSION,
        "dataset_release": DATASET_RELEASE,
        "source": raster_spec.source,
        "variable": raster_spec.variable,
        "plane": raster_spec.plane,
        "period": PERIOD,
        "unit": raster_spec.analytical_unit,
        "catalog_unit": getattr(raster_spec, "catalog_unit", None),
        "catalog_expected_geotiff_unit_tag": getattr(raster_spec, "expected_gdal_unit", None),
        "nodata_value": raster_spec.nodata,
        "pixel_interpretation": getattr(raster_spec, "pixel_interpretation", "Area"),
        "crs": "EPSG:4326",
        "resolution_degrees": raster_spec.pixel_size_degrees,
        "license": LICENSE,
        "attribution": ATTRIBUTION,
        "provenance_url": archive.record_url if archive is not None else None,
        "assumptions": list(archive.assumptions) if archive is not None else [],
    }


def _assemble_result(
    *, raster_spec, source_identity, total_area, inside_area, valid_area, nodata_area, outside_area,
    intersected_cells, valid_cells, no_data_cells, statistics, clipped, cea_to_wgs,
    source_raster_metadata, candidate_cell_count=0, coordinate_offset=(0.0, 0.0),
) -> dict[str, Any]:
    if valid_cells == 0:
        status = "no_data"
        representativeness = "none"
        warnings = ["No positive-area valid raster cells intersect the geometry."]
        cell_dimensions = None
    else:
        status = "available" if abs(total_area - valid_area) <= _area_tolerance(total_area) else "partial_data"
        representativeness = "single_cell" if valid_cells == 1 else "multiple_cells"
        warnings = []
        centroid = clipped.Centroid()
        try:
            _translate_geometry_coordinates(centroid, float(coordinate_offset[0]), float(coordinate_offset[1]))
            centroid.Transform(cea_to_wgs)
            cell_dimensions = _geographic_cell_size(float(centroid.GetY()), float(raster_spec.pixel_size_degrees))
        except (RuntimeError, ValueError):
            cell_dimensions = None
        if valid_cells == 1:
            warnings.append("One native raster cell represents the valid surface; full coverage does not describe within-cell variability.")
        if status == "partial_data":
            warnings.append("Part of the geometry is outside the product extent or overlaps NoData.")
    if outside_area > 0 and "Part of the geometry is outside the product extent or overlaps NoData." not in warnings:
        warnings.append("Part of the geometry lies outside the product extent.")
    if no_data_cells:
        warnings.append("Some intersected native cells have NoData or an invalid raster mask.")
    percentages = {
        "raster_extent_percent": _coverage_percentage(inside_area, total_area),
        "valid_surface_percent": _coverage_percentage(valid_area, total_area),
        "valid_within_extent_percent": _coverage_percentage(valid_area, inside_area),
    }
    if any(not math.isfinite(value) or value < -1e-7 or value > 100.0 + 1e-7 for value in percentages.values()):
        raise SolarZonalStatisticsError("processing_error", "Coverage percentages are outside their valid range.")
    return {
        "schema_version": SCHEMA_VERSION,
        "algorithm_version": ALGORITHM_VERSION,
        "status": status,
        "product": _base_product_metadata(raster_spec),
        "source_raster_metadata": source_raster_metadata,
        "source_file_identity": source_identity,
        "method": {
            "weighting": WEIGHT_METHOD,
            "area": AREA_METHOD,
            "raster_read": RASTER_READ_METHOD,
            "boundary_semantics": "intersections above the numerical area floor count; subthreshold overlaps are retained when their combined area exceeds area reconciliation tolerance; shared edges count once at most",
            "accumulation": "Float64 math.fsum with a centered weighted mean and population variance",
            "edge_densification": "source lon/lat segments recursively subdivided until quarter, midpoint and three-quarter probes fit the chord tolerance",
            "sampled_projected_edge_deviation_tolerance_m": MAX_CHORD_DEVIATION_M,
            "minimum_cell_intersection_area_m2": {
                "absolute": MIN_CELL_AREA_ABSOLUTE_TOLERANCE_M2,
                "relative_to_cell": MIN_CELL_AREA_RELATIVE_TOLERANCE,
                "relative_to_total_geometry": MIN_CELL_AREA_RELATIVE_TOLERANCE,
            },
            "area_reconciliation_tolerance": {
                "absolute_cap_m2": AREA_ABSOLUTE_TOLERANCE_M2,
                "relative": AREA_RELATIVE_TOLERANCE,
                "ulp_multiplier": AREA_TOLERANCE_ULP_MULTIPLIER,
                "formula": "max(64 × ulp(área), min(1e-6 m², 5e-9 × área))",
            },
        },
        "statistics": statistics,
        "coverage": {
            "total_geometry_area_m2": float(total_area),
            "within_raster_area_m2": float(inside_area),
            "valid_surface_area_m2": float(valid_area),
            "nodata_area_m2": float(nodata_area),
            "outside_raster_area_m2": float(outside_area),
            **percentages,
        },
        "quality": {
            "intersected_unique_cell_count": int(intersected_cells),
            "candidate_cell_count": int(candidate_cell_count),
            "valid_cell_count": int(valid_cells),
            "nodata_cell_count": int(no_data_cells),
        },
        "representativeness": {
            "state": representativeness,
            "native_grid_resolution_degrees": float(raster_spec.pixel_size_degrees),
            "approximate_cell_dimensions_at_intersection_centroid_m": cell_dimensions,
            "warnings": [warning for warning in warnings if "native raster cell" in warning],
        },
        "warnings": warnings,
    }


def _empty_result(
    raster_spec, source_identity, total_area, inside_area, outside_area, intersected_cells,
    no_data_cells, *, source_raster_metadata, candidate_cell_count=0,
):
    return _assemble_result(
        raster_spec=raster_spec,
        source_identity=source_identity,
        total_area=total_area,
        inside_area=inside_area,
        valid_area=0.0,
        nodata_area=inside_area,
        outside_area=outside_area,
        intersected_cells=intersected_cells,
        valid_cells=0,
        no_data_cells=no_data_cells,
        candidate_cell_count=candidate_cell_count,
        source_raster_metadata=source_raster_metadata,
        statistics={"weighted_mean": None, "minimum": None, "maximum": None, "population_weighted_variance": None, "population_weighted_standard_deviation": None},
        clipped=ogr.Geometry(ogr.wkbPolygon),
        cea_to_wgs=osr.CoordinateTransformation(_cea_reference(), _wgs84_reference()),
    )


def _source_identity(product_id: str, archive, raster_spec) -> dict[str, Any]:
    try:
        bundle = safe_bundle_file(solar_catalog.root, "/".join(bundle_relative_parts(archive)))
        manifest_path = safe_bundle_file(bundle, "manifest.json")
        if not manifest_path.is_file() or manifest_path.stat().st_size > 1_048_576:
            raise ValueError("missing manifest")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        assets = validate_manifest_identity(manifest, archive)
        asset = assets[product_id]
        source_sha256 = asset.get("source_sha256")
        if (
            asset.get("source_filename") != raster_spec.filename
            or asset.get("source_bytes") != raster_spec.raster_bytes
            or not isinstance(source_sha256, str)
            or len(source_sha256) != 64
            or any(character not in "0123456789abcdef" for character in source_sha256)
        ):
            raise ValueError("invalid source identity")
        return {
            "filename": raster_spec.filename,
            "size_bytes": raster_spec.raster_bytes,
            "sha256": source_sha256,
            "catalog_manifest_sha256": hashlib.sha256(manifest_path.read_bytes()).hexdigest(),
            "verification": "verified solar catalog bundle",
        }
    except (OSError, PermissionError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise SolarZonalStatisticsError("product_unavailable", "Verified source identity is unavailable.") from error


def calculate_solar_zonal_statistics(geometry_geojson: dict[str, Any], product_id: str) -> dict[str, Any]:
    """Calculate an area-weighted summary for one approved PVGIS irradiation product."""
    try:
        validate_geojson_geometry(geometry_geojson)
        geometry_wgs84 = _make_wgs84_geometry(geometry_geojson)
        _check_antimeridian(geometry_wgs84)
    except SolarZonalStatisticsError:
        raise
    except (ValueError, TypeError, RuntimeError, RecursionError) as error:
        raise SolarZonalStatisticsError("invalid_input", "Input must be a valid 2D WGS84 Polygon or MultiPolygon.") from error

    product = PRODUCTS.get(product_id) if isinstance(product_id, str) else None
    if product is None:
        raise SolarZonalStatisticsError("unsupported_product", "Solar product is not in the authorized catalogue.")
    archive, raster_spec = product
    if archive.key != "irradiation" or raster_spec.analytical_unit is None or raster_spec.semantic_status != "approved":
        raise SolarZonalStatisticsError("unsupported_product", "This solar product is not approved for numerical analysis.")

    try:
        source_path = resolve_solar_raster(product_id, prepared=False, require_eligible=True)
    except (OSError, PermissionError, ValueError, RuntimeError) as error:
        raise SolarZonalStatisticsError("product_unavailable", "Solar product is not installed and verified.") from error
    source_identity = _source_identity(product_id, archive, raster_spec)
    try:
        dataset = gdal.Open(str(Path(source_path)), gdal.GA_ReadOnly)
    except (OSError, RuntimeError, ValueError) as error:
        raise SolarZonalStatisticsError("product_unavailable", "Verified solar raster could not be opened.") from error
    if dataset is None:
        raise SolarZonalStatisticsError("product_unavailable", "Verified solar raster could not be opened.")
    try:
        _validate_dataset(dataset, raster_spec)
        return _calculate_dataset(geometry_wgs84, dataset, raster_spec, source_identity)
    except SolarZonalStatisticsError:
        raise
    except (OSError, RuntimeError, ValueError, OverflowError) as error:
        raise SolarZonalStatisticsError("processing_error", "Solar zonal calculation failed.") from error
    finally:
        dataset = None
