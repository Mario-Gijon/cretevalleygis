from __future__ import annotations

from contextlib import asynccontextmanager
from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch
from uuid import UUID

from starlette.requests import Request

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


if __name__ == "__main__":
    import unittest
    unittest.main()
