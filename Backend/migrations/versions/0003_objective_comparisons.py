"""Mutable, versioned objective comparison workspaces.

Revision ID: 0003_objective_comparisons
Revises: 0002_geometry_analyses
"""

from alembic import op


revision = "0003_objective_comparisons"
down_revision = "0002_geometry_analyses"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE gis.objective_comparisons (
            id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
            project_id uuid NOT NULL,
            catalog_version character varying(80) NOT NULL,
            comparison_payload jsonb NOT NULL,
            content_fingerprint character(64) NOT NULL,
            version integer NOT NULL DEFAULT 1,
            created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_objective_comparisons PRIMARY KEY (id),
            CONSTRAINT uq_objective_comparisons_project UNIQUE (project_id),
            CONSTRAINT fk_objective_comparisons_project_id
                FOREIGN KEY (project_id) REFERENCES gis.projects(id)
                ON UPDATE RESTRICT ON DELETE CASCADE,
            CONSTRAINT ck_objective_comparisons_catalog_nonblank CHECK (pg_catalog.btrim(catalog_version) <> ''),
            CONSTRAINT ck_objective_comparisons_payload_object CHECK (pg_catalog.jsonb_typeof(comparison_payload) = 'object'),
            CONSTRAINT ck_objective_comparisons_fingerprint CHECK (content_fingerprint ~ '^[0-9a-f]{64}$'),
            CONSTRAINT ck_objective_comparisons_version_positive CHECK (version >= 1)
        )
    """)
    # A JSONB snapshot keeps the ordered selection and provenance-rich matrix
    # together atomically. Geometry and analysis source records remain canonical
    # in their own tables and are referenced by UUID/revision, never copied here.
    op.execute("REVOKE ALL ON gis.objective_comparisons FROM PUBLIC, cretevalleygis_app")
    op.execute("GRANT SELECT, INSERT, UPDATE ON gis.objective_comparisons TO cretevalleygis_app")


def downgrade() -> None:
    op.execute("REVOKE ALL ON gis.objective_comparisons FROM PUBLIC, cretevalleygis_app")
    op.execute("DROP TABLE gis.objective_comparisons")
