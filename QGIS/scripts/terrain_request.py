"""Shared validation for Copernicus terrain preparation requests."""

from __future__ import annotations

import math
import os
from collections.abc import Sequence
from dataclasses import dataclass
from osgeo import osr


def _positive_int(name: str, default: int) -> int:
    try:
        value = int(os.environ.get(name, default))
    except ValueError as error:
        raise RuntimeError(f"{name} must be a positive integer") from error
    if value <= 0:
        raise RuntimeError(f"{name} must be a positive integer")
    return value


def _positive_float(name: str, default: float) -> float:
    try:
        value = float(os.environ.get(name, default))
    except ValueError as error:
        raise RuntimeError(f"{name} must be a positive number") from error
    if not math.isfinite(value) or value <= 0:
        raise RuntimeError(f"{name} must be a positive number")
    return value


MAX_TILES_PER_RUN = _positive_int("TERRAIN_MAX_TILES", 16)
MAX_BBOX_SPAN_DEGREES = _positive_float("TERRAIN_MAX_SPAN_DEGREES", 4.0)
MAX_RASTER_PIXELS = _positive_int("TERRAIN_MAX_RASTER_PIXELS", 30_000_000)
PROCESSING_RESOLUTION_M = 30
LEGACY_TERRAIN_PREPARATION_VERSION = "copernicus-glo30-cropped-v1"
PREVIOUS_TERRAIN_PREPARATION_VERSION = "copernicus-glo30-horn-buffered-2px-v1"
TERRAIN_PREPARATION_VERSION = "copernicus-glo30-horn-buffered-vrt-2px-v2"
HORN_NEIGHBORHOOD_CELLS = 1
BILINEAR_SUPPORT_CELLS = 1
PROCESSING_HALO_CELLS = HORN_NEIGHBORHOOD_CELLS + BILINEAR_SUPPORT_CELLS


@dataclass(frozen=True)
class TerrainProcessingGrid:
    crs: str
    projected_bounds: tuple[float, float, float, float]
    width: int
    height: int
    pixel_count: int
    resolution_m: int
    halo_m: int


def validate_bbox_values(values: Sequence[float]) -> tuple[float, float, float, float]:
    if len(values) != 4:
        raise ValueError("bbox must contain west, south, east and north")
    try:
        west, south, east, north = (float(value) for value in values)
    except (TypeError, ValueError) as error:
        raise ValueError("bbox coordinates must be numbers") from error
    if not all(math.isfinite(value) for value in (west, south, east, north)):
        raise ValueError("bbox coordinates must be finite")
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
        raise ValueError("bbox must be an increasing WGS84 longitude/latitude extent")
    if east - west > MAX_BBOX_SPAN_DEGREES or north - south > MAX_BBOX_SPAN_DEGREES:
        raise ValueError(
            f"extent exceeds the configured maximum of {MAX_BBOX_SPAN_DEGREES:g}° per side"
        )
    return west, south, east, north


def parse_bbox_text(value: str) -> tuple[float, float, float, float]:
    try:
        parts = [float(part.strip()) for part in value.split(",")]
    except (AttributeError, ValueError) as error:
        raise ValueError("bbox must be west,south,east,north") from error
    return validate_bbox_values(parts)


def tile_stem(longitude: int, latitude: int) -> str:
    northing = f"{'N' if latitude >= 0 else 'S'}{abs(latitude):02d}_00"
    easting = f"{'E' if longitude >= 0 else 'W'}{abs(longitude):03d}_00"
    return f"Copernicus_DSM_COG_10_{northing}_{easting}_DEM"


