"""Short-lived PostgreSQL connections for health checks and REST persistence."""

from __future__ import annotations

from dataclasses import dataclass
from contextlib import asynccontextmanager
import asyncio
import os
from collections.abc import AsyncIterator

import psycopg
from psycopg.rows import dict_row


class DatabaseUnavailable(Exception):
    """The optional persistence database cannot serve an API request."""


_API_CONNECTION_LIMIT = 8
_connection_slots = asyncio.Semaphore(_API_CONNECTION_LIMIT)


@dataclass(frozen=True)
class DatabaseHealth:
    postgresql_available: bool
    postgis_available: bool


def _connection_settings() -> dict[str, str | int]:
    return {
        "host": os.environ.get("DATABASE_HOST", "postgis"),
        "port": int(os.environ.get("DATABASE_PORT", "5432")),
        "dbname": os.environ.get("DATABASE_NAME", "cretevalleygis"),
        "user": os.environ.get("DATABASE_USER", "cretevalleygis_app"),
        "password": os.environ.get("DATABASE_PASSWORD", ""),
        "connect_timeout": 3,
        "options": "-c statement_timeout=3000",
        "application_name": "cretevalleygis-backend-health",
    }


@asynccontextmanager
async def api_connection() -> AsyncIterator[psycopg.AsyncConnection]:
    """Open one bounded connection as the unprivileged application role."""
    acquired = False
    connection: psycopg.AsyncConnection | None = None
    try:
        try:
            await asyncio.wait_for(_connection_slots.acquire(), timeout=1.5)
            acquired = True
        except TimeoutError as error:
            raise DatabaseUnavailable from error

        settings = _connection_settings()
        password = str(settings["password"])
        if not password:
            raise DatabaseUnavailable

        # Never accept a configurable administrative role for REST operations.
        settings["user"] = "cretevalleygis_app"
        settings["options"] = (
            "-c statement_timeout=5000 -c lock_timeout=2000 "
            "-c idle_in_transaction_session_timeout=10000 "
            "-c search_path=pg_catalog,public"
        )
        settings["application_name"] = "cretevalleygis-rest"
        try:
            connection = await psycopg.AsyncConnection.connect(
                **settings,
                row_factory=dict_row,
            )
        except (psycopg.Error, OSError, ValueError, TimeoutError) as error:
            raise DatabaseUnavailable from error

        yield connection
    finally:
        if connection is not None:
            try:
                if not connection.closed:
                    await connection.rollback()
            except psycopg.Error:
                pass
            finally:
                try:
                    if not connection.closed:
                        await connection.close()
                except psycopg.Error:
                    # Closing is best-effort during an already-failed connection.
                    pass
        if acquired:
            _connection_slots.release()


async def check_database() -> DatabaseHealth:
    """Authenticate as the runtime role and call PostGIS without blocking ASGI."""
    acquired = False
    connection: psycopg.AsyncConnection | None = None
    try:
        await asyncio.wait_for(_connection_slots.acquire(), timeout=1.5)
        acquired = True
        settings = _connection_settings()
        expected_database = str(settings["dbname"])
        expected_user = "cretevalleygis_app"
        settings["user"] = expected_user
        settings["options"] = "-c statement_timeout=3000 -c search_path=pg_catalog,public"
        settings["application_name"] = "cretevalleygis-backend-health"
        if not settings["password"]:
            return DatabaseHealth(False, False)

        connection = await psycopg.AsyncConnection.connect(**settings, autocommit=True)
        try:
            identity = await connection.execute("SELECT current_database(), current_user")
            database_name, role_name = await identity.fetchone()
            if database_name != expected_database or role_name != expected_user:
                return DatabaseHealth(False, False)

            try:
                postgis = await connection.execute("SELECT PostGIS_Full_Version()")
                available = bool((await postgis.fetchone())[0])
            except psycopg.Error:
                available = False
            return DatabaseHealth(True, available)
        finally:
            await connection.close()
    except (psycopg.Error, OSError, ValueError, TimeoutError):
        # The public endpoint reports only availability, never driver errors or
        # connection settings. Database outage does not prevent API startup.
        return DatabaseHealth(False, False)
    finally:
        if connection is not None and not connection.closed:
            try:
                await connection.close()
            except psycopg.Error:
                pass
        if acquired:
            _connection_slots.release()
