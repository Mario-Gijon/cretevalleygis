"""Sign requests to the disposable API without disabling the real GIS session gate."""

import os
from datetime import datetime, timedelta, timezone

import jwt


def fixture_headers(*, subject: str | None = None, session_id: str | None = None, auth_version: int | None = None) -> dict[str, str]:
    secret = os.environ.get("API_TEST_JWT_SECRET")
    origin = os.environ.get("API_TEST_ORIGIN")
    if not secret or not origin:
        raise ValueError("Set API_TEST_JWT_SECRET and API_TEST_ORIGIN for the disposable GIS API.")
    subject = subject or os.environ.get("API_TEST_USER_ID", "a" * 24)
    session_id = session_id or os.environ.get("API_TEST_SESSION_ID", "c" * 24)
    auth_version = int(os.environ.get("API_TEST_AUTH_VERSION", "0")) if auth_version is None else auth_version
    expiration = datetime.now(timezone.utc) + timedelta(minutes=5)
    token = jwt.encode({
        "uid": subject,
        "role": "user",
        "sid": session_id,
        "av": auth_version,
        "exp": expiration,
    }, secret, algorithm="HS256")
    return {"Origin": origin, "Cookie": f"dssAccessToken={token}"}
