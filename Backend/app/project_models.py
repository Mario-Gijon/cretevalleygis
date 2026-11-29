"""Pydantic request and response models for persistent GIS projects."""

from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.geojson_validation import GeoJSONValidationError, validate_geojson_geometry


class StrictInput(BaseModel):
    model_config = ConfigDict(extra="forbid")


class ProjectCreate(StrictInput):
    name: str = Field(min_length=1, max_length=120)
    description: str | None = Field(default=None, max_length=2000)

    @field_validator("name")
    @classmethod
    def name_must_contain_non_whitespace(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("name must contain a non-whitespace character")
        return value


class ProjectPatch(StrictInput):
    name: str | None = Field(default=None, max_length=120)
    description: str | None = Field(default=None, max_length=2000)

    @field_validator("name")
    @classmethod
    def name_must_contain_non_whitespace(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("name must contain a non-whitespace character")
        return value

    @model_validator(mode="after")
    def require_an_editable_field(self) -> ProjectPatch:
        if not self.model_fields_set:
            raise ValueError("PATCH must specify name, description, or both")
        if "name" in self.model_fields_set and self.name is None:
            raise ValueError("name may not be null")
        return self


class ProjectOut(BaseModel):
    id: UUID
    name: str
    description: str | None
    created_at: datetime
    updated_at: datetime
    geometry_count: int
    version: str


class ProjectPage(BaseModel):
    items: list[ProjectOut]
    limit: int
    offset: int
    has_more: bool
    next_offset: int | None


class GeometryCreate(StrictInput):
    name: str = Field(min_length=1, max_length=120)
    geometry: dict[str, Any]

    @field_validator("name")
    @classmethod
    def name_must_contain_non_whitespace(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("name must contain a non-whitespace character")
        return value

    @field_validator("geometry")
    @classmethod
    def validate_geometry(cls, value: dict[str, Any]) -> dict[str, Any]:
        try:
            return validate_geojson_geometry(value)
        except GeoJSONValidationError as error:
            raise ValueError(str(error)) from error


class GeometryPatch(StrictInput):
    name: str | None = Field(default=None, max_length=120)
    geometry: dict[str, Any] | None = None

    @field_validator("name")
    @classmethod
    def name_must_contain_non_whitespace(cls, value: str | None) -> str | None:
        if value is not None and not value.strip():
            raise ValueError("name must contain a non-whitespace character")
        return value

    @field_validator("geometry")
    @classmethod
    def validate_geometry(cls, value: dict[str, Any] | None) -> dict[str, Any] | None:
        if value is None:
            return value
        try:
            return validate_geojson_geometry(value)
        except GeoJSONValidationError as error:
            raise ValueError(str(error)) from error

    @model_validator(mode="after")
    def require_an_editable_field(self) -> GeometryPatch:
        if not self.model_fields_set:
            raise ValueError("PATCH must specify name, geometry, or both")
        if any(getattr(self, field) is None for field in self.model_fields_set):
            raise ValueError("PATCH fields may not be null")
        return self


class GeometryOut(BaseModel):
    id: UUID
    project_id: UUID
    name: str
    geometry: dict[str, Any]
    geometry_revision: int
    created_at: datetime
    updated_at: datetime
    version: str


class GeometryPage(BaseModel):
    items: list[GeometryOut]
    limit: int
    offset: int
    has_more: bool
    next_offset: int | None
