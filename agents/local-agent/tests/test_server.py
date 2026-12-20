from __future__ import annotations

import http.server
import json
import os
import socket
import subprocess
import sys
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest

from atlas_local_agent import __version__
from atlas_local_agent.backend import (
    ActionRequestInfo,
    AllowlistEntry,
    DeviceInfo,
    DeviceSession,
    HttpBackendClient,
    LocalAuditSyncEvent,
    PairingExchangeRequest,
    PairingExchangeResponse,
    ReportExecutionRequest,
    VerifyConsentRequest,
    VerifyConsentResponse,
)
from atlas_local_agent.config import AgentConfig
from atlas_local_agent.errors import AgentError
from atlas_local_agent.http_utils import parse_json_strict, to_compact_json
from atlas_local_agent.server import LocalAgentServer, compute_preview_sha256


@dataclass
class _MockActionRecord:
    action: ActionRequestInfo
    consent_token: str
    approved: bool
    consumed: bool = False


@dataclass
class _MockPairingRecord:
    device: DeviceInfo
    device_token: str
    expires_at: str
    consumed: bool = False


@dataclass
class _InMemoryMockBackend:
    """In-memory BackendClient test double used exclusively in unit tests."""

    lock: threading.Lock = field(default_factory=threading.Lock)
    tokens: dict[str, DeviceSession] = field(default_factory=dict)
    actions: dict[str, _MockActionRecord] = field(default_factory=dict)
    pairings: dict[str, _MockPairingRecord] = field(default_factory=dict)
    verify_consent_calls: int = 0
    completed_reports: list[tuple[str, ReportExecutionRequest]] = field(default_factory=list)
    synced_audits: list[LocalAuditSyncEvent] = field(default_factory=list)

    def register_session(self, token: str, session: DeviceSession) -> None:
        with self.lock:
            self.tokens[token] = session

    def revoke_device(self, token: str) -> None:
        with self.lock:
            sess = self.tokens.get(token)
            if sess is not None:
                revoked_dev = DeviceInfo(
                    id=sess.device.id,
                    workspace_id=sess.device.workspace_id,
                    status="REVOKED",
                    capabilities=sess.device.capabilities,
                    token_expires_at=sess.device.token_expires_at,
                )
                self.tokens[token] = DeviceSession(
                    device=revoked_dev,
                    allowlists=sess.allowlists,
                    capabilities=sess.capabilities,
                )

    def register_action(self, record: _MockActionRecord) -> None:
        with self.lock:
            self.actions[record.action.id] = record

    def register_pairing(self, code: str, record: _MockPairingRecord) -> None:
        with self.lock:
            self.pairings[code] = record

    def verify_session(self, device_token: str) -> DeviceSession:
        with self.lock:
            sess = self.tokens.get(device_token)
            if sess is None:
                raise AgentError.unauthorized("Unknown or expired device token")
            if sess.device.status != "ACTIVE":
                raise AgentError.unauthorized(f"Device token revoked (status={sess.device.status})")
            return sess

    def verify_and_consume_consent(
        self,
        device_token: str,
        action_id: str,
        req: VerifyConsentRequest,
    ) -> VerifyConsentResponse:
        self.verify_session(device_token)
        with self.lock:
            self.verify_consent_calls += 1
            rec = self.actions.get(action_id)
            if rec is None:
                raise AgentError.not_found("Action request not found")
            if not rec.approved:
                raise AgentError.forbidden("Action was denied by user")
            if rec.consumed:
                raise AgentError.conflict("Consent token already consumed")
            if rec.consent_token != req.consent_token:
                raise AgentError.forbidden("Invalid consentToken")
            if rec.action.preview_sha256.lower() != req.preview_sha256.lower():
                raise AgentError.forbidden("previewSha256 mismatch")
            if req.allowlist_id is not None and rec.action.allowlist_id != req.allowlist_id:
                raise AgentError.forbidden("allowlistId mismatch")
            if req.approved_root is not None and rec.action.approved_root != req.approved_root:
                raise AgentError.forbidden("approvedRoot mismatch")
            rec.consumed = True
            return VerifyConsentResponse(approved=True, action=rec.action)

    def report_action_complete(
        self,
        device_token: str,
        action_id: str,
        req: ReportExecutionRequest,
    ) -> None:
        self.verify_session(device_token)
        with self.lock:
            self.completed_reports.append((action_id, req))

    def sync_audit_events(
        self,
        device_token: str,
        events: list[LocalAuditSyncEvent],
    ) -> None:
        self.verify_session(device_token)
        with self.lock:
            self.synced_audits.extend(events)

    def exchange_pairing(self, req: PairingExchangeRequest) -> PairingExchangeResponse:
        with self.lock:
            rec = self.pairings.get(req.pairing_code)
            if rec is None:
                raise AgentError.unauthorized("Invalid pairing code")
            if rec.consumed:
                raise AgentError.conflict("Pairing code already consumed")
            rec.consumed = True
            return PairingExchangeResponse(
                device=rec.device,
                device_token=rec.device_token,
                expires_at=rec.expires_at,
            )


