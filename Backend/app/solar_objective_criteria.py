"""Internal solar objective criteria resolved from immutable solar snapshots.

Solar definitions remain outside the general objective-comparison catalogue.
Issue preparation can preview and freeze them under its separate, versioned
publication contract.
"""

from __future__ import annotations

from dataclasses import dataclass
import hashlib
import hmac
import json
import math
import re
from typing import Any, Sequence
from uuid import UUID

from fastapi import HTTPException
from psycopg import AsyncConnection
from pydantic import ValidationError

from app.analysis_persistence import canonical_json_bytes as terrain_canonical_json_bytes, geometry_sha256
from app.auth import Principal, can_access_owned_resource
from app.objective_comparisons import (
    MAX_GEOMETRY_BYTES,
    MAX_MATRIX_CELLS,
    MAX_RESPONSE_BYTES,
    MAX_SNAPSHOT_BYTES,
    _assert_response_size,
)
from app.solar_analysis_persistence import PERSISTENCE_SCHEMA_VERSION
from app.solar_zonal_api import SolarZonalStatisticsResponse
from app.solar_zonal_fingerprints import (
    FINGERPRINT_FORMAT as SOLAR_EXECUTION_FINGERPRINT_FORMAT,
    canonical_json_bytes as solar_canonical_json_bytes,
    geometry_fingerprint as solar_geometry_fingerprint,
    solar_execution_fingerprint,
)
from app.solar_zonal_statistics import (
    ALGORITHM_VERSION as CURRENT_SOLAR_ALGORITHM_VERSION,
    AREA_ABSOLUTE_TOLERANCE_M2,
    AREA_RELATIVE_TOLERANCE,
    AREA_TOLERANCE_ULP_MULTIPLIER,
    MAX_CHORD_DEVIATION_M,
    MIN_CELL_AREA_ABSOLUTE_TOLERANCE_M2,
    MIN_CELL_AREA_RELATIVE_TOLERANCE,
    _area_tolerance,
    _coverage_percentage,
)
from solar_products import (
    ATTRIBUTION,
    DATASET_RELEASE,
    IRRADIATION_ARCHIVE,
    LICENSE,
    PERIOD,
    PRODUCTS,
    PROVIDER_PRODUCT,
    PUBLISHER,
    PVGIS_VERSION,
)


SOLAR_OBJECTIVE_CATALOG_VERSION = "solar-objective-criteria-1.0.0"
SOLAR_OBJECTIVE_DEFINITION_VERSION = "1.0.0"
SOLAR_OBJECTIVE_ELIGIBILITY_POLICY_ID = "solar-objective-eligibility-1.0"
SOLAR_OBJECTIVE_SCHEMA_VERSION = "solar-objective-resolution-1.0"
SUPPORTED_SOLAR_ALGORITHM_VERSIONS = frozenset({"1.0.1", "1.0.2", CURRENT_SOLAR_ALGORITHM_VERSION})
SOLAR_GEOMETRY_FINGERPRINT_FORMAT = "sha256-solar-canonical-geojson-binary64-v1"
POSTGIS_GEOMETRY_FINGERPRINT_FORMAT = "sha256-postgis-ewkb-v1"
SOLAR_CONTENT_FINGERPRINT_FORMAT = "solar-persistence-content-v1"
MAX_ALTERNATIVES = 200
MAX_CRITERIA = 100
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


@dataclass(frozen=True, slots=True)
class SolarObjectiveCriterionDefinition:
    id: str
    name: str
    description: str
    category: str
    category_name: str
    product_id: str
    provider: str
    provider_product: str
    provider_version: str
    dataset_release: str
    source: str
    variable: str
    plane: str
    period: str
    unit: str
    extraction_method: str
    method: str
    definition_version: str
    geometry_types: tuple[str, ...]
    recommended_optimization: str
    eligibility_policy_id: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "description": self.description,
            "category": self.category,
            "category_name": self.category_name,
            "product_id": self.product_id,
            "provider": self.provider,
            "provider_product": self.provider_product,
            "provider_version": self.provider_version,
            "dataset_release": self.dataset_release,
            "source": self.source,
            "variable": self.variable,
            "plane": self.plane,
            "period": self.period,
            "unit": self.unit,
            "extraction_method": self.extraction_method,
            "method": self.method,
            "definition_version": self.definition_version,
            "geometry_types": list(self.geometry_types),
            "recommended_optimization": self.recommended_optimization,
            "eligibility_policy_id": self.eligibility_policy_id,
        }


def _build_criteria() -> tuple[SolarObjectiveCriterionDefinition, ...]:
    definitions: list[SolarObjectiveCriterionDefinition] = []
    plane_slugs = {"horizontal": "horizontal", "optimal_surface_tilt": "optimal"}
    for product_id, (archive, raster) in PRODUCTS.items():
        if archive.key != IRRADIATION_ARCHIVE.key:
            continue
        if raster.source not in {"ERA5", "SARAH3"} or raster.plane not in plane_slugs:
            continue
        if raster.semantic_status != "approved" or raster.analytical_unit != "kWh/m²/year":
            continue
        expected = f"pvgis6.annual_irradiation.{raster.source.lower()}.{raster.plane}.{PERIOD}"
        # Identity comes from the approved product catalog; fail startup if its
        # structure or approved four-product set changes unexpectedly.
        if product_id != expected:
            raise RuntimeError("The pinned PVGIS irradiation product identity changed unexpectedly.")
        source_slug = raster.source.lower()
        plane_slug = plane_slugs[raster.plane]
        criterion_id = f"solar-irradiation-mean-pvgis6-{source_slug}-{plane_slug}-{PERIOD}"
        if len(criterion_id) > 128:
            raise RuntimeError("A solar objective criterion ID exceeds the supported identifier length.")
        plane_label = "horizontal" if raster.plane == "horizontal" else "inclinación óptima del producto"
        definitions.append(SolarObjectiveCriterionDefinition(
            id=criterion_id,
            name=f"Irradiación media anual · PVGIS 6 · {raster.source} · {plane_label} · {PERIOD}",
            description=(
                "Media anual de irradiación ponderada por la superficie de intersección con celdas válidas. "
                "En el plano óptimo, la inclinación corresponde al raster PVGIS del producto; no optimiza una instalación individual. "
                "No representa producción eléctrica, potencia, rendimiento ni viabilidad económica, y no es una suma de once años."
            ),
            category="solar",
            category_name="Energía solar",
            product_id=product_id,
            provider=PUBLISHER,
            provider_product=PROVIDER_PRODUCT,
            provider_version=PVGIS_VERSION,
            dataset_release=DATASET_RELEASE,
            source=raster.source,
            variable=raster.variable,
            plane=raster.plane,
            period=PERIOD,
            unit=raster.analytical_unit,
            extraction_method="result.statistics.weighted_mean",
            method="solar-zonal-area-weighted-native-cell-intersection-mean/1.0.0",
            definition_version=SOLAR_OBJECTIVE_DEFINITION_VERSION,
            geometry_types=("Polygon", "MultiPolygon"),
            recommended_optimization="maximize",
            eligibility_policy_id=SOLAR_OBJECTIVE_ELIGIBILITY_POLICY_ID,
        ))
    definitions.sort(key=lambda item: item.id)
    if len(definitions) != 4 or len({item.id for item in definitions}) != 4:
        raise RuntimeError("The internal solar objective catalog must contain exactly four unique products.")
    return tuple(definitions)


