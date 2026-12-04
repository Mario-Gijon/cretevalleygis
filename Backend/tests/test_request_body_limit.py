"""Checks the persistence route body cap before JSON parsing."""

from __future__ import annotations

import unittest

from app.main import ApiRequestBodyLimit


class RequestBodyLimitTests(unittest.IsolatedAsyncioTestCase):
    async def test_rejects_declared_oversized_body_without_calling_route(self) -> None:
        called = False
        sent = []

        async def app(scope, receive, send):
            nonlocal called
            called = True

        async def receive():
            raise AssertionError("header-rejected requests must not be buffered")

        async def send(message):
            sent.append(message)

        middleware = ApiRequestBodyLimit(app, maximum_bytes=4)
        await middleware(
            {"type": "http", "path": "/api/projects", "method": "POST", "headers": [(b"content-length", b"5")]},
            receive,
            send,
        )
        self.assertFalse(called)
        self.assertEqual(sent[0]["status"], 413)

    async def test_rejects_chunked_body_as_soon_as_limit_is_exceeded(self) -> None:
        called = False
        sent = []
        messages = iter((
            {"type": "http.request", "body": b"123", "more_body": True},
            {"type": "http.request", "body": b"45", "more_body": False},
        ))

        async def app(scope, receive, send):
            nonlocal called
            called = True

        async def receive():
            return next(messages)

        async def send(message):
            sent.append(message)

        middleware = ApiRequestBodyLimit(app, maximum_bytes=4)
        await middleware(
            {"type": "http", "path": "/api/projects/abc/geometries", "method": "POST", "headers": []},
            receive,
            send,
        )
        self.assertFalse(called)
        self.assertEqual(sent[0]["status"], 413)

    async def test_rejects_oversized_geometry_operation_before_route(self) -> None:
        called = False
        sent = []

        async def app(scope, receive, send):
            nonlocal called
            called = True

        async def receive():
            return {"type": "http.request", "body": b"12", "more_body": False}

        async def send(message):
            sent.append(message)

        middleware = ApiRequestBodyLimit(app, maximum_bytes=1)
        await middleware(
            {"type": "http", "path": "/api/geometry/overlay/multiple", "method": "POST", "headers": []},
            receive,
            send,
        )
        self.assertFalse(called)
        self.assertEqual(sent[0]["status"], 413)

    async def test_rejects_oversized_simplification_before_route(self) -> None:
        called = False
        sent = []

        async def app(scope, receive, send):
            nonlocal called
            called = True

        async def receive():
            return {"type": "http.request", "body": b"12", "more_body": False}

        async def send(message):
            sent.append(message)

        middleware = ApiRequestBodyLimit(app, maximum_bytes=1)
        await middleware(
            {"type": "http", "path": "/api/geometry/simplify", "method": "POST", "headers": []},
            receive,
            send,
        )
        self.assertFalse(called)
        self.assertEqual(sent[0]["status"], 413)

    async def test_rejects_oversized_split_before_route(self) -> None:
        called = False
        sent = []

        async def app(scope, receive, send):
            nonlocal called
            called = True

        async def receive():
            return {"type": "http.request", "body": b"12", "more_body": False}

        async def send(message):
            sent.append(message)

        middleware = ApiRequestBodyLimit(app, maximum_bytes=1)
        await middleware(
            {"type": "http", "path": "/api/geometry/split", "method": "POST", "headers": []},
            receive,
            send,
        )
        self.assertFalse(called)
        self.assertEqual(sent[0]["status"], 413)

    async def test_does_not_limit_get_or_non_api_qgis_requests(self) -> None:
        calls = []

        async def app(scope, receive, send):
            calls.append(scope["path"])

        async def receive():
            return {"type": "http.request", "body": b"large enough", "more_body": False}

        async def send(_message):
            return None

        middleware = ApiRequestBodyLimit(app, maximum_bytes=1)
        for path, method in (("/api/terrain/jobs/id", "GET"), ("/ogc/world", "POST")):
            await middleware(
                {"type": "http", "path": path, "method": method, "headers": []},
                receive,
                send,
            )
        self.assertEqual(calls, ["/api/terrain/jobs/id", "/ogc/world"])


if __name__ == "__main__":
    unittest.main()