class _ServerFixture:
    def __init__(
        self,
        tmp_path: Path,
        capabilities: list[str],
        bind_host: str = "127.0.0.1",
    ) -> None:
        self.root_dir = tmp_path / "repo"
        self.outside_dir = tmp_path / "outside"
        self.audit_path = tmp_path / "audit.jsonl"
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self.outside_dir.mkdir(parents=True, exist_ok=True)
        self.bind_host = bind_host

        self.backend = _InMemoryMockBackend()
        self.backend.register_session(
            "atlas_dev_valid_token_12345",
            DeviceSession(
                device=DeviceInfo(
                    id="dev_1",
                    workspace_id="ws_1",
                    status="ACTIVE",
                    capabilities=list(capabilities),
                    token_expires_at="2099-01-01T00:00:00Z",
                ),
                allowlists=[
                    AllowlistEntry(
                        id="al_1",
                        workspace_id="ws_1",
                        device_id="dev_1",
                        repository_id="repo_1",
                        local_path=str(self.root_dir),
                        revoked_at=None,
                    )
                ],
                capabilities=list(capabilities),
            ),
        )

        cfg = AgentConfig(
            bind_host=bind_host,
            bind_port=0,
            api_base_url="http://127.0.0.1:4000",
            allowed_origins=[
                "http://localhost:3000",
                "http://127.0.0.1:3000",
            ],
            audit_log_path=self.audit_path,
            io_timeout_secs=5,
        )
        self.server = LocalAgentServer(cfg, self.backend)
        self.httpd, self.port = self.server.create_http_server()
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def send_raw(
        self,
        method: str,
        path: str,
        *,
        host: str | None = None,
        origin: str | None = None,
        token: str | None = None,
        body: str | None = None,
    ) -> tuple[int, str, Any]:
        family = socket.AF_INET6 if self.bind_host == "::1" else socket.AF_INET
        default_host = f"[::1]:{self.port}" if self.bind_host == "::1" else f"127.0.0.1:{self.port}"
        host_val = host if host is not None else default_host

        lines = [f"{method} {path} HTTP/1.1", f"Host: {host_val}"]
        if origin is not None:
            lines.append(f"Origin: {origin}")
        if token is not None:
            lines.append(f"Authorization: Bearer {token}")
        body_bytes = body.encode("utf-8") if body is not None else b""
        if body is not None:
            lines.append("Content-Type: application/json")
            lines.append(f"Content-Length: {len(body_bytes)}")
        lines.append("Connection: close")
        raw_req = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + body_bytes

        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.settimeout(5.0)
            sock.connect((self.bind_host, self.port))
            sock.sendall(raw_req)
            chunks: list[bytes] = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)

        text = b"".join(chunks).decode("utf-8")
        head, body_part = text.split("\r\n\r\n", 1)
        status_line = head.split("\r\n", 1)[0]
        code = int(status_line.split()[1])
        parsed_body = parse_json_strict(body_part) if body_part.strip() else None
        return code, head, parsed_body


def test_rejects_non_loopback_bind_0_0_0_0(tmp_path: Path) -> None:
    cfg = AgentConfig(
        bind_host="0.0.0.0",
        bind_port=4765,
        api_base_url="http://127.0.0.1:4000",
        allowed_origins=["http://localhost:3000"],
        audit_log_path=tmp_path / "audit.jsonl",
        io_timeout_secs=5,
    )
    with pytest.raises(AgentError) as exc_info:
        LocalAgentServer(cfg, _InMemoryMockBackend())
    assert exc_info.value.http_status()[0] == 403


def test_enforces_host_and_origin_allowlisting(tmp_path: Path) -> None:
    fx = _ServerFixture(tmp_path, ["read"])
    try:
        code, head, payload = fx.send_raw("GET", "/health", origin="http://localhost:3000")
        assert code == 200
        assert "Access-Control-Allow-Origin: http://localhost:3000" in head
        assert payload["status"] == "ok"
        assert payload["version"] == __version__

        code_host, _, _ = fx.send_raw("GET", "/health", host=f"evil.example:{fx.port}")
        assert code_host == 403

        code_orig, head_orig, _ = fx.send_raw(
            "POST",
            "/v1/fs/list",
            origin="https://evil.attacker",
            token="atlas_dev_valid_token_12345",
            body='{"repositoryId":"repo_1","path":"."}',
        )
        assert code_orig == 403
        assert "Access-Control-Allow-Origin" not in head_orig

        code_scheme, head_scheme, _ = fx.send_raw(
            "GET",
            "/health",
            origin="ftp://localhost",
        )
        assert code_scheme == 403
        assert "Access-Control-Allow-Origin" not in head_scheme
    finally:
        fx.close()


