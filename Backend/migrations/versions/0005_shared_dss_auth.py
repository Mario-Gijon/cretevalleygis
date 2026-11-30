"""Add nullable DSS ownership and explicit publication readers.

Revision ID: 0005_shared_dss_auth
Revises: 0004_obj_compare_pubs
"""

from alembic import op

revision = "0005_shared_dss_auth"
down_revision = "0004_obj_compare_pubs"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Existing rows intentionally remain NULL; no legacy data is claimed for a user.
    op.execute("ALTER TABLE gis.projects ADD COLUMN owner_user_id character varying(64)")
    op.execute("CREATE INDEX ix_projects_owner_user_id ON gis.projects (owner_user_id, created_at, id)")
    op.execute("GRANT INSERT (name, description, owner_user_id) ON gis.projects TO cretevalleygis_app")

    # Immutable legacy publications also remain unassigned unless a future
    # explicit administrator process establishes their owner.
    op.execute("ALTER TABLE gis.objective_comparison_publications ADD COLUMN owner_user_id character varying(64)")
    op.execute("""
        CREATE TABLE gis.objective_comparison_publication_readers (
            publication_id uuid NOT NULL,
            user_id character varying(64) NOT NULL,
            granted_by_user_id character varying(64) NOT NULL,
            created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_objective_comparison_publication_readers PRIMARY KEY (publication_id, user_id),
            CONSTRAINT fk_publication_readers_publication FOREIGN KEY (publication_id)
                REFERENCES gis.objective_comparison_publications(id) ON DELETE CASCADE,
            CONSTRAINT ck_publication_readers_user_id CHECK (pg_catalog.btrim(user_id) <> ''),
            CONSTRAINT ck_publication_readers_granted_by CHECK (pg_catalog.btrim(granted_by_user_id) <> '')
        )
    """)
    op.execute("REVOKE ALL ON gis.objective_comparison_publication_readers FROM PUBLIC, cretevalleygis_app")
    op.execute("GRANT SELECT, INSERT, DELETE ON gis.objective_comparison_publication_readers TO cretevalleygis_app")


def downgrade() -> None:
    op.execute("REVOKE ALL ON gis.objective_comparison_publication_readers FROM PUBLIC, cretevalleygis_app")
    op.execute("DROP TABLE gis.objective_comparison_publication_readers")
    op.execute("ALTER TABLE gis.objective_comparison_publications DROP COLUMN owner_user_id")
    op.execute("DROP INDEX ix_projects_owner_user_id")
    op.execute("ALTER TABLE gis.projects DROP COLUMN owner_user_id")
