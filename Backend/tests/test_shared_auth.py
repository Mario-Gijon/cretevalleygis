from __future__ import annotations

from contextlib import asynccontextmanager
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import jwt
from fastapi import HTTPException
from fastapi.responses import Response
from starlette.requests import Request

from app.auth import (
    Principal,
    authorize_project,
    clear_dss_user_auth_cache,
    principal_from_request,
    shared_auth_middleware,
    verified_dss_session,
    verified_dss_user,
)

TEST_SESSION_ID = "c" * 24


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
    def test_valid_cookie_uses_signed_dss_subject_role_and_session(self) -> None:
        secret = "local-test-key" * 4
        token = jwt.encode({"uid": "a" * 24, "role": "admin", "sid": TEST_SESSION_ID, "av": 0, "exp": 4_000_000_000}, secret, algorithm="HS256")
        request = request_for("/api/auth/me", [(b"cookie", f"dssAccessToken={token}".encode())])
        with patch.dict("os.environ", {"DSS_JWT_SECRET": secret}):
            principal = principal_from_request(request)
        self.assertEqual(principal.user_id, "a" * 24)
        self.assertEqual(principal.role, "admin")
        self.assertEqual(principal.source, "dss_cookie")
        self.assertEqual(principal.session_id, TEST_SESSION_ID)
        self.assertEqual(principal.auth_version, 0)

    def test_missing_tampered_and_expired_cookies_are_rejected(self) -> None:
        secret = "local-test-key" * 4
        with patch.dict("os.environ", {"DSS_JWT_SECRET": secret}):
            with self.assertRaises(HTTPException) as missing:
                principal_from_request(request_for("/api/auth/me"))
            expired = jwt.encode({"uid": "a" * 24, "role": "admin", "sid": TEST_SESSION_ID, "av": 0, "exp": 1}, secret, algorithm="HS256")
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

    async def test_cookie_role_is_replaced_by_current_dss_role(self) -> None:
        from unittest.mock import AsyncMock

        secret = "unit-test-secret"
        token = jwt.encode({"uid": "a" * 24, "role": "user", "sid": TEST_SESSION_ID, "av": 0, "exp": 4_000_000_000}, secret, algorithm="HS256")
        request = request_for("/api/auth/me", [(b"cookie", f"dssAccessToken={token}".encode())])
        observed = {}

        async def downstream(current):
            observed["principal"] = current.state.principal
            return Response(status_code=200)

        with (
            patch.dict("os.environ", {"DSS_JWT_SECRET": secret}),
            patch("app.auth.verified_dss_session", new=AsyncMock(return_value={"userId": "a" * 24, "sessionId": TEST_SESSION_ID, "authVersion": 0, "role": "admin"})),
        ):
            response = await shared_auth_middleware(request, downstream)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(observed["principal"], Principal("a" * 24, "admin", session_id=TEST_SESSION_ID, auth_version=0))

    async def test_inactive_account_and_dss_outage_fail_closed(self) -> None:
        from unittest.mock import AsyncMock

        secret = "unit-test-secret"
        token = jwt.encode({"uid": "a" * 24, "role": "admin", "sid": TEST_SESSION_ID, "av": 0, "exp": 4_000_000_000}, secret, algorithm="HS256")
        request = request_for("/api/auth/me", [(b"cookie", f"dssAccessToken={token}".encode())])
        downstream_called = False

        async def downstream(_current):
            nonlocal downstream_called
            downstream_called = True
            return Response(status_code=200)

        for error, expected in ((HTTPException(status_code=401), 401), (HTTPException(status_code=503), 503)):
            with (
                patch.dict("os.environ", {"DSS_JWT_SECRET": secret}),
                patch("app.auth.verified_dss_session", new=AsyncMock(side_effect=error)),
            ):
                response = await shared_auth_middleware(request, downstream)
            self.assertEqual(response.status_code, expected)
        self.assertFalse(downstream_called)

    async def test_session_verification_runs_for_each_request_so_revocation_is_immediate(self) -> None:
        with patch("app.auth._fetch_dss_session", side_effect=[
            {"userId": "a" * 24, "sessionId": TEST_SESSION_ID, "authVersion": 0, "role": "user"},
            HTTPException(status_code=401, detail="revoked"),
        ]) as fetch:
            first = await verified_dss_session("a" * 24, TEST_SESSION_ID, 0)
            self.assertEqual(first["sessionId"], TEST_SESSION_ID)
            with self.assertRaises(HTTPException) as revoked:
                await verified_dss_session("a" * 24, TEST_SESSION_ID, 0)
        self.assertEqual(revoked.exception.status_code, 401)
        self.assertEqual(fetch.call_count, 2)

    async def test_dss_role_cache_is_bounded_and_never_uses_stale_data_after_outage(self) -> None:
        now = {"value": 100.0}
        current_role = {"value": "user"}

        def fetch(_user_id):
            if current_role["value"] == "unavailable":
                raise HTTPException(status_code=503, detail="DSS unavailable")
            return {"userId": "a" * 24, "role": current_role["value"]}

        clear_dss_user_auth_cache()
        with (
            patch("app.auth.monotonic", side_effect=lambda: now["value"]),
            patch("app.auth._fetch_dss_user", side_effect=fetch) as mocked_fetch,
        ):
            self.assertEqual((await verified_dss_user("a" * 24))["role"], "user")
            current_role["value"] = "admin"
            now["value"] = 114.0
            self.assertEqual((await verified_dss_user("a" * 24))["role"], "user")
            self.assertEqual(mocked_fetch.call_count, 1)
            now["value"] = 116.0
            self.assertEqual((await verified_dss_user("a" * 24))["role"], "admin")
            self.assertEqual(mocked_fetch.call_count, 2)
            now["value"] = 132.0
            current_role["value"] = "unavailable"
            with self.assertRaises(HTTPException) as unavailable:
                await verified_dss_user("a" * 24)
            self.assertEqual(unavailable.exception.status_code, 503)
        clear_dss_user_auth_cache()
        now["value"] = 200.0
        current_role["value"] = "user"
        with (
            patch("app.auth.monotonic", side_effect=lambda: now["value"]),
            patch("app.auth._fetch_dss_user", side_effect=lambda user_id: {"userId": user_id, "role": "user"}),
            patch("app.auth.DSS_USER_AUTH_CACHE_MAX_ENTRIES", 2),
        ):
            await verified_dss_user("a" * 24)
            await verified_dss_user("b" * 24)
            await verified_dss_user("c" * 24)
            from app import auth as auth_module
            self.assertEqual(len(auth_module._DSS_USER_AUTH_CACHE), 2)
            self.assertNotIn("a" * 24, auth_module._DSS_USER_AUTH_CACHE)
        clear_dss_user_auth_cache()

    async def test_internal_service_token_is_limited_to_publication_routes(self) -> None:
        from unittest.mock import AsyncMock

        headers = [
            (b"x-gis-service-token", b"s" * 64),
            (b"x-gis-actor-user", b"b" * 24),
        ]
        downstream_called = False

        async def downstream(_current):
            nonlocal downstream_called
            downstream_called = True
            return Response(status_code=200)

        with (
            patch.dict("os.environ", {"GIS_SERVICE_TOKEN": "s" * 64}),
            patch("app.auth.verified_dss_user", new=AsyncMock(return_value={"userId": "b" * 24, "role": "user"})),
        ):
            allowed = await shared_auth_middleware(
                request_for("/api/issue-preparation/publications", headers, method="POST"), downstream
            )
            self.assertEqual(allowed.status_code, 200)
            preview = await shared_auth_middleware(
                request_for("/api/issue-preparation/preview", headers, method="POST"), downstream
            )
            self.assertEqual(preview.status_code, 200)
            publication = await shared_auth_middleware(
                request_for(
                    "/api/objective-comparison-publications/c7a39d4d-0f09-4e87-aac2-a67a1fd84625",
                    headers,
                ),
                downstream,
            )
            self.assertEqual(publication.status_code, 200)
            self.assertTrue(downstream_called)
            downstream_called = False
            denied = await shared_auth_middleware(
                request_for("/api/projects", headers, method="GET"), downstream
            )
        self.assertEqual(denied.status_code, 401)
        self.assertFalse(downstream_called)

    async def test_mutating_browser_requests_require_the_canonical_gis_origin(self) -> None:
        from unittest.mock import AsyncMock

        secret = "unit-test-secret"
        token = jwt.encode({"uid": "a" * 24, "role": "user", "sid": TEST_SESSION_ID, "av": 0, "exp": 4_000_000_000}, secret, algorithm="HS256")
        cookie = (b"cookie", f"dssAccessToken={token}".encode())
        called = []

        async def downstream(_current):
            called.append(True)
            return Response(status_code=200)

        with (
            patch.dict("os.environ", {"DSS_JWT_SECRET": secret, "GIS_FRONTEND_ORIGIN": "http://localhost:5177"}),
            patch("app.auth.verified_dss_session", new=AsyncMock(return_value={"userId": "a" * 24, "sessionId": TEST_SESSION_ID, "authVersion": 0, "role": "user"})),
        ):
            allowed = await shared_auth_middleware(
                request_for("/api/projects", [cookie, (b"origin", b"http://localhost:5177")], method="POST"),
                downstream,
            )
            no_origin = await shared_auth_middleware(
                request_for("/api/projects", [cookie], method="POST"), downstream
            )
            alternate_host = await shared_auth_middleware(
                request_for("/api/projects", [cookie, (b"origin", b"http://127.0.0.1:5177")], method="POST"),
                downstream,
            )
        self.assertEqual(allowed.status_code, 200)
        self.assertEqual(no_origin.status_code, 403)
        self.assertEqual(alternate_host.status_code, 403)
        self.assertEqual(called, [True])


if __name__ == "__main__":
    unittest.main()
