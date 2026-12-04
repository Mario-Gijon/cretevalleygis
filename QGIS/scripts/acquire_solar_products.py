#!/usr/bin/env python3
"""Acquire the pinned PVGIS 6 annual raster products into an authorized data root.

Run manually in the pinned QGIS Server image. This script is never called during
application startup and only accepts product keys from the built-in catalogue.
"""

from __future__ import annotations

import argparse
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import time
from typing import Callable, Iterable
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import zipfile

import numpy as np
from osgeo import gdal, osr
from solar_products import (
    ATTRIBUTION,
    ARCHIVES,
    DATASET_RELEASE,
    LICENSE,
    OFFICIAL_HOST,
    PERIOD,
    PROVIDER_PRODUCT,
    PUBLISHER,
    PVGIS_VERSION,
    ArchiveSpec,
    RasterSpec,
    bundle_relative_parts,
    create_verification_record,
    product_identity,
    safe_bundle_file,
    validate_manifest_identity,
)

gdal.UseExceptions()


DOWNLOAD_TIMEOUT_SECONDS = 180
MAX_DOWNLOAD_BYTES = 100 * 1024 * 1024
MAX_EXTRACTED_PREPARED_BYTES = 512 * 1024 * 1024
PREPARED_OPTIONS = [
    "COMPRESS=DEFLATE",
    "PREDICTOR=FLOATING_POINT",
    "BLOCKSIZE=512",
    "RESAMPLING=AVERAGE",
    "BIGTIFF=IF_SAFER",
]


COVERAGE_PROBES = {
    "Jaen, Spain": (-3.7849, 37.7796),
    "Crete, Greece": (24.81, 35.24),
    "Marrakech, Morocco": (-7.99, 31.63),
    "Santiago, Chile": (-70.67, -33.45),
    "Sydney, Australia": (151.21, -33.87),
    "Jakarta, Indonesia": (106.8, -6.2),
    "Ottawa, Canada": (-75.69, 45.42),
    "Mediterranean sea": (27.0, 35.0),
    "Spain-France border vicinity": (-1.75, 43.0),
    "France side": (-1.55, 43.0),
    "Ceuta vicinity": (-5.3, 35.9),
    "Northern Morocco": (-5.5, 35.8),
}


class AcquisitionError(RuntimeError):
    """An expected acquisition or validation error with a safe message."""


@dataclass
class ByteBudget:
    limit: int
    used: int = 0
    transferred_by_path: dict[str, int] = field(default_factory=dict)

    @property
    def available(self) -> int:
        return max(0, self.limit - self.used)

    def consume(self, amount: int, label: str) -> None:
        if amount < 0 or self.used + amount > self.limit:
            raise AcquisitionError(f"{label} exceeds the configured byte budget")
        self.used += amount

    def account_existing_transfer(self, path: Path, size: int, label: str) -> None:
        """Count bytes in a resumed partial that were fetched by an earlier run."""
        key = str(path.absolute())
        already_counted = self.transferred_by_path.get(key, 0)
        if size > already_counted:
            self.consume(size - already_counted, label)
            self.transferred_by_path[key] = size

    def consume_transfer(self, path: Path, amount: int, label: str) -> None:
        self.consume(amount, label)
        key = str(path.absolute())
        self.transferred_by_path[key] = self.transferred_by_path.get(key, 0) + amount


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def md5_file(path: Path) -> str:
    digest = hashlib.md5()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def validate_official_url(url: str) -> None:
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.hostname != OFFICIAL_HOST:
        raise AcquisitionError("catalogue URL is not an approved official HTTPS source")


class OfficialHTTPSRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        validate_official_url(newurl)
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _validate_final_response_url(url: str) -> None:
    validate_official_url(url)


