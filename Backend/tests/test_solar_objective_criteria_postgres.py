"""Read the real resolver against a disposable PostGIS DB and saved solar snapshots.

Run only with API_TEST_BASE_URL pointed at the isolated GIS API,
SOLAR_OBJECTIVE_TEST_DATABASE_URL pointing at that same disposable DB, and
SOLAR_OBJECTIVE_TEST_DB_DISPOSABLE=1. The test creates and removes synthetic
projects through the normal API; one additional signed row exercises database
ordering within the disposable database.
"""

from __future__ import annotations

import asyncio
import copy
import json
import os
import time
import unittest
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import UUID, uuid4
from unittest.mock import patch

from fastapi import HTTPException
import psycopg
from psycopg.rows import dict_row

from http_fixture_session import fixture_headers
from app.auth import Principal
from app.solar_analysis_persistence import _analysis_values
from app.solar_objective_criteria import (
    SOLAR_OBJECTIVE_CRITERIA_BY_ID,
    SolarObjectiveAlternative,
    resolve_solar_objective_criteria,
)
from app.solar_zonal_fingerprints import geometry_fingerprint, solar_execution_fingerprint
from solar_products import PRODUCTS


BASE_URL = os.environ.get("API_TEST_BASE_URL", "").rstrip("/")
DATABASE_URL = os.environ.get("SOLAR_OBJECTIVE_TEST_DATABASE_URL", "")
DISPOSABLE_MARKER = os.environ.get("SOLAR_OBJECTIVE_TEST_DB_DISPOSABLE") == "1"
OWNER_ID = os.environ.get("API_TEST_USER_ID", "a" * 24)


def rectangle(west: float, south: float, east: float, north: float) -> dict:
    return {"type": "Polygon", "coordinates": [[
        [west, south], [east, south], [east, north], [west, north], [west, south],
    ]]}


def irradiation_product(source: str, plane: str = "horizontal") -> str:
    return next(
        product_id for product_id, (archive, raster) in PRODUCTS.items()
        if archive.key == "irradiation" and raster.source == source and raster.plane == plane
    )


def criterion_id(product_id: str) -> str:
    return next(item.id for item in SOLAR_OBJECTIVE_CRITERIA_BY_ID.values() if item.product_id == product_id)


def http_request(method: str, path: str, payload=None, headers=None, *, timeout: int = 120):
    body = None if payload is None else json.dumps(payload, allow_nan=False, separators=(",", ":")).encode("utf-8")
    request_headers = {"Accept": "application/json", **fixture_headers(), **(headers or {})}
    if body is not None:
        request_headers["Content-Type"] = "application/json"
    request = Request(BASE_URL + path, data=body, headers=request_headers, method=method)
    try:
        response = urlopen(request, timeout=timeout)
    except HTTPError as error:
        response = error
    except URLError as error:
        raise AssertionError("The disposable solar objective GIS API is unreachable") from error
    with response:
        raw = response.read()
        return response.status, response.headers, json.loads(raw) if raw else None


