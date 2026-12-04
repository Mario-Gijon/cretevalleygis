#!/usr/bin/env python3
"""Exercise a running QGIS Server solar WMS and report bounded real requests."""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import re
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen
import xml.etree.ElementTree as ET

from qgis.PyQt.QtGui import QImage
from osgeo import gdal

from solar_products import (
    IRRADIATION_ARCHIVE,
    SOLAR_COLOR_STOPS,
    SOLAR_STYLE_ID,
    bundle_relative_parts,
    solar_wms_layer_name,
)


PRODUCTS = {raster.product_id: raster for raster in IRRADIATION_ARCHIVE.rasters}
_SAMPLED_RSS_PEAK = 0
PLACES = {
    "Jaen": (37.70, -3.95, 37.85, -3.65),
    "Crete": (35.10, 24.55, 35.40, 25.05),
    "Marrakech": (31.48, -8.05, 31.78, -7.80),
    "Santiago": (-33.55, -70.85, -33.30, -70.50),
    "Sydney": (-34.05, 150.95, -33.70, 151.35),
    "Jakarta": (-6.35, 106.65, -6.05, 106.95),
    "Ottawa": (45.25, -75.85, 45.50, -75.55),
}


def _alpha_fraction(data: bytes) -> float:
    image = QImage.fromData(data, "PNG")
    if image.isNull():
        raise AssertionError("QGIS Server returned an invalid PNG")
    visible = 0
    total = image.width() * image.height()
    for y in range(image.height()):
        for x in range(image.width()):
            if image.pixelColor(x, y).alpha() > 0:
                visible += 1
    return visible / total


def _rss_bytes() -> int | None:
    try:
        pids = subprocess.check_output(["pidof", "qgis_mapserv.fcgi"], text=True).split()
        values = []
        for pid in pids:
            status = Path(f"/proc/{pid}/status").read_text()
            match = re.search(r"^VmRSS:\s+(\d+)\s+kB$", status, re.MULTILINE)
            if match:
                values.append(int(match.group(1)) * 1024)
        return max(values) if values else None
    except (OSError, subprocess.SubprocessError):
        return None


def _fetch(base_url: str, params: dict[str, str], *, maximum_bytes: int = 5_000_000) -> tuple[bytes, str, float, int]:
    global _SAMPLED_RSS_PEAK
    url = base_url.rstrip("/") + "?" + urlencode(params)
    started = time.perf_counter()
    try:
        with urlopen(url, timeout=30) as response:
            body = response.read(maximum_bytes + 1)
            status = response.status
            content_type = response.headers.get_content_type()
    except HTTPError as error:
        body = error.read(maximum_bytes + 1)
        status = error.code
        content_type = error.headers.get_content_type()
    except URLError as error:
        raise AssertionError(f"QGIS Server request failed: {error.reason}") from error
    elapsed = time.perf_counter() - started
    rss = _rss_bytes()
    if rss is not None:
        _SAMPLED_RSS_PEAK = max(_SAMPLED_RSS_PEAK, rss)
    if len(body) > maximum_bytes:
        raise AssertionError("QGIS Server response exceeded the bounded validation size")
    return body, content_type, elapsed, status


def _wms_map(
    base_url: str,
    layer: str,
    bbox: tuple[float, float, float, float],
    *,
    width: int = 256,
    height: int = 256,
    crs: str = "EPSG:4326",
    bbox_axis_order: str = "latlon",
) -> tuple[bytes, float]:
    south, west, north, east = bbox
    if crs == "EPSG:4326" and bbox_axis_order == "latlon":
        bbox_text = f"{south},{west},{north},{east}"
    else:
        bbox_text = f"{west},{south},{east},{north}"
    body, content_type, elapsed, status = _fetch(base_url, {
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetMap",
        "LAYERS": layer,
        "STYLES": "",
        "CRS": crs,
        "BBOX": bbox_text,
        "WIDTH": str(width),
        "HEIGHT": str(height),
        "FORMAT": "image/png",
        "TRANSPARENT": "TRUE",
    })
    if status != 200 or content_type != "image/png":
        message = body[:500].decode("utf-8", "replace")
        raise AssertionError(f"GetMap failed for {layer}: HTTP {status}, {content_type}, {message}")
    return body, elapsed


def _web_mercator(lon: float, lat: float) -> tuple[float, float]:
    radius = 6_378_137.0
    latitude = max(-85.05112878, min(85.05112878, lat))
    return (
        radius * math.radians(lon),
        radius * math.log(math.tan(math.pi / 4 + math.radians(latitude) / 2)),
    )


