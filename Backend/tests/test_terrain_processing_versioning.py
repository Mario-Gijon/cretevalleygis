"""Version namespace and historical provenance compatibility regressions."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import sys
import unittest


TEST_ROOT = os.environ.get("TERRAIN_TEST_ROOT")
REPOSITORY_ROOT = Path(TEST_ROOT) if TEST_ROOT else Path(__file__).resolve().parents[2]
SCRIPTS_ROOT = Path(os.environ.get("TERRAIN_TEST_SCRIPTS", REPOSITORY_ROOT / "QGIS" / "scripts"))
sys.path.insert(0, str(REPOSITORY_ROOT / "Backend"))
sys.path.insert(0, str(SCRIPTS_ROOT))

from app import main  # noqa: E402
from app.analysis_persistence import _persistent_analysis_algorithm_compatible  # noqa: E402
from terrain_derivative_config import (  # noqa: E402
    LEGACY_DERIVATIVE_STYLE_VERSION,
    PREVIOUS_DERIVATIVE_STYLE_VERSION,
)
from terrain_request import PREVIOUS_TERRAIN_PREPARATION_VERSION  # noqa: E402


class TerrainProcessingVersionTests(unittest.TestCase):
    def test_new_request_cache_namespace_does_not_reuse_legacy_cache_key(self) -> None:
        bbox = (-1.25, 50.1, -1.2, 50.15)
        canonical = {
            "area_name": "sample area",
            "bbox_wgs84": [round(value, 8) for value in bbox],
        }
        payload = json.dumps(canonical, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        expected_legacy_id = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]

        self.assertEqual(main.legacy_request_id_for("Sample Area", bbox), expected_legacy_id)
        self.assertNotEqual(main.request_id_for("Sample Area", bbox), expected_legacy_id)
        previous_id = main.request_id_for_version(
            "Sample Area", bbox, PREVIOUS_TERRAIN_PREPARATION_VERSION,
        )
        self.assertNotEqual(main.request_id_for("Sample Area", bbox), previous_id)
        self.assertNotEqual(previous_id, expected_legacy_id)

    def test_analysis_ids_are_versioned_and_legacy_algorithm_remains_readable(self) -> None:
        geometry = {
            "type": "Polygon",
            "coordinates": [[[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]]],
        }
        legacy_id = main.analysis_id_for(
            "Sample Area",
            geometry,
            schema_version=main.LEGACY_ANALYSIS_SCHEMA_VERSION,
        )
        current_id = main.analysis_id_for("Sample Area", geometry)
        self.assertNotEqual(legacy_id, current_id)

        legacy_algorithm = (
            f"zonal:{main.ZONAL_STATISTICS_SCHEMA_VERSION};"
            f"derivatives:{LEGACY_DERIVATIVE_STYLE_VERSION};Horn"
        )
        legacy_row = {
            "analysis_schema_version": main.LEGACY_ANALYSIS_SCHEMA_VERSION,
            "analysis_algorithm_version": legacy_algorithm,
            "provenance": {
                "derivative_configuration_version": LEGACY_DERIVATIVE_STYLE_VERSION,
                "derivative_algorithm": "Horn",
            },
        }
        self.assertTrue(_persistent_analysis_algorithm_compatible(legacy_row, main))

        current_algorithm = (
            f"zonal:{main.ZONAL_STATISTICS_SCHEMA_VERSION};"
            f"derivatives:{main.DERIVATIVE_STYLE_VERSION};Horn;"
            f"preparation:{main.TERRAIN_PREPARATION_VERSION}"
        )
        current_row = {
            "analysis_schema_version": main.ANALYSIS_SCHEMA_VERSION,
            "analysis_algorithm_version": current_algorithm,
            "provenance": {
                "derivative_configuration_version": main.DERIVATIVE_STYLE_VERSION,
                "derivative_algorithm": "Horn",
                "terrain_preparation_version": main.TERRAIN_PREPARATION_VERSION,
            },
        }
        self.assertTrue(_persistent_analysis_algorithm_compatible(current_row, main))

        previous_algorithm = (
            f"zonal:{main.ZONAL_STATISTICS_SCHEMA_VERSION};"
            f"derivatives:{PREVIOUS_DERIVATIVE_STYLE_VERSION};Horn;"
            f"preparation:{PREVIOUS_TERRAIN_PREPARATION_VERSION}"
        )
        previous_row = {
            "analysis_schema_version": main.PREVIOUS_ANALYSIS_SCHEMA_VERSION,
            "analysis_algorithm_version": previous_algorithm,
            "provenance": {
                "derivative_configuration_version": PREVIOUS_DERIVATIVE_STYLE_VERSION,
                "derivative_algorithm": "Horn",
                "terrain_preparation_version": PREVIOUS_TERRAIN_PREPARATION_VERSION,
            },
        }
        self.assertTrue(_persistent_analysis_algorithm_compatible(previous_row, main))
        self.assertEqual(
            main.SUPPORTED_ANALYSIS_SCHEMA_VERSIONS[main.PREVIOUS_ANALYSIS_SCHEMA_VERSION],
            PREVIOUS_TERRAIN_PREPARATION_VERSION,
        )

        mixed_row = dict(legacy_row)
        mixed_row["provenance"] = {
            **legacy_row["provenance"],
            "terrain_preparation_version": main.TERRAIN_PREPARATION_VERSION,
        }
        self.assertFalse(_persistent_analysis_algorithm_compatible(mixed_row, main))


if __name__ == "__main__":
    unittest.main()
