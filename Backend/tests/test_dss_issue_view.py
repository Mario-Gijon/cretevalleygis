from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
from uuid import UUID

from fastapi import HTTPException
from starlette.requests import Request

import app.main
from app import dss_issue_view
from app.auth import Principal


ISSUE_ID = "b" * 24
ACTOR_ID = "a" * 24
ALTERNATIVE_ID = "c" * 24
PUBLICATION_ID = "8ad75f52-3949-464d-99c9-3c2e9db4010a"
GEOMETRY_ID = "68df24b6-9783-4ae1-a644-ef4c1596da70"
UNLINKED_GEOMETRY_ID = "309545f0-4127-45ed-9cde-8fb464a4e158"


def issue_request() -> Request:
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": f"/api/dss/issues/{ISSUE_ID}/alternatives",
        "raw_path": f"/api/dss/issues/{ISSUE_ID}/alternatives".encode(),
        "query_string": b"",
        "headers": [],
        "server": ("test", 80),
        "client": ("127.0.0.1", 12345),
        "state": {"principal": Principal(user_id=ACTOR_ID, role="user")},
    })


class FakeCursor:
    def __init__(self, rows):
        self.rows = rows

    async def fetchall(self):
        return self.rows

    async def fetchone(self):
        return self.rows[0] if self.rows else None


class FakeConnection:
    def __init__(self, rows):
        self.rows = rows
        self.statement = ""
        self.parameters = None

    async def execute(self, statement, parameters):
        self.statement = statement
        self.parameters = parameters
        return FakeCursor(self.rows)