def download_archive(
    spec: ArchiveSpec,
    destination: Path,
    byte_budget: ByteBudget,
    *,
    opener=None,
    timeout_seconds: int = DOWNLOAD_TIMEOUT_SECONDS,
) -> dict:
    validate_official_url(spec.url)
    destination.parent.mkdir(parents=True, exist_ok=True)
    partial = destination.with_name(destination.name + ".part")
    if destination.is_symlink() or partial.is_symlink():
        raise AcquisitionError("solar archive paths must not be symbolic links")
    if destination.is_file():
        if (
            destination.stat().st_size == spec.bytes
            and md5_file(destination) == spec.official_md5
            and sha256_file(destination) == spec.reviewed_sha256
            and zipfile.is_zipfile(destination)
        ):
            return {
                "filename": spec.filename,
                "url": spec.url,
                "bytes": spec.bytes,
                "bytes_downloaded_this_run": 0,
                "resumed_from_bytes": spec.bytes,
                "md5_official": spec.official_md5,
                "sha256_local_reviewed_pin": spec.reviewed_sha256,
                "checksum_authority": {
                    "md5": "published by the JRC Research Data Repository",
                    "sha256": "calculated locally during 04C.1A; not publisher-supplied",
                },
            }
        destination.unlink()
    opener = opener or build_opener(OfficialHTTPSRedirectHandler())
    offset = partial.stat().st_size if partial.is_file() else 0
    if offset > spec.bytes:
        partial.unlink(missing_ok=True)
        offset = 0
    byte_budget.account_existing_transfer(partial, offset, f"{spec.key} archive")

    md5 = hashlib.md5()
    sha256 = hashlib.sha256()
    if offset:
        with partial.open("rb") as existing:
            for block in iter(lambda: existing.read(1024 * 1024), b""):
                md5.update(block)
                sha256.update(block)

    def verified_record(downloaded: int, resumed_from: int) -> dict:
        if partial.stat().st_size != spec.bytes:
            raise AcquisitionError(f"{spec.key} download is incomplete")
        if md5.hexdigest() != spec.official_md5:
            partial.unlink(missing_ok=True)
            raise AcquisitionError(f"{spec.key} official MD5 verification failed")
        if sha256.hexdigest() != spec.reviewed_sha256:
            partial.unlink(missing_ok=True)
            raise AcquisitionError(f"{spec.key} locally reviewed SHA-256 pin did not match")
        if not zipfile.is_zipfile(partial):
            partial.unlink(missing_ok=True)
            raise AcquisitionError(f"{spec.key} response is not a valid ZIP archive")
        os.replace(partial, destination)
        return {
            "filename": spec.filename,
            "url": spec.url,
            "bytes": spec.bytes,
            "bytes_downloaded_this_run": downloaded,
            "resumed_from_bytes": resumed_from,
            "md5_official": md5.hexdigest(),
            "sha256_local_reviewed_pin": sha256.hexdigest(),
            "checksum_authority": {
                "md5": "published by the JRC Research Data Repository",
                "sha256": "calculated locally during 04C.1A; not publisher-supplied",
            },
        }

    if offset == spec.bytes:
        return verified_record(0, offset)
    if byte_budget.available < spec.bytes - offset:
        raise AcquisitionError(f"{spec.key} exceeds the remaining download budget")

    headers = {"User-Agent": "CreteValleyGIS/0.4C.1A (PVGIS raster acquisition)"}
    if offset:
        headers["Range"] = f"bytes={offset}-"
    request = Request(spec.url, headers=headers)
    resumed_from = offset
    received = offset
    downloaded = 0
    started = time.monotonic()
    preserve_partial = True
    try:
        response = opener.open(request, timeout=15)
        with response:
            _validate_final_response_url(response.geturl())
            status = getattr(response, "status", 200)
            content_length = response.headers.get("Content-Length")
            if status == 206 and offset:
                content_range = response.headers.get("Content-Range", "")
                match = re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)", content_range)
                if not match:
                    raise AcquisitionError(f"{spec.key} has an invalid Content-Range")
                start, end, total = map(int, match.groups())
                if start != offset or end < start or end >= spec.bytes or total != spec.bytes:
                    raise AcquisitionError(f"{spec.key} resumed range differs from its pinned size")
                response_bytes = end - start + 1
                if content_length and int(content_length) != response_bytes:
                    raise AcquisitionError(f"{spec.key} resumed Content-Length disagrees with Content-Range")
                mode = "ab"
            elif status == 200:
                if content_length and int(content_length) != spec.bytes:
                    raise AcquisitionError(f"{spec.key} Content-Length differs from its pinned size")
                if byte_budget.available < spec.bytes:
                    raise AcquisitionError(f"{spec.key} full response exceeds the remaining download budget")
                if offset:
                    md5 = hashlib.md5()
                    sha256 = hashlib.sha256()
                received = 0
                resumed_from = 0
                response_bytes = spec.bytes
                mode = "wb"
            else:
                raise AcquisitionError(f"{spec.key} returned an unexpected HTTP status")
            with partial.open(mode) as output:
                while downloaded < response_bytes:
                    if time.monotonic() - started > timeout_seconds:
                        raise TimeoutError(f"{spec.key} transfer exceeded its time limit")
                    read_size = min(1024 * 1024, byte_budget.available, response_bytes - downloaded)
                    if read_size <= 0:
                        raise AcquisitionError(f"{spec.key} exceeds the remaining download budget")
                    chunk = response.read(read_size)
                    if not chunk:
                        break
                    byte_budget.consume_transfer(partial, len(chunk), f"{spec.key} archive")
                    downloaded += len(chunk)
                    received += len(chunk)
                    if received > spec.bytes:
                        preserve_partial = False
                        raise AcquisitionError(f"{spec.key} exceeded its pinned file size")
                    output.write(chunk)
                    md5.update(chunk)
                    sha256.update(chunk)
                output.flush()
                os.fsync(output.fileno())
        if received != spec.bytes or downloaded != response_bytes:
            raise AcquisitionError(f"{spec.key} download is incomplete ({received}/{spec.bytes} bytes)")
        return verified_record(downloaded, resumed_from)
    except Exception:
        if not preserve_partial or not partial.exists() or partial.stat().st_size == 0:
            partial.unlink(missing_ok=True)
        raise


