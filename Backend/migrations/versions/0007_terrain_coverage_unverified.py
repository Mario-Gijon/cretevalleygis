"""Allow persisted terrain analyses to distinguish unknown coverage.

Revision ID: 0007_terrain_coverage_unverified
Revises: 0006_geometry_solar_analyses
Create Date: 2026-12-13
"""

from __future__ import annotations

from alembic import op


revision = "0007_terrain_coverage_unverified"
down_revision = "0006_geometry_solar_analyses"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE gis.geometry_analyses DROP CONSTRAINT ck_geometry_analyses_data_status")
    op.execute("""
        ALTER TABLE gis.geometry_analyses
        ADD CONSTRAINT ck_geometry_analyses_data_status
        CHECK (data_status IN ('available', 'partial_data', 'coverage_unverified', 'no_valid_data'))
    """)


def downgrade() -> None:
    op.execute("""
        ALTER TABLE gis.geometry_analyses
        DROP CONSTRAINT ck_geometry_analyses_data_status
    """)
    op.execute("""
        ALTER TABLE gis.geometry_analyses
        ADD CONSTRAINT ck_geometry_analyses_data_status
        CHECK (data_status IN ('available', 'partial_data', 'no_valid_data'))
    """)
