"""Persist immutable, geometry-revision-bound solar analysis snapshots.

Revision ID: 0006_geometry_solar_analyses
Revises: 0005_shared_dss_auth
"""

from __future__ import annotations

from alembic import op


revision = "0006_geometry_solar_analyses"
down_revision = "0005_shared_dss_auth"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE gis.geometry_solar_analyses (
            id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
            geometry_id uuid NOT NULL,
            geometry_revision integer NOT NULL,
            area_name_snapshot character varying(120) NOT NULL,
            geometry_crs character varying(16) NOT NULL,
            geometry_snapshot jsonb NOT NULL,
            geometry_fingerprint character(64) NOT NULL,
            product_id character varying(128) NOT NULL,
            source character varying(16) NOT NULL,
            plane character varying(32) NOT NULL,
            period character varying(24) NOT NULL,
            unit character varying(64) NOT NULL,
            grid_resolution_degrees double precision NOT NULL,
            persistence_schema_version character varying(40) NOT NULL,
            result_schema_version character varying(40) NOT NULL,
            algorithm_version character varying(64) NOT NULL,
            data_status character varying(24) NOT NULL,
            result_payload jsonb NOT NULL,
            execution_fingerprint_format character varying(40) NOT NULL,
            execution_fingerprint character(64) NOT NULL,
            content_fingerprint character(64) NOT NULL,
            calculated_at timestamp with time zone NOT NULL,
            saved_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_geometry_solar_analyses PRIMARY KEY (id),
            CONSTRAINT fk_geometry_solar_analyses_geometry_id
                FOREIGN KEY (geometry_id) REFERENCES gis.geometries(id)
                ON UPDATE RESTRICT ON DELETE CASCADE,
            CONSTRAINT ck_geometry_solar_analyses_revision_positive
                CHECK (geometry_revision >= 1),
            CONSTRAINT ck_geometry_solar_analyses_area_name_nonblank
                CHECK (pg_catalog.btrim(area_name_snapshot) <> ''),
            CONSTRAINT ck_geometry_solar_analyses_geometry_crs
                CHECK (geometry_crs = 'EPSG:4326'),
            CONSTRAINT ck_geometry_solar_analyses_geometry_fingerprint
                CHECK (geometry_fingerprint ~ '^[0-9a-f]{64}$'),
            CONSTRAINT ck_geometry_solar_analyses_geometry_snapshot
                CHECK (
                    pg_catalog.jsonb_typeof(geometry_snapshot) = 'object'
                    AND COALESCE(geometry_snapshot ->> 'type' IN ('Polygon', 'MultiPolygon'), false)
                    AND geometry_snapshot ? 'coordinates'
                ),
            CONSTRAINT ck_geometry_solar_analyses_product_nonblank
                CHECK (pg_catalog.btrim(product_id) <> ''),
            CONSTRAINT ck_geometry_solar_analyses_source
                CHECK (source IN ('ERA5', 'SARAH3')),
            CONSTRAINT ck_geometry_solar_analyses_plane
                CHECK (plane IN ('horizontal', 'optimal_surface_tilt')),
            CONSTRAINT ck_geometry_solar_analyses_period_nonblank
                CHECK (pg_catalog.btrim(period) <> ''),
            CONSTRAINT ck_geometry_solar_analyses_unit_nonblank
                CHECK (pg_catalog.btrim(unit) <> ''),
            CONSTRAINT ck_geometry_solar_analyses_resolution_degrees
                CHECK (
                    grid_resolution_degrees > 0
                    AND grid_resolution_degrees < 'Infinity'::double precision
                ),
            CONSTRAINT ck_geometry_solar_analyses_persistence_schema
                CHECK (persistence_schema_version = '1.0'),
            CONSTRAINT ck_geometry_solar_analyses_result_schema_nonblank
                CHECK (pg_catalog.btrim(result_schema_version) <> ''),
            CONSTRAINT ck_geometry_solar_analyses_algorithm_nonblank
                CHECK (pg_catalog.btrim(algorithm_version) <> ''),
            CONSTRAINT ck_geometry_solar_analyses_status
                CHECK (data_status IN ('available', 'partial_data', 'no_data')),
            CONSTRAINT ck_geometry_solar_analyses_result_payload
                CHECK (
                    pg_catalog.jsonb_typeof(result_payload) = 'object'
                    AND result_payload ->> 'schema_version' = result_schema_version
                    AND result_payload ->> 'algorithm_version' = algorithm_version
                    AND result_payload ->> 'status' = data_status
                    AND result_payload #>> '{product,id}' = product_id
                    AND result_payload #>> '{product,source}' = source
                    AND result_payload #>> '{product,plane}' = plane
                    AND result_payload #>> '{product,period}' = period
                    AND result_payload #>> '{product,unit}' = unit
                ),
            CONSTRAINT ck_geometry_solar_analyses_execution_fingerprint
                CHECK (execution_fingerprint ~ '^[0-9a-f]{64}$'),
            CONSTRAINT ck_geometry_solar_analyses_execution_fingerprint_format
                CHECK (execution_fingerprint_format = 'solar-execution-v1'),
            CONSTRAINT ck_geometry_solar_analyses_content_fingerprint
                CHECK (content_fingerprint ~ '^[0-9a-f]{64}$')
        )
    """)
    op.execute("""
        CREATE UNIQUE INDEX uq_geometry_solar_analyses_content
        ON gis.geometry_solar_analyses
            (geometry_id, geometry_revision, product_id, content_fingerprint)
    """)
    op.execute("""
        CREATE INDEX ix_geometry_solar_analyses_history
        ON gis.geometry_solar_analyses
            (geometry_id, geometry_revision, product_id, calculated_at DESC, saved_at DESC, id DESC)
    """)

    # Working solar snapshots follow the geometry lifecycle. DSS publications
    # remain independent snapshots under their existing publication tables.
    op.execute("REVOKE ALL ON gis.geometry_solar_analyses FROM PUBLIC, cretevalleygis_app")
    op.execute("GRANT SELECT, INSERT ON gis.geometry_solar_analyses TO cretevalleygis_app")


def downgrade() -> None:
    op.execute("REVOKE ALL ON gis.geometry_solar_analyses FROM PUBLIC, cretevalleygis_app")
    op.execute("DROP TABLE gis.geometry_solar_analyses")
