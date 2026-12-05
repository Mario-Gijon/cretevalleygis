"""Canonical content identities for exact solar executions and stored geometry."""

from __future__ import annotations

import hashlib
import json
import math
from typing import Any

from app.geojson_validation import validate_geojson_geometry


FINGERPRINT_FORMAT = "solar-execution-v1"


def canonical_json_bytes(value: Any) -> bytes:
    """Serialize JSON objects with sorted keys and no insignificant whitespace."""
    return json.dumps(
        value,
        ensure_ascii=False,
        sort_keys=True,
        separators=(",", ":"),
        allow_nan=False,
    ).encode("utf-8")


def _coordinate_bits(value: int | float) -> str:
    """Represent a coordinate as exact binary64 hex; normalize signed zero."""
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("coordinates must be finite")
    if number == 0.0:
        number = 0.0
    return number.hex()


def canonical_geometry(geometry: dict[str, Any]) -> dict[str, Any]:
    """Preserve polygon/ring/component order while normalizing coordinate numbers.

    GeoJSON integer and float spellings that decode to the same binary64 value
    receive the same identity. Ring and component ordering remains significant;
    no spatial normalization or approximate coordinate comparison is performed.
    """
    validated = validate_geojson_geometry(geometry)
    if validated["type"] not in {"Polygon", "MultiPolygon"}:
        raise ValueError("solar geometry fingerprints require Polygon or MultiPolygon")

    def transform(value: Any) -> Any:
        if isinstance(value, list):
            return [transform(item) for item in value]
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise ValueError("geometry coordinates must be numbers")
        return _coordinate_bits(value)

    return {"type": validated["type"], "coordinates": transform(validated["coordinates"])}


def geometry_fingerprint(geometry: dict[str, Any]) -> str:
    """SHA-256 of exact canonical geometry structure and coordinate bits."""
    return hashlib.sha256(canonical_json_bytes(canonical_geometry(geometry))).hexdigest()


def solar_execution_fingerprint(
    geometry: dict[str, Any],
    product_id: str,
    result: dict[str, Any],
) -> str:
    """Fingerprint geometry, product, contract/algorithm, statistics and provenance.

    Calculation and save timestamps are intentionally absent. The full result
    contains the source-file and manifest SHA-256 identities, method, coverage,
    representativeness, warnings and all unrounded statistics.
    """
    if result.get("schema_version") != "1.0" or not isinstance(result.get("algorithm_version"), str):
        raise ValueError("unsupported solar result contract")
    if not isinstance(product_id, str) or result.get("product", {}).get("id") != product_id:
        raise ValueError("solar result product identity does not match the request")
    payload = {
        "fingerprint_format": FINGERPRINT_FORMAT,
        "geometry_fingerprint": geometry_fingerprint(geometry),
        "product_id": product_id,
        "schema_version": result["schema_version"],
        "algorithm_version": result["algorithm_version"],
        "result": result,
    }
    return hashlib.sha256(canonical_json_bytes(payload)).hexdigest()
