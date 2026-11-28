"""Initial project and spatial geometry schema.

Revision ID: 0001_projects_geometries
Revises:
Create Date: 2026-11-28
"""

from __future__ import annotations

from alembic import op


revision = "0001_projects_geometries"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Extensions are provisioned by the PostGIS image and must stay in place.
    op.execute("""
        DO $migration$
        BEGIN
            IF NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'postgis'
            ) THEN
                RAISE EXCEPTION 'PostGIS must be installed before GIS migrations';
            END IF;
        END
        $migration$
    """)
    op.execute("CREATE SCHEMA gis")
    op.execute("REVOKE ALL ON SCHEMA gis FROM PUBLIC")
    op.execute("GRANT USAGE ON SCHEMA gis TO cretevalleygis_app")

    op.execute("""
        CREATE FUNCTION gis.has_only_finite_wgs84_coordinates(candidate public.geometry)
        RETURNS boolean
        LANGUAGE sql
        IMMUTABLE
        STRICT
        PARALLEL SAFE
        SET search_path = pg_catalog, public
        AS $function$
            SELECT COALESCE(
                pg_catalog.bool_and(
                    public.ST_X(dumped.geom) >= -180.0
                    AND public.ST_X(dumped.geom) <= 180.0
                    AND public.ST_Y(dumped.geom) >= -90.0
                    AND public.ST_Y(dumped.geom) <= 90.0
                ),
                false
            )
            FROM public.ST_DumpPoints(candidate) AS dumped
        $function$
    """)
    op.execute("""
        REVOKE ALL ON FUNCTION gis.has_only_finite_wgs84_coordinates(public.geometry) FROM PUBLIC
    """)
    op.execute("""
        GRANT EXECUTE ON FUNCTION gis.has_only_finite_wgs84_coordinates(public.geometry)
        TO cretevalleygis_app
    """)

    op.execute("""
        CREATE FUNCTION gis.touch_project_updated_at()
        RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog
        AS $function$
        BEGIN
            NEW.updated_at := pg_catalog.clock_timestamp();
            RETURN NEW;
        END
        $function$
    """)
    op.execute("""
        CREATE FUNCTION gis.manage_geometry_revision()
        RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, public
        AS $function$
        BEGIN
            IF TG_OP = 'INSERT' THEN
                NEW.geometry_revision := 1;
            ELSIF public.ST_AsEWKB(OLD.geometry) IS DISTINCT FROM public.ST_AsEWKB(NEW.geometry) THEN
                NEW.geometry_revision := OLD.geometry_revision + 1;
            ELSE
                NEW.geometry_revision := OLD.geometry_revision;
            END IF;

            NEW.updated_at := pg_catalog.clock_timestamp();
            RETURN NEW;
        END
        $function$
    """)

    op.execute("""
        CREATE TABLE gis.projects (
            id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
            name character varying(120) NOT NULL,
            description character varying(2000),
            created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_projects PRIMARY KEY (id),
            CONSTRAINT ck_projects_name_nonblank CHECK (pg_catalog.btrim(name) <> '')
        )
    """)
    op.execute("""
        CREATE TABLE gis.geometries (
            id uuid NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
            project_id uuid NOT NULL,
            name character varying(120) NOT NULL,
            geometry public.geometry(Geometry, 4326) NOT NULL,
            geometry_revision integer NOT NULL DEFAULT 1,
            created_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            updated_at timestamp with time zone NOT NULL DEFAULT pg_catalog.transaction_timestamp(),
            CONSTRAINT pk_geometries PRIMARY KEY (id),
            CONSTRAINT fk_geometries_projects_project_id
                FOREIGN KEY (project_id) REFERENCES gis.projects(id)
                ON UPDATE RESTRICT ON DELETE RESTRICT,
            CONSTRAINT ck_geometries_name_nonblank CHECK (pg_catalog.btrim(name) <> ''),
            CONSTRAINT ck_geometries_revision_positive CHECK (geometry_revision >= 1),
            CONSTRAINT ck_geometries_srid_wgs84 CHECK (public.ST_SRID(geometry) = 4326),
            CONSTRAINT ck_geometries_nonempty CHECK (NOT public.ST_IsEmpty(geometry)),
            CONSTRAINT ck_geometries_allowed_type CHECK (
                public.GeometryType(geometry) IN ('POINT', 'LINESTRING', 'POLYGON', 'MULTIPOLYGON')
            ),
            CONSTRAINT ck_geometries_2d CHECK (public.ST_NDims(geometry) = 2),
            CONSTRAINT ck_geometries_valid CHECK (public.ST_IsValid(geometry)),
            CONSTRAINT ck_geometries_wgs84_domain CHECK (
                gis.has_only_finite_wgs84_coordinates(geometry)
            )
        )
    """)

    op.execute("""
        CREATE TRIGGER trg_projects_updated_at
        BEFORE UPDATE ON gis.projects
        FOR EACH ROW EXECUTE FUNCTION gis.touch_project_updated_at()
    """)
    op.execute("""
        CREATE TRIGGER trg_geometries_revision_and_updated_at
        BEFORE INSERT OR UPDATE ON gis.geometries
        FOR EACH ROW EXECUTE FUNCTION gis.manage_geometry_revision()
    """)
    op.execute("CREATE INDEX ix_geometries_project_id ON gis.geometries (project_id)")
    op.execute("""
        CREATE INDEX ix_geometries_geometry ON gis.geometries USING GIST (geometry)
    """)

    # DML only: no table ownership, schema CREATE, TRUNCATE, or DDL permissions.
    op.execute("REVOKE ALL ON ALL TABLES IN SCHEMA gis FROM PUBLIC, cretevalleygis_app")
    op.execute("GRANT SELECT, DELETE ON gis.projects TO cretevalleygis_app")
    op.execute("GRANT INSERT (name, description) ON gis.projects TO cretevalleygis_app")
    op.execute("GRANT UPDATE (name, description) ON gis.projects TO cretevalleygis_app")
    op.execute("GRANT SELECT, DELETE ON gis.geometries TO cretevalleygis_app")
    op.execute("""
        GRANT INSERT (project_id, name, geometry) ON gis.geometries TO cretevalleygis_app
    """)
    op.execute("GRANT UPDATE (name, geometry) ON gis.geometries TO cretevalleygis_app")

    # Alembic creates this table before applying the first revision in public.
    op.execute("REVOKE ALL ON TABLE public.alembic_version FROM PUBLIC, cretevalleygis_app")


def downgrade() -> None:
    # This downgrade is deliberately explicit and intended for controlled test DBs.
    op.execute("REVOKE ALL ON SCHEMA gis FROM cretevalleygis_app")
    op.execute("DROP TABLE gis.geometries")
    op.execute("DROP TABLE gis.projects")
    op.execute("DROP FUNCTION gis.manage_geometry_revision()")
    op.execute("DROP FUNCTION gis.touch_project_updated_at()")
    op.execute("DROP FUNCTION gis.has_only_finite_wgs84_coordinates(public.geometry)")
    op.execute("DROP SCHEMA gis")
