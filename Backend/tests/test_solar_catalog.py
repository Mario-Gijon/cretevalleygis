from __future__ import annotations

import asyncio
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from uuid import uuid4

import jwt
import numpy as np
from fastapi import FastAPI
from osgeo import gdal, osr

from app import auth as auth_module
from app.solar_catalog import SolarCatalog, router as solar_router
from solar_products import (
    ArchiveSpec,
    RasterSpec,
    ARCHIVES,
    PRODUCTS,
    SOLAR_STYLE_ID,
    SOLAR_WMS_URL,
    solar_style_metadata,
    solar_wms_layer_name,
)
from acquire_solar_products import (
    AcquisitionError,
    ByteBudget,
    acquire_product,
    validate_published_bundle,
    _write_json_atomic,
)


def asgi_get(app: FastAPI, path: str, *, cookie: str = "") -> tuple[int, bytes]:
    async def invoke() -> tuple[int, bytes]:
        scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "GET",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [(b"cookie", cookie.encode())] if cookie else [],
            "client": ("127.0.0.1", 12345),
            "server": ("testserver", 80),
        }
        sent = []
        first_request = True

        async def receive():
            nonlocal first_request
            if first_request:
                first_request = False
                return {"type": "http.request", "body": b"", "more_body": False}
            return {"type": "http.disconnect"}

        async def send(message):
            sent.append(message)

        await app(scope, receive, send)
        start = next(message for message in sent if message["type"] == "http.response.start")
        body = b"".join(message.get("body", b"") for message in sent if message["type"] == "http.response.body")
        return start["status"], body

    return asyncio.run(invoke())


class SolarCatalogTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.raster_path = self.root / "fixture.tif"
        self.raster_bytes = self._make_raster(self.raster_path)
        self.archive_bytes = self._zip_raster(self.raster_bytes)
        self.raster = RasterSpec(
            product_id="pvgis6.fixture.era5.horizontal.2014-2024",
            filename="fixture.tif",
            source="ERA5",
            variable="fixture_irradiation",
            plane="horizontal",
            catalog_unit="kWh/m²",
            expected_gdal_unit="kWh/m²/year",
            width=8,
            height=8,
            pixel_size_degrees=0.25,
            extent=(-1.0, -1.0, 1.0, 1.0),
            raster_bytes=len(self.raster_bytes),
            analytical_unit="kWh/m²/year",
            semantic_status="approved",
            semantic_rationale="Synthetic approved annual irradiation fixture.",
        )
        self.archive = ArchiveSpec(
            key="irradiation",
            title="Fixture annual irradiation",
            filename="fixture.zip",
            url="https://research-data.ec.europa.eu/records/fixture/files/fixture.zip",
            record_url="https://research-data.ec.europa.eu/records/fixture",
            bytes=len(self.archive_bytes),
            official_md5=hashlib.md5(self.archive_bytes).hexdigest(),
            reviewed_sha256=hashlib.sha256(self.archive_bytes).hexdigest(),
            catalog_description="Synthetic fixture",
            rasters=(self.raster,),
        )

    def tearDown(self) -> None:
        self.temporary.cleanup()

    def _make_raster(self, path: Path) -> bytes:
        dataset = gdal.GetDriverByName("GTiff").Create(str(path), 8, 8, 1, gdal.GDT_Float32)
        dataset.SetGeoTransform((-1.0, 0.25, 0.0, 1.0, 0.0, -0.25))
        spatial_ref = osr.SpatialReference()
        spatial_ref.ImportFromEPSG(4326)
        dataset.SetProjection(spatial_ref.ExportToWkt())
        dataset.SetMetadataItem("UNIT", "kWh/m²/year")
        dataset.SetMetadataItem("DESCRIPTION", "Synthetic annual irradiation")
        dataset.SetMetadataItem("AREA_OR_POINT", "Area")
        band = dataset.GetRasterBand(1)
        band.SetNoDataValue(-9999.0)
        values = np.arange(64, dtype=np.float32).reshape((8, 8))
        values[0, 0] = -9999.0
        band.WriteArray(values)
        band.FlushCache()
        dataset.FlushCache()
        dataset = None
        return path.read_bytes()

    def _zip_raster(self, raster_bytes: bytes, *, member_name: str = "fixture.tif") -> bytes:
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(member_name, raster_bytes)
        return output.getvalue()

    def _install(self, archive: ArchiveSpec | None = None):
        selected = archive or self.archive

        def downloader(spec, destination, budget):
            budget.consume(len(self.archive_bytes), "fixture archive")
            destination.write_bytes(self.archive_bytes)
            return {
                "filename": spec.filename,
                "url": spec.url,
                "bytes": spec.bytes,
                "bytes_downloaded_this_run": spec.bytes,
                "resumed_from_bytes": 0,
                "md5_official": spec.official_md5,
                "sha256_local_reviewed_pin": spec.reviewed_sha256,
            }

        return acquire_product(
            self.root / "install",
            selected,
            ByteBudget(100_000),
            ByteBudget(1_000_000),
            downloader=downloader,
        )

    def test_shared_catalog_has_eight_unique_stable_product_ids(self) -> None:
        self.assertEqual(len(PRODUCTS), 8)
        self.assertEqual(len({raster.product_id for archive in ARCHIVES.values() for raster in archive.rasters}), 8)
        self.assertEqual(set(PRODUCTS), {
            f"pvgis6.annual_irradiation.{source}.{plane}.2014-2024"
            for source in ("era5", "sarah3")
            for plane in ("horizontal", "optimal_surface_tilt")
        } | {
            f"pvgis6.pv_energy_yield.{source}.{plane}.2014-2024"
            for source in ("era5", "sarah3")
            for plane in ("horizontal", "optimal_surface_tilt")
        })
        self.assertEqual({archive.key for archive in ARCHIVES.values()}, {"irradiation", "yield"})
        cartographic_ids = {product_id for product_id, (_, raster) in PRODUCTS.items() if raster.cartographic_eligible}
        self.assertEqual(cartographic_ids, {
            f"pvgis6.annual_irradiation.{source}.{plane}.2014-2024"
            for source in ("era5", "sarah3")
            for plane in ("horizontal", "optimal_surface_tilt")
        })
        self.assertEqual(
            solar_wms_layer_name("pvgis6.annual_irradiation.era5.horizontal.2014-2024"),
            "solar_annual_irradiation_era5_horizontal_2014_2024",
        )
        with self.assertRaises(ValueError):
            solar_wms_layer_name("pvgis6.pv_energy_yield.era5.horizontal.2014-2024")

    def test_missing_root_lists_known_products_without_creating_storage(self) -> None:
        absent = self.root / "not-installed"
        catalog = SolarCatalog(absent, require_data_mount=False)
        with patch("acquire_solar_products.build_opener", side_effect=AssertionError("catalog attempted a download")):
            listed = catalog.products()
        self.assertEqual(len(listed.products), 8)
        self.assertTrue(all(product.availability.state == "not_installed" for product in listed.products))
        self.assertTrue(all(not product.analytical_eligible for product in listed.products))
        self.assertTrue(all(not product.cartographic.available for product in listed.products))
        self.assertEqual(
            {product.cartographic.status for product in listed.products if product.cartographic.eligible},
            {"raster_not_verified"},
        )
        self.assertTrue(all(not product.cartographic.eligible for product in listed.products if "yield" in product.id))
        self.assertFalse(absent.exists())

    def test_cartographic_availability_requires_matching_project_and_verified_bundle(self) -> None:
        root = self.root / "publication-root"
        product_id = "pvgis6.annual_irradiation.era5.horizontal.2014-2024"
        bundle = root.joinpath("PVGIS6", "1.0.0", "irradiation", "2014-2024")
        bundle.mkdir(parents=True)
        manifest_bytes = b'{"fixture":"verified irradiance bundle"}'
        (bundle / "manifest.json").write_bytes(manifest_bytes)
        project_bytes = b"<qgis project='solar-fixture'/>"
        (root / "solar.qgs").write_bytes(project_bytes)
        attachments_bytes = b"fixture project attachment"
        (root / "solar_attachments.zip").write_bytes(attachments_bytes)
        publication = {
            "generator": "cretevalleygis.prepare-solar-project.v1",
            "schema_version": 1,
            "project_file": "solar.qgs",
            "project_file_sha256": hashlib.sha256(project_bytes).hexdigest(),
            "project_attachments_file": "solar_attachments.zip",
            "project_attachments_sha256": hashlib.sha256(attachments_bytes).hexdigest(),
            "style_id": SOLAR_STYLE_ID,
            "style": solar_style_metadata(),
            "products": [{
                "id": product_id,
                "layer_name": solar_wms_layer_name(product_id),
                "bundle_manifest_sha256": hashlib.sha256(manifest_bytes).hexdigest(),
            }],
        }
        (root / "solar-project.json").write_text(json.dumps(publication))

        catalog = SolarCatalog(root, require_data_mount=False)
        verified = catalog._availability_result("installed_verified")
        with patch.object(catalog, "_availability", return_value=verified):
            response = catalog.products()
        published = next(item for item in response.products if item.id == product_id)
        self.assertTrue(published.cartographic.available)
        self.assertEqual(published.cartographic.status, "published")
        self.assertEqual(published.cartographic.wms_service_url, SOLAR_WMS_URL)
        self.assertEqual(published.cartographic.style_id, SOLAR_STYLE_ID)
        self.assertEqual(published.cartographic.legend.minimum, solar_style_metadata()["minimum"])
        yield_product = next(item for item in response.products if "yield" in item.id)
        self.assertEqual(yield_product.cartographic.status, "not_authorized")
        self.assertNotIn(str(root), response.model_dump_json())
        self.assertNotIn("sha256", response.model_dump_json())

        (root / "solar.qgs").write_bytes(b"<qgis project='changed'/>")
        with patch.object(catalog, "_availability", return_value=verified):
            stale_project = catalog.products()
        self.assertFalse(next(item for item in stale_project.products if item.id == product_id).cartographic.available)

        (root / "solar.qgs").write_bytes(project_bytes)
        (bundle / "manifest.json").write_bytes(b'{"fixture":"changed bundle"}')
        with patch.object(catalog, "_availability", return_value=verified):
            changed_bundle = catalog.products()
        self.assertFalse(next(item for item in changed_bundle.products if item.id == product_id).cartographic.available)

    def test_non_object_publication_json_is_a_valid_unavailable_catalog(self) -> None:
        product_id = "pvgis6.annual_irradiation.era5.horizontal.2014-2024"
        malformed_roots = ("null", "[]", '"text"', "7")
        verified = SolarCatalog(self.root, require_data_mount=False)._availability_result("installed_verified")
        for index, content in enumerate(malformed_roots):
            with self.subTest(root=content):
                root = self.root / f"publication-root-{index}"
                bundle = root.joinpath("PVGIS6", "1.0.0", "irradiation", "2014-2024")
                bundle.mkdir(parents=True)
                (bundle / "manifest.json").write_text('{"fixture":"verified irradiance bundle"}')
                (root / "solar.qgs").write_bytes(b"<qgis project='fixture'/>")
                (root / "solar_attachments.zip").write_bytes(b"fixture attachments")
                (root / "solar-project.json").write_text(content)
                catalog = SolarCatalog(root, require_data_mount=False)
                with patch.object(catalog, "_availability", return_value=verified):
                    response = catalog.products()
                self.assertEqual(len(response.products), 8)
                product = next(item for item in response.products if item.id == product_id)
                self.assertFalse(product.cartographic.available)
                self.assertEqual(product.cartographic.status, "publication_missing")
                self.assertEqual(product.availability.state, "installed_verified")
                self.assertNotIn("sha256", response.model_dump_json())

    def test_partial_staging_is_reported_as_incomplete(self) -> None:
        bundle = self.root / "PVGIS6" / "1.0.0" / "irradiation" / "2014-2024"
        stage = bundle.parent / ".solar-pvgis-staging-irradiation"
        stage.mkdir(parents=True)
        catalog = SolarCatalog(self.root, require_data_mount=False, archives={"irradiation": self.archive})
        self.assertEqual(catalog.products().products[0].availability.state, "installation_incomplete")

    def test_bundle_symlink_is_rejected_without_following_it(self) -> None:
        outside = self.root / "outside-bundle"
        outside.mkdir()
        bundle = self.root / "PVGIS6" / "1.0.0" / "irradiation" / "2014-2024"
        bundle.parent.mkdir(parents=True)
        bundle.symlink_to(outside, target_is_directory=True)
        catalog = SolarCatalog(self.root, require_data_mount=False, archives={"irradiation": self.archive})
        self.assertEqual(catalog.products().products[0].availability.state, "corrupt_or_incompatible")

    def test_valid_bundle_is_verified_and_unit_policy_is_separate_from_presence(self) -> None:
        bundle, manifest = self._install()
        self.assertTrue((bundle / "verification.json").is_file())
        self.assertEqual(len(manifest["assets"]), 1)
        validate_published_bundle(bundle, self.archive)
        catalog = SolarCatalog(self.root / "install", require_data_mount=False, archives={"irradiation": self.archive})
        product = catalog.products().products[0]
        self.assertEqual(product.availability.state, "installed_verified")
        self.assertEqual(product.semantic_status, "approved")
        self.assertTrue(product.analytical_eligible)
        self.assertEqual(manifest["assets"][0]["unit_status"], "semantically_approved_difference")
        self.assertEqual(product.geographic_extent.west, -1.0)
        self.assertEqual(product.nodata, -9999.0)
        self.assertEqual(product.resolution_kind, "published_grid_spacing")
        with patch("acquire_solar_products.validate_published_bundle", side_effect=AssertionError("full verification ran")):
            for _ in range(3):
                self.assertEqual(catalog.products().products[0].availability.state, "installed_verified")

    def test_unverified_semantic_product_is_installed_but_not_analytical(self) -> None:
        pending_raster = RasterSpec(
            **{
                **self.raster.__dict__,
                "product_id": "pvgis6.fixture_yield.era5.horizontal.2014-2024",
                "variable": "fixture_specific_yield",
                "catalog_unit": "kWh/kWp",
                "analytical_unit": None,
                "semantic_status": "pending_review",
                "semantic_rationale": "Catalog and raster units need review.",
            }
        )
        pending_archive = ArchiveSpec(**{**self.archive.__dict__, "rasters": (pending_raster,)})
        bundle, _ = self._install(pending_archive)
        catalog = SolarCatalog(self.root / "install", require_data_mount=False, archives={"irradiation": pending_archive})
        product = catalog.products().products[0]
        self.assertEqual(product.availability.state, "installed_verified")
        self.assertEqual(product.semantic_status, "pending_review")
        self.assertFalse(product.analytical_eligible)
        self.assertEqual(json.loads((bundle / "manifest.json").read_text())["assets"][0]["unit_status"], "pending_review")
        self.assertTrue(any("Analytical use is disabled" in warning for warning in product.warnings))
        self.assertTrue(bundle.is_dir())

    def test_original_must_match_the_member_inside_the_verified_zip(self) -> None:
        bundle, _ = self._install()
        original = bundle / "original" / self.raster.filename
        bytes_after_tamper = bytearray(original.read_bytes())
        bytes_after_tamper[-1] ^= 0x01
        original.write_bytes(bytes_after_tamper)
        with self.assertRaisesRegex(AcquisitionError, "does not match the verified source ZIP"):
            validate_published_bundle(bundle, self.archive)

    def test_duplicate_manifest_ids_are_rejected(self) -> None:
        bundle, _ = self._install()
        manifest_path = bundle / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest["assets"].append(dict(manifest["assets"][0]))
        manifest_path.write_text(json.dumps(manifest))
        with self.assertRaises(AcquisitionError):
            validate_published_bundle(bundle, self.archive)

    def test_missing_and_corrupt_manifests_are_rejected(self) -> None:
        bundle, _ = self._install()
        manifest_path = bundle / "manifest.json"
        manifest_bytes = manifest_path.read_bytes()
        manifest_path.unlink()
        with self.assertRaisesRegex(AcquisitionError, "no valid manifest"):
            validate_published_bundle(bundle, self.archive)
        manifest_path.write_text("{broken", encoding="utf-8")
        with self.assertRaisesRegex(AcquisitionError, "no valid manifest"):
            validate_published_bundle(bundle, self.archive)
        manifest_path.write_bytes(manifest_bytes)
        validate_published_bundle(bundle, self.archive)

    def test_incompatible_identity_and_incomplete_bundle_are_rejected(self) -> None:
        bundle, _ = self._install()
        manifest_path = bundle / "manifest.json"
        manifest_bytes = manifest_path.read_bytes()
        manifest = json.loads(manifest_bytes)
        manifest["assets"][0]["source_dataset"] = "SARAH3"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(AcquisitionError, "identity is incompatible"):
            validate_published_bundle(bundle, self.archive)

        manifest_path.write_bytes(manifest_bytes)
        manifest = json.loads(manifest_bytes)
        manifest["assets"][0]["unit_status"] = "consistent"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(AcquisitionError, "unit interpretation status is incompatible"):
            validate_published_bundle(bundle, self.archive)

        manifest_path.write_bytes(manifest_bytes)
        original = bundle / "original" / self.raster.filename
        original.unlink()
        with self.assertRaisesRegex(AcquisitionError, "original raster is missing"):
            validate_published_bundle(bundle, self.archive)

    def test_partial_semantic_identity_is_not_treated_as_legacy_manifest(self) -> None:
        bundle, _ = self._install()
        manifest_path = bundle / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        del manifest["assets"][0]["semantic_status"]
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        with self.assertRaisesRegex(AcquisitionError, "identity is incompatible"):
            validate_published_bundle(bundle, self.archive)

    def test_missing_verification_record_is_installed_but_unverified(self) -> None:
        bundle, _ = self._install()
        (bundle / "verification.json").unlink()
        catalog = SolarCatalog(self.root / "install", require_data_mount=False, archives={"irradiation": self.archive})
        self.assertEqual(catalog.products().products[0].availability.state, "installed_unverified")

    def test_manifest_paths_are_never_used_as_filesystem_paths(self) -> None:
        bundle, _ = self._install()
        manifest_path = bundle / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest["assets"][0]["source_filename"] = "../../outside.tif"
        manifest_path.write_text(json.dumps(manifest))
        with self.assertRaises(AcquisitionError):
            validate_published_bundle(bundle, self.archive)

    def test_symlink_outside_bundle_is_rejected(self) -> None:
        bundle, _ = self._install()
        prepared = bundle / "prepared" / "fixture.cog.tif"
        external = self.root / "outside.tif"
        external.write_bytes(prepared.read_bytes())
        prepared.unlink()
        prepared.symlink_to(external)
        with self.assertRaisesRegex(AcquisitionError, "symbolic link"):
            validate_published_bundle(bundle, self.archive)

    def test_acquisition_staging_symlink_is_rejected_before_download(self) -> None:
        root = self.root / "staging-root"
        stage = root / "PVGIS6" / "1.0.0" / "irradiation" / ".solar-pvgis-staging-irradiation"
        stage.mkdir(parents=True)
        outside = self.root / "outside-staging"
        outside.mkdir()
        (stage / "source").symlink_to(outside, target_is_directory=True)
        with self.assertRaisesRegex(AcquisitionError, "symbolic link"):
            acquire_product(
                root,
                self.archive,
                ByteBudget(100_000),
                ByteBudget(1_000_000),
                downloader=lambda *_: self.fail("download must not run through a symlink"),
            )
        self.assertEqual(list(outside.iterdir()), [])

    def test_atomic_manifest_writer_does_not_follow_symlink(self) -> None:
        destination = self.root / "manifest.json"
        external = self.root / "external.json"
        external.write_text("preserve", encoding="utf-8")
        destination.with_name(destination.name + ".tmp").symlink_to(external)
        with self.assertRaises(OSError):
            _write_json_atomic(destination, {"test": True})
        self.assertEqual(external.read_text(encoding="utf-8"), "preserve")

    def test_marker_invalidates_when_a_verified_asset_changes(self) -> None:
        bundle, _ = self._install()
        catalog = SolarCatalog(self.root / "install", require_data_mount=False, archives={"irradiation": self.archive})
        self.assertEqual(catalog.products().products[0].availability.state, "installed_verified")
        original = bundle / "original" / self.raster.filename
        original.write_bytes(original.read_bytes())
        self.assertEqual(catalog.products().products[0].availability.state, "corrupt_or_incompatible")

    def test_manifests_and_marker_do_not_expose_filesystem_paths(self) -> None:
        _, _ = self._install()
        catalog = SolarCatalog(self.root / "install", require_data_mount=False, archives={"irradiation": self.archive})
        serialized = catalog.products().model_dump_json()
        self.assertNotIn(str(self.root), serialized)
        self.assertNotIn("sha256", serialized)
        self.assertNotIn("/io/data", serialized)

    def test_incompatible_local_manifest_is_reported_without_leaking_details(self) -> None:
        bundle, _ = self._install()
        manifest_path = bundle / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        manifest["assets"][0]["source_filename"] = "/private/server/path.tif"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        catalog = SolarCatalog(self.root / "install", require_data_mount=False, archives={"irradiation": self.archive})
        response = catalog.products()
        self.assertEqual(response.products[0].availability.state, "corrupt_or_incompatible")
        self.assertNotIn(str(self.root), response.model_dump_json())
        self.assertNotIn("/private/server/path.tif", response.model_dump_json())

    def test_http_endpoint_requires_shared_dss_auth_and_has_openapi_contract(self) -> None:
        from app import solar_catalog as solar_catalog_module

        app = FastAPI()
        app.middleware("http")(auth_module.shared_auth_middleware)
        app.include_router(solar_router)
        previous_catalog = solar_catalog_module.solar_catalog
        solar_catalog_module.solar_catalog = SolarCatalog(
            self.root / "empty-api-root", require_data_mount=False
        )
        secret = "test-jwt-secret-for-solar-catalog"
        user_id = "a" * 24
        session_id = "c" * 24
        token = jwt.encode({
            "uid": user_id,
            "role": "user",
            "sid": session_id,
            "av": 0,
            "exp": 4_102_444_800,
        }, secret, algorithm="HS256")

        async def verify_session(subject, sid, version):
            self.assertEqual((subject, sid, version), (user_id, session_id, 0))
            return {"userId": user_id, "sessionId": session_id, "authVersion": 0, "role": "user"}

        try:
            with patch.dict(os.environ, {"DSS_JWT_SECRET": secret}), patch(
                "app.auth.verified_dss_session", new=verify_session
            ):
                self.assertEqual(asgi_get(app, "/api/solar/products")[0], 401)
                status, raw = asgi_get(app, "/api/solar/products", cookie=f"dssAccessToken={token}")
                self.assertEqual(status, 200, raw.decode())
                payload = json.loads(raw)
                self.assertEqual(payload["schema_version"], "1.0")
                from app.solar_zonal_statistics import ALGORITHM_VERSION
                self.assertEqual(payload["analysis_algorithm_version"], ALGORITHM_VERSION)
                self.assertEqual(len(payload["products"]), 8)
                required = {
                    "id", "source", "variable", "plane", "period", "catalog_unit", "geotiff_unit",
                    "analytical_unit", "semantic_status", "grid_resolution_degrees", "geographic_extent",
                    "nodata", "availability", "warnings", "analytical_eligible", "attribution", "provenance_url",
                }
                self.assertTrue(all(required.issubset(item) for item in payload["products"]))
                self.assertTrue(all(item["availability"]["state"] == "not_installed" for item in payload["products"]))
                self.assertTrue(all("pixels" not in item and "raster_values" not in item for item in payload["products"]))
                self.assertTrue(all("cartographic" in item for item in payload["products"]))
                self.assertTrue(all(not item["cartographic"]["available"] for item in payload["products"]))
                self.assertNotIn("/io/data", raw.decode())
                self.assertNotIn("sha256", raw.decode())
                self.assertIn("/api/solar/products", app.openapi()["paths"])
        finally:
            solar_catalog_module.solar_catalog = previous_catalog


if __name__ == "__main__":
    unittest.main()