def _safe_zip_member(info: zipfile.ZipInfo) -> PurePosixPath:
    path = PurePosixPath(info.filename)
    mode = (info.external_attr >> 16) & 0xFFFF
    if path.is_absolute() or ".." in path.parts or "\\" in info.filename or stat.S_ISLNK(mode):
        raise AcquisitionError("ZIP contains an unsafe path")
    if not info.filename or info.is_dir():
        raise AcquisitionError("ZIP contains an unexpected directory entry")
    return path


def extract_rasters(
    archive_path: Path,
    destination: Path,
    spec: ArchiveSpec,
    output_budget: ByteBudget,
) -> dict[str, Path]:
    expected = {raster.filename: raster for raster in spec.rasters}
    destination.mkdir(parents=True, exist_ok=False)
    extracted_total = 0
    try:
        with zipfile.ZipFile(archive_path) as archive:
            members = archive.infolist()
            seen: set[str] = set()
            for member in members:
                member_path = _safe_zip_member(member)
                name = member_path.name
                if member_path.as_posix() != name or name not in expected or name in seen:
                    raise AcquisitionError("ZIP entries do not match the pinned PVGIS file list")
                if member.file_size != expected[name].raster_bytes:
                    raise AcquisitionError(f"{name} size differs from the reviewed archive")
                extracted_total += member.file_size
                seen.add(name)
            if seen != set(expected):
                raise AcquisitionError("ZIP is missing one or more pinned raster files")
            output_budget.consume(extracted_total, f"{spec.key} extracted rasters")
            extracted: dict[str, Path] = {}
            for member in members:
                target = destination / PurePosixPath(member.filename).name
                with archive.open(member) as source, target.open("xb") as output:
                    shutil.copyfileobj(source, output, 1024 * 1024)
                    output.flush()
                    os.fsync(output.fileno())
                if target.stat().st_size != expected[target.name].raster_bytes:
                    raise AcquisitionError(f"{target.name} extracted with an unexpected size")
                extracted[target.name] = target
        return extracted
    except (zipfile.BadZipFile, OSError, RuntimeError) as error:
        shutil.rmtree(destination, ignore_errors=True)
        if isinstance(error, AcquisitionError):
            raise
        raise AcquisitionError("ZIP extraction or CRC validation failed") from error
    except Exception:
        shutil.rmtree(destination, ignore_errors=True)
        raise


def _raster_metadata(path: Path) -> dict:
    dataset = gdal.Open(str(path), gdal.GA_ReadOnly)
    if dataset is None:
        raise AcquisitionError(f"GDAL cannot open {path.name}")
    band = dataset.GetRasterBand(1)
    spatial_ref = dataset.GetSpatialRef()
    if spatial_ref:
        spatial_ref.AutoIdentifyEPSG()
    values = {
        "driver": dataset.GetDriver().ShortName,
        "crs_epsg": spatial_ref.GetAuthorityCode(None) if spatial_ref else None,
        "width": dataset.RasterXSize,
        "height": dataset.RasterYSize,
        "band_count": dataset.RasterCount,
        "data_type": gdal.GetDataTypeName(band.DataType),
        "geotransform": list(dataset.GetGeoTransform()),
        "nodata": band.GetNoDataValue(),
        "mask_flags": band.GetMaskFlags(),
        "scale": band.GetScale(),
        "offset": band.GetOffset(),
        "unit": dataset.GetMetadataItem("UNIT") or band.GetUnitType() or None,
        "description": dataset.GetMetadataItem("DESCRIPTION"),
        "area_or_point": dataset.GetMetadataItem("AREA_OR_POINT"),
        "image_structure": dataset.GetMetadata("IMAGE_STRUCTURE"),
        "compression": (dataset.GetMetadata("IMAGE_STRUCTURE") or {}).get("COMPRESSION", "NONE"),
        "block_size": list(band.GetBlockSize()),
        "overview_count": band.GetOverviewCount(),
        "band_metadata": band.GetMetadata(),
    }
    dataset = None
    return values


def validate_raster(path: Path, spec: RasterSpec, *, require_cog: bool = False) -> dict:
    metadata = _raster_metadata(path)
    expected_gt = (
        spec.extent[0], spec.pixel_size_degrees, 0.0,
        spec.extent[3], 0.0, -spec.pixel_size_degrees,
    )
    if metadata["driver"] != "GTiff" or metadata["crs_epsg"] != spec.crs_epsg:
        raise AcquisitionError(f"{path.name} is not a WGS84 GeoTIFF")
    if (
        metadata["width"] != spec.width
        or metadata["height"] != spec.height
        or metadata["band_count"] != spec.band_count
    ):
        raise AcquisitionError(f"{path.name} dimensions or band count differ from the reviewed raster")
    if metadata["data_type"] != spec.data_type or metadata["nodata"] != spec.nodata:
        raise AcquisitionError(f"{path.name} type or NoData differs from the reviewed raster")
    if metadata["mask_flags"] != 8 or metadata["area_or_point"] != spec.pixel_interpretation:
        raise AcquisitionError(f"{path.name} mask or pixel interpretation differs from the reviewed raster")
    if not math.isclose(spec.width * spec.pixel_size_degrees, spec.extent[2] - spec.extent[0], abs_tol=1e-10):
        raise AcquisitionError(f"{path.name} expected width and extent are inconsistent")
    if not math.isclose(spec.height * spec.pixel_size_degrees, spec.extent[3] - spec.extent[1], abs_tol=1e-10):
        raise AcquisitionError(f"{path.name} expected height and extent are inconsistent")
    if any(not math.isclose(actual, expected, abs_tol=1e-12) for actual, expected in zip(metadata["geotransform"], expected_gt)):
        raise AcquisitionError(f"{path.name} geotransform differs from the reviewed raster")
    unit = metadata["unit"]
    if unit != spec.expected_gdal_unit:
        raise AcquisitionError(f"{path.name} unit tag differs from the reviewed raster")
    if metadata["scale"] is not None or metadata["offset"] is not None:
        raise AcquisitionError(f"{path.name} contains an unexpected scale or offset")
    if require_cog and metadata["image_structure"].get("LAYOUT") != "COG":
        raise AcquisitionError(f"{path.name} is not recognized as a Cloud Optimized GeoTIFF")
    metadata["extent_wgs84"] = list(spec.extent)
    metadata["pixel_size_degrees"] = spec.pixel_size_degrees
    metadata["mask_semantics"] = "GDAL NoData-derived mask" if metadata["mask_flags"] == 8 else "GDAL mask flags recorded"
    return metadata