SOLAR_OBJECTIVE_CRITERIA = _build_criteria()
SOLAR_OBJECTIVE_CRITERIA_BY_ID = {item.id: item for item in SOLAR_OBJECTIVE_CRITERIA}
SOLAR_OBJECTIVE_CRITERIA_BY_PRODUCT = {item.product_id: item for item in SOLAR_OBJECTIVE_CRITERIA}
SOLAR_IRRADIATION_PRODUCT_IDS = tuple(item.product_id for item in SOLAR_OBJECTIVE_CRITERIA)


@dataclass(frozen=True, slots=True)
class SolarObjectiveAlternative:
    project_id: UUID
    geometry_id: UUID
    geometry_revision: int


class SolarSnapshotContractError(ValueError):
    """A stored snapshot cannot support the versioned solar contract."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def solar_objective_criteria_catalog() -> dict[str, Any]:
    """Return internal definitions for future GIS/DSS integration only."""
    return {
        "catalog_version": SOLAR_OBJECTIVE_CATALOG_VERSION,
        "eligibility_policy_id": SOLAR_OBJECTIVE_ELIGIBILITY_POLICY_ID,
        "criteria": [item.as_dict() for item in SOLAR_OBJECTIVE_CRITERIA],
    }


def _decode_json(value: Any) -> Any:
    if isinstance(value, str):
        return json.loads(value)
    return value


def _finite_number(value: Any) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    try:
        return math.isfinite(float(value))
    except (OverflowError, ValueError):
        return False


def _integer(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _iso(value: Any) -> str | None:
    return value.isoformat() if hasattr(value, "isoformat") else (str(value) if value is not None else None)


def _method_contract(result: dict[str, Any], algorithm_version: str) -> dict[str, Any]:
    method = result.get("method")
    if not isinstance(method, dict):
        raise SolarSnapshotContractError("method_incompatible")
    area_methods = {
        "1.0.1": "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0)",
        "1.0.2": "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0), locally translated to the geometry envelope center for overlays",
        "1.0.3": "WGS84 ellipsoidal cylindrical equal-area projection (CEA, lat_ts=0), locally translated to the geometry envelope center for overlays",
    }
    boundary_semantics = {
        "1.0.1": "intersections above the numerical area floor count; shared edges count once at most",
        "1.0.2": "intersections above the numerical area floor count; shared edges count once at most",
        "1.0.3": "intersections above the numerical area floor count; subthreshold overlaps are retained when their combined area exceeds area reconciliation tolerance; shared edges count once at most",
    }
    if algorithm_version not in area_methods:
        raise SolarSnapshotContractError("algorithm_unsupported")
    if (
        method.get("weighting") != "native-cell polygon intersection area in square metres"
        or method.get("area") != area_methods[algorithm_version]
        or method.get("raster_read") != "original GeoTIFF at native resolution; no overviews or resampling"
        or method.get("boundary_semantics") != boundary_semantics[algorithm_version]
        or method.get("accumulation") != "Float64 math.fsum with a centered weighted mean and population variance"
        or method.get("edge_densification") != "source lon/lat segments recursively subdivided until quarter, midpoint and three-quarter probes fit the chord tolerance"
    ):
        raise SolarSnapshotContractError("method_incompatible")

    minimum = method.get("minimum_cell_intersection_area_m2")
    tolerance = method.get("area_reconciliation_tolerance")
    if not isinstance(minimum, dict) or not isinstance(tolerance, dict):
        raise SolarSnapshotContractError("tolerance_incompatible")
    formula = tolerance.get("formula")
    if not isinstance(formula, str) or not formula.strip() or len(formula) > 256:
        raise SolarSnapshotContractError("tolerance_incompatible")
    numeric = (
        method.get("sampled_projected_edge_deviation_tolerance_m"),
        minimum.get("absolute"),
        minimum.get("relative_to_cell"),
        minimum.get("relative_to_total_geometry"),
        tolerance.get("absolute_cap_m2"),
        tolerance.get("relative"),
        tolerance.get("ulp_multiplier"),
    )
    if not all(_finite_number(value) for value in numeric):
        raise SolarSnapshotContractError("tolerance_incompatible")
    edge, min_abs, min_cell_rel, min_total_rel, area_cap, area_rel, ulps = map(float, numeric)
    if (
        edge < 0 or edge > MAX_CHORD_DEVIATION_M
        or min_abs < 0 or min_abs > MIN_CELL_AREA_ABSOLUTE_TOLERANCE_M2
        or min_cell_rel < 0 or min_cell_rel > MIN_CELL_AREA_RELATIVE_TOLERANCE
        or min_total_rel < 0 or min_total_rel > MIN_CELL_AREA_RELATIVE_TOLERANCE
        or area_cap < 0 or area_cap > AREA_ABSOLUTE_TOLERANCE_M2
        or area_rel < 0 or area_rel > AREA_RELATIVE_TOLERANCE
        or ulps < 1 or ulps > AREA_TOLERANCE_ULP_MULTIPLIER
    ):
        raise SolarSnapshotContractError("tolerance_incompatible")
    # These are the reviewed numeric parameters emitted by both supported
    # algorithms. Bounded-but-different parameters would still describe an
    # unapproved implementation under the same algorithm version.
    if (
        edge != MAX_CHORD_DEVIATION_M
        or min_abs != MIN_CELL_AREA_ABSOLUTE_TOLERANCE_M2
        or min_cell_rel != MIN_CELL_AREA_RELATIVE_TOLERANCE
        or min_total_rel != MIN_CELL_AREA_RELATIVE_TOLERANCE
        or area_cap != AREA_ABSOLUTE_TOLERANCE_M2
        or area_rel != AREA_RELATIVE_TOLERANCE
        or ulps != AREA_TOLERANCE_ULP_MULTIPLIER
    ):
        raise SolarSnapshotContractError("tolerance_incompatible")
    # Formula prose is explanatory and intentionally excluded from identity.
    return {
        "weighting": method["weighting"],
        "area": method["area"],
        "raster_read": method["raster_read"],
        "boundary_semantics": method["boundary_semantics"],
        "accumulation": method["accumulation"],
        "edge_densification": method["edge_densification"],
        "sampled_projected_edge_deviation_tolerance_m": edge,
        "minimum_cell_intersection_area_m2": {
            "absolute": min_abs,
            "relative_to_cell": min_cell_rel,
            "relative_to_total_geometry": min_total_rel,
        },
        "area_reconciliation_tolerance": {
            "absolute_cap_m2": area_cap,
            "relative": area_rel,
            "ulp_multiplier": ulps,
        },
    }


def _expected_product_fields(definition: SolarObjectiveCriterionDefinition) -> dict[str, Any]:
    archive, raster = PRODUCTS[definition.product_id]
    return {
        "id": definition.product_id,
        "title": archive.title,
        "provider": PUBLISHER,
        "provider_version": PVGIS_VERSION,
        "dataset_release": DATASET_RELEASE,
        "source": raster.source,
        "variable": raster.variable,
        "plane": raster.plane,
        "period": definition.period,
        "unit": raster.analytical_unit,
        "catalog_unit": raster.catalog_unit,
        "catalog_expected_geotiff_unit_tag": raster.expected_gdal_unit,
        "nodata_value": raster.nodata,
        "pixel_interpretation": raster.pixel_interpretation,
        "crs": f"EPSG:{raster.crs_epsg}",
        "resolution_degrees": raster.pixel_size_degrees,
        "license": LICENSE,
        "attribution": ATTRIBUTION,
        "provenance_url": archive.record_url,
        "assumptions": list(archive.assumptions),
    }


def _validate_raw_numeric_types(result: dict[str, Any]) -> None:
    """Reject JSON booleans/strings before Pydantic's numeric coercions."""
    product = result.get("product")
    raster = result.get("source_raster_metadata")
    method = result.get("method")
    coverage = result.get("coverage")
    quality = result.get("quality")
    stats = result.get("statistics")
    representative = result.get("representativeness")
    if not all(isinstance(value, dict) for value in (product, raster, method, coverage, quality, stats, representative)):
        raise SolarSnapshotContractError("result_contract_incompatible")
    if not _finite_number(product.get("resolution_degrees")) or not _finite_number(product.get("nodata_value")):
        raise SolarSnapshotContractError("product_incompatible")
    if not all(_finite_number(coverage.get(key)) for key in (
        "total_geometry_area_m2", "within_raster_area_m2", "valid_surface_area_m2",
        "nodata_area_m2", "outside_raster_area_m2", "raster_extent_percent",
        "valid_surface_percent", "valid_within_extent_percent",
    )):
        raise SolarSnapshotContractError("coverage_invalid")
    if not all(_integer(quality.get(key)) for key in (
        "intersected_unique_cell_count", "candidate_cell_count", "valid_cell_count", "nodata_cell_count",
    )):
        raise SolarSnapshotContractError("cell_counts_invalid")
    if not _finite_number(representative.get("native_grid_resolution_degrees")):
        raise SolarSnapshotContractError("representativeness_incompatible")
    dimensions = representative.get("approximate_cell_dimensions_at_intersection_centroid_m")
    if dimensions is not None and (
        not isinstance(dimensions, dict)
        or not _finite_number(dimensions.get("east_west_m"))
        or not _finite_number(dimensions.get("north_south_m"))
        or dimensions["east_west_m"] <= 0
        or dimensions["north_south_m"] <= 0
    ):
        raise SolarSnapshotContractError("representativeness_incompatible")
    for key in (
        "weighted_mean", "minimum", "maximum", "population_weighted_variance",
        "population_weighted_standard_deviation",
    ):
        value = stats.get(key)
        if value is not None and not _finite_number(value):
            raise SolarSnapshotContractError("statistics_invalid")
    minimum = method.get("minimum_cell_intersection_area_m2")
    tolerance = method.get("area_reconciliation_tolerance")
    if not isinstance(minimum, dict) or not isinstance(tolerance, dict) or not all(_finite_number(value) for value in (
        method.get("sampled_projected_edge_deviation_tolerance_m"),
        minimum.get("absolute"), minimum.get("relative_to_cell"), minimum.get("relative_to_total_geometry"),
        tolerance.get("absolute_cap_m2"), tolerance.get("relative"), tolerance.get("ulp_multiplier"),
    )):
        raise SolarSnapshotContractError("tolerance_incompatible")


