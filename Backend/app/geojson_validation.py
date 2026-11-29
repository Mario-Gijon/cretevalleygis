"""Bounded structural validation for the GeoJSON geometry storage contract."""

from __future__ import annotations

import json
import math
from typing import Any


MAX_GEOMETRY_VERTICES = 50_000
MAX_GEOMETRY_JSON_BYTES = 6 * 1024 * 1024
SUPPORTED_GEOMETRIES = {"Point", "LineString", "Polygon", "MultiPolygon"}


class GeoJSONValidationError(ValueError):
    """A GeoJSON geometry is outside the API's supported contract."""


def validate_geojson_geometry(value: Any) -> dict[str, Any]:
    """Validate a 2D RFC 7946 geometry without mutating or repairing it."""
    if not isinstance(value, dict) or set(value) != {"type", "coordinates"}:
        raise GeoJSONValidationError("geometry must contain only type and coordinates")

    geometry_type = value.get("type")
    coordinates = value.get("coordinates")
    if not isinstance(geometry_type, str) or geometry_type not in SUPPORTED_GEOMETRIES:
        raise GeoJSONValidationError("geometry type is not supported")

    vertex_count = 0

    def position(candidate: Any) -> tuple[int | float, int | float]:
        nonlocal vertex_count
        if not isinstance(candidate, list) or len(candidate) != 2:
            raise GeoJSONValidationError("positions must contain exactly longitude and latitude")
        longitude, latitude = candidate
        for coordinate in (longitude, latitude):
            if isinstance(coordinate, bool) or not isinstance(coordinate, (int, float)):
                raise GeoJSONValidationError("coordinates must be numeric")
            if isinstance(coordinate, float) and not math.isfinite(coordinate):
                raise GeoJSONValidationError("coordinates must be finite")
        if not -180 <= longitude <= 180 or not -90 <= latitude <= 90:
            raise GeoJSONValidationError("coordinates must be within WGS84 longitude and latitude bounds")
        vertex_count += 1
        if vertex_count > MAX_GEOMETRY_VERTICES:
            raise GeoJSONValidationError("geometry exceeds the vertex limit")
        return longitude, latitude

    def line(candidate: Any, minimum: int) -> list[tuple[int | float, int | float]]:
        if not isinstance(candidate, list) or len(candidate) < minimum:
            raise GeoJSONValidationError("coordinate sequence contains too few positions")
        return [position(item) for item in candidate]

    if geometry_type == "Point":
        position(coordinates)
    elif geometry_type == "LineString":
        line(coordinates, 2)
    elif geometry_type == "Polygon":
        if not isinstance(coordinates, list) or not coordinates:
            raise GeoJSONValidationError("polygon must contain at least one ring")
        for ring in coordinates:
            positions = line(ring, 4)
            if positions[0] != positions[-1]:
                raise GeoJSONValidationError("polygon rings must be explicitly closed")
    else:
        if not isinstance(coordinates, list) or not coordinates:
            raise GeoJSONValidationError("multipolygon must contain at least one polygon")
        for polygon in coordinates:
            if not isinstance(polygon, list) or not polygon:
                raise GeoJSONValidationError("each polygon must contain at least one ring")
            for ring in polygon:
                positions = line(ring, 4)
                if positions[0] != positions[-1]:
                    raise GeoJSONValidationError("polygon rings must be explicitly closed")

    try:
        encoded = json.dumps(value, allow_nan=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError, RecursionError) as error:
        raise GeoJSONValidationError("geometry is not valid JSON") from error
    if len(encoded) > MAX_GEOMETRY_JSON_BYTES:
        raise GeoJSONValidationError("geometry exceeds the size limit")
    return value