def sample_raster(path: Path, spec: RasterSpec) -> dict:
    dataset = gdal.Open(str(path), gdal.GA_ReadOnly)
    band = dataset.GetRasterBand(1)
    transform = dataset.GetGeoTransform()
    samples = {}
    for label, (longitude, latitude) in COVERAGE_PROBES.items():
        pixel_x = int(math.floor((longitude - transform[0]) / transform[1]))
        pixel_y = int(math.floor((latitude - transform[3]) / transform[5]))
        if not (0 <= pixel_x < dataset.RasterXSize and 0 <= pixel_y < dataset.RasterYSize):
            samples[label] = {"inside_extent": False, "valid": False}
            continue
        value = float(band.ReadAsArray(pixel_x, pixel_y, 1, 1)[0, 0])
        mask = int(band.GetMaskBand().ReadAsArray(pixel_x, pixel_y, 1, 1)[0, 0])
        valid = math.isfinite(value) and value != band.GetNoDataValue() and mask > 0
        samples[label] = {
            "inside_extent": True,
            "valid": bool(valid),
            "value": value if math.isfinite(value) else None,
            "pixel": [pixel_x, pixel_y],
        }
    center_x = int(math.floor((24.81 - transform[0]) / transform[1]))
    center_y = int(math.floor((35.24 - transform[3]) / transform[5]))
    xoff = max(0, min(dataset.RasterXSize - 64, center_x - 32))
    yoff = max(0, min(dataset.RasterYSize - 64, center_y - 32))
    array = band.ReadAsArray(xoff, yoff, min(64, dataset.RasterXSize), min(64, dataset.RasterYSize)).astype("float64")
    valid = np.isfinite(array) & (array != band.GetNoDataValue())
    valid &= band.GetMaskBand().ReadAsArray(xoff, yoff, array.shape[1], array.shape[0]) > 0
    values = array[valid]
    window = {
        "origin_pixel": [xoff, yoff],
        "size": [int(array.shape[1]), int(array.shape[0])],
        "valid_count": int(values.size),
    }
    if values.size:
        window.update({
            "min": float(values.min()),
            "max": float(values.max()),
            "mean": float(values.mean()),
            "stddev_population": float(values.std()),
        })
    dataset = None
    return {"points": samples, "sample_window_near_crete": window}


def sha256_equal_native_pixels(source_path: Path, prepared_path: Path) -> bool:
    source = gdal.Open(str(source_path), gdal.GA_ReadOnly)
    prepared = gdal.Open(str(prepared_path), gdal.GA_ReadOnly)
    if (
        source.RasterXSize != prepared.RasterXSize
        or source.RasterYSize != prepared.RasterYSize
        or source.RasterCount != prepared.RasterCount
        or source.GetGeoTransform() != prepared.GetGeoTransform()
        or source.GetProjection() != prepared.GetProjection()
    ):
        return False
    source_band = source.GetRasterBand(1)
    prepared_band = prepared.GetRasterBand(1)
    if source_band.GetNoDataValue() != prepared_band.GetNoDataValue():
        return False
    for yoff in range(0, source.RasterYSize, 128):
        height = min(128, source.RasterYSize - yoff)
        original_values = source_band.ReadAsArray(0, yoff, source.RasterXSize, height)
        prepared_values = prepared_band.ReadAsArray(0, yoff, prepared.RasterXSize, height)
        if not np.array_equal(original_values, prepared_values, equal_nan=True):
            return False
    source = None
    prepared = None
    return True