class DssIssueViewTests(IsolatedAsyncioTestCase):
    async def test_alternative_count_is_bounded_by_payload_size_not_fixed_count(self) -> None:
        geometry_ids = [str(UUID(int=index + 10)) for index in range(101)]
        alternatives = [
            {"id": str(index), "name": f"Alternative {index}", "source": {"publicationId": PUBLICATION_ID, "geometryId": geometry_id}}
            for index, geometry_id in enumerate(geometry_ids)
        ]
        point = {"type": "Point", "coordinates": [24.7, 35.1]}
        publication = {"comparison": {"alternatives": [
            {"geometry_id": geometry_id, "geometry_snapshot": point} for geometry_id in geometry_ids
        ]}}
        context = {
            "issue": {"id": ISSUE_ID, "name": "Large issue", "status": "active"},
            "alternatives": alternatives + [{"id": "manual", "name": "Manual", "source": None}],
            "criteria": [],
        }

        @asynccontextmanager
        async def fake_api_connection():
            yield FakeConnection([{"id": PUBLICATION_ID, "publication_payload": publication}])

        with (
            patch.object(dss_issue_view, "_authorized_issue_context", new=AsyncMock(return_value=context)),
            patch.object(dss_issue_view, "api_connection", new=fake_api_connection),
        ):
            result = await dss_issue_view.get_issue_alternatives(ISSUE_ID, issue_request())
        self.assertEqual(len(result["alternatives"]), 101)

    async def test_returns_only_issue_linked_geometry_from_frozen_publication(self) -> None:
        frozen_geometry = {
            "type": "Polygon",
            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]],
        }
        edited_working_geometry = {
            "type": "Polygon",
            "coordinates": [[[8, 8], [9, 8], [9, 9], [8, 8]]],
        }
        issue_context = {
            "issue": {"id": ISSUE_ID, "name": "Finished test issue", "status": "finished"},
            "alternatives": [{
                "id": ALTERNATIVE_ID,
                "name": "Published alternative",
                "description": None,
                "position": 0,
                "source": {"publicationId": PUBLICATION_ID, "geometryId": GEOMETRY_ID},
            }],
            "criteria": [],
        }
        publication = {
            "comparison": {"alternatives": [
                {
                    "geometry_id": GEOMETRY_ID,
                    "geometry_snapshot": frozen_geometry,
                    "name": "Original published shape",
                },
                {
                    "geometry_id": UNLINKED_GEOMETRY_ID,
                    "geometry_snapshot": {"type": "Point", "coordinates": [5, 5]},
                    "name": "Not imported into this Issue",
                },
            ]},
        }
        connection = FakeConnection([{"id": PUBLICATION_ID, "publication_payload": publication}])

        @asynccontextmanager
        async def fake_api_connection():
            yield connection

        with (
            patch.object(dss_issue_view, "_dss_issue_context", new=AsyncMock(return_value=issue_context)),
            patch.object(dss_issue_view, "api_connection", new=fake_api_connection),
        ):
            result = await dss_issue_view.get_issue_alternatives(ISSUE_ID, issue_request())

        self.assertEqual(result["alternatives"][0]["geometry"], frozen_geometry)
        self.assertNotEqual(result["alternatives"][0]["geometry"], edited_working_geometry)
        self.assertIn("gis.objective_comparison_publications", connection.statement)
        self.assertNotIn("gis.geometries", connection.statement)
        self.assertEqual(connection.parameters[0], [UUID(PUBLICATION_ID)])
        self.assertEqual(result["snapshot"], "frozen_issue_sources")

    async def test_alternative_details_return_archived_statistics_without_private_project_lookup(self) -> None:
        frozen_geometry = {"type": "Polygon", "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 0]]]}
        archived_result = {
            "polygon_area_m2": 1000,
            "elevation": {"status": "available", "unit": "m", "statistics": {"mean": 12}},
        }
        issue_context = {
            "issue": {"id": ISSUE_ID, "name": "Active issue", "status": "active"},
            "alternatives": [{
                "id": ALTERNATIVE_ID,
                "name": "Published alternative",
                "description": None,
                "position": 0,
                "source": {"publicationId": PUBLICATION_ID, "geometryId": GEOMETRY_ID},
            }],
        }
        publication = {
            "comparison": {"alternatives": [{
                "geometry_id": GEOMETRY_ID,
                "geometry_revision": 7,
                "geometry_fingerprint": "published-fingerprint",
                "geometry_snapshot": frozen_geometry,
                "name": "Published polygon",
            }]},
            "analyses": [{
                "analysis_id": "d" * 36,
                "analysis_job_id": "e" * 16,
                "geometry_id": GEOMETRY_ID,
                "geometry_revision": 7,
                "availability": "available",
                "result_payload": archived_result,
                "provenance": {"provider": "Copernicus DEM GLO-30 Public"},
            }],
        }
        connection = FakeConnection([{
            "id": PUBLICATION_ID,
            "created_at": "2026-01-01T00:00:00+00:00",
            "publication_payload": publication,
        }])

        @asynccontextmanager
        async def fake_api_connection():
            yield connection

        with (
            patch.object(dss_issue_view, "_dss_issue_context", new=AsyncMock(return_value=issue_context)),
            patch.object(dss_issue_view, "api_connection", new=fake_api_connection),
        ):
            result = await dss_issue_view.get_issue_alternative_details(ISSUE_ID, ALTERNATIVE_ID, issue_request())

        self.assertEqual(result["geometry"], frozen_geometry)
        self.assertEqual(result["geometryRevision"], 7)
        self.assertEqual(result["analysisSnapshots"][0]["result_payload"], archived_result)
        self.assertIn("gis.objective_comparison_publications", connection.statement)
        self.assertNotIn("gis.geometries", connection.statement)

    def test_detects_mismatched_frozen_provenance(self) -> None:
        source = {"geometryRevision": 3, "geometryType": "Point"}
        candidate = {"geometry_revision": 2, "geometry_type": "Point"}
        with self.assertRaises(HTTPException) as changed:
            dss_issue_view._check_frozen_reference(source, {}, candidate)
        self.assertEqual(changed.exception.status_code, 409)
        dss_issue_view._check_frozen_reference({}, {}, candidate)

    async def test_manual_alternative_cannot_open_geographic_details(self) -> None:
        context = {
            "issue": {"id": ISSUE_ID, "name": "Issue", "status": "finished"},
            "alternatives": [{"id": ALTERNATIVE_ID, "name": "Manual", "source": None}],
        }
        with patch.object(dss_issue_view, "_dss_issue_context", new=AsyncMock(return_value=context)):
            with self.assertRaises(HTTPException) as raised:
                await dss_issue_view.get_issue_alternative_details(ISSUE_ID, ALTERNATIVE_ID, issue_request())
        self.assertEqual(getattr(raised.exception, "status_code", None), 422)

    async def test_details_require_a_dss_cookie_principal(self) -> None:
        request = issue_request()
        request.state.principal = Principal(user_id=ACTOR_ID, role="service", source="dss_service")
        with self.assertRaises(HTTPException) as raised:
            await dss_issue_view.get_issue_alternative_details(ISSUE_ID, ALTERNATIVE_ID, request)
        self.assertEqual(getattr(raised.exception, "status_code", None), 401)

    async def test_model_fallback_uses_only_published_geometry(self) -> None:
        frozen_geometry = {"type": "Polygon", "coordinates": [[[1, 1], [2, 1], [2, 2], [1, 1]]]}
        context = {
            "issue": {"id": ISSUE_ID, "name": "Issue", "status": "active"},
            "alternatives": [{
                "id": ALTERNATIVE_ID,
                "name": "Published area",
                "source": {"publicationId": PUBLICATION_ID, "geometryId": GEOMETRY_ID},
            }],
        }
        publication = {"comparison": {"alternatives": [{
            "geometry_id": GEOMETRY_ID,
            "geometry_revision": 3,
            "geometry_snapshot": frozen_geometry,
            "name": "Published area",
        }]}, "analyses": []}
        connection = FakeConnection([{
            "id": PUBLICATION_ID,
            "created_at": "2026-01-01T00:00:00+00:00",
            "publication_payload": publication,
        }])

        @asynccontextmanager
        async def fake_api_connection():
            yield connection

        job = SimpleNamespace(analysis_id="0123456789abcdef", status="queued", area_name="Published area")
        with (
            patch.object(dss_issue_view, "_dss_issue_context", new=AsyncMock(return_value=context)),
            patch.object(dss_issue_view, "api_connection", new=fake_api_connection),
            patch("app.main.create_terrain_analysis_job", return_value=(job, 202)) as create_job,
            patch("app.main.analysis_status_response", return_value={"analysis_id": job.analysis_id, "status": "queued", "stage": "Preparando"}),
        ):
            response = SimpleNamespace(status_code=200)
            result = await dss_issue_view.prepare_issue_alternative_model(ISSUE_ID, ALTERNATIVE_ID, issue_request(), response)

        create_job.assert_called_once_with(
            "Published area", frozen_geometry, access_scope=f"issue:{ISSUE_ID}:{ALTERNATIVE_ID}",
        )
        self.assertEqual(response.status_code, 202)
        self.assertEqual(result["model_origin"], "current_visualization")

    async def test_model_reuses_job_only_when_geometry_and_result_match_publication(self) -> None:
        frozen_geometry = {"type": "Polygon", "coordinates": [[[1, 1], [2, 1], [2, 2], [1, 1]]]}
        archived_result = {"schema_version": "test", "elevation": {"statistics": {"mean": 10}}}
        context = {
            "issue": {"id": ISSUE_ID, "name": "Finished issue", "status": "finished"},
            "alternatives": [{
                "id": ALTERNATIVE_ID,
                "name": "Published area",
                "source": {"publicationId": PUBLICATION_ID, "geometryId": GEOMETRY_ID},
            }],
        }
        publication = {
            "comparison": {"alternatives": [{
                "geometry_id": GEOMETRY_ID,
                "geometry_revision": 4,
                "geometry_snapshot": frozen_geometry,
            }]},
            "analyses": [{
                "analysis_id": "f" * 36,
                "analysis_job_id": "0123456789abcdef",
                "geometry_id": GEOMETRY_ID,
                "geometry_revision": 4,
                "availability": "available",
                "result_payload": archived_result,
                "source": "Copernicus DEM GLO-30 Public",
                "resolution_m": 30,
                "horizontal_crs": "EPSG:32630",
            }],
        }
        connection = FakeConnection([{
            "id": PUBLICATION_ID,
            "created_at": "2026-01-01T00:00:00+00:00",
            "publication_payload": publication,
        }])

        @asynccontextmanager
        async def fake_api_connection():
            yield connection

        archived_job = SimpleNamespace(
            analysis_id="0123456789abcdef",
            status="completed",
            geometry=frozen_geometry,
            result=archived_result,
            source="Copernicus DEM GLO-30 Public",
            horizontal_crs="EPSG:32630",
            resolution_m=30,
        )
        with (
            patch.object(dss_issue_view, "_dss_issue_context", new=AsyncMock(return_value=context)),
            patch.object(dss_issue_view, "api_connection", new=fake_api_connection),
            patch("app.main.get_analysis_job_or_404", return_value=archived_job),
            patch("app.main.create_terrain_analysis_job") as create_job,
            patch("app.main.analysis_status_response"),
        ):
            response = SimpleNamespace(status_code=200)
            result = await dss_issue_view.prepare_issue_alternative_model(ISSUE_ID, ALTERNATIVE_ID, issue_request(), response)

        self.assertEqual(result["model_origin"], "published_analysis")
        self.assertEqual(result["archived_analysis_id"], "f" * 36)
        create_job.assert_not_called()


if __name__ == "__main__":
    import unittest
    unittest.main()
