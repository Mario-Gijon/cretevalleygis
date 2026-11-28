"""Alembic runtime: migrations use a separate administrator connection."""

from __future__ import annotations

from logging.config import fileConfig
import os

from alembic import context
from sqlalchemy import create_engine, pool
from sqlalchemy.engine import URL


config = context.config
if config.config_file_name is not None:
    fileConfig(config.config_file_name)


def database_url() -> URL:
    """Build a URL from the migration-only environment without storing secrets."""
    password = os.environ.get("MIGRATIONS_DATABASE_PASSWORD")
    if not password:
        raise RuntimeError("MIGRATIONS_DATABASE_PASSWORD is required for migration commands")

    return URL.create(
        "postgresql+psycopg",
        username=os.environ.get("MIGRATIONS_DATABASE_USER", "cretevalleygis_admin"),
        password=password,
        host=os.environ.get("MIGRATIONS_DATABASE_HOST", "postgis"),
        port=int(os.environ.get("MIGRATIONS_DATABASE_PORT", "5432")),
        database=os.environ.get("MIGRATIONS_DATABASE_NAME", "cretevalleygis"),
    )


def run_migrations_offline() -> None:
    """Emit SQL without connecting; hide the password in the output URL."""
    context.configure(
        url=database_url().render_as_string(hide_password=True),
        target_metadata=None,
        literal_binds=True,
        dialect_opts={"paramstyle": "named"},
        version_table_schema="public",
        transactional_ddl=True,
    )
    with context.begin_transaction():
        context.run_migrations()


def run_migrations_online() -> None:
    engine = create_engine(
        database_url(),
        poolclass=pool.NullPool,
        connect_args={
            "options": "-csearch_path=pg_catalog,public -clock_timeout=5s -cstatement_timeout=60000",
            "application_name": "cretevalleygis-schema-migrations",
        },
    )
    try:
        with engine.connect() as connection:
            context.configure(
                connection=connection,
                target_metadata=None,
                compare_type=True,
                version_table_schema="public",
                transactional_ddl=True,
                transaction_per_migration=True,
            )
            with context.begin_transaction():
                context.run_migrations()
    finally:
        engine.dispose()


if context.is_offline_mode():
    run_migrations_offline()
else:
    run_migrations_online()
