"""Append-only snapshots of saved objective comparisons.

Revision ID: 0004_obj_compare_pubs
Revises: 0003_objective_comparisons
"""

from alembic import op


revision = "0004_obj_compare_pubs"
down_revision = "0003_objective_comparisons"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE gis.objective_comparison_publications (
            id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
            source_project_id uuid NOT NULL,
            source_comparison_id uuid NOT NULL,
            source_comparison_version integer NOT NULL,
            content_fingerprint character(64) NOT NULL,
            publication_payload jsonb NOT NULL,
            created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_objective_comparison_publications PRIMARY KEY (id),
            CONSTRAINT ck_objective_comparison_publications_version_positive
                CHECK (source_comparison_version >= 1),
            CONSTRAINT ck_objective_comparison_publications_fingerprint
                CHECK (content_fingerprint ~ '^[0-9a-f]{64}$'),
            CONSTRAINT ck_objective_comparison_publications_payload_object
                CHECK (pg_catalog.jsonb_typeof(publication_payload) = 'object')
        )
    """)
    # These deliberately are snapshot identifiers, not foreign keys: a
    # publication remains independently readable when its editable source is removed.
    op.execute("CREATE INDEX ix_objective_comparison_publications_source_created "
               "ON gis.objective_comparison_publications (source_project_id, created_at DESC, id DESC)")
    op.execute("REVOKE ALL ON gis.objective_comparison_publications FROM PUBLIC, cretevalleygis_app")
    op.execute("GRANT SELECT, INSERT ON gis.objective_comparison_publications TO cretevalleygis_app")


def downgrade() -> None:
    op.execute("REVOKE ALL ON gis.objective_comparison_publications FROM PUBLIC, cretevalleygis_app")
    op.execute("DROP TABLE gis.objective_comparison_publications")