def _validate_area_contract(result: dict[str, Any]) -> None:
    coverage = result["coverage"]
    area_names = (
        "total_geometry_area_m2", "within_raster_area_m2", "valid_surface_area_m2",
        "nodata_area_m2", "outside_raster_area_m2",
    )
    areas = {key: coverage.get(key) for key in area_names}
    if not all(_finite_number(value) for value in areas.values()):
        raise SolarSnapshotContractError("coverage_invalid")
    areas = {key: float(value) for key, value in areas.items()}
    total = areas["total_geometry_area_m2"]
    if total <= 0 or any(value < 0 for value in areas.values()):
        raise SolarSnapshotContractError("coverage_invalid")
    tolerance = _area_tolerance(total)
    within = areas["within_raster_area_m2"]
    valid = areas["valid_surface_area_m2"]
    nodata = areas["nodata_area_m2"]
    outside = areas["outside_raster_area_m2"]
    if (
        abs((within + outside) - total) > tolerance
        or abs((valid + nodata) - within) > tolerance
        or abs((valid + nodata + outside) - total) > tolerance
    ):
        raise SolarSnapshotContractError("coverage_incoherent")
    for key, numerator, denominator in (
        ("raster_extent_percent", within, total),
        ("valid_surface_percent", valid, total),
        ("valid_within_extent_percent", valid, within),
    ):
        observed = coverage.get(key)
        if not _finite_number(observed) or not 0 <= float(observed) <= 100:
            raise SolarSnapshotContractError("coverage_invalid")
        try:
            expected = _coverage_percentage(numerator, denominator)
        except Exception as error:
            raise SolarSnapshotContractError("coverage_incoherent") from error
        if not math.isclose(float(observed), expected, rel_tol=1e-12, abs_tol=1e-9):
            raise SolarSnapshotContractError("coverage_incoherent")


