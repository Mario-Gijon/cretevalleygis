"""Lossless GeoJSON conversion for the 2D WGS84 geometry storage contract."""

from __future__ import annotations

import math
import struct
from typing import Any

from app.geojson_validation import (
    GeoJSONValidationError,
    MAX_GEOMETRY_VERTICES,
    validate_geojson_geometry,
)


_EWKB_Z = 0x80000000
_EWKB_M = 0x40000000
_EWKB_SRID = 0x20000000
_EWKB_TYPE_MASK = 0x1FFFFFFF


class EWKBGeoJSONError(ValueError):
    """Stored EWKB cannot be represented by the supported GeoJSON contract."""


class _EWKBReader:
    def __init__(self, value: bytes) -> None:
        self.value = memoryview(value)
        self.position = 0
        self.vertices = 0

    def _read(self, size: int) -> memoryview:
        end = self.position + size
        if end > len(self.value):
            raise EWKBGeoJSONError("stored EWKB is truncated")
        result = self.value[self.position:end]
        self.position = end
        return result

    def _uint32(self, endian: str) -> int:
        return struct.unpack(endian + "I", self._read(4))[0]

    def _position(self, endian: str) -> list[float]:
        self.vertices += 1
        if self.vertices > MAX_GEOMETRY_VERTICES:
            raise EWKBGeoJSONError("stored EWKB exceeds the geometry vertex limit")
        coordinates = list(struct.unpack(endian + "dd", self._read(16)))
        if not all(math.isfinite(value) for value in coordinates):
            raise EWKBGeoJSONError("stored EWKB contains a non-finite coordinate")
        return coordinates

    def geometry(self, inherited_srid: int | None = None) -> tuple[dict[str, Any], int]:
        byte_order = self._read(1)[0]
        if byte_order not in (0, 1):
            raise EWKBGeoJSONError("stored EWKB has an invalid byte order")
        endian = "<" if byte_order == 1 else ">"
        type_word = self._uint32(endian)
        has_z = bool(type_word & _EWKB_Z)
        has_m = bool(type_word & _EWKB_M)
        has_srid = bool(type_word & _EWKB_SRID)
        geometry_type = type_word & _EWKB_TYPE_MASK
        if has_z or has_m:
            raise EWKBGeoJSONError("stored EWKB is not a two-dimensional geometry")
        if has_srid:
            srid = self._uint32(endian)
            if srid != 4326 or (inherited_srid is not None and srid != inherited_srid):
                raise EWKBGeoJSONError("stored EWKB is not consistently WGS84")
            inherited_srid = srid

        if geometry_type == 1:
            result = {"type": "Point", "coordinates": self._position(endian)}
        elif geometry_type == 2:
            count = self._uint32(endian)
            if count > MAX_GEOMETRY_VERTICES:
                raise EWKBGeoJSONError("stored EWKB exceeds the geometry vertex limit")
            result = {"type": "LineString", "coordinates": [self._position(endian) for _ in range(count)]}
        elif geometry_type == 3:
            ring_count = self._uint32(endian)
            if ring_count > MAX_GEOMETRY_VERTICES:
                raise EWKBGeoJSONError("stored EWKB exceeds the geometry ring limit")
            rings = []
            for _ in range(ring_count):
                count = self._uint32(endian)
                if count > MAX_GEOMETRY_VERTICES:
                    raise EWKBGeoJSONError("stored EWKB exceeds the geometry vertex limit")
                rings.append([self._position(endian) for _ in range(count)])
            result = {"type": "Polygon", "coordinates": rings}
        elif geometry_type == 6:
            polygon_count = self._uint32(endian)
            if polygon_count > MAX_GEOMETRY_VERTICES:
                raise EWKBGeoJSONError("stored EWKB exceeds the geometry component limit")
            polygons = []
            for _ in range(polygon_count):
                polygon, _ = self.geometry(inherited_srid)
                if polygon["type"] != "Polygon":
                    raise EWKBGeoJSONError("stored EWKB multipolygon contains a non-polygon component")
                polygons.append(polygon["coordinates"])
            result = {"type": "MultiPolygon", "coordinates": polygons}
        else:
            raise EWKBGeoJSONError("stored EWKB has an unsupported geometry type")
        return result, inherited_srid if inherited_srid is not None else -1


def geojson_from_ewkb(value: bytes | bytearray | memoryview) -> dict[str, Any]:
    """Decode supported PostGIS EWKB without decimal rounding of coordinates."""
    reader = _EWKBReader(bytes(value))
    geometry, srid = reader.geometry()
    if srid != 4326:
        raise EWKBGeoJSONError("stored EWKB does not declare WGS84")
    if reader.position != len(reader.value):
        raise EWKBGeoJSONError("stored EWKB contains trailing bytes")
    try:
        return validate_geojson_geometry(geometry)
    except GeoJSONValidationError as error:
        raise EWKBGeoJSONError("stored EWKB is outside the supported geometry contract") from error