def test_blocks_outside_allowlist_traversal_git_unc_and_symlink_escapes(tmp_path: Path) -> None:
    fx = _ServerFixture(tmp_path, ["read", "file_write"])
    try:
        (fx.root_dir / "hello.txt").write_text("hello world", encoding="utf-8")
        (fx.outside_dir / "secret.txt").write_text("outside secret", encoding="utf-8")
        hooks = fx.root_dir / ".git" / "hooks"
        hooks.mkdir(parents=True)
        (hooks / "pre-commit").write_text("#!/bin/sh", encoding="utf-8")

        code, _, payload = fx.send_raw(
            "POST",
            "/v1/fs/read",
            token="atlas_dev_valid_token_12345",
            body='{"repositoryId":"repo_1","path":"hello.txt"}',
        )
        assert code == 200
        assert payload["content"] == "hello world"

        code_list, _, list_json = fx.send_raw(
            "POST",
            "/v1/fs/list",
            token="atlas_dev_valid_token_12345",
            body='{"repositoryId":"repo_1","path":"."}',
        )
        assert code_list == 200
        assert not any(e["name"] == ".git" for e in list_json["entries"])

        outside_body = to_compact_json(
            {"repositoryId": "repo_1", "path": str(fx.outside_dir / "secret.txt")}
        )
        assert (
            fx.send_raw(
                "POST",
                "/v1/fs/read",
                token="atlas_dev_valid_token_12345",
                body=outside_body,
            )[0]
            == 403
        )
        assert (
            fx.send_raw(
                "POST",
                "/v1/fs/read",
                token="atlas_dev_valid_token_12345",
                body='{"repositoryId":"repo_1","path":"../outside/secret.txt"}',
            )[0]
            == 403
        )
        assert (
            fx.send_raw(
                "POST",
                "/v1/fs/read",
                token="atlas_dev_valid_token_12345",
                body='{"repositoryId":"repo_1","path":".git/hooks/pre-commit"}',
            )[0]
            == 403
        )
        assert (
            fx.send_raw(
                "POST",
                "/v1/fs/read",
                token="atlas_dev_valid_token_12345",
                body=r'{"repositoryId":"repo_1","path":"\\\\server\\share\\secret.txt"}',
            )[0]
            == 403
        )

        link_path = fx.root_dir / "escape_link.txt"
        try:
            os.symlink(fx.outside_dir / "secret.txt", link_path)
            symlink_created = True
        except OSError:
            symlink_created = False

        if symlink_created:
            code_sym, _, _ = fx.send_raw(
                "POST",
                "/v1/fs/read",
                token="atlas_dev_valid_token_12345",
                body='{"repositoryId":"repo_1","path":"escape_link.txt"}',
            )
            assert code_sym == 403
    finally:
        fx.close()


def test_revoked_token_blocks_very_next_request_with_401(tmp_path: Path) -> None:
    fx = _ServerFixture(tmp_path, ["read"])
    try:
        (fx.root_dir / "readme.md").write_text("# ATLAS", encoding="utf-8")

        code_ok, _, _ = fx.send_raw(
            "POST",
            "/v1/fs/read",
            token="atlas_dev_valid_token_12345",
            body='{"repositoryId":"repo_1","path":"readme.md"}',
        )
        assert code_ok == 200

        fx.backend.revoke_device("atlas_dev_valid_token_12345")

        code_revoked, _, _ = fx.send_raw(
            "POST",
            "/v1/fs/read",
            token="atlas_dev_valid_token_12345",
            body='{"repositoryId":"repo_1","path":"readme.md"}',
        )
        assert code_revoked == 401
    finally:
        fx.close()