def prepare_cog(source_path: Path, prepared_path: Path, spec: RasterSpec) -> dict:
    partial = prepared_path.with_name(prepared_path.name + ".part")
    source = gdal.Open(str(source_path), gdal.GA_ReadOnly)
    options = gdal.TranslateOptions(format="COG", creationOptions=PREPARED_OPTIONS)
    result = gdal.Translate(str(partial), source, options=options)
    source = None
    if result is None:
        partial.unlink(missing_ok=True)
        raise AcquisitionError(f"GDAL could not prepare {source_path.name}")
    result = None
    if not sha256_equal_native_pixels(source_path, partial):
        partial.unlink(missing_ok=True)
        raise AcquisitionError(f"Prepared values or georeferencing changed for {source_path.name}")
    validate_raster(partial, spec, require_cog=True)
    with partial.open("rb") as prepared:
        os.fsync(prepared.fileno())
    os.replace(partial, prepared_path)
    return {
        "filename": prepared_path.name,
        "bytes": prepared_path.stat().st_size,
        "sha256": sha256_file(prepared_path),
        "format": "COG",
        "creation_options": PREPARED_OPTIONS,
        "overview_role": "cartographic representation only; never used for zonal analysis",
        "native_values_exact": True,
    }


def _metadata_warnings(raster: RasterSpec, actual: dict, *, legacy_manifest: bool = False) -> list[str]:
    warnings = []
    if raster.catalog_unit != raster.expected_gdal_unit:
        if not legacy_manifest and raster.semantic_status == "approved":
            warnings.append(
                f"JRC distribution describes {raster.catalog_unit}; GeoTIFF UNIT tag is "
                f"{raster.expected_gdal_unit}. The approved annual interpretation preserves "
                "both source labels and does not change pixel values."
            )
        elif not legacy_manifest:
            warnings.append(
                f"JRC distribution describes {raster.catalog_unit}; GeoTIFF UNIT tag is "
                f"{raster.expected_gdal_unit}. Both are preserved; analytical use remains disabled."
            )
        else:
            warnings.append(
                f"JRC distribution describes {raster.catalog_unit}; GeoTIFF UNIT tag is "
                f"{raster.expected_gdal_unit}. Both are preserved; resolve before analytical criteria."
            )
    description = (actual.get("description") or "").casefold()
    if raster.plane == "horizontal" and "inclined" in description:
        warnings.append(
            "GeoTIFF DESCRIPTION says 'inclined' while this file is the horizontal subset "
            "in the JRC distribution; plane identity follows the distribution record and filename."
        )
    return warnings


def _unit_status(raster: RasterSpec, actual: dict, *, legacy_manifest: bool = False) -> str:
    if raster.catalog_unit == actual.get("unit"):
        return "consistent"
    if legacy_manifest:
        return "metadata_discrepancy"
    return "semantically_approved_difference" if raster.semantic_status == "approved" else "pending_review"


