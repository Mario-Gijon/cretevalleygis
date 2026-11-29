"""PostGIS schema integration checks, run only against a disposable database.

Set SCHEMA_TEST_DATABASE to an isolated test database with PostGIS enabled.
Connections use the real runtime role and always roll back.
"""

from __future__ import annotations

import json
import os
import unittest
from uuid import uuid4

import psycopg
from psycopg.types.json import Jsonb


TEST_DATABASE = os.environ.get("SCHEMA_TEST_DATABASE")


@unittest.skipUnless(TEST_DATABASE, "set SCHEMA_TEST_DATABASE to a disposable PostGIS database")
class SpatialSchemaIntegrationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.connection = psycopg.connect(
            host=os.environ.get("DATABASE_HOST", "postgis"),
            port=int(os.environ.get("DATABASE_PORT", "5432")),
            dbname=TEST_DATABASE,
            user=os.environ.get("DATABASE_USER", "cretevalleygis_app"),
            password=os.environ.get("DATABASE_PASSWORD", ""),
            application_name="cretevalleygis-schema-tests",
        )
        self.addCleanup(self._rollback_and_close)

    def _rollback_and_close(self) -> None:
        self.connection.rollback()
        self.connection.close()

    def create_project(self, name: str = "Test project"):
        return self.connection.execute(
            "INSERT INTO gis.projects (name, description) VALUES (%s, %s) "
            "RETURNING id, created_at, updated_at",
            (name, "temporary test record"),
        ).fetchone()

    def insert_geometry(self, project_id, name: str, wkt: str, srid: int = 4326):
        return self.connection.execute(
            "INSERT INTO gis.geometries (project_id, name, geometry) "
            "VALUES (%s, %s, public.ST_GeomFromText(%s, %s)) "
            "RETURNING id, geometry_revision, created_at, updated_at",
            (project_id, name, wkt, srid),
        ).fetchone()

    def assert_insert_rejected(self, project_id, name: str, expression: str, parameters: tuple):
        with self.assertRaises(psycopg.Error):
            with self.connection.transaction():
                self.connection.execute(
                    "INSERT INTO gis.geometries (project_id, name, geometry) "
                    f"VALUES (%s, %s, {expression})",
                    (project_id, name, *parameters),
                )

    def test_supported_geometries_round_trip_with_uuid_srid_and_structure(self) -> None:
        project_id, created_at, updated_at = self.create_project()
        self.assertRegex(str(project_id), r"^[0-9a-f-]{36}$")
        self.assertLessEqual(created_at, updated_at)

        samples = [
            ("point", "POINT(-3.7038 40.4168)", "Point"),
            ("line", "LINESTRING(-3 40, -2 41, -1 42)", "LineString"),
            (
                "polygon with hole",
                "POLYGON((0 0,10 0,10 10,0 10,0 0),(2 2,2 4,4 4,4 2,2 2))",
                "Polygon",
            ),
            (
                "multi polygon with hole",
                "MULTIPOLYGON(((0 0,10 0,10 10,0 10,0 0),(2 2,2 4,4 4,4 2,2 2)),"
                "((20 20,30 20,30 30,20 30,20 20)))",
                "MultiPolygon",
            ),
        ]

        for name, wkt, expected_type in samples:
            with self.subTest(geometry=expected_type):
                geometry_id, revision, created_at, updated_at = self.insert_geometry(project_id, name, wkt)
                self.assertRegex(str(geometry_id), r"^[0-9a-f-]{36}$")
                self.assertEqual(revision, 1)
                self.assertLessEqual(created_at, updated_at)
                row = self.connection.execute(
                    "SELECT public.GeometryType(geometry), public.ST_SRID(geometry), "
                    "public.ST_NDims(geometry), public.ST_AsGeoJSON(geometry), "
                    "(SELECT count(*) FROM public.ST_Dump(geometry))::integer, "
                    "(SELECT COALESCE(sum(public.ST_NumInteriorRings((part).geom)), 0) "
                    " FROM public.ST_Dump(geometry) AS part) "
                    "FROM gis.geometries WHERE id = %s",
                    (geometry_id,),
                ).fetchone()
                self.assertEqual(row[:3], (expected_type.upper(), 4326, 2))
                geojson = json.loads(row[3])
                self.assertEqual(geojson["type"], expected_type)
                if expected_type == "Point":
                    self.assertEqual(geojson["coordinates"], [-3.7038, 40.4168])
                if expected_type == "LineString":
                    self.assertEqual(len(geojson["coordinates"]), 3)
                if expected_type == "Polygon":
                    self.assertEqual(len(geojson["coordinates"]), 2)
                    self.assertEqual(row[4:], (1, 1))
                if expected_type == "MultiPolygon":
                    self.assertEqual(len(geojson["coordinates"]), 2)
                    self.assertEqual(row[4:], (2, 1))

    def test_rejects_orphan_projects_and_invalid_geometry_inputs(self) -> None:
        project_id, _, _ = self.create_project()
        self.assert_insert_rejected(uuid4(), "orphan", "public.ST_GeomFromText(%s, 4326)", ("POINT(1 2)",))
        self.assert_insert_rejected(project_id, "empty", "public.ST_GeomFromText(%s, 4326)", ("POINT EMPTY",))
        self.assert_insert_rejected(
            project_id,
            "invalid polygon",
            "public.ST_GeomFromText(%s, 4326)",
            ("POLYGON((0 0,2 2,0 2,2 0,0 0))",),
        )
        self.assert_insert_rejected(project_id, "wrong srid", "public.ST_GeomFromText(%s, %s)", ("POINT(1 2)", 3857))
        self.assert_insert_rejected(
            project_id,
            "geometry collection",
            "public.ST_GeomFromText(%s, 4326)",
            ("GEOMETRYCOLLECTION(POINT(1 2))",),
        )
        self.assert_insert_rejected(
            project_id,
            "multipoint",
            "public.ST_GeomFromText(%s, 4326)",
            ("MULTIPOINT((1 2),(3 4))",),
        )
        self.assert_insert_rejected(
            project_id,
            "3d point",
            "public.ST_GeomFromText(%s, 4326)",
            ("POINT Z(1 2 3)",),
        )
        self.assert_insert_rejected(
            project_id,
            "4d point",
            "public.ST_GeomFromText(%s, 4326)",
            ("POINT ZM(1 2 3 4)",),
        )
        self.assert_insert_rejected(
            project_id,
            "longitude out of range",
            "public.ST_GeomFromText(%s, 4326)",
            ("POINT(181 0)",),
        )
        self.assert_insert_rejected(
            project_id,
            "latitude out of range",
            "public.ST_GeomFromText(%s, 4326)",
            ("POINT(0 91)",),
        )
        for label, value in (("nan", float("nan")), ("positive infinity", float("inf")), ("negative infinity", float("-inf"))):
            with self.subTest(coordinate=label):
                self.assert_insert_rejected(
                    project_id,
                    label,
                    "public.ST_SetSRID(public.ST_MakePoint(%s::double precision, 0), 4326)",
                    (value,),
                )
        self.assert_insert_rejected(project_id, " ", "public.ST_GeomFromText(%s, 4326)", ("POINT(1 2)",))

    def test_project_names_are_nonblank_bounded_and_not_globally_unique(self) -> None:
        with self.assertRaises(psycopg.errors.CheckViolation):
            with self.connection.transaction():
                self.connection.execute("INSERT INTO gis.projects (name) VALUES ('   ')")
        with self.assertRaises(psycopg.errors.StringDataRightTruncation):
            with self.connection.transaction():
                self.connection.execute("INSERT INTO gis.projects (name) VALUES (%s)", ("x" * 121,))
        first, _, _ = self.create_project("Same project name")
        second, _, _ = self.create_project("Same project name")
        self.assertNotEqual(first, second)

    def test_geometry_revision_uses_exact_ewkb_and_ignores_renames(self) -> None:
        project_id, _, _ = self.create_project()
        geometry_id, revision, created_at, updated_at = self.insert_geometry(
            project_id, "line", "LINESTRING(0 0, 1 0)"
        )
        original = self.connection.execute(
            "SELECT public.ST_AsEWKB(geometry) FROM gis.geometries WHERE id = %s", (geometry_id,)
        ).fetchone()[0]
        self.assertEqual(revision, 1)

        self.connection.execute("UPDATE gis.geometries SET name = 'renamed' WHERE id = %s", (geometry_id,))
        after_rename = self.connection.execute(
            "SELECT geometry_revision, public.ST_AsEWKB(geometry), created_at, updated_at "
            "FROM gis.geometries WHERE id = %s",
            (geometry_id,),
        ).fetchone()
        self.assertEqual(after_rename[0], 1)
        self.assertEqual(after_rename[1], original)

        reversed_line = self.connection.execute(
            "UPDATE gis.geometries SET geometry = public.ST_GeomFromText('LINESTRING(1 0, 0 0)', 4326) "
            "WHERE id = %s RETURNING geometry_revision, public.ST_AsEWKB(geometry), "
            "public.ST_Equals(geometry, public.ST_GeomFromText('LINESTRING(0 0, 1 0)', 4326)), "
            "created_at, updated_at",
            (geometry_id,),
        ).fetchone()
        self.assertEqual(reversed_line[0], 2)
        self.assertNotEqual(reversed_line[1], original)
        self.assertTrue(reversed_line[2])
        self.assertLessEqual(reversed_line[3], reversed_line[4])

        unchanged = self.connection.execute(
            "UPDATE gis.geometries SET geometry = geometry WHERE id = %s "
            "RETURNING geometry_revision",
            (geometry_id,),
        ).fetchone()[0]
        self.assertEqual(unchanged, 2)
        self.assertGreaterEqual(after_rename[3], created_at)
        self.assertGreaterEqual(after_rename[3], updated_at)

    def test_project_updates_timestamps_and_project_deletion_is_restricted(self) -> None:
        project_id, created_at, updated_at = self.create_project()
        geometry_id, _, _, _ = self.insert_geometry(project_id, "point", "POINT(1 2)")
        self.connection.execute("UPDATE gis.projects SET name = 'Renamed project' WHERE id = %s", (project_id,))
        project = self.connection.execute(
            "SELECT created_at, updated_at FROM gis.projects WHERE id = %s", (project_id,)
        ).fetchone()
        self.assertEqual(project[0], created_at)
        self.assertGreaterEqual(project[1], updated_at)
        with self.assertRaises(psycopg.errors.RestrictViolation):
            with self.connection.transaction():
                self.connection.execute("DELETE FROM gis.projects WHERE id = %s", (project_id,))
        self.connection.execute("DELETE FROM gis.geometries WHERE id = %s", (geometry_id,))
        self.connection.execute("DELETE FROM gis.projects WHERE id = %s", (project_id,))

    def test_runtime_role_can_only_use_granted_dml_and_spatial_index(self) -> None:
        row = self.connection.execute("""
            SELECT current_user,
                   roles.rolsuper,
                   roles.rolcreatedb,
                   roles.rolcreaterole,
                   roles.rolinherit,
                   pg_catalog.pg_get_userbyid(database.datdba) <> current_user,
                   pg_catalog.pg_get_userbyid(projects.relowner) <> current_user,
                   pg_catalog.has_schema_privilege(current_user, 'gis', 'USAGE'),
                   pg_catalog.has_schema_privilege(current_user, 'gis', 'CREATE'),
                   pg_catalog.has_column_privilege(current_user, 'gis.projects', 'name', 'INSERT'),
                   pg_catalog.has_column_privilege(current_user, 'gis.geometries', 'geometry', 'UPDATE'),
                   pg_catalog.has_column_privilege(current_user, 'gis.geometries', 'geometry_revision', 'UPDATE'),
                   pg_catalog.has_table_privilege(current_user, 'gis.geometries', 'TRUNCATE'),
                   pg_catalog.has_table_privilege(current_user, 'public.alembic_version', 'UPDATE')
            FROM pg_catalog.pg_roles AS roles
            JOIN pg_catalog.pg_database AS database ON database.datname = current_database()
            JOIN pg_catalog.pg_class AS projects ON projects.oid = 'gis.projects'::regclass
            WHERE roles.rolname = current_user
        """).fetchone()
        self.assertEqual(
            row,
            (
                "cretevalleygis_app",
                False,
                False,
                False,
                False,
                True,
                True,
                True,
                False,
                True,
                True,
                False,
                False,
                False,
            ),
        )

        denied_statements = (
            "CREATE TABLE gis.arbitrary (id integer)",
            "CREATE TABLE public.arbitrary (id integer)",
            "CREATE SCHEMA arbitrary",
            "ALTER TABLE gis.projects ADD COLUMN arbitrary integer",
            "DROP TABLE gis.projects",
            "TRUNCATE TABLE gis.geometries",
            "UPDATE public.alembic_version SET version_num = 'forbidden'",
            "DELETE FROM public.alembic_version",
            "DROP TABLE public.alembic_version",
            "DROP EXTENSION postgis",
        )
        for statement in denied_statements:
            with self.subTest(statement=statement):
                with self.assertRaises(psycopg.Error):
                    with self.connection.transaction():
                        self.connection.execute(statement)

        project_id, _, _ = self.create_project()
        self.insert_geometry(project_id, "indexed point", "POINT(1 2)")
        self.connection.execute("SET LOCAL enable_seqscan = off")
        plan = self.connection.execute("""
            EXPLAIN SELECT id FROM gis.geometries
            WHERE public.ST_Intersects(
                geometry,
                public.ST_MakeEnvelope(0, 0, 2, 3, 4326)
            )
        """).fetchall()
        self.assertTrue(any("ix_geometries_geometry" in line[0] for line in plan), plan)

        analysis_privileges = self.connection.execute("""
            SELECT pg_catalog.has_table_privilege(current_user, 'gis.geometry_analyses', 'SELECT'),
                   pg_catalog.has_table_privilege(current_user, 'gis.geometry_analyses', 'INSERT'),
                   pg_catalog.has_table_privilege(current_user, 'gis.geometry_analyses', 'UPDATE'),
                   pg_catalog.has_table_privilege(current_user, 'gis.geometry_analyses', 'DELETE'),
                   pg_catalog.has_table_privilege(current_user, 'gis.geometry_analyses', 'TRUNCATE')
        """).fetchone()
        self.assertEqual(analysis_privileges, (True, True, False, False, False))
        index_names = {
            row[0]
            for row in self.connection.execute(
                "SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'gis' AND tablename = 'geometry_analyses'"
            ).fetchall()
        }
        self.assertTrue({"uq_geometry_analyses_content", "ix_geometry_analyses_history"} <= index_names)

    def test_persistent_results_are_idempotent_append_only_and_cascade_with_geometry(self) -> None:
        project_id, _, _ = self.create_project("Analysis cascade")
        geometry_id, _, _, _ = self.insert_geometry(
            project_id,
            "analysis geometry",
            "POLYGON((0 0,1 0,1 1,0 1,0 0),(0.2 0.2,0.2 0.4,0.4 0.4,0.4 0.2,0.2 0.2))",
        )
        snapshot = {
            "type": "Polygon",
            "coordinates": [
                [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]],
                [[0.2, 0.2], [0.2, 0.4], [0.4, 0.4], [0.4, 0.2], [0.2, 0.2]],
            ],
        }
        values = (
            geometry_id, 1, "terrain_zonal", "0123456789abcdef", "area snapshot",
            Jsonb(snapshot), "a" * 64, "schema-1", "algo-1", "Copernicus DEM GLO-30 Public",
            30.0, "EPSG:32635", "partial_data", Jsonb({"mean": None, "warnings": ["partial"]}),
            Jsonb({"source_elevation_sha256": "b" * 64}), "c" * 64,
        )
        statement = """
            INSERT INTO gis.geometry_analyses (
                geometry_id, geometry_revision, analysis_type, analysis_job_id,
                area_name_snapshot, geometry_snapshot, geometry_fingerprint,
                analysis_schema_version, analysis_algorithm_version, source, resolution_m,
                horizontal_crs, data_status, result_payload, provenance, result_fingerprint, calculated_at
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                      pg_catalog.transaction_timestamp())
            ON CONFLICT (geometry_id, geometry_revision, analysis_type, result_fingerprint) DO NOTHING
        """
        self.connection.execute(statement, values)
        self.connection.execute(statement, values)
        count = self.connection.execute(
            "SELECT count(*) FROM gis.geometry_analyses WHERE geometry_id = %s", (geometry_id,)
        ).fetchone()[0]
        self.assertEqual(count, 1)
        stored_result = self.connection.execute(
            "SELECT result_payload FROM gis.geometry_analyses WHERE geometry_id = %s", (geometry_id,)
        ).fetchone()[0]
        self.assertIsNone(stored_result["mean"])
        self.assertEqual(stored_result["warnings"], ["partial"])
        different_result = (*values[:-1], "d" * 64)
        self.connection.execute(statement, different_result)
        count = self.connection.execute(
            "SELECT count(*) FROM gis.geometry_analyses WHERE geometry_id = %s", (geometry_id,)
        ).fetchone()[0]
        self.assertEqual(count, 2)

        with self.assertRaises(psycopg.Error):
            with self.connection.transaction():
                self.connection.execute(
                    "UPDATE gis.geometry_analyses SET area_name_snapshot = 'mutated' WHERE geometry_id = %s",
                    (geometry_id,),
                )
        with self.assertRaises(psycopg.Error):
            with self.connection.transaction():
                self.connection.execute("DELETE FROM gis.geometry_analyses WHERE geometry_id = %s", (geometry_id,))

        # The runtime role can remove a working geometry; only its own analysis
        # history cascades, while published DSS snapshots will live elsewhere.
        self.connection.execute("DELETE FROM gis.geometries WHERE id = %s", (geometry_id,))
        remaining = self.connection.execute(
            "SELECT count(*) FROM gis.geometry_analyses WHERE geometry_id = %s", (geometry_id,)
        ).fetchone()[0]
        self.assertEqual(remaining, 0)

    def test_objective_comparison_is_mutable_project_draft_and_survives_geometry_delete(self) -> None:
        project_id, _, _ = self.create_project("Objective comparison draft")
        geometry_id, _, _, _ = self.insert_geometry(
            project_id, "comparison alternative", "POLYGON((0 0,1 0,1 1,0 1,0 0))"
        )
        payload = {
            "selection": {"alternatives": [{"geometry_id": str(geometry_id), "geometry_revision": 1}], "criteria": ["geometry-area-ha"]},
            "alternatives": [{"geometry_id": str(geometry_id), "geometry_revision": 1, "cells": []}],
        }
        inserted = self.connection.execute(
            "INSERT INTO gis.objective_comparisons (project_id, catalog_version, comparison_payload, content_fingerprint) "
            "VALUES (%s, %s, %s, %s) RETURNING id, version",
            (project_id, "objective-criteria-1.0.0", Jsonb(payload), "a" * 64),
        ).fetchone()
        self.assertEqual(inserted[1], 1)
        self.connection.execute(
            "UPDATE gis.objective_comparisons SET version = 2 WHERE project_id = %s", (project_id,)
        )
        privileges = self.connection.execute("""
            SELECT pg_catalog.has_table_privilege(current_user, 'gis.objective_comparisons', 'SELECT'),
                   pg_catalog.has_table_privilege(current_user, 'gis.objective_comparisons', 'INSERT'),
                   pg_catalog.has_table_privilege(current_user, 'gis.objective_comparisons', 'UPDATE'),
                   pg_catalog.has_table_privilege(current_user, 'gis.objective_comparisons', 'DELETE')
        """).fetchone()
        self.assertEqual(privileges, (True, True, True, False))

        self.connection.execute("DELETE FROM gis.geometries WHERE id = %s", (geometry_id,))
        preserved = self.connection.execute(
            "SELECT comparison_payload, version FROM gis.objective_comparisons WHERE project_id = %s", (project_id,)
        ).fetchone()
        self.assertEqual(preserved[0], payload)
        self.assertEqual(preserved[1], 2)

        self.connection.execute("DELETE FROM gis.projects WHERE id = %s", (project_id,))
        self.assertEqual(self.connection.execute(
            "SELECT count(*) FROM gis.objective_comparisons WHERE project_id = %s", (project_id,)
        ).fetchone()[0], 0)

    def test_objective_comparison_publications_are_append_only_and_independent(self) -> None:
        project_id, _, _ = self.create_project("Objective comparison publication")
        publication_id = uuid4()
        self.connection.execute(
            "INSERT INTO gis.objective_comparison_publications "
            "(id, source_project_id, source_comparison_id, source_comparison_version, content_fingerprint, publication_payload) "
            "VALUES (%s, %s, %s, 1, %s, %s)",
            (publication_id, project_id, uuid4(), "a" * 64, Jsonb({"publication_schema_version": "test"})),
        )
        privileges = self.connection.execute("""
            SELECT pg_catalog.has_table_privilege(current_user, 'gis.objective_comparison_publications', 'SELECT'),
                   pg_catalog.has_table_privilege(current_user, 'gis.objective_comparison_publications', 'INSERT'),
                   pg_catalog.has_table_privilege(current_user, 'gis.objective_comparison_publications', 'UPDATE'),
                   pg_catalog.has_table_privilege(current_user, 'gis.objective_comparison_publications', 'DELETE')
        """).fetchone()
        self.assertEqual(privileges, (True, True, False, False))
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            with self.connection.transaction():
                self.connection.execute(
                    "UPDATE gis.objective_comparison_publications SET publication_payload = '{}'::jsonb WHERE id = %s",
                    (publication_id,),
                )
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            with self.connection.transaction():
                self.connection.execute(
                    "DELETE FROM gis.objective_comparison_publications WHERE id = %s", (publication_id,)
                )
        self.connection.execute("DELETE FROM gis.projects WHERE id = %s", (project_id,))
        retained = self.connection.execute(
            "SELECT source_project_id, publication_payload FROM gis.objective_comparison_publications WHERE id = %s",
            (publication_id,),
        ).fetchone()
        self.assertEqual(retained, (project_id, {"publication_schema_version": "test"}))


if __name__ == "__main__":
    unittest.main()
