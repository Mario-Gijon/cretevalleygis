from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock
from uuid import UUID

from fastapi import HTTPException

from app.auth import Principal
from app.issue_preparation import IssuePreparationSelection, _draft_publication_result, prepare_issue_comparisons
from app.routers.projects import _version


PROJECT_A = UUID("a0000000-0000-0000-0000-000000000001")
PROJECT_B = UUID("b0000000-0000-0000-0000-000000000002")
POINT = {"type": "Point", "coordinates": [24.7, 35.1]}
AREA = {"type": "Polygon", "coordinates": [[[24, 35], [25, 35], [25, 36], [24, 35]]]}


def geometry(project_id: UUID, suffix: int, shape: dict) -> dict:
    return {
        "id": UUID(int=suffix),
        "project_id": project_id,
        "name": "Same name",
        "geometry_revision": 1,
        "updated_at": datetime(2026, 12, 1, tzinfo=timezone.utc),
        "ewkb": b"synthetic-ewkb",
        "geojson": shape,
    }


def selection(*rows: dict, criteria: list[str] | None = None) -> IssuePreparationSelection:
    return IssuePreparationSelection.model_validate({
        "alternatives": [
            {"projectId": row["project_id"], "geometryId": row["id"], "version": _version(row)}
            for row in rows
        ],
        "criteria": ["geometry-area-ha", "elevation-mean-m"] if criteria is None else criteria,
    })


def cursor(rows: list) -> SimpleNamespace:
    return SimpleNamespace(fetchall=AsyncMock(return_value=rows))


class IssuePreparationTests(unittest.IsolatedAsyncioTestCase):
    def test_draft_publication_returns_geometry_revision_and_fingerprint(self):
        publication_id = UUID("c0000000-0000-0000-0000-000000000003")
        geometry_id = UUID("c1000000-0000-0000-0000-000000000004")
        result = _draft_publication_result(publication_id, {
            "source": {"project_id": str(PROJECT_A), "project_name": "Project A"},
            "criteria": [],
            "comparison": {"alternatives": [{
                "geometry_id": geometry_id,
                "name": "Area",
                "geometry_type": "Polygon",
                "geometry_revision": 7,
                "geometry_fingerprint": "a" * 64,
            }]},
        })

        self.assertEqual(result["alternatives"][0]["geometryRevision"], 7)
        self.assertEqual(result["alternatives"][0]["geometryFingerprint"], "a" * 64)

    async def test_real_surface_value_missing_analysis_and_point_incompatibility(self):
        points = geometry(PROJECT_A, 1, POINT)
        area = geometry(PROJECT_B, 2, AREA)
        connection = SimpleNamespace(execute=AsyncMock(side_effect=[
            cursor([{"id": project, "owner_user_id": "owner"} for project in (PROJECT_A, PROJECT_B)]),
            cursor([points, area]),
            cursor([]),
            cursor([]),
        ]))
        documents = await prepare_issue_comparisons(connection, Principal("owner", "user"), selection(points, area), lock=False)
        point_cells = documents[PROJECT_A]["alternatives"][0]["cells"]
        area_cells = documents[PROJECT_B]["alternatives"][0]["cells"]
        self.assertEqual([(item["status"], item["value"]) for item in point_cells], [("incompatible", None)] * 2)
        self.assertEqual(area_cells[0]["status"], "available")
        self.assertEqual(area_cells[0]["unit"], "ha")
        self.assertGreater(area_cells[0]["value"], 0)
        self.assertEqual((area_cells[1]["status"], area_cells[1]["value"]), ("pending", None))

    async def test_rejects_foreign_project_and_detects_changed_version(self):
        point = geometry(PROJECT_A, 1, POINT)
        payload = selection(point, criteria=[])
        connection = SimpleNamespace(execute=AsyncMock(return_value=cursor([{"id": PROJECT_A, "owner_user_id": "other"}])))
        with self.assertRaises(HTTPException) as denied:
            await prepare_issue_comparisons(connection, Principal("owner", "user"), payload, lock=False)
        self.assertEqual(denied.exception.status_code, 404)
        connection.execute.assert_awaited_once()

        point["name"] = "Updated after selection"
        connection.execute.reset_mock(side_effect=True, return_value=True)
        connection.execute.side_effect = [cursor([{"id": PROJECT_A, "owner_user_id": "owner"}]), cursor([point])]
        with self.assertRaises(HTTPException) as stale:
            await prepare_issue_comparisons(connection, Principal("owner", "user"), payload, lock=True)
        self.assertEqual(stale.exception.status_code, 412)

    def test_publication_idempotency_is_bound_to_owner_and_draft_version(self):
        from app.issue_preparation import IssuePublicationSelection, publication_identity

        point = geometry(PROJECT_A, 1, POINT)
        request = IssuePublicationSelection.model_validate({
            "draftId": str(PROJECT_B),
            "draftVersion": 2,
            "alternatives": [{"projectId": PROJECT_A, "geometryId": point["id"], "version": _version(point)}],
            "criteria": [],
        })
        owner = Principal("owner", "service", "dss_service")
        self.assertEqual(publication_identity(owner, request), publication_identity(owner, request))
        self.assertNotEqual(publication_identity(owner, request), publication_identity(Principal("other", "service"), request))
        self.assertNotEqual(publication_identity(owner, request), publication_identity(owner, request.model_copy(update={"draft_version": 3})))

    async def test_only_dss_may_publish_the_draft(self):
        from app.issue_preparation import IssuePublicationSelection, publish_issue_preparation

        point = geometry(PROJECT_A, 1, POINT)
        request = IssuePublicationSelection.model_validate({
            "draftId": str(PROJECT_B),
            "draftVersion": 2,
            "alternatives": [{"projectId": PROJECT_A, "geometryId": point["id"], "version": _version(point)}],
            "criteria": [],
        })
        with self.assertRaises(HTTPException) as denied:
            await publish_issue_preparation(request, SimpleNamespace(state=SimpleNamespace(principal=Principal("owner", "user"))), None, None)
        self.assertEqual(denied.exception.status_code, 403)
