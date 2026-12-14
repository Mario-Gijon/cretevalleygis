"""Bounded vector operations using OGR/GEOS."""

from __future__ import annotations

import json
import heapq
import math
from dataclasses import dataclass
from typing import Any

from osgeo import ogr, osr

from app.geojson_validation import (
    MAX_GEOMETRY_JSON_BYTES as MAX_PERSISTED_GEOMETRY_JSON_BYTES,
    MAX_GEOMETRY_VERTICES as MAX_PERSISTED_GEOMETRY_VERTICES,
    GeoJSONValidationError,
    validate_geojson_geometry,
)
from terrain_request import local_metric_crs


MAX_BUFFER_DISTANCE_M = 50_000.0
MAX_BUFFER_INPUT_VERTICES = 10_000
MAX_BUFFER_GEOMETRY_SPAN_DEGREES = 4.0
MAX_BUFFERED_SPAN_METERS = 500_000.0
MAX_GEOMETRY_VERTICES = MAX_PERSISTED_GEOMETRY_VERTICES
MAX_OVERLAY_INPUT_VERTICES = MAX_GEOMETRY_VERTICES * 2
MAX_OVERLAY_RESULT_VERTICES = MAX_PERSISTED_GEOMETRY_VERTICES
MAX_OVERLAY_MULTIPLE_GEOMETRIES = 20
MAX_OVERLAY_INTERMEDIATE_VERTICES = MAX_OVERLAY_INPUT_VERTICES
MAX_CONVEX_HULL_GEOMETRIES = 20
MAX_CONVEX_HULL_INPUT_VERTICES = 100_000
MAX_CONVEX_HULL_RESULT_VERTICES = MAX_PERSISTED_GEOMETRY_VERTICES
MAX_SIMPLIFY_TOLERANCE_M = 50_000.0
MAX_SIMPLIFY_INPUT_VERTICES = MAX_PERSISTED_GEOMETRY_VERTICES
MAX_SIMPLIFY_RESULT_VERTICES = MAX_PERSISTED_GEOMETRY_VERTICES
MAX_SPLIT_CUT_GEOMETRIES = 20
MAX_SPLIT_CUT_LINES = 20
MAX_SPLIT_CUT_VERTICES = 10_000
MAX_SPLIT_PREFLIGHT_COMPARISONS = 250_000
MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS = 10_000
MAX_SPLIT_INTERMEDIATE_VERTICES = 100_000
MAX_SPLIT_RESULT_PIECES = 100
MAX_SPLIT_RESULT_VERTICES = MAX_PERSISTED_GEOMETRY_VERTICES
MAX_SPLIT_RESULT_JSON_BYTES = MAX_PERSISTED_GEOMETRY_JSON_BYTES
BUFFER_QUADRANT_SEGMENTS = 32
MIN_BUFFER_SUPPORTED_LATITUDE = -80.0
MAX_BUFFER_SUPPORTED_LATITUDE = 84.0
MAX_WEB_MERCATOR_LATITUDE = 85.0511287798066
OVERLAY_PROCESSING_CRS = "EPSG:3857"
SPLIT_AREA_RELATIVE_TOLERANCE = 1e-12
# A WGS84/EPSG:3857 round-trip can leave sub-mm² area noise on small cuts.
SPLIT_AREA_ABSOLUTE_TOLERANCE_M2 = 1e-6
SPLIT_AREA_ABSOLUTE_TOLERANCE_MAX_RELATIVE_FRACTION = 1e-6
SPLIT_AREA_MAX_TOLERANCE_M2 = 1e-3
SPLIT_LINEAR_TOLERANCE_M = 1e-6

ogr.UseExceptions()


class GeometryOperationError(ValueError):
    """Input or result cannot be safely represented by this operation."""


class GeometryEngineUnavailable(RuntimeError):
    """The active GDAL/OGR build cannot run the GEOS operation."""


@dataclass(frozen=True, slots=True)
class SplitPreflightEstimate:
    segment_count: int
    comparisons: int
    candidate_pairs: int
    primary_axis: str


class SplitComplexityLimitError(GeometryOperationError):
    """A bounded segment-envelope estimate rejected a high-complexity split."""

    def __init__(self, message: str, estimate: SplitPreflightEstimate):
        super().__init__(message)
        self.estimate = estimate


def _count_vertices(geometry: ogr.Geometry) -> int:
    children = geometry.GetGeometryCount()
    if children:
        return sum(_count_vertices(geometry.GetGeometryRef(index)) for index in range(children))
    return int(geometry.GetPointCount())


def _validate_no_antimeridian_crossing(geometry: ogr.Geometry) -> None:
    if geometry.GetGeometryCount():
        for index in range(geometry.GetGeometryCount()):
            _validate_no_antimeridian_crossing(geometry.GetGeometryRef(index))
        return

    if geometry.GetGeometryName().upper() not in {"LINESTRING", "LINEARRING"}:
        return
    points = geometry.GetPoints()
    for first, second in zip(points, points[1:]):
        if abs(float(second[0]) - float(first[0])) > 180.0:
            raise GeometryOperationError(
                "Región geográfica no compatible: el segmento cruza el antimeridiano."
            )


def _wgs84_spatial_reference() -> osr.SpatialReference:
    spatial_reference = osr.SpatialReference()
    if spatial_reference.ImportFromEPSG(4326) != 0:
        raise GeometryOperationError("No se pudo inicializar el sistema de coordenadas WGS84.")
    spatial_reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return spatial_reference


def _metric_spatial_reference(bbox: tuple[float, float, float, float]) -> tuple[str, osr.SpatialReference]:
    processing_crs = local_metric_crs(bbox)
    try:
        epsg_code = int(processing_crs.split(":", 1)[1])
    except (AttributeError, IndexError, ValueError) as error:
        raise GeometryOperationError("No se pudo seleccionar un CRS métrico local.") from error

    metric_reference = osr.SpatialReference()
    if metric_reference.ImportFromEPSG(epsg_code) != 0 or not metric_reference.IsProjected():
        raise GeometryOperationError("No se pudo inicializar el CRS métrico local.")
    metric_reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    if not math.isclose(metric_reference.GetLinearUnits(), 1.0, rel_tol=0.0, abs_tol=1e-9):
        raise GeometryOperationError("El CRS local no utiliza metros como unidad lineal.")
    return processing_crs, metric_reference


def _web_mercator_spatial_reference() -> osr.SpatialReference:
    spatial_reference = osr.SpatialReference()
    if spatial_reference.ImportFromEPSG(3857) != 0 or not spatial_reference.IsProjected():
        raise GeometryOperationError("No se pudo inicializar la proyección del mapa EPSG:3857.")
    spatial_reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return spatial_reference