def _validate_result_semantics(
    row: dict[str, Any],
    definition: SolarObjectiveCriterionDefinition,
    result_payload: Any,
) -> tuple[dict[str, Any], dict[str, Any], float | None, str, str | None]:
    """Validate the immutable result and return payload, signature, value and state."""
    try:
        raw_result = _decode_json(result_payload)
        if not isinstance(raw_result, dict):
            raise SolarSnapshotContractError("result_contract_incompatible")
        _validate_raw_numeric_types(raw_result)
        result = SolarZonalStatisticsResponse.model_validate(raw_result).model_dump(mode="json")
    except SolarSnapshotContractError:
        raise
    except (ValidationError, TypeError, ValueError, json.JSONDecodeError) as error:
        raise SolarSnapshotContractError("result_contract_incompatible") from error

    if (
        result["schema_version"] != row["result_schema_version"]
        or result["algorithm_version"] != row["algorithm_version"]
        or result["status"] != row["data_status"]
    ):
        raise SolarSnapshotContractError("snapshot_identity_incompatible")
    if result["schema_version"] != "1.0":
        raise SolarSnapshotContractError("schema_unsupported")
    if result["algorithm_version"] not in SUPPORTED_SOLAR_ALGORITHM_VERSIONS:
        raise SolarSnapshotContractError("algorithm_unsupported")
    for key in ("product_id", "source", "plane", "period", "unit"):
        result_key = "id" if key == "product_id" else key
        if row.get(key) != result["product"].get(result_key):
            raise SolarSnapshotContractError("snapshot_identity_incompatible")
    expected_product = _expected_product_fields(definition)
    if any(result["product"].get(key) != value for key, value in expected_product.items()):
        raise SolarSnapshotContractError("product_incompatible")

    file_identity = result["source_file_identity"]
    _, raster = PRODUCTS[definition.product_id]
    observed_unit = result["source_raster_metadata"].get("observed_unit_tag")
    if (
        file_identity.get("filename") != raster.filename
        or file_identity.get("size_bytes") != raster.raster_bytes
        or not isinstance(file_identity.get("sha256"), str)
        or not SHA256_RE.fullmatch(file_identity["sha256"])
        or not isinstance(file_identity.get("catalog_manifest_sha256"), str)
        or not SHA256_RE.fullmatch(file_identity["catalog_manifest_sha256"])
        or file_identity.get("verification") != "verified solar catalog bundle"
        or (observed_unit is not None and observed_unit != raster.expected_gdal_unit)
        or result["source_raster_metadata"].get("pixel_interpretation") != raster.pixel_interpretation
        or result["source_raster_metadata"].get("data_type") != raster.data_type
    ):
        raise SolarSnapshotContractError("provenance_incomplete")

    method_identity = _method_contract(result, result["algorithm_version"])
    _validate_area_contract(result)
    quality = result["quality"]
    counts = {
        "intersected": quality.get("intersected_unique_cell_count"),
        "candidate": quality.get("candidate_cell_count"),
        "valid": quality.get("valid_cell_count"),
        "nodata": quality.get("nodata_cell_count"),
    }
    if not all(_integer(value) for value in counts.values()):
        raise SolarSnapshotContractError("cell_counts_invalid")
    if counts["candidate"] < counts["intersected"] or counts["valid"] + counts["nodata"] != counts["intersected"]:
        raise SolarSnapshotContractError("cell_counts_incoherent")

    representation = result["representativeness"]
    expected_representation = "none" if counts["valid"] == 0 else ("single_cell" if counts["valid"] == 1 else "multiple_cells")
    if (
        representation.get("state") != expected_representation
        or representation.get("native_grid_resolution_degrees") != raster.pixel_size_degrees
    ):
        raise SolarSnapshotContractError("representativeness_incompatible")
    if counts["valid"] == 1 and not any("One native raster cell represents" in warning for warning in representation.get("warnings", [])):
        raise SolarSnapshotContractError("single_cell_warning_missing")

    stats = raw_result.get("statistics")
    if not isinstance(stats, dict):
        raise SolarSnapshotContractError("statistics_invalid")
    statistical_fields = (
        "weighted_mean", "minimum", "maximum", "population_weighted_variance",
        "population_weighted_standard_deviation",
    )
    if result["status"] == "no_data":
        if (
            counts["valid"] != 0
            or float(result["coverage"]["valid_surface_area_m2"]) > _area_tolerance(float(result["coverage"]["total_geometry_area_m2"]))
            or any(stats.get(key) is not None for key in statistical_fields)
        ):
            raise SolarSnapshotContractError("statistics_incoherent")
        value = None
        eligibility_state = "ineligible"
        eligibility_reason = "no_data"
    else:
        if counts["valid"] < 1 or not all(_finite_number(stats.get(key)) for key in statistical_fields):
            raise SolarSnapshotContractError("statistics_invalid")
        numeric = {key: float(stats[key]) for key in statistical_fields}
        mean = numeric["weighted_mean"]
        minimum = numeric["minimum"]
        maximum = numeric["maximum"]
        variance = numeric["population_weighted_variance"]
        deviation = numeric["population_weighted_standard_deviation"]
        value_tolerance = max(1e-12, abs(mean) * 1e-12, abs(minimum) * 1e-12, abs(maximum) * 1e-12)
        if (
            min(numeric.values()) < 0
            or minimum > maximum
            or mean < minimum - value_tolerance
            or mean > maximum + value_tolerance
            or not math.isclose(deviation * deviation, variance, rel_tol=1e-8, abs_tol=1e-12)
        ):
            raise SolarSnapshotContractError("statistics_incoherent")
        value = mean
        if result["status"] == "partial_data":
            total = float(result["coverage"]["total_geometry_area_m2"])
            valid = float(result["coverage"]["valid_surface_area_m2"])
            if abs(total - valid) <= _area_tolerance(total):
                raise SolarSnapshotContractError("partial_coverage_incoherent")
            eligibility_state = "informational"
            eligibility_reason = "partial_coverage"
        else:
            total = float(result["coverage"]["total_geometry_area_m2"])
            valid = float(result["coverage"]["valid_surface_area_m2"])
            if abs(total - valid) > _area_tolerance(total):
                raise SolarSnapshotContractError("available_coverage_incoherent")
            eligibility_state = "eligible"
            eligibility_reason = "single_cell_warning" if expected_representation == "single_cell" else None

    signature_body = _compatibility_body(definition, result, method_identity)
    signature = hashlib.sha256(solar_canonical_json_bytes(signature_body)).hexdigest()
    return result, {"body": signature_body, "sha256": signature}, value, eligibility_state, eligibility_reason


