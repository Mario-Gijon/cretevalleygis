"""Bounded vector operations using OGR/GEOS."""

from __future__ import annotations

import json
import math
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
BUFFER_QUADRANT_SEGMENTS = 32
MIN_BUFFER_SUPPORTED_LATITUDE = -80.0
MAX_BUFFER_SUPPORTED_LATITUDE = 84.0
MAX_WEB_MERCATOR_LATITUDE = 85.0511287798066
OVERLAY_PROCESSING_CRS = "EPSG:3857"

ogr.UseExceptions()


class GeometryOperationError(ValueError):
    """Input or result cannot be safely represented by this operation."""


class GeometryEngineUnavailable(RuntimeError):
    """The active GDAL/OGR build cannot run the GEOS operation."""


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

    if not geometry.IsValid():
        raise GeometryOperationError("Geometría inválida: la topología no es válida en WGS84.")
    geometry.AssignSpatialReference(_wgs84_spatial_reference())
    return geometry, (min_x, min_y, max_x, max_y)


def _validate_output_geometry(
    geometry: ogr.Geometry,
    operation_label: str = "El buffer",
    *,
    metric_operation: bool = False,
) -> None:
    result_label = "El resultado del buffer" if operation_label == "El buffer" else "El resultado de la operación geométrica"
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


