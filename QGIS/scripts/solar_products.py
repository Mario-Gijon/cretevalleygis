"""Authoritative, code-reviewed definitions for the pinned PVGIS 6 products.

This module is imported by both the administrative acquisition tool and the
GIS API. It contains catalog metadata only; it performs no file access,
downloads, directory creation, or raster reads at import time.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
from pathlib import PurePosixPath


PUBLISHER = "European Commission, Joint Research Centre"
PROVIDER_PRODUCT = "PVGIS 6 Geospatial Solar Radiation and PV Performance Data"
PVGIS_VERSION = "6"
DATASET_RELEASE = "1.0.0"
PERIOD = "2014-2024"
LICENSE = "CC BY 4.0"
ATTRIBUTION = "PVGIS © European Communities, 2001-2026"
OFFICIAL_HOST = "research-data.ec.europa.eu"

ERA5_EXTENT = (-180.0, -57.5, 180.0, 75.0)
SARAH3_EXTENT = (-65.0, -57.5, 65.0, 65.0)


@dataclass(frozen=True)
class RasterSpec:
    product_id: str
    filename: str
    source: str
    variable: str
    plane: str
    catalog_unit: str
    expected_gdal_unit: str
    width: int
    height: int
    pixel_size_degrees: float
    extent: tuple[float, float, float, float]
    raster_bytes: int
    analytical_unit: str | None = None
    semantic_status: str = "pending_review"
    semantic_rationale: str = "The analytical unit has not been approved."
    crs_epsg: str = "4326"
    data_type: str = "Float32"
    band_count: int = 1
    nodata: float = -9999.0
    pixel_interpretation: str = "Area"
    cartographic_eligible: bool = False


@dataclass(frozen=True)
class ArchiveSpec:
    key: str
    title: str
    filename: str
    url: str
    record_url: str
    bytes: int
    official_md5: str
    reviewed_sha256: str
    catalog_description: str
    rasters: tuple[RasterSpec, ...]
    assumptions: tuple[str, ...] = ()


def _raster(
    group: str,
    variable: str,
    source: str,
    plane: str,
    filename: str,
    catalog_unit: str,
    gdal_unit: str,
    width: int,
    height: int,
    resolution: float,
    extent: tuple[float, float, float, float],
    byte_count: int,
    *,
    analytical_unit: str | None = None,
    semantic_status: str = "pending_review",
    semantic_rationale: str = "The analytical unit has not been approved.",
    cartographic_eligible: bool = False,
) -> RasterSpec:
    return RasterSpec(
        product_id=f"pvgis6.{group}.{source.lower()}.{plane}.{PERIOD}",
        filename=filename,
        source=source,
        variable=variable,
        plane=plane,
        catalog_unit=catalog_unit,
        expected_gdal_unit=gdal_unit,
        width=width,
        height=height,
        pixel_size_degrees=resolution,
        extent=extent,
        raster_bytes=byte_count,
        analytical_unit=analytical_unit,
        semantic_status=semantic_status,
        semantic_rationale=semantic_rationale,
        cartographic_eligible=cartographic_eligible,
    )


_IRRADIATION_SEMANTICS = (
    "The JRC record defines an annual average in kWh/m², and JRC geospatial documentation describes long-term yearly averages derived from hourly data. The GeoTIFF adds the annual temporal basis as kWh/m²/year. This is treated as the same annual accumulated quantity; values are not numerically converted.",
)
_YIELD_SEMANTICS = (
    "The distribution describes specific yield in kWh/kWp while the GeoTIFF UNIT tag says kWh/year. The available documentation does not establish whether the tag assumes a normalized 1 kWp system. Keep the product inspectable but disable numerical analysis until this is resolved.",
)

IRRADIATION_ARCHIVE = ArchiveSpec(
    key="irradiation",
    title="Solar irradiation, annual average for 2014-2024",
    filename="PVGIS6_average_annual_irradiation_2014_2024.zip",
    url=(
        "https://research-data.ec.europa.eu/records/ebmfe-9a666/files/"
        "PVGIS6_average_annual_irradiation_2014_2024.zip?download=1"
    ),
    record_url="https://research-data.ec.europa.eu/records/ebmfe-9a666",
    bytes=24_572_126,
    official_md5="436b639777be3672392216c7a2c20fd7",
    reviewed_sha256="8e149e97d9f9277703d6a8b2f7cd9352b0c5fa44cada26fe11cb276cebda8e79",
    catalog_description=(
        "Solar irradiation values extracted and processed by PVGIS from SARAH3 "
        "and ERA5; the distribution contains horizontal and optimally tilted subsets."
    ),
    rasters=(
        _raster("annual_irradiation", "global_solar_irradiation", "ERA5", "horizontal", "average_global_inclined_irradiation_2014_2024_horizontal_ERA5.tif", "kWh/m²", "kWh/m²/year", 3600, 1325, 0.1, ERA5_EXTENT, 19_088_504, analytical_unit="kWh/m²/year", semantic_status="approved", semantic_rationale=_IRRADIATION_SEMANTICS[0], cartographic_eligible=True),
        _raster("annual_irradiation", "global_solar_irradiation", "SARAH3", "horizontal", "average_global_inclined_irradiation_2014_2024_horizontal_SARAH3.tif", "kWh/m²", "kWh/m²/year", 2600, 2450, 0.05, SARAH3_EXTENT, 25_495_254, analytical_unit="kWh/m²/year", semantic_status="approved", semantic_rationale=_IRRADIATION_SEMANTICS[0], cartographic_eligible=True),
        _raster("annual_irradiation", "global_solar_irradiation", "ERA5", "optimal_surface_tilt", "average_global_inclined_irradiation_2014_2024_optimal_surface_tilt_ERA5.tif", "kWh/m²", "kWh/m²/year", 3600, 1325, 0.1, ERA5_EXTENT, 19_088_504, analytical_unit="kWh/m²/year", semantic_status="approved", semantic_rationale=_IRRADIATION_SEMANTICS[0], cartographic_eligible=True),
        _raster("annual_irradiation", "global_solar_irradiation", "SARAH3", "optimal_surface_tilt", "average_global_inclined_irradiation_2014_2024_optimal_surface_tilt_SARAH3.tif", "kWh/m²", "kWh/m²/year", 2600, 2450, 0.05, SARAH3_EXTENT, 25_495_254, analytical_unit="kWh/m²/year", semantic_status="approved", semantic_rationale=_IRRADIATION_SEMANTICS[0], cartographic_eligible=True),
    ),
)

YIELD_ARCHIVE = ArchiveSpec(
    key="yield",
    title="PV energy yield, annual average for 2014-2024",
    filename="PVGIS6_average_annual_energy_yield_2014_2024.zip",
    url=(
        "https://research-data.ec.europa.eu/records/cmh3g-1mt79/files/"
        "PVGIS6_average_annual_energy_yield_2014_2024.zip?download=1"
    ),
    record_url="https://research-data.ec.europa.eu/records/cmh3g-1mt79",
    bytes=24_698_352,
    official_md5="f61420d54a1d059174c59a4e262a6354",
    reviewed_sha256="390464a3403b09834ba0a46c28b5b808075df27a95f93f54a8426e3177d0472f",
    catalog_description=(
        "PV energy yield from the PVGIS 2025 crystalline silicon model, with "
        "14% system losses; horizontal and optimally tilted subsets are supplied."
    ),
    rasters=(
        _raster("pv_energy_yield", "specific_pv_energy_yield", "ERA5", "horizontal", "average_annual_energy_yield_2014_2024_horizontal_ERA5.tif", "kWh/kWp", "kWh/year", 3600, 1325, 0.1, ERA5_EXTENT, 19_088_490, semantic_rationale=_YIELD_SEMANTICS[0]),
        _raster("pv_energy_yield", "specific_pv_energy_yield", "SARAH3", "horizontal", "average_annual_energy_yield_2014_2024_horizontal_SARAH3.tif", "kWh/kWp", "kWh/year", 2600, 2450, 0.05, SARAH3_EXTENT, 25_495_240, semantic_rationale=_YIELD_SEMANTICS[0]),
        _raster("pv_energy_yield", "specific_pv_energy_yield", "ERA5", "optimal_surface_tilt", "average_annual_energy_yield_2014_2024_optimal_surface_tilt_ERA5.tif", "kWh/kWp", "kWh/year", 3600, 1325, 0.1, ERA5_EXTENT, 19_088_490, semantic_rationale=_YIELD_SEMANTICS[0]),
        _raster("pv_energy_yield", "specific_pv_energy_yield", "SARAH3", "optimal_surface_tilt", "average_annual_energy_yield_2014_2024_optimal_surface_tilt_SARAH3.tif", "kWh/kWp", "kWh/year", 2600, 2450, 0.05, SARAH3_EXTENT, 25_495_240, semantic_rationale=_YIELD_SEMANTICS[0]),
    ),
    assumptions=(
        "PVGIS 2025 crystalline silicon performance model",
        "14% system losses",
    ),
)

ARCHIVES = {spec.key: spec for spec in (IRRADIATION_ARCHIVE, YIELD_ARCHIVE)}
PRODUCTS = {
    raster.product_id: (archive, raster)
    for archive in ARCHIVES.values()
    for raster in archive.rasters
}
if len(PRODUCTS) != sum(len(archive.rasters) for archive in ARCHIVES.values()):
    raise RuntimeError("The pinned solar product catalogue contains duplicate IDs")

# One absolute value-to-colour scale is shared by the four irradiation layers.
# Its endpoints are the combined valid-pixel 2nd and 98th percentiles from the
# four pinned 2014-2024 COGs. The common range also makes horizontal and optimal
# plane selections directly comparable; values outside it clamp to an endpoint.
SOLAR_WMS_PROJECT = "solar"
SOLAR_WMS_URL = "/qgis/ogc/solar"
SOLAR_WMS_PROJECT_FILENAME = "solar.qgs"
SOLAR_WMS_ATTACHMENTS_FILENAME = "solar_attachments.zip"
SOLAR_WMS_PUBLICATION_FILENAME = "solar-project.json"
SOLAR_WMS_GENERATOR_ID = "cretevalleygis.prepare-solar-project.v1"
SOLAR_STYLE_ID = "pvgis6-irradiation-shared-2014-2024-v1"
SOLAR_STYLE_MINIMUM = 865.3441040039063
SOLAR_STYLE_MAXIMUM = 2606.177841796875
SOLAR_COLOR_STOPS = (
    (865.3441040039063, "#ffffe5"),
    (1114.2408447265625, "#fff7bc"),
    (1510.4952392578125, "#fee391"),
    (1960.618896484375, "#fec44f"),
    (2250.072021484375, "#fe9929"),
    (2451.546142578125, "#d95f0e"),
    (2606.177841796875, "#993404"),
)


def solar_wms_layer_name(product_id: str) -> str:
    """Return the stable QGIS short name for an approved raster ID."""
    pair = PRODUCTS.get(product_id)
    if pair is None or not pair[1].cartographic_eligible:
        raise ValueError("solar product is not approved for cartographic publication")
    return "solar_" + product_id.removeprefix("pvgis6.").replace(".", "_").replace("-", "_")


def solar_style_metadata() -> dict[str, object]:
    """Return the frontend-safe numerical legend for the approved WMS style."""
    return {
        "minimum": SOLAR_STYLE_MINIMUM,
        "maximum": SOLAR_STYLE_MAXIMUM,
        "unit": "kWh/m²/year",
        "stops": [{"value": value, "color": color} for value, color in SOLAR_COLOR_STOPS],
        "nodata": "transparent",
        "out_of_range": "clamp_to_endpoint_color",
    }

CATEGORIES = {"irradiation": "irradiation", "yield": "pv-energy-yield"}


def product_identity(archive: ArchiveSpec, raster: RasterSpec) -> dict[str, object]:
    """Return the immutable identity fields shared by manifest and API checks."""
    return {
        "product_id": raster.product_id,
        "provider": PUBLISHER,
        "provider_product": PROVIDER_PRODUCT,
        "provider_version": PVGIS_VERSION,
        "dataset_release": DATASET_RELEASE,
        "variable": raster.variable,
        "source_dataset": raster.source,
        "period": PERIOD,
        "plane": raster.plane,
        "catalog_unit": raster.catalog_unit,
        "geotiff_unit_tag": raster.expected_gdal_unit,
        "analytical_unit": raster.analytical_unit,
        "semantic_status": raster.semantic_status,
        "semantic_rationale": raster.semantic_rationale,
        "assumptions": list(archive.assumptions),
        "source_filename": raster.filename,
    }


def bundle_relative_parts(archive: ArchiveSpec) -> tuple[str, ...]:
    """Return the fixed relative bundle location for an approved archive key."""
    return ("PVGIS6", DATASET_RELEASE, CATEGORIES[archive.key], PERIOD)


def expected_bundle_files(archive: ArchiveSpec) -> tuple[str, ...]:
    paths = [f"source/{archive.filename}"]
    for raster in archive.rasters:
        paths.extend((
            f"original/{raster.filename}",
            f"prepared/{PurePosixPath(raster.filename).stem}.cog.tif",
        ))
    paths.append("manifest.json")
    return tuple(paths)


def safe_bundle_file(bundle, relative_path: str):
    """Resolve one code-selected bundle path without following symlinks."""
    relative = PurePosixPath(relative_path)
    if relative.is_absolute() or ".." in relative.parts or "\\" in relative_path:
        raise ValueError("unsafe solar bundle path")
    if bundle.is_symlink():
        raise ValueError("solar bundle is a symbolic link")
    candidate = bundle
    for part in relative.parts:
        candidate = candidate / part
        if candidate.is_symlink():
            raise ValueError("solar bundle contains a symbolic link")
    try:
        candidate.resolve(strict=False).relative_to(bundle.resolve(strict=False))
    except ValueError as error:
        raise ValueError("solar bundle path escapes its root") from error
    return candidate


def validate_manifest_identity(manifest: object, archive: ArchiveSpec) -> dict[str, dict]:
    """Validate code-owned product identities; never consume paths from JSON."""
    if not isinstance(manifest, dict) or manifest.get("manifest_schema_version") != 1:
        raise ValueError("unsupported solar manifest schema")
    expected_top_level = {
        "archive_key": archive.key,
        "product_title": archive.title,
        "provider": PUBLISHER,
        "provider_product": PROVIDER_PRODUCT,
        "provider_version": PVGIS_VERSION,
        "dataset_release": DATASET_RELEASE,
        "period": PERIOD,
        "source_record_url": archive.record_url,
        "catalog_description": archive.catalog_description,
        "license": LICENSE,
        "attribution": ATTRIBUTION,
        "reproducible_identity_uses_acquisition_date": False,
    }
    if any(manifest.get(key) != value for key, value in expected_top_level.items()):
        raise ValueError("solar manifest identity differs from the code catalogue")
    archive_record = manifest.get("archive")
    if not isinstance(archive_record, dict) or any(archive_record.get(key) != value for key, value in {
        "filename": archive.filename,
        "url": archive.url,
        "bytes": archive.bytes,
        "md5_official": archive.official_md5,
        "sha256_local_reviewed_pin": archive.reviewed_sha256,
    }.items()):
        raise ValueError("solar archive identity differs from the code catalogue")
    assets = manifest.get("assets")
    if not isinstance(assets, list) or len(assets) != len(archive.rasters):
        raise ValueError("solar manifest asset count is invalid")
    by_id: dict[str, dict] = {}
    for entry in assets:
        if not isinstance(entry, dict):
            raise ValueError("solar manifest contains an invalid asset")
        product_id = entry.get("product_id")
        if not isinstance(product_id, str) or product_id in by_id:
            raise ValueError("solar manifest contains duplicate or invalid product IDs")
        by_id[product_id] = entry
    if set(by_id) != {raster.product_id for raster in archive.rasters}:
        raise ValueError("solar manifest product IDs differ from the code catalogue")
    semantic_fields = {"analytical_unit", "semantic_status", "semantic_rationale"}
    legacy_manifest = all(
        all(key not in entry for key in semantic_fields)
        for entry in by_id.values()
    )
    for raster in archive.rasters:
        entry = by_id[raster.product_id]
        for key, expected_value in product_identity(archive, raster).items():
            # The 1A manifest predates the complete 1B analytical policy tuple.
            if legacy_manifest and key in semantic_fields:
                continue
            if entry.get(key) != expected_value:
                raise ValueError("solar asset identity is incompatible")
    return by_id


def _file_signature(path) -> dict[str, int]:
    metadata = path.stat()
    if not path.is_file():
        raise ValueError("solar bundle asset is not a regular file")
    return {
        "size": metadata.st_size,
        "mtime_ns": metadata.st_mtime_ns,
        "ctime_ns": metadata.st_ctime_ns,
        "inode": metadata.st_ino,
    }


def create_verification_record(bundle, archive: ArchiveSpec, manifest_bytes: bytes, verified_at_utc: str) -> dict:
    signatures = {}
    for relative_path in expected_bundle_files(archive):
        asset = safe_bundle_file(bundle, relative_path)
        if not asset.is_file():
            raise ValueError("solar bundle is incomplete")
        signatures[relative_path] = _file_signature(asset)
    return {
        "verification_schema_version": 1,
        "verification_contract_version": 1,
        "archive_key": archive.key,
        "product_ids": [raster.product_id for raster in archive.rasters],
        "manifest_sha256": hashlib.sha256(manifest_bytes).hexdigest(),
        "file_signatures": signatures,
        "verified_at_utc": verified_at_utc,
    }


def verification_record_matches(bundle, archive: ArchiveSpec, manifest_bytes: bytes, record: object) -> bool:
    if not isinstance(record, dict):
        return False
    if (
        record.get("verification_schema_version") != 1
        or record.get("verification_contract_version") != 1
        or record.get("archive_key") != archive.key
        or record.get("product_ids") != [raster.product_id for raster in archive.rasters]
        or record.get("manifest_sha256") != hashlib.sha256(manifest_bytes).hexdigest()
    ):
        return False
    signatures = record.get("file_signatures")
    if not isinstance(signatures, dict) or set(signatures) != set(expected_bundle_files(archive)):
        return False
    try:
        return all(
            signatures[relative_path] == _file_signature(safe_bundle_file(bundle, relative_path))
            for relative_path in expected_bundle_files(archive)
        )
    except (OSError, ValueError):
        return False