def test_unconsented_and_denied_actions_never_execute_and_emit_redacted_audit(
    tmp_path: Path,
) -> None:
    fx = _ServerFixture(
        tmp_path,
        ["read", "file_write", "run_tests", "install_package", "shell_command"],
    )
    try:
        marker_write = fx.root_dir / "unconsented.txt"
        code_unconsented, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=(
                '{"repositoryId":"repo_1","actionType":"FILE_WRITE",'
                '"targetPath":"unconsented.txt","writeContent":"sk-secret12345"}'
            ),
        )
        assert code_unconsented == 403
        assert not marker_write.exists()

        denied_targets: list[tuple[str, str, str, list[str], str | None]] = [
            ("act_deny_fw", "FILE_WRITE", "denied_file.txt", [], "should not exist"),
            ("act_deny_rt", "RUN_TESTS", ".", ["pytest", "--version"], None),
            ("act_deny_ip", "INSTALL_PACKAGE", ".", ["pnpm", "--version"], None),
            ("act_deny_sc", "SHELL_COMMAND", ".", ["cmd_marker_should_not_run"], None),
        ]

        for act_id, kind, target, args, content in denied_targets:
            sha = compute_preview_sha256(
                kind,
                target,
                args,
                content,
                allowlist_id="al_1",
                approved_root=str(fx.root_dir),
            )
            fx.backend.register_action(
                _MockActionRecord(
                    action=ActionRequestInfo(
                        id=act_id,
                        workspace_id="ws_1",
                        device_id="dev_1",
                        repository_id="repo_1",
                        action_type=kind,
                        target_path=target,
                        preview_sha256=sha,
                        command_args=list(args),
                        write_content=content,
                        status="DENIED",
                        allowlist_id="al_1",
                        approved_root=str(fx.root_dir),
                    ),
                    consent_token="atlas_con_denied_secret_99999",
                    approved=False,
                )
            )
            req_obj: dict[str, Any] = {
                "actionId": act_id,
                "repositoryId": "repo_1",
                "actionType": kind,
                "targetPath": target,
                "consentToken": "atlas_con_denied_secret_99999",
                "commandArgs": args,
            }
            if content is not None:
                req_obj["writeContent"] = content
            code_den, _, _ = fx.send_raw(
                "POST",
                "/v1/actions/execute",
                token="atlas_dev_valid_token_12345",
                body=to_compact_json(req_obj),
            )
            assert code_den == 403

        assert not (fx.root_dir / "denied_file.txt").exists()

        pre_calls = fx.backend.verify_consent_calls
        code_admin, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=(
                '{"actionId":"a1","consentToken":"atlas_con_123456","repositoryId":"repo_1",'
                '"actionType":"SHELL_COMMAND","targetPath":".","commandArgs":["sudo","rm","-rf","/"]}'
            ),
        )
        assert code_admin == 403

        code_runas, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=(
                '{"actionId":"a1b","consentToken":"atlas_con_123456","repositoryId":"repo_1",'
                '"actionType":"SHELL_COMMAND","targetPath":".",'
                '"commandArgs":["runas","/user:Administrator","cmd"]}'
            ),
        )
        assert code_runas == 403

        code_inj, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=(
                '{"actionId":"a2","consentToken":"atlas_con_123456","repositoryId":"repo_1",'
                '"actionType":"RUN_TESTS","targetPath":".",'
                '"commandArgs":["pytest","test; echo pwned"]}'
            ),
        )
        assert code_inj == 403
        assert fx.backend.verify_consent_calls == pre_calls

        nested_rel = "nested/dir/consented.txt"
        content = "export const ok = true;\n"
        sha = compute_preview_sha256(
            "FILE_WRITE",
            nested_rel,
            [],
            content,
            allowlist_id="al_1",
            approved_root=str(fx.root_dir),
        )
        fx.backend.register_action(
            _MockActionRecord(
                action=ActionRequestInfo(
                    id="act_ok_fw",
                    workspace_id="ws_1",
                    device_id="dev_1",
                    repository_id="repo_1",
                    action_type="FILE_WRITE",
                    target_path=nested_rel,
                    preview_sha256=sha,
                    command_args=[],
                    write_content=content,
                    status="APPROVED",
                    allowlist_id="al_1",
                    approved_root=str(fx.root_dir),
                ),
                consent_token="atlas_con_valid_once_77777",
                approved=True,
            )
        )

        if os.name == "nt":
            target_input = rf"\\?\{fx.root_dir}\nested\dir\consented.txt"
        else:
            target_input = str(fx.root_dir / "nested" / "dir" / "consented.txt")

        ok_body = to_compact_json(
            {
                "actionId": "act_ok_fw",
                "repositoryId": "repo_1",
                "actionType": "FILE_WRITE",
                "targetPath": target_input,
                "consentToken": "atlas_con_valid_once_77777",
                "previewSha256": sha,
                "writeContent": content,
            }
        )
        code_ok, _, resp_json = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=ok_body,
        )
        assert code_ok == 200
        assert resp_json["reportSynced"] is True
        assert (fx.root_dir / "nested" / "dir" / "consented.txt").read_text(
            encoding="utf-8"
        ) == content

        replay_code, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=ok_body,
        )
        assert replay_code == 403

        audit_raw = fx.audit_path.read_text(encoding="utf-8")
        assert "atlas_dev_valid_token_12345" not in audit_raw
        assert "atlas_con_denied_secret_99999" not in audit_raw
        assert "atlas_con_valid_once_77777" not in audit_raw
        assert "sk-secret12345" not in audit_raw
        for line in audit_raw.splitlines():
            json.loads(line)
    finally:
        fx.close()


def test_missing_capability_and_missing_bearer_rejected_while_consented_command_executes(
    tmp_path: Path,
) -> None:
    fx = _ServerFixture(tmp_path, ["read", "run_tests"])
    try:
        missing_auth, _, _ = fx.send_raw(
            "POST",
            "/v1/fs/list",
            body='{"repositoryId":"repo_1","path":"."}',
        )
        assert missing_auth == 401

        no_cap, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=(
                '{"actionId":"a_fw","consentToken":"atlas_con_12345","repositoryId":"repo_1",'
                '"actionType":"FILE_WRITE","targetPath":"x.txt","writeContent":"hi"}'
            ),
        )
        assert no_cap == 403
        assert not (fx.root_dir / "x.txt").exists()

        args = ["python", "-m", "unittest", "--help"]
        sha = compute_preview_sha256(
            "RUN_TESTS",
            ".",
            args,
            None,
            allowlist_id="al_1",
            approved_root=str(fx.root_dir),
        )
        fx.backend.register_action(
            _MockActionRecord(
                action=ActionRequestInfo(
                    id="act_run_unittest_help",
                    workspace_id="ws_1",
                    device_id="dev_1",
                    repository_id="repo_1",
                    action_type="RUN_TESTS",
                    target_path=".",
                    preview_sha256=sha,
                    command_args=args,
                    write_content=None,
                    status="APPROVED",
                    allowlist_id="al_1",
                    approved_root=str(fx.root_dir),
                ),
                consent_token="atlas_con_run_unittest_12345",
                approved=True,
            )
        )

        body = to_compact_json(
            {
                "actionId": "act_run_unittest_help",
                "repositoryId": "repo_1",
                "actionType": "RUN_TESTS",
                "targetPath": ".",
                "consentToken": "atlas_con_run_unittest_12345",
                "previewSha256": sha,
                "commandArgs": args,
            }
        )
        code_ok, _, resp = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=body,
        )
        assert code_ok == 200
        assert resp["exitCode"] == 0
        assert resp["reportSynced"] is True
        assert "unittest" in resp["stdout"].lower()
    finally:
        fx.close()