def _compatibility_body(
    definition: SolarObjectiveCriterionDefinition,
    result: dict[str, Any],
    method_identity: dict[str, Any],
) -> dict[str, Any]:
    product = result["product"]
    source_file = result["source_file_identity"]
    raster = result["source_raster_metadata"]
    return {
        "criterion_id": definition.id,
        "definition_version": definition.definition_version,
        "eligibility_policy_id": definition.eligibility_policy_id,
        "criterion_method": definition.method,
        "extraction_method": definition.extraction_method,
        "product_id": product["id"],
        "provider": product["provider"],
        "provider_product": definition.provider_product,
        "provider_version": product["provider_version"],
        "dataset_release": product["dataset_release"],
        "source": product["source"],
        "variable": product["variable"],
        "plane": product["plane"],
        "period": product["period"],
        "unit": product["unit"],
        "catalog_unit": product["catalog_unit"],
        "nodata_value": product["nodata_value"],
        "license": product["license"],
        "attribution": product["attribution"],
        "provenance_url": product["provenance_url"],
        "raster_crs": product["crs"],
        "resolution_degrees": product["resolution_degrees"],
        "pixel_interpretation": product["pixel_interpretation"],
        "source_raster_metadata": {
            "observed_unit_tag": raster["observed_unit_tag"],
            "expected_unit_tag": product["catalog_expected_geotiff_unit_tag"],
            "pixel_interpretation": raster["pixel_interpretation"],
            "data_type": raster["data_type"],
        },
        "source_filename": source_file["filename"],
        "source_size_bytes": source_file["size_bytes"],
        "source_raster_sha256": source_file["sha256"],
        "catalog_manifest_sha256": source_file["catalog_manifest_sha256"],
        "result_schema_version": result["schema_version"],
        "algorithm_version": result["algorithm_version"],
        "method": method_identity,
    }


def _snapshot_provenance(
    row: dict[str, Any],
    alternative: dict[str, Any],
    definition: SolarObjectiveCriterionDefinition,
    result: dict[str, Any],
    signature: dict[str, Any],
) -> dict[str, Any]:
    product = result["product"]
    file_identity = result["source_file_identity"]
    quality = result["quality"]
    coverage = result["coverage"]
    representation = result["representativeness"]
    return {
        "criterion_id": definition.id,
        "definition_version": definition.definition_version,
        "eligibility_policy_id": definition.eligibility_policy_id,
        "project_id": str(alternative["project_id"]),
        "geometry_id": str(alternative["geometry_id"]),
        "geometry_revision": row["current_geometry_revision"],
        "geometry_fingerprint": alternative["geometry_fingerprint"],
        "geometry_fingerprint_format": POSTGIS_GEOMETRY_FINGERPRINT_FORMAT,
        "solar_geometry_fingerprint": row["geometry_fingerprint"].strip(),
        "solar_geometry_fingerprint_format": SOLAR_GEOMETRY_FINGERPRINT_FORMAT,
        "solar_execution_fingerprint_format": row["execution_fingerprint_format"],
        "solar_execution_fingerprint": row["execution_fingerprint"].strip(),
        "solar_content_fingerprint_format": SOLAR_CONTENT_FINGERPRINT_FORMAT,
        "solar_content_fingerprint": row["content_fingerprint"].strip(),
        "solar_snapshot_id": str(row["solar_id"]),
        "persistence_schema_version": row["persistence_schema_version"],
        "calculated_at": _iso(row["calculated_at"]),
        "saved_at": _iso(row["saved_at"]),
        "product_id": product["id"],
        "provider": product["provider"],
        "provider_product": definition.provider_product,
        "provider_version": product["provider_version"],
        "dataset_release": product["dataset_release"],
        "source": product["source"],
        "variable": product["variable"],
        "plane": product["plane"],
        "period": product["period"],
        "unit": product["unit"],
        "raster_resolution_degrees": product["resolution_degrees"],
        "raster_crs": product["crs"],
        "pixel_interpretation": product["pixel_interpretation"],
        "source_filename": file_identity["filename"],
        "source_size_bytes": file_identity["size_bytes"],
        "source_raster_sha256": file_identity["sha256"],
        "catalog_manifest_sha256": file_identity["catalog_manifest_sha256"],
        "license": product["license"],
        "attribution": product["attribution"],
        "provenance_url": product["provenance_url"],
        "result_schema_version": result["schema_version"],
        "algorithm_version": result["algorithm_version"],
        "method": result["method"],
        "criterion_method": definition.method,
        "extraction_method": definition.extraction_method,
        "compatibility_identity": signature["body"],
        "compatibility_sha256": signature["sha256"],
        "data_status": result["status"],
        "source_availability": "not_rechecked",
        "coverage": coverage,
        "quality": quality,
        "representativeness": representation,
        "warnings": result["warnings"],
    }


def _content_fingerprint(row: dict[str, Any]) -> str:
    identity = {
        "persistence_schema_version": row["persistence_schema_version"],
        "geometry_id": str(row["geometry_id"]),
        "geometry_revision": row["geometry_revision"],
        "geometry_crs": row["geometry_crs"],
        "geometry_fingerprint": row["geometry_fingerprint"].strip(),
        "product_id": row["product_id"],
        "execution_fingerprint_format": row["execution_fingerprint_format"],
        "execution_fingerprint": row["execution_fingerprint"].strip(),
    }
    return hashlib.sha256(solar_canonical_json_bytes(identity)).hexdigest()