def _write_json_atomic(path: Path, value: dict) -> None:
    temporary = path.with_name(path.name + ".tmp")
    flags = os.O_WRONLY | os.O_CREAT | getattr(os, "O_NONBLOCK", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0)
    descriptor = os.open(temporary, flags, 0o600)
    with os.fdopen(descriptor, "w", encoding="utf-8") as output:
        metadata = os.fstat(output.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1:
            raise AcquisitionError("atomic manifest target is not a private regular file")
        output.seek(0)
        output.truncate()
        json.dump(value, output, indent=2, sort_keys=True, ensure_ascii=False)
        output.write("\n")
        output.flush()
        os.fsync(output.fileno())
    os.replace(temporary, path)


def _target_directory(root: Path, spec: ArchiveSpec) -> Path:
    return root.joinpath(*bundle_relative_parts(spec))


def _coverage_matches(actual: dict, expected: dict) -> bool:
    if not isinstance(expected, dict) or set(actual) != set(expected):
        return False
    if actual.get("points") != expected.get("points"):
        return False
    actual_window = actual.get("sample_window_near_crete")
    expected_window = expected.get("sample_window_near_crete")
    if not isinstance(actual_window, dict) or not isinstance(expected_window, dict):
        return False
    for key in ("origin_pixel", "size", "valid_count"):
        if actual_window.get(key) != expected_window.get(key):
            return False
    for key in ("min", "max", "mean", "stddev_population"):
        actual_value = actual_window.get(key)
        expected_value = expected_window.get(key)
        if actual_value is None or expected_value is None:
            if actual_value is not expected_value:
                return False
        elif not math.isclose(float(actual_value), float(expected_value), rel_tol=1e-10, abs_tol=1e-10):
            return False
    return set(actual_window) == set(expected_window)


def _zip_member_sha256(archive_path: Path, spec: ArchiveSpec) -> dict[str, str]:
    expected = {raster.filename: raster for raster in spec.rasters}
    try:
        with zipfile.ZipFile(archive_path) as archive:
            members = archive.infolist()
            seen: set[str] = set()
            by_name = {}
            for info in members:
                member_path = _safe_zip_member(info)
                name = member_path.as_posix()
                if name not in expected or name in seen or name != PurePosixPath(name).name:
                    raise AcquisitionError("existing ZIP member list differs from the pinned product")
                if info.file_size != expected[name].raster_bytes:
                    raise AcquisitionError("existing ZIP member size differs from the pinned product")
                seen.add(name)
                by_name[name] = info
            if seen != set(expected):
                raise AcquisitionError("existing ZIP is missing a pinned raster member")

            digests = {}
            for name, info in by_name.items():
                digest = hashlib.sha256()
                size = 0
                with archive.open(info) as source:
                    for chunk in iter(lambda: source.read(1024 * 1024), b""):
                        size += len(chunk)
                        digest.update(chunk)
                if size != info.file_size:
                    raise AcquisitionError("existing ZIP member size changed while verifying")
                digests[name] = digest.hexdigest()
            return digests
    except AcquisitionError:
        raise
    except (OSError, RuntimeError, zipfile.BadZipFile) as error:
        raise AcquisitionError("existing source ZIP is corrupt or unreadable") from error


def _manifest_identity_matches(manifest: dict, spec: ArchiveSpec) -> dict[str, dict]:
    try:
        return validate_manifest_identity(manifest, spec)
    except ValueError as error:
        raise AcquisitionError("existing solar manifest identity is incompatible") from error


def _verification_record(bundle: Path, spec: ArchiveSpec, manifest_path: Path) -> dict:
    try:
        return create_verification_record(
            bundle,
            spec,
            manifest_path.read_bytes(),
            datetime.now(timezone.utc).isoformat(),
        )
    except (OSError, ValueError) as error:
        raise AcquisitionError("could not create the solar verification record") from error


def _existing_bundle_file(bundle: Path, relative_path: str) -> Path:
    try:
        return safe_bundle_file(bundle, relative_path)
    except ValueError as error:
        raise AcquisitionError("existing solar bundle contains an unsafe path or symbolic link") from error


def validate_published_bundle(bundle: Path, spec: ArchiveSpec, *, write_verification: bool = False) -> dict:
    if bundle.is_symlink() or not bundle.is_dir():
        raise AcquisitionError("existing solar bundle is not a safe directory")
    manifest_path = _existing_bundle_file(bundle, "manifest.json")
    try:
        if manifest_path.stat().st_size > 1_048_576:
            raise AcquisitionError("existing solar manifest exceeds its size limit")
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except AcquisitionError:
        raise
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as error:
        raise AcquisitionError("existing solar bundle has no valid manifest") from error
    by_id = _manifest_identity_matches(manifest, spec)
    archive_path = _existing_bundle_file(bundle, f"source/{spec.filename}")
    if not archive_path.is_file() or archive_path.stat().st_size != spec.bytes:
        raise AcquisitionError("existing source ZIP is missing or incomplete")
    if md5_file(archive_path) != spec.official_md5 or sha256_file(archive_path) != spec.reviewed_sha256:
        raise AcquisitionError("existing source ZIP fails its pinned checksums")
    zip_members = _zip_member_sha256(archive_path, spec)
    for raster in spec.rasters:
        item = by_id[raster.product_id]
        original = _existing_bundle_file(bundle, f"original/{raster.filename}")
        prepared_name = f"{Path(raster.filename).stem}.cog.tif"
        prepared = _existing_bundle_file(bundle, f"prepared/{prepared_name}")
        if not original.is_file() or original.stat().st_size != raster.raster_bytes:
            raise AcquisitionError("existing original raster is missing or incomplete")
        original_digest = sha256_file(original)
        if original_digest != item.get("source_sha256") or original_digest != zip_members[raster.filename]:
            raise AcquisitionError("existing original raster does not match the verified source ZIP")
        actual_metadata = validate_raster(original, raster)
        if item.get("source_bytes") != raster.raster_bytes or item.get("raster_metadata") != actual_metadata:
            raise AcquisitionError("existing original raster metadata does not match its manifest")
        if item.get("metadata_warnings") != _metadata_warnings(
            raster,
            actual_metadata,
            legacy_manifest="semantic_status" not in item,
        ):
            raise AcquisitionError("existing solar metadata warnings were changed")
        if item.get("unit_status") != _unit_status(
            raster,
            actual_metadata,
            legacy_manifest="semantic_status" not in item,
        ):
            raise AcquisitionError("existing solar unit interpretation status is incompatible")
        if not _coverage_matches(sample_raster(original, raster), item.get("coverage_validation")):
            raise AcquisitionError("existing solar coverage evidence differs from its raster")
        prepared_record = item.get("prepared")
        if not isinstance(prepared_record, dict) or prepared_record.get("filename") != prepared_name:
            raise AcquisitionError("existing prepared raster identity is invalid")
        if not prepared.is_file() or prepared.stat().st_size != prepared_record.get("bytes"):
            raise AcquisitionError("existing prepared raster is missing or incomplete")
        if sha256_file(prepared) != prepared_record.get("sha256"):
            raise AcquisitionError("existing prepared raster fails its manifest checksum")
        if (
            prepared_record.get("format") != "COG"
            or prepared_record.get("native_values_exact") is not True
            or prepared_record.get("creation_options") != PREPARED_OPTIONS
        ):
            raise AcquisitionError("existing prepared raster metadata is incompatible")
        validate_raster(prepared, raster, require_cog=True)
        if not sha256_equal_native_pixels(original, prepared):
            raise AcquisitionError("existing prepared raster values differ from its original")
    if write_verification:
        marker = _verification_record(bundle, spec, manifest_path)
        _write_json_atomic(bundle / "verification.json", marker)
    return manifest


def _build_manifest(
    spec: ArchiveSpec,
    archive_record: dict,
    extracted: dict[str, Path],
    prepared_records: dict[str, dict],
    *,
    acquired_at: str,
) -> dict:
    assets = []
    for raster in spec.rasters:
        original = extracted[raster.filename]
        actual = validate_raster(original, raster)
        assets.append({
            **product_identity(spec, raster),
            "geotiff_unit_tag": actual["unit"],
            "unit_status": _unit_status(raster, actual),
            "source_bytes": original.stat().st_size,
            "source_sha256": sha256_file(original),
            "raster_metadata": actual,
            "metadata_warnings": _metadata_warnings(raster, actual),
            "coverage_validation": sample_raster(original, raster),
            "prepared": prepared_records[raster.product_id],
        })
    return {
        "manifest_schema_version": 1,
        "archive_key": spec.key,
        "product_title": spec.title,
        "provider": PUBLISHER,
        "provider_product": PROVIDER_PRODUCT,
        "provider_version": PVGIS_VERSION,
        "dataset_release": DATASET_RELEASE,
        "period": PERIOD,
        "source_record_url": spec.record_url,
        "catalog_description": spec.catalog_description,
        "license": LICENSE,
        "attribution": ATTRIBUTION,
        "archive": archive_record,
        "acquired_at_utc": acquired_at,
        "reproducible_identity_uses_acquisition_date": False,
        "assets": assets,
    }


def _validate_expected_members(archive_path: Path, spec: ArchiveSpec) -> int:
    expected = {raster.filename: raster for raster in spec.rasters}
    total = 0
    try:
        with zipfile.ZipFile(archive_path) as archive:
            names = set()
            for info in archive.infolist():
                path = _safe_zip_member(info)
                name = path.name
                if path.as_posix() != name or name not in expected or name in names:
                    raise AcquisitionError("ZIP entries do not match the pinned PVGIS file list")
                if info.file_size != expected[name].raster_bytes:
                    raise AcquisitionError(f"{name} uncompressed size differs from the reviewed archive")
                names.add(name)
                total += info.file_size
            if names != set(expected):
                raise AcquisitionError("ZIP is missing one or more pinned raster files")
    except (zipfile.BadZipFile, OSError) as error:
        raise AcquisitionError("downloaded ZIP is corrupt or unreadable") from error
    return total


def _check_space(root: Path, selected: Iterable[ArchiveSpec]) -> None:
    archives = list(selected)
    download_bytes = sum(item.bytes for item in archives)
    extracted_bytes = sum(raster.raster_bytes for item in archives for raster in item.rasters)
    # A conservative upper bound for tiled rasters plus average overviews.
    prepared_estimate = int(extracted_bytes * 1.25)
    if extracted_bytes + prepared_estimate > MAX_EXTRACTED_PREPARED_BYTES:
        raise AcquisitionError("selected products cannot fit the extracted/prepared byte limit")
    free = shutil.disk_usage(root.parent if root.parent.exists() else root).free
    required = download_bytes + extracted_bytes + prepared_estimate + 64 * 1024 * 1024
    if free < required:
        raise AcquisitionError("insufficient free disk space for the selected products")


@contextmanager
def _exclusive_lock(root: Path):
    root.mkdir(parents=True, exist_ok=True)
    lock_path = root / ".solar-acquisition.lock"
    with lock_path.open("a+") as lock:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise AcquisitionError("another solar product acquisition is already running") from error
        try:
            yield
        finally:
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)


