"""Read-only API catalog for the code-pinned PVGIS raster products."""

from __future__ import annotations

import json
import logging
import os
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, ConfigDict

from app.auth import Principal, current_principal
from solar_products import (
    ARCHIVES,
    ATTRIBUTION,
    LICENSE,
    PRODUCTS,
    PERIOD,
    PVGIS_VERSION,
    DATASET_RELEASE,
    bundle_relative_parts,
    safe_bundle_file,
    validate_manifest_identity,
    verification_record_matches,
)


logger = logging.getLogger("cretevalleygis.solar_catalog")
router = APIRouter(prefix="/api/solar", tags=["solar products"])

AvailabilityState = Literal[
    "not_installed",
    "installation_incomplete",
    "installed_unverified",
    "installed_verified",
    "corrupt_or_incompatible",
    "storage_unavailable",
]
SemanticState = Literal["approved", "pending_review"]


class SolarBounds(BaseModel):
    model_config = ConfigDict(extra="forbid")

    west: float
    south: float
    east: float
    north: float


class SolarAvailability(BaseModel):
    model_config = ConfigDict(extra="forbid")

    state: AvailabilityState
    installed: bool
    verified: bool
    message: str


class SolarProduct(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    title: str
    provider: str
    provider_version: str
    dataset_release: str
    variable: str
    source: Literal["ERA5", "SARAH3"]
    plane: Literal["horizontal", "optimal_surface_tilt"]
    period: str
    catalog_unit: str
    geotiff_unit: str
    analytical_unit: str | None
    semantic_status: SemanticState
    semantic_rationale: str
    license: str
    attribution: str
    provenance_url: str
    crs: str
    grid_resolution_degrees: float
    resolution_kind: Literal["published_grid_spacing"]
    width: int
    height: int
    band_count: int
    data_type: str
    geographic_extent: SolarBounds
    nodata: float
    pixel_interpretation: str
    assumptions: list[str]
    availability: SolarAvailability
    warnings: list[str]
    analytical_eligible: bool


class SolarProductCatalog(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal["1.0"]
    products: list[SolarProduct]


class SolarCatalog:
    """Catalog code-owned identities and inspect fixed bundle paths only.

    Full ZIP, source raster, COG, and pixel verification is administrative and
    writes a verification record. HTTP requests read small JSON metadata and
    compare stat fingerprints for known paths; they never hash raster files or
    scan directories.
    """

    def __init__(
        self,
        root: str | Path | None = None,
        *,
        require_data_mount: bool = True,
        archives=None,
    ):
        configured = Path(root or os.environ.get("SOLAR_PRODUCTS_ROOT", "/io/data/solar")).expanduser()
        self.configured_root = configured
        self.root = configured.resolve(strict=False)
        self._storage_error = False
        self.archives = dict(archives or ARCHIVES)
        self.products_by_id = {
            raster.product_id: (archive, raster)
            for archive in self.archives.values()
            for raster in archive.rasters
        }
        if require_data_mount:
            allowed_root = Path("/io/data").resolve(strict=False)
            if self.root != allowed_root and allowed_root not in self.root.parents:
                self._storage_error = True

    def products(self) -> SolarProductCatalog:
        availability = {key: self._availability(archive) for key, archive in self.archives.items()}
        products = []
        for product_id, (archive, raster) in self.products_by_id.items():
            state = availability[archive.key]
            semantic_status = raster.semantic_status
            warnings = self._metadata_warnings(archive.key, raster)
            if state.state == "installed_unverified":
                warnings.append("The installed bundle has not passed the current administrative verification.")
            elif state.state == "corrupt_or_incompatible":
                warnings.append("The local bundle is incompatible or changed after verification.")
            elif state.state == "installation_incomplete":
                warnings.append("The local product bundle is incomplete.")
            elif state.state == "storage_unavailable":
                warnings.append("Solar storage is unavailable or outside its authorized root.")
            products.append(SolarProduct(
                id=product_id,
                title=archive.title,
                provider="European Commission, Joint Research Centre",
                provider_version=PVGIS_VERSION,
                dataset_release=DATASET_RELEASE,
                variable=raster.variable,
                source=raster.source,
                plane=raster.plane,
                period=PERIOD,
                catalog_unit=raster.catalog_unit,
                geotiff_unit=raster.expected_gdal_unit,
                analytical_unit=raster.analytical_unit,
                semantic_status=semantic_status,
                semantic_rationale=raster.semantic_rationale,
                license=LICENSE,
                attribution=ATTRIBUTION,
                provenance_url=archive.record_url,
                crs=f"EPSG:{raster.crs_epsg}",
                grid_resolution_degrees=raster.pixel_size_degrees,
                resolution_kind="published_grid_spacing",
                width=raster.width,
                height=raster.height,
                band_count=raster.band_count,
                data_type=raster.data_type,
                geographic_extent=SolarBounds(
                    west=raster.extent[0], south=raster.extent[1],
                    east=raster.extent[2], north=raster.extent[3],
                ),
                nodata=raster.nodata,
                pixel_interpretation=raster.pixel_interpretation,
                assumptions=list(archive.assumptions),
                availability=state,
                warnings=warnings,
                analytical_eligible=(
                    state.verified and semantic_status == "approved"
                ),
            ))
        return SolarProductCatalog(schema_version="1.0", products=products)

    def _metadata_warnings(self, archive_key: str, raster) -> list[str]:
        warnings = []
        if raster.catalog_unit != raster.expected_gdal_unit:
            if raster.semantic_status == "approved":
                warnings.append(
                    f"Catalog unit {raster.catalog_unit}; GeoTIFF UNIT tag "
                    f"{raster.expected_gdal_unit}. The annual interpretation is approved "
                    "from JRC annual-average metadata; raster values are unchanged."
                )
            else:
                warnings.append(
                    f"Catalog unit {raster.catalog_unit}; GeoTIFF UNIT tag "
                    f"{raster.expected_gdal_unit}. Analytical use is disabled pending semantic review."
                )
        if archive_key == "irradiation" and raster.plane == "horizontal":
            warnings.append(
                "The GeoTIFF DESCRIPTION says 'inclined'; the JRC distribution and filename "
                "identify this asset as the horizontal subset."
            )
        return warnings

    def _availability(self, archive) -> SolarAvailability:
        if self._storage_error or self.configured_root.is_symlink():
            return self._availability_result("storage_unavailable")
        try:
            bundle = safe_bundle_file(self.root, "/".join(bundle_relative_parts(archive)))
            if bundle.is_symlink():
                return self._availability_result("corrupt_or_incompatible")
            if not bundle.exists():
                stage = bundle.parent / f".solar-pvgis-staging-{archive.key}"
                if stage.is_symlink():
                    return self._availability_result("corrupt_or_incompatible")
                return self._availability_result(
                    "installation_incomplete" if stage.exists() else "not_installed"
                )
            if bundle.is_symlink() or not bundle.is_dir():
                return self._availability_result("corrupt_or_incompatible")
            manifest_path = safe_bundle_file(bundle, "manifest.json")
            marker_path = safe_bundle_file(bundle, "verification.json")
            if not manifest_path.is_file():
                return self._availability_result("installation_incomplete")
            if manifest_path.stat().st_size > 1_048_576:
                return self._availability_result("corrupt_or_incompatible")
            manifest_bytes = manifest_path.read_bytes()
            manifest = json.loads(manifest_bytes)
            asset_entries = validate_manifest_identity(manifest, archive)
            for raster in archive.rasters:
                original = safe_bundle_file(bundle, f"original/{raster.filename}")
                prepared_name = f"{Path(raster.filename).stem}.cog.tif"
                prepared = safe_bundle_file(bundle, f"prepared/{prepared_name}")
                if not original.is_file() or not prepared.is_file():
                    return self._availability_result("installation_incomplete")
                if original.stat().st_size != raster.raster_bytes:
                    return self._availability_result("corrupt_or_incompatible")
                prepared_record = asset_entries[raster.product_id].get("prepared")
                if not isinstance(prepared_record, dict) or prepared_record.get("filename") != prepared_name:
                    return self._availability_result("corrupt_or_incompatible")
                if not prepared.stat().st_size or prepared.stat().st_size != prepared_record.get("bytes"):
                    return self._availability_result("corrupt_or_incompatible")
            archive_path = safe_bundle_file(bundle, f"source/{archive.filename}")
            if not archive_path.is_file():
                return self._availability_result("installation_incomplete")
            if archive_path.stat().st_size != archive.bytes:
                return self._availability_result("corrupt_or_incompatible")
            if not marker_path.is_file():
                return self._availability_result("installed_unverified")
            if marker_path.stat().st_size > 1_048_576:
                return self._availability_result("corrupt_or_incompatible")
            marker = json.loads(marker_path.read_text(encoding="utf-8"))
            if verification_record_matches(bundle, archive, manifest_bytes, marker):
                return self._availability_result("installed_verified")
            return self._availability_result("corrupt_or_incompatible")
        except (OSError, PermissionError):
            return self._availability_result("storage_unavailable")
        except (ValueError, TypeError, json.JSONDecodeError):
            return self._availability_result("corrupt_or_incompatible")
        except Exception as error:
            logger.warning("Solar catalog status check failed (%s)", type(error).__name__)
            return self._availability_result("storage_unavailable")

    @staticmethod
    def _availability_result(state: AvailabilityState) -> SolarAvailability:
        messages = {
            "not_installed": "This product is known but not installed locally.",
            "installation_incomplete": "The local product bundle is incomplete.",
            "installed_unverified": "The product files are installed but require administrative verification.",
            "installed_verified": "The local product bundle passed administrative verification.",
            "corrupt_or_incompatible": "The local product bundle is incompatible or changed after verification.",
            "storage_unavailable": "Solar storage is unavailable.",
        }
        installed = state in {"installed_unverified", "installed_verified", "corrupt_or_incompatible"}
        verified = state == "installed_verified"
        return SolarAvailability(state=state, installed=installed, verified=verified, message=messages[state])


solar_catalog = SolarCatalog()


@router.get("/products", response_model=SolarProductCatalog, summary="List known solar raster products")
def list_solar_products(_: Principal = Depends(current_principal)) -> SolarProductCatalog:
    """Return the fixed PVGIS catalog and local installation/semantic states."""
    return solar_catalog.products()


def resolve_solar_raster(product_id: str, *, prepared: bool = True, require_eligible: bool = True) -> Path:
    """Resolve an approved product ID to a fixed local file for future GIS jobs."""
    product = PRODUCTS.get(product_id)
    if product is None:
        raise ValueError("unknown solar product ID")
    archive, raster = product
    if require_eligible and raster.semantic_status != "approved":
        raise ValueError("solar product semantics are not approved for numerical analysis")
    if solar_catalog._availability(archive).state != "installed_verified":
        raise ValueError("solar product is not installed and verified")
    bundle = safe_bundle_file(solar_catalog.root, "/".join(bundle_relative_parts(archive)))
    relative = (
        f"prepared/{Path(raster.filename).stem}.cog.tif"
        if prepared else f"original/{raster.filename}"
    )
    return safe_bundle_file(bundle, relative)
