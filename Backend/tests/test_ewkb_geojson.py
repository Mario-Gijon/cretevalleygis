from __future__ import annotations

import json
import struct
import unittest

from app.ewkb_geojson import EWKBGeoJSONError, geojson_from_ewkb


def _polygon_wkb(rings: list[list[list[float]]], *, endian: str = "<", srid: int | None = None) -> bytes:
    type_word = 3 | (0x20000000 if srid is not None else 0)
    value = struct.pack(endian + "BI", 1 if endian == "<" else 0, type_word)
    if srid is not None:
        value += struct.pack(endian + "I", srid)
    value += struct.pack(endian + "I", len(rings))
    for ring in rings:
        value += struct.pack(endian + "I", len(ring))
        value += b"".join(struct.pack(endian + "dd", *position) for position in ring)
    return value


class EWKBGeoJSONTests(unittest.TestCase):
    def test_polygon_coordinates_survive_json_without_decimal_rounding(self) -> None:
        latitude = -0.0021897741175394003
        rings = [[
            [-65.05389401812786, latitude],
            [-64.94707704526185, latitude],
            [-64.94707704526185, 0.05121870549326957],
            [-65.05389401812786, 0.05121870549326957],
            [-65.05389401812786, latitude],
        ]]
        encoded = _polygon_wkb(rings, srid=4326)

        decoded = geojson_from_ewkb(encoded)
        serialized = json.loads(json.dumps(decoded, allow_nan=False, separators=(",", ":")))

        self.assertEqual(serialized["type"], "Polygon")
        self.assertEqual(
            struct.pack("<dd", *serialized["coordinates"][0][0]),
            struct.pack("<dd", *rings[0][0]),
        )
        self.assertEqual(
            struct.pack("<dd", *serialized["coordinates"][0][1]),
            struct.pack("<dd", *rings[0][1]),
        )

    def test_multipolygon_preserves_component_and_ring_order(self) -> None:
        first = [[
            [24.72, 35.18], [24.735, 35.18], [24.735, 35.195],
            [24.72, 35.195], [24.72, 35.18],
        ], [
            [24.725, 35.185], [24.728, 35.185], [24.728, 35.188],
            [24.725, 35.188], [24.725, 35.185],
        ]]
        second = [[
            [24.75, 35.18], [24.765, 35.18], [24.765, 35.195],
            [24.75, 35.195], [24.75, 35.18],
        ]]
        endian = "<"
        value = struct.pack(endian + "BI", 1, 0x20000006) + struct.pack(endian + "I", 4326)
        value += struct.pack(endian + "I", 2)
        value += _polygon_wkb(first, endian=endian)
        value += _polygon_wkb(second, endian=endian)

        decoded = geojson_from_ewkb(value)

        self.assertEqual(decoded, {"type": "MultiPolygon", "coordinates": [first, second]})

    def test_rejects_non_wgs84_or_dimensional_ewkb(self) -> None:
        polygon = [[[-65.0, 35.0], [-64.0, 35.0], [-64.0, 36.0], [-65.0, 36.0], [-65.0, 35.0]]]
        with self.assertRaises(EWKBGeoJSONError):
            geojson_from_ewkb(_polygon_wkb(polygon, srid=3857))

        z_type = 0x80000000 | 0x20000000 | 3
        z_ewkb = struct.pack("<BI", 1, z_type) + struct.pack("<I", 4326)
        with self.assertRaises(EWKBGeoJSONError):
            geojson_from_ewkb(z_ewkb)

    def test_rejects_trailing_or_truncated_ewkb(self) -> None:
        polygon = [[[-65.0, 35.0], [-64.0, 35.0], [-64.0, 36.0], [-65.0, 36.0], [-65.0, 35.0]]]
        encoded = _polygon_wkb(polygon, srid=4326)
        with self.assertRaises(EWKBGeoJSONError):
            geojson_from_ewkb(encoded + b"\x00")
        with self.assertRaises(EWKBGeoJSONError):
            geojson_from_ewkb(encoded[:-3])


if __name__ == "__main__":
    unittest.main()