def create_buffer(geojson_geometry: dict[str, Any], distance_m: float) -> dict[str, Any]:
    """Return a positive, round-ended buffer transformed back to WGS84."""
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
    processing_crs, metric_reference = _metric_spatial_reference(bbox)

    try:
        to_metric = osr.CoordinateTransformation(_wgs84_spatial_reference(), metric_reference)
        geometry_metric = geometry_wgs84.Clone()
        geometry_metric.Transform(to_metric)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo proyectar la geometría al CRS métrico local.") from error

    try:
        buffered_metric = geometry_metric.Buffer(float(distance_m), BUFFER_QUADRANT_SEGMENTS)
    except RuntimeError as error:
        if "geos" in str(error).lower():
            raise GeometryEngineUnavailable("GEOS no está disponible en esta instalación de GDAL.") from error
        raise GeometryOperationError("GEOS no pudo calcular el buffer para esta geometría.") from error

    if buffered_metric is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado de buffer.")
    if buffered_metric.IsEmpty():
        raise GeometryOperationError("El buffer produjo un resultado vacío.")

    metric_min_x, metric_max_x, metric_min_y, metric_max_y = buffered_metric.GetEnvelope()
    if max(metric_max_x - metric_min_x, metric_max_y - metric_min_y) > MAX_BUFFERED_SPAN_METERS:
        raise GeometryOperationError(
            f"La extensión procesada supera el límite de {MAX_BUFFERED_SPAN_METERS / 1000:g} km."
        )
    if not buffered_metric.IsValid():
        raise GeometryOperationError("El resultado del buffer no es topológicamente válido.")

    try:
        to_wgs84 = osr.CoordinateTransformation(metric_reference, _wgs84_spatial_reference())
        buffered_wgs84 = buffered_metric.Clone()
        buffered_wgs84.Transform(to_wgs84)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudo transformar el buffer de vuelta a WGS84.") from error

    _validate_output_geometry(buffered_wgs84, metric_operation=True)
    try:
        result_geometry = json.loads(buffered_wgs84.ExportToJson())
    except (TypeError, ValueError, RuntimeError) as error:
        raise GeometryOperationError("No se pudo serializar la geometría resultante.") from error

    result_type = buffered_wgs84.GetGeometryName().upper()
    geometry_type_names = {
        "POINT": "Point",
        "LINESTRING": "LineString",
        "POLYGON": "Polygon",
        "MULTIPOLYGON": "MultiPolygon",
    }
    return {
        "operation": "buffer",
        "input_geometry_type": geometry_type_names[geometry_wgs84.GetGeometryName().upper()],
        "result_geometry_type": geometry_type_names[result_type],
        "distance_m": float(distance_m),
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


def create_overlay(
    operation: str,
    geometry_a_json: dict[str, Any],
    geometry_b_json: dict[str, Any],
) -> dict[str, Any]:
    """Apply a planar overlay in Web Mercator, matching OpenLayers map geometry."""
    if operation not in {"union", "intersection", "difference"}:
        raise GeometryOperationError("La operación debe ser union, intersection o difference.")

    try:
        geometry_a_wgs84, _ = _load_and_validate_geometry(geometry_a_json)
    except GeometryOperationError as error:
        raise GeometryOperationError(f"geometry_a: {error}") from error
    try:
        geometry_b_wgs84, _ = _load_and_validate_geometry(geometry_b_json)
    except GeometryOperationError as error:
        raise GeometryOperationError(f"geometry_b: {error}") from error

    if geometry_a_wgs84.GetGeometryName().upper() not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("geometry_a debe ser Polygon o MultiPolygon.")
    if geometry_b_wgs84.GetGeometryName().upper() not in {"POLYGON", "MULTIPOLYGON"}:
        raise GeometryOperationError("geometry_b debe ser Polygon o MultiPolygon.")

    input_vertices = _count_vertices(geometry_a_wgs84) + _count_vertices(geometry_b_wgs84)
    if input_vertices > MAX_OVERLAY_INPUT_VERTICES:
        raise GeometryOperationError(
            f"Complejidad excesiva: ambas áreas superan el límite conjunto de {MAX_OVERLAY_INPUT_VERTICES:,} vértices."
        )
    processing_crs = OVERLAY_PROCESSING_CRS
    overlay_reference = _web_mercator_spatial_reference()
    try:
        to_overlay_crs = osr.CoordinateTransformation(_wgs84_spatial_reference(), overlay_reference)
        geometry_a_projected = geometry_a_wgs84.Clone()
        geometry_b_projected = geometry_b_wgs84.Clone()
        geometry_a_projected.Transform(to_overlay_crs)
        geometry_b_projected.Transform(to_overlay_crs)
    except (RuntimeError, ValueError) as error:
        raise GeometryOperationError("No se pudieron proyectar ambas áreas a EPSG:3857.") from error

    if not geometry_a_projected.IsValid() or not geometry_b_projected.IsValid():
        raise GeometryOperationError(
            "Geometría inválida: una de las áreas no es válida en la proyección EPSG:3857 del mapa; no se alteraron los originales."
        )

    try:
        if operation == "union":
            result_projected = geometry_a_projected.Union(geometry_b_projected)
        elif operation == "intersection":
            result_projected = geometry_a_projected.Intersection(geometry_b_projected)
        else:
            result_projected = geometry_a_projected.Difference(geometry_b_projected)
    except RuntimeError as error:
        if "geos" in str(error).lower():
            raise GeometryEngineUnavailable("GEOS no está disponible en esta instalación de GDAL.") from error
        raise GeometryOperationError("GEOS no pudo completar la operación para estas áreas.") from error

    if result_projected is None:
        raise GeometryEngineUnavailable("GEOS no devolvió un resultado para la operación geométrica.")

    surfaces, lower_dimension_count = _surface_components(result_projected)
    warnings: list[str] = []
    if not surfaces:
        if lower_dimension_count:
            warnings.append("Las áreas solo comparten un borde o vértice; no existe superficie común para crear un área.")
        elif operation == "difference":
            warnings.append("No queda superficie de A después de restar el área B.")
        elif operation == "intersection":
            warnings.append("Las áreas no tienen una superficie común.")
        else:
            raise GeometryOperationError("La unión no produjo una superficie válida.")
        return {
            "operation": operation,
            "geometry": None,
            "result_geometry_type": None,
            "result_status": "empty",
            "processing_crs": processing_crs,
            "warnings": warnings,
        }

    result_surface_projected = surfaces[0] if len(surfaces) == 1 else ogr.Geometry(ogr.wkbMultiPolygon)
    if len(surfaces) > 1:
        for surface in surfaces:
            if result_surface_projected.AddGeometry(surface) != ogr.OGRERR_NONE:
                raise GeometryOperationError("No se pudieron conservar todos los componentes superficiales del resultado.")
    result_surface_projected.AssignSpatialReference(overlay_reference)

    if result_surface_projected.IsEmpty():
        raise GeometryOperationError("Resultado vacío: la operación no produjo una superficie.")
    result_vertices = _count_vertices(result_surface_projected)
    if result_vertices > MAX_OVERLAY_RESULT_VERTICES:
        raise GeometryOperationError(
            f"Complejidad excesiva: el resultado supera el límite de {MAX_OVERLAY_RESULT_VERTICES:,} vértices."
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

    if _count_vertices(result_wgs84) > MAX_OVERLAY_RESULT_VERTICES:
        raise GeometryOperationError(
            f"Complejidad excesiva: el resultado supera el límite de {MAX_OVERLAY_RESULT_VERTICES:,} vértices."
        )
    _validate_output_geometry(result_wgs84, "La operación geométrica")
    result_type = result_wgs84.GetGeometryName().upper()
    geometry_type_names = {"POLYGON": "Polygon", "MULTIPOLYGON": "MultiPolygon"}
    try:
        result_geometry = json.loads(result_wgs84.ExportToJson())
    except (TypeError, ValueError, RuntimeError) as error:
        raise GeometryOperationError("No se pudo serializar la geometría resultante.") from error

    return {
        "operation": operation,
        "geometry": result_geometry,
        "result_geometry_type": geometry_type_names[result_type],
        "result_status": "success",
        "processing_crs": processing_crs,
        "warnings": warnings,
    }
