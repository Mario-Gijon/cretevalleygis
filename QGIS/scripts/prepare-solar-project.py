#!/usr/bin/env python3
"""Build the independent, verified PVGIS irradiation WMS project."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path

from qgis.PyQt.QtGui import QColor
from qgis.core import (
    Qgis,
    QgsApplication,
    QgsColorRampShader,
    QgsCoordinateReferenceSystem,
    QgsLayerMetadata,
    QgsProject,
    QgsRasterLayer,
    QgsRasterShader,
    QgsRasterTransparency,
    QgsRectangle,
    QgsReferencedRectangle,
    QgsSingleBandPseudoColorRenderer,
)
from osgeo import gdal

from solar_products import (
    ARCHIVES,
    ATTRIBUTION,
    DATASET_RELEASE,
    PERIOD,
    SOLAR_COLOR_STOPS,
    SOLAR_WMS_ATTACHMENTS_FILENAME,
    SOLAR_WMS_GENERATOR_ID,
    SOLAR_WMS_PROJECT_FILENAME,
    SOLAR_WMS_PUBLICATION_FILENAME,
    SOLAR_STYLE_ID,
    SOLAR_STYLE_MAXIMUM,
    SOLAR_STYLE_MINIMUM,
    bundle_relative_parts,
    safe_bundle_file,
    solar_wms_layer_name,
    solar_style_metadata,
    validate_manifest_identity,
    verification_record_matches,
)


GENERATOR_ID = SOLAR_WMS_GENERATOR_ID
PROJECT_FILENAME = SOLAR_WMS_PROJECT_FILENAME
ATTACHMENTS_FILENAME = SOLAR_WMS_ATTACHMENTS_FILENAME
PUBLICATION_FILENAME = SOLAR_WMS_PUBLICATION_FILENAME
MAX_METADATA_BYTES = 1_048_576
MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024
gdal.SetConfigOption("GDAL_PAM_ENABLED", "NO")


def sha256_bytes(contents: bytes) -> str:
    return hashlib.sha256(contents).hexdigest()


def _read_verified_archives(root: Path, archives) -> tuple[list[dict], list[tuple[object, object, Path]]]:
    publication_products: list[dict] = []
    layers: list[tuple[object, object, Path]] = []
    if root.is_symlink() or not root.is_dir():
        return publication_products, layers

    for archive in archives.values():
        try:
            bundle = safe_bundle_file(root, "/".join(bundle_relative_parts(archive)))
            manifest_path = safe_bundle_file(bundle, "manifest.json")
            marker_path = safe_bundle_file(bundle, "verification.json")
            if not bundle.is_dir() or not manifest_path.is_file() or not marker_path.is_file():
                continue
            if (
                manifest_path.stat().st_size > MAX_METADATA_BYTES
                or marker_path.stat().st_size > MAX_METADATA_BYTES
            ):
                continue
            manifest_bytes = manifest_path.read_bytes()
            marker_bytes = marker_path.read_bytes()
            manifest = json.loads(manifest_bytes)
            marker = json.loads(marker_bytes)
            asset_entries = validate_manifest_identity(manifest, archive)
            if not verification_record_matches(bundle, archive, manifest_bytes, marker):
                continue
            for raster in archive.rasters:
                if not raster.cartographic_eligible:
                    continue
                prepared_name = f"{Path(raster.filename).stem}.cog.tif"
                prepared = safe_bundle_file(bundle, f"prepared/{prepared_name}")
                record = asset_entries[raster.product_id].get("prepared")
                if (
                    not prepared.is_file()
                    or not isinstance(record, dict)
                    or record.get("filename") != prepared_name
                    or record.get("format") != "COG"
                    or record.get("native_values_exact") is not True
                ):
                    continue
                layer = QgsRasterLayer(str(prepared), solar_wms_layer_name(raster.product_id), "gdal")
                if not layer.isValid() or layer.bandCount() != 1:
                    continue
                layers.append((archive, raster, prepared))
                publication_products.append({
                    "id": raster.product_id,
                    "layer_name": solar_wms_layer_name(raster.product_id),
                    "bundle_manifest_sha256": sha256_bytes(manifest_bytes),
                })
        except (OSError, ValueError, TypeError, json.JSONDecodeError):
            # A damaged or unverified bundle is never promoted into the WMS project.
            continue
    return publication_products, layers


def _publication_is_current(root: Path, expected_products: list[dict]) -> bool:
    project_path = root / PROJECT_FILENAME
    attachments_path = root / ATTACHMENTS_FILENAME
    publication_path = root / PUBLICATION_FILENAME
    if (
        not project_path.is_file()
        or project_path.is_symlink()
        or not attachments_path.is_file()
        or attachments_path.is_symlink()
        or attachments_path.stat().st_size > MAX_ATTACHMENT_BYTES
        or not publication_path.is_file()
        or publication_path.is_symlink()
    ):
        return False
    try:
        if publication_path.stat().st_size > MAX_METADATA_BYTES:
            return False
        publication = json.loads(publication_path.read_text(encoding="utf-8"))
        if not isinstance(publication, dict):
            return False
        project_bytes = project_path.read_bytes()
        return (
            publication.get("generator") == GENERATOR_ID
            and publication.get("schema_version") == 1
            and publication.get("style_id") == SOLAR_STYLE_ID
            and publication.get("style") == solar_style_metadata()
            and publication.get("project_file_sha256") == sha256_bytes(project_bytes)
            and publication.get("project_attachments_file") == ATTACHMENTS_FILENAME
            and publication.get("project_attachments_sha256")
            == sha256_bytes(attachments_path.read_bytes())
            and publication.get("products") == expected_products
        )
    except (OSError, ValueError, TypeError, json.JSONDecodeError):
        return False


def style_irradiation(layer: QgsRasterLayer, nodata: float) -> None:
    """Apply the shared numerical ramp and keep source NoData fully transparent."""
    items = [
        QgsColorRampShader.ColorRampItem(
            value,
            QColor(color),
            f"{value:,.0f} kWh/m²/year",
        )
        for value, color in SOLAR_COLOR_STOPS
    ]
    color_shader = QgsColorRampShader(SOLAR_STYLE_MINIMUM, SOLAR_STYLE_MAXIMUM)
    color_shader.setColorRampType(QgsColorRampShader.Interpolated)
    color_shader.setClip(False)
    color_shader.setColorRampItemList(items)
    raster_shader = QgsRasterShader(SOLAR_STYLE_MINIMUM, SOLAR_STYLE_MAXIMUM)
    raster_shader.setRasterShaderFunction(color_shader)

    renderer = QgsSingleBandPseudoColorRenderer(layer.dataProvider(), 1, raster_shader)
    renderer.setClassificationMin(SOLAR_STYLE_MINIMUM)
    renderer.setClassificationMax(SOLAR_STYLE_MAXIMUM)
    renderer.setNodataColor(QColor(0, 0, 0, 0))
    transparency = QgsRasterTransparency()
    transparent_pixel = QgsRasterTransparency.TransparentSingleValuePixel()
    transparent_pixel.min = nodata
    transparent_pixel.max = nodata
    transparent_pixel.percentTransparent = 100.0
    transparency.setTransparentSingleValuePixelList([transparent_pixel])
    renderer.setRasterTransparency(transparency)
    layer.setRenderer(renderer)
    layer.triggerRepaint()


def _configure_layer(project: QgsProject, archive, raster, path: Path) -> QgsRasterLayer:
    layer_name = solar_wms_layer_name(raster.product_id)
    layer = QgsRasterLayer(str(path), layer_name, "gdal")
    if not layer.isValid():
        raise RuntimeError(f"Verified solar raster could not be opened: {layer_name}")
    layer.setName(f"{raster.source} — {'Horizontal' if raster.plane == 'horizontal' else 'Optimal tilt'}")
    style_irradiation(layer, raster.nodata)

    description = (
        f"PVGIS 6 annual solar irradiation, {raster.source}, {raster.plane}, {PERIOD}. "
        f"Grid spacing {raster.pixel_size_degrees:g}°. Values are unchanged and expressed as "
        f"{raster.expected_gdal_unit}. Source: {archive.record_url}. License: CC BY 4.0. "
        f"{ATTRIBUTION}. NoData is transparent; the raster extent does not imply valid data coverage."
    )
    metadata = QgsLayerMetadata(layer.metadata())
    metadata.setTitle(f"PVGIS 6 — {raster.source} — {raster.plane} — {PERIOD}")
    metadata.setIdentifier(raster.product_id)
    metadata.setAbstract(description)
    metadata.setLicenses(["CC BY 4.0"])
    metadata.setKeywords({"theme": ["solar irradiation", raster.variable], "place": [raster.source]})
    layer.setMetadata(metadata)

    server_properties = layer.serverProperties()
    server_properties.setShortName(layer_name)
    server_properties.setTitle(f"{raster.source} · {'Horizontal' if raster.plane == 'horizontal' else 'Optimal tilt'} · {PERIOD}")
    server_properties.setAbstract(description)
    server_properties.setKeywordList(
        ", ".join(["PVGIS 6", "annual irradiation", raster.source, raster.plane, PERIOD])
    )

    if layer.crs().authid() != "EPSG:4326":
        raise RuntimeError(f"Solar product CRS differs from its pinned specification: {layer_name}")
    project.addMapLayer(layer, False)
    return layer


def prepare_project(root: Path, *, archives=None, force: bool = False) -> dict:
    """Generate or reuse the solar project; callers own bundle verification."""
    root = Path(root)
    selected_archives = archives or ARCHIVES
    products, layer_specs = _read_verified_archives(root, selected_archives)
    if not force and _publication_is_current(root, products):
        return {"status": "current", "layers": [item["layer_name"] for item in products]}

    project_path = root / PROJECT_FILENAME
    attachments_path = root / ATTACHMENTS_FILENAME
    publication_path = root / PUBLICATION_FILENAME
    if (project_path.exists() or attachments_path.exists()) and not publication_path.exists():
        raise RuntimeError("Refusing to replace an unmanaged solar.qgs project")
    if publication_path.exists():
        try:
            existing = json.loads(publication_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as error:
            raise RuntimeError("Refusing to replace an invalid solar project publication record") from error
        if not isinstance(existing, dict):
            raise RuntimeError("Refusing to replace an invalid solar project publication record")
        if existing.get("generator") != GENERATOR_ID:
            raise RuntimeError("Refusing to replace a solar project generated by another tool")

    root.mkdir(parents=True, exist_ok=True)
    project = QgsProject.instance()
    project.clear()
    project.setFilePathStorage(Qgis.FilePathType.Relative)
    project.setCrs(QgsCoordinateReferenceSystem("EPSG:3857"))
    project.setTitle("PVGIS 6 · Solar irradiation · 2014–2024")
    project.setBackgroundColor(QColor("#ffffff"))
    project_metadata = project.metadata()
    project_metadata.setTitle("PVGIS 6 solar irradiation — Crete Valley GIS")
    project_metadata.setAbstract(
        "Four independently selectable annual irradiation rasters from PVGIS 6, "
        "2014–2024. ERA5 and SARAH3 remain separate; no source fills another source's gaps. "
        "Shared absolute scale: 865.344–2606.178 kWh/m²/year, based on the combined valid-pixel "
        "2nd–98th percentiles. Values outside the scale clamp to endpoint colours; NoData is transparent. "
        f"{ATTRIBUTION}; CC BY 4.0."
    )
    project_metadata.setKeywords({"theme": ["solar irradiation", "PVGIS"], "place": ["global"]})
    project.setMetadata(project_metadata)
    group = project.layerTreeRoot().addGroup("Solar irradiation · PVGIS 6 · 2014–2024")

    layer_names = []
    for archive, raster, path in layer_specs:
        layer = _configure_layer(project, archive, raster, path)
        group.addLayer(layer)
        layer_names.append(solar_wms_layer_name(raster.product_id))

    view_crs = QgsCoordinateReferenceSystem("EPSG:3857")
    project.viewSettings().setDefaultViewExtent(
        QgsReferencedRectangle(
            QgsRectangle(-20_037_508.34, -7_346_000.0, 20_037_508.34, 12_958_000.0),
            view_crs,
        )
    )

    temporary_project = root / f".solar-project-{os.getpid()}.qgs"
    temporary_attachments = root / f"{temporary_project.stem}_attachments.zip"
    try:
        if not project.write(str(temporary_project)):
            raise RuntimeError("QGIS could not write the solar project")
        if not temporary_attachments.is_file():
            raise RuntimeError("QGIS did not write the solar project attachment archive")
        with temporary_project.open("rb") as handle:
            os.fsync(handle.fileno())
        with temporary_attachments.open("rb") as handle:
            os.fsync(handle.fileno())
        project_sha = sha256_bytes(temporary_project.read_bytes())
        attachments_sha = sha256_bytes(temporary_attachments.read_bytes())
        os.replace(temporary_attachments, attachments_path)
        os.replace(temporary_project, project_path)
    finally:
        temporary_project.unlink(missing_ok=True)
        temporary_attachments.unlink(missing_ok=True)

    publication = {
        "generator": GENERATOR_ID,
        "schema_version": 1,
        "project_file": PROJECT_FILENAME,
        "project_file_sha256": project_sha,
        "project_attachments_file": ATTACHMENTS_FILENAME,
        "project_attachments_sha256": attachments_sha,
        "style_id": SOLAR_STYLE_ID,
        "style": solar_style_metadata(),
        "products": products,
    }
    publication_tmp = root / f".{PUBLICATION_FILENAME}.{os.getpid()}.tmp"
    try:
        publication_tmp.write_text(json.dumps(publication, sort_keys=True, separators=(",", ":")) + "\n", encoding="utf-8")
        with publication_tmp.open("rb") as handle:
            os.fsync(handle.fileno())
        os.replace(publication_tmp, publication_path)
    finally:
        publication_tmp.unlink(missing_ok=True)
    return {"status": "written", "layers": layer_names}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", default=os.environ.get("SOLAR_PRODUCTS_ROOT", "/io/data/solar"))
    parser.add_argument("--force", action="store_true", help="Rebuild a project generated by this script")
    args = parser.parse_args()
    configured_root = Path(args.root).expanduser()
    if configured_root.is_symlink():
        raise SystemExit("The solar project root must not be a symbolic link")
    root = configured_root.resolve(strict=False)
    allowed_root = Path("/io/data").resolve(strict=False)
    if root != allowed_root and allowed_root not in root.parents:
        raise SystemExit("The solar project root must be inside /io/data")
    QgsApplication.setPrefixPath(os.environ.get("QGIS_PREFIX_PATH", "/usr"), True)
    app = QgsApplication([], False)
    app.initQgis()
    try:
        result = prepare_project(root, force=args.force)
        print(json.dumps(result, sort_keys=True), flush=True)
    finally:
        app.exitQgis()


if __name__ == "__main__":
    main()
