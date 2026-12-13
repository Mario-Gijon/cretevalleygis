"""Read-only API catalog for the code-pinned PVGIS raster products."""

from __future__ import annotations

import json
import hashlib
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
    SOLAR_STYLE_ID,
    SOLAR_WMS_ATTACHMENTS_FILENAME,
    SOLAR_WMS_GENERATOR_ID,
    SOLAR_WMS_PROJECT_FILENAME,
    SOLAR_WMS_PUBLICATION_FILENAME,
    SOLAR_WMS_URL,
    bundle_relative_parts,
    safe_bundle_file,
    solar_style_metadata,
    solar_wms_layer_name,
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
CartographicStatus = Literal[
    "not_authorized",
    "raster_not_verified",
    "publication_missing",
    "published",
]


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


class SolarLegendStop(BaseModel):
    model_config = ConfigDict(extra="forbid")

    value: float
    color: str


class SolarLegend(BaseModel):
    model_config = ConfigDict(extra="forbid")

    minimum: float
    maximum: float
    unit: str
    stops: list[SolarLegendStop]
    nodata: Literal["transparent"]
    out_of_range: Literal["clamp_to_endpoint_color"]


class SolarCartographicAvailability(BaseModel):
    model_config = ConfigDict(extra="forbid")

    eligible: bool
    available: bool
    status: CartographicStatus
    wms_layer_name: str | None
    wms_service_url: str | None
    style_id: str | None
    legend: SolarLegend | None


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
    cartographic: SolarCartographicAvailability


class SolarProductCatalog(BaseModel):
    model_config = ConfigDict(extra="forbid")

    schema_version: Literal["1.0"]
    analysis_algorithm_version: str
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
        self._wms_service_url = SOLAR_WMS_URL
        if require_data_mount:
            allowed_root = Path("/io/data").resolve(strict=False)
            if self.root != allowed_root and allowed_root not in self.root.parents:
                self._storage_error = True

    def products(self) -> SolarProductCatalog:
        # Import lazily because the calculation engine resolves products through
        # this catalog module. This keeps the engine as the single version source.
        from app.solar_zonal_statistics import ALGORITHM_VERSION

        availability = {key: self._availability(archive) for key, archive in self.archives.items()}
        publication = self._published_products()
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
                cartographic=self._cartographic_availability(
                    product_id,
                    raster,
                    state,
                    publication,
                ),
            ))
        return SolarProductCatalog(
            schema_version="1.0",
            analysis_algorithm_version=ALGORITHM_VERSION,
            products=products,
        )

    def _cartographic_availability(
        self,
        product_id: str,
        raster,
        availability: SolarAvailability,
        publication: dict[str, dict],
    ) -> SolarCartographicAvailability:
        if not raster.cartographic_eligible:
            return SolarCartographicAvailability(
                eligible=False,
                available=False,
                status="not_authorized",
                wms_layer_name=None,
                wms_service_url=None,
                style_id=None,
                legend=None,
            )

        expected_layer_name = solar_wms_layer_name(product_id)
        layer_publication = publication.get(product_id)
        manifest_sha = self._current_manifest_sha(product_id) if availability.verified else None
        published = bool(
            layer_publication
            and layer_publication.get("layer_name") == expected_layer_name
            and layer_publication.get("bundle_manifest_sha256") == manifest_sha
            and manifest_sha
        )
        if not availability.verified:
            status: CartographicStatus = "raster_not_verified"
        elif published:
            status = "published"
        else:
            status = "publication_missing"
        return SolarCartographicAvailability(
            eligible=True,
            available=published,
            status=status,
            wms_layer_name=expected_layer_name,
            wms_service_url=self._wms_service_url,
            style_id=SOLAR_STYLE_ID,
            legend=SolarLegend(**solar_style_metadata()),
        )

    def _current_manifest_sha(self, product_id: str) -> str | None:
        archive, _ = self.products_by_id[product_id]
        try:
            bundle = safe_bundle_file(self.root, "/".join(bundle_relative_parts(archive)))
            manifest_path = safe_bundle_file(bundle, "manifest.json")
            if not manifest_path.is_file() or manifest_path.stat().st_size > 1_048_576:
                return None
            return hashlib.sha256(manifest_path.read_bytes()).hexdigest()
        except (OSError, ValueError):
            return None

    def _published_products(self) -> dict[str, dict]:
        """Accept only the script-generated project whose bytes match its private marker."""
        if self._storage_error or self.configured_root.is_symlink():
            return {}
        try:
            project_path = safe_bundle_file(self.root, "solar.qgs")
            attachments_path = safe_bundle_file(self.root, SOLAR_WMS_ATTACHMENTS_FILENAME)
            publication_path = safe_bundle_file(self.root, SOLAR_WMS_PUBLICATION_FILENAME)
            if (
                not project_path.is_file()
                or not attachments_path.is_file()
                or not publication_path.is_file()
                or project_path.stat().st_size > 16 * 1024 * 1024
                or attachments_path.stat().st_size > 16 * 1024 * 1024
                or publication_path.stat().st_size > 1_048_576
            ):
                return {}
            publication = json.loads(publication_path.read_text(encoding="utf-8"))
            if not isinstance(publication, dict):
                return {}
            if (
                publication.get("generator") != SOLAR_WMS_GENERATOR_ID
                or publication.get("schema_version") != 1
                or publication.get("project_file") != SOLAR_WMS_PROJECT_FILENAME
                or publication.get("style_id") != SOLAR_STYLE_ID
                or publication.get("style") != solar_style_metadata()
                or publication.get("project_file_sha256")
                != hashlib.sha256(project_path.read_bytes()).hexdigest()
                or publication.get("project_attachments_file") != SOLAR_WMS_ATTACHMENTS_FILENAME
                or publication.get("project_attachments_sha256")
                != hashlib.sha256(attachments_path.read_bytes()).hexdigest()
            ):
                return {}
            entries = publication.get("products")
            if not isinstance(entries, list) or len(entries) > 4:
                return {}
            products: dict[str, dict] = {}
            for entry in entries:
                if not isinstance(entry, dict):
                    return {}
                product_id = entry.get("id")
                if product_id in products or product_id not in self.products_by_id:
                    return {}
                _, raster = self.products_by_id[product_id]
                if (
                    not raster.cartographic_eligible
                    or entry.get("layer_name") != solar_wms_layer_name(product_id)
                    or not isinstance(entry.get("bundle_manifest_sha256"), str)
                    or len(entry["bundle_manifest_sha256"]) != 64
                ):
                    return {}
                products[product_id] = entry
            return products
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            return {}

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
