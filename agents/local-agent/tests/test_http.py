import http.server
import json
import threading

import pytest

from atlas_local_agent.backend import HttpBackendClient, VerifyConsentRequest
from atlas_local_agent.errors import AgentError
from atlas_local_agent.http_utils import (
    parse_json_strict,
    to_compact_json,
    validate_allowed_origin,
    validate_loopback_host_header,
)


def test_host_validation_blocks_dns_rebinding() -> None:
    validate_loopback_host_header("127.0.0.1:4765", 4765)
    validate_loopback_host_header("localhost:4765", 4765)
    validate_loopback_host_header("[::1]:4765", 4765)

    for bad in ("evil.example:4765", "127.0.0.1:9999", "192.168.1.5:4765"):
        with pytest.raises(AgentError):
            validate_loopback_host_header(bad, 4765)


def test_origin_validation_blocks_untrusted_and_wildcard() -> None:
    allowed = ["http://localhost:3000", "http://127.0.0.1:3000"]
    assert validate_allowed_origin("http://localhost:3000", allowed) == "http://localhost:3000"
    assert validate_allowed_origin("http://127.0.0.1:3000", allowed) == "http://127.0.0.1:3000"

    for bad in ("https://evil.attacker", "ftp://localhost", "null", "*"):
        with pytest.raises(AgentError):
            validate_allowed_origin(bad, allowed)


def test_json_roundtrips_rfc_8259_values() -> None:
    raw = (
        r'{"ok":true,"count":42,"msg":"line1\n\"quoted\" \u0041 \uD83D\uDE80",'
        r'"arr":[null,-3,1.5]}'
    )
    parsed = parse_json_strict(raw)
    assert isinstance(parsed, dict)
    assert parsed["ok"] is True
    assert parsed["count"] == 42
    assert parsed["msg"] == 'line1\n"quoted" A 🚀'
    serialized = to_compact_json(parsed)
    reparsed = parse_json_strict(serialized)
    assert reparsed == parsed


def test_rejects_invalid_json_inputs() -> None:
    for bad in ("{bad}", '{"a":1} extra', "01", '"\\uD800"', "NaN"):
        with pytest.raises(AgentError):
            parse_json_strict(bad)


def test_http_backend_verify_consent_forwards_and_parses_allowlist_binding() -> None:
    captured: list[dict[str, object]] = []
    response_body = json.dumps(
        {
            "approved": True,
            "action": {
                "id": "act_1",
                "workspaceId": "ws_1",
                "deviceId": "dev_1",
                "repositoryId": "repo_1",
                "allowlistId": "al_1",
                "approvedRoot": "D:\\Code\\ATLAS",
                "actionType": "FILE_WRITE",
                "targetPath": "src/app.ts",
                "previewSha256": "a" * 64,
                "commandArgs": [],
                "writeContent": "ok",
                "status": "APPROVED",
            },
        }
    ).encode("utf-8")

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            captured.append(json.loads(raw))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response_body)))
            self.end_headers()
            self.wfile.write(response_body)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return None

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = int(srv.server_address[1])
    t = threading.Thread(target=srv.handle_request, daemon=True)
    t.start()

    client = HttpBackendClient(f"http://127.0.0.1:{port}", 3)
    try:
        res = client.verify_and_consume_consent(
            "atlas_dev_tok",
            "act_1",
            VerifyConsentRequest(
                consent_token="atlas_con_tok",
                preview_sha256="a" * 64,
                allowlist_id="al_1",
                approved_root="D:\\Code\\ATLAS",
            ),
        )
    finally:
        t.join(timeout=5)
        srv.server_close()

    assert captured[0] == {
        "consentToken": "atlas_con_tok",
        "previewSha256": "a" * 64,
        "allowlistId": "al_1",
        "approvedRoot": "D:\\Code\\ATLAS",
    }
    assert res.action.allowlist_id == "al_1"
    assert res.action.approved_root == "D:\\Code\\ATLAS"