def test_http_backend_client_fails_closed_when_unreachable_and_parses_live_loopback_session() -> (
    None
):
    payload_bytes = (
        b'{"device":{"id":"dev_live","workspaceId":"ws_live","status":"ACTIVE",'
        b'"capabilities":["read"],"tokenExpiresAt":"2099-01-01T00:00:00Z"},'
        b'"allowlists":[{"id":"al_live","workspaceId":"ws_live","deviceId":"dev_live",'
        b'"repositoryId":"repo_live","localPath":"C:\\\\repo","revokedAt":null}],'
        b'"capabilities":["read"]}'
    )

    class _OnceHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload_bytes)))
            self.end_headers()
            self.wfile.write(payload_bytes)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return None

    srv = http.server.HTTPServer(("127.0.0.1", 0), _OnceHandler)
    port = int(srv.server_address[1])
    t = threading.Thread(target=srv.handle_request, daemon=True)
    t.start()

    client = HttpBackendClient(f"http://127.0.0.1:{port}", 3)
    session = client.verify_session("atlas_dev_live_token")
    assert session.device.id == "dev_live"
    assert len(session.allowlists) == 1
    t.join(timeout=5)
    srv.server_close()

    with pytest.raises(AgentError) as exc_info:
        client.verify_session("atlas_dev_live_token")
    assert exc_info.value.http_status()[0] == 503


def test_action_execute_file_write_blocks_dangling_symlinks_and_junctions_with_403(
    tmp_path: Path,
) -> None:
    fx = _ServerFixture(tmp_path, ["read", "file_write"])
    try:
        if os.name == "nt":
            vanished_outside = fx.outside_dir / "vanished_dir"
            vanished_outside.mkdir()
            junc_path = fx.root_dir / "dangling_junc"
            proc = subprocess.run(
                ["cmd", "/C", "mklink", "/J", str(junc_path), str(vanished_outside)],
                capture_output=True,
                check=False,
            )
            assert proc.returncode == 0, f"mklink /J failed: {proc.stderr!r}"
            vanished_outside.rmdir()

            target = "dangling_junc/pwned.txt"
            content = "should never escape"
            sha = compute_preview_sha256(
                "FILE_WRITE",
                target,
                [],
                content,
                allowlist_id="al_1",
                approved_root=str(fx.root_dir),
            )
            fx.backend.register_action(
                _MockActionRecord(
                    action=ActionRequestInfo(
                        id="act_dangling_junc",
                        workspace_id="ws_1",
                        device_id="dev_1",
                        repository_id="repo_1",
                        action_type="FILE_WRITE",
                        target_path=target,
                        preview_sha256=sha,
                        command_args=[],
                        write_content=content,
                        status="APPROVED",
                        allowlist_id="al_1",
                        approved_root=str(fx.root_dir),
                    ),
                    consent_token="atlas_con_dangling_junc_12345",
                    approved=True,
                )
            )

            body = to_compact_json(
                {
                    "actionId": "act_dangling_junc",
                    "repositoryId": "repo_1",
                    "actionType": "FILE_WRITE",
                    "targetPath": target,
                    "consentToken": "atlas_con_dangling_junc_12345",
                    "previewSha256": sha,
                    "writeContent": content,
                }
            )
            code, _, _ = fx.send_raw(
                "POST",
                "/v1/actions/execute",
                token="atlas_dev_valid_token_12345",
                body=body,
            )
            if os.path.lexists(junc_path):
                junc_path.rmdir()
            assert code == 403
            assert not (vanished_outside / "pwned.txt").exists()
            assert not (fx.outside_dir / "pwned.txt").exists()

        dangling_target = fx.outside_dir / "pwned_symlink.txt"
        dangling_link = fx.root_dir / "dangling_write_link.txt"
        try:
            os.symlink(dangling_target, dangling_link)
            symlink_created = True
        except OSError:
            symlink_created = False

        if symlink_created:
            target = "dangling_write_link.txt"
            content = "should never escape via symlink"
            sha = compute_preview_sha256(
                "FILE_WRITE",
                target,
                [],
                content,
                allowlist_id="al_1",
                approved_root=str(fx.root_dir),
            )
            fx.backend.register_action(
                _MockActionRecord(
                    action=ActionRequestInfo(
                        id="act_dangling_sym",
                        workspace_id="ws_1",
                        device_id="dev_1",
                        repository_id="repo_1",
                        action_type="FILE_WRITE",
                        target_path=target,
                        preview_sha256=sha,
                        command_args=[],
                        write_content=content,
                        status="APPROVED",
                        allowlist_id="al_1",
                        approved_root=str(fx.root_dir),
                    ),
                    consent_token="atlas_con_dangling_sym_12345",
                    approved=True,
                )
            )
            body = to_compact_json(
                {
                    "actionId": "act_dangling_sym",
                    "repositoryId": "repo_1",
                    "actionType": "FILE_WRITE",
                    "targetPath": target,
                    "consentToken": "atlas_con_dangling_sym_12345",
                    "previewSha256": sha,
                    "writeContent": content,
                }
            )
            code, _, _ = fx.send_raw(
                "POST",
                "/v1/actions/execute",
                token="atlas_dev_valid_token_12345",
                body=body,
            )
            dangling_link.unlink(missing_ok=True)
            assert code == 403
            assert not dangling_target.exists()
    finally:
        fx.close()