def local_metric_crs(bbox: Sequence[float]) -> str:
    west, south, east, north = bbox
    longitude = (west + east) / 2
    latitude = (south + north) / 2
    if latitude >= 84:
        return "EPSG:3413"
    if latitude <= -80:
        return "EPSG:3031"
    zone = max(1, min(60, int((longitude + 180) // 6) + 1))
    return f"EPSG:{32600 + zone if latitude >= 0 else 32700 + zone}"


def terrain_processing_grid(
    bbox: Sequence[float], resolution_m: int = PROCESSING_RESOLUTION_M
) -> TerrainProcessingGrid:
    """Return an outward-aligned metric grid with real support for Horn and bilinear warp.

    Horn needs one neighboring output cell to calculate a derivative at a target
    cell. Bilinear reprojection needs source samples around the outer target
    centers. One cell of each support is therefore retained on every side;
    bounds are then rounded outward to the 30 m grid, which can only add support.
    """
    west, south, east, north = validate_bbox_values(bbox)
    if isinstance(resolution_m, bool) or not isinstance(resolution_m, int) or resolution_m <= 0:
        raise ValueError("processing resolution must be a positive integer in metres")

    target_code = int(local_metric_crs((west, south, east, north)).split(":")[1])
    source_crs = osr.SpatialReference()
    target_crs = osr.SpatialReference()
    if source_crs.ImportFromEPSG(4326) != 0 or target_crs.ImportFromEPSG(target_code) != 0:
        raise ValueError("could not initialize the terrain processing projection")
    source_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    target_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    transformation = osr.CoordinateTransformation(source_crs, target_crs)

    samples = 64
    boundary: list[tuple[float, float]] = []
    for index in range(samples + 1):
        fraction = index / samples
        longitude = west + (east - west) * fraction
        latitude = south + (north - south) * fraction
        boundary.extend(((longitude, south), (longitude, north), (west, latitude), (east, latitude)))
    try:
        projected = [transformation.TransformPoint(longitude, latitude) for longitude, latitude in boundary]
    except (RuntimeError, ValueError) as error:
        raise ValueError("could not project the requested terrain extent") from error
    eastings = [point[0] for point in projected]
    northings = [point[1] for point in projected]
    if not all(math.isfinite(value) for value in (*eastings, *northings)):
        raise ValueError("the projected terrain extent contains invalid coordinates")

    halo_m = PROCESSING_HALO_CELLS * resolution_m
    minimum_x = math.floor((min(eastings) - halo_m) / resolution_m) * resolution_m
    minimum_y = math.floor((min(northings) - halo_m) / resolution_m) * resolution_m
    maximum_x = math.ceil((max(eastings) + halo_m) / resolution_m) * resolution_m
    maximum_y = math.ceil((max(northings) + halo_m) / resolution_m) * resolution_m
    width = int(round((maximum_x - minimum_x) / resolution_m))
    height = int(round((maximum_y - minimum_y) / resolution_m))
    if width <= 0 or height <= 0:
        raise ValueError("the buffered terrain processing grid is empty")
    return TerrainProcessingGrid(
        crs=f"EPSG:{target_code}",
        projected_bounds=(minimum_x, minimum_y, maximum_x, maximum_y),
        width=width,
        height=height,
        pixel_count=width * height,
        resolution_m=resolution_m,
        halo_m=halo_m,
    )


def projected_raster_dimensions(
    bbox: Sequence[float], resolution_m: int = PROCESSING_RESOLUTION_M
) -> tuple[int, int, int]:
    """Estimate the padded, outward-aligned output dimensions before acquisition."""
    grid = terrain_processing_grid(bbox, resolution_m)
    return grid.width, grid.height, grid.pixel_count


def validate_raster_pixel_limit(bbox: Sequence[float]) -> tuple[int, int, int]:
    width, height, pixel_count = projected_raster_dimensions(bbox)
    if pixel_count > MAX_RASTER_PIXELS:
        pixel_millions = pixel_count / 1_000_000
        limit_millions = MAX_RASTER_PIXELS / 1_000_000
        raise ValueError(
            f"projected raster at {PROCESSING_RESOLUTION_M} m would contain "
            f"{pixel_millions:.1f} million pixels; limit is {limit_millions:g} million"
        )
    return width, height, pixel_count


def selected_tiles(bbox: Sequence[float]) -> list[str]:
    west, south, east, north = validate_bbox_values(bbox)
    grid = terrain_processing_grid((west, south, east, north))
    if grid.pixel_count > MAX_RASTER_PIXELS:
        pixel_millions = grid.pixel_count / 1_000_000
        limit_millions = MAX_RASTER_PIXELS / 1_000_000
        raise ValueError(
            f"buffered projected raster at {PROCESSING_RESOLUTION_M} m would contain "
            f"{pixel_millions:.1f} million pixels; limit is {limit_millions:g} million"
        )

    source_crs = osr.SpatialReference()
    target_crs = osr.SpatialReference()
    source_crs.ImportFromEPSG(4326)
    target_crs.ImportFromEPSG(int(grid.crs.split(":")[1]))
    source_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    target_crs.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    inverse = osr.CoordinateTransformation(target_crs, source_crs)
    minimum_x, minimum_y, maximum_x, maximum_y = grid.projected_bounds
    samples = 64
    projected_boundary: list[tuple[float, float]] = []
    for index in range(samples + 1):
        fraction = index / samples
        x = minimum_x + (maximum_x - minimum_x) * fraction
        y = minimum_y + (maximum_y - minimum_y) * fraction
        projected_boundary.extend(((x, minimum_y), (x, maximum_y), (minimum_x, y), (maximum_x, y)))
    try:
        geographic = [inverse.TransformPoint(x, y) for x, y in projected_boundary]
    except (RuntimeError, ValueError) as error:
        raise ValueError("could not select source tiles for the buffered terrain extent") from error
    if not all(math.isfinite(value) for point in geographic for value in point[:2]):
        raise ValueError("the buffered terrain extent projects to invalid geographic coordinates")

    center_longitude = (west + east) / 2
    longitudes = [point[0] + 360 * round((center_longitude - point[0]) / 360) for point in geographic]
    latitudes = [point[1] for point in geographic]
    first_x, last_x = math.floor(min(longitudes)), math.ceil(max(longitudes)) - 1
    first_y = max(-90, math.floor(max(-90.0, min(latitudes))))
    last_y = min(89, math.ceil(min(90.0, max(latitudes))) - 1)
    stems = sorted({
        tile_stem(((x + 180) % 360) - 180, y)
        for y in range(first_y, last_y + 1)
        for x in range(first_x, last_x + 1)
    })
    if not stems or len(stems) > MAX_TILES_PER_RUN:
        raise ValueError(
            f"area intersects {len(stems)} Copernicus tiles; limit is {MAX_TILES_PER_RUN}"
        )
    return stems