def cleanup_stale_staging(root: Path, *, older_than_seconds: int = 24 * 60 * 60) -> int:
    """Remove only this tool's abandoned staging directories after a day."""
    removed = 0
    now = time.time()
    parents = (
        root / "PVGIS6" / DATASET_RELEASE / "irradiation" / PERIOD,
        root / "PVGIS6" / DATASET_RELEASE / "pv-energy-yield" / PERIOD,
    )
    for parent in parents:
        if not parent.is_dir():
            continue
        for candidate in parent.glob(".solar-pvgis-staging-*"):
            try:
                if candidate.is_dir() and now - candidate.stat().st_mtime >= older_than_seconds:
                    shutil.rmtree(candidate)
                    removed += 1
            except OSError:
                continue
    return removed


def acquire_product(
    root: Path,
    spec: ArchiveSpec,
    download_budget: ByteBudget,
    output_budget: ByteBudget,
    *,
    downloader: Callable[[ArchiveSpec, Path, ByteBudget], dict] = download_archive,
) -> tuple[Path, dict]:
    root = root.resolve()
    target = safe_bundle_file(root, "/".join(bundle_relative_parts(spec)))
    if target.exists():
        return target, validate_published_bundle(target, spec, write_verification=True)
    target.parent.mkdir(parents=True, exist_ok=True)
    stage = target.parent / f".solar-pvgis-staging-{spec.key}"
    if stage.is_symlink():
        raise AcquisitionError("solar staging path must not be a symbolic link")
    stage.mkdir(exist_ok=True)
    source_dir = stage / "source"
    original_dir = stage / "original"
    prepared_dir = stage / "prepared"
    if any(path.is_symlink() for path in (source_dir, original_dir, prepared_dir)):
        raise AcquisitionError("solar staging contains a symbolic link")
    source_dir.mkdir(exist_ok=True)
    archive_path = source_dir / spec.filename
    if archive_path.is_symlink() or archive_path.with_name(archive_path.name + ".part").is_symlink():
        raise AcquisitionError("solar staging archive paths must not be symbolic links")
    shutil.rmtree(original_dir, ignore_errors=True)
    shutil.rmtree(prepared_dir, ignore_errors=True)
    prepared_dir.mkdir()
    try:
        archive_record = downloader(spec, archive_path, download_budget)
        extracted_bytes = _validate_expected_members(archive_path, spec)
        output_budget.consume(extracted_bytes, f"{spec.key} extracted files")
        extracted = extract_rasters(archive_path, original_dir, spec, ByteBudget(extracted_bytes))
        prepared_records = {}
        for raster in spec.rasters:
            source = extracted[raster.filename]
            validate_raster(source, raster)
            destination = prepared_dir / f"{Path(raster.filename).stem}.cog.tif"
            record = prepare_cog(source, destination, raster)
            output_budget.consume(record["bytes"], f"{spec.key} prepared rasters")
            prepared_records[raster.product_id] = record
        manifest = _build_manifest(
            spec,
            archive_record,
            extracted,
            prepared_records,
            acquired_at=datetime.now(timezone.utc).isoformat(),
        )
        _write_json_atomic(stage / "manifest.json", manifest)
        validate_published_bundle(stage, spec, write_verification=True)
        if target.exists():
            raise AcquisitionError("target product directory appeared during acquisition")
        os.replace(stage, target)
        return target, manifest
    except Exception:
        shutil.rmtree(original_dir, ignore_errors=True)
        shutil.rmtree(prepared_dir, ignore_errors=True)
        if not (archive_path.exists() or archive_path.with_name(archive_path.name + ".part").is_file()):
            shutil.rmtree(stage, ignore_errors=True)
        raise