def test_pair_endpoint_exchanges_code_and_audits_without_leaking_tokens(tmp_path: Path) -> None:
    fx = _ServerFixture(tmp_path, ["read"])
    try:
        fx.backend.register_pairing(
            "atlas_pair_secret_code_1234",
            _MockPairingRecord(
                device=DeviceInfo(
                    id="dev_paired_1",
                    workspace_id="ws_1",
                    status="ACTIVE",
                    capabilities=["read"],
                    token_expires_at="2099-01-01T00:00:00Z",
                ),
                device_token="atlas_dev_issued_once_99999",
                expires_at="2099-01-01T00:00:00Z",
            ),
        )
        code, _, resp = fx.send_raw(
            "POST",
            "/v1/pair",
            origin="http://localhost:3000",
            body='{"pairingCode":"atlas_pair_secret_code_1234","deviceName":"Dev Box"}',
        )
        assert code == 200
        assert resp["device"]["id"] == "dev_paired_1"
        assert resp["deviceToken"] == "atlas_dev_issued_once_99999"

        audit_raw = fx.audit_path.read_text(encoding="utf-8")
        assert "atlas_pair_secret_code_1234" not in audit_raw
        assert "atlas_dev_issued_once_99999" not in audit_raw
        assert "pairing.exchanged" in audit_raw
    finally:
        fx.close()


def test_ipv6_loopback_bind_serves_health(tmp_path: Path) -> None:
    try:
        fx = _ServerFixture(tmp_path, ["read"], bind_host="::1")
    except AgentError:
        pytest.skip("IPv6 loopback (::1) unavailable in this test environment")
        return
    try:
        code, _, payload = fx.send_raw("GET", "/health")
        assert code == 200
        assert payload["bindHost"] == "::1"
        assert payload["status"] == "ok"
        assert sys.platform
    finally:
        fx.close()


def test_h1_allowlist_id_and_approved_root_binding_does_not_burn_consent_on_mismatch(
    tmp_path: Path,
) -> None:
    fx = _ServerFixture(tmp_path, ["read", "file_write"])
    try:
        content = "bound write\n"
        sha = compute_preview_sha256(
            "FILE_WRITE",
            "bound.txt",
            [],
            content,
            allowlist_id="al_1",
            approved_root=str(fx.root_dir),
        )
        fx.backend.register_action(
            _MockActionRecord(
                action=ActionRequestInfo(
                    id="act_bound_1",
                    workspace_id="ws_1",
                    device_id="dev_1",
                    repository_id="repo_1",
                    action_type="FILE_WRITE",
                    target_path="bound.txt",
                    preview_sha256=sha,
                    command_args=[],
                    write_content=content,
                    status="APPROVED",
                    allowlist_id="al_1",
                    approved_root=str(fx.root_dir),
                ),
                consent_token="atlas_con_bound_12345",
                approved=True,
            )
        )

        # Mismatched allowlistId fails closed (403) BEFORE verify_and_consume_consent
        pre_calls = fx.backend.verify_consent_calls
        code_bad_alw, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=to_compact_json(
                {
                    "actionId": "act_bound_1",
                    "repositoryId": "repo_1",
                    "allowlistId": "al_other",
                    "approvedRoot": str(fx.root_dir),
                    "actionType": "FILE_WRITE",
                    "targetPath": "bound.txt",
                    "consentToken": "atlas_con_bound_12345",
                    "previewSha256": sha,
                    "writeContent": content,
                }
            ),
        )
        assert code_bad_alw == 403
        assert fx.backend.verify_consent_calls == pre_calls

        # Mismatched approvedRoot fails closed (403) BEFORE verify_and_consume_consent
        code_bad_root, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=to_compact_json(
                {
                    "actionId": "act_bound_1",
                    "repositoryId": "repo_1",
                    "allowlistId": "al_1",
                    "approvedRoot": str(fx.outside_dir),
                    "actionType": "FILE_WRITE",
                    "targetPath": "bound.txt",
                    "consentToken": "atlas_con_bound_12345",
                    "previewSha256": sha,
                    "writeContent": content,
                }
            ),
        )
        assert code_bad_root == 403
        assert fx.backend.verify_consent_calls == pre_calls

        # Token is still unconsumed and succeeds when exact allowlistId + approvedRoot match
        code_ok, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=to_compact_json(
                {
                    "actionId": "act_bound_1",
                    "repositoryId": "repo_1",
                    "allowlistId": "al_1",
                    "approvedRoot": str(fx.root_dir),
                    "actionType": "FILE_WRITE",
                    "targetPath": "bound.txt",
                    "consentToken": "atlas_con_bound_12345",
                    "previewSha256": sha,
                    "writeContent": content,
                }
            ),
        )
        assert code_ok == 200
        assert (fx.root_dir / "bound.txt").read_text(encoding="utf-8") == content

        # Backend returning mismatched allowlist_id aborts execution
        sha2 = compute_preview_sha256(
            "FILE_WRITE",
            "bound2.txt",
            [],
            content,
            allowlist_id="al_1",
            approved_root=str(fx.root_dir),
        )
        fx.backend.register_action(
            _MockActionRecord(
                action=ActionRequestInfo(
                    id="act_bound_2",
                    workspace_id="ws_1",
                    device_id="dev_1",
                    repository_id="repo_1",
                    action_type="FILE_WRITE",
                    target_path="bound2.txt",
                    preview_sha256=sha2,
                    command_args=[],
                    write_content=content,
                    status="APPROVED",
                    allowlist_id="al_stale",
                    approved_root=str(fx.root_dir),
                ),
                consent_token="atlas_con_bound2_12345",
                approved=True,
            )
        )
        code_backend_mismatch, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=to_compact_json(
                {
                    "actionId": "act_bound_2",
                    "repositoryId": "repo_1",
                    "actionType": "FILE_WRITE",
                    "targetPath": "bound2.txt",
                    "consentToken": "atlas_con_bound2_12345",
                    "previewSha256": sha2,
                    "writeContent": content,
                }
            ),
        )
        assert code_backend_mismatch == 403
        assert not (fx.root_dir / "bound2.txt").exists()
    finally:
        fx.close()