def _load_and_validate_geometry(
    geojson_geometry: dict[str, Any],
    *,
    metric_operation: bool = False,
    max_input_vertices: int = MAX_GEOMETRY_VERTICES,
    validate_topology: bool = True,
) -> tuple[ogr.Geometry, tuple[float, float, float, float]]:
    if not isinstance(geojson_geometry, dict):
        raise GeometryOperationError("geometry debe ser una geometría GeoJSON.")
    try:
        validate_geojson_geometry(geojson_geometry)
    except GeoJSONValidationError as error:
        message = str(error)
        if "vertex limit" in message:
            raise GeometryOperationError(
                f"Complejidad excesiva: el límite de entrada de esta operación es {max_input_vertices:,} vértices."
            ) from error
        if "size limit" in message:
            raise GeometryOperationError(
                "Complejidad excesiva: la geometría supera el límite de "
                f"{MAX_PERSISTED_GEOMETRY_JSON_BYTES / (1024 * 1024):g} MiB."
            ) from error
        raise GeometryOperationError(f"Geometría inválida: {message}.") from error

    try:
        geometry_json = json.dumps(geojson_geometry, ensure_ascii=False, allow_nan=False)
        geometry = ogr.CreateGeometryFromJson(geometry_json)
    except (TypeError, ValueError, RuntimeError) as error:
        raise GeometryOperationError("La geometría no es un GeoJSON válido.") from error

    if geometry is None or geometry.IsEmpty():
        raise GeometryOperationError("La geometría está vacía o no se puede leer.")
    if geometry.GetGeometryName().upper() not in {"POINT", "LINESTRING", "POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("Solo se admiten GeoJSON Point, LineString, Polygon y MultiPolygon.")
    vertex_count = _count_vertices(geometry)
    if vertex_count < 1:
        raise GeometryOperationError(
            "Complejidad excesiva: la geometría debe contener al menos un vértice."
        )
    if vertex_count > max_input_vertices:
        raise GeometryOperationError(
            f"Complejidad excesiva: el límite de entrada de esta operación es {max_input_vertices:,} vértices."
        )
    if geometry.GetGeometryName().upper() == "LINESTRING" and vertex_count < 2:
        raise GeometryOperationError("La línea necesita al menos dos vértices.")
    if geometry.GetGeometryName().upper() == "POLYGON" and vertex_count < 4:
        raise GeometryOperationError("El área necesita un anillo cerrado con al menos tres vértices.")
    if geometry.GetGeometryName().upper() == "MULTIPOLYGON" and vertex_count < 4:
        raise GeometryOperationError("El área compuesta necesita al menos un polígono válido.")

    min_x, max_x, min_y, max_y = geometry.GetEnvelope()
    if not all(math.isfinite(value) for value in (min_x, max_x, min_y, max_y)):
        raise GeometryOperationError("Las coordenadas deben ser números finitos.")
    if min_x < -180.0 or max_x > 180.0 or min_y < -90.0 or max_y > 90.0:
        raise GeometryOperationError("Las coordenadas deben usar longitud y latitud WGS84.")
    _validate_no_antimeridian_crossing(geometry)
    if metric_operation:
        if max_x - min_x > MAX_BUFFER_GEOMETRY_SPAN_DEGREES or max_y - min_y > MAX_BUFFER_GEOMETRY_SPAN_DEGREES:
            raise GeometryOperationError(
                f"El buffer métrico admite una extensión máxima de {MAX_BUFFER_GEOMETRY_SPAN_DEGREES:g}° por lado."
            )
        if min_y <= MIN_BUFFER_SUPPORTED_LATITUDE or max_y >= MAX_BUFFER_SUPPORTED_LATITUDE:
            raise GeometryOperationError("El buffer no está disponible en latitudes polares.")
    elif min_y <= -MAX_WEB_MERCATOR_LATITUDE or max_y >= MAX_WEB_MERCATOR_LATITUDE:
        raise GeometryOperationError(
            f"Región geográfica no compatible: EPSG:3857 no representa latitudes fuera de ±{MAX_WEB_MERCATOR_LATITUDE:.8f}°; las regiones polares requieren otro flujo."
        )

    if validate_topology and not geometry.IsValid():
        raise GeometryOperationError("Geometría inválida: la topología no es válida en WGS84.")
    geometry.AssignSpatialReference(_wgs84_spatial_reference())
    return geometry, (min_x, min_y, max_x, max_y)


def _validate_output_geometry(
    geometry: ogr.Geometry,
    operation_label: str = "El buffer",
    *,
    metric_operation: bool = False,
) -> None:
    result_label = {
        "El buffer": "El resultado del buffer",
        "La envolvente convexa": "El resultado de la envolvente convexa",
        "La simplificación": "El resultado de la simplificación",
    }.get(operation_label, "El resultado de la operación geométrica")
    if geometry.IsEmpty():
        raise GeometryOperationError(f"{operation_label} no produjo una geometría.")
    if geometry.GetGeometryName().upper() not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError(f"{operation_label} produjo un tipo de geometría no compatible.")

    min_x, max_x, min_y, max_y = geometry.GetEnvelope()
    if not all(math.isfinite(value) for value in (min_x, max_x, min_y, max_y)):
        raise GeometryOperationError(f"{result_label} contiene coordenadas no válidas.")
    if min_x < -180.0 or max_x > 180.0 or min_y < -90.0 or max_y > 90.0:
        raise GeometryOperationError(f"{result_label} rebasa los límites WGS84.")
    _validate_no_antimeridian_crossing(geometry)
    if not geometry.IsValid():
        raise GeometryOperationError(f"Geometría inválida: {result_label.lower()} no es topológicamente válido.")
    if metric_operation and (min_y <= MIN_BUFFER_SUPPORTED_LATITUDE or max_y >= MAX_BUFFER_SUPPORTED_LATITUDE):
        raise GeometryOperationError(f"{result_label} alcanza una región polar no compatible con el buffer.")
    if not metric_operation and (min_y <= -MAX_WEB_MERCATOR_LATITUDE or max_y >= MAX_WEB_MERCATOR_LATITUDE):
        raise GeometryOperationError(f"Región geográfica no compatible: el resultado alcanza una latitud polar fuera de EPSG:3857.")


def create_buffer(
    geojson_geometry: dict[str, Any],
    distance_m: float,
    direction: str = "outward",
) -> dict[str, Any]:
    """Return a bounded round-ended buffer transformed back to WGS84."""
    if direction not in ("outward", "inward"):
        raise GeometryOperationError("La dirección del buffer debe ser outward o inward.")
    if isinstance(distance_m, bool) or not isinstance(distance_m, (int, float)):
        raise GeometryOperationError("La distancia debe ser un número expresado en metros.")
    if not math.isfinite(distance_m) or distance_m <= 0.0:
        raise GeometryOperationError("La distancia debe ser mayor que cero.")
    if distance_m > MAX_BUFFER_DISTANCE_M:
        raise GeometryOperationError(f"La distancia máxima admitida es {MAX_BUFFER_DISTANCE_M / 1000:g} km.")

    geometry_wgs84, bbox = _load_and_validate_geometry(
        geojson_geometry,
        metric_operation=True,
        max_input_vertices=MAX_BUFFER_INPUT_VERTICES,
    )
    input_geometry_type = geometry_wgs84.GetGeometryName().upper()
    if direction == "inward" and input_geometry_type not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("El buffer interior solo admite geometrías Polygon y MultiPolygon.")

    processing_crs, metric_reference = _metric_spatial_reference(bbox)

    try:
        to_metric = osr.CoordinateTransformation(_wgs84_spatial_reference(), metric_reference)
        geometry_metric = geometry_wgs84.Clone()
        geometry_metric.Transform(to_metric)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo proyectar la geometría al CRS métrico local.") from error

    try:
        signed_distance = float(distance_m) if direction == "outward" else -float(distance_m)
        buffered_metric = geometry_metric.Buffer(signed_distance, BUFFER_QUADRANT_SEGMENTS)
    except RuntimeError as error:
        if "geos" in str(error).lower():
            raise GeometryEngineUnavailable("GEOS no está disponible en esta instalación de GDAL.") from error
        raise GeometryOperationError("GEOS no pudo calcular el buffer para esta geometría.") from error

    if buffered_metric is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado de buffer.")
    if buffered_metric.IsEmpty():
        if direction == "inward":
            return {
                "operation": "buffer",
                "input_geometry_type": {
                    "POINT": "Point",
                    "LINESTRING": "LineString",
                    "POLYGON": "Polygon",
                    "MULTIPOLYGON": "MultiPolygon",
                }[input_geometry_type],
                "result_geometry_type": None,
                "distance_m": float(distance_m),
                "direction": direction,
                "result_status": "empty",
                "processing_crs": processing_crs,
                "geometry": None,
                "warnings": ["La reducción interior eliminó toda la superficie."],
            }
        raise GeometryOperationError("El buffer exterior produjo un resultado vacío.")

    result_geometry_type = buffered_metric.GetGeometryName().upper()
    if result_geometry_type not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("El resultado del buffer no es una superficie Polygon o MultiPolygon.")

    metric_min_x, metric_max_x, metric_min_y, metric_max_y = buffered_metric.GetEnvelope()
    if max(metric_max_x - metric_min_x, metric_max_y - metric_min_y) > MAX_BUFFERED_SPAN_METERS:
        raise GeometryOperationError(
            f"La extensión procesada supera el límite de {MAX_BUFFERED_SPAN_METERS / 1000:g} km."
        )
    result_vertex_count = _count_vertices(buffered_metric)
    if result_vertex_count > MAX_PERSISTED_GEOMETRY_VERTICES:
        raise GeometryOperationError(
            "Complejidad excesiva: el resultado del buffer supera el límite de persistencia de "
            f"{MAX_PERSISTED_GEOMETRY_VERTICES:,} vértices."
        )
    if not buffered_metric.IsValid():
        raise GeometryOperationError("El resultado del buffer no es topológicamente válido.")

    try:
        to_wgs84 = osr.CoordinateTransformation(metric_reference, _wgs84_spatial_reference())
        buffered_wgs84 = buffered_metric.Clone()
        buffered_wgs84.Transform(to_wgs84)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo transformar el buffer de vuelta a WGS84.") from error

    if _count_vertices(buffered_wgs84) > MAX_PERSISTED_GEOMETRY_VERTICES:
        raise GeometryOperationError(
            "Complejidad excesiva: el resultado del buffer supera el límite de persistencia de "
            f"{MAX_PERSISTED_GEOMETRY_VERTICES:,} vértices."
        )
    _validate_output_geometry(buffered_wgs84, metric_operation=True)
    try:
        result_geometry = json.loads(buffered_wgs84.ExportToJson())
    except (TypeError, ValueError, RuntimeError) as error:
        raise GeometryOperationError("No se pudo serializar la geometría resultante.") from error

    try:
        validate_geojson_geometry(result_geometry)
    except GeoJSONValidationError as error:
        message = str(error)
        if "vertex limit" in message:
            raise GeometryOperationError(
                "Complejidad excesiva: el resultado del buffer supera el límite de persistencia de "
                f"{MAX_PERSISTED_GEOMETRY_VERTICES:,} vértices."
            ) from error
        if "size limit" in message:
            raise GeometryOperationError(
                "Complejidad excesiva: el GeoJSON resultante del buffer supera el límite de persistencia de "
                f"{MAX_PERSISTED_GEOMETRY_JSON_BYTES / (1024 * 1024):g} MiB."
            ) from error
        raise GeometryOperationError(
            "El GeoJSON resultante del buffer no cumple el contrato de persistencia."
        ) from error

    geometry_type_names = {
        "POINT": "Point",
        "LINESTRING": "LineString",
        "POLYGON": "Polygon",
        "MULTIPOLYGON": "MultiPolygon",
    }
    return {
        "operation": "buffer",
        "input_geometry_type": geometry_type_names[input_geometry_type],
        "result_geometry_type": geometry_type_names[result_geometry_type],
        "distance_m": float(distance_m),
        "direction": direction,
        "result_status": "success",
        "processing_crs": processing_crs,
        "geometry": result_geometry,
        "warnings": [],
    }


def _surface_components(geometry: ogr.Geometry) -> tuple[list[ogr.Geometry], int]:
    """Extract polygonal members without repairing or discarding surface pieces."""
    geometry_name = geometry.GetGeometryName().upper()
    if geometry.IsEmpty():
        return [], 0
    if geometry_name == "POLYGON":
        return [geometry.Clone()], 0
    if geometry_name in {"MULTIPOLYGON", "GEOMETRYCOLLECTION"}:
        surfaces: list[ogr.Geometry] = []
        lower_dimension_count = 0
        for index in range(geometry.GetGeometryCount()):
            child_surfaces, child_lower_dimensions = _surface_components(geometry.GetGeometryRef(index))
            surfaces.extend(child_surfaces)
            lower_dimension_count += child_lower_dimensions
        return surfaces, lower_dimension_count
    return [], 1


def _load_overlay_inputs(
    geometries_json: list[dict[str, Any]],
    geometry_labels: list[str],
) -> list[ogr.Geometry]:
    """Validate all structures and the aggregate budget before topology checks."""
    geometries: list[ogr.Geometry] = []
    input_vertices = 0
    for geometry_json, label in zip(geometries_json, geometry_labels, strict=True):
        try:
            geometry, _ = _load_and_validate_geometry(geometry_json, validate_topology=False)
        except GeometryOperationError as error:
            raise GeometryOperationError(f"{label}: {error}") from error
        if geometry.GetGeometryName().upper() not in {"POLYGON", "MULTIPOLYGON"}:
            raise GeometryOperationError(f"{label} debe ser Polygon o MultiPolygon.")
        geometries.append(geometry)
        input_vertices += _count_vertices(geometry)
        if input_vertices > MAX_OVERLAY_INPUT_VERTICES:
            raise GeometryOperationError(
                f"Complejidad excesiva: todas las áreas superan el límite conjunto de "
                f"{MAX_OVERLAY_INPUT_VERTICES:,} vértices."
            )

    for geometry, label in zip(geometries, geometry_labels, strict=True):
        if not geometry.IsValid():
            raise GeometryOperationError(f"{label}: Geometría inválida: la topología no es válida en WGS84.")
    return geometries


def _load_convex_hull_inputs(geometries_json: list[dict[str, Any]]) -> list[ogr.Geometry]:
    """Validate supported input geometries and the combined budget before topology checks."""
    if not isinstance(geometries_json, list) or not 1 <= len(geometries_json) <= MAX_CONVEX_HULL_GEOMETRIES:
        raise GeometryOperationError(
            f"La envolvente convexa requiere entre 1 y {MAX_CONVEX_HULL_GEOMETRIES} geometrías."
        )

    geometries: list[ogr.Geometry] = []
    input_vertices = 0
    for index, geometry_json in enumerate(geometries_json):
        label = f"geometries[{index}]"
        try:
            geometry, _ = _load_and_validate_geometry(geometry_json, validate_topology=False)
        except GeometryOperationError as error:
            raise GeometryOperationError(f"{label}: {error}") from error
        geometries.append(geometry)
        input_vertices += _count_vertices(geometry)
        if input_vertices > MAX_CONVEX_HULL_INPUT_VERTICES:
            raise GeometryOperationError(
                "Complejidad excesiva: las geometrías seleccionadas superan el límite conjunto de "
                f"{MAX_CONVEX_HULL_INPUT_VERTICES:,} vértices."
            )

    for index, geometry in enumerate(geometries):
        if not geometry.IsValid():
            raise GeometryOperationError(
                f"geometries[{index}]: Geometría inválida: la topología no es válida en WGS84."
            )
    return geometries


def _project_overlay_inputs(
    geometries: list[ogr.Geometry],
    *,
    input_label: str = "las áreas",
) -> tuple[list[ogr.Geometry], osr.SpatialReference]:
    overlay_reference = _web_mercator_spatial_reference()
    try:
        to_overlay_crs = osr.CoordinateTransformation(_wgs84_spatial_reference(), overlay_reference)
        projected = [geometry.Clone() for geometry in geometries]
        for geometry in projected:
            geometry.Transform(to_overlay_crs)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError(f"No se pudieron proyectar {input_label} a EPSG:3857.") from error

    for geometry in projected:
        if not geometry.IsValid():
            raise GeometryOperationError(
                "Geometría inválida: una geometría seleccionada no es válida en la proyección EPSG:3857 del mapa; "
                "no se alteraron los originales."
            )
    return projected, overlay_reference


def _split_cut_line_members(geometry: ogr.Geometry) -> list[ogr.Geometry]:
    """Return owned, 2D LineString copies from an allowed cutter geometry."""
    geometry_name = geometry.GetGeometryName().upper()
    if geometry_name == "LINESTRING":
        return [geometry.Clone()]
    if geometry_name not in {"MULTILINESTRING", "GEOMETRYCOLLECTION"}:
        return []

    lines: list[ogr.Geometry] = []
    for index in range(geometry.GetGeometryCount()):
        lines.extend(_split_cut_line_members(geometry.GetGeometryRef(index)))
    return lines


def _split_validate_cutter(
    cutter_json: dict[str, Any],
    index: int,
    remaining_line_budget: int,
) -> tuple[list[ogr.Geometry], int]:
    label = f"cut_lines[{index}]"
    if not isinstance(cutter_json, dict) or set(cutter_json) != {"type", "coordinates"}:
        raise GeometryOperationError(f"{label} debe ser una geometría GeoJSON LineString o MultiLineString estricta.")
    geometry_type = cutter_json.get("type")
    if not isinstance(geometry_type, str) or geometry_type not in {"LineString", "MultiLineString"}:
        raise GeometryOperationError(f"{label} debe ser LineString o MultiLineString.")

    try:
        encoded = json.dumps(cutter_json, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")
    except (TypeError, ValueError, RecursionError) as error:
        raise GeometryOperationError(f"{label} no contiene GeoJSON válido.") from error
    if len(encoded) > MAX_PERSISTED_GEOMETRY_JSON_BYTES:
        raise GeometryOperationError(
            f"Complejidad excesiva: {label} supera el límite individual de "
            f"{MAX_PERSISTED_GEOMETRY_JSON_BYTES // (1024 * 1024)} MiB."
        )

    coordinates = cutter_json.get("coordinates")
    raw_lines = [coordinates] if geometry_type == "LineString" else coordinates
    if not isinstance(raw_lines, list) or not raw_lines:
        raise GeometryOperationError(f"{label} debe contener al menos una línea.")
    if len(raw_lines) > remaining_line_budget:
        raise GeometryOperationError(
            f"La división admite como máximo {MAX_SPLIT_CUT_LINES} líneas de corte, contando los componentes internos."
        )

    vertex_count = 0
    for line_index, line_coordinates in enumerate(raw_lines):
        line_label = f"{label}[{line_index}]" if geometry_type == "MultiLineString" else label
        try:
            validate_geojson_geometry({"type": "LineString", "coordinates": line_coordinates})
        except GeoJSONValidationError as error:
            raise GeometryOperationError(f"{line_label}: línea de corte inválida ({error}).") from error
        if len({(position[0], position[1]) for position in line_coordinates}) < 2:
            raise GeometryOperationError(f"{line_label} debe contener al menos dos posiciones distintas.")
        vertex_count += len(line_coordinates)
        if vertex_count > MAX_SPLIT_CUT_VERTICES:
            raise GeometryOperationError(
                "Complejidad excesiva: las líneas de corte superan el límite conjunto de "
                f"{MAX_SPLIT_CUT_VERTICES:,} vértices."
            )

    try:
        geometry = ogr.CreateGeometryFromJson(json.dumps(cutter_json, ensure_ascii=False, allow_nan=False))
    except (TypeError, ValueError, RuntimeError) as error:
        raise GeometryOperationError(f"{label} no se pudo leer como GeoJSON.") from error
    if geometry is None or geometry.IsEmpty():
        raise GeometryOperationError(f"{label} está vacía o no se puede leer.")
    geometry.AssignSpatialReference(_wgs84_spatial_reference())
    try:
        _validate_no_antimeridian_crossing(geometry)
    except GeometryOperationError as error:
        raise GeometryOperationError(f"{label}: {error}") from error

    min_x, max_x, min_y, max_y = geometry.GetEnvelope()
    if not all(math.isfinite(value) for value in (min_x, max_x, min_y, max_y)):
        raise GeometryOperationError(f"{label} contiene coordenadas no finitas.")
    if min_y <= -MAX_WEB_MERCATOR_LATITUDE or max_y >= MAX_WEB_MERCATOR_LATITUDE:
        raise GeometryOperationError(
            f"Región geográfica no compatible: {label} alcanza latitudes fuera del dominio EPSG:3857."
        )

    lines = _split_cut_line_members(geometry)
    if not lines:
        raise GeometryOperationError(f"{label} no contiene líneas de corte utilizables.")
    return lines, vertex_count


@dataclass(frozen=True, slots=True)
class _SplitSegmentEnvelope:
    min_x: float
    max_x: float
    min_y: float
    max_y: float
    is_cut: bool


def _split_line_segment_envelopes(line: ogr.Geometry, *, is_cut: bool) -> list[_SplitSegmentEnvelope]:
    segments: list[_SplitSegmentEnvelope] = []
    for index in range(line.GetPointCount() - 1):
        first = line.GetPoint(index)
        second = line.GetPoint(index + 1)
        x1, y1 = float(first[0]), float(first[1])
        x2, y2 = float(second[0]), float(second[1])
        segments.append(_SplitSegmentEnvelope(
            min(x1, x2), max(x1, x2), min(y1, y2), max(y1, y2), is_cut,
        ))
    return segments


def _split_surface_boundary_rings(surface: ogr.Geometry) -> list[ogr.Geometry]:
    geometry_type = surface.GetGeometryName().upper()
    polygons = [surface] if geometry_type == "POLYGON" else [
        surface.GetGeometryRef(index) for index in range(surface.GetGeometryCount())
    ]
    return [
        polygon.GetGeometryRef(ring_index)
        for polygon in polygons
        for ring_index in range(polygon.GetGeometryCount())
    ]


def _split_preflight_comparator_error(
    segment_count: int,
    comparisons: int,
    candidate_pairs: int,
    primary_axis: str,
) -> SplitComplexityLimitError:
    return SplitComplexityLimitError(
        "Complejidad excesiva: la estimación previa de interacciones entre segmentos supera el límite de "
        f"{MAX_SPLIT_PREFLIGHT_COMPARISONS:,} comparaciones.",
        SplitPreflightEstimate(segment_count, comparisons, candidate_pairs, primary_axis),
    )


def _split_preflight_interaction_error(
    segment_count: int,
    comparisons: int,
    candidate_pairs: int,
    primary_axis: str,
) -> SplitComplexityLimitError:
    return SplitComplexityLimitError(
        "Complejidad excesiva: la red supera el límite previo al noding de "
        f"{MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS:,} parejas de segmentos con envelopes solapados.",
        SplitPreflightEstimate(segment_count, comparisons, candidate_pairs, primary_axis),
    )


def _estimate_split_interactions(
    source: ogr.Geometry,
    cutter_lines: list[ogr.Geometry],
) -> SplitPreflightEstimate:
    """Bound likely cut/cut and cut/boundary interactions without materializing pairs."""
    segments = [
        segment
        for ring in _split_surface_boundary_rings(source)
        for segment in _split_line_segment_envelopes(ring, is_cut=False)
    ]
    for cutter in cutter_lines:
        segments.extend(_split_line_segment_envelopes(cutter, is_cut=True))

    x_degenerate_segments = sum(segment.min_x == segment.max_x for segment in segments)
    y_degenerate_segments = sum(segment.min_y == segment.max_y for segment in segments)
    primary_axis = "y" if x_degenerate_segments > y_degenerate_segments else "x"
    primary_min = (lambda segment: segment.min_y) if primary_axis == "y" else (lambda segment: segment.min_x)
    primary_max = (lambda segment: segment.max_y) if primary_axis == "y" else (lambda segment: segment.max_x)
    segments.sort(key=lambda segment: (primary_min(segment), primary_max(segment), segment.is_cut))

    active_cutters: dict[int, _SplitSegmentEnvelope] = {}
    active_boundary: dict[int, _SplitSegmentEnvelope] = {}
    expiration_heap: list[tuple[float, int, bool]] = []
    comparisons = 0
    candidate_pairs = 0
    for segment_id, segment in enumerate(segments):
        segment_min = primary_min(segment)
        while expiration_heap and expiration_heap[0][0] < segment_min:
            _, expired_id, was_cut = heapq.heappop(expiration_heap)
            (active_cutters if was_cut else active_boundary).pop(expired_id, None)

        active_sets = (active_cutters, active_boundary) if segment.is_cut else (active_cutters,)
        for active_set in active_sets:
            for other in active_set.values():
                comparisons += 1
                if comparisons > MAX_SPLIT_PREFLIGHT_COMPARISONS:
                    raise _split_preflight_comparator_error(
                        len(segments), comparisons, candidate_pairs, primary_axis,
                    )
                if primary_axis == "x":
                    overlaps_secondary = not (segment.max_y < other.min_y or other.max_y < segment.min_y)
                else:
                    overlaps_secondary = not (segment.max_x < other.min_x or other.max_x < segment.min_x)
                if overlaps_secondary:
                    candidate_pairs += 1
                    if candidate_pairs > MAX_SPLIT_PREFLIGHT_CANDIDATE_PAIRS:
                        raise _split_preflight_interaction_error(
                            len(segments), comparisons, candidate_pairs, primary_axis,
                        )

        (active_cutters if segment.is_cut else active_boundary)[segment_id] = segment
        heapq.heappush(expiration_heap, (primary_max(segment), segment_id, segment.is_cut))

    return SplitPreflightEstimate(len(segments), comparisons, candidate_pairs, primary_axis)


def _split_linear_members(geometry: ogr.Geometry) -> list[ogr.Geometry]:
    """Extract owned line components, ignoring point-only overlay contacts."""
    geometry_name = geometry.GetGeometryName().upper()
    if geometry_name == "LINESTRING":
        return [geometry.Clone()]
    if geometry_name in {"MULTILINESTRING", "GEOMETRYCOLLECTION"}:
        lines: list[ogr.Geometry] = []
        for index in range(geometry.GetGeometryCount()):
            lines.extend(_split_linear_members(geometry.GetGeometryRef(index)))
        return lines
    return []


def _split_polygon_members(geometry: ogr.Geometry) -> tuple[list[ogr.Geometry], int]:
    """Extract owned Polygon faces and count any unexpected non-polygon members."""
    geometry_name = geometry.GetGeometryName().upper()
    if geometry_name == "POLYGON":
        return [geometry.Clone()], 0
    if geometry_name in {"MULTIPOLYGON", "GEOMETRYCOLLECTION"}:
        if geometry_name == "MULTIPOLYGON" and geometry.GetGeometryCount() > MAX_SPLIT_RESULT_PIECES:
            raise GeometryOperationError(
                f"Complejidad excesiva: Polygonize produjo más de {MAX_SPLIT_RESULT_PIECES} caras candidatas."
            )
        polygons: list[ogr.Geometry] = []
        non_polygon_count = 0
        for index in range(geometry.GetGeometryCount()):
            child_polygons, child_non_polygons = _split_polygon_members(geometry.GetGeometryRef(index))
            polygons.extend(child_polygons)
            non_polygon_count += child_non_polygons
            if len(polygons) > MAX_SPLIT_RESULT_PIECES:
                raise GeometryOperationError(
                    f"Complejidad excesiva: Polygonize produjo más de {MAX_SPLIT_RESULT_PIECES} caras candidatas."
                )
        return polygons, non_polygon_count
    return [], 1


def _check_split_intermediate(geometry: ogr.Geometry, label: str) -> None:
    vertex_count = _count_vertices(geometry)
    if vertex_count > MAX_SPLIT_INTERMEDIATE_VERTICES:
        raise GeometryOperationError(
            f"Complejidad excesiva: {label} supera el límite de "
            f"{MAX_SPLIT_INTERMEDIATE_VERTICES:,} vértices intermedios."
        )


def _split_area_tolerance(source_area: float) -> float:
    absolute_tolerance = min(
        SPLIT_AREA_ABSOLUTE_TOLERANCE_M2,
        source_area * SPLIT_AREA_ABSOLUTE_TOLERANCE_MAX_RELATIVE_FRACTION,
    )
    return min(
        SPLIT_AREA_MAX_TOLERANCE_M2,
        max(absolute_tolerance, source_area * SPLIT_AREA_RELATIVE_TOLERANCE),
    )


def _union_split_pieces(pieces: list[ogr.Geometry]) -> ogr.Geometry:
    if not pieces:
        raise GeometryOperationError("La división no produjo caras poligonales.")
    merged = pieces[0].Clone()
    for piece in pieces[1:]:
        try:
            next_merged = merged.Union(piece)
        except RuntimeError as error:
            _raise_geos_operation_error(error, "GEOS no pudo comprobar la unión de las piezas.")
        if next_merged is None:
            raise GeometryEngineUnavailable("GEOS no devolvió la unión de las piezas.")
        _check_split_intermediate(next_merged, "la unión de validación")
        merged = next_merged
    return merged


def _split_surface_area(geometry: ogr.Geometry) -> float:
    geometry_type = geometry.GetGeometryName().upper()
    if geometry_type in {"POLYGON", "MULTIPOLYGON"}:
        return geometry.GetArea()
    if geometry_type == "GEOMETRYCOLLECTION":
        return math.fsum(
            _split_surface_area(geometry.GetGeometryRef(index))
            for index in range(geometry.GetGeometryCount())
        )
    return 0.0


def _split_pieces_are_duplicates(
    first: ogr.Geometry,
    second: ogr.Geometry,
    area_tolerance: float,
) -> bool:
    if first.GetEnvelope() != second.GetEnvelope():
        return False
    if min(first.GetArea(), second.GetArea()) > area_tolerance:
        return False
    try:
        symmetric_difference = first.SymDifference(second)
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo comprobar si dos piezas son duplicadas.")
    if symmetric_difference is None:
        raise GeometryEngineUnavailable("GEOS no devolvió la comparación de piezas duplicadas.")
    _check_split_intermediate(symmetric_difference, "la comparación de piezas duplicadas")
    return symmetric_difference.IsEmpty()


def _split_has_overlapping_interiors(pieces: list[ogr.Geometry], area_tolerance: float) -> bool:
    """Inspect every pair whose envelopes overlap in both dimensions."""
    envelopes = [(piece.GetEnvelope(), piece) for piece in pieces]
    envelopes.sort(key=lambda item: item[0][0])
    interior_overlap_areas: list[float] = []
    for index, (first_envelope, first_piece) in enumerate(envelopes):
        for second_envelope, second_piece in envelopes[index + 1 :]:
            if second_envelope[0] >= first_envelope[1]:
                break
            if second_envelope[2] >= first_envelope[3] or second_envelope[3] <= first_envelope[2]:
                continue
            same_envelope = first_envelope == second_envelope
            try:
                intersection = first_piece.Intersection(second_piece)
            except RuntimeError as error:
                _raise_geos_operation_error(error, "GEOS no pudo comprobar el solapamiento entre piezas.")
            if intersection is None:
                raise GeometryEngineUnavailable("GEOS no devolvió la intersección entre piezas.")
            _check_split_intermediate(intersection, "la comprobación de solapamiento entre piezas")
            intersection_area = _split_surface_area(intersection)
            if not math.isfinite(intersection_area) or intersection_area < 0.0:
                raise GeometryOperationError("La comprobación de solapamiento produjo una superficie no válida.")
            if intersection_area > area_tolerance:
                return True
            if same_envelope:
                first_wkb = bytes(first_piece.ExportToWkb(ogr.wkbNDR))
                second_wkb = bytes(second_piece.ExportToWkb(ogr.wkbNDR))
                if first_wkb == second_wkb or _split_pieces_are_duplicates(
                    first_piece, second_piece, area_tolerance,
                ):
                    return True
            interior_overlap_areas.append(intersection_area)
    return math.fsum(interior_overlap_areas) > area_tolerance


def _validate_split_partition(
    source: ogr.Geometry,
    pieces: list[ogr.Geometry],
    *,
    label: str,
) -> tuple[ogr.Geometry, float]:
    if not pieces:
        raise GeometryOperationError(f"{label}: la partición no contiene piezas.")
    if len(pieces) > MAX_SPLIT_RESULT_PIECES:
        raise GeometryOperationError(
            f"Complejidad excesiva: la división supera el límite de {MAX_SPLIT_RESULT_PIECES} piezas."
        )

    piece_areas: list[float] = []
    for piece in pieces:
        if piece.GetGeometryName().upper() != "POLYGON" or piece.IsEmpty() or not piece.IsValid():
            raise GeometryOperationError(f"{label}: una pieza no es un Polygon válido y no vacío.")
        area = piece.GetArea()
        if not math.isfinite(area) or area <= 0.0:
            raise GeometryOperationError(f"{label}: una pieza no tiene superficie positiva y finita.")
        piece_areas.append(area)
    total_area = math.fsum(piece_areas)
    if not math.isfinite(total_area):
        raise GeometryOperationError(f"{label}: la superficie agregada no es finita.")

    merged = _union_split_pieces(pieces)
    if merged.IsEmpty() or merged.GetGeometryName().upper() not in {"POLYGON", "MULTIPOLYGON"} or not merged.IsValid():
        raise GeometryOperationError(f"{label}: la unión de las piezas no es una superficie válida.")

    try:
        missing = source.Difference(merged)
    except RuntimeError as error:
        _raise_geos_operation_error(error, f"{label}: GEOS no pudo comprobar la cobertura de la superficie fuente.")
    if missing is None:
        raise GeometryEngineUnavailable("GEOS no devolvió la diferencia de cobertura de la superficie fuente.")
    _check_split_intermediate(missing, f"la comprobación de pérdida en {label}")

    try:
        added = merged.Difference(source)
    except RuntimeError as error:
        _raise_geos_operation_error(error, f"{label}: GEOS no pudo comprobar la expansión de la superficie.")
    if added is None:
        raise GeometryEngineUnavailable("GEOS no devolvió la diferencia de expansión de la superficie.")
    _check_split_intermediate(added, f"la comprobación de expansión en {label}")

    try:
        symmetric_difference = source.SymDifference(merged)
    except RuntimeError as error:
        _raise_geos_operation_error(error, f"{label}: GEOS no pudo calcular la diferencia simétrica.")
    if symmetric_difference is None:
        raise GeometryEngineUnavailable("GEOS no devolvió la diferencia simétrica de conservación.")
    _check_split_intermediate(symmetric_difference, f"la comprobación de diferencia simétrica en {label}")

    area_tolerance = _split_area_tolerance(source.GetArea())
    missing_area = _split_surface_area(missing)
    added_area = _split_surface_area(added)
    symmetric_area = _split_surface_area(symmetric_difference)
    # Keep the area residual diagnostic separate from independent pair intersections.
    overlap_area = total_area - merged.GetArea()
    source_envelope = source.GetEnvelope()
    merged_envelope = merged.GetEnvelope()
    envelope_offset = max(abs(first - second) for first, second in zip(source_envelope, merged_envelope, strict=True))
    if not all(math.isfinite(value) for value in (missing_area, added_area, symmetric_area, overlap_area, envelope_offset)):
        raise GeometryOperationError(f"{label}: una comprobación de conservación produjo valores no finitos.")
    overlap_exceeds_tolerance = _split_has_overlapping_interiors(pieces, area_tolerance)
    if (
        missing_area > area_tolerance
        or added_area > area_tolerance
        or symmetric_area > area_tolerance
        or overlap_exceeds_tolerance
        or envelope_offset > SPLIT_LINEAR_TOLERANCE_M
    ):
        raise GeometryOperationError(
            f"{label}: las piezas pierden, añaden o solapan superficie fuera de la tolerancia numérica permitida."
        )
    return merged, area_tolerance


def _split_piece_sort_key(piece: ogr.Geometry) -> tuple[Any, ...]:
    min_x, max_x, min_y, max_y = piece.GetEnvelope()
    return (
        min_y,
        min_x,
        max_y,
        max_x,
        piece.GetArea(),
        bytes(piece.ExportToWkb(ogr.wkbNDR)),
    )


def _serialize_split_piece(
    piece_projected: ogr.Geometry,
    overlay_reference: osr.SpatialReference,
) -> tuple[dict[str, Any], ogr.Geometry, int]:
    try:
        to_wgs84 = osr.CoordinateTransformation(overlay_reference, _wgs84_spatial_reference())
        result_wgs84 = piece_projected.Clone()
        result_wgs84.Transform(to_wgs84)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo transformar una pieza de división a WGS84.") from error
    if result_wgs84.GetGeometryName().upper() != "POLYGON":
        raise GeometryOperationError("La división produjo una salida que no es Polygon.")
    _validate_output_geometry(result_wgs84, "La división")
    try:
        geometry_json = json.loads(result_wgs84.ExportToJson())
        validate_geojson_geometry(geometry_json)
        serialized_projected = ogr.CreateGeometryFromJson(json.dumps(geometry_json, ensure_ascii=False, allow_nan=False))
        if serialized_projected is None:
            raise GeometryOperationError("No se pudo volver a leer una pieza serializada.")
        serialized_projected.AssignSpatialReference(_wgs84_spatial_reference())
        if serialized_projected.GetGeometryName().upper() != "POLYGON":
            raise GeometryOperationError("La pieza GeoJSON serializada ya no es un Polygon.")
        _validate_output_geometry(serialized_projected, "La pieza GeoJSON serializada de la división")
        serialized_projected.Transform(osr.CoordinateTransformation(_wgs84_spatial_reference(), overlay_reference))
    except GeoJSONValidationError as error:
        if "vertex limit" in str(error):
            raise GeometryOperationError(
                f"Complejidad excesiva: una pieza supera el límite de {MAX_SPLIT_RESULT_VERTICES:,} vértices."
            ) from error
        if "size limit" in str(error):
            raise GeometryOperationError(
                "Complejidad excesiva: una pieza supera el límite de persistencia de "
                f"{MAX_PERSISTED_GEOMETRY_JSON_BYTES // (1024 * 1024)} MiB."
            ) from error
        raise GeometryOperationError(f"La pieza serializada no cumple el contrato GeoJSON ({error}).") from error
    except (TypeError, ValueError, RuntimeError) as error:
        if isinstance(error, GeometryOperationError):
            raise
        raise GeometryOperationError("No se pudo serializar una pieza de la división.") from error
    if serialized_projected.GetGeometryName().upper() != "POLYGON" or not serialized_projected.IsValid():
        raise GeometryOperationError("La pieza serializada no es un Polygon válido en EPSG:3857.")
    return geometry_json, serialized_projected, _count_vertices(serialized_projected)


def create_surface_split(
    source_json: dict[str, Any],
    cut_lines_json: list[dict[str, Any]],
) -> dict[str, Any]:
    """Partition one Polygon/MultiPolygon into bounded independent Polygon faces."""
    if not isinstance(cut_lines_json, list) or not 1 <= len(cut_lines_json) <= MAX_SPLIT_CUT_GEOMETRIES:
        raise GeometryOperationError(
            f"La división requiere entre 1 y {MAX_SPLIT_CUT_GEOMETRIES} geometrías de corte."
        )

    # Validate structure and budgets before spending time in GEOS topology checks.
    source_wgs84, _ = _load_and_validate_geometry(source_json, validate_topology=False)
    source_type = source_wgs84.GetGeometryName().upper()
    if source_type not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("La geometría de origen debe ser Polygon o MultiPolygon.")
    source_component_count = 1 if source_type == "POLYGON" else source_wgs84.GetGeometryCount()
    if source_component_count < 1:
        raise GeometryOperationError("La superficie de origen no contiene componentes poligonales.")

    cutter_lines_wgs84: list[ogr.Geometry] = []
    cutter_vertices = 0
    for index, cutter_json in enumerate(cut_lines_json):
        if len(cut_lines_json) > MAX_SPLIT_CUT_LINES:
            raise GeometryOperationError(
                f"La división admite como máximo {MAX_SPLIT_CUT_LINES} líneas de corte, contando los componentes internos."
            )
        lines, input_vertices = _split_validate_cutter(
            cutter_json,
            index,
            MAX_SPLIT_CUT_LINES - len(cutter_lines_wgs84),
        )
        cutter_lines_wgs84.extend(lines)
        cutter_vertices += input_vertices
        if len(cutter_lines_wgs84) > MAX_SPLIT_CUT_LINES:
            raise GeometryOperationError(
                f"La división admite como máximo {MAX_SPLIT_CUT_LINES} líneas de corte, contando los componentes internos."
            )
        if cutter_vertices > MAX_SPLIT_CUT_VERTICES:
            raise GeometryOperationError(
                "Complejidad excesiva: las líneas de corte superan el límite conjunto de "
                f"{MAX_SPLIT_CUT_VERTICES:,} vértices."
            )

    if not source_wgs84.IsValid():
        raise GeometryOperationError("Geometría inválida: la topología de la superficie no es válida en WGS84.")

    _estimate_split_interactions(source_wgs84, cutter_lines_wgs84)

    projected_source, overlay_reference = _project_overlay_inputs([source_wgs84])
    source_projected = projected_source[0]
    try:
        to_overlay_crs = osr.CoordinateTransformation(_wgs84_spatial_reference(), overlay_reference)
        cutter_lines_projected = [line.Clone() for line in cutter_lines_wgs84]
        for line in cutter_lines_projected:
            line.Transform(to_overlay_crs)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudieron proyectar las líneas de corte a EPSG:3857.") from error
    source_snapshot = bytes(source_projected.ExportToWkb(ogr.wkbNDR))
    for line_index, cutter in enumerate(cutter_lines_projected):
        min_x, max_x, min_y, max_y = cutter.GetEnvelope()
        if (
            cutter.GetGeometryName().upper() != "LINESTRING"
            or not math.isfinite(cutter.Length())
            or cutter.Length() <= 0.0
            or not all(math.isfinite(value) for value in (min_x, max_x, min_y, max_y))
        ):
            raise GeometryOperationError(f"cut_lines: la línea {line_index + 1} tiene longitud proyectada nula o inválida.")

    try:
        boundary = source_projected.Boundary()
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo obtener todos los anillos del límite de la superficie.")
    if boundary is None or boundary.IsEmpty():
        raise GeometryOperationError("No se pudo obtener el límite poligonal de la superficie.")

    linework = ogr.Geometry(ogr.wkbMultiLineString)
    linework.AssignSpatialReference(overlay_reference)
    for boundary_line in _split_linear_members(boundary):
        if linework.AddGeometry(boundary_line) != ogr.OGRERR_NONE:
            raise GeometryOperationError("No se pudieron incorporar todos los anillos al linework de la división.")
    linear_cut_count = 0
    clipped_vertices = 0
    for cutter in cutter_lines_projected:
        try:
            clipped = source_projected.Intersection(cutter)
        except RuntimeError as error:
            _raise_geos_operation_error(error, "GEOS no pudo recortar una línea de corte a la superficie.")
        if clipped is None:
            raise GeometryEngineUnavailable("GEOS no devolvió la intersección de una línea de corte.")
        _check_split_intermediate(clipped, "la intersección de una línea con la superficie")
        clipped_vertices += _count_vertices(clipped)
        if clipped_vertices > MAX_SPLIT_INTERMEDIATE_VERTICES:
            raise GeometryOperationError(
                f"Complejidad excesiva: las intersecciones de cortes superan el límite conjunto de "
                f"{MAX_SPLIT_INTERMEDIATE_VERTICES:,} vértices intermedios."
            )
        for clipped_line in _split_linear_members(clipped):
            if not math.isfinite(clipped_line.Length()):
                raise GeometryOperationError("La intersección de una línea produjo longitud no finita.")
            if clipped_line.Length() <= 0.0:
                continue
            linear_cut_count += 1
        # Node the original line against the original boundary below. Reusing the
        # separately clipped endpoints can leave sub-nanometre gaps after GEOS
        # computes the two overlay intersections independently.
        if linework.AddGeometry(cutter) != ogr.OGRERR_NONE:
            raise GeometryOperationError("No se pudo incorporar una línea de corte al linework de la división.")
    _check_split_intermediate(linework, "el linework inicial")

    if not hasattr(ogr.Geometry, "Union") or not hasattr(ogr.Geometry, "Polygonize"):
        raise GeometryEngineUnavailable("OGR no dispone de las primitivas GEOS necesarias para dividir superficies.")
    try:
        noded_raw = linework.Union(linework)
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo nodificar y disolver el linework de la división.")
    if noded_raw is None or noded_raw.IsEmpty():
        raise GeometryEngineUnavailable("GEOS no devolvió linework nodificado para la división.")
    _check_split_intermediate(noded_raw, "el linework nodificado")
    noded_lines = _split_linear_members(noded_raw)
    if not noded_lines:
        raise GeometryOperationError("El noding no produjo líneas para polygonizar.")
    noded = ogr.Geometry(ogr.wkbMultiLineString)
    noded.AssignSpatialReference(overlay_reference)
    for noded_line in noded_lines:
        if noded.AddGeometry(noded_line) != ogr.OGRERR_NONE:
            raise GeometryOperationError("No se pudo reunir la red nodificada de la división.")
    _check_split_intermediate(noded, "el linework nodificado")

    try:
        polygonized = noded.Polygonize()
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo polygonizar la red de cortes.")
    if polygonized is None or polygonized.IsEmpty():
        raise GeometryOperationError("Polygonize no produjo caras a partir del límite y las líneas de corte.")
    if polygonized.GetGeometryName().upper() not in {"POLYGON", "MULTIPOLYGON", "GEOMETRYCOLLECTION"}:
        raise GeometryOperationError("Polygonize devolvió un tipo incompatible con una división de superficies.")
    _check_split_intermediate(polygonized, "las caras candidatas de Polygonize")
    candidate_faces, unexpected_face_count = _split_polygon_members(polygonized)
    if unexpected_face_count:
        raise GeometryOperationError("Polygonize devolvió componentes que no son superficies y no pueden descartarse.")
    if len(candidate_faces) > MAX_SPLIT_RESULT_PIECES:
        raise GeometryOperationError(
            f"Complejidad excesiva: Polygonize produjo más de {MAX_SPLIT_RESULT_PIECES} caras candidatas."
        )
    kept_pieces: list[ogr.Geometry] = []
    try:
        for face in candidate_faces:
            if face.IsEmpty() or face.GetGeometryName().upper() != "POLYGON":
                raise GeometryOperationError("Polygonize produjo una cara vacía o incompatible.")
            representative_point = face.PointOnSurface()
            if representative_point is None or representative_point.IsEmpty():
                raise GeometryOperationError("No se pudo localizar el interior de una cara polygonizada.")
            if source_projected.Contains(representative_point):
                kept_pieces.append(face)
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo filtrar las caras exteriores y los huecos.")
    if not kept_pieces:
        raise GeometryOperationError("No se pudieron recuperar caras dentro de la superficie fuente.")
    if source_snapshot != bytes(source_projected.ExportToWkb(ogr.wkbNDR)):
        raise GeometryOperationError("La operación alteró inesperadamente la superficie de origen.")

    _validate_split_partition(source_projected, kept_pieces, label="La partición proyectada")
    if len(kept_pieces) < source_component_count:
        raise GeometryOperationError("La partición perdió componentes de la superficie original.")
    if len(kept_pieces) == source_component_count:
        warning = (
            "Las líneas de corte no generan tramos lineales dentro de la superficie."
            if linear_cut_count == 0
            else "Las líneas de corte no producen una división efectiva de la superficie."
        )
        return {
            "operation": "split",
            "result_status": "no_split",
            "source_geometry_type": "Polygon" if source_type == "POLYGON" else "MultiPolygon",
            "source_component_count": source_component_count,
            "processing_crs": OVERLAY_PROCESSING_CRS,
            "piece_count": 0,
            "total_vertex_count": 0,
            "pieces": [],
            "warnings": [warning],
        }

    kept_pieces.sort(key=_split_piece_sort_key)
    response_pieces: list[dict[str, Any]] = []
    serialized_pieces: list[ogr.Geometry] = []
    total_output_vertices = 0
    for piece_index, piece in enumerate(kept_pieces, start=1):
        geometry_json, serialized_projected, vertex_count = _serialize_split_piece(piece, overlay_reference)
        total_output_vertices += vertex_count
        if total_output_vertices > MAX_SPLIT_RESULT_VERTICES:
            raise GeometryOperationError(
                f"Complejidad excesiva: las piezas superan el límite agregado de "
                f"{MAX_SPLIT_RESULT_VERTICES:,} vértices."
            )
        serialized_pieces.append(serialized_projected)
        response_pieces.append({
            "piece_index": piece_index,
            "geometry": geometry_json,
            "result_geometry_type": "Polygon",
            "vertex_count": vertex_count,
        })

    _validate_split_partition(source_projected, serialized_pieces, label="La partición serializada en WGS84")
    response = {
        "operation": "split",
        "result_status": "success",
        "source_geometry_type": "Polygon" if source_type == "POLYGON" else "MultiPolygon",
        "source_component_count": source_component_count,
        "processing_crs": OVERLAY_PROCESSING_CRS,
        "piece_count": len(response_pieces),
        "total_vertex_count": total_output_vertices,
        "pieces": response_pieces,
        "warnings": [],
    }
    try:
        response_size = len(json.dumps(response, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8"))
    except (TypeError, ValueError, RecursionError) as error:
        raise GeometryOperationError("No se pudo serializar la respuesta de división.") from error
    if response_size > MAX_SPLIT_RESULT_JSON_BYTES:
        raise GeometryOperationError(
            "Complejidad excesiva: la respuesta agregada de división supera el límite de "
            f"{MAX_SPLIT_RESULT_JSON_BYTES // (1024 * 1024)} MiB."
        )
    return response


def _raise_geos_operation_error(error: RuntimeError, fallback: str) -> None:
    if "geos" in str(error).lower():
        raise GeometryEngineUnavailable("GEOS no está disponible en esta instalación de GDAL.") from error
    raise GeometryOperationError(fallback) from error


def _cascaded_union(geometries: list[ogr.Geometry]) -> ogr.Geometry:
    """Union all polygon members in one GEOS cascaded-union operation."""
    if not geometries:
        raise GeometryOperationError("La unión requiere al menos dos áreas.")
    collection = ogr.Geometry(ogr.wkbMultiPolygon)
    spatial_reference = geometries[0].GetSpatialReference()
    if spatial_reference is not None:
        collection.AssignSpatialReference(spatial_reference)
    for geometry in geometries:
        if geometry.GetGeometryName().upper() == "POLYGON":
            members = [geometry]
        else:
            members = [geometry.GetGeometryRef(index) for index in range(geometry.GetGeometryCount())]
        for member in members:
            if collection.AddGeometry(member) != ogr.OGRERR_NONE:
                raise GeometryOperationError("No se pudieron reunir todos los componentes para la unión múltiple.")
    try:
        result = collection.UnionCascaded()
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo completar la unión múltiple.")
    if result is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado para la unión múltiple.")
    return result


def _check_intermediate_complexity(geometry: ogr.Geometry) -> None:
    if _count_vertices(geometry) > MAX_OVERLAY_INTERMEDIATE_VERTICES:
        raise GeometryOperationError(
            "Complejidad excesiva: un resultado intermedio supera el límite de "
            f"{MAX_OVERLAY_INTERMEDIATE_VERTICES:,} vértices."
        )


def _calculate_overlay(
    operation: str,
    geometries: list[ogr.Geometry],
    *,
    multiple: bool,
) -> ogr.Geometry:
    try:
        if operation == "union":
            result = _cascaded_union(geometries) if multiple else geometries[0].Union(geometries[1])
        elif operation == "intersection":
            result = geometries[0].Clone()
            for geometry in geometries[1:]:
                result = result.Intersection(geometry)
                if result is None:
                    raise GeometryEngineUnavailable("GEOS no devolvió un resultado para la intersección.")
                _check_intermediate_complexity(result)
                if result.IsEmpty():
                    break
        elif operation == "difference":
            exclusions = _cascaded_union(geometries[1:]) if multiple and len(geometries) > 2 else geometries[1]
            if multiple and len(geometries) > 2:
                _check_intermediate_complexity(exclusions)
            result = geometries[0].Difference(exclusions)
        elif operation == "symmetric_difference":
            result = geometries[0].SymDifference(geometries[1])
        else:
            raise GeometryOperationError("La operación geométrica no está disponible.")
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo completar la operación geométrica.")

    if result is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado para la operación geométrica.")
    _check_intermediate_complexity(result)
    return result


def _empty_overlay_result(operation: str, warning: str) -> dict[str, Any]:
    result = {
        "operation": operation,
        "geometry": None,
        "result_geometry_type": None,
        "result_status": "empty",
        "processing_crs": OVERLAY_PROCESSING_CRS,
        "warnings": [warning],
    }
    if operation == "convex_hull":
        result["result_vertex_count"] = 0
    return result


def _serialize_overlay_result(
    operation: str,
    result_projected: ogr.Geometry,
    overlay_reference: osr.SpatialReference,
    *,
    result_vertex_limit: int = MAX_OVERLAY_RESULT_VERTICES,
    preserve_multipolygon_container: bool = False,
) -> dict[str, Any]:
    surfaces, lower_dimension_count = _surface_components(result_projected)
    warnings: list[str] = []
    if not surfaces:
        if lower_dimension_count:
            if operation == "convex_hull":
                return _empty_overlay_result(
                    operation,
                    "Los elementos seleccionados no delimitan una superficie; no se puede crear un área.",
                )
            return _empty_overlay_result(
                operation,
                "Las áreas solo comparten un borde o vértice; no existe superficie común para crear un área.",
            )
        if operation == "difference":
            warning = "No queda superficie de A después de restar las áreas excluidas."
        elif operation == "intersection":
            warning = "Las áreas no tienen una superficie común."
        elif operation == "symmetric_difference":
            warning = "Las áreas son idénticas; no queda superficie exclusiva."
        else:
            raise GeometryOperationError("La unión no produjo una superficie válida.")
        return _empty_overlay_result(operation, warning)

    result_surface_projected = (
        surfaces[0]
        if len(surfaces) == 1 and not preserve_multipolygon_container
        else ogr.Geometry(ogr.wkbMultiPolygon)
    )
    if len(surfaces) > 1 or preserve_multipolygon_container:
        for surface in surfaces:
            if result_surface_projected.AddGeometry(surface) != ogr.OGRERR_NONE:
                raise GeometryOperationError("No se pudieron conservar todos los componentes superficiales del resultado.")
    result_surface_projected.AssignSpatialReference(overlay_reference)

    if result_surface_projected.IsEmpty():
        raise GeometryOperationError("Resultado vacío: la operación no produjo una superficie.")
    result_vertices = _count_vertices(result_surface_projected)
    if result_vertices > result_vertex_limit:
        raise GeometryOperationError(
            f"Complejidad excesiva: el resultado supera el límite de {result_vertex_limit:,} vértices."
        )
    if not result_surface_projected.IsValid():
        raise GeometryOperationError("Geometría inválida: el resultado no es topológicamente válido.")
    if lower_dimension_count:
        warnings.append(
            f"Se conservaron las superficies y se descartaron {lower_dimension_count} componentes lineales o puntuales."
        )

    try:
        to_wgs84 = osr.CoordinateTransformation(overlay_reference, _wgs84_spatial_reference())
        result_wgs84 = result_surface_projected.Clone()
        result_wgs84.Transform(to_wgs84)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo transformar el resultado a WGS84.") from error

    if _count_vertices(result_wgs84) > result_vertex_limit:
        raise GeometryOperationError(
            f"Complejidad excesiva: el resultado supera el límite de {result_vertex_limit:,} vértices."
        )
    operation_label = "La envolvente convexa" if operation == "convex_hull" else "La operación geométrica"
    _validate_output_geometry(result_wgs84, operation_label)
    result_type = result_wgs84.GetGeometryName().upper()
    geometry_type_names = {"POLYGON": "Polygon", "MULTIPOLYGON": "MultiPolygon"}
    try:
        result_geometry = json.loads(result_wgs84.ExportToJson())
        validate_geojson_geometry(result_geometry)
    except GeoJSONValidationError as error:
        if "vertex limit" in str(error):
            raise GeometryOperationError(
                f"Complejidad excesiva: el resultado supera el límite de {result_vertex_limit:,} vértices."
            ) from error
        if "size limit" in str(error):
            raise GeometryOperationError(
                "Complejidad excesiva: el resultado supera el límite de persistencia de "
                f"{MAX_PERSISTED_GEOMETRY_JSON_BYTES / (1024 * 1024):g} MiB."
            ) from error
        raise GeometryOperationError(f"Geometría inválida: el resultado no cumple el contrato GeoJSON ({error}).") from error
    except (TypeError, ValueError, RuntimeError) as error:
        raise GeometryOperationError("No se pudo serializar la geometría resultante.") from error

    response = {
        "operation": operation,
        "geometry": result_geometry,
        "result_geometry_type": geometry_type_names[result_type],
        "result_status": "success",
        "processing_crs": OVERLAY_PROCESSING_CRS,
        "warnings": warnings,
    }
    if operation == "convex_hull":
        response["result_vertex_count"] = _count_vertices(result_wgs84)
    return response


def create_overlay(
    operation: str,
    geometry_a_json: dict[str, Any],
    geometry_b_json: dict[str, Any],
) -> dict[str, Any]:
    """Apply the original binary planar overlay contract in Web Mercator."""
    if operation not in {"union", "intersection", "difference"}:
        raise GeometryOperationError("La operación debe ser union, intersection o difference.")
    labels = ["geometry_a", "geometry_b"]
    geometries = _load_overlay_inputs([geometry_a_json, geometry_b_json], labels)
    projected, overlay_reference = _project_overlay_inputs(geometries)
    result = _calculate_overlay(operation, projected, multiple=False)
    return _serialize_overlay_result(operation, result, overlay_reference)


def create_multiple_overlay(
    operation: str,
    geometries_json: list[dict[str, Any]],
) -> dict[str, Any]:
    """Apply a bounded planar operation to an ordered list of surface geometries."""
    supported_operations = {"union", "intersection", "difference", "symmetric_difference"}
    if operation not in supported_operations:
        raise GeometryOperationError(
            "La operación debe ser union, intersection, difference o symmetric_difference."
        )
    if not isinstance(geometries_json, list) or not 2 <= len(geometries_json) <= MAX_OVERLAY_MULTIPLE_GEOMETRIES:
        raise GeometryOperationError(
            f"La operación múltiple requiere entre 2 y {MAX_OVERLAY_MULTIPLE_GEOMETRIES} áreas."
        )
    if operation == "symmetric_difference" and len(geometries_json) != 2:
        raise GeometryOperationError("La diferencia simétrica requiere exactamente 2 áreas.")

    labels = [f"geometries[{index}]" for index in range(len(geometries_json))]
    geometries = _load_overlay_inputs(geometries_json, labels)
    projected, overlay_reference = _project_overlay_inputs(geometries)
    result = _calculate_overlay(operation, projected, multiple=True)
    return _serialize_overlay_result(operation, result, overlay_reference)


def create_convex_hull(geometries_json: list[dict[str, Any]]) -> dict[str, Any]:
    """Return the minimum convex polygon enclosing GeoJSON geometries in Web Mercator."""
    geometries = _load_convex_hull_inputs(geometries_json)
    projected, overlay_reference = _project_overlay_inputs(
        geometries,
        input_label="las geometrías seleccionadas",
    )

    collection = ogr.Geometry(ogr.wkbGeometryCollection)
    collection.AssignSpatialReference(overlay_reference)
    try:
        for geometry in projected:
            if collection.AddGeometry(geometry) != ogr.OGRERR_NONE:
                raise GeometryOperationError("No se pudieron reunir las geometrías para calcular la envolvente convexa.")
    except RuntimeError as error:
        raise GeometryOperationError("No se pudieron reunir las geometrías para calcular la envolvente convexa.") from error
    try:
        result = collection.ConvexHull()
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo completar la envolvente convexa.")
    if result is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado para la envolvente convexa.")
    if result.IsEmpty() or result.GetGeometryName().upper() in {"POINT", "LINESTRING"}:
        return _empty_overlay_result(
            "convex_hull",
            "Los elementos seleccionados no delimitan una superficie; no se puede crear un área.",
        )
    if result.GetGeometryName().upper() != "POLYGON":
        raise GeometryOperationError("La envolvente convexa no produjo un resultado Polygon compatible.")
    if _count_vertices(result) > MAX_CONVEX_HULL_RESULT_VERTICES:
        raise GeometryOperationError(
            "Complejidad excesiva: la envolvente supera el límite de persistencia de "
            f"{MAX_CONVEX_HULL_RESULT_VERTICES:,} vértices."
        )
    if not result.IsValid():
        raise GeometryOperationError("Geometría inválida: la envolvente convexa no es topológicamente válida.")
    return _serialize_overlay_result(
        "convex_hull",
        result,
        overlay_reference,
        result_vertex_limit=MAX_CONVEX_HULL_RESULT_VERTICES,
    )


def _polygon_components(geometry: ogr.Geometry) -> list[ogr.Geometry]:
    geometry_type = geometry.GetGeometryName().upper()
    if geometry_type == "POLYGON":
        return [geometry]
    if geometry_type == "MULTIPOLYGON":
        return [geometry.GetGeometryRef(index) for index in range(geometry.GetGeometryCount())]
    raise GeometryOperationError("La simplificación solo admite Polygon y MultiPolygon.")


def _component_hole_counts(geometry: ogr.Geometry) -> list[int]:
    return [max(0, component.GetGeometryCount() - 1) for component in _polygon_components(geometry)]


def _simplify_preserving_topology(geometry: ogr.Geometry, tolerance_m: float) -> ogr.Geometry:
    return geometry.SimplifyPreserveTopology(tolerance_m)


def create_topology_preserving_simplification(
    geojson_geometry: dict[str, Any],
    tolerance_m: float,
) -> dict[str, Any]:
    """Simplify one polygonal geometry in the map's Web Mercator plane."""
    if isinstance(tolerance_m, bool) or not isinstance(tolerance_m, (int, float)):
        raise GeometryOperationError("La tolerancia debe ser un número expresado en metros proyectados.")
    if not math.isfinite(tolerance_m) or tolerance_m <= 0.0:
        raise GeometryOperationError("La tolerancia debe ser mayor que cero y finita.")
    if tolerance_m > MAX_SIMPLIFY_TOLERANCE_M:
        raise GeometryOperationError(
            f"La tolerancia máxima es {MAX_SIMPLIFY_TOLERANCE_M / 1000:g} km proyectados."
        )

    original, _ = _load_and_validate_geometry(
        geojson_geometry,
        max_input_vertices=MAX_SIMPLIFY_INPUT_VERTICES,
    )
    input_geometry_type = original.GetGeometryName().upper()
    if input_geometry_type not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("La simplificación solo admite geometrías Polygon y MultiPolygon.")
    input_vertex_count = _count_vertices(original)
    original_component_count = len(_polygon_components(original))
    original_hole_counts = _component_hole_counts(original)

    processing_reference = _web_mercator_spatial_reference()
    try:
        to_processing = osr.CoordinateTransformation(_wgs84_spatial_reference(), processing_reference)
        projected = original.Clone()
        projected.Transform(to_processing)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo proyectar la geometría a EPSG:3857.") from error

    if projected is None or projected.IsEmpty() or not projected.IsValid():
        raise GeometryOperationError("Geometría inválida: la superficie no es válida en EPSG:3857.")

    try:
        simplified = _simplify_preserving_topology(projected, float(tolerance_m))
    except AttributeError as error:
        raise GeometryEngineUnavailable(
            "La instalación de GDAL/OGR no expone la simplificación topológica GEOS."
        ) from error
    except RuntimeError as error:
        _raise_geos_operation_error(error, "GEOS no pudo simplificar la geometría con preservación topológica.")
    if simplified is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado para la simplificación topológica.")
    if simplified.IsEmpty():
        raise GeometryOperationError("La simplificación produjo una superficie vacía.")
    simplified_type = simplified.GetGeometryName().upper()
    if (
        input_geometry_type == "MULTIPOLYGON"
        and original_component_count == 1
        and simplified_type == "POLYGON"
    ):
        # Some GDAL/GEOS builds collapse a one-member MultiPolygon to Polygon.
        # Rewrap the unchanged Polygon so the input GeoJSON type is preserved.
        multipolygon_result = ogr.Geometry(ogr.wkbMultiPolygon)
        if multipolygon_result.AddGeometry(simplified) != ogr.OGRERR_NONE:
            raise GeometryOperationError("No se pudo conservar el contenedor MultiPolygon simplificado.")
        multipolygon_result.AssignSpatialReference(processing_reference)
        simplified = multipolygon_result
    if simplified.GetGeometryName().upper() != input_geometry_type:
        raise GeometryOperationError("La simplificación no conservó el tipo de geometría superficial original.")
    simplified_components = _polygon_components(simplified)
    if len(simplified_components) != original_component_count:
        raise GeometryOperationError("La simplificación no conservó todos los componentes poligonales.")
    if _component_hole_counts(simplified) != original_hole_counts:
        raise GeometryOperationError("La simplificación no conservó los huecos en sus componentes originales.")
    if not simplified.IsValid() or not math.isfinite(simplified.GetArea()) or simplified.GetArea() <= 0.0:
        raise GeometryOperationError("Geometría inválida: el resultado simplificado no es una superficie válida.")

    result_vertex_count = _count_vertices(simplified)
    if result_vertex_count > input_vertex_count:
        raise GeometryOperationError("La simplificación aumentó el número de vértices de la geometría.")
    if result_vertex_count > MAX_SIMPLIFY_RESULT_VERTICES:
        raise GeometryOperationError(
            "Complejidad excesiva: el resultado supera el límite de "
            f"{MAX_SIMPLIFY_RESULT_VERTICES:,} vértices."
        )

    response = _serialize_overlay_result(
        "simplify",
        simplified,
        processing_reference,
        result_vertex_limit=MAX_SIMPLIFY_RESULT_VERTICES,
        preserve_multipolygon_container=input_geometry_type == "MULTIPOLYGON",
    )
    if response["result_status"] != "success" or not response.get("geometry"):
        raise GeometryOperationError("La simplificación no produjo una superficie compatible.")
    result_geometry = ogr.CreateGeometryFromJson(json.dumps(response["geometry"], allow_nan=False))
    if result_geometry is None or result_geometry.GetGeometryName().upper() != input_geometry_type:
        raise GeometryOperationError("La serialización no conservó el tipo superficial simplificado.")
    if len(_polygon_components(result_geometry)) != original_component_count:
        raise GeometryOperationError("La serialización no conservó todos los componentes poligonales.")
    if _component_hole_counts(result_geometry) != original_hole_counts:
        raise GeometryOperationError("La serialización no conservó la pertenencia de los huecos.")

    response["input_vertex_count"] = input_vertex_count
    response["result_vertex_count"] = _count_vertices(result_geometry)
    response["tolerance_m"] = float(tolerance_m)
    if response["result_vertex_count"] == input_vertex_count:
        response["warnings"].append("La tolerancia aplicada no redujo el número de vértices.")
    return response
