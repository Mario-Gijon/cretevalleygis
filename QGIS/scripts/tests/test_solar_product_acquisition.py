import hashlib
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from dataclasses import replace
from types import SimpleNamespace
from urllib.error import URLError
import zipfile

import numpy as np
from osgeo import gdal, osr

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import acquire_solar_products as solar


class FakeResponse(io.BytesIO):
    def __init__(self, content: bytes, *, content_length: int | None = None, status: int = 200, headers: dict | None = None, url: str = "https://research-data.ec.europa.eu/test.zip"):
        super().__init__(content)
        self.status = status
        self.headers = headers or {"Content-Length": str(content_length if content_length is not None else len(content))}
        self._url = url

    def geturl(self):
        return self._url


class FakeOpener:
    def __init__(self, response):
        self.response = response
        self.calls = 0
        self.requests = []

    def open(self, request, timeout=15):
        self.calls += 1
        self.requests.append(request)
        return self.response


class InterruptedResponse(FakeResponse):
    def __init__(self, content: bytes, *, bytes_before_error: int):
        super().__init__(content)
        self.bytes_before_error = bytes_before_error
        self.read_once = False

    def read(self, size: int = -1):
        if self.read_once:
            raise URLError("controlled connection interruption")
        self.read_once = True
        return super().read(min(size, self.bytes_before_error))


class SolarProductAcquisitionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.raster_path = self.root / "fixture.tif"
        self.raster_bytes = self._make_raster(self.raster_path)
        self.archive_bytes = self._zip_raster(self.raster_bytes)
        self.raster_spec = solar.RasterSpec(
            product_id="pvgis6.fixture.era5.horizontal.2014-2024",
            filename="fixture.tif",
            source="ERA5",
            variable="fixture_variable",
            plane="horizontal",
            catalog_unit="fixture-unit",
            expected_gdal_unit="fixture-unit",
            width=8,
            height=8,
            pixel_size_degrees=0.25,
            extent=(-1.0, -1.0, 1.0, 1.0),
            raster_bytes=len(self.raster_bytes),
        )
        self.archive_spec = solar.ArchiveSpec(
            key="irradiation",
            title="Fixture annual irradiation",
            filename="fixture.zip",
            url="https://research-data.ec.europa.eu/records/fixture/files/fixture.zip",
            record_url="https://research-data.ec.europa.eu/records/fixture",
            bytes=len(self.archive_bytes),
            official_md5=hashlib.md5(self.archive_bytes).hexdigest(),
            reviewed_sha256=hashlib.sha256(self.archive_bytes).hexdigest(),
            catalog_description="fixture",
            rasters=(self.raster_spec,),
        )

    def tearDown(self):
        self.temporary.cleanup()

    def _make_raster(self, path: Path, *, unit: str = "fixture-unit") -> bytes:
        driver = gdal.GetDriverByName("GTiff")
        dataset = driver.Create(str(path), 8, 8, 1, gdal.GDT_Float32)
        dataset.SetGeoTransform((-1.0, 0.25, 0.0, 1.0, 0.0, -0.25))
        spatial_ref = osr.SpatialReference()
        spatial_ref.ImportFromEPSG(4326)
        dataset.SetProjection(spatial_ref.ExportToWkt())
        dataset.SetMetadataItem("UNIT", unit)
        dataset.SetMetadataItem("DESCRIPTION", "Fixture values")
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

    @staticmethod
    def _zip_raster(raster_bytes: bytes, member: str = "fixture.tif") -> bytes:
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(member, raster_bytes)
        return output.getvalue()

    def _downloader(self, content: bytes | None = None, *, content_length: int | None = None, calls=None):
        opener = FakeOpener(FakeResponse(content if content is not None else self.archive_bytes, content_length=content_length))

        def download(spec, destination, budget):
            record = solar.download_archive(
                spec,
                destination,
                budget,
                opener=opener,
            )
            if calls is not None:
                calls.append(opener.calls)
            return record

        return download, opener

    def test_pinned_catalogue_has_distinct_products_and_source_checksums(self):
        irradiation = solar.ARCHIVES["irradiation"]
        yield_archive = solar.ARCHIVES["yield"]
        self.assertNotEqual(irradiation.url, yield_archive.url)
        self.assertNotEqual(irradiation.reviewed_sha256, yield_archive.reviewed_sha256)
        self.assertEqual(len({r.product_id for r in irradiation.rasters + yield_archive.rasters}), 8)
        self.assertTrue(all("2014-2024" in r.product_id for r in irradiation.rasters + yield_archive.rasters))
        self.assertEqual(irradiation.rasters[0].catalog_unit, "kWh/m²")
        self.assertEqual(irradiation.rasters[0].expected_gdal_unit, "kWh/m²/year")
        self.assertEqual(yield_archive.rasters[0].catalog_unit, "kWh/kWp")
        self.assertEqual(yield_archive.rasters[0].expected_gdal_unit, "kWh/year")
        warnings = solar._metadata_warnings(
            yield_archive.rasters[0],
            {"unit": "kWh/year", "description": "Average annual PV energy yield (updated)"},
        )
        self.assertIn("both are preserved", warnings[0].casefold())

    def test_official_https_allowlist_rejects_untrusted_resources(self):
        solar.validate_official_url("https://research-data.ec.europa.eu/records/test")
        for url in ("http://research-data.ec.europa.eu/file", "https://example.com/file"):
            with self.subTest(url=url), self.assertRaises(solar.AcquisitionError):
                solar.validate_official_url(url)
        handler = solar.OfficialHTTPSRedirectHandler()
        request = SimpleNamespace(full_url="https://research-data.ec.europa.eu/start")
        with self.assertRaises(solar.AcquisitionError):
            handler.redirect_request(request, None, 302, "Found", {}, "https://example.com/redirect")

    def test_download_verifies_published_md5_local_sha_and_zip(self):
        opener = FakeOpener(FakeResponse(self.archive_bytes))
        destination = self.root / "source" / self.archive_spec.filename
        record = solar.download_archive(self.archive_spec, destination, solar.ByteBudget(100_000), opener=opener)
        self.assertEqual(record["md5_official"], self.archive_spec.official_md5)
        self.assertEqual(record["sha256_local_reviewed_pin"], self.archive_spec.reviewed_sha256)
        self.assertEqual(record["bytes_downloaded_this_run"], len(self.archive_bytes))
        self.assertEqual(record["resumed_from_bytes"], 0)
        self.assertEqual(destination.read_bytes(), self.archive_bytes)
        self.assertFalse(destination.with_name(destination.name + ".part").exists())

    def test_incomplete_response_retains_partial_file_for_resume(self):
        spec = replace(self.archive_spec, bytes=len(self.archive_bytes) + 1)
        destination = self.root / "incomplete.zip"
        with self.assertRaises(solar.AcquisitionError):
            solar.download_archive(
                spec,
                destination,
                solar.ByteBudget(100_000),
                opener=FakeOpener(FakeResponse(self.archive_bytes, content_length=spec.bytes)),
            )
        self.assertFalse(destination.exists())
        self.assertEqual(destination.with_name(destination.name + ".part").read_bytes(), self.archive_bytes)

    def test_partial_download_resumes_with_verified_content_range(self):
        destination = self.root / "resumed.zip"
        partial = destination.with_name(destination.name + ".part")
        offset = len(self.archive_bytes) // 2
        partial.write_bytes(self.archive_bytes[:offset])
        remainder = self.archive_bytes[offset:]
        response = FakeResponse(
            remainder,
            status=206,
            headers={
                "Content-Length": str(len(remainder)),
                "Content-Range": f"bytes {offset}-{len(self.archive_bytes) - 1}/{len(self.archive_bytes)}",
            },
        )
        record = solar.download_archive(self.archive_spec, destination, solar.ByteBudget(100_000), opener=FakeOpener(response))
        self.assertEqual(record["resumed_from_bytes"], offset)
        self.assertEqual(record["bytes_downloaded_this_run"], len(remainder))
        self.assertEqual(destination.read_bytes(), self.archive_bytes)
        self.assertFalse(partial.exists())

    def test_server_ignoring_range_restarts_without_appending_duplicate_bytes(self):
        destination = self.root / "restart.zip"
        partial = destination.with_name(destination.name + ".part")
        offset = len(self.archive_bytes) // 2
        partial.write_bytes(self.archive_bytes[:offset])
        response = FakeResponse(self.archive_bytes, status=200)
        record = solar.download_archive(self.archive_spec, destination, solar.ByteBudget(100_000), opener=FakeOpener(response))
        self.assertEqual(record["resumed_from_bytes"], 0)
        self.assertEqual(record["bytes_downloaded_this_run"], len(self.archive_bytes))
        self.assertEqual(destination.read_bytes(), self.archive_bytes)

    def test_mid_transfer_interruption_resumes_and_counts_previous_bytes(self):
        destination = self.root / "interrupted.zip"
        partial = destination.with_name(destination.name + ".part")
        offset = len(self.archive_bytes) // 2
        first_budget = solar.ByteBudget(len(self.archive_bytes))
        with self.assertRaises(URLError):
            solar.download_archive(
                self.archive_spec,
                destination,
                first_budget,
                opener=FakeOpener(InterruptedResponse(self.archive_bytes, bytes_before_error=offset)),
            )
        self.assertEqual(partial.read_bytes(), self.archive_bytes[:offset])
        self.assertEqual(first_budget.used, offset)

        remainder = self.archive_bytes[offset:]
        retry_opener = FakeOpener(
            FakeResponse(
                remainder,
                status=206,
                headers={
                    "Content-Length": str(len(remainder)),
                    "Content-Range": f"bytes {offset}-{len(self.archive_bytes) - 1}/{len(self.archive_bytes)}",
                },
            )
        )
        retry_budget = solar.ByteBudget(len(self.archive_bytes))
        record = solar.download_archive(
            self.archive_spec,
            destination,
            retry_budget,
            opener=retry_opener,
        )
        self.assertEqual(retry_opener.requests[0].get_header("Range"), f"bytes={offset}-")
        self.assertEqual(record["resumed_from_bytes"], offset)
        self.assertEqual(record["bytes_downloaded_this_run"], len(remainder))
        self.assertEqual(retry_budget.used, len(self.archive_bytes))
        self.assertEqual(destination.read_bytes(), self.archive_bytes)

    def test_resumed_archive_bytes_reduce_the_new_run_download_budget(self):
        destination = self.root / "budgeted-resume.zip"
        partial = destination.with_name(destination.name + ".part")
        offset = len(self.archive_bytes) // 2
        partial.write_bytes(self.archive_bytes[:offset])
        opener = FakeOpener(FakeResponse(self.archive_bytes[offset:]))
        budget = solar.ByteBudget(len(self.archive_bytes) - 1)
        with self.assertRaises(solar.AcquisitionError):
            solar.download_archive(self.archive_spec, destination, budget, opener=opener)
        self.assertEqual(opener.calls, 0)
        self.assertEqual(budget.used, offset)

    def test_transfer_time_limit_removes_partial_file(self):
        destination = self.root / "timeout.zip"
        with self.assertRaises(TimeoutError):
            solar.download_archive(
                self.archive_spec,
                destination,
                solar.ByteBudget(100_000),
                opener=FakeOpener(FakeResponse(self.archive_bytes)),
                timeout_seconds=-1,
            )
        self.assertFalse(destination.exists())
        self.assertFalse(destination.with_name(destination.name + ".part").exists())

    def test_corrupt_zip_is_rejected_after_checksums(self):
        content = b"not a zip"
        spec = replace(
            self.archive_spec,
            bytes=len(content),
            official_md5=hashlib.md5(content).hexdigest(),
            reviewed_sha256=hashlib.sha256(content).hexdigest(),
        )
        destination = self.root / "corrupt.zip"
        with self.assertRaises(solar.AcquisitionError):
            solar.download_archive(spec, destination, solar.ByteBudget(100_000), opener=FakeOpener(FakeResponse(content)))
        self.assertFalse(destination.exists())

    def test_byte_budget_stops_excess_before_request(self):
        opener = FakeOpener(FakeResponse(self.archive_bytes))
        with self.assertRaises(solar.AcquisitionError):
            solar.download_archive(self.archive_spec, self.root / "too-large.zip", solar.ByteBudget(1), opener=opener)
        self.assertEqual(opener.calls, 0)

    def test_zip_path_traversal_is_rejected_before_extraction(self):
        unsafe_zip = self.root / "unsafe.zip"
        unsafe_zip.write_bytes(self._zip_raster(self.raster_bytes, "../fixture.tif"))
        spec = replace(self.archive_spec, bytes=unsafe_zip.stat().st_size)
        destination = self.root / "unsafe-extracted"
        with self.assertRaises(solar.AcquisitionError):
            solar.extract_rasters(unsafe_zip, destination, spec, solar.ByteBudget(100_000))
        self.assertFalse(destination.exists())
        self.assertFalse((self.root.parent / "fixture.tif").exists())

    def test_extraction_limit_is_checked_before_writing_raster(self):
        archive = self.root / "valid.zip"
        archive.write_bytes(self.archive_bytes)
        destination = self.root / "limited-extracted"
        with self.assertRaises(solar.AcquisitionError):
            solar.extract_rasters(archive, destination, self.archive_spec, solar.ByteBudget(len(self.raster_bytes) - 1))
        self.assertFalse(destination.exists())

    def test_gdal_metadata_is_validated_and_bad_unit_rejected(self):
        metadata = solar.validate_raster(self.raster_path, self.raster_spec)
        self.assertEqual(metadata["crs_epsg"], "4326")
        self.assertEqual(metadata["data_type"], "Float32")
        self.assertEqual(metadata["nodata"], -9999.0)
        self.assertEqual(metadata["pixel_size_degrees"], 0.25)
        bad_path = self.root / "wrong-unit.tif"
        self._make_raster(bad_path, unit="wrong-unit")
        with self.assertRaises(solar.AcquisitionError):
            solar.validate_raster(bad_path, self.raster_spec)

    def test_cog_preserves_every_native_value_and_grid(self):
        prepared = self.root / "fixture.cog.tif"
        record = solar.prepare_cog(self.raster_path, prepared, self.raster_spec)
        self.assertTrue(record["native_values_exact"])
        metadata = solar.validate_raster(prepared, self.raster_spec, require_cog=True)
        self.assertEqual(metadata["block_size"], [512, 512])
        self.assertEqual(solar.sha256_file(prepared), record["sha256"])

    def test_bundle_manifest_and_product_identity_are_valid(self):
        downloader, _ = self._downloader()
        bundle, manifest = solar.acquire_product(
            self.root / "data",
            self.archive_spec,
            solar.ByteBudget(100_000),
            solar.ByteBudget(1_000_000),
            downloader=downloader,
        )
        self.assertEqual(manifest["manifest_schema_version"], 1)
        self.assertEqual(manifest["assets"][0]["product_id"], self.raster_spec.product_id)
        self.assertTrue(manifest["assets"][0]["prepared"]["native_values_exact"])
        self.assertEqual(json.loads((bundle / "manifest.json").read_text())["archive_key"], "irradiation")
        self.assertEqual(solar.validate_published_bundle(bundle, self.archive_spec)["archive_key"], "irradiation")

    def test_existing_checksum_is_verified_before_bundle_reuse(self):
        calls = []
        downloader, _ = self._downloader(calls=calls)
        budget = solar.ByteBudget(100_000)
        output_budget = solar.ByteBudget(1_000_000)
        bundle, _ = solar.acquire_product(self.root / "data", self.archive_spec, budget, output_budget, downloader=downloader)
        damaged = bundle / "original" / self.raster_spec.filename
        damaged.write_bytes(damaged.read_bytes() + b"x")
        with self.assertRaises(solar.AcquisitionError):
            solar.validate_published_bundle(bundle, self.archive_spec)

    def test_repeated_acquisition_reuses_verified_bundle_without_download(self):
        calls = []
        downloader, opener = self._downloader(calls=calls)
        root = self.root / "data"
        solar.acquire_product(root, self.archive_spec, solar.ByteBudget(100_000), solar.ByteBudget(1_000_000), downloader=downloader)
        first_download_count = opener.calls
        reused, manifest = solar.acquire_product(root, self.archive_spec, solar.ByteBudget(100_000), solar.ByteBudget(1_000_000), downloader=lambda *_: self.fail("unexpected download"))
        self.assertTrue((reused / "manifest.json").is_file())
        self.assertEqual(manifest["archive_key"], "irradiation")
        self.assertEqual(opener.calls, first_download_count)


if __name__ == "__main__":
    gdal.UseExceptions()
    unittest.main()