def test_l1_mutating_actions_fail_closed_before_side_effects_when_audit_fails(
    tmp_path: Path,
) -> None:
    fx = _ServerFixture(
        tmp_path,
        ["read", "file_write", "run_tests", "install_package", "shell_command"],
    )
    try:
        bad_audit_dir = tmp_path / "audit_dir_blocker"
        bad_audit_dir.mkdir()
        fx.server.audit._path = bad_audit_dir

        cases: list[tuple[str, str, str, list[str], str | None]] = [
            ("act_l1_fw", "FILE_WRITE", "should_not_write.txt", [], "secret-side-effect"),
            ("act_l1_rt", "RUN_TESTS", ".", ["python", "-m", "unittest", "--help"], None),
            ("act_l1_ip", "INSTALL_PACKAGE", ".", ["pip", "--version"], None),
            ("act_l1_sc", "SHELL_COMMAND", ".", ["python", "--version"], None),
        ]
        for idx, (act_id, kind, target, args, content) in enumerate(cases):
            sha = compute_preview_sha256(
                kind,
                target,
                args,
                content,
                allowlist_id="al_1",
                approved_root=str(fx.root_dir),
            )
            tok = f"atlas_con_l1_{idx}_12345"
            fx.backend.register_action(
                _MockActionRecord(
                    action=ActionRequestInfo(
                        id=act_id,
                        workspace_id="ws_1",
                        device_id="dev_1",
                        repository_id="repo_1",
                        action_type=kind,
                        target_path=target,
                        preview_sha256=sha,
                        command_args=args,
                        write_content=content,
                        status="APPROVED",
                        allowlist_id="al_1",
                        approved_root=str(fx.root_dir),
                    ),
                    consent_token=tok,
                    approved=True,
                )
            )
            payload: dict[str, Any] = {
                "actionId": act_id,
                "repositoryId": "repo_1",
                "actionType": kind,
                "targetPath": target,
                "consentToken": tok,
                "previewSha256": sha,
                "commandArgs": args,
            }
            if content is not None:
                payload["writeContent"] = content

            code, _, _ = fx.send_raw(
                "POST",
                "/v1/actions/execute",
                token="atlas_dev_valid_token_12345",
                body=to_compact_json(payload),
            )
            assert code == 500

        assert not (fx.root_dir / "should_not_write.txt").exists()
    finally:
        fx.close()


def test_l2_file_write_is_atomic_and_blocks_pre_replace_symlink_race(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    fx = _ServerFixture(tmp_path, ["read", "file_write"])
    try:
        ok_content = "atomic content\n"
        ok_sha = compute_preview_sha256(
            "FILE_WRITE",
            "atomic.txt",
            [],
            ok_content,
            allowlist_id="al_1",
            approved_root=str(fx.root_dir),
        )
        fx.backend.register_action(
            _MockActionRecord(
                action=ActionRequestInfo(
                    id="act_l2_ok",
                    workspace_id="ws_1",
                    device_id="dev_1",
                    repository_id="repo_1",
                    action_type="FILE_WRITE",
                    target_path="atomic.txt",
                    preview_sha256=ok_sha,
                    command_args=[],
                    write_content=ok_content,
                    status="APPROVED",
                    allowlist_id="al_1",
                    approved_root=str(fx.root_dir),
                ),
                consent_token="atlas_con_l2_ok_12345",
                approved=True,
            )
        )
        code_ok, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=to_compact_json(
                {
                    "actionId": "act_l2_ok",
                    "repositoryId": "repo_1",
                    "actionType": "FILE_WRITE",
                    "targetPath": "atomic.txt",
                    "consentToken": "atlas_con_l2_ok_12345",
                    "previewSha256": ok_sha,
                    "writeContent": ok_content,
                }
            ),
        )
        assert code_ok == 200
        assert (fx.root_dir / "atomic.txt").read_bytes() == ok_content.encode("utf-8")
        assert not list(fx.root_dir.glob(".atlas-tmp-*"))

        outside_victim = fx.outside_dir / "victim.txt"
        outside_victim.write_text("do not clobber", encoding="utf-8")
        race_target = fx.root_dir / "race_target.txt"

        try:
            probe_link = fx.root_dir / "probe_sym.txt"
            os.symlink(outside_victim, probe_link)
            probe_link.unlink()
            can_symlink = True
        except OSError:
            can_symlink = False

        if can_symlink:
            import atlas_local_agent.server as server_mod

            real_fsync = server_mod.os.fsync
            planted = False

            def _plant_symlink_on_fsync(fd: int) -> None:
                nonlocal planted
                real_fsync(fd)
                if not planted:
                    planted = True
                    os.symlink(outside_victim, race_target)

            monkeypatch.setattr(server_mod.os, "fsync", _plant_symlink_on_fsync)

            race_sha = compute_preview_sha256(
                "FILE_WRITE",
                "race_target.txt",
                [],
                "pwned",
                allowlist_id="al_1",
                approved_root=str(fx.root_dir),
            )
            fx.backend.register_action(
                _MockActionRecord(
                    action=ActionRequestInfo(
                        id="act_l2_race",
                        workspace_id="ws_1",
                        device_id="dev_1",
                        repository_id="repo_1",
                        action_type="FILE_WRITE",
                        target_path="race_target.txt",
                        preview_sha256=race_sha,
                        command_args=[],
                        write_content="pwned",
                        status="APPROVED",
                        allowlist_id="al_1",
                        approved_root=str(fx.root_dir),
                    ),
                    consent_token="atlas_con_l2_race_12345",
                    approved=True,
                )
            )
            code_race, _, _ = fx.send_raw(
                "POST",
                "/v1/actions/execute",
                token="atlas_dev_valid_token_12345",
                body=to_compact_json(
                    {
                        "actionId": "act_l2_race",
                        "repositoryId": "repo_1",
                        "actionType": "FILE_WRITE",
                        "targetPath": "race_target.txt",
                        "consentToken": "atlas_con_l2_race_12345",
                        "previewSha256": race_sha,
                        "writeContent": "pwned",
                    }
                ),
            )
            race_target.unlink(missing_ok=True)
            assert code_race == 403
            assert outside_victim.read_text(encoding="utf-8") == "do not clobber"
            assert not list(fx.root_dir.glob(".atlas-tmp-*"))
    finally:
        fx.close()


