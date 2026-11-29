"""Persist immutable terrain analysis results against geometry revisions.

Revision ID: 0002_geometry_analyses
Revises: 0001_projects_geometries
Create Date: 2026-11-29
"""

from __future__ import annotations

from alembic import op


revision = "0002_geometry_analyses"
down_revision = "0001_projects_geometries"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE gis.geometry_analyses (
            id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
            geometry_id uuid NOT NULL,
            geometry_revision integer NOT NULL,
            analysis_type character varying(48) NOT NULL DEFAULT 'terrain_zonal',
            analysis_job_id character varying(16) NOT NULL,
            area_name_snapshot character varying(120) NOT NULL,
            geometry_snapshot jsonb NOT NULL,
            geometry_fingerprint character(64) NOT NULL,
            analysis_schema_version character varying(100) NOT NULL,
            analysis_algorithm_version character varying(160) NOT NULL,
            source character varying(160) NOT NULL,
            resolution_m double precision NOT NULL,
            horizontal_crs character varying(80) NOT NULL,
            data_status character varying(24) NOT NULL,
            result_payload jsonb NOT NULL,
            provenance jsonb NOT NULL,
            result_fingerprint character(64) NOT NULL,
            calculated_at timestamp with time zone NOT NULL,
            created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_geometry_analyses PRIMARY KEY (id),
            CONSTRAINT fk_geometry_analyses_geometry_id
                FOREIGN KEY (geometry_id) REFERENCES gis.geometries(id)
                ON UPDATE RESTRICT ON DELETE CASCADE,
            CONSTRAINT ck_geometry_analyses_revision_positive CHECK (geometry_revision >= 1),
            CONSTRAINT ck_geometry_analyses_type CHECK (analysis_type = 'terrain_zonal'),
            CONSTRAINT ck_geometry_analyses_job_id CHECK (analysis_job_id ~ '^[0-9a-f]{16}$'),
            CONSTRAINT ck_geometry_analyses_geometry_fingerprint CHECK (geometry_fingerprint ~ '^[0-9a-f]{64}$'),
            CONSTRAINT ck_geometry_analyses_result_fingerprint CHECK (result_fingerprint ~ '^[0-9a-f]{64}$'),
            CONSTRAINT ck_geometry_analyses_source_nonblank CHECK (pg_catalog.btrim(source) <> ''),
            CONSTRAINT ck_geometry_analyses_resolution_positive CHECK (
                resolution_m > 0 AND resolution_m < 'Infinity'::double precision
            ),
            CONSTRAINT ck_geometry_analyses_data_status CHECK (
                data_status IN ('available', 'partial_data', 'no_valid_data')
            ),
            CONSTRAINT ck_geometry_analyses_snapshot_type CHECK (
                COALESCE(geometry_snapshot ->> 'type' IN ('Polygon', 'MultiPolygon'), false)
                AND geometry_snapshot ? 'coordinates'
            ),
            CONSTRAINT ck_geometry_analyses_result_object CHECK (pg_catalog.jsonb_typeof(result_payload) = 'object'),
            CONSTRAINT ck_geometry_analyses_provenance_object CHECK (pg_catalog.jsonb_typeof(provenance) = 'object')
        )
    """)
    op.execute("""
        CREATE UNIQUE INDEX uq_geometry_analyses_content
        ON gis.geometry_analyses (geometry_id, geometry_revision, analysis_type, result_fingerprint)
    """)
    op.execute("""
        CREATE INDEX ix_geometry_analyses_history
        ON gis.geometry_analyses (geometry_id, geometry_revision, analysis_type, calculated_at DESC, created_at DESC, id DESC)
    """)

    # Confirmed analysis records are append-only for the runtime role. Geometry
    # deletion cascades only these working analyses; future DSS publications
    # must hold their own independent snapshots.
    op.execute("REVOKE ALL ON gis.geometry_analyses FROM PUBLIC, cretevalleygis_app")
    op.execute("GRANT SELECT, INSERT ON gis.geometry_analyses TO cretevalleygis_app")


def downgrade() -> None:
    op.execute("REVOKE ALL ON gis.geometry_analyses FROM PUBLIC, cretevalleygis_app")
    op.execute("DROP TABLE gis.geometry_analyses")
