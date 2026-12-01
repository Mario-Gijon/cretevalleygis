from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import jwt
from fastapi import HTTPException
from fastapi.responses import Response
from starlette.requests import Request

from app.auth import Principal, authorize_project, principal_from_request, shared_auth_middleware


def request_for(
    path: str, headers: list[tuple[bytes, bytes]] | None = None, method: str = "GET"
) -> Request:
    return Request({
        "type": "http",
        "http_version": "1.1",
        "method": method.upper(),
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": headers or [],
        "server": ("test", 80),
        "client": ("127.0.0.1", 12345),
    })


class SharedDssAuthTests(unittest.IsolatedAsyncioTestCase):
    def test_valid_cookie_uses_only_signed_dss_subject_and_role(self) -> None:
        secret = "local-test-key" * 4
        token = jwt.encode({"uid": "a" * 24, "role": "admin", "exp": 4_000_000_000}, secret, algorithm="HS256")
        request = request_for("/api/auth/me", [(b"cookie", f"dssAccessToken={token}".encode())])
        with patch.dict("os.environ", {"DSS_JWT_SECRET": secret}):
            principal = principal_from_request(request)
        self.assertEqual(principal.user_id, "a" * 24)
        self.assertEqual(principal.role, "admin")
        self.assertEqual(principal.source, "dss_cookie")

    def test_missing_tampered_and_expired_cookies_are_rejected(self) -> None:
        secret = "local-test-key" * 4
        with patch.dict("os.environ", {"DSS_JWT_SECRET": secret}):
            with self.assertRaises(HTTPException) as missing:
                principal_from_request(request_for("/api/auth/me"))
            expired = jwt.encode({"uid": "a" * 24, "role": "admin", "exp": 1}, secret, algorithm="HS256")
            with self.assertRaises(HTTPException) as expired_error:
                principal_from_request(request_for("/api/auth/me", [(b"cookie", f"dssAccessToken={expired}".encode())]))
            with self.assertRaises(HTTPException) as forged:
                principal_from_request(request_for("/api/auth/me", [(b"cookie", b"dssAccessToken=not-a-jwt")]))
        self.assertEqual(missing.exception.status_code, 401)
        self.assertEqual(expired_error.exception.status_code, 401)
        self.assertEqual(forged.exception.status_code, 401)

    def test_service_actor_requires_private_token_and_cannot_supply_a_role(self) -> None:
        headers = [
            (b"x-gis-service-token", b"s" * 64),
            (b"x-gis-actor-user", b"b" * 24),
            (b"x-gis-actor-role", b"admin"),
        ]
        with patch.dict("os.environ", {"GIS_SERVICE_TOKEN": "s" * 64}):
            principal = principal_from_request(request_for("/api/objective-comparison-publications/id", headers))
            self.assertEqual(principal.role, "service")
            with self.assertRaises(HTTPException):
                principal_from_request(request_for("/api/objective-comparison-publications/id", [
                    (b"x-gis-service-token", b"x" * 64), (b"x-gis-actor-user", b"b" * 24),
                ]))

    async def test_project_and_secondary_resources_require_ownership(self) -> None:
        project_id = "68b8d219-2858-4ed7-a1a8-c020874d4389"
        owner = Principal("owner", "user")
        other = Principal("other", "user")
        administrator = Principal("administrator", "admin")
        cursor = SimpleNamespace(fetchone=AsyncMock(return_value={"owner_user_id": owner.user_id}))

        @asynccontextmanager
        async def fake_connection():
            yield SimpleNamespace(execute=AsyncMock(return_value=cursor))

        with patch("app.auth.api_connection", new=fake_connection):
            for path in [
                f"/api/projects/{project_id}",
                f"/api/projects/{project_id}/geometries/saved/analyses/stored/terrain-model",
                f"/api/projects/{project_id}/objective-comparison/publications",
            ]:
                request = request_for(path)
                await authorize_project(request, owner)
                for unauthorized in (other, administrator):
                    with self.assertRaises(HTTPException) as denied:
                        await authorize_project(request, unauthorized)
                    self.assertEqual(denied.exception.status_code, 404)
            cursor.fetchone.return_value = {"owner_user_id": None}
            legacy = request_for(f"/api/projects/{project_id}")
            await authorize_project(legacy, administrator)
            with self.assertRaises(HTTPException):
                await authorize_project(legacy, owner)

    async def test_transient_analysis_requires_its_user_and_project(self) -> None:
        from app.main import analysis_id_for, get_user_analysis_job

        analysis_id = "0123456789abcdef"
        project_id = "68b8d219-2858-4ed7-a1a8-c020874d4389"
        request = request_for(f"/api/analysis/jobs/{analysis_id}")
        request.state.principal = Principal("owner", "user")
        geometry = {"type": "Polygon", "coordinates": []}
        self.assertNotEqual(
            analysis_id_for("Area", geometry, "user:owner", project_id),
            analysis_id_for("Area", geometry, "user:other", project_id),
        )
        job = SimpleNamespace(access_scope="user:other", project_id=project_id)
        with (
            patch("app.main.get_analysis_job_or_404", return_value=job),
            patch("app.main.assert_project_access", new_callable=AsyncMock) as assert_access,
        ):
            with self.assertRaises(HTTPException) as denied:
                await get_user_analysis_job(request, analysis_id)
            self.assertEqual(denied.exception.status_code, 404)
            assert_access.assert_not_awaited()
            job.access_scope = "user:owner"
            self.assertIs(await get_user_analysis_job(request, analysis_id), job)
            assert_access.assert_awaited_once()

    async def test_api_requires_identity_but_health_is_not_handled_here(self) -> None:
        with patch.dict("os.environ", {"DSS_JWT_SECRET": "unit-test-secret", "GIS_FRONTEND_ORIGIN": "http://localhost:5177"}):
            response = await shared_auth_middleware(request_for("/api/objective-criteria"), lambda _request: None)
            self.assertEqual(response.status_code, 401)
            forbidden_origin = await shared_auth_middleware(
                request_for("/api/projects", [(b"origin", b"http://localhost:9999")], method="POST"),
                lambda _request: None,
            )
            self.assertEqual(forbidden_origin.status_code, 403)
            called = False

            async def downstream(_request):
                nonlocal called
                called = True
                return Response(status_code=200)

            response = await shared_auth_middleware(request_for("/api/health"), downstream)
            self.assertEqual(response.status_code, 200)
            self.assertTrue(called)


if __name__ == "__main__":
    unittest.main()