@unittest.skipUnless(
    BASE_URL and DATABASE_URL and DISPOSABLE_MARKER and os.environ.get("API_TEST_JWT_SECRET") and os.environ.get("API_TEST_ORIGIN"),
    "requires an explicitly marked disposable GIS API/PostGIS environment",
)
class SolarObjectivePostgresIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        status, _, self.project_a = http_request("POST", "/api/projects", {
            "name": f"Solar objective QA A {uuid4()}",
            "description": "Disposable solar objective resolver integration fixture",
        })
        self.assertEqual(status, 201, self.project_a)
        status, _, self.project_b = http_request("POST", "/api/projects", {
            "name": f"Solar objective QA B {uuid4()}",
            "description": "Disposable second project for global compatibility",
        })
        self.assertEqual(status, 201, self.project_b)
        self.geometries: list[tuple[str, str]] = []
        self._assert_database_matches_api_project()

    def tearDown(self) -> None:
        for path, _project_id in reversed(self.geometries):
            status, headers, _ = http_request("GET", path)
            if status == 200:
                http_request("DELETE", path, headers={"If-Match": headers["ETag"]})
        for project in (self.project_b, self.project_a):
            path = f"/api/projects/{project['id']}"
            status, headers, _ = http_request("GET", path)
            if status == 200:
                http_request("DELETE", path, headers={"If-Match": headers["ETag"]})

    def _assert_database_matches_api_project(self) -> None:
        async def run() -> None:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as connection:
                identity = await connection.execute("SELECT current_database() AS database, current_user AS role")
                row = await identity.fetchone()
                self.assertEqual(row["role"], "cretevalleygis_app")
                cursor = await connection.execute("SELECT owner_user_id FROM gis.projects WHERE id = %s", (UUID(self.project_a["id"]),))
                project = await cursor.fetchone()
                self.assertIsNotNone(project, "API project must exist in the explicitly supplied disposable DB")
                self.assertEqual(project["owner_user_id"], OWNER_ID)

        asyncio.run(run())

    def create_geometry(self, project: dict, geometry: dict, name: str) -> dict:
        project_path = f"/api/projects/{project['id']}"
        status, _, created = http_request("POST", f"{project_path}/geometries", {"name": name, "geometry": geometry})
        self.assertEqual(status, 201, created)
        path = f"{project_path}/geometries/{created['id']}"
        self.geometries.append((path, project["id"]))
        return created

    def calculate_and_save(self, project: dict, geometry: dict, product_id: str) -> dict:
        status, headers, result = http_request("POST", "/api/solar/zonal-statistics", {
            "geometry": geometry["geometry"], "product_id": product_id,
        })
        self.assertEqual(status, 200, result)
        execution = headers.get("X-Solar-Execution-Fingerprint")
        self.assertRegex(execution or "", r"^[0-9a-f]{64}$")
        path = f"/api/projects/{project['id']}/geometries/{geometry['id']}/solar-analyses"
        saved_status, _, saved = http_request("POST", path, {
            "geometry_revision": geometry["geometry_revision"],
            "product_id": product_id,
            "execution_fingerprint": execution,
        })
        self.assertEqual(saved_status, 201, saved)
        self.assertEqual(saved["result"], result)
        return saved

    def resolve(self, selections: list[tuple[dict, dict]], product_criterion: str) -> dict:
        alternatives = [
            SolarObjectiveAlternative(UUID(project["id"]), UUID(geometry["id"]), geometry["geometry_revision"])
            for project, geometry in selections
        ]

        async def run() -> dict:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as connection:
                async with connection.transaction():
                    await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                    return await resolve_solar_objective_criteria(
                        connection,
                        Principal(OWNER_ID, "user"),
                        alternatives,
                        [product_criterion],
                    )

        return asyncio.run(run())

    def test_persisted_products_partial_no_data_single_cell_and_global_projects(self) -> None:
        sarah = irradiation_product("SARAH3", "horizontal")
        era = irradiation_product("ERA5", "horizontal")
        sarah_criterion = criterion_id(sarah)
        era_criterion = criterion_id(era)

        geometry_a = rectangle(-3.795, 37.765, -3.785, 37.775)
        geometry_b = rectangle(24.72, 35.18, 24.82, 35.28)
        a = self.create_geometry(self.project_a, geometry_a, "Complete SARAH A")
        b = self.create_geometry(self.project_b, geometry_b, "Complete SARAH B")
        saved_a = self.calculate_and_save(self.project_a, a, sarah)
        saved_b = self.calculate_and_save(self.project_b, b, sarah)

        # A second product remains a distinct criterion and is explicitly selected.
        saved_era_a = self.calculate_and_save(self.project_a, a, era)
        era_only = self.create_geometry(self.project_a, geometry_a, "Explicit ERA5 only")
        self.calculate_and_save(self.project_a, era_only, era)
        partial = self.create_geometry(self.project_a, rectangle(-65.05, 0.0, -64.95, 0.05), "Partial SARAH")
        saved_partial = self.calculate_and_save(self.project_a, partial, sarah)
        self.assertEqual(saved_partial["data_status"], "partial_data")
        no_data = self.create_geometry(self.project_a, rectangle(-70.665, -33.455, -70.655, -33.445), "No SARAH data")
        saved_no_data = self.calculate_and_save(self.project_a, no_data, sarah)
        self.assertEqual(saved_no_data["data_status"], "no_data")
        single = self.create_geometry(self.project_a, rectangle(24.61, 35.11, 24.62, 35.12), "Single native cell")
        saved_single = self.calculate_and_save(self.project_a, single, sarah)
        self.assertEqual(saved_single["result"]["representativeness"]["state"], "single_cell")

        overlay_status, _, overlay = http_request("POST", "/api/geometry/overlay", {
            "operation": "intersection",
            "geometry_a": rectangle(24.72, 35.18, 24.80, 35.26),
            "geometry_b": rectangle(24.76, 35.20, 24.84, 35.28),
        })
        self.assertEqual(overlay_status, 200, overlay)
        derived = self.create_geometry(self.project_a, overlay["geometry"], "GEO intersection")
        saved_derived = self.calculate_and_save(self.project_a, derived, sarah)

        # This is the actual latest-snapshot query on real PostGIS rows. Raster
        # resolution is deliberately disabled in this scope: eligibility reads
        # only persisted JSON and never recalculates.
        with patch("app.solar_zonal_statistics.resolve_solar_raster", side_effect=AssertionError("resolver must not open a raster")), \
             patch("app.solar_zonal_statistics.calculate_solar_zonal_statistics", side_effect=AssertionError("resolver must not recalculate")):
            compatible = self.resolve([(self.project_a, a), (self.project_b, b)], sarah_criterion)
            era_result = self.resolve([(self.project_a, a)], era_criterion)
            wrong_product_result = self.resolve([(self.project_a, era_only)], sarah_criterion)
            partial_result = self.resolve([(self.project_a, partial)], sarah_criterion)
            no_data_result = self.resolve([(self.project_a, no_data)], sarah_criterion)
            single_result = self.resolve([(self.project_a, single)], sarah_criterion)
            derived_result = self.resolve([(self.project_a, derived)], sarah_criterion)

        self.assertEqual(compatible["compatibility"][sarah_criterion]["state"], "compatible")
        self.assertTrue(compatible["compatibility"][sarah_criterion]["evaluation_eligible"])
        by_geometry = {item["geometry_id"]: item for item in compatible["alternatives"]}
        self.assertEqual(by_geometry[a["id"]]["cells"][0]["evaluation_value"], saved_a["result"]["statistics"]["weighted_mean"])
        self.assertEqual(by_geometry[b["id"]]["cells"][0]["evaluation_value"], saved_b["result"]["statistics"]["weighted_mean"])
        self.assertEqual(by_geometry[a["id"]]["cells"][0]["provenance"]["solar_snapshot_id"], saved_a["id"])

        era_cell = era_result["alternatives"][0]["cells"][0]
        self.assertEqual(era_cell["evaluation_value"], saved_era_a["result"]["statistics"]["weighted_mean"])
        wrong_product_cell = wrong_product_result["alternatives"][0]["cells"][0]
        self.assertEqual(wrong_product_cell["individual_eligibility"]["reason"], "product_incompatible")
        self.assertEqual(wrong_product_cell["provenance"]["incompatible_snapshot_product_id"], era)
        self.assertIsNone(wrong_product_cell["value"])
        partial_cell = partial_result["alternatives"][0]["cells"][0]
        self.assertEqual(partial_cell["status"], "partial_data")
        self.assertEqual(partial_cell["value"], saved_partial["result"]["statistics"]["weighted_mean"])
        self.assertIsNone(partial_cell["evaluation_value"])
        self.assertEqual(no_data_result["alternatives"][0]["cells"][0]["status"], "insufficient_data")
        self.assertIsNone(no_data_result["alternatives"][0]["cells"][0]["value"])
        self.assertEqual(single_result["alternatives"][0]["cells"][0]["quality"]["representativeness"]["state"], "single_cell")
        self.assertTrue(single_result["alternatives"][0]["cells"][0]["evaluation_eligible"])
        self.assertEqual(derived_result["alternatives"][0]["cells"][0]["evaluation_value"], saved_derived["result"]["statistics"]["weighted_mean"])

        # The GIS Issue preparation route composes the global resolver with
        # traditional criteria in one authenticated, read-only preview.
        catalog_status, _, preparation_catalog = http_request("GET", "/api/issue-preparation/catalog")
        self.assertEqual(catalog_status, 200, preparation_catalog)
        solar_definition = next(item for item in preparation_catalog["criteria"] if item["id"] == sarah_criterion)
        self.assertTrue(solar_definition["preview_available"])
        self.assertFalse(solar_definition["publication_available"])
        preview_request = {
            "alternatives": [
                {"projectId": self.project_a["id"], "geometryId": a["id"], "version": a["version"]},
                {"projectId": self.project_b["id"], "geometryId": b["id"], "version": b["version"]},
            ],
            "criteria": [
                sarah_criterion, era_criterion,
                criterion_id(irradiation_product("SARAH3", "optimal_surface_tilt")),
                criterion_id(irradiation_product("ERA5", "optimal_surface_tilt")),
                "geometry-area-ha",
            ],
        }

        async def current_write_counts() -> tuple[int, int]:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as connection:
                solar_cursor = await connection.execute("SELECT count(*) AS count FROM gis.geometry_solar_analyses")
                publication_cursor = await connection.execute("SELECT count(*) AS count FROM gis.objective_comparison_publications")
                return (await solar_cursor.fetchone())["count"], (await publication_cursor.fetchone())["count"]

        counts_before = asyncio.run(current_write_counts())
        preview_started = time.perf_counter()
        preview_status, preview_headers, issue_preview = http_request("POST", "/api/issue-preparation/preview", preview_request)
        preview_elapsed_ms = (time.perf_counter() - preview_started) * 1000
        self.assertLess(preview_elapsed_ms, 5000, f"small multiproject preview took {preview_elapsed_ms:.1f} ms")
        print(f"Issue preparation preview: 2 alternatives, 4 solar + 1 traditional criteria, {preview_elapsed_ms:.1f} ms")
        self.assertEqual(preview_status, 200, issue_preview)
        self.assertEqual(preview_headers.get("Cache-Control"), "no-store")
        self.assertEqual(issue_preview["criteria"], preview_request["criteria"])
        self.assertEqual(set(issue_preview["compatibility"]), set(preview_request["criteria"][:4]))
        self.assertEqual(issue_preview["compatibility"][sarah_criterion]["state"], "compatible")
        self.assertTrue(issue_preview["compatibility"][sarah_criterion]["evaluation_eligible"])
        issue_by_id = {item["geometryId"]: item for item in issue_preview["alternatives"]}
        first_solar = issue_by_id[a["id"]]["cells"][0]
        second_solar = issue_by_id[b["id"]]["cells"][0]
        self.assertEqual(first_solar["reference_value"], saved_a["result"]["statistics"]["weighted_mean"])
        self.assertEqual(second_solar["reference_value"], saved_b["result"]["statistics"]["weighted_mean"])
        self.assertTrue(first_solar["evaluation_eligible"])
        self.assertEqual(first_solar["evaluation_value"], first_solar["reference_value"])
        self.assertEqual([cell["criterion_id"] for cell in issue_by_id[a["id"]]["cells"]], preview_request["criteria"])

        unanalysed = self.create_geometry(
            self.project_a, rectangle(24.63, 35.13, 24.64, 35.14), "No saved solar snapshot",
        )
        quality_preview_status, _, quality_preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [
                {"projectId": self.project_a["id"], "geometryId": partial["id"], "version": partial["version"]},
                {"projectId": self.project_a["id"], "geometryId": no_data["id"], "version": no_data["version"]},
                {"projectId": self.project_a["id"], "geometryId": unanalysed["id"], "version": unanalysed["version"]},
            ],
            "criteria": [sarah_criterion],
        })
        self.assertEqual(quality_preview_status, 200, quality_preview)
        self.assertEqual(quality_preview["compatibility"][sarah_criterion]["state"], "incomplete")
        quality_cells = [item["cells"][0] for item in quality_preview["alternatives"]]
        self.assertEqual([item["status"] for item in quality_cells], ["partial_data", "insufficient_data", "pending"])
        self.assertEqual(quality_cells[0]["reference_value"], saved_partial["result"]["statistics"]["weighted_mean"])
        self.assertIsNone(quality_cells[0]["evaluation_value"])
        self.assertIsNone(quality_cells[1]["value"])
        self.assertIsNone(quality_cells[2]["value"])
        self.assertEqual(quality_cells[2]["product_id"], irradiation_product("SARAH3", "horizontal"))
        self.assertEqual(quality_preview["compatibility"][sarah_criterion]["partial_count"], 1)
        self.assertEqual(quality_preview["compatibility"][sarah_criterion]["insufficient_data_count"], 1)
        self.assertEqual(quality_preview["compatibility"][sarah_criterion]["pending_count"], 1)

        single_preview_status, _, single_preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [{"projectId": self.project_a["id"], "geometryId": single["id"], "version": single["version"]}],
            "criteria": [sarah_criterion],
        })
        self.assertEqual(single_preview_status, 200, single_preview)
        single_preview_cell = single_preview["alternatives"][0]["cells"][0]
        self.assertEqual(single_preview_cell["quality"]["representativeness"]["state"], "single_cell")
        self.assertTrue(any("One native raster cell" in warning for warning in single_preview_cell["quality"]["representativeness"]["warnings"]))
        stale_status, _, stale_response = http_request("POST", "/api/issue-preparation/preview", {
            **preview_request,
            "alternatives": [{**preview_request["alternatives"][0], "version": "z" * 64}, preview_request["alternatives"][1]],
        })
        self.assertEqual(stale_status, 412, stale_response)

        service_token = os.environ.get("GIS_SERVICE_TOKEN", "")
        self.assertGreaterEqual(len(service_token), 24)
        publication_status, _, publication_response = http_request("POST", "/api/issue-preparation/publications", {
            **preview_request,
            "draftId": str(uuid4()),
            "draftVersion": 1,
            "criteria": [sarah_criterion],
        }, headers={"X-GIS-Service-Token": service_token, "X-GIS-Actor-User": OWNER_ID})
        self.assertEqual(publication_status, 422, publication_response)
        self.assertEqual(asyncio.run(current_write_counts()), counts_before, "preview and rejected solar publication must not write snapshots or publications")

        # Current availability is not consulted. The resolver can still read a
        # saved snapshot when source resolution and calculation are forbidden.
        self.assertEqual(compatible["alternatives"][0]["cells"][0]["provenance"]["source_availability"], "not_rechecked")

        # The same UUID is hidden from another user by the existing owner rule.
        async def unauthorized_read() -> None:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as connection:
                async with connection.transaction():
                    await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
                    with self.assertRaises(HTTPException) as raised:
                        await resolve_solar_objective_criteria(
                            connection,
                            Principal("d" * 24, "user"),
                            [SolarObjectiveAlternative(UUID(self.project_a["id"]), UUID(a["id"]), a["geometry_revision"])],
                            [sarah_criterion],
                        )
                    self.assertEqual(raised.exception.status_code, 404)

        asyncio.run(unauthorized_read())

    def test_latest_snapshot_is_used_without_falling_back_to_an_older_eligible_one(self) -> None:
        sarah = irradiation_product("SARAH3", "horizontal")
        selected_criterion = criterion_id(sarah)
        geometry = self.create_geometry(self.project_a, rectangle(-3.795, 37.765, -3.785, 37.775), "Latest snapshot")
        first = self.calculate_and_save(self.project_a, geometry, sarah)
        synthetic_result = copy.deepcopy(first["result"])
        synthetic_result["status"] = "partial_data"
        synthetic_result["warnings"].append("Controlled disposable ordering fixture")
        total_area = synthetic_result["coverage"]["total_geometry_area_m2"]
        within_area = total_area / 2.0
        valid_area = within_area
        synthetic_result["coverage"].update({
            "within_raster_area_m2": within_area,
            "valid_surface_area_m2": valid_area,
            "nodata_area_m2": 0.0,
            "outside_raster_area_m2": total_area - within_area,
            "raster_extent_percent": 100.0 * within_area / total_area,
            "valid_surface_percent": 100.0 * valid_area / total_area,
            "valid_within_extent_percent": 100.0,
        })
        synthetic_result["statistics"].update({
            "weighted_mean": 999.0,
            "minimum": 999.0,
            "maximum": 999.0,
            "population_weighted_variance": 0.0,
            "population_weighted_standard_deviation": 0.0,
        })
        execution_fp = solar_execution_fingerprint(geometry["geometry"], sarah, synthetic_result)
        geometry_fp = geometry_fingerprint(geometry["geometry"])
        calculated_at = datetime.now(timezone.utc) + timedelta(seconds=2)

        async def insert_newer_signed_snapshot() -> str:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as connection:
                async with connection.transaction():
                    await connection.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
                    values = _analysis_values(
                        geometry_row={
                            "geometry_id": UUID(geometry["id"]),
                            "geometry_revision": geometry["geometry_revision"],
                            "name": geometry["name"],
                        },
                        geometry=geometry["geometry"],
                        product_id=sarah,
                        result=synthetic_result,
                        geometry_fp=geometry_fp,
                        execution_fp=execution_fp,
                        calculated_at=calculated_at,
                    )
                    cursor = await connection.execute(
                        "INSERT INTO gis.geometry_solar_analyses "
                        "(geometry_id, geometry_revision, area_name_snapshot, geometry_crs, geometry_snapshot, geometry_fingerprint, "
                        "product_id, source, plane, period, unit, grid_resolution_degrees, persistence_schema_version, "
                        "result_schema_version, algorithm_version, data_status, result_payload, execution_fingerprint_format, "
                        "execution_fingerprint, content_fingerprint, calculated_at) "
                        "VALUES (%(geometry_id)s, %(geometry_revision)s, %(area_name_snapshot)s, %(geometry_crs)s, %(geometry_snapshot)s, "
                        "%(geometry_fingerprint)s, %(product_id)s, %(source)s, %(plane)s, %(period)s, %(unit)s, "
                        "%(grid_resolution_degrees)s, %(persistence_schema_version)s, %(result_schema_version)s, "
                        "%(algorithm_version)s, %(data_status)s, %(result_payload)s, %(execution_fingerprint_format)s, "
                        "%(execution_fingerprint)s, %(content_fingerprint)s, %(calculated_at)s) RETURNING id",
                        values,
                    )
                    return str((await cursor.fetchone())["id"])

        second_id = asyncio.run(insert_newer_signed_snapshot())
        resolved = self.resolve([(self.project_a, geometry)], selected_criterion)
        cell = resolved["alternatives"][0]["cells"][0]
        self.assertEqual(cell["status"], "partial_data")
        self.assertEqual(cell["value"], 999.0)
        self.assertIsNone(cell["evaluation_value"])
        self.assertNotEqual(cell["value"], first["result"]["statistics"]["weighted_mean"])
        self.assertTrue(second_id)
        self.assertIn("Controlled disposable ordering fixture", cell["provenance"]["warnings"])


if __name__ == "__main__":
    unittest.main()
