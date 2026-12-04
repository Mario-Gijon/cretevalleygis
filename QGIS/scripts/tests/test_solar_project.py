from __future__ import annotations

from dataclasses import replace
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

from osgeo import gdal, osr
import numpy as np
from qgis.core import QgsApplication, QgsProject

from solar_products import (
    ATTRIBUTION,
    DATASET_RELEASE,
    LICENSE,
    PERIOD,
    PROVIDER_PRODUCT,
    PUBLISHER,
    PVGIS_VERSION,
    IRRADIATION_ARCHIVE,
    YIELD_ARCHIVE,
    bundle_relative_parts,
    create_verification_record,
    product_identity,
    solar_wms_layer_name,
    validate_manifest_identity,
)


SCRIPT = Path(__file__).parents[1] / "prepare-solar-project.py"
SPEC = importlib.util.spec_from_file_location("prepare_solar_project", SCRIPT)
solar_project = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(solar_project)


class SolarProjectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
        QgsApplication.setPrefixPath(os.environ.get("QGIS_PREFIX_PATH", "/usr"), True)
        cls.app = QgsApplication([], False)
        cls.app.initQgis()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.app.exitQgis()

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name) / "solar"

    def tearDown(self) -> None:
        QgsProject.instance().clear()
        self.temporary.cleanup()

    def _small_raster(self, raster):
        return replace(
            raster,
            width=8,
            height=8,
            pixel_size_degrees=0.25,
            extent=(-1.0, -1.0, 1.0, 1.0),
            raster_bytes=256,
        )

    def _fixture_archive(self, archive, rasters):
        selected = tuple(self._small_raster(item) for item in rasters)
        return replace(archive, rasters=selected)

    def _write_raster(self, path: Path) -> None:
        dataset = gdal.GetDriverByName("GTiff").Create(str(path), 8, 8, 1, gdal.GDT_Float32)
        dataset.SetGeoTransform((-1.0, 0.25, 0.0, 1.0, 0.0, -0.25))
        spatial_ref = osr.SpatialReference()
        spatial_ref.ImportFromEPSG(4326)
        dataset.SetProjection(spatial_ref.ExportToWkt())
        dataset.SetMetadataItem("AREA_OR_POINT", "Area")
        band = dataset.GetRasterBand(1)
        band.SetNoDataValue(-9999.0)
        values = np.arange(64, dtype=np.float32).reshape((8, 8)) + 900.0
        values[0, 0] = -9999.0
        band.WriteArray(values)
        band.FlushCache()
        dataset.FlushCache()
        dataset = None

    def _install_fixture(self, archive, rasters):
        selected_archive = self._fixture_archive(archive, rasters)
        bundle = self.root.joinpath(*bundle_relative_parts(selected_archive))
        for directory in ("source", "original", "prepared"):
            (bundle / directory).mkdir(parents=True, exist_ok=True)
        (bundle / "source" / selected_archive.filename).write_bytes(b"synthetic bundle")

        entries = []
        for raster in selected_archive.rasters:
            original = bundle / "original" / raster.filename
            prepared = bundle / "prepared" / (Path(raster.filename).stem + ".cog.tif")
            self._write_raster(original)
            gdal.Translate(
                str(prepared),
                str(original),
                format="COG",
                creationOptions=["COMPRESS=DEFLATE", "BLOCKSIZE=128"],
            )
            entries.append({
                **product_identity(selected_archive, raster),
                "source_bytes": raster.raster_bytes,
                "prepared": {
                    "filename": prepared.name,
                    "bytes": prepared.stat().st_size,
                    "format": "COG",
                    "native_values_exact": True,
                },
            })

        manifest = {
            "manifest_schema_version": 1,
            "archive_key": selected_archive.key,
            "product_title": selected_archive.title,
            "provider": PUBLISHER,
            "provider_product": PROVIDER_PRODUCT,
            "provider_version": PVGIS_VERSION,
            "dataset_release": DATASET_RELEASE,
            "period": PERIOD,
            "source_record_url": selected_archive.record_url,
            "catalog_description": selected_archive.catalog_description,
            "license": LICENSE,
            "attribution": ATTRIBUTION,
            "reproducible_identity_uses_acquisition_date": False,
            "archive": {
                "filename": selected_archive.filename,
                "url": selected_archive.url,
                "bytes": selected_archive.bytes,
                "md5_official": selected_archive.official_md5,
                "sha256_local_reviewed_pin": selected_archive.reviewed_sha256,
            },
            "assets": entries,
        }
        manifest_bytes = json.dumps(manifest, sort_keys=True).encode()
        validate_manifest_identity(manifest, selected_archive)
        (bundle / "manifest.json").write_bytes(manifest_bytes)
        marker = create_verification_record(bundle, selected_archive, manifest_bytes, "2026-12-04T00:00:00Z")
        (bundle / "verification.json").write_text(json.dumps(marker, sort_keys=True))
        return bundle, selected_archive

    def test_project_uses_only_verified_authorized_layers_and_is_idempotent(self) -> None:
        _, archive = self._install_fixture(
            IRRADIATION_ARCHIVE,
            IRRADIATION_ARCHIVE.rasters,
        )
        self.assertEqual(len(archive.rasters), 4)
        first = solar_project.prepare_project(self.root, archives={"irradiation": archive})
        self.assertEqual(first["status"], "written")
        self.assertEqual(len(first["layers"]), 4)
        self.assertEqual(
            set(first["layers"]),
            {solar_wms_layer_name(item.product_id) for item in archive.rasters},
        )
        project_path = self.root / "solar.qgs"
        attachments_path = self.root / "solar_attachments.zip"
        project_bytes = project_path.read_bytes()
        self.assertTrue(attachments_path.is_file())
        self.assertFalse(list((self.root / "PVGIS6").rglob("*.aux.xml")))
        self.assertNotIn(str(self.root).encode(), project_bytes)
        publication = json.loads((self.root / "solar-project.json").read_text())
        self.assertEqual(publication["style_id"], solar_project.SOLAR_STYLE_ID)
        self.assertEqual(publication["project_attachments_file"], attachments_path.name)
        self.assertEqual(
            publication["project_attachments_sha256"],
            solar_project.sha256_bytes(attachments_path.read_bytes()),
        )
        self.assertEqual(len(publication["products"]), 4)
        second = solar_project.prepare_project(self.root, archives={"irradiation": archive})
        self.assertEqual(second["status"], "current")
        self.assertEqual(project_path.read_bytes(), project_bytes)

        project = QgsProject.instance()
        project.clear()
        self.assertTrue(project.read(str(project_path)))
        self.assertEqual(len(project.mapLayers()), 4)
        for layer in project.mapLayers().values():
            self.assertTrue(layer.isValid())
            self.assertEqual(layer.crs().authid(), "EPSG:4326")
            self.assertTrue(str(self.root) in layer.source())
            renderer = layer.renderer()
            items = renderer.shader().rasterShaderFunction().colorRampItemList()
            self.assertEqual(len(items), 7)
            self.assertEqual(items[0].color.name(), "#ffffe5")
            self.assertEqual(items[-1].color.name(), "#993404")
            transparent = renderer.rasterTransparency().transparentSingleValuePixelList()
            self.assertEqual(transparent[0].min, -9999.0)
            self.assertEqual(transparent[0].max, -9999.0)
            self.assertEqual(transparent[0].percentTransparent, 100.0)
            self.assertIn(layer.serverProperties().shortName(), first["layers"])
            self.assertIn("PVGIS", layer.metadata().abstract())
            self.assertIn(ATTRIBUTION, layer.metadata().abstract())

    def test_missing_or_unverified_rasters_are_excluded(self) -> None:
        empty_result = solar_project.prepare_project(self.root, archives={})
        self.assertEqual(empty_result["layers"], [])

        bundle, archive = self._install_fixture(
            IRRADIATION_ARCHIVE,
            (IRRADIATION_ARCHIVE.rasters[0],),
        )
        (bundle / "verification.json").unlink()
        result = solar_project.prepare_project(self.root, archives={"irradiation": archive}, force=True)
        self.assertEqual(result["layers"], [])
        project = QgsProject.instance()
        project.clear()
        self.assertTrue(project.read(str(self.root / "solar.qgs")))
        self.assertEqual(len(project.mapLayers()), 0)

    def test_yield_products_are_not_published_even_when_verified(self) -> None:
        bundle, archive = self._install_fixture(YIELD_ARCHIVE, (YIELD_ARCHIVE.rasters[0],))
        result = solar_project.prepare_project(self.root, archives={"yield": archive})
        self.assertEqual(result["layers"], [])
        publication = json.loads((self.root / "solar-project.json").read_text())
        self.assertEqual(publication["products"], [])
        self.assertTrue(bundle.is_dir())

    def test_unmanaged_project_is_not_overwritten(self) -> None:
        self.root.mkdir(parents=True)
        project_path = self.root / "solar.qgs"
        project_path.write_text("manual project")
        with self.assertRaisesRegex(RuntimeError, "unmanaged"):
            solar_project.prepare_project(self.root, archives={})
        self.assertEqual(project_path.read_text(), "manual project")

    def test_non_object_publication_json_is_not_replaced(self) -> None:
        for index, content in enumerate(("null", "[]", '"text"', "7")):
            with self.subTest(root=content):
                root = self.root / f"invalid-publication-{index}"
                root.mkdir(parents=True)
                project_path = root / "solar.qgs"
                project_path.write_text("existing managed project bytes")
                attachments_path = root / "solar_attachments.zip"
                attachments_path.write_bytes(b"existing managed attachment bytes")
                publication_path = root / "solar-project.json"
                publication_path.write_text(content)
                self.assertFalse(solar_project._publication_is_current(root, []))
                with self.assertRaisesRegex(RuntimeError, "invalid solar project publication record"):
                    solar_project.prepare_project(root, archives={})
                self.assertEqual(project_path.read_text(), "existing managed project bytes")
                self.assertEqual(attachments_path.read_bytes(), b"existing managed attachment bytes")


if __name__ == "__main__":
    unittest.main()
