from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch
from uuid import NAMESPACE_URL, UUID, uuid5

from fastapi import FastAPI, HTTPException

from app.auth import Principal
from app.objective_criteria import OBJECTIVE_EVALUATION_POLICY_VERSION
from app.issue_preparation import (
    IssuePreparationSelection,
    IssuePreviewSelection,
    _draft_publication_result,
    _preparation_catalog,
    prepare_issue_comparisons,
    preview_issue_preparation,
    router as issue_preparation_router,
)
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


class _TestTransaction:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_args):
        return False


async def _asgi_request(app, path: str, body: dict, headers: dict[str, str] | None = None):
    import json

    encoded = json.dumps(body).encode("utf-8")
    incoming = False
    messages = []

    async def receive():
        nonlocal incoming
        if not incoming:
            incoming = True
            return {"type": "http.request", "body": encoded, "more_body": False}
        return {"type": "http.disconnect"}

    async def send(message):
        messages.append(message)

    await app({
        "type": "http", "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1", "method": "POST", "scheme": "http", "path": path,
        "raw_path": path.encode(), "query_string": b"", "root_path": "",
        "headers": [(key.lower().encode(), value.encode()) for key, value in (headers or {}).items()]
            + [(b"content-type", b"application/json")],
        "client": ("127.0.0.1", 12345), "server": ("test", 80),
    }, receive, send)
    start = next(message for message in messages if message["type"] == "http.response.start")
    response_body = b"".join(message.get("body", b"") for message in messages if message["type"] == "http.response.body")
    return start["status"], json.loads(response_body or b"{}")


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
        from app.objective_comparisons import _fingerprint

        point = geometry(PROJECT_A, 1, POINT)
        request = IssuePublicationSelection.model_validate({
            "draftId": str(PROJECT_B),
            "draftVersion": 2,
            "alternatives": [{"projectId": PROJECT_A, "geometryId": point["id"], "version": _version(point)}],
            "criteria": [],
        })
        owner = Principal("owner", "service", "dss_service")
        legacy_payload = request.model_dump(mode="json", by_alias=True)
        legacy_payload.pop("preparationFingerprint", None)
        legacy_fingerprint = _fingerprint({"owner": owner.user_id, "request": legacy_payload})
        self.assertEqual(publication_identity(owner, request), {
            PROJECT_A: uuid5(
                NAMESPACE_URL,
                f"cretevalley:issue-preparation:{legacy_fingerprint}:{PROJECT_A}",
            ),
        })
        self.assertEqual(publication_identity(owner, request), publication_identity(owner, request))
        self.assertNotEqual(publication_identity(owner, request), publication_identity(Principal("other", "service"), request))
        self.assertNotEqual(publication_identity(owner, request), publication_identity(owner, request.model_copy(update={"draft_version": 3})))

    def test_solar_criteria_remain_ui_preview_only_but_have_fingerprinted_publication_contract(self):
        from app.issue_preparation import IssuePublicationSelection
        from app.solar_objective_criteria import SOLAR_OBJECTIVE_CRITERIA

        solar_id = SOLAR_OBJECTIVE_CRITERIA[0].id
        selection_data = {
            "alternatives": [{"projectId": PROJECT_A, "geometryId": UUID(int=1), "version": "a" * 64}],
            "criteria": [solar_id],
        }
        self.assertEqual(IssuePreviewSelection.model_validate(selection_data).criteria, [solar_id])
        with self.assertRaises(ValueError):
            IssuePreparationSelection.model_validate(selection_data)
        with self.assertRaises(ValueError):
            IssuePublicationSelection.model_validate({
                **selection_data, "draftId": PROJECT_B, "draftVersion": 1,
            })
        published = IssuePublicationSelection.model_validate({
            **selection_data, "draftId": PROJECT_B, "draftVersion": 1,
            "preparationFingerprint": "a" * 64,
        })
        self.assertEqual(published.preparation_fingerprint, "a" * 64)
        with self.assertRaises(ValueError):
            IssuePublicationSelection.model_validate({
                **selection_data, "draftId": PROJECT_B, "draftVersion": 1,
                "preparationFingerprint": "not-a-sha256",
                "statistics": {"weighted_mean": 12.0},
            })

        catalog = _preparation_catalog()
        self.assertEqual(catalog["evaluation_policy_version"], OBJECTIVE_EVALUATION_POLICY_VERSION)
        solar = [item for item in catalog["criteria"] if item["category"] == "solar"]
        self.assertEqual(len(solar), 4)
        self.assertTrue(all(item["preview_available"] and item["publication_available"] for item in solar))
        self.assertTrue(all(item["dependencies"] == [] for item in solar))
        self.assertNotIn("solar", {item["id"] for item in __import__("app.objective_criteria", fromlist=["catalog_response"]).catalog_response()["categories"]})

    def test_solar_and_traditional_publications_share_the_logical_draft_lock(self):
        from app.issue_preparation import IssuePublicationSelection, publication_lock_key
        from app.solar_objective_criteria import SOLAR_OBJECTIVE_CRITERIA

        common = {
            "draftId": PROJECT_B,
            "draftVersion": 7,
            "alternatives": [{"projectId": PROJECT_A, "geometryId": UUID(int=7), "version": "a" * 64}],
        }
        traditional = IssuePublicationSelection.model_validate({
            **common, "criteria": ["geometry-area-ha"], "preparationFingerprint": "a" * 64,
        })
        solar = IssuePublicationSelection.model_validate({
            **common, "criteria": [SOLAR_OBJECTIVE_CRITERIA[0].id], "preparationFingerprint": "b" * 64,
        })
        principal = Principal("owner", "service", "dss_service")
        self.assertEqual(publication_lock_key(principal, traditional), publication_lock_key(principal, solar))
        self.assertNotEqual(publication_lock_key(principal, traditional), publication_lock_key(
            principal, traditional.model_copy(update={"draft_version": 8}),
        ))

    def test_published_comparison_fingerprint_covers_solar_catalog_version(self):
        from app.issue_preparation import _comparison_fingerprint
        from app.objective_comparisons import _fingerprint

        comparison = {"schema_version": "issue-preparation-comparison-1.0", "alternatives": [], "solar_catalog_version": "solar-objective-criteria-1.0.0"}
        fingerprint = _comparison_fingerprint(comparison)
        published = {**comparison, "content_fingerprint": fingerprint}
        self.assertEqual(_comparison_fingerprint(published), fingerprint)
        without_version = {key: value for key, value in comparison.items() if key != "solar_catalog_version"}
        self.assertNotEqual(fingerprint, _fingerprint(without_version))
        self.assertEqual(_comparison_fingerprint(without_version), _fingerprint(without_version))

    def test_preparation_fingerprint_is_deterministic_and_selection_exact(self):
        from app.issue_preparation import _preparation_fingerprint, _preparation_fingerprint_payload
        from app.solar_objective_criteria import SOLAR_OBJECTIVE_CRITERIA

        solar_id = SOLAR_OBJECTIVE_CRITERIA[0].id
        traditional_id = "geometry-area-ha"
        references = [
            {"projectId": PROJECT_A, "geometryId": UUID(int=1), "version": "a" * 64},
            {"projectId": PROJECT_B, "geometryId": UUID(int=2), "version": "b" * 64},
        ]
        selected = IssuePreviewSelection.model_validate({
            "alternatives": references, "criteria": [traditional_id, solar_id],
        })
        comparisons = {
            PROJECT_A: {"alternatives": [{
                "geometry_id": str(UUID(int=1)), "geometry_revision": 3,
                "geometry_fingerprint": "c" * 64, "cells": [{
                    "criterion_id": traditional_id, "unit": "ha", "status": "available", "value": 0.0,
                    "quality": None, "provenance": {"geometry_revision": 3},
                }],
            }]},
            PROJECT_B: {"alternatives": [{
                "geometry_id": str(UUID(int=2)), "geometry_revision": 5,
                "geometry_fingerprint": "d" * 64, "cells": [{
                    "criterion_id": traditional_id, "unit": "ha", "status": "available", "value": 2.0,
                    "quality": None, "provenance": {"geometry_revision": 5},
                }],
            }]},
        }

        def solar_alt(geometry_id, revision, value, snapshot):
            return {"geometry_id": str(geometry_id), "geometry_revision": revision, "solar_geometry_fingerprint": "e" * 64, "cells": [{
                "criterion_id": solar_id, "definition_version": "1.0.0",
                "eligibility_policy_id": "solar-objective-eligibility-1.0", "reference_value": value,
                "evaluation_value": value, "evaluation_eligible": True, "status": "available", "data_status": "available",
                "individual_eligibility": {"state": "eligible", "reason": None},
                "compatibility": {"state": "compatible", "sha256": "f" * 64},
                "provenance": {"solar_snapshot_id": str(snapshot), "geometry_revision": revision,
                    "solar_geometry_fingerprint": "e" * 64, "solar_geometry_fingerprint_format": "sha256-solar-canonical-geojson-binary64-v1",
                    "solar_execution_fingerprint_format": "solar-execution-v1", "solar_execution_fingerprint": "1" * 64,
                    "solar_content_fingerprint_format": "solar-persistence-content-v1", "solar_content_fingerprint": "2" * 64},
            }]}

        resolved = {"alternatives": [
            solar_alt(UUID(int=1), 3, 0.0, UUID(int=11)),
            solar_alt(UUID(int=2), 5, 14.25, UUID(int=12)),
        ], "compatibility": {solar_id: {
            "state": "compatible", "reason": None, "evaluation_eligible": True,
            "compatibility_sha256": "f" * 64, "alternative_count": 2, "snapshot_count": 2,
        }}}
        actor = Principal("owner", "user")
        identity = _preparation_fingerprint_payload(actor, selected, comparisons, resolved)
        fingerprint = _preparation_fingerprint(identity)
        self.assertEqual(fingerprint, _preparation_fingerprint(_preparation_fingerprint_payload(actor, selected, comparisons, resolved)))

        reordered = IssuePreviewSelection.model_validate({
            "alternatives": list(reversed(references)), "criteria": [traditional_id, solar_id],
        })
        reordered_fp = _preparation_fingerprint(_preparation_fingerprint_payload(actor, reordered, comparisons, resolved))
        self.assertNotEqual(fingerprint, reordered_fp)
        changed_criteria = IssuePreviewSelection.model_validate({
            "alternatives": references, "criteria": [solar_id, traditional_id],
        })
        changed_fp = _preparation_fingerprint(_preparation_fingerprint_payload(actor, changed_criteria, comparisons, resolved))
        self.assertNotEqual(fingerprint, changed_fp)

    def test_published_solar_value_uses_evaluation_value_including_zero(self):
        from app.issue_preparation import _published_solar_cell
        from app.objective_comparisons import publication_document

        published = _published_solar_cell({
            "criterion_id": "solar-criterion", "definition_version": "1.0.0",
            "eligibility_policy_id": "solar-objective-eligibility-1.0", "unit": "kWh/m²/year",
            "value": 1875.5, "reference_value": 1875.5, "evaluation_value": 0.0,
            "evaluation_eligible": True, "status": "available", "data_status": "available",
            "individual_eligibility": {"state": "eligible"}, "compatibility": {"state": "compatible"},
            "quality": None, "provenance": {"solar_snapshot_id": "sample"},
        })
        self.assertEqual(published["value"], 0.0)
        self.assertEqual(published["evaluation_value"], 0.0)
        self.assertEqual(published["reference_value"], 1875.5)
        self.assertEqual(published["provenance"]["source_kind"], "solar_analysis_snapshot")

        comparison = {
            "schema_version": "issue-preparation-comparison-1.0",
            "selection": {"alternatives": [{"geometry_id": str(UUID(int=8)), "geometry_revision": 1}], "criteria": ["solar-criterion"]},
            "criteria": [{"id": "solar-criterion", "definition_version": "1.0.0"}],
            "alternatives": [{"geometry_id": str(UUID(int=8)), "geometry_revision": 1,
                "cells": [published]}],
        }
        document = publication_document(
            comparison, {"project_id": str(PROJECT_A)}, {UUID(int=8): {"geometry_revision": 1}}, [],
            solar_analyses=[{"snapshot_id": "sample"}],
            solar_compatibility={"solar-criterion": {"state": "compatible"}},
            preparation_identity={"fingerprint": "a" * 64},
        )
        self.assertEqual(document["publication_schema_version"], "objective-comparison-publication-1.3")
        self.assertEqual(document["completeness"]["analysis_count"], 0)
        self.assertEqual(document["completeness"]["solar_snapshot_count"], 1)
        self.assertEqual(document["completeness"]["solar_evaluation_eligible_count"], 1)

    def test_missing_solar_snapshot_keeps_catalog_product_identity(self):
        from app.issue_preparation import _compact_solar_cell
        from app.solar_objective_criteria import SOLAR_OBJECTIVE_CRITERIA

        definition = SOLAR_OBJECTIVE_CRITERIA[0]
        compact = _compact_solar_cell({
            "criterion_id": definition.id, "definition_version": definition.definition_version,
            "eligibility_policy_id": definition.eligibility_policy_id, "unit": definition.unit,
            "status": "pending", "reference_value": None, "evaluation_eligible": False,
            "evaluation_value": None, "evaluation_reason": "snapshot_missing",
            "individual_eligibility": {"state": "ineligible", "reason": "snapshot_missing"},
            "compatibility": {"state": "not_assessed", "sha256": None}, "quality": None,
            "provenance": {"requested_geometry_revision": 2},
        })
        self.assertEqual(compact["product_id"], definition.product_id)
        self.assertEqual(compact["provenance"]["geometry_revision"], 2)

    async def test_multiproject_solar_preview_resolves_once_and_keeps_reference_separate(self):
        from app.issue_preparation import IssuePreviewSelection
        from app.solar_objective_criteria import SOLAR_OBJECTIVE_CRITERIA

        solar_id = SOLAR_OBJECTIVE_CRITERIA[0].id
        traditional_id = "geometry-area-ha"
        references = [
            {"projectId": PROJECT_A, "geometryId": UUID(int=1), "version": "a" * 64},
            {"projectId": PROJECT_A, "geometryId": UUID(int=2), "version": "b" * 64},
            {"projectId": PROJECT_B, "geometryId": UUID(int=3), "version": "c" * 64},
        ]
        payload = IssuePreviewSelection.model_validate({
            "alternatives": references, "criteria": [solar_id, traditional_id],
        })
        ids = [item["geometryId"] for item in references]
        projects = [item["projectId"] for item in references]
        revisions = [3, 5, 2]
        comparison_result = {}
        for geometry_id, project_id, revision in zip(ids, projects, revisions, strict=True):
            comparison_result.setdefault(project_id, {"alternatives": []})["alternatives"].append({
                "geometry_id": str(geometry_id), "geometry_revision": revision, "cells": [
                    {"criterion_id": traditional_id, "unit": "ha", "status": "available", "value": 12.5},
                ],
            })

        def solar_cell(geometry_id, revision, status, value, eligibility, state, reason):
            return {
                "criterion_id": solar_id,
                "definition_version": "1.0.0",
                "eligibility_policy_id": "solar-objective-eligibility-1.0",
                "unit": "kWh/m²/year",
                "status": status,
                "reference_value": value,
                "evaluation_value": None,
                "evaluation_eligible": False,
                "evaluation_reason": reason,
                "individual_eligibility": {"state": eligibility, "reason": reason},
                "compatibility": {"state": state, "sha256": "d" * 64, "reason": reason},
                "quality": None,
                "provenance": {
                    "product_id": SOLAR_OBJECTIVE_CRITERIA[0].product_id,
                    "geometry_revision": revision,
                    "solar_snapshot_id": str(geometry_id),
                    "solar_execution_fingerprint": "e" * 64,
                    "solar_content_fingerprint": "f" * 64,
                    "algorithm_version": "1.0.1", "source": "SARAH3", "plane": "horizontal",
                    "period": "2014-2024", "calculated_at": None, "saved_at": None,
                },
            }

        solar_result = {
            "alternatives": [
                {"geometry_id": str(ids[0]), "geometry_revision": revisions[0], "cells": [
                    solar_cell(ids[0], revisions[0], "available", 1892.6124267578125, "eligible", "incompatible", "compatibility_identity_mismatch"),
                ]},
                {"geometry_id": str(ids[1]), "geometry_revision": revisions[1], "cells": [
                    solar_cell(ids[1], revisions[1], "partial_data", 1767.864013671875, "ineligible", "incompatible", "compatibility_identity_mismatch"),
                ]},
                {"geometry_id": str(ids[2]), "geometry_revision": revisions[2], "cells": [
                    solar_cell(ids[2], revisions[2], "pending", None, "ineligible", "incompatible", "snapshot_missing"),
                ]},
            ],
            "compatibility": {solar_id: {
                "state": "incompatible", "reason": "compatibility_identity_mismatch", "evaluation_eligible": False,
                "compatibility_sha256": None, "alternative_count": 3, "snapshot_count": 2,
            }},
        }

        class Transaction:
            async def __aenter__(self): return self
            async def __aexit__(self, *_args): return False

        connection = SimpleNamespace(transaction=lambda: Transaction(), execute=AsyncMock())
        request = SimpleNamespace(state=SimpleNamespace(principal=Principal("owner", "user")))
        response = SimpleNamespace(headers={})
        async def comparisons(_connection, _principal, selection_payload, *, lock):
            self.assertFalse(lock)
            self.assertEqual(selection_payload.criteria, [traditional_id])
            return comparison_result

        with patch("app.issue_preparation.prepare_issue_comparisons", new=AsyncMock(side_effect=comparisons)) as prepare, \
             patch("app.issue_preparation.resolve_solar_objective_criteria", new=AsyncMock(return_value=solar_result)) as resolve:
            result = await preview_issue_preparation(payload, request, response, connection)

        prepare.assert_awaited_once()
        resolve.assert_awaited_once()
        resolved_args = resolve.await_args.args
        self.assertEqual([item.geometry_id for item in resolved_args[2]], ids)
        self.assertEqual([item.project_id for item in resolved_args[2]], projects)
        self.assertEqual(resolved_args[3], [solar_id])
        self.assertEqual(connection.execute.await_args.args[0], "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        self.assertEqual([(item["projectId"], item["geometryId"]) for item in result["alternatives"]], [
            (str(project), str(geometry_id)) for project, geometry_id in zip(projects, ids, strict=True)
        ])
        self.assertEqual([cell["criterion_id"] for cell in result["alternatives"][0]["cells"]], [solar_id, traditional_id])
        first = result["alternatives"][0]["cells"][0]
        self.assertEqual(first["status"], "available")
        self.assertEqual(first["reference_value"], 1892.6124267578125)
        self.assertFalse(first["evaluation_eligible"])
        self.assertIsNone(first["evaluation_value"])
        partial = result["alternatives"][1]["cells"][0]
        self.assertEqual(partial["value"], 1767.864013671875)
        self.assertFalse(partial["evaluation_eligible"])
        self.assertEqual(result["compatibility"][solar_id]["individual_available_count"], 1)
        self.assertEqual(result["compatibility"][solar_id]["evaluation_eligible_count"], 0)
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    async def test_traditional_preview_does_not_call_solar_resolver(self):
        from app.issue_preparation import IssuePreviewSelection

        point = geometry(PROJECT_A, 1, POINT)
        payload = IssuePreviewSelection.model_validate({
            "alternatives": [{"projectId": PROJECT_A, "geometryId": point["id"], "version": _version(point)}],
            "criteria": ["geometry-area-ha"],
        })
        alternative = {"geometry_id": str(point["id"]), "geometry_revision": 1, "cells": [
            {"criterion_id": "geometry-area-ha", "unit": "ha", "status": "available", "value": 0.0},
        ]}
        class Transaction:
            async def __aenter__(self): return self
            async def __aexit__(self, *_args): return False
        connection = SimpleNamespace(transaction=lambda: Transaction(), execute=AsyncMock())
        request = SimpleNamespace(state=SimpleNamespace(principal=Principal("owner", "user")))
        async def comparisons(*_args, **_kwargs): return {PROJECT_A: {"alternatives": [alternative]}}
        with patch("app.issue_preparation.prepare_issue_comparisons", new=AsyncMock(side_effect=comparisons)), \
             patch("app.issue_preparation.resolve_solar_objective_criteria", new=AsyncMock()) as resolve:
            result = await preview_issue_preparation(payload, request, SimpleNamespace(headers={}), connection)
        resolve.assert_not_awaited()
        self.assertEqual(result["alternatives"][0]["cells"][0]["value"], 0.0)

    async def test_http_preview_authentication_and_publication_rejects_solar(self):
        from app.solar_objective_criteria import SOLAR_OBJECTIVE_CRITERIA

        solar_id = SOLAR_OBJECTIVE_CRITERIA[0].id
        geometry_id = UUID(int=1)
        connection = SimpleNamespace(transaction=lambda: _TestTransaction(), execute=AsyncMock())
        test_app = FastAPI()

        @test_app.middleware("http")
        async def test_principal(request, call_next):
            role = request.headers.get("x-test-principal")
            if role == "user":
                request.state.principal = Principal("owner", "user")
            elif role == "dss_service":
                request.state.principal = Principal("owner", "service", "dss_service")
            return await call_next(request)

        async def get_test_database():
            yield connection

        test_app.include_router(issue_preparation_router)
        test_app.dependency_overrides[__import__("app.issue_preparation", fromlist=["get_database"]).get_database] = get_test_database
        body = {
            "alternatives": [{"projectId": str(PROJECT_A), "geometryId": str(geometry_id), "version": "a" * 64}],
            "criteria": [solar_id],
        }
        solar_cell = {
            "criterion_id": solar_id, "definition_version": "1.0.0",
            "eligibility_policy_id": "solar-objective-eligibility-1.0", "unit": "kWh/m²/year",
            "status": "available", "reference_value": 1892.6124267578125,
            "evaluation_value": None, "evaluation_eligible": False, "evaluation_reason": "compatibility_identity_mismatch",
            "individual_eligibility": {"state": "eligible", "reason": None},
            "compatibility": {"state": "incompatible", "sha256": "d" * 64, "reason": "compatibility_identity_mismatch"},
            "quality": None,
            "provenance": {"product_id": SOLAR_OBJECTIVE_CRITERIA[0].product_id, "geometry_revision": 1,
                "solar_snapshot_id": str(geometry_id), "solar_execution_fingerprint": "e" * 64,
                "solar_content_fingerprint": "f" * 64, "algorithm_version": "1.0.1", "source": "SARAH3",
                "plane": "horizontal", "period": "2014-2024", "calculated_at": None, "saved_at": None},
        }

        async def fake_comparisons(_connection, _principal, _selection, *, lock):
            return {PROJECT_A: {"alternatives": [{"geometry_id": str(geometry_id), "geometry_revision": 1, "cells": []}]}}

        async def fake_resolve(_connection, _principal, alternatives, criteria):
            self.assertEqual([item.geometry_id for item in alternatives], [geometry_id])
            self.assertEqual(criteria, [solar_id])
            return {"alternatives": [{"geometry_id": str(geometry_id), "geometry_revision": 1, "cells": [solar_cell]}],
                "compatibility": {solar_id: {"state": "incompatible", "reason": "compatibility_identity_mismatch",
                    "evaluation_eligible": False, "compatibility_sha256": None, "alternative_count": 1, "snapshot_count": 1}}}

        with patch("app.issue_preparation.prepare_issue_comparisons", new=AsyncMock(side_effect=fake_comparisons)), \
             patch("app.issue_preparation.resolve_solar_objective_criteria", new=AsyncMock(side_effect=fake_resolve)):
            denied_status, _denied = await _asgi_request(test_app, "/api/issue-preparation/preview", body)
            self.assertEqual(denied_status, 401)
            preview_status, preview = await _asgi_request(
                test_app, "/api/issue-preparation/preview", body, {"x-test-principal": "user"}
            )
            self.assertEqual(preview_status, 200, preview)
            self.assertEqual(preview["alternatives"][0]["cells"][0]["evaluation_eligible"], False)
            publication_status, publication = await _asgi_request(test_app, "/api/issue-preparation/publications", {
                **body, "draftId": str(PROJECT_B), "draftVersion": 1,
            }, {"x-test-principal": "dss_service"})
            self.assertEqual(publication_status, 422, publication)
        self.assertFalse(any("INSERT INTO gis.objective_comparison_publications" in str(call.args) for call in connection.execute.await_args_list))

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
