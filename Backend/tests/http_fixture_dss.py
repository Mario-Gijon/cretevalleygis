"""Loopback-only DSS identity stub for disposable GIS HTTP API tests.

This verifies the real GIS session gate with a temporary identity provider. It
must not be used by the normal Compose stack or against non-test databases.
"""

from __future__ import annotations

from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import re
from urllib.parse import parse_qs, unquote, urlsplit


def main() -> None:
    token = os.environ.get("API_TEST_SERVICE_TOKEN", "")
    user_id = os.environ.get("API_TEST_USER_ID", "a" * 24)
    session_id = os.environ.get("API_TEST_SESSION_ID", "c" * 24)
    auth_version = os.environ.get("API_TEST_AUTH_VERSION", "0")
    port = int(os.environ.get("API_TEST_DSS_PORT", "7202"))
    if len(token) < 24 or not re.fullmatch(r"[a-f0-9]{24}", user_id) or not re.fullmatch(r"[a-f0-9]{24}", session_id):
        raise SystemExit("Use test-only service token, 24-character user ID, and session ID environment values.")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            if self.headers.get("X-GIS-Service-Token", "") != token:
                self._respond(401, {"success": False})
                return
            parsed = urlsplit(self.path)
            parts = [unquote(part) for part in parsed.path.split("/") if part]
            if parts == ["api", "auth", "gis", "users", user_id]:
                self._respond(200, {"success": True, "data": {"userId": user_id, "role": "user"}})
                return
            query = parse_qs(parsed.query)
            if (
                parts == ["api", "auth", "gis", "sessions", session_id]
                and query.get("userId") == [user_id]
                and query.get("authVersion") == [auth_version]
            ):
                self._respond(200, {"success": True, "data": {
                    "userId": user_id,
                    "sessionId": session_id,
                    "authVersion": int(auth_version),
                    "role": "user",
                }})
                return
            self._respond(404, {"success": False})

        def _respond(self, status: int, payload: dict) -> None:
            body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, _format: str, *_args: object) -> None:
            return

    server = HTTPServer(("127.0.0.1", port), Handler)
    print(f"Disposable GIS auth fixture listening on 127.0.0.1:{port}.", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