def _authorized_root(value: str) -> Path:
    root = Path(value)
    if not root.is_absolute():
        raise AcquisitionError("--root must be an absolute authorized data-volume path")
    resolved = root.resolve()
    data_root = Path("/io/data").resolve()
    if resolved != data_root and data_root not in resolved.parents:
        raise AcquisitionError("--root must be inside the mounted /io/data volume")
    return resolved


def parse_arguments(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--product", choices=[*ARCHIVES, "all"], default="irradiation")
    parser.add_argument("--root", default=os.environ.get("SOLAR_PRODUCTS_ROOT", "/io/data/solar"))
    parser.add_argument("--max-download-mib", type=int, default=100)
    parser.add_argument("--max-extracted-prepared-mib", type=int, default=512)
    parser.add_argument(
        "--verify-existing",
        action="store_true",
        help="exhaustively verify already installed bundles and write their local verification record; never downloads",
    )
    args = parser.parse_args(argv)
    if not 1 <= args.max_download_mib <= 100:
        parser.error("--max-download-mib must be between 1 and 100")
    if not 1 <= args.max_extracted_prepared_mib <= 512:
        parser.error("--max-extracted-prepared-mib must be between 1 and 512")
    try:
        args.root = _authorized_root(args.root)
    except AcquisitionError as error:
        parser.error(str(error))
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_arguments(argv)
    selected = list(ARCHIVES.values()) if args.product == "all" else [ARCHIVES[args.product]]
    if args.verify_existing:
        if not args.root.is_dir():
            raise AcquisitionError("authorized solar product root does not exist")
        with _exclusive_lock(args.root):
            for spec in selected:
                directory = _target_directory(args.root, spec)
                manifest = validate_published_bundle(directory, spec, write_verification=True)
                print(json.dumps({
                    "product": spec.key,
                    "status": "verified_existing",
                    "asset_ids": [asset["product_id"] for asset in manifest["assets"]],
                }, ensure_ascii=False), flush=True)
        return 0

    download_budget = ByteBudget(min(MAX_DOWNLOAD_BYTES, args.max_download_mib * 1024 * 1024))
    output_budget = ByteBudget(min(MAX_EXTRACTED_PREPARED_BYTES, args.max_extracted_prepared_mib * 1024 * 1024))
    _check_space(args.root, selected)
    with _exclusive_lock(args.root):
        cleanup_stale_staging(args.root)
        for spec in selected:
            was_existing = _target_directory(args.root, spec).exists()
            directory, manifest = acquire_product(args.root, spec, download_budget, output_budget)
            print(json.dumps({
                "product": spec.key,
                "status": "reused_verified" if was_existing else "published",
                "directory": str(directory),
                "downloaded_bytes_total": download_budget.used,
                "extracted_prepared_bytes_total": output_budget.used,
                "asset_ids": [asset["product_id"] for asset in manifest["assets"]],
                "metadata_warning_count": sum(len(asset["metadata_warnings"]) for asset in manifest["assets"]),
            }, ensure_ascii=False), flush=True)
    return 0


if __name__ == "__main__":
    gdal.UseExceptions()
    raise SystemExit(main())
