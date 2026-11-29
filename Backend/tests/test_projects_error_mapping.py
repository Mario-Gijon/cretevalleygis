"""Narrow HTTP mapping checks for missing project persistence schema objects."""

from __future__ import annotations

import unittest

import psycopg
from fastapi import HTTPException

from app.routers.projects import _db_http_error


class ProjectDatabaseErrorMappingTests(unittest.TestCase):
    def test_missing_schema_and_business_tables_report_not_ready(self) -> None:
        for error_type in (psycopg.errors.InvalidSchemaName, psycopg.errors.UndefinedTable):
            with self.subTest(error=error_type.__name__):
                mapped = _db_http_error(error_type("not prepared"))
                self.assertIsInstance(mapped, HTTPException)
                self.assertEqual(mapped.status_code, 503)

    def test_unrelated_sql_errors_remain_internal_errors(self) -> None:
        mapped = _db_http_error(psycopg.errors.SyntaxError("invalid query"))
        self.assertEqual(mapped.status_code, 500)


if __name__ == "__main__":
    unittest.main()
