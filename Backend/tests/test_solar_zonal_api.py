"""ASGI contract and concurrency checks for the authenticated solar API."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import jwt

from app.main import app
from app.geometry_operations import create_overlay
from app.solar_catalog import solar_catalog
from app.solar_zonal_api import _solar_calculation_lock
from app.solar_zonal_statistics import SolarZonalStatisticsError
from solar_products import PRODUCTS


TEST_SECRET = "solar-zonal-api-test-secret"
TEST_USER = "a" * 24
TEST_SESSION = "c" * 24
TEST_TOKEN = jwt.encode(
    {"uid": TEST_USER, "role": "user", "sid": TEST_SESSION, "av": 0, "exp": 4_102_444_800},
    TEST_SECRET,
    algorithm="HS256",
)
ORIGIN = "http://localhost:5177"
PRODUCT_ID = next(product_id for product_id in PRODUCTS if "annual_irradiation" in product_id)
YIELD_PRODUCT_ID = next(product_id for product_id in PRODUCTS if "pv_energy_yield" in product_id)
GEOMETRY = {
    "type": "Polygon",
    "coordinates": [[[-3.7, 37.7], [-3.6, 37.7], [-3.6, 37.8], [-3.7, 37.8], [-3.7, 37.7]]],
}


def sample_result(*, no_data: bool = False) -> dict:
    null_stats = {
        "weighted_mean": None,
        "minimum": None,
        "maximum": None,
        "population_weighted_variance": None,
        "population_weighted_standard_deviation": None,
    }
    return {
        "schema_version": "1.0",
        "algorithm_version": "1.0.1",
        "status": "no_data" if no_data else "available",
        "product": {
            "id": PRODUCT_ID,
            "title": "PVGIS annual irradiation",
            "provider": "European Commission, Joint Research Centre",
            "provider_version": "PVGIS 6",
            "dataset_release": "fixture release",
            "source": "ERA5",
            "variable": "global_solar_irradiation",
            "plane": "horizontal",
            "period": "2014-2024",
            "unit": "kWh/m²/year",
            "catalog_unit": "kWh/m²",
            "catalog_expected_geotiff_unit_tag": "kWh/m²/year",
            "nodata_value": -9999.0,
            "pixel_interpretation": "Area",
            "crs": "EPSG:4326",
            "resolution_degrees": 0.25,
            "license": "fixture license",
            "attribution": "fixture attribution",
            "provenance_url": "https://example.invalid/fixture",
            "assumptions": [],
        },
        "source_raster_metadata": {
            "observed_unit_tag": None,
            "pixel_interpretation": "Area",
            "data_type": "Float32",
        },
        "source_file_identity": {
            "filename": "fixture.tif",
            "size_bytes": 64,
            "sha256": "0" * 64,
            "catalog_manifest_sha256": "1" * 64,
            "verification": "verified solar catalog bundle",
        },
        "method": {
            "weighting": "native-cell polygon intersection area in square metres",
            "area": "WGS84 ellipsoidal CEA",
            "raster_read": "original GeoTIFF at native resolution; no overviews or resampling",
            "boundary_semantics": "intersections above the numerical area floor count",
            "accumulation": "Float64 math.fsum",
            "edge_densification": "recursive projected-edge approximation",
            "sampled_projected_edge_deviation_tolerance_m": 0.1,
            "minimum_cell_intersection_area_m2": {
                "absolute": 1e-6,
                "relative_to_cell": 1e-12,
                "relative_to_total_geometry": 1e-12,
            },
            "area_reconciliation_tolerance": {
                "absolute_cap_m2": 1e-6,
                "relative": 5e-9,
                "ulp_multiplier": 64.0,
                "formula": "max(64 × ulp(área), min(1e-6 m², 5e-9 × área))",
            },
        },
        "statistics": null_stats if no_data else {
            "weighted_mean": 12.5,
            "minimum": 10.0,
            "maximum": 15.0,
            "population_weighted_variance": 6.25,
            "population_weighted_standard_deviation": 2.5,
        },
        "coverage": {
            "total_geometry_area_m2": 100.0,
            "within_raster_area_m2": 100.0,
            "valid_surface_area_m2": 0.0 if no_data else 100.0,
            "nodata_area_m2": 100.0 if no_data else 0.0,
            "outside_raster_area_m2": 0.0,
            "raster_extent_percent": 100.0,
            "valid_surface_percent": 0.0 if no_data else 100.0,
            "valid_within_extent_percent": 0.0 if no_data else 100.0,
        },
        "quality": {
            "intersected_unique_cell_count": 1,
            "candidate_cell_count": 1,
            "valid_cell_count": 0 if no_data else 1,
            "nodata_cell_count": 1 if no_data else 0,
        },
        "representativeness": {
            "state": "none" if no_data else "single_cell",
            "native_grid_resolution_degrees": 0.25,
            "approximate_cell_dimensions_at_intersection_centroid_m": None if no_data else {
                "east_west_m": 20_000.0,
                "north_south_m": 20_000.0,
            },
            "warnings": [],
        },
        "warnings": ["No positive-area valid raster cells intersect the geometry."] if no_data else [],
    }


def asgi_request(path: str, payload=None, *, cookie: str | None = TEST_TOKEN, origin: str | None = ORIGIN,
                 declared_length: int | None = None) -> tuple[int, dict[str, str], bytes]:
    if isinstance(payload, bytes):
        body = payload
    elif payload is None:
        body = b""
    else:
        body = json.dumps(payload, allow_nan=False).encode("utf-8")
    headers = [(b"accept", b"application/json")]
    if body or declared_length is not None:
        headers.append((b"content-type", b"application/json"))
        headers.append((b"content-length", str(declared_length if declared_length is not None else len(body)).encode()))
    if cookie:
        headers.append((b"cookie", f"dssAccessToken={cookie}".encode()))
    if origin:
        headers.append((b"origin", origin.encode()))
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 12345),
        "server": ("testserver", 80),
        "state": {},
    }
    received = False
    sent = []

    async def receive():
        nonlocal received
        if not received:
            received = True
            return {"type": "http.request", "body": body, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        sent.append(message)

    async def invoke():
        await app(scope, receive, send)

    asyncio.run(invoke())
    start = next(message for message in sent if message["type"] == "http.response.start")
    response_body = b"".join(message.get("body", b"") for message in sent if message["type"] == "http.response.body")
    return start["status"], {key.decode(): value.decode() for key, value in start["headers"]}, response_body


class SolarZonalApiTests(unittest.TestCase):
    def setUp(self) -> None:
        _solar_calculation_lock.acquire()
        _solar_calculation_lock.release()

    def _authenticated(self, operation):
        async def verify_session(subject, sid, version):
            self.assertEqual((subject, sid, version), (TEST_USER, TEST_SESSION, 0))
            return {"userId": TEST_USER, "sessionId": TEST_SESSION, "authVersion": 0, "role": "user"}

        return patch.dict(os.environ, {"DSS_JWT_SECRET": TEST_SECRET}), patch(
            "app.auth.verified_dss_session", new=verify_session
        )

    def test_authenticated_http_response_and_null_statistics(self):
        valid = {"geometry": GEOMETRY, "product_id": PRODUCT_ID}
        with self._authenticated(None)[0], self._authenticated(None)[1], patch(
            "app.solar_zonal_api.calculate_solar_zonal_statistics", return_value=sample_result(no_data=True)
        ):
            status_code, headers, raw = asgi_request("/api/solar/zonal-statistics", valid)
        self.assertEqual(status_code, 200, raw.decode())
        self.assertRegex(headers.get("x-solar-execution-fingerprint", ""), r"^[0-9a-f]{64}$")
        self.assertEqual(headers.get("cache-control"), "no-store")
        body = json.loads(raw)
        self.assertEqual(body["status"], "no_data")
        self.assertIsNone(body["statistics"]["weighted_mean"])
        self.assertNotIn("path", body["source_file_identity"])
        self.assertNotIn("/io/data", raw.decode())

    def test_request_validation_unknown_and_known_ineligible_products(self):
        invalid_requests = [
            {"geometry": GEOMETRY},
            {"product_id": PRODUCT_ID},
            {"geometry": GEOMETRY, "product_id": PRODUCT_ID, "path": "/secret/raster.tif"},
            {"geometry": {"type": "Point", "coordinates": [0, 0]}, "product_id": PRODUCT_ID},
        ]
        with self._authenticated(None)[0], self._authenticated(None)[1]:
            for body in invalid_requests:
                status_code, _, raw = asgi_request("/api/solar/zonal-statistics", body)
                self.assertEqual(status_code, 422, raw.decode())
                self.assertNotIn("secret", raw.decode())
                self.assertNotIn("coordinates", raw.decode())

            called = False

            def unexpected_call(*_args):
                nonlocal called
                called = True
                raise AssertionError("unknown products must be rejected before calculation")

            with patch("app.solar_zonal_api.calculate_solar_zonal_statistics", side_effect=unexpected_call):
                status_code, _, raw = asgi_request(
                    "/api/solar/zonal-statistics", {"geometry": GEOMETRY, "product_id": "unknown.product"}
                )
                self.assertEqual(status_code, 404, raw.decode())
                self.assertFalse(called)

            with patch(
                "app.solar_zonal_api.calculate_solar_zonal_statistics",
                side_effect=SolarZonalStatisticsError("unsupported_product", "/private/catalog/path"),
            ):
                status_code, _, raw = asgi_request(
                    "/api/solar/zonal-statistics", {"geometry": GEOMETRY, "product_id": YIELD_PRODUCT_ID}
                )
            self.assertEqual(status_code, 409)
            self.assertNotIn("private", raw.decode())

    def test_unavailable_budget_errors_are_sanitized_and_release_lock(self):
        request = {"geometry": GEOMETRY, "product_id": PRODUCT_ID}
        errors = [
            ("product_unavailable", 409),
            ("budget_exceeded", 413),
            ("processing_error", 500),
        ]
        with self._authenticated(None)[0], self._authenticated(None)[1]:
            for error_code, expected_status in errors:
                with patch(
                    "app.solar_zonal_api.calculate_solar_zonal_statistics",
                    side_effect=SolarZonalStatisticsError(error_code, "/private/path/secret.tif"),
                ):
                    status_code, _, raw = asgi_request("/api/solar/zonal-statistics", request)
                self.assertEqual(status_code, expected_status, raw.decode())
                self.assertNotIn("private", raw.decode())
                self.assertNotIn("secret.tif", raw.decode())
                self.assertFalse(_solar_calculation_lock.locked(), "the solar lock is released after every engine outcome")
                if error_code == "budget_exceeded":
                    error_body = json.loads(raw)
                    self.assertEqual(set(error_body), {"detail"}, "partial statistics are never returned")
            with patch(
                "app.solar_zonal_api.calculate_solar_zonal_statistics", return_value=sample_result()
            ):
                status_code, _, _ = asgi_request("/api/solar/zonal-statistics", request)
            self.assertEqual(status_code, 200)

    def test_auth_origin_and_http_body_limit(self):
        request = {"geometry": GEOMETRY, "product_id": PRODUCT_ID}
        with self._authenticated(None)[0], self._authenticated(None)[1]:
            status_code, _, raw = asgi_request("/api/solar/zonal-statistics", request, cookie=None)
            self.assertEqual(status_code, 401, raw.decode())
            status_code, _, raw = asgi_request("/api/solar/zonal-statistics", request, origin=None)
            self.assertEqual(status_code, 403, raw.decode())
        status_code, _, raw = asgi_request(
            "/api/solar/zonal-statistics", b"{}", cookie=None, declared_length=8 * 1024 * 1024 + 1
        )
        self.assertEqual(status_code, 413, raw.decode())
        self.assertNotIn("geometry", raw.decode())

    def test_second_active_request_gets_503_and_lock_waits_for_worker_completion(self):
        request = {"geometry": GEOMETRY, "product_id": PRODUCT_ID}
        started = threading.Event()
        finish = threading.Event()

        def held_calculation(*_args):
            started.set()
            if not finish.wait(5):
                raise AssertionError("controlled solar calculation did not finish")
            return sample_result()

        with self._authenticated(None)[0], self._authenticated(None)[1], patch(
            "app.solar_zonal_api.calculate_solar_zonal_statistics", side_effect=held_calculation
        ), ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(asgi_request, "/api/solar/zonal-statistics", request)
            self.assertTrue(started.wait(3))
            second_status, second_headers, second_body = asgi_request("/api/solar/zonal-statistics", request)
            self.assertEqual(second_status, 503, second_body.decode())
            self.assertEqual(second_headers.get("retry-after"), "5")
            finish.set()
            first_status, _, first_body = first.result(timeout=5)
        self.assertEqual(first_status, 200, first_body.decode())

    def test_persistent_calculation_uses_the_temporal_endpoint_lock(self):
        from app.solar_zonal_api import calculate_solar_result

        started = threading.Event()
        finish = threading.Event()

        def held_calculation(*_args):
            started.set()
            if not finish.wait(5):
                raise AssertionError("controlled persistent calculation did not finish")
            return sample_result()

        with patch(
            "app.solar_zonal_api.calculate_solar_zonal_statistics", side_effect=held_calculation
        ), ThreadPoolExecutor(max_workers=1) as pool:
            worker = pool.submit(calculate_solar_result, GEOMETRY, PRODUCT_ID)
            self.assertTrue(started.wait(3))
            with self._authenticated(None)[0], self._authenticated(None)[1]:
                code, headers, raw = asgi_request(
                    "/api/solar/zonal-statistics", {"geometry": GEOMETRY, "product_id": PRODUCT_ID}
                )
            self.assertEqual(code, 503, raw.decode())
            self.assertEqual(headers.get("retry-after"), "5")
            finish.set()
            result, geometry_digest, execution_digest = worker.result(timeout=5)
        self.assertEqual(result["product"]["id"], PRODUCT_ID)
        self.assertEqual(len(geometry_digest), 64)
        self.assertEqual(len(execution_digest), 64)
        self.assertFalse(_solar_calculation_lock.locked())

    def test_real_app_openapi_has_typed_two_field_request_and_response(self):
        schema = app.openapi()
        operation = schema["paths"]["/api/solar/zonal-statistics"]["post"]
        request_ref = operation["requestBody"]["content"]["application/json"]["schema"]["$ref"].split("/")[-1]
        request_schema = schema["components"]["schemas"][request_ref]
        self.assertEqual(set(request_schema["properties"]), {"geometry", "product_id"})
        self.assertEqual(set(request_schema["required"]), {"geometry", "product_id"})
        self.assertFalse(request_schema["additionalProperties"])
        self.assertIn("SolarZonalStatisticsResponse", operation["responses"]["200"]["content"]["application/json"]["schema"]["$ref"])
        for code in ("401", "403", "404", "409", "413", "422", "500", "503"):
            self.assertIn(code, operation["responses"])
        self.assertNotIn("path", json.dumps(schema["components"]["schemas"][request_ref]))
        persistence = schema["paths"]["/api/projects/{project_id}/geometries/{geometry_id}/solar-analyses"]["post"]
        save_ref = persistence["requestBody"]["content"]["application/json"]["schema"]["$ref"].split("/")[-1]
        save_schema = schema["components"]["schemas"][save_ref]
        self.assertEqual(set(save_schema["properties"]), {
            "geometry_revision", "product_id", "execution_fingerprint",
        })
        self.assertFalse(save_schema["additionalProperties"])

    def test_authenticated_http_requests_against_installed_pvgis_products(self):
        catalog = solar_catalog.products()
        installed = {item.id: item.availability.state for item in catalog.products}
        irradiation_ids = {
            (raster.source, raster.plane): product_id
            for product_id, (archive, raster) in PRODUCTS.items()
            if archive.key == "irradiation"
        }
        required_ids = set(irradiation_ids.values())
        if any(installed.get(product_id) != "installed_verified" for product_id in required_ids):
            self.skipTest("verified PVGIS irradiation products are not mounted in this test environment")

        def rectangle(west, south, east, north):
            return {
                "type": "Polygon",
                "coordinates": [[[west, south], [east, south], [east, north], [west, north], [west, south]]],
            }

        sarah = irradiation_ids[("SARAH3", "horizontal")]
        era5 = irradiation_ids[("ERA5", "horizontal")]
        examples = [
            ("Jaen SARAH3", rectangle(-3.795, 37.765, -3.785, 37.775), sarah, "available"),
            ("Crete ERA5", rectangle(24.795, 35.195, 24.805, 35.205), era5, "available"),
            (
                "Jaen SARAH3 optimal plane",
                rectangle(-3.795, 37.765, -3.785, 37.775),
                irradiation_ids[("SARAH3", "optimal_surface_tilt")],
                "available",
            ),
            (
                "Crete ERA5 optimal plane",
                rectangle(24.795, 35.195, 24.805, 35.205),
                irradiation_ids[("ERA5", "optimal_surface_tilt")],
                "available",
            ),
            ("Santiago ERA5", rectangle(-70.665, -33.455, -70.655, -33.445), era5, "available"),
            ("Santiago SARAH3 outside coverage", rectangle(-70.665, -33.455, -70.655, -33.445), sarah, "no_data"),
        ]
        with self._authenticated(None)[0], self._authenticated(None)[1]:
            for label, geometry, product_id, expected_status in examples:
                with self.subTest(case=label):
                    status_code, _, raw = asgi_request(
                        "/api/solar/zonal-statistics", {"geometry": geometry, "product_id": product_id}
                    )
                    self.assertEqual(status_code, 200, raw.decode())
                    response = json.loads(raw)
                    self.assertEqual(response["status"], expected_status)
                    self.assertEqual(response["product"]["id"], product_id)
                    self.assertNotIn("path", response["source_file_identity"])
                    if expected_status == "no_data":
                        self.assertIsNone(response["statistics"]["weighted_mean"])

            edge_response = None
            for latitude in (0, 10, -10, 20, -20, 30, -30, 40, -40, 50, -50, 60):
                geometry = rectangle(-65.05, latitude, -64.95, latitude + 0.05)
                status_code, _, raw = asgi_request(
                    "/api/solar/zonal-statistics", {"geometry": geometry, "product_id": sarah}
                )
                self.assertEqual(status_code, 200, raw.decode())
                response = json.loads(raw)
                if response["status"] == "partial_data" and response["coverage"]["valid_surface_area_m2"] > 0:
                    edge_response = response
                    break
            self.assertIsNotNone(edge_response, "no valid SARAH3 source cell was found inside the western edge fixture")
            self.assertAlmostEqual(edge_response["coverage"]["raster_extent_percent"], 50.0, delta=0.1)

            base = rectangle(-3.80, 37.75, -3.77, 37.78)
            overlap = rectangle(-3.79, 37.76, -3.78, 37.79)
            derived = create_overlay("intersection", base, overlap)["geometry"]
            status_code, _, raw = asgi_request(
                "/api/solar/zonal-statistics", {"geometry": derived, "product_id": sarah}
            )
            self.assertEqual(status_code, 200, raw.decode())
            derived_response = json.loads(raw)
            self.assertEqual(derived_response["status"], "available")
            self.assertEqual(derived_response["product"]["id"], sarah)


if __name__ == "__main__":
    unittest.main()
