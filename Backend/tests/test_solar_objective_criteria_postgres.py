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
import hashlib
import json
import os
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5
from unittest.mock import patch

from fastapi import HTTPException
import psycopg
from psycopg.rows import dict_row

from http_fixture_session import fixture_headers
from app.auth import Principal
from app.objective_comparisons import canonical_json_bytes
from app.solar_analysis_persistence import _analysis_values
from app.solar_objective_criteria import (
    SOLAR_OBJECTIVE_CRITERIA_BY_ID,
    SolarObjectiveAlternative,
    resolve_solar_objective_criteria,
)
from app.issue_preparation import (
    IssuePublicationSelection,
    _publication_solar_snapshots,
    prepare_issue_comparisons,
)
from app.solar_objective_criteria import SolarObjectiveAlternative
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

    def publication_count(self, draft_id: str) -> int:
        async def run() -> int:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as connection:
                cursor = await connection.execute(
                    "SELECT count(*) AS count FROM gis.objective_comparison_publications "
                    "WHERE owner_user_id = %s AND source_comparison_id = %s",
                    (OWNER_ID, UUID(draft_id)),
                )
                return int((await cursor.fetchone())["count"])

        return asyncio.run(run())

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

    def insert_newer_available_snapshot(self, geometry: dict, product_id: str, original: dict) -> str:
        synthetic_result = copy.deepcopy(original["result"])
        original_mean = synthetic_result["statistics"]["weighted_mean"]
        changed_mean = original_mean + 1.0
        synthetic_result["statistics"].update({
            "weighted_mean": changed_mean,
            "minimum": changed_mean,
            "maximum": changed_mean,
            "population_weighted_variance": 0.0,
            "population_weighted_standard_deviation": 0.0,
        })
        execution_fp = solar_execution_fingerprint(geometry["geometry"], product_id, synthetic_result)
        geometry_fp = geometry_fingerprint(geometry["geometry"])
        calculated_at = datetime.now(timezone.utc) + timedelta(seconds=3)

        async def insert() -> str:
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
                        product_id=product_id,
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

        return asyncio.run(insert())

    def archive_exact_snapshot_while_newer_is_inserted(
        self, project: dict, geometry: dict, criterion: str, original: dict,
    ) -> str:
        selection = IssuePublicationSelection.model_validate({
            "draftId": str(uuid4()), "draftVersion": 1,
            "alternatives": [{
                "projectId": project["id"], "geometryId": geometry["id"], "version": geometry["version"],
            }],
            "criteria": [criterion], "preparationFingerprint": "a" * 64,
        })

        async def run() -> str:
            async with await psycopg.AsyncConnection.connect(DATABASE_URL, row_factory=dict_row) as publication_connection:
                async with publication_connection.transaction():
                    comparisons = await prepare_issue_comparisons(
                        publication_connection, Principal(OWNER_ID, "user"),
                        selection.model_copy(update={"criteria": []}), lock=True,
                    )
                    resolved = await resolve_solar_objective_criteria(
                        publication_connection, Principal(OWNER_ID, "user"),
                        [SolarObjectiveAlternative(UUID(project["id"]), UUID(geometry["id"]), geometry["geometry_revision"])],
                        [criterion],
                    )
                    # The next snapshot commits after resolution but before the
                    # publication archiver reads its exact UUID.
                    newer_id = await asyncio.to_thread(
                        self.insert_newer_available_snapshot, geometry,
                        SOLAR_OBJECTIVE_CRITERIA_BY_ID[criterion].product_id, original,
                    )
                    archived = await _publication_solar_snapshots(
                        publication_connection, selection, comparisons, resolved,
                    )
                    self.assertNotEqual(newer_id, archived[0]["snapshot_id"])
                    return archived[0]["snapshot_id"]

        return asyncio.run(run())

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

    def test_traditional_issue_publication_keeps_legacy_identity_and_document(self) -> None:
        geometry = self.create_geometry(
            self.project_a,
            rectangle(24.72, 35.18, 24.735, 35.195),
            "Traditional publication compatibility",
        )
        request = {
            "draftId": str(uuid4()),
            "draftVersion": 1,
            "alternatives": [{
                "projectId": self.project_a["id"],
                "geometryId": geometry["id"],
                "version": geometry["version"],
            }],
            "criteria": ["geometry-area-ha"],
        }
        legacy_model = IssuePublicationSelection.model_validate(request)
        legacy_payload = legacy_model.model_dump(mode="json", by_alias=True)
        legacy_payload.pop("preparationFingerprint", None)
        identity = hashlib.sha256(
            canonical_json_bytes({"owner": OWNER_ID, "request": legacy_payload})
        ).hexdigest()
        expected_id = uuid5(
            NAMESPACE_URL,
            f"cretevalley:issue-preparation:{identity}:{self.project_a['id']}",
        )
        service_headers = {
            "X-GIS-Service-Token": os.environ["GIS_SERVICE_TOKEN"],
            "X-GIS-Actor-User": OWNER_ID,
        }

        status, _, first = http_request(
            "POST", "/api/issue-preparation/publications", request, headers=service_headers,
        )
        self.assertEqual(status, 200, first)
        self.assertEqual(first["publications"][0]["id"], str(expected_id))
        read_status, _, document = http_request(
            "GET", f"/api/objective-comparison-publications/{expected_id}",
        )
        self.assertEqual(read_status, 200, document)
        self.assertEqual(document["publication_schema_version"], "objective-comparison-publication-1.1")
        self.assertNotIn("solar_analyses", document)
        self.assertNotIn("preparation_identity", document)

        retry_status, _, retry = http_request(
            "POST", "/api/issue-preparation/publications", request, headers=service_headers,
        )
        self.assertEqual(retry_status, 200, retry)
        self.assertEqual(retry["publications"][0]["id"], str(expected_id))
        self.assertEqual(self.publication_count(request["draftId"]), 1)

        # A current client can safely recover this legacy-ID archive when its
        # fingerprint still matches the immutable comparison.
        preview_status, _, preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": request["alternatives"], "criteria": request["criteria"],
        }, headers=service_headers)
        self.assertEqual(preview_status, 200, preview)
        current_retry = {**request, "preparationFingerprint": preview["preparation_fingerprint"]}
        current_retry_status, _, current_retry_result = http_request(
            "POST", "/api/issue-preparation/publications", current_retry, headers=service_headers,
        )
        self.assertEqual(current_retry_status, 200, current_retry_result)
        self.assertEqual(current_retry_result["publications"][0]["id"], str(expected_id))
        self.assertEqual(self.publication_count(request["draftId"]), 1)

        geometry_path = f"/api/projects/{self.project_a['id']}/geometries/{geometry['id']}"
        get_status, geometry_headers, current_geometry = http_request("GET", geometry_path)
        self.assertEqual(get_status, 200, current_geometry)
        changed_geometry = rectangle(24.72, 35.18, 24.74, 35.195)
        edit_status, _, edited = http_request(
            "PATCH", geometry_path, {"geometry": changed_geometry}, {"If-Match": geometry_headers["ETag"]},
        )
        self.assertEqual(edit_status, 200, edited)
        stale_current_retry = {
            **current_retry,
            "alternatives": [{**request["alternatives"][0], "version": edited["version"]}],
        }
        stale_status, _, stale = http_request(
            "POST", "/api/issue-preparation/publications", stale_current_retry, headers=service_headers,
        )
        self.assertEqual(stale_status, 409, stale)
        self.assertEqual(stale["detail"]["code"], "preparation_changed")
        # The old, fingerprint-free request can still retrieve its immutable archive.
        legacy_history_status, _, legacy_history = http_request(
            "POST", "/api/issue-preparation/publications", request, headers=service_headers,
        )
        self.assertEqual(legacy_history_status, 200, legacy_history)
        self.assertEqual(legacy_history["publications"][0]["id"], str(expected_id))
        self.assertEqual(self.publication_count(request["draftId"]), 1)

    def test_traditional_publication_rejects_fingerprint_after_geometry_changes(self) -> None:
        geometry = self.create_geometry(
            self.project_a, rectangle(-3.80, 37.765, -3.79, 37.775),
            "Traditional stale fingerprint",
        )
        geometry_path = f"/api/projects/{self.project_a['id']}/geometries/{geometry['id']}"
        alternative = {
            "projectId": self.project_a["id"], "geometryId": geometry["id"], "version": geometry["version"],
        }
        service_headers = {
            "X-GIS-Service-Token": os.environ["GIS_SERVICE_TOKEN"],
            "X-GIS-Actor-User": OWNER_ID,
        }
        preview_status, _, preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [alternative], "criteria": ["geometry-area-ha"],
        }, headers=service_headers)
        self.assertEqual(preview_status, 200, preview)

        get_status, geometry_headers, _ = http_request("GET", geometry_path)
        self.assertEqual(get_status, 200)
        edit_status, _, edited = http_request(
            "PATCH", geometry_path,
            {"geometry": rectangle(-3.801, 37.765, -3.79, 37.775)},
            {"If-Match": geometry_headers["ETag"]},
        )
        self.assertEqual(edit_status, 200, edited)
        stale_request = {
            "draftId": str(uuid4()),
            "draftVersion": 1,
            "alternatives": [{**alternative, "version": edited["version"]}],
            "criteria": ["geometry-area-ha"],
            "preparationFingerprint": preview["preparation_fingerprint"],
        }
        status, _, error = http_request(
            "POST", "/api/issue-preparation/publications", stale_request, headers=service_headers,
        )
        self.assertEqual(status, 409, error)
        self.assertEqual(error["detail"]["code"], "preparation_changed")
        self.assertEqual(self.publication_count(stale_request["draftId"]), 0)

    def test_current_traditional_fingerprint_retry_and_changed_review(self) -> None:
        geometry = self.create_geometry(
            self.project_a, rectangle(-3.795, 37.765, -3.785, 37.775),
            "Fingerprinted traditional publication",
        )
        alternative = {
            "projectId": self.project_a["id"], "geometryId": geometry["id"], "version": geometry["version"],
        }
        service_headers = {
            "X-GIS-Service-Token": os.environ["GIS_SERVICE_TOKEN"],
            "X-GIS-Actor-User": OWNER_ID,
        }
        draft_id = str(uuid4())
        preview_status, _, preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [alternative], "criteria": ["geometry-area-ha"],
        }, headers=service_headers)
        self.assertEqual(preview_status, 200, preview)
        request = {
            "draftId": draft_id,
            "draftVersion": 1,
            "alternatives": [alternative],
            "criteria": ["geometry-area-ha"],
            "preparationFingerprint": preview["preparation_fingerprint"],
        }

        first_status, _, first = http_request(
            "POST", "/api/issue-preparation/publications", request, headers=service_headers,
        )
        self.assertEqual(first_status, 200, first)
        publication_id = first["publications"][0]["id"]
        read_status, _, document = http_request(
            "GET", f"/api/objective-comparison-publications/{publication_id}",
        )
        self.assertEqual(read_status, 200, document)
        self.assertEqual(document["publication_schema_version"], "objective-comparison-publication-1.3")
        self.assertEqual(document["preparation_identity"]["fingerprint"], preview["preparation_fingerprint"])
        self.assertEqual(self.publication_count(draft_id), 1)

        retry_status, _, retry = http_request(
            "POST", "/api/issue-preparation/publications", request, headers=service_headers,
        )
        self.assertEqual(retry_status, 200, retry)
        self.assertEqual(retry["publications"][0]["id"], publication_id)
        self.assertEqual(self.publication_count(draft_id), 1)

        # Exact retries recover the frozen publication even if the live geometry
        # changes later; a different current review for the same draft conflicts.
        geometry_path = f"/api/projects/{self.project_a['id']}/geometries/{geometry['id']}"
        get_status, geometry_headers, _ = http_request("GET", geometry_path)
        self.assertEqual(get_status, 200)
        edit_status, _, edited = http_request(
            "PATCH", geometry_path,
            {"geometry": rectangle(-3.796, 37.765, -3.785, 37.775)},
            {"If-Match": geometry_headers["ETag"]},
        )
        self.assertEqual(edit_status, 200, edited)
        immutable_retry_status, _, immutable_retry = http_request(
            "POST", "/api/issue-preparation/publications", request, headers=service_headers,
        )
        self.assertEqual(immutable_retry_status, 200, immutable_retry)
        self.assertEqual(immutable_retry["publications"][0]["id"], publication_id)

        updated_alternative = {**alternative, "version": edited["version"]}
        updated_preview_status, _, updated_preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [updated_alternative], "criteria": ["geometry-area-ha"],
        }, headers=service_headers)
        self.assertEqual(updated_preview_status, 200, updated_preview)
        changed_request = {
            **request,
            "alternatives": [updated_alternative],
            "preparationFingerprint": updated_preview["preparation_fingerprint"],
        }
        conflict_status, _, conflict = http_request(
            "POST", "/api/issue-preparation/publications", changed_request, headers=service_headers,
        )
        self.assertEqual(conflict_status, 409, conflict)
        self.assertEqual(conflict["detail"]["code"], "publication_set_conflict")
        self.assertEqual(self.publication_count(draft_id), 1)

        # A fingerprint reviewed before a geometry change cannot create a first
        # publication, even when the request uses the new optimistic-lock token.
        stale_geometry = self.create_geometry(
            self.project_a, rectangle(-3.80, 37.765, -3.79, 37.775), "Stale fingerprint geometry",
        )
        stale_path = f"/api/projects/{self.project_a['id']}/geometries/{stale_geometry['id']}"
        stale_alternative = {
            "projectId": self.project_a["id"], "geometryId": stale_geometry["id"], "version": stale_geometry["version"],
        }
        stale_preview_status, _, stale_preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [stale_alternative], "criteria": ["geometry-area-ha"],
        }, headers=service_headers)
        self.assertEqual(stale_preview_status, 200, stale_preview)
        stale_draft_id = str(uuid4())
        _, stale_headers, _ = http_request("GET", stale_path)
        changed_status, _, changed = http_request(
            "PATCH", stale_path,
            {"geometry": rectangle(-3.801, 37.765, -3.79, 37.775)},
            {"If-Match": stale_headers["ETag"]},
        )
        self.assertEqual(changed_status, 200, changed)
        stale_request = {
            "draftId": stale_draft_id,
            "draftVersion": 1,
            "alternatives": [{**stale_alternative, "version": changed["version"]}],
            "criteria": ["geometry-area-ha"],
            "preparationFingerprint": stale_preview["preparation_fingerprint"],
        }
        stale_publish_status, _, stale_error = http_request(
            "POST", "/api/issue-preparation/publications", stale_request, headers=service_headers,
        )
        self.assertEqual(stale_publish_status, 409, stale_error)
        self.assertEqual(stale_error["detail"]["code"], "preparation_changed")
        self.assertEqual(self.publication_count(stale_draft_id), 0)

    def test_solar_and_traditional_publications_share_draft_version_exclusion(self) -> None:
        product = irradiation_product("SARAH3", "horizontal")
        solar_criterion = criterion_id(product)
        geometry = self.create_geometry(
            self.project_a, rectangle(-3.795, 37.765, -3.785, 37.775),
            "Shared solar and traditional publication identity",
        )
        self.calculate_and_save(self.project_a, geometry, product)
        service_headers = {
            "X-GIS-Service-Token": os.environ["GIS_SERVICE_TOKEN"],
            "X-GIS-Actor-User": OWNER_ID,
        }
        alternative = {"projectId": self.project_a["id"], "geometryId": geometry["id"], "version": geometry["version"]}
        preview_status, _, preview = http_request("POST", "/api/issue-preparation/preview", {
            "alternatives": [alternative], "criteria": [solar_criterion, "geometry-area-ha"],
        }, headers=service_headers)
        self.assertEqual(preview_status, 200, preview)
        self.assertTrue(preview["solar_publication_eligibility"]["eligible"])

        def bodies(draft_id: str) -> tuple[dict, dict]:
            shared = {"draftId": draft_id, "draftVersion": 7, "alternatives": [alternative]}
            solar = {
                **shared,
                "criteria": [solar_criterion, "geometry-area-ha"],
                "preparationFingerprint": preview["preparation_fingerprint"],
            }
            traditional = {**shared, "criteria": ["geometry-area-ha"]}
            return solar, traditional

        def publish(body: dict):
            return http_request("POST", "/api/issue-preparation/publications", body, headers=service_headers)

        # Both call orders conflict on the same logical owner/draft/version,
        # while exact retries of the winner recover its immutable set.
        for solar_first in (True, False):
            solar_body, traditional_body = bodies(str(uuid4()))
            first_body, second_body = (solar_body, traditional_body) if solar_first else (traditional_body, solar_body)
            first_status, _, first_result = publish(first_body)
            self.assertEqual(first_status, 200, first_result)
            second_status, _, second_result = publish(second_body)
            self.assertEqual(second_status, 409, second_result)
            self.assertEqual(second_result["detail"]["code"], "publication_set_conflict")
            retry_status, _, retry = publish(first_body)
            self.assertEqual(retry_status, 200, retry)
            self.assertEqual(retry["publications"], first_result["publications"])

        # A barrier starts two real HTTP requests together; the database lock
        # must allow exactly one mode to publish and make the other conflict.
        solar_body, traditional_body = bodies(str(uuid4()))
        start = Barrier(2)

        def concurrent_publish(body: dict):
            start.wait(timeout=10)
            return publish(body)

        with ThreadPoolExecutor(max_workers=2) as pool:
            solar_future = pool.submit(concurrent_publish, solar_body)
            traditional_future = pool.submit(concurrent_publish, traditional_body)
            solar_result = solar_future.result(timeout=90)
            traditional_result = traditional_future.result(timeout=90)
        outcomes = {"solar": solar_result, "traditional": traditional_result}
        self.assertEqual(sorted((solar_result[0], traditional_result[0])), [200, 409])
        loser = next(name for name, result in outcomes.items() if result[0] == 409)
        loser_result = outcomes[loser][2]
        self.assertEqual(loser_result["detail"]["code"], "publication_set_conflict")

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
        sarah_optimal = irradiation_product("SARAH3", "optimal_surface_tilt")
        era_optimal = irradiation_product("ERA5", "optimal_surface_tilt")
        saved_by_geometry_product = {
            (self.project_a["id"], a["id"], sarah): saved_a,
            (self.project_a["id"], a["id"], era): saved_era_a,
            (self.project_b["id"], b["id"], sarah): saved_b,
        }
        for project, selected_geometry in ((self.project_a, a), (self.project_b, b)):
            for product in (sarah, era, sarah_optimal, era_optimal):
                key = (project["id"], selected_geometry["id"], product)
                if key not in saved_by_geometry_product:
                    saved_by_geometry_product[key] = self.calculate_and_save(project, selected_geometry, product)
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
        self.assertTrue(solar_definition["publication_available"])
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
        self.assertRegex(issue_preview["preparation_fingerprint"], r"^[0-9a-f]{64}$")
        self.assertEqual(issue_preview["preparation_format_version"], "issue-preparation-sha256-v2")
        self.assertTrue(issue_preview["solar_publication_eligibility"]["eligible"])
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
        preview_status_repeat, _, repeated_preview = http_request("POST", "/api/issue-preparation/preview", preview_request)
        self.assertEqual(preview_status_repeat, 200, repeated_preview)
        self.assertEqual(repeated_preview["preparation_fingerprint"], issue_preview["preparation_fingerprint"])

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

        service_headers = {
            "X-GIS-Service-Token": service_token,
            "X-GIS-Actor-User": OWNER_ID,
        }
        publication_request = {
            **preview_request,
            "draftId": str(uuid4()),
            "draftVersion": 1,
            "preparationFingerprint": issue_preview["preparation_fingerprint"],
        }
        publication_status, _, publication_response = http_request(
            "POST", "/api/issue-preparation/publications", publication_request, headers=service_headers,
        )
        self.assertEqual(publication_status, 200, publication_response)
        self.assertEqual(len(publication_response["publications"]), 2)
        published_ids = [item["id"] for item in publication_response["publications"]]
        self.assertEqual(len(set(published_ids)), 2)
        self.assertEqual(asyncio.run(current_write_counts()), (counts_before[0], counts_before[1] + 2))

        publication_documents = {}
        for published_ref in publication_response["publications"]:
            read_status, _, document = http_request(
                "GET", f"/api/objective-comparison-publications/{published_ref['id']}"
            )
            self.assertEqual(read_status, 200, document)
            self.assertEqual(document["publication_schema_version"], "objective-comparison-publication-1.3")
            comparison_content = dict(document["comparison"])
            published_comparison_fingerprint = comparison_content.pop("content_fingerprint")
            self.assertIn("solar_catalog_version", comparison_content)
            self.assertEqual(
                hashlib.sha256(canonical_json_bytes(comparison_content)).hexdigest(),
                published_comparison_fingerprint,
            )
            self.assertEqual(document["preparation_identity"]["fingerprint"], issue_preview["preparation_fingerprint"])
            self.assertEqual(document["preparation_identity"]["selection"]["alternatives"].__len__(), 2)
            self.assertEqual(set(document["solar_compatibility"]), set(preview_request["criteria"][:4]))
            self.assertTrue(all(item["state"] == "compatible" for item in document["solar_compatibility"].values()))
            self.assertEqual(document["completeness"]["analysis_count"], 0)
            self.assertEqual(document["completeness"]["solar_cell_count"], 4)
            self.assertEqual(document["completeness"]["solar_snapshot_count"], 4)
            self.assertEqual(document["completeness"]["cell_count"], 5)
            self.assertEqual(len(document["solar_analyses"]), 4)
            geometry_doc = document["comparison"]["alternatives"][0]
            cells = {cell["criterion_id"]: cell for cell in geometry_doc["cells"]}
            snapshots = {item["criterion_id"]: item for item in document["solar_analyses"]}
            for solar_criterion in preview_request["criteria"][:4]:
                cell = cells[solar_criterion]
                snapshot = snapshots[solar_criterion]
                self.assertEqual(cell["value"], cell["evaluation_value"])
                self.assertEqual(cell["provenance"]["solar_snapshot_id"], snapshot["snapshot_id"])
                self.assertEqual(cell["value"], snapshot["result"]["statistics"]["weighted_mean"])
                self.assertEqual(cell["unit"], "kWh/m²/year")
                self.assertEqual(snapshot["geometry_revision"], geometry_doc["geometry_revision"])
                self.assertEqual(snapshot["geometry_identity"]["postgis_ewkb_fingerprint_format"], "sha256-postgis-ewkb-v1")
                self.assertEqual(snapshot["geometry_identity"]["solar_geojson_fingerprint_format"], "sha256-solar-canonical-geojson-binary64-v1")
            publication_documents[published_ref["projectId"]] = document

        retry_status, _, retry = http_request(
            "POST", "/api/issue-preparation/publications", publication_request, headers=service_headers,
        )
        self.assertEqual(retry_status, 200, retry)
        self.assertEqual([item["id"] for item in retry["publications"]], published_ids)
        self.assertEqual(asyncio.run(current_write_counts()), (counts_before[0], counts_before[1] + 2))

        # A new current snapshot saved after review changes the fingerprint. The
        # publication archiver still reads the exact UUID resolved before it.
        race_preview_request = {
            "alternatives": preview_request["alternatives"],
            "criteria": [sarah_criterion],
        }
        race_preview_status, _, race_preview = http_request(
            "POST", "/api/issue-preparation/preview", race_preview_request,
        )
        self.assertEqual(race_preview_status, 200, race_preview)
        archived_id = self.archive_exact_snapshot_while_newer_is_inserted(
            self.project_a, a, sarah_criterion, saved_a,
        )
        self.assertEqual(archived_id, saved_a["id"])
        stale_publication_status, _, stale_publication = http_request(
            "POST", "/api/issue-preparation/publications", {
                **race_preview_request,
                "draftId": str(uuid4()),
                "draftVersion": 1,
                "preparationFingerprint": race_preview["preparation_fingerprint"],
            }, headers=service_headers,
        )
        self.assertEqual(stale_publication_status, 409, stale_publication)
        self.assertEqual(stale_publication["detail"]["code"], "preparation_changed")
        self.assertEqual(asyncio.run(current_write_counts())[1], counts_before[1] + 2)

        # A single valid native cell remains publishable with its warning.
        single_request = {
            "alternatives": [{"projectId": self.project_a["id"], "geometryId": single["id"], "version": single["version"]}],
            "criteria": [sarah_criterion],
        }
        single_preview_status, _, single_preview = http_request("POST", "/api/issue-preparation/preview", single_request)
        self.assertEqual(single_preview_status, 200, single_preview)
        self.assertTrue(single_preview["solar_publication_eligibility"]["eligible"])
        single_publication_status, _, single_publication = http_request(
            "POST", "/api/issue-preparation/publications", {
                **single_request, "draftId": str(uuid4()), "draftVersion": 1,
                "preparationFingerprint": single_preview["preparation_fingerprint"],
            }, headers=service_headers,
        )
        self.assertEqual(single_publication_status, 200, single_publication)
        single_document_id = single_publication["publications"][0]["id"]
        single_read_status, _, single_document = http_request(
            "GET", f"/api/objective-comparison-publications/{single_document_id}"
        )
        self.assertEqual(single_read_status, 200, single_document)
        self.assertEqual(single_document["completeness"]["solar_single_cell_warning_count"], 1)

        # Partial, no-data, missing and globally incompatible selections remain
        # previewable but do not write a publication.
        for blocked_geometry in (partial, no_data, unanalysed):
            blocked_request = {"alternatives": [{
                "projectId": self.project_a["id"], "geometryId": blocked_geometry["id"],
                "version": blocked_geometry["version"],
            }], "criteria": [sarah_criterion]}
            blocked_preview_status, _, blocked_preview = http_request("POST", "/api/issue-preparation/preview", blocked_request)
            self.assertEqual(blocked_preview_status, 200, blocked_preview)
            blocked_status, _, blocked_response = http_request("POST", "/api/issue-preparation/publications", {
                **blocked_request, "draftId": str(uuid4()), "draftVersion": 1,
                "preparationFingerprint": blocked_preview["preparation_fingerprint"],
            }, headers=service_headers)
            self.assertEqual(blocked_status, 422, blocked_response)
            self.assertEqual(blocked_response["detail"]["code"], "solar_criteria_not_publishable")

        incompatible_request = {"alternatives": [
            {"projectId": self.project_a["id"], "geometryId": a["id"], "version": a["version"]},
            {"projectId": self.project_a["id"], "geometryId": era_only["id"], "version": era_only["version"]},
        ], "criteria": [sarah_criterion]}
        incompatible_preview_status, _, incompatible_preview = http_request(
            "POST", "/api/issue-preparation/preview", incompatible_request,
        )
        self.assertEqual(incompatible_preview_status, 200, incompatible_preview)
        incompatible_status, _, incompatible_response = http_request("POST", "/api/issue-preparation/publications", {
            **incompatible_request, "draftId": str(uuid4()), "draftVersion": 1,
            "preparationFingerprint": incompatible_preview["preparation_fingerprint"],
        }, headers=service_headers)
        self.assertEqual(incompatible_status, 422, incompatible_response)
        self.assertEqual(incompatible_response["detail"]["code"], "solar_criteria_not_publishable")

        # Historical documents do not follow the working geometries or PVGIS.
        owner_read = publication_documents[self.project_a["id"]]
        geometry_path = f"/api/projects/{self.project_b['id']}/geometries/{b['id']}"
        current_status, current_headers, _ = http_request("GET", geometry_path)
        self.assertEqual(current_status, 200)
        edit_status, headers, _ = http_request("PATCH", geometry_path, {
                "name": "Edited after immutable solar publication",
            }, headers={"If-Match": current_headers["ETag"]})
        self.assertEqual(edit_status, 200, headers)
        delete_status, headers, _ = http_request(
            "GET", f"/api/projects/{self.project_a['id']}/geometries/{a['id']}"
        )
        self.assertEqual(delete_status, 200)
        deleted_geometry_status, _, _ = http_request(
            "DELETE", f"/api/projects/{self.project_a['id']}/geometries/{a['id']}",
            headers={"If-Match": headers["ETag"]},
        )
        self.assertEqual(deleted_geometry_status, 204)
        recovered_status, _, recovered = http_request(
            "GET", f"/api/objective-comparison-publications/{publication_response['publications'][0]['id']}"
        )
        self.assertEqual(recovered_status, 200, recovered)
        self.assertEqual(recovered["preparation_identity"]["fingerprint"], owner_read["preparation_identity"]["fingerprint"])
        self.assertEqual(recovered["solar_analyses"], owner_read["solar_analyses"])
        foreign_status, _, _ = http_request(
            "GET", f"/api/objective-comparison-publications/{publication_response['publications'][0]['id']}",
            headers=fixture_headers(subject="d" * 24),
        )
        self.assertEqual(foreign_status, 404)
        missing_service_status, _, _ = http_request(
            "POST", "/api/issue-preparation/publications", publication_request,
            headers={"X-GIS-Actor-User": OWNER_ID},
        )
        self.assertEqual(missing_service_status, 403)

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