def validate(base_url: str) -> dict:
    global _SAMPLED_RSS_PEAK
    _SAMPLED_RSS_PEAK = _rss_bytes() or 0
    rss_start = _SAMPLED_RSS_PEAK or None
    overview_results = {}
    solar_root = Path("/io/data/solar")
    if not (solar_root / "solar.qgs").is_file() or not (solar_root / "solar_attachments.zip").is_file():
        raise AssertionError("The solar project or its QGIS attachment archive is missing")
    for product_id, raster in PRODUCTS.items():
        raster_path = solar_root.joinpath(
            *bundle_relative_parts(IRRADIATION_ARCHIVE),
            "prepared",
            Path(raster.filename).stem + ".cog.tif",
        )
        dataset = gdal.Open(str(raster_path), gdal.GA_ReadOnly)
        if dataset is None:
            raise AssertionError(f"Verified COG could not be opened for {product_id}")
        band = dataset.GetRasterBand(1)
        overviews = [
            [band.GetOverview(index).XSize, band.GetOverview(index).YSize]
            for index in range(band.GetOverviewCount())
        ]
        if not overviews:
            raise AssertionError(f"COG display overviews are missing for {product_id}")
        overview_results[product_id] = overviews
        dataset = None

    capabilities, mime, _, status = _fetch(base_url, {
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetCapabilities",
    })
    if status != 200 or mime not in {"text/xml", "application/xml"}:
        raise AssertionError(f"GetCapabilities failed: HTTP {status}, {mime}")
    root = ET.fromstring(capabilities)
    layer_nodes = [node for node in root.iter() if node.tag.endswith("Layer")]
    named_layers = {
        name_node.text: node
        for node in layer_nodes
        for name_node in node
        if name_node.tag.endswith("Name") and name_node.text
    }
    expected_names = {solar_wms_layer_name(product_id) for product_id in PRODUCTS}
    if not expected_names.issubset(named_layers):
        raise AssertionError(f"GetCapabilities is missing solar layers: {sorted(expected_names - named_layers)}")
    layer_crs = {}
    for name in sorted(expected_names):
        node = named_layers[name]
        crs_values = {
            child.text for child in node
            if child.tag.endswith("CRS") or child.tag.endswith("SRS")
        }
        layer_crs[name] = sorted(crs_values)
        if "EPSG:3857" not in crs_values or "EPSG:4326" not in crs_values:
            raise AssertionError(f"Layer {name} does not advertise both EPSG:3857 and EPSG:4326")

    image_results = []
    for product_id, raster in PRODUCTS.items():
        name = solar_wms_layer_name(product_id)
        for place, bbox in PLACES.items():
            image, elapsed = _wms_map(base_url, name, bbox)
            image_results.append({
                "product_id": product_id,
                "place": place,
                "alpha_fraction": round(_alpha_fraction(image), 6),
                "seconds": round(elapsed, 4),
            })

    sample_layer = solar_wms_layer_name("pvgis6.annual_irradiation.era5.horizontal.2014-2024")
    marine_image, marine_time = _wms_map(base_url, sample_layer, (34.95, 26.95, 35.05, 27.05))
    outside_era5, outside_time = _wms_map(base_url, sample_layer, (79.9, 10.0, 80.1, 10.2))
    border_image, border_time = _wms_map(base_url, sample_layer, (42.7, -2.0, 43.5, 0.0))
    chile_sarah, chile_sarah_time = _wms_map(
        base_url,
        solar_wms_layer_name("pvgis6.annual_irradiation.sarah3.horizontal.2014-2024"),
        PLACES["Santiago"],
    )
    chile_era5, chile_era5_time = _wms_map(base_url, sample_layer, PLACES["Santiago"])
    marine_fraction = _alpha_fraction(marine_image)
    outside_fraction = _alpha_fraction(outside_era5)
    border_fraction = _alpha_fraction(border_image)
    chile_sarah_fraction = _alpha_fraction(chile_sarah)
    chile_era5_fraction = _alpha_fraction(chile_era5)
    if marine_fraction != 0.0:
        raise AssertionError(f"Marine NoData was not transparent (alpha fraction {marine_fraction})")
    if outside_fraction != 0.0:
        raise AssertionError(f"Area outside the ERA5 raster was not transparent ({outside_fraction})")
    if border_fraction == 0.0:
        raise AssertionError("The country-border-crossing sample returned no valid ERA5 cells")
    if chile_sarah_fraction != 0.0 or chile_era5_fraction == 0.0:
        raise AssertionError("SARAH3/ERA5 coverage was conflated outside the SARAH3 extent")

    legend_results = []
    for product_id in PRODUCTS:
        layer = solar_wms_layer_name(product_id)
        body, content_type, elapsed, status = _fetch(base_url, {
            "SERVICE": "WMS",
            "VERSION": "1.3.0",
            "REQUEST": "GetLegendGraphic",
            "FORMAT": "image/png",
            "LAYER": layer,
            "STYLE": "default",
        })
        if status != 200 or content_type != "image/png" or not _alpha_fraction(body):
            raise AssertionError(f"GetLegendGraphic failed for {layer}: HTTP {status}, {content_type}")
        legend_results.append({"layer": layer, "bytes": len(body), "seconds": round(elapsed, 4)})

    invalid_body, invalid_type, _, invalid_status = _fetch(base_url, {
        "SERVICE": "WMS",
        "VERSION": "1.3.0",
        "REQUEST": "GetMap",
        "LAYERS": "solar_unknown_layer",
        "STYLES": "",
        "CRS": "EPSG:4326",
        "BBOX": "35,24,36,25",
        "WIDTH": "32",
        "HEIGHT": "32",
        "FORMAT": "image/png",
        "TRANSPARENT": "TRUE",
    })
    invalid_text = invalid_body.decode("utf-8", "replace").lower()
    if invalid_status not in {200, 400, 404} or b"image/png" in invalid_body[:16]:
        raise AssertionError("An unknown layer did not return a WMS exception")
    if any(secret in invalid_text for secret in ("/io/data", "/scripts/", "traceback", "solar-project.json")):
        raise AssertionError("An unknown-layer error exposed an internal path or traceback")

    performance = []
    for label, center, span in (
        ("world", (0.0, 0.0), (40_075_016.68, 20_037_508.34)),
        ("regional", _web_mercator(24.8, 35.25), (1_500_000.0, 1_000_000.0)),
        ("local", _web_mercator(24.8, 35.25), (25_000.0, 18_000.0)),
    ):
        cx, cy = center
        sx, sy = span
        bbox = f"{cx - sx / 2},{cy - sy / 2},{cx + sx / 2},{cy + sy / 2}"
        for size in (256, 512):
            _, _, elapsed, status = _fetch(base_url, {
                "SERVICE": "WMS",
                "VERSION": "1.3.0",
                "REQUEST": "GetMap",
                "LAYERS": sample_layer,
                "STYLES": "",
                "CRS": "EPSG:3857",
                "BBOX": bbox,
                "WIDTH": str(size),
                "HEIGHT": str(size),
                "FORMAT": "image/png",
                "TRANSPARENT": "TRUE",
            })
            if status != 200:
                raise AssertionError(f"{label} {size}x{size} EPSG:3857 GetMap failed")
            performance.append({"area": label, "size": f"{size}x{size}", "seconds": round(elapsed, 4)})

    return {
        "getcapabilities": "passed",
        "layers": sorted(expected_names),
        "layer_crs": layer_crs,
        "style_id": SOLAR_STYLE_ID,
        "style_stops": len(SOLAR_COLOR_STOPS),
        "cog_overviews": overview_results,
        "location_requests": image_results,
        "marine_nodata_alpha_fraction": marine_fraction,
        "outside_era5_alpha_fraction": outside_fraction,
        "border_crossing_alpha_fraction": border_fraction,
        "santiago_sarah3_alpha_fraction": chile_sarah_fraction,
        "santiago_era5_alpha_fraction": chile_era5_fraction,
        "case_timings_seconds": {
            "marine": round(marine_time, 4),
            "outside_era5": round(outside_time, 4),
            "border_crossing": round(border_time, 4),
            "santiago_sarah3": round(chile_sarah_time, 4),
            "santiago_era5": round(chile_era5_time, 4),
        },
        "legends": legend_results,
        "unknown_layer": {"http_status": invalid_status, "content_type": invalid_type, "sanitized": True},
        "performance": performance,
        "qgis_server_rss_start_bytes": rss_start,
        "qgis_server_rss_peak_sampled_bytes": _SAMPLED_RSS_PEAK or None,
        "qgis_server_rss_end_bytes": _rss_bytes(),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1/ogc/solar")
    parser.add_argument("--summary", action="store_true", help="Print a concise coverage and timing report")
    args = parser.parse_args()
    result = validate(args.url)
    if args.summary:
        result["location_summary"] = [
            {
                "place": place,
                "nonempty_products": sum(
                    1 for request in result["location_requests"]
                    if request["place"] == place and request["alpha_fraction"] > 0
                ),
                "requests": sum(1 for request in result["location_requests"] if request["place"] == place),
            }
            for place in PLACES
        ]
        result.pop("location_requests", None)
    print(json.dumps(result, indent=2, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