def _snapshot_cell(
    row: dict[str, Any],
    alternative: dict[str, Any],
    definition: SolarObjectiveCriterionDefinition,
) -> dict[str, Any]:
    if row["persistence_schema_version"] != PERSISTENCE_SCHEMA_VERSION:
        raise SolarSnapshotContractError("persistence_schema_unsupported")
    if row["geometry_crs"] != "EPSG:4326" or row["execution_fingerprint_format"] != SOLAR_EXECUTION_FINGERPRINT_FORMAT:
        raise SolarSnapshotContractError("snapshot_identity_incompatible")
    if row["geometry_revision"] != row["current_geometry_revision"]:
        raise SolarSnapshotContractError("stale_geometry_revision")
    if row["product_id"] != definition.product_id:
        raise SolarSnapshotContractError("product_incompatible")
    alternative_solar_fp = alternative.get("solar_geometry_fingerprint")
    if not isinstance(alternative_solar_fp, str) or not SHA256_RE.fullmatch(alternative_solar_fp):
        raise SolarSnapshotContractError("geometry_fingerprint_incompatible")
    try:
        geometry_snapshot = _decode_json(row["geometry_snapshot"])
        if not isinstance(geometry_snapshot, dict):
            raise ValueError("snapshot geometry is not an object")
        stored_geometry_fp = str(row["geometry_fingerprint"]).strip()
        if not SHA256_RE.fullmatch(stored_geometry_fp):
            raise ValueError("invalid snapshot geometry fingerprint")
        snapshot_fp = solar_geometry_fingerprint(geometry_snapshot)
    except (ValueError, TypeError, RecursionError, json.JSONDecodeError) as error:
        raise SolarSnapshotContractError("geometry_fingerprint_incompatible") from error
    if (
        not hmac.compare_digest(stored_geometry_fp, snapshot_fp)
        or not hmac.compare_digest(stored_geometry_fp, alternative_solar_fp)
    ):
        raise SolarSnapshotContractError("geometry_fingerprint_incompatible")

    if not SHA256_RE.fullmatch(str(row["execution_fingerprint"]).strip()) or not SHA256_RE.fullmatch(str(row["content_fingerprint"]).strip()):
        raise SolarSnapshotContractError("fingerprint_incomplete")
    if not hmac.compare_digest(_content_fingerprint(row), str(row["content_fingerprint"]).strip()):
        raise SolarSnapshotContractError("content_fingerprint_incompatible")
    try:
        result, signature, reference_value, individual_state, reason = _validate_result_semantics(
            row, definition, row["result_payload"]
        )
        recalculated_execution_fp = solar_execution_fingerprint(geometry_snapshot, definition.product_id, result)
    except SolarSnapshotContractError:
        raise
    except (ValueError, TypeError, RecursionError, json.JSONDecodeError) as error:
        raise SolarSnapshotContractError("execution_fingerprint_incompatible") from error
    if not hmac.compare_digest(recalculated_execution_fp, str(row["execution_fingerprint"]).strip()):
        raise SolarSnapshotContractError("execution_fingerprint_incompatible")

    if individual_state == "eligible":
        status_value = "available"
    elif result["status"] == "partial_data":
        status_value = "partial_data"
    elif result["status"] == "no_data":
        status_value = "insufficient_data"
    else:
        status_value = "incompatible"
    provenance = _snapshot_provenance(row, alternative, definition, result, signature)
    return {
        "criterion_id": definition.id,
        "definition_version": definition.definition_version,
        "eligibility_policy_id": definition.eligibility_policy_id,
        "value": reference_value,
        "reference_value": reference_value,
        "evaluation_value": None,
        "unit": definition.unit,
        "status": status_value,
        "data_status": result["status"],
        "individual_eligibility": {"state": individual_state, "reason": reason},
        "evaluation_eligible": False,
        "evaluation_reason": "comparison_not_resolved",
        "compatibility": {"state": "not_assessed", "sha256": signature["sha256"]},
        "quality": {
            "coverage": result["coverage"],
            "counts": result["quality"],
            "representativeness": result["representativeness"],
            "warnings": result["warnings"],
        },
        "provenance": provenance,
        "_compatibility_sha256": signature["sha256"],
        "_individual_state": individual_state,
    }


def _unavailable_cell(
    definition: SolarObjectiveCriterionDefinition,
    *,
    alternative: dict[str, Any],
    status_value: str,
    reason: str,
    stale_product_id: str | None = None,
) -> dict[str, Any]:
    return {
        "criterion_id": definition.id,
        "definition_version": definition.definition_version,
        "eligibility_policy_id": definition.eligibility_policy_id,
        "value": None,
        "reference_value": None,
        "evaluation_value": None,
        "unit": definition.unit,
        "status": status_value,
        "data_status": None,
        "individual_eligibility": {"state": "ineligible", "reason": reason},
        "evaluation_eligible": False,
        "evaluation_reason": reason,
        "compatibility": {"state": "not_assessed", "sha256": None},
        "quality": None,
        "provenance": {
            "criterion_id": definition.id,
            "definition_version": definition.definition_version,
            "eligibility_policy_id": definition.eligibility_policy_id,
            "project_id": str(alternative["project_id"]),
            "geometry_id": str(alternative["geometry_id"]),
            "requested_geometry_revision": alternative["geometry_revision"],
            "current_geometry_revision": alternative["current_geometry_revision"],
            "geometry_fingerprint": alternative.get("geometry_fingerprint"),
            "geometry_fingerprint_format": POSTGIS_GEOMETRY_FINGERPRINT_FORMAT,
            "solar_geometry_fingerprint": alternative.get("solar_geometry_fingerprint"),
            "solar_geometry_fingerprint_format": SOLAR_GEOMETRY_FINGERPRINT_FORMAT,
            "incompatible_snapshot_product_id": stale_product_id,
        },
    }


def _resolve_comparability(cells_by_alternative: list[dict[str, Any]]) -> dict[str, Any]:
    signatures = [cell.get("_compatibility_sha256") for cell in cells_by_alternative]
    present = [signature for signature in signatures if isinstance(signature, str)]
    different = len(set(present)) > 1
    if different:
        state = "incompatible"
        reason = "compatibility_identity_mismatch"
    elif len(present) != len(cells_by_alternative):
        state = "incomplete"
        reason = "alternative_snapshot_unavailable"
    else:
        state = "compatible"
        reason = None
    all_individually_eligible = all(cell.get("_individual_state") == "eligible" for cell in cells_by_alternative)
    evaluation_eligible = state == "compatible" and all_individually_eligible
    if state == "compatible" and not all_individually_eligible:
        reason = "alternative_not_individually_eligible"
    for cell in cells_by_alternative:
        signature = cell.pop("_compatibility_sha256", None)
        cell.pop("_individual_state", None)
        cell["compatibility"] = {"state": state, "sha256": signature, "reason": reason}
        cell["evaluation_eligible"] = evaluation_eligible and cell["individual_eligibility"]["state"] == "eligible"
        cell["evaluation_reason"] = None if cell["evaluation_eligible"] else reason or cell["individual_eligibility"].get("reason")
        cell["evaluation_value"] = cell["value"] if cell["evaluation_eligible"] else None
    return {
        "state": state,
        "reason": reason,
        "evaluation_eligible": evaluation_eligible,
        "compatibility_sha256": present[0] if state == "compatible" and present else None,
        "alternative_count": len(cells_by_alternative),
        "snapshot_count": len(present),
    }


