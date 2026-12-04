"""User-facing distinction between vector and raster analysis limits."""

from __future__ import annotations

import json
import unittest
from unittest import mock

from fastapi import HTTPException
from fastapi.exceptions import RequestValidationError
from starlette.requests import Request

from app.main import GeometrySplitRequest, create_geometry_split_endpoint, request_validation_handler


def request(path: str) -> Request:
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "root_path": "",
        "query_string": b"",
        "headers": [],
        "client": ("test", 1234),
        "server": ("test", 80),
        "asgi": {"version": "3.0", "spec_version": "2.3"},
    })


class GeometryOperationErrorResponseTests(unittest.IsolatedAsyncioTestCase):
    async def test_raster_extent_limit_does_not_make_saved_vector_geometry_appear_invalid(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "geometry"),
            "type": "value_error",
            "msg": "Value error, extent exceeds configured maximum",
            "input": {"type": "Polygon"},
            "ctx": {"error": ValueError("extent exceeds the configured maximum of 4° per side")},
        }])
        response = await request_validation_handler(request("/api/analysis/jobs"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertIn("geometría vectorial puede guardarse", body["detail"])
        self.assertIn("límites del análisis de terreno", body["detail"])
        self.assertNotIn("coordinates", body["detail"])

    async def test_invalid_geometry_keeps_the_generic_sanitized_validation_message(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "geometry"),
            "type": "value_error",
            "msg": "Value error, invalid ring",
            "input": {"type": "Polygon"},
            "ctx": {"error": ValueError("invalid ring")},
        }])
        response = await request_validation_handler(request("/api/analysis/jobs"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(body["detail"], "Request body or parameters are invalid for this GIS operation.")

    async def test_terrain_endpoint_reports_raster_pixel_caps_separately(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "geometry"),
            "type": "value_error",
            "msg": "Value error, projected raster exceeds pixel limit",
            "input": {"type": "Polygon"},
            "ctx": {"error": ValueError("projected raster at 100 m would contain 31 million pixels")},
        }])
        response = await request_validation_handler(request("/api/terrain/jobs"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertIn("geometría vectorial puede guardarse", body["detail"])
        self.assertIn("límites del análisis de terreno", body["detail"])

    async def test_multiple_overlay_validation_does_not_echo_submitted_geometry(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "geometries", 0),
            "type": "value_error",
            "msg": "Value error, invalid ring",
            "input": {"type": "Polygon", "coordinates": [["private data"]]},
            "ctx": {"error": ValueError("invalid ring")},
        }])
        response = await request_validation_handler(request("/api/geometry/overlay/multiple"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(body["detail"], "Request body or parameters are invalid for this GIS operation.")
        self.assertNotIn("coordinates", body["detail"])
        self.assertNotIn("private data", body["detail"])

    async def test_convex_hull_validation_does_not_echo_submitted_geometry(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "geometries", 0),
            "type": "value_error",
            "msg": "Value error, invalid coordinates",
            "input": {"type": "Point", "coordinates": ["private data", 2]},
            "ctx": {"error": ValueError("invalid coordinates")},
        }])
        response = await request_validation_handler(request("/api/geometry/convex-hull"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(body["detail"], "Request body or parameters are invalid for this GIS operation.")
        self.assertNotIn("coordinates", body["detail"])
        self.assertNotIn("private data", body["detail"])

    async def test_simplification_validation_does_not_echo_submitted_geometry(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "geometry"),
            "type": "value_error",
            "msg": "Value error, invalid ring",
            "input": {"type": "Polygon", "coordinates": [["private data"]]},
            "ctx": {"error": ValueError("invalid ring")},
        }])
        response = await request_validation_handler(request("/api/geometry/simplify"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(body["detail"], "Request body or parameters are invalid for this GIS operation.")
        self.assertNotIn("coordinates", body["detail"])
        self.assertNotIn("private data", body["detail"])

    async def test_split_validation_does_not_echo_submitted_geometry(self) -> None:
        error = RequestValidationError([{
            "loc": ("body", "cut_lines", 0),
            "type": "value_error",
            "msg": "Value error, invalid coordinates",
            "input": {"type": "LineString", "coordinates": [["private data", 2], [3, 4]]},
            "ctx": {"error": ValueError("invalid coordinates")},
        }])
        response = await request_validation_handler(request("/api/geometry/split"), error)
        body = json.loads(response.body)
        self.assertEqual(response.status_code, 422)
        self.assertEqual(body["detail"], "Request body or parameters are invalid for this GIS operation.")
        self.assertNotIn("coordinates", body["detail"])
        self.assertNotIn("private data", body["detail"])

    def test_split_rejects_concurrent_expensive_calculation_with_service_unavailable(self) -> None:
        request_payload = GeometrySplitRequest.model_validate({
            "geometry": {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]]},
            "cut_lines": [{"type": "LineString", "coordinates": [[0.5, 0], [0.5, 1]]}],
        })
        with (
            mock.patch("app.main.geometry_split_lock", mock.Mock(acquire=mock.Mock(return_value=False))),
            mock.patch("app.main.create_surface_split") as split,
        ):
            with self.assertRaises(HTTPException) as raised:
                create_geometry_split_endpoint(request_payload)
        self.assertEqual(raised.exception.status_code, 503)
        self.assertEqual(raised.exception.detail, "La operación de división está temporalmente ocupada.")
        split.assert_not_called()


if __name__ == "__main__":
    unittest.main()
