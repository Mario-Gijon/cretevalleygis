"""Controlled persistence race checks that do not depend on scheduler sleeps."""

from __future__ import annotations

import asyncio
from threading import Event
from uuid import UUID, uuid4
import unittest
from unittest.mock import patch

from fastapi import HTTPException, Response

from app.auth import Principal
from app.solar_analysis_persistence import SaveSolarAnalysisRequest, list_solar_analyses, save_solar_analysis
from app.solar_zonal_api import (
    SolarCalculationBusy,
    SolarZonalStatisticsRequest,
    SolarZonalStatisticsResponse,
    calculate_solar_result,
    calculate_solar_zonal_statistics_endpoint,
)
from app.solar_zonal_fingerprints import geometry_fingerprint


GEOMETRY = {
    "type": "Polygon",
    "coordinates": [[[24.0, 35.0], [24.01, 35.0], [24.01, 35.01], [24.0, 35.01], [24.0, 35.0]]],
}
PRODUCT_ID = "pvgis6.annual_irradiation.sarah3.horizontal.2014-2024"
FINGERPRINT = "a" * 64


def solar_result() -> dict:
    return {
        "schema_version": "1.0",
        "algorithm_version": "1.0.1",
        "status": "available",
        "product": {
            "id": PRODUCT_ID,
            "source": "SARAH3",
            "plane": "horizontal",
            "period": "2014-2024",
            "unit": "kWh/m²",
            "resolution_degrees": 0.05,
        },
    }


class Cursor:
    def __init__(self, row):
        self.row = row

    async def fetchone(self):
        return self.row


class Transaction:
    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return False


class ControlledConnection:
    def __init__(self, geometry=GEOMETRY, revision=1, owner="a" * 24):
        self.project_id = uuid4()
        self.geometry_id = uuid4()
        self.owner = owner
        self.geometry = geometry
        self.revision = revision
        self.insert_count = 0

    def transaction(self):
        return Transaction()

    async def execute(self, query, params=None):
        if "FROM gis.projects AS p JOIN gis.geometries AS g" in query:
            if self.geometry is None:
                return Cursor(None)
            return Cursor({
                "project_id": self.project_id,
                "owner_user_id": self.owner,
                "geometry_id": self.geometry_id,
                "name": "Controlled test surface",
                "geometry_revision": self.revision,
                "geometry_geojson": self.geometry,
            })
        if query.startswith("INSERT INTO gis.geometry_solar_analyses"):
            self.insert_count += 1
            return Cursor({"id": uuid4()})
        raise AssertionError(f"Unexpected SQL in controlled persistence test: {query[:90]}")


class DummySolarResponse:
    def __init__(self, value):
        self.value = value

    def model_dump(self, mode="python"):
        return self.value


class SolarAnalysisPersistenceRaceTests(unittest.IsolatedAsyncioTestCase):
    async def _save_during_calculation(self, *, delete: bool) -> None:
        connection = ControlledConnection()
        entered = Event()
        release = Event()

        def held_calculation(geometry, product_id):
            entered.set()
            if not release.wait(5):
                raise AssertionError("the test did not release its controlled calculation")
            return solar_result(), geometry_fingerprint(geometry), FINGERPRINT

        payload = SaveSolarAnalysisRequest(
            geometry_revision=1,
            product_id=PRODUCT_ID,
            execution_fingerprint=FINGERPRINT,
        )
        with patch("app.solar_analysis_persistence.calculate_solar_result", held_calculation):
            operation = asyncio.create_task(save_solar_analysis(
                connection.project_id,
                connection.geometry_id,
                payload,
                Response(),
                connection,
                Principal(user_id="a" * 24, role="user"),
            ))
            self.assertTrue(await asyncio.to_thread(entered.wait, 5), "save reached the calculation window")
            if delete:
                connection.geometry = None
            else:
                connection.geometry = {
                    "type": "Polygon",
                    "coordinates": [[[24.1, 35.0], [24.11, 35.0], [24.11, 35.01], [24.1, 35.01], [24.1, 35.0]]],
                }
                connection.revision = 2
            release.set()
            with self.assertRaises(HTTPException) as raised:
                await operation
        self.assertEqual(raised.exception.status_code, 404 if delete else 412)
        self.assertEqual(connection.insert_count, 0, "stale or deleted geometry is never inserted")

    async def test_edit_after_initial_read_is_rejected_before_insert(self):
        await self._save_during_calculation(delete=False)

    async def test_delete_after_initial_read_is_rejected_before_insert(self):
        await self._save_during_calculation(delete=True)

    async def test_second_authenticated_user_cannot_read_owner_snapshot(self):
        connection = ControlledConnection(owner="a" * 24)
        with self.assertRaises(HTTPException) as raised:
            await list_solar_analyses(
                connection.project_id,
                connection.geometry_id,
                Response(),
                connection=connection,
                principal=Principal(user_id="b" * 24, role="user"),
            )
        self.assertEqual(raised.exception.status_code, 404)

    async def test_temporal_and_persistent_endpoints_share_the_solar_lock(self):
        connection = ControlledConnection()
        entered = Event()
        release = Event()

        def held_engine(geometry, product_id):
            entered.set()
            if not release.wait(5):
                raise AssertionError("the test did not release its controlled engine call")
            return solar_result()

        def fake_validate(value):
            return DummySolarResponse(value)

        principal = Principal(user_id="a" * 24, role="user")
        request = SolarZonalStatisticsRequest(geometry=GEOMETRY, product_id=PRODUCT_ID)
        temporal_response = Response()
        with patch("app.solar_zonal_api.calculate_solar_zonal_statistics", held_engine), patch.object(
            SolarZonalStatisticsResponse, "model_validate", side_effect=fake_validate,
        ):
            temporal = asyncio.create_task(asyncio.to_thread(
                calculate_solar_zonal_statistics_endpoint, request, temporal_response, principal,
            ))
            self.assertTrue(await asyncio.to_thread(entered.wait, 5), "temporal endpoint holds the shared calculation slot")
            payload = SaveSolarAnalysisRequest(
                geometry_revision=1,
                product_id=PRODUCT_ID,
                execution_fingerprint=FINGERPRINT,
            )
            with self.assertRaises(HTTPException) as raised:
                await save_solar_analysis(
                    connection.project_id,
                    connection.geometry_id,
                    payload,
                    Response(),
                    connection,
                    principal,
                )
            self.assertEqual(raised.exception.status_code, 503)
            release.set()
            await temporal
        self.assertEqual(connection.insert_count, 0)

    def test_shared_lock_is_released_when_engine_raises(self):
        from app import solar_zonal_api

        with patch.object(SolarZonalStatisticsResponse, "model_validate", side_effect=lambda value: DummySolarResponse(value)), patch.object(
            solar_zonal_api, "calculate_solar_zonal_statistics", side_effect=[RuntimeError("private engine detail"), solar_result()],
        ):
            with self.assertRaises(RuntimeError):
                calculate_solar_result(GEOMETRY, PRODUCT_ID)
            result, geometry_hash, execution_hash = calculate_solar_result(GEOMETRY, PRODUCT_ID)
        self.assertEqual(result, solar_result())
        self.assertEqual(geometry_hash, geometry_fingerprint(GEOMETRY))
        self.assertEqual(len(execution_hash), 64)


if __name__ == "__main__":
    unittest.main()
