"""Short-lived, optional PostgreSQL/PostGIS connectivity check for the API."""

from __future__ import annotations

from dataclasses import dataclass
import os

import psycopg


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


async def check_database() -> DatabaseHealth:
    """Authenticate as the runtime role and call PostGIS without blocking ASGI."""
    try:
        settings = _connection_settings()
        expected_database = str(settings["dbname"])
        expected_user = str(settings["user"])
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
    except (psycopg.Error, OSError, ValueError):
        # The public endpoint reports only availability, never driver errors or
        # connection settings. Database outage does not prevent API startup.
        return DatabaseHealth(False, False)
