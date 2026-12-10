"""Versioned objective-criteria catalog and deterministic GIS measurements.

The spherical geometry formulas mirror OpenLayers 10.11 ``ol/sphere`` with
``DEFAULT_RADIUS = 6371008.8``. They intentionally do not use PostGIS geography
ellipsoidal measurements so that persisted values remain comparable to the
current frontend definitions.
"""

from __future__ import annotations

from dataclasses import dataclass
import math
from typing import Any


OBJECTIVE_CRITERIA_CATALOG_VERSION = "objective-criteria-1.1.0"
OBJECTIVE_CRITERION_DEFINITION_VERSION = "1.0.0"
OBJECTIVE_EVALUATION_POLICY_VERSION = "objective-evaluation-policy-1.0.0"
OPENLAYERS_SPHERE_RADIUS_M = 6_371_008.8


@dataclass(frozen=True, slots=True)
class ObjectiveCriterionDefinition:
    id: str
    name: str
    description: str
    category: str
    unit: str
    dependencies: tuple[str, ...]
    method: str
    definition_version: str = OBJECTIVE_CRITERION_DEFINITION_VERSION
    geometry_types: tuple[str, ...] = ("Polygon", "MultiPolygon")

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "category": self.category,
            "unit": self.unit,
            "dependencies": list(self.dependencies),
            "method": self.method,
            "definition_version": self.definition_version,
            "eligibility_policy": dict(OBJECTIVE_EVALUATION_POLICIES[self.id]),
        }


_G = "geometry"
_E = "elevation"
_S = "slope"
_A = "aspect"

OBJECTIVE_CRITERIA: tuple[ObjectiveCriterionDefinition, ...] = (
    ObjectiveCriterionDefinition("geometry-area-ha", "Superficie", "Superficie geodésica actual del área.", _G, "ha", (), "ol-sphere-area-m2 / 10000"),
    ObjectiveCriterionDefinition("geometry-perimeter-m", "Perímetro", "Perímetro geodésico actual del área.", _G, "m", (), "sum-haversine-great-circle-lengths-of-all-rings"),
    ObjectiveCriterionDefinition("elevation-minimum-m", "Elevación mínima", "Valor mínimo de elevación dentro de los píxeles válidos.", _E, "m", (_E,), "result.elevation.statistics.minimum"),
    ObjectiveCriterionDefinition("elevation-maximum-m", "Elevación máxima", "Valor máximo de elevación dentro de los píxeles válidos.", _E, "m", (_E,), "result.elevation.statistics.maximum"),
    ObjectiveCriterionDefinition("elevation-mean-m", "Elevación media", "Media de elevación sobre los píxeles válidos.", _E, "m", (_E,), "result.elevation.statistics.mean"),
    ObjectiveCriterionDefinition("elevation-standard-deviation-m", "Desviación estándar de elevación", "Dispersión de los valores de elevación.", _E, "m", (_E,), "result.elevation.statistics.standard_deviation"),
    ObjectiveCriterionDefinition("elevation-maximum-relief-m", "Desnivel máximo", "Diferencia entre elevación máxima y mínima.", _E, "m", (_E,), "result.elevation.statistics.maximum_relief_m ?? range"),
    ObjectiveCriterionDefinition("slope-minimum-percent", "Pendiente mínima", "Pendiente mínima entre los píxeles válidos.", _S, "%", (_S,), "result.slope.statistics.minimum"),
    ObjectiveCriterionDefinition("slope-maximum-percent", "Pendiente máxima", "Pendiente máxima entre los píxeles válidos.", _S, "%", (_S,), "result.slope.statistics.maximum"),
    ObjectiveCriterionDefinition("slope-mean-percent", "Pendiente media", "Media de pendiente sobre los píxeles válidos.", _S, "%", (_S,), "result.slope.statistics.mean"),
    ObjectiveCriterionDefinition("slope-standard-deviation-percent", "Desviación estándar de pendiente", "Dispersión de los valores de pendiente.", _S, "%", (_S,), "result.slope.statistics.standard_deviation"),
    ObjectiveCriterionDefinition("slope-up-to-5-percent", "Superficie con pendiente ≤5 %", "Porcentaje de píxeles válidos en la clase original 0–5 %.", _S, "%", (_S,), "100 * sum(category pixel_count) / denominator_pixel_count: slope-0-5"),
    ObjectiveCriterionDefinition("slope-up-to-15-percent", "Superficie con pendiente ≤15 %", "Suma de recuentos válidos de las clases 0–5 % y >5–15 %.", _S, "%", (_S,), "100 * sum(category pixel_count) / denominator_pixel_count: slope-0-5,slope-5-15"),
    ObjectiveCriterionDefinition("slope-up-to-30-percent", "Superficie con pendiente ≤30 %", "Suma de recuentos válidos de las clases hasta >15–30 %.", _S, "%", (_S,), "100 * sum(category pixel_count) / denominator_pixel_count: slope-0-5,slope-5-15,slope-15-30"),
    ObjectiveCriterionDefinition("slope-over-60-percent", "Superficie con pendiente >60 %", "Porcentaje de píxeles válidos en la clase original >60 %.", _S, "%", (_S,), "100 * sum(category pixel_count) / denominator_pixel_count: slope-over-60"),
    ObjectiveCriterionDefinition("aspect-north-percent", "Orientación norte", "Porcentaje de píxeles válidos de la categoría aspect-n.", _A, "%", (_A,), "100 * sum(category pixel_count) / denominator_pixel_count: aspect-n"),
    ObjectiveCriterionDefinition("aspect-east-percent", "Orientación este", "Porcentaje de píxeles válidos de la categoría aspect-e.", _A, "%", (_A,), "100 * sum(category pixel_count) / denominator_pixel_count: aspect-e"),
    ObjectiveCriterionDefinition("aspect-south-percent", "Orientación sur", "Porcentaje de píxeles válidos de la categoría aspect-s.", _A, "%", (_A,), "100 * sum(category pixel_count) / denominator_pixel_count: aspect-s"),
    ObjectiveCriterionDefinition("aspect-west-percent", "Orientación oeste", "Porcentaje de píxeles válidos de la categoría aspect-o.", _A, "%", (_A,), "100 * sum(category pixel_count) / denominator_pixel_count: aspect-o"),
    ObjectiveCriterionDefinition("aspect-southern-quadrants-percent", "Orientación sur, sureste o suroeste", "Suma de recuentos válidos de aspect-s, aspect-se y aspect-so.", _A, "%", (_A,), "100 * sum(category pixel_count) / denominator_pixel_count: aspect-s,aspect-se,aspect-so"),
    ObjectiveCriterionDefinition("aspect-flat-percent", "Superficie plana", "Porcentaje de píxeles válidos de la categoría aspect-flat.", _A, "%", (_A,), "100 * sum(category pixel_count) / denominator_pixel_count: aspect-flat"),
)