def test_l4_per_action_command_executable_allowlists(tmp_path: Path) -> None:
    from atlas_local_agent.server import MutatingActionKind, validate_command_safety

    for bad_run_tests in (
        ["bash", "-c", "echo hi"],
        ["sh", "-c", "echo hi"],
        ["node", "-e", "process.exit(0)"],
        ["python", "-c", "print(1)"],
        ["python3", "-c", "print(1)"],
        ["python", "evil_script.py"],
        ["curl", "https://example.com"],
        ["powershell", "-Command", "Write-Host hi"],
        ["git", "--version"],
        ["pnpm", "exec", "node", "-e", "1"],
        ["pnpm", "dlx", "cowsay", "hi"],
        ["npm", "test", "--eval", "1"],
        ["npx", "cowsay", "hi"],
        ["npx", "--yes", "-c", "echo hi"],
        ["npx", "--call=whoami", "vitest"],
        ["npx", "-c=whoami", "vitest"],
        ["npx", "-p=cowsay", "vitest"],
        ["npx", "--node-options=--require=./evil.js", "vitest"],
        ["npm", "--script-shell=/bin/sh", "test"],
    ):
        with pytest.raises(AgentError):
            validate_command_safety(MutatingActionKind.RUN_TESTS, bad_run_tests)

    for good_run_tests in (
        ["pytest"],
        ["pytest", "-q", "tests/test_api.py"],
        ["python", "-m", "pytest"],
        ["python3", "-m", "unittest"],
        ["pnpm", "test"],
        ["pnpm", "--filter", "@atlas/api", "test"],
        ["npm", "run", "test:unit"],
        ["npx", "vitest", "run"],
        ["npx", "jest"],
    ):
        validate_command_safety(MutatingActionKind.RUN_TESTS, good_run_tests)

    for bad_install in (
        ["node", "-e", "1"],
        ["python", "-c", "import os"],
        ["bash", "-c", "pip install x"],
        ["pnpm", "exec", "sh"],
        ["pip", "download", "requests"],
        ["uv", "run", "python", "-c", "1"],
        ["npm", "--call=whoami", "install"],
        ["npm", "--script-shell=/bin/sh", "install"],
    ):
        with pytest.raises(AgentError):
            validate_command_safety(MutatingActionKind.INSTALL_PACKAGE, bad_install)

    for good_install in (
        ["pnpm", "install"],
        ["pnpm", "--filter", "@atlas/api", "add", "zod"],
        ["npm", "ci"],
        ["pip", "install", "-r", "requirements.txt"],
        ["pip3", "install", "pytest"],
        ["uv", "add", "pytest"],
        ["uv", "pip", "install", "pytest"],
    ):
        validate_command_safety(MutatingActionKind.INSTALL_PACKAGE, good_install)

    fx = _ServerFixture(tmp_path, ["read", "run_tests"])
    try:
        pre_calls = fx.backend.verify_consent_calls
        code, _, _ = fx.send_raw(
            "POST",
            "/v1/actions/execute",
            token="atlas_dev_valid_token_12345",
            body=to_compact_json(
                {
                    "actionId": "act_bad_cmd",
                    "repositoryId": "repo_1",
                    "actionType": "RUN_TESTS",
                    "targetPath": ".",
                    "consentToken": "atlas_con_12345",
                    "commandArgs": ["python", "-c", "print(1)"],
                }
            ),
        )
        assert code == 403
        assert fx.backend.verify_consent_calls == pre_calls
    finally:
        fx.close()