def _validate_selection(
    alternatives: Sequence[SolarObjectiveAlternative], criterion_ids: Sequence[str]
) -> list[SolarObjectiveCriterionDefinition]:
    if not alternatives or len(alternatives) > MAX_ALTERNATIVES:
        raise HTTPException(status_code=422, detail="Solar objective selection must contain between 1 and 200 alternatives.")
    if not criterion_ids or len(criterion_ids) > MAX_CRITERIA:
        raise HTTPException(status_code=422, detail="Solar objective selection must contain between 1 and 100 criteria.")
    if any(
        not isinstance(item, SolarObjectiveAlternative)
        or not isinstance(item.project_id, UUID)
        or not isinstance(item.geometry_id, UUID)
        or isinstance(item.geometry_revision, bool)
        or not isinstance(item.geometry_revision, int)
        or item.geometry_revision < 1
        for item in alternatives
    ):
        raise HTTPException(status_code=422, detail="Solar objective geometry revisions must be positive.")
    if any(not isinstance(criterion_id, str) for criterion_id in criterion_ids):
        raise HTTPException(status_code=422, detail="Solar objective criterion IDs must be strings.")
    if len({item.geometry_id for item in alternatives}) != len(alternatives):
        raise HTTPException(status_code=422, detail="Solar objective alternatives must have unique geometry IDs.")
    if len(set(criterion_ids)) != len(criterion_ids):
        raise HTTPException(status_code=422, detail="Solar objective criterion IDs must be unique.")
    if len(alternatives) * len(criterion_ids) > MAX_MATRIX_CELLS:
        raise HTTPException(status_code=413, detail="The solar objective matrix exceeds the supported cell limit.")
    unknown = sorted(set(criterion_ids) - SOLAR_OBJECTIVE_CRITERIA_BY_ID.keys())
    if unknown:
        raise HTTPException(status_code=422, detail="Unknown internal solar objective criterion.")
    return [SOLAR_OBJECTIVE_CRITERIA_BY_ID[criterion_id] for criterion_id in criterion_ids]