CRITERION_BY_ID = {criterion.id: criterion for criterion in OBJECTIVE_CRITERIA}

# Eligibility is criterion-specific. It never changes or replaces the stored
# reference value; evaluation_value is exposed only when this server policy is
# satisfied for the exact published cell.
def _policy(policy_id: str, minimum_valid_samples: int, *, requires_direction: bool = False) -> dict[str, Any]:
    return {
        "policy_id": policy_id,
        "policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
        "requires_analysis": True,
        "requires_complete_valid_footprint": True,
        "minimum_valid_samples": minimum_valid_samples,
        "requires_directional_samples": requires_direction,
    }


OBJECTIVE_EVALUATION_POLICIES: dict[str, dict[str, Any]] = {
    "geometry-area-ha": {"policy_id": "geometry-area-geometry-only-v1", "policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION, "requires_analysis": False, "requires_complete_valid_footprint": False, "minimum_valid_samples": 0, "requires_directional_samples": False},
    "geometry-perimeter-m": {"policy_id": "geometry-perimeter-geometry-only-v1", "policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION, "requires_analysis": False, "requires_complete_valid_footprint": False, "minimum_valid_samples": 0, "requires_directional_samples": False},
    "elevation-minimum-m": _policy("elevation-observed-extrema-v1", 2),
    "elevation-maximum-m": _policy("elevation-observed-extrema-v1", 2),
    "elevation-mean-m": _policy("elevation-mean-native-resolution-v1", 1),
    "elevation-standard-deviation-m": _policy("elevation-variability-v1", 2),
    "elevation-maximum-relief-m": _policy("elevation-relief-v1", 2),
    "slope-minimum-percent": _policy("slope-observed-extrema-v1", 2),
    "slope-maximum-percent": _policy("slope-observed-extrema-v1", 2),
    "slope-mean-percent": _policy("slope-mean-native-resolution-v1", 1),
    "slope-standard-deviation-percent": _policy("slope-variability-v1", 2),
    "slope-up-to-5-percent": _policy("slope-distribution-v1", 2),
    "slope-up-to-15-percent": _policy("slope-distribution-v1", 2),
    "slope-up-to-30-percent": _policy("slope-distribution-v1", 2),
    "slope-over-60-percent": _policy("slope-distribution-v1", 2),
    "aspect-north-percent": _policy("aspect-directional-distribution-v1", 2, requires_direction=True),
    "aspect-east-percent": _policy("aspect-directional-distribution-v1", 2, requires_direction=True),
    "aspect-south-percent": _policy("aspect-directional-distribution-v1", 2, requires_direction=True),
    "aspect-west-percent": _policy("aspect-directional-distribution-v1", 2, requires_direction=True),
    "aspect-southern-quadrants-percent": _policy("aspect-directional-distribution-v1", 2, requires_direction=True),
    "aspect-flat-percent": _policy("aspect-flat-proportion-v1", 2),
}


def evaluation_policy(criterion_id: str) -> dict[str, Any]:
    return dict(OBJECTIVE_EVALUATION_POLICIES[criterion_id])

CATEGORIES: tuple[dict[str, str], ...] = (
    {"id": "geometry", "name": "Geometría"},
    {"id": "elevation", "name": "Elevación"},
    {"id": "slope", "name": "Pendientes"},
    {"id": "aspect", "name": "Orientación de laderas"},
)

_DISTRIBUTION_CATEGORIES: dict[str, tuple[str, ...]] = {
    "slope-up-to-5-percent": ("slope-0-5",),
    "slope-up-to-15-percent": ("slope-0-5", "slope-5-15"),
    "slope-up-to-30-percent": ("slope-0-5", "slope-5-15", "slope-15-30"),
    "slope-over-60-percent": ("slope-over-60",),
    "aspect-north-percent": ("aspect-n",),
    "aspect-east-percent": ("aspect-e",),
    "aspect-south-percent": ("aspect-s",),
    "aspect-west-percent": ("aspect-o",),
    "aspect-southern-quadrants-percent": ("aspect-s", "aspect-se", "aspect-so"),
    "aspect-flat-percent": ("aspect-flat",),
}


def catalog_response() -> dict[str, Any]:
    return {
        "catalog_version": OBJECTIVE_CRITERIA_CATALOG_VERSION,
        "evaluation_policy_version": OBJECTIVE_EVALUATION_POLICY_VERSION,
        "categories": [dict(item) for item in CATEGORIES],
        "criteria": [{**criterion.as_dict(), "geometry_types": list(criterion.geometry_types)} for criterion in OBJECTIVE_CRITERIA],
    }


def _radians(degrees: float) -> float:
    return degrees * math.pi / 180.0


def _position(value: Any) -> tuple[float, float]:
    if not isinstance(value, (list, tuple)) or len(value) < 2:
        raise ValueError("A WGS84 position must contain longitude and latitude.")
    longitude, latitude = value[0], value[1]
    if (isinstance(longitude, bool) or isinstance(latitude, bool)
        or not isinstance(longitude, (int, float)) or not isinstance(latitude, (int, float))
        or not math.isfinite(longitude) or not math.isfinite(latitude)
        or longitude < -180 or longitude > 180 or latitude < -90 or latitude > 90):
        raise ValueError("Geometry coordinates must be finite WGS84 longitude/latitude values.")
    return float(longitude), float(latitude)


def _great_circle_distance(left: Any, right: Any) -> float:
    lon1, lat1 = _position(left)
    lon2, lat2 = _position(right)
    lat1_rad = _radians(lat1)
    lat2_rad = _radians(lat2)
    delta_lat_by_2 = (lat2_rad - lat1_rad) / 2.0
    delta_lon_by_2 = _radians(lon2 - lon1) / 2.0
    haversine = (
        math.sin(delta_lat_by_2) ** 2
        + math.sin(delta_lon_by_2) ** 2 * math.cos(lat1_rad) * math.cos(lat2_rad)
    )
    return 2.0 * OPENLAYERS_SPHERE_RADIUS_M * math.atan2(
        math.sqrt(haversine), math.sqrt(1.0 - haversine)
    )


def _ring_length(ring: Any) -> float:
    if not isinstance(ring, (list, tuple)) or len(ring) < 2:
        raise ValueError("A polygon ring must contain at least two positions.")
    return math.fsum(_great_circle_distance(ring[index], ring[index + 1]) for index in range(len(ring) - 1))


def _ring_area_signed(ring: Any) -> float:
    if not isinstance(ring, (list, tuple)) or len(ring) < 4:
        raise ValueError("A polygon ring must contain at least four positions including closure.")
    area_sum = 0.0
    previous_lon, previous_lat = _position(ring[-1])
    for position in ring:
        longitude, latitude = _position(position)
        area_sum += _radians(longitude - previous_lon) * (
            2.0 + math.sin(_radians(previous_lat)) + math.sin(_radians(latitude))
        )
        previous_lon, previous_lat = longitude, latitude
    return area_sum * OPENLAYERS_SPHERE_RADIUS_M * OPENLAYERS_SPHERE_RADIUS_M / 2.0


def _polygon_parts(geometry: dict[str, Any]) -> list[list[Any]]:
    if not isinstance(geometry, dict):
        raise ValueError("A GeoJSON geometry object is required.")
    kind = geometry.get("type")
    coordinates = geometry.get("coordinates")
    if kind == "Polygon":
        parts = [coordinates]
    elif kind == "MultiPolygon":
        parts = coordinates
    else:
        raise ValueError("Objective geometry criteria require Polygon or MultiPolygon.")
    if not isinstance(parts, (list, tuple)) or not parts:
        raise ValueError("A polygon must contain at least one component.")
    for rings in parts:
        if not isinstance(rings, (list, tuple)) or not rings:
            raise ValueError("A polygon component must contain an exterior ring.")
    return parts


def spherical_area_m2(geometry: dict[str, Any]) -> float:
    """Mirror ``ol/sphere.getArea``: abs(outer) minus abs(interior rings)."""
    area = 0.0
    for rings in _polygon_parts(geometry):
        area += abs(_ring_area_signed(rings[0]))
        for ring in rings[1:]:
            area -= abs(_ring_area_signed(ring))
    if not math.isfinite(area) or area <= 0:
        raise ValueError("Spherical polygon area must be finite and positive.")
    return area


def spherical_perimeter_m(geometry: dict[str, Any]) -> float:
    """Mirror ``ol/sphere.getLength`` for polygon and multipolygon rings."""
    perimeter = math.fsum(_ring_length(ring) for rings in _polygon_parts(geometry) for ring in rings)
    if not math.isfinite(perimeter) or perimeter <= 0:
        raise ValueError("Spherical polygon perimeter must be finite and positive.")
    return perimeter


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _statistic(result: dict[str, Any] | None, variable: str, key: str) -> float | None:
    if not isinstance(result, dict):
        return None
    analysis = result.get(variable)
    statistics = analysis.get("statistics") if isinstance(analysis, dict) else None
    return _finite_number(statistics.get(key)) if isinstance(statistics, dict) else None


def _distribution_share(result: dict[str, Any] | None, variable: str, criterion_id: str) -> float | None:
    if not isinstance(result, dict):
        return None
    analysis = result.get(variable)
    distribution = analysis.get("distribution") if isinstance(analysis, dict) else None
    if not isinstance(distribution, dict):
        return None
    denominator = distribution.get("denominator_pixel_count")
    if isinstance(denominator, bool) or not isinstance(denominator, int) or denominator <= 0:
        return None
    categories = distribution.get("categories")
    if not isinstance(categories, list):
        return None
    by_id = {
        category.get("id"): category
        for category in categories
        if isinstance(category, dict) and isinstance(category.get("id"), str)
    }
    expected_ids = _DISTRIBUTION_CATEGORIES[criterion_id]
    if any(category_id not in by_id for category_id in expected_ids):
        return None
    counts: list[int] = []
    for category_id in expected_ids:
        count = by_id[category_id].get("pixel_count")
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            return None
        counts.append(count)
    return math.fsum(counts) * 100.0 / denominator


def criterion_value(
    criterion: ObjectiveCriterionDefinition,
    geometry: dict[str, Any],
    analysis_result: dict[str, Any] | None,
) -> float | None:
    """Calculate one criterion from canonical GeoJSON and stored zonal JSON."""
    criterion_id = criterion.id
    if criterion_id == "geometry-area-ha":
        return spherical_area_m2(geometry) / 10_000.0
    if criterion_id == "geometry-perimeter-m":
        return spherical_perimeter_m(geometry)
    if criterion_id.startswith("elevation-"):
        if criterion_id == "elevation-minimum-m": return _statistic(analysis_result, "elevation", "minimum")
        if criterion_id == "elevation-maximum-m": return _statistic(analysis_result, "elevation", "maximum")
        if criterion_id == "elevation-mean-m": return _statistic(analysis_result, "elevation", "mean")
        if criterion_id == "elevation-standard-deviation-m": return _statistic(analysis_result, "elevation", "standard_deviation")
        statistics = analysis_result.get("elevation", {}).get("statistics") if isinstance(analysis_result, dict) else None
        if isinstance(statistics, dict):
            return _finite_number(statistics.get("maximum_relief_m")) if statistics.get("maximum_relief_m") is not None else _finite_number(statistics.get("range"))
        return None
    if criterion_id.startswith("slope-"):
        statistic_key = {
            "slope-minimum-percent": "minimum",
            "slope-maximum-percent": "maximum",
            "slope-mean-percent": "mean",
            "slope-standard-deviation-percent": "standard_deviation",
        }.get(criterion_id)
        if statistic_key:
            return _statistic(analysis_result, "slope", statistic_key)
        return _distribution_share(analysis_result, "slope", criterion_id)
    if criterion_id.startswith("aspect-"):
        return _distribution_share(analysis_result, "aspect", criterion_id)
    return None


def analysis_variable(result: dict[str, Any] | None, dependency: str) -> dict[str, Any] | None:
    """Return one stored variable object without coercing nulls or counts."""
    if dependency not in {"elevation", "slope", "aspect"} or not isinstance(result, dict):
        return None
    value = result.get(dependency)
    return value if isinstance(value, dict) else None
