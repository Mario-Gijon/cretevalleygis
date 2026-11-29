"""Focused checks for the optional PostgreSQL/PostGIS health connection."""

from __future__ import annotations

from unittest import IsolatedAsyncioTestCase
from unittest.mock import AsyncMock, patch

import psycopg

from app.database import DatabaseHealth, DatabaseUnavailable, api_connection, check_database


class _Cursor:
    def __init__(self, row: tuple[object, ...]):
        self.row = row

    async def fetchone(self) -> tuple[object, ...]:
        return self.row


class _Connection:
    def __init__(self, *, postgis_available: bool = True):
        self.postgis_available = postgis_available
        self.closed = False

    async def execute(self, query: str) -> _Cursor:
        if "current_database()" in query:
            return _Cursor(("cretevalleygis", "cretevalleygis_app"))
        if not self.postgis_available:
            raise psycopg.errors.UndefinedFunction("PostGIS_Full_Version is unavailable")
        return _Cursor(("POSTGIS=\"3.7.0\"",))

    async def close(self) -> None:
        self.closed = True


class DatabaseHealthTests(IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.env = patch.dict("os.environ", {
            "DATABASE_HOST": "postgis",
            "DATABASE_PORT": "5432",
            "DATABASE_NAME": "cretevalleygis",
            "DATABASE_USER": "cretevalleygis_app",
            "DATABASE_PASSWORD": "test-password-not-a-real-secret",
        }, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)

    async def test_connects_with_runtime_role_and_checks_postgis(self) -> None:
        connection = _Connection()
        connect = AsyncMock(return_value=connection)
        with patch("app.database.psycopg.AsyncConnection.connect", connect):
            result = await check_database()

        self.assertEqual(result, DatabaseHealth(True, True))
        self.assertTrue(connection.closed)
        self.assertEqual(connect.await_args.kwargs["user"], "cretevalleygis_app")
        self.assertEqual(connect.await_args.kwargs["connect_timeout"], 3)

    async def test_reports_database_available_when_postgis_function_is_missing(self) -> None:
        connection = _Connection(postgis_available=False)
        with patch("app.database.psycopg.AsyncConnection.connect", AsyncMock(return_value=connection)):
            result = await check_database()

        self.assertEqual(result, DatabaseHealth(True, False))
        self.assertTrue(connection.closed)

    async def test_hides_connection_failure_details(self) -> None:
        connect = AsyncMock(side_effect=psycopg.OperationalError("private connection detail"))
        with patch("app.database.psycopg.AsyncConnection.connect", connect):
            result = await check_database()

        self.assertEqual(result, DatabaseHealth(False, False))

    async def test_rest_connection_uses_application_role_and_hides_unavailability(self) -> None:
        connect = AsyncMock(side_effect=psycopg.OperationalError("private database address"))
        with patch("app.database.psycopg.AsyncConnection.connect", connect):
            with self.assertRaises(DatabaseUnavailable):
                async with api_connection():
                    self.fail("connection must not be yielded")
        self.assertEqual(connect.await_args.kwargs["user"], "cretevalleygis_app")
        self.assertIn("search_path=pg_catalog,public", connect.await_args.kwargs["options"])