async def resolve_solar_objective_criteria(
    connection: AsyncConnection,
    principal: Principal,
    alternatives: Sequence[SolarObjectiveAlternative],
    criterion_ids: Sequence[str],
) -> dict[str, Any]:
    """Resolve selected solar criteria from current, authorized persisted snapshots.

    One bounded SQL statement reads project ownership, current geometry state,
    the latest current-revision snapshots for the requested products and
    whether older-revision snapshots exist. It never consults raster
    availability or runs GDAL/GEOS.
    """
    definitions = _validate_selection(alternatives, criterion_ids)
    expected_project_ids = [item.project_id for item in alternatives]
    expected_geometry_ids = [item.geometry_id for item in alternatives]
    expected_revisions = [item.geometry_revision for item in alternatives]
    selected_product_ids = list(dict.fromkeys(item.product_id for item in definitions))
    cursor = await connection.execute(
        "WITH selected AS ("
        " SELECT * FROM unnest(%s::uuid[], %s::uuid[], %s::integer[]) "
        " AS s(project_id, geometry_id, expected_revision)"
        "), solar_products AS (SELECT unnest(%s::text[]) AS product_id), authorized AS ("
        " SELECT s.project_id AS requested_project_id, s.geometry_id AS requested_geometry_id, "
        " s.expected_revision, p.owner_user_id, g.geometry_revision AS current_geometry_revision, "
        " public.ST_GeometryType(g.geometry) AS geometry_type, "
        " public.ST_AsGeoJSON(g.geometry, 17, 0) AS geometry_geojson, "
        " public.ST_AsEWKB(g.geometry) AS geometry_ewkb "
        " FROM selected s JOIN gis.projects p ON p.id = s.project_id "
        " JOIN gis.geometries g ON g.id = s.geometry_id AND g.project_id = s.project_id "
        " WHERE p.owner_user_id = %s OR (p.owner_user_id IS NULL AND %s = 'admin')"
        ") SELECT g.requested_project_id AS project_id, g.requested_geometry_id AS geometry_id, "
        " g.expected_revision, g.owner_user_id, g.current_geometry_revision, g.geometry_type, "
        " g.geometry_geojson, g.geometry_ewkb, sp.product_id AS requested_product_id, "
        " (SELECT other.product_id FROM gis.geometry_solar_analyses other "
        " WHERE other.geometry_id = g.requested_geometry_id "
        " AND other.geometry_revision = g.current_geometry_revision "
        " AND other.product_id <> sp.product_id ORDER BY other.product_id LIMIT 1) AS other_current_product_id, "
        " EXISTS (SELECT 1 FROM gis.geometry_solar_analyses old "
        " WHERE old.geometry_id = g.requested_geometry_id AND old.product_id = sp.product_id "
        " AND old.geometry_revision <> g.current_geometry_revision) AS has_stale_snapshot, "
        " a.id AS solar_id, a.geometry_id AS solar_geometry_id, a.geometry_revision AS solar_geometry_revision, "
        " a.product_id, a.source, a.plane, a.period, a.unit, a.persistence_schema_version, "
        " a.result_schema_version, a.algorithm_version, a.data_status, a.result_payload, "
        " a.geometry_crs, a.geometry_snapshot, a.geometry_fingerprint, "
        " a.execution_fingerprint_format, a.execution_fingerprint, a.content_fingerprint, "
        " a.calculated_at, a.saved_at "
        " FROM authorized g CROSS JOIN solar_products sp "
        " LEFT JOIN LATERAL ("
        " SELECT saved.* FROM gis.geometry_solar_analyses saved "
        " WHERE saved.geometry_id = g.requested_geometry_id "
        " AND saved.geometry_revision = g.current_geometry_revision "
        " AND saved.product_id = sp.product_id "
        " ORDER BY saved.calculated_at DESC, saved.saved_at DESC, saved.id DESC LIMIT 1"
        ") a ON TRUE "
        " ORDER BY g.requested_project_id, g.requested_geometry_id, sp.product_id",
        (
            expected_project_ids,
            expected_geometry_ids,
            expected_revisions,
            selected_product_ids,
            principal.user_id,
            principal.role,
        ),
    )
    rows = await cursor.fetchall()
    expected_rows = len(alternatives) * len(selected_product_ids)
    if len(rows) != expected_rows or any(not can_access_owned_resource(row["owner_user_id"], principal) for row in rows):
        # This intentionally hides whether an inaccessible project or geometry exists.
        raise HTTPException(status_code=404, detail="A selected solar objective resource is not available.")

    alternatives_by_id: dict[UUID, dict[str, Any]] = {}
    snapshots_by_geometry: dict[UUID, dict[str, dict[str, Any]]] = {}
    other_current_products_by_geometry: dict[UUID, set[str]] = {}
    stale_by_geometry: dict[UUID, set[str]] = {}
    bytes_total = 0
    for row in rows:
        geometry_id = row["geometry_id"]
        if geometry_id not in alternatives_by_id:
            geometry = _decode_json(row["geometry_geojson"])
            if not isinstance(geometry, dict):
                raise HTTPException(status_code=409, detail="A selected solar objective geometry is invalid.")
            encoded = terrain_canonical_json_bytes(geometry)
            bytes_total += len(encoded)
            if len(encoded) > MAX_GEOMETRY_BYTES or bytes_total > MAX_SNAPSHOT_BYTES:
                raise HTTPException(status_code=413, detail="The solar objective geometry snapshots exceed the supported size limit.")
            geometry_type = geometry.get("type")
            topographic_fp = geometry_sha256(bytes(row["geometry_ewkb"]))
            try:
                solar_fp = solar_geometry_fingerprint(geometry) if geometry_type in {"Polygon", "MultiPolygon"} else None
            except (ValueError, TypeError, RecursionError):
                solar_fp = None
            requested_alt = next(item for item in alternatives if item.geometry_id == geometry_id)
            alternatives_by_id[geometry_id] = {
                "project_id": row["project_id"],
                "geometry_id": geometry_id,
                "geometry_revision": requested_alt.geometry_revision,
                "current_geometry_revision": row["current_geometry_revision"],
                "geometry_type": geometry_type,
                "geometry_fingerprint": topographic_fp,
                "solar_geometry_fingerprint": solar_fp,
            }
            snapshots_by_geometry[geometry_id] = {}
            other_current_products_by_geometry[geometry_id] = set()
            stale_by_geometry[geometry_id] = set()
        product_id = row["requested_product_id"]
        if row["other_current_product_id"] is not None:
            other_current_products_by_geometry[geometry_id].add(row["other_current_product_id"])
        if row["has_stale_snapshot"]:
            stale_by_geometry[geometry_id].add(product_id)
        if row["solar_id"] is not None:
            candidate = dict(row)
            candidate["geometry_id"] = row["solar_geometry_id"]
            candidate["geometry_revision"] = row["solar_geometry_revision"]
            snapshots_by_geometry[geometry_id][product_id] = candidate

    output_alternatives: dict[UUID, dict[str, Any]] = {}
    cells_by_criterion: dict[str, list[dict[str, Any]]] = {item.id: [] for item in definitions}
    for selected in alternatives:
        alternative = alternatives_by_id[selected.geometry_id]
        alternative_output = {
            "project_id": str(selected.project_id),
            "geometry_id": str(selected.geometry_id),
            "geometry_revision": selected.geometry_revision,
            "current_geometry_revision": alternative["current_geometry_revision"],
            "geometry_type": alternative["geometry_type"],
            "geometry_fingerprint": alternative["geometry_fingerprint"],
            "solar_geometry_fingerprint": alternative["solar_geometry_fingerprint"],
            "cells": [],
        }
        for definition in definitions:
            if selected.geometry_revision != alternative["current_geometry_revision"]:
                cell = _unavailable_cell(
                    definition, alternative=alternative, status_value="incompatible", reason="stale_geometry_revision"
                )
            elif alternative["geometry_type"] not in definition.geometry_types or alternative["solar_geometry_fingerprint"] is None:
                cell = _unavailable_cell(
                    definition, alternative=alternative, status_value="incompatible", reason="geometry_incompatible"
                )
            else:
                candidate = snapshots_by_geometry[selected.geometry_id].get(definition.product_id)
                if candidate is None:
                    other_products = [
                        product_id for product_id in snapshots_by_geometry[selected.geometry_id]
                        if product_id != definition.product_id
                    ]
                    other_products.extend(
                        product_id for product_id in other_current_products_by_geometry[selected.geometry_id]
                        if product_id != definition.product_id and product_id not in other_products
                    )
                    if definition.product_id in stale_by_geometry[selected.geometry_id]:
                        reason, status_value = "stale_snapshot_revision", "incompatible"
                        stale_product_id = definition.product_id
                    elif other_products:
                        reason, status_value = "product_incompatible", "incompatible"
                        stale_product_id = other_products[0]
                    else:
                        reason, status_value = "snapshot_missing", "pending"
                        stale_product_id = None
                    cell = _unavailable_cell(
                        definition,
                        alternative=alternative,
                        status_value=status_value,
                        reason=reason,
                        stale_product_id=stale_product_id,
                    )
                else:
                    candidate["current_geometry_revision"] = alternative["current_geometry_revision"]
                    try:
                        cell = _snapshot_cell(candidate, alternative, definition)
                    except SolarSnapshotContractError as error:
                        cell = _unavailable_cell(
                            definition,
                            alternative=alternative,
                            status_value="incompatible",
                            reason=error.reason,
                        )
            alternative_output["cells"].append(cell)
            cells_by_criterion[definition.id].append(cell)
        output_alternatives[selected.geometry_id] = alternative_output

    comparisons: dict[str, dict[str, Any]] = {}
    for definition in definitions:
        comparisons[definition.id] = _resolve_comparability(cells_by_criterion[definition.id])
    resolved = {
        "schema_version": SOLAR_OBJECTIVE_SCHEMA_VERSION,
        "catalog_version": SOLAR_OBJECTIVE_CATALOG_VERSION,
        "eligibility_policy_id": SOLAR_OBJECTIVE_ELIGIBILITY_POLICY_ID,
        "criteria": [item.as_dict() for item in definitions],
        "alternatives": [output_alternatives[item.geometry_id] for item in alternatives],
        "compatibility": comparisons,
    }
    _assert_response_size(resolved, MAX_RESPONSE_BYTES)
    return resolved
