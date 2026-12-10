"""Focused scientific regression checks for the buffered terrain pipeline."""

from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest

import numpy as np
from osgeo import gdal, osr


SCRIPTS_OVERRIDE = os.environ.get("TERRAIN_TEST_SCRIPTS")
SCRIPTS = (
    Path(SCRIPTS_OVERRIDE)
    if SCRIPTS_OVERRIDE
    else Path(__file__).resolve().parents[2] / "QGIS" / "scripts"
)
sys.path.insert(0, str(SCRIPTS))
os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from terrain_request import (  # noqa: E402
    PROCESSING_HALO_CELLS,
    TERRAIN_PREPARATION_VERSION,
    TerrainProcessingGrid,
    selected_tiles,
    terrain_processing_grid,
)

_SPEC = importlib.util.spec_from_file_location("prepare_terrain", SCRIPTS / "prepare-terrain.py")
assert _SPEC is not None and _SPEC.loader is not None
prepare_terrain = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = prepare_terrain
_SPEC.loader.exec_module(prepare_terrain)


class TerrainProcessingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary_directory = tempfile.TemporaryDirectory(prefix="terrain-processing-test-")
        self.root = Path(self.temporary_directory.name)

    def tearDown(self) -> None:
        self.temporary_directory.cleanup()

    @staticmethod
    def _projection(epsg: int = 32631) -> str:
        reference = osr.SpatialReference()
        reference.ImportFromEPSG(epsg)
        return reference.ExportToWkt()

    def _write_tile(self, path: Path, left: float, values: np.ndarray) -> Path:
        driver = gdal.GetDriverByName("GTiff")
        dataset = driver.Create(str(path), values.shape[1], values.shape[0], 1, gdal.GDT_Float32)
        self.assertIsNotNone(dataset)
        dataset.SetGeoTransform((left, 30, 0, 1200, 0, -30))
        dataset.SetProjection(self._projection())
        band = dataset.GetRasterBand(1)
        band.SetNoDataValue(-9999.0)
        band.SetUnitType("m")
        band.WriteArray(values.astype(np.float32))
        dataset.FlushCache()
        dataset = None
        return path

    @staticmethod
    def _plane(left: float) -> np.ndarray:
        rows, columns = np.indices((40, 20))
        x_centers = left + (columns + 0.5) * 30
        y_centers = 1200 - (rows + 0.5) * 30
        return 150 + 0.1 * x_centers + 0.2 * y_centers

    def _prepare_seam_rasters(self, *, hole: bool = False) -> dict[str, object]:
        left_values = self._plane(0)
        if hole:
            left_values[20, 10] = -9999
        sources = [
            self._write_tile(self.root / "west.tif", 0, left_values),
            self._write_tile(self.root / "east.tif", 600, self._plane(600)),
        ]
        grid = TerrainProcessingGrid(
            crs="EPSG:32631",
            projected_bounds=(30, 30, 1170, 1170),
            width=38,
            height=38,
            pixel_count=38 * 38,
            resolution_m=30,
            halo_m=60,
        )
        elevation_path = self.root / "elevation.tif"
        prepare_terrain.warp_elevation_tiles(sources, elevation_path, grid, source_nodata=-9999.0)
        derivatives = prepare_terrain.derive_slope_aspect(
            elevation_path,
            area_name="Synthetic seam",
            horizontal_crs="EPSG:32631",
        )
        return {"grid": grid, "elevation": elevation_path, **derivatives}

    def test_grid_is_aligned_and_selects_tiles_for_the_processing_halo(self) -> None:
        bbox = (-0.0001, -0.0001, 0.0001, 0.0001)
        grid = terrain_processing_grid(bbox)
        self.assertEqual(grid.halo_m, PROCESSING_HALO_CELLS * 30)
        self.assertEqual(grid.resolution_m, 30)
        self.assertEqual(grid.width * 30, grid.projected_bounds[2] - grid.projected_bounds[0])
        self.assertEqual(grid.height * 30, grid.projected_bounds[3] - grid.projected_bounds[1])
        self.assertTrue(all(value % 30 == 0 for value in grid.projected_bounds))
        self.assertEqual(len(selected_tiles(bbox)), 4)

    def test_plane_seam_and_interior_match_horn_values_without_edge_loss(self) -> None:
        prepared = self._prepare_seam_rasters()
        slope = gdal.Open(prepared["slope_path"]).ReadAsArray()
        aspect = gdal.Open(prepared["aspect_path"]).ReadAsArray()
        nodata = -9999.0

        # computeEdges=False leaves only the actual outer raster boundary invalid.
        self.assertTrue(np.all(slope[0, :] == nodata))
        self.assertTrue(np.all(slope[-1, :] == nodata))
        self.assertFalse(np.any(slope[1:-1, 1:-1] == nodata))
        self.assertFalse(np.any(aspect[1:-1, 1:-1] == nodata))

        center = slope[15:23, 15:23]
        self.assertAlmostEqual(float(np.median(center)), 100 * np.hypot(0.1, 0.2), delta=0.15)
        aspect_center = aspect[15:23, 15:23]
        self.assertAlmostEqual(float(np.median(aspect_center)), 206.565, delta=1.0)

        # Source tiles meet at x=600; the output seam column remains valid.
        seam_column = 19
        self.assertFalse(np.any(slope[1:-1, seam_column] == nodata))

        # The target core is inset by the two-cell processing support and contains no artificial edge NoData.
        self.assertFalse(np.any(slope[2:-2, 2:-2] == nodata))

    def test_real_source_nodata_is_not_filled(self) -> None:
        prepared = self._prepare_seam_rasters(hole=True)
        elevation = gdal.Open(prepared["elevation"]).ReadAsArray()
        slope = gdal.Open(prepared["slope_path"]).ReadAsArray()
        aspect = gdal.Open(prepared["aspect_path"]).ReadAsArray()

        self.assertEqual(float(elevation[19, 9]), -9999.0)
        self.assertEqual(float(slope[19, 9]), -9999.0)
        self.assertEqual(float(aspect[19, 9]), -9999.0)
        self.assertGreater(int(np.count_nonzero(slope[10:28, 4:16] == -9999.0)), 1)

    def test_flat_surface_keeps_orientation_undefined_and_cache_is_versioned(self) -> None:
        values = np.full((40, 20), 125.0, dtype=np.float32)
        sources = [
            self._write_tile(self.root / "flat-west.tif", 0, values),
            self._write_tile(self.root / "flat-east.tif", 600, values),
        ]
        grid = TerrainProcessingGrid("EPSG:32631", (30, 30, 1170, 1170), 38, 38, 38 * 38, 30, 60)
        elevation_path = self.root / "flat-elevation.tif"
        prepare_terrain.warp_elevation_tiles(sources, elevation_path, grid, source_nodata=-9999.0)
        first = prepare_terrain.derive_slope_aspect(
            elevation_path,
            area_name="Synthetic flat",
            horizontal_crs="EPSG:32631",
        )
        self.assertFalse(first["reused"])

        slope = gdal.Open(first["slope_path"]).ReadAsArray()
        aspect = gdal.Open(first["aspect_path"]).ReadAsArray()
        display = gdal.Open(first["aspect_display_path"]).ReadAsArray()
        self.assertTrue(np.allclose(slope[1:-1, 1:-1], 0.0, atol=1e-6))
        self.assertTrue(np.all(aspect[1:-1, 1:-1] == -9999.0))
        self.assertTrue(np.all(display[1:-1, 1:-1] == prepare_terrain.ASPECT_FLAT_DISPLAY_VALUE))

        repeated = prepare_terrain.derive_slope_aspect(
            elevation_path,
            area_name="Synthetic flat",
            horizontal_crs="EPSG:32631",
        )
        self.assertTrue(repeated["reused"])

        manifest_path = elevation_path.parent / "terrain-derivatives.json"
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["preparation_version"] = "copernicus-glo30-cropped-v1"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        refreshed = prepare_terrain.derive_slope_aspect(
            elevation_path,
            area_name="Synthetic flat",
            horizontal_crs="EPSG:32631",
        )
        self.assertFalse(refreshed["reused"])
        self.assertEqual(prepare_terrain.TERRAIN_PREPARATION_VERSION, TERRAIN_PREPARATION_VERSION)
        refreshed_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        self.assertEqual(refreshed_manifest["preparation_version"], TERRAIN_PREPARATION_VERSION)


if __name__ == "__main__":
    unittest.main()
