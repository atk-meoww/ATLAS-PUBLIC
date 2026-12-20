from __future__ import annotations

import hashlib
import http.server
import json
import os
import socket
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pytest

from atlas_local_agent.backend import (
    AllowlistEntry,
    DeviceInfo,
    DeviceSession,
    HttpBackendClient,
    LocalAuditSyncEvent,
    PairingExchangeRequest,
    PairingExchangeResponse,
    ReportExecutionRequest,
    ReportVirtualLabExecutionRequest,
    VerifyConsentRequest,
    VerifyConsentResponse,
    VerifyVirtualLabConsentResponse,
    VirtualLabActionInfo,
    VirtualLabPlanInfo,
)
from atlas_local_agent.config import AgentConfig
from atlas_local_agent.errors import AgentError
from atlas_local_agent.http_utils import parse_json_strict, to_compact_json
from atlas_local_agent.server import LocalAgentServer
from atlas_local_agent.virtual_lab import (
    CommandResult,
    compute_virtual_lab_preview_sha256,
    validate_vboxmanage_command,
)

_DEFAULT_DEV_TOKEN = "atlas_dev_vl_token_12345"
_DEFAULT_CONSENT_TOKEN = "atlas_con_vl_once_12345"


@dataclass
class _MockVlActionRecord:
    action: VirtualLabActionInfo
    plan: VirtualLabPlanInfo
    snapshot_count: int
    consent_token: str
    approved: bool
    consumed: bool = False


@dataclass
class _MockVlBackend:
    lock: threading.Lock = field(default_factory=threading.Lock)
    tokens: dict[str, DeviceSession] = field(default_factory=dict)
    vl_actions: dict[str, _MockVlActionRecord] = field(default_factory=dict)
    verify_vl_consent_calls: int = 0
    vl_reports: list[tuple[str, ReportVirtualLabExecutionRequest | dict[str, Any]]] = field(
        default_factory=list
    )
    synced_audits: list[LocalAuditSyncEvent] = field(default_factory=list)

    def register_session(self, token: str, session: DeviceSession) -> None:
        with self.lock:
            self.tokens[token] = session

    def register_vl_action(self, rec: _MockVlActionRecord) -> None:
        with self.lock:
            self.vl_actions[rec.action.id] = rec

    def verify_session(self, device_token: str) -> DeviceSession:
        with self.lock:
            sess = self.tokens.get(device_token)
            if sess is None or sess.device.status != "ACTIVE":
                raise AgentError.unauthorized("Unknown, expired, or revoked device token")
            return sess

    def verify_and_consume_consent(
        self,
        device_token: str,
        action_id: str,
        req: VerifyConsentRequest,
    ) -> VerifyConsentResponse:
        raise AgentError.not_found("Unused in virtual lab tests")

    def report_action_complete(
        self,
        device_token: str,
        action_id: str,
        req: ReportExecutionRequest,
    ) -> None:
        return None

    def sync_audit_events(
        self,
        device_token: str,
        events: list[LocalAuditSyncEvent],
    ) -> None:
        self.verify_session(device_token)
        with self.lock:
            self.synced_audits.extend(events)

    def exchange_pairing(self, req: PairingExchangeRequest) -> PairingExchangeResponse:
        raise AgentError.unauthorized("Unused in virtual lab tests")

    def verify_virtual_lab_consent(
        self,
        token: str,
        action_id: str,
        consent_token: str,
        preview_sha256: str,
    ) -> VerifyVirtualLabConsentResponse:
        self.verify_session(token)
        with self.lock:
            self.verify_vl_consent_calls += 1
            rec = self.vl_actions.get(action_id)
            if rec is None:
                raise AgentError.not_found("Virtual Lab action request not found")
            if not rec.approved:
                raise AgentError.forbidden("Virtual Lab action was denied")
            if rec.consumed:
                raise AgentError.conflict("Single-use consent token already consumed")
            if rec.consent_token != consent_token:
                raise AgentError.forbidden("Invalid consentToken")
            if rec.action.preview_sha256.lower() != preview_sha256.lower():
                raise AgentError.forbidden("previewSha256 mismatch")
            rec.consumed = True
            return VerifyVirtualLabConsentResponse(
                approved=True,
                action=rec.action,
                plan=rec.plan,
                snapshot_count=rec.snapshot_count,
            )

    def report_virtual_lab_action(
        self,
        token: str,
        action_id: str,
        payload: ReportVirtualLabExecutionRequest | dict[str, Any],
    ) -> None:
        self.verify_session(token)
        with self.lock:
            self.vl_reports.append((action_id, payload))


@dataclass
class _MockVirtualLabExecutor:
    vbox_path: str | None = "/usr/bin/VBoxManage"
    vbox_version: str = "7.0.18r162988"
    sc_path: str | None = "C:\\Windows\\System32\\sc.exe"
    sc_output: str = "STATE              : 4  RUNNING"
    run_exit_code: int = 0
    run_stdout: bytes = b"Virtual machine created.\n"
    run_stderr: bytes = b""
    which_calls: list[str] = field(default_factory=list)
    run_calls: list[tuple[list[str], int]] = field(default_factory=list)

    def which(self, executable: str) -> str | None:
        self.which_calls.append(executable)
        if executable == "VBoxManage":
            return self.vbox_path
        if executable == "sc":
            return self.sc_path
        return None

    def run(self, args: list[str], timeout_secs: int) -> CommandResult:
        self.run_calls.append((list(args), timeout_secs))
        if len(args) >= 2 and args[1] == "--version":
            return CommandResult(
                exit_code=0,
                stdout=self.vbox_version.encode("utf-8"),
                stderr=b"",
            )
        if len(args) >= 3 and args[1] == "query" and args[2] == "vmms":
            return CommandResult(
                exit_code=0,
                stdout=self.sc_output.encode("utf-8"),
                stderr=b"",
            )
        return CommandResult(
            exit_code=self.run_exit_code,
            stdout=self.run_stdout,
            stderr=self.run_stderr,
        )


class _VlServerFixture:
    def __init__(
        self,
        tmp_path: Path,
        capabilities: list[str],
        executor: _MockVirtualLabExecutor | None = None,
    ) -> None:
        self.root_dir = tmp_path / "repo"
        self.outside_dir = tmp_path / "outside"
        self.audit_path = tmp_path / "audit.jsonl"
        self.root_dir.mkdir(parents=True, exist_ok=True)
        self.outside_dir.mkdir(parents=True, exist_ok=True)

        self.backend = _MockVlBackend()
        self.backend.register_session(
            "atlas_dev_vl_token_12345",
            DeviceSession(
                device=DeviceInfo(
                    id="dev_vl_1",
                    workspace_id="ws_vl_1",
                    status="ACTIVE",
                    capabilities=list(capabilities),
                    token_expires_at="2099-01-01T00:00:00Z",
                ),
                allowlists=[
                    AllowlistEntry(
                        id="al_vl_1",
                        workspace_id="ws_vl_1",
                        device_id="dev_vl_1",
                        repository_id="repo_vl_1",
                        local_path=str(self.root_dir),
                        revoked_at=None,
                    )
                ],
                capabilities=list(capabilities),
            ),
        )

        self.executor = executor if executor is not None else _MockVirtualLabExecutor()
        cfg = AgentConfig(
            bind_host="127.0.0.1",
            bind_port=0,
            api_base_url="http://127.0.0.1:4000",
            allowed_origins=["http://localhost:3000", "http://127.0.0.1:3000"],
            audit_log_path=self.audit_path,
            io_timeout_secs=5,
        )
        self.server = LocalAgentServer(
            cfg,
            self.backend,
            virtual_lab_executor=self.executor,
        )
        self.httpd, self.port = self.server.create_http_server()
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)

    def post(
        self,
        path: str,
        payload: dict[str, Any],
        *,
        token: str | None = _DEFAULT_DEV_TOKEN,
    ) -> tuple[int, Any]:
        body_bytes = to_compact_json(payload).encode("utf-8")
        lines = [
            f"POST {path} HTTP/1.1",
            f"Host: 127.0.0.1:{self.port}",
            "Origin: http://localhost:3000",
            "Content-Type: application/json",
            f"Content-Length: {len(body_bytes)}",
        ]
        if token is not None:
            lines.append(f"Authorization: Bearer {token}")
        lines.append("Connection: close")
        raw_req = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8") + body_bytes

        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.settimeout(5.0)
            sock.connect(("127.0.0.1", self.port))
            sock.sendall(raw_req)
            chunks: list[bytes] = []
            while True:
                data = sock.recv(4096)
                if not data:
                    break
                chunks.append(data)

        text = b"".join(chunks).decode("utf-8")
        head, body_part = text.split("\r\n\r\n", 1)
        code = int(head.split("\r\n", 1)[0].split()[1])
        parsed_body = parse_json_strict(body_part) if body_part.strip() else None
        return code, parsed_body


def _make_plan(
    *,
    plan_id: str = "plan_1",
    vm_name: str = "kali-lab-01",
    network_mode: str = "NAT",
    bridged_accepted: bool = False,
) -> VirtualLabPlanInfo:
    return VirtualLabPlanInfo(
        id=plan_id,
        workspace_id="ws_vl_1",
        vm_name=vm_name,
        guest_os="Debian_64",
        cpu_count=2,
        memory_mb=4096,
        disk_gb=40,
        network_mode=network_mode,
        status="DRAFT",
        bridged_warning_accepted=bridged_accepted,
    )


def _register_action(
    fx: _VlServerFixture,
    *,
    action_id: str,
    action_type: str,
    command_args: list[str],
    plan: VirtualLabPlanInfo,
    network_mode_for_hash: str | None = None,
    snapshot_count: int = 0,
    consent_token: str = _DEFAULT_CONSENT_TOKEN,
    approved: bool = True,
) -> str:
    effective_net = network_mode_for_hash or plan.network_mode
    sha = compute_virtual_lab_preview_sha256(
        action_type=action_type,
        plan_id=plan.id,
        vm_name=plan.vm_name,
        network_mode=effective_net,
        command_args=command_args,
    )
    fx.backend.register_vl_action(
        _MockVlActionRecord(
            action=VirtualLabActionInfo(
                id=action_id,
                workspace_id="ws_vl_1",
                plan_id=plan.id,
                device_id="dev_vl_1",
                action_type=action_type,
                status="APPROVED" if approved else "DENIED",
                command_args=list(command_args),
                preview_text=" ".join(command_args),
                preview_sha256=sha,
            ),
            plan=plan,
            snapshot_count=snapshot_count,
            consent_token=consent_token,
            approved=approved,
        )
    )
    return sha


def test_host_resources_requires_read_capability_and_validates_target_path(
    tmp_path: Path,
) -> None:
    fx_no_read = _VlServerFixture(tmp_path / "no_read", ["vm_manage"])
    try:
        code_unauth, _ = fx_no_read.post("/v1/virtual-lab/host-resources", {}, token=None)
        assert code_unauth == 401

        code_denied, _ = fx_no_read.post("/v1/virtual-lab/host-resources", {})
        assert code_denied == 403
    finally:
        fx_no_read.close()

    fx = _VlServerFixture(tmp_path / "with_read", ["read"])
    try:
        code_ok, data = fx.post("/v1/virtual-lab/host-resources", {})
        assert code_ok == 200
        assert isinstance(data["platform"], str)
        assert isinstance(data["cpuCores"], int) and data["cpuCores"] >= 0
        assert isinstance(data["totalMemoryMb"], int) and data["totalMemoryMb"] >= 0
        assert isinstance(data["availableMemoryMb"], int) and data["availableMemoryMb"] >= 0
        assert isinstance(data["freeDiskGb"], (int, float)) and data["freeDiskGb"] >= 0
        assert isinstance(data["totalDiskGb"], (int, float)) and data["totalDiskGb"] >= 0
        assert data["hypervisor"]["virtualBoxAvailable"] is True
        assert data["hypervisor"]["vboxManageVersion"] == "7.0.18r162988"
        assert data["checkedAt"].endswith("Z")

        # Valid allowlisted targetPath succeeds
        code_target, data_target = fx.post(
            "/v1/virtual-lab/host-resources",
            {"repositoryId": "repo_vl_1", "targetPath": "."},
        )
        assert code_target == 200
        assert data_target["totalDiskGb"] > 0

        # Traversal or outside-allowlist targetPath is rejected
        code_trav, _ = fx.post(
            "/v1/virtual-lab/host-resources",
            {"targetPath": "../outside"},
        )
        assert code_trav == 403
    finally:
        fx.close()


def test_host_resources_emits_limit_warnings_for_constrained_host(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import atlas_local_agent.virtual_lab as vl_mod

    monkeypatch.setattr(vl_mod.os, "cpu_count", lambda: 2)
    monkeypatch.setattr(vl_mod, "_get_memory_mb", lambda: (4096, 2048))

    @dataclass
    class _FakeDiskUsage:
        total: int
        used: int
        free: int

    monkeypatch.setattr(
        vl_mod.shutil,
        "disk_usage",
        lambda _path: _FakeDiskUsage(
            total=100 * 1024**3,
            used=90 * 1024**3,
            free=10 * 1024**3,
        ),
    )

    fx = _VlServerFixture(
        tmp_path,
        ["read"],
        executor=_MockVirtualLabExecutor(vbox_path=None, sc_output="STATE : 1  STOPPED"),
    )
    try:
        code, data = fx.post("/v1/virtual-lab/host-resources", {})
        assert code == 200
        assert data["cpuCores"] == 2
        assert data["totalMemoryMb"] == 4096
        assert data["availableMemoryMb"] == 2048
        assert data["freeDiskGb"] == 10.0
        assert data["hypervisor"]["virtualBoxAvailable"] is False
        assert data["hypervisor"]["vboxManagePath"] is None
        assert data["hypervisor"]["vboxManageVersion"] is None
        warnings_joined = "\n".join(data["warnings"])
        assert "< 4" in warnings_joined
        assert "8192 MB" in warnings_joined
        assert "4096 MB" in warnings_joined
        assert "25 GB" in warnings_joined
        assert "VBoxManage" in warnings_joined
    finally:
        fx.close()


def test_verify_sha256_streams_large_file_and_blocks_escapes(tmp_path: Path) -> None:
    fx_no_read = _VlServerFixture(tmp_path / "no_read", ["vm_manage"])
    try:
        code_no_cap, _ = fx_no_read.post(
            "/v1/virtual-lab/verify-sha256",
            {"filePath": "iso.bin", "expectedSha256": "a" * 64},
        )
        assert code_no_cap == 403
    finally:
        fx_no_read.close()

    fx = _VlServerFixture(tmp_path / "with_read", ["read"])
    try:
        # 2.5 MiB file exercises multi-chunk 1 MiB streaming
        iso_bytes = b"KALI_ISO_BLOCK_" * 175000
        iso_path = fx.root_dir / "kali-test.iso"
        iso_path.write_bytes(iso_bytes)
        expected_hex = hashlib.sha256(iso_bytes).hexdigest()

        (fx.outside_dir / "secret.iso").write_bytes(b"secret outside")
        git_dir = fx.root_dir / ".git"
        git_dir.mkdir(exist_ok=True)
        (git_dir / "config").write_text("[core]\n", encoding="utf-8")

        code_match, resp_match = fx.post(
            "/v1/virtual-lab/verify-sha256",
            {
                "repositoryId": "repo_vl_1",
                "filePath": "kali-test.iso",
                "expectedSha256": expected_hex.upper(),
            },
        )
        assert code_match == 200
        assert resp_match == {
            "filePath": "kali-test.iso",
            "sizeBytes": len(iso_bytes),
            "actualSha256": expected_hex,
            "expectedSha256": expected_hex,
            "matches": True,
        }

        wrong_hex = ("0" if expected_hex[0] != "0" else "1") + expected_hex[1:]
        code_mismatch, resp_mismatch = fx.post(
            "/v1/virtual-lab/verify-sha256",
            {
                "repositoryId": "repo_vl_1",
                "filePath": "kali-test.iso",
                "expectedSha256": wrong_hex,
            },
        )
        assert code_mismatch == 200
        assert resp_mismatch["matches"] is False
        assert resp_mismatch["actualSha256"] == expected_hex

        # Invalid hex -> 400
        code_bad_hex, _ = fx.post(
            "/v1/virtual-lab/verify-sha256",
            {"filePath": "kali-test.iso", "expectedSha256": "not-sha256"},
        )
        assert code_bad_hex == 400

        # Directory -> 400
        subdir = fx.root_dir / "subdir"
        subdir.mkdir()
        code_dir, _ = fx.post(
            "/v1/virtual-lab/verify-sha256",
            {"filePath": "subdir", "expectedSha256": expected_hex},
        )
        assert code_dir == 400

        # Traversal, .git, outside allowlist, UNC -> 403
        for forbidden_path in (
            "../outside/secret.iso",
            ".git/config",
            str(fx.outside_dir / "secret.iso"),
            r"\\server\share\kali.iso",
        ):
            code_forb, _ = fx.post(
                "/v1/virtual-lab/verify-sha256",
                {"filePath": forbidden_path, "expectedSha256": expected_hex},
            )
            assert code_forb == 403

        # Symlink escape -> 403
        link_path = fx.root_dir / "escape.iso"
        try:
            os.symlink(fx.outside_dir / "secret.iso", link_path)
            symlink_ok = True
        except OSError:
            symlink_ok = False
        if symlink_ok:
            code_sym, _ = fx.post(
                "/v1/virtual-lab/verify-sha256",
                {"filePath": "escape.iso", "expectedSha256": expected_hex},
            )
            assert code_sym == 403
    finally:
        fx.close()


def test_compute_virtual_lab_preview_sha256_matches_canonical_json_bytes() -> None:
    args = [
        "VBoxManage",
        "createvm",
        "--name",
        "kali-lab-01",
        "--ostype",
        "Debian_64",
        "--register",
    ]
    digest = compute_virtual_lab_preview_sha256(
        action_type="CREATE_VM",
        plan_id="plan_1",
        vm_name="kali-lab-01",
        network_mode="NAT",
        command_args=args,
    )
    expected_canonical = (
        '{"actionType":"CREATE_VM","planId":"plan_1","vmName":"kali-lab-01",'
        '"networkMode":"NAT","commandArgs":["VBoxManage","createvm","--name",'
        '"kali-lab-01","--ostype","Debian_64","--register"]}'
    )
    assert digest == hashlib.sha256(expected_canonical.encode("utf-8")).hexdigest()


def test_validate_vboxmanage_command_rejects_injection_wrappers_and_bad_flags() -> None:
    # Valid commands pass
    validate_vboxmanage_command(
        "CREATE_VM",
        "kali-01",
        "NAT",
        ["VBoxManage", "createvm", "--name", "kali-01", "--ostype", "Debian_64", "--register"],
    )
    validate_vboxmanage_command(
        "CREATE_SNAPSHOT",
        "kali-01",
        "NAT",
        ["VBoxManage", "snapshot", "kali-01", "take", "clean-base"],
    )
    validate_vboxmanage_command(
        "MODIFY_VM",
        "kali-01",
        "HOST_ONLY",
        [
            "VBoxManage",
            "modifyvm",
            "kali-01",
            "--cpus",
            "4",
            "--memory",
            "8192",
            "--nic1",
            "hostonly",
        ],
    )
    validate_vboxmanage_command(
        "START_VM",
        "kali-01",
        "NAT",
        ["VBoxManage", "startvm", "kali-01", "--type", "headless"],
    )
    validate_vboxmanage_command(
        "STOP_VM",
        "kali-01",
        "NAT",
        ["VBoxManage", "controlvm", "kali-01", "acpipowerbutton"],
    )
    validate_vboxmanage_command(
        "DELETE_VM",
        "kali-01",
        "NAT",
        ["VBoxManage", "unregistervm", "kali-01", "--delete"],
    )

    bad_cases: list[tuple[str, str, str, list[str]]] = [
        # Missing exact VBoxManage prefix
        ("CREATE_VM", "kali-01", "NAT", ["createvm", "--name", "kali-01", "--ostype", "Debian_64"]),
        # Elevation / shell wrappers
        (
            "START_VM",
            "kali-01",
            "NAT",
            ["sudo", "VBoxManage", "startvm", "kali-01"],
        ),
        ("START_VM", "kali-01", "NAT", ["runas", "VBoxManage", "startvm", "kali-01"]),
        ("START_VM", "kali-01", "NAT", ["pkexec", "VBoxManage", "startvm", "kali-01"]),
        ("START_VM", "kali-01", "NAT", ["bash", "-c", "VBoxManage startvm kali-01"]),
        # Shell metacharacters and newlines/NUL
        (
            "START_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "startvm", "kali-01;rm -rf /"],
        ),
        (
            "START_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "startvm", "kali-01\nwhoami"],
        ),
        (
            "START_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "startvm", "kali-01\x00"],
        ),
        # Invalid vmName (flag injection)
        ("START_VM", "--delete", "NAT", ["VBoxManage", "startvm", "--delete"]),
        # Non-allowlisted modifyvm flags / bounds / network mismatch
        (
            "MODIFY_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "modifyvm", "kali-01", "--vrde", "on"],
        ),
        (
            "MODIFY_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "modifyvm", "kali-01", "--cpus", "64"],
        ),
        (
            "MODIFY_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "modifyvm", "kali-01", "--nic1", "bridged"],
        ),
        # Wrong subcommand for actionType
        (
            "START_VM",
            "kali-01",
            "NAT",
            ["VBoxManage", "unregistervm", "kali-01", "--delete"],
        ),
    ]
    for action_type, vm_name, net_mode, args in bad_cases:
        with pytest.raises(AgentError):
            validate_vboxmanage_command(action_type, vm_name, net_mode, args)


def test_execute_returns_503_when_vboxmanage_absent_without_consuming_consent(
    tmp_path: Path,
) -> None:
    fx = _VlServerFixture(
        tmp_path,
        ["read", "vm_manage"],
        executor=_MockVirtualLabExecutor(vbox_path=None),
    )
    try:
        plan = _make_plan()
        cmd = [
            "VBoxManage",
            "createvm",
            "--name",
            plan.vm_name,
            "--ostype",
            "Debian_64",
            "--register",
        ]
        sha = _register_action(
            fx,
            action_id="vl_act_503",
            action_type="CREATE_VM",
            command_args=cmd,
            plan=plan,
            consent_token="atlas_con_vl_unburned_99999",
        )

        code, body = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_act_503",
                "consentToken": "atlas_con_vl_unburned_99999",
                "planId": plan.id,
                "vmName": plan.vm_name,
                "actionType": "CREATE_VM",
                "networkMode": "NAT",
                "commandArgs": cmd,
                "previewSha256": sha,
            },
        )
        assert code == 503
        assert "VBoxManage" in body["message"]
        # Critical invariant: single-use consentToken MUST NOT be consumed when absent!
        assert fx.backend.verify_vl_consent_calls == 0
        assert fx.backend.vl_actions["vl_act_503"].consumed is False
        assert fx.executor.run_calls == []

        audit_text = fx.audit_path.read_text(encoding="utf-8")
        assert "virtual_lab.hypervisor_unavailable" in audit_text
        assert "atlas_con_vl_unburned_99999" not in audit_text
    finally:
        fx.close()


def test_execute_blocks_unconsented_denied_bridged_no_snapshot_and_redacts_audits(
    tmp_path: Path,
) -> None:
    fx = _VlServerFixture(tmp_path, ["read", "vm_manage"])
    try:
        plan_nat = _make_plan(plan_id="plan_nat", network_mode="NAT", bridged_accepted=False)
        plan_bridged_unaccepted = _make_plan(
            plan_id="plan_bridged_bad", network_mode="BRIDGED", bridged_accepted=False
        )

        # 1. Missing consentToken -> 403
        code_no_tok, _ = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "a1",
                "planId": "plan_nat",
                "vmName": "kali-lab-01",
                "actionType": "START_VM",
                "networkMode": "NAT",
                "commandArgs": ["VBoxManage", "startvm", "kali-lab-01", "--type", "headless"],
            },
        )
        assert code_no_tok == 403

        # 2. Denied action -> 403
        start_cmd = ["VBoxManage", "startvm", "kali-lab-01", "--type", "headless"]
        sha_denied = _register_action(
            fx,
            action_id="vl_denied",
            action_type="START_VM",
            command_args=start_cmd,
            plan=plan_nat,
            consent_token="atlas_con_vl_denied_secret_111",
            approved=False,
        )
        code_den, _ = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_denied",
                "consentToken": "atlas_con_vl_denied_secret_111",
                "planId": plan_nat.id,
                "vmName": plan_nat.vm_name,
                "actionType": "START_VM",
                "networkMode": "NAT",
                "commandArgs": start_cmd,
                "previewSha256": sha_denied,
            },
        )
        assert code_den == 403

        # 3. Preview mismatch -> 403 before consent call
        pre_calls = fx.backend.verify_vl_consent_calls
        code_mismatch, _ = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_denied",
                "consentToken": "atlas_con_vl_denied_secret_111",
                "planId": plan_nat.id,
                "vmName": plan_nat.vm_name,
                "actionType": "START_VM",
                "networkMode": "NAT",
                "commandArgs": start_cmd,
                "previewSha256": "f" * 64,
            },
        )
        assert code_mismatch == 403
        assert fx.backend.verify_vl_consent_calls == pre_calls

        # 4. BRIDGED without bridgedWarningAccepted -> 403
        sha_bridged = _register_action(
            fx,
            action_id="vl_bridged_bad",
            action_type="START_VM",
            command_args=start_cmd,
            plan=plan_bridged_unaccepted,
            consent_token="atlas_vl_con_secret_bridged_222",
        )
        code_bridged, _ = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_bridged_bad",
                "consentToken": "atlas_vl_con_secret_bridged_222",
                "planId": plan_bridged_unaccepted.id,
                "vmName": plan_bridged_unaccepted.vm_name,
                "actionType": "START_VM",
                "networkMode": "BRIDGED",
                "commandArgs": start_cmd,
                "previewSha256": sha_bridged,
            },
        )
        assert code_bridged == 403

        # 5. MODIFY_VM and DELETE_VM without snapshot (snapshotCount=0) -> 409 Conflict
        mod_cmd = ["VBoxManage", "modifyvm", plan_nat.vm_name, "--cpus", "4"]
        sha_mod = _register_action(
            fx,
            action_id="vl_mod_nosnap",
            action_type="MODIFY_VM",
            command_args=mod_cmd,
            plan=plan_nat,
            snapshot_count=0,
            consent_token="atlas_con_vl_mod_nosnap_333",
        )
        code_mod_nosnap, _ = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_mod_nosnap",
                "consentToken": "atlas_con_vl_mod_nosnap_333",
                "planId": plan_nat.id,
                "vmName": plan_nat.vm_name,
                "actionType": "MODIFY_VM",
                "networkMode": "NAT",
                "commandArgs": mod_cmd,
                "previewSha256": sha_mod,
            },
        )
        assert code_mod_nosnap == 409

        del_cmd = ["VBoxManage", "unregistervm", plan_nat.vm_name, "--delete"]
        sha_del = _register_action(
            fx,
            action_id="vl_del_nosnap",
            action_type="DELETE_VM",
            command_args=del_cmd,
            plan=plan_nat,
            snapshot_count=0,
            consent_token="atlas_con_vl_del_nosnap_444",
        )
        code_del_nosnap, _ = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_del_nosnap",
                "consentToken": "atlas_con_vl_del_nosnap_444",
                "planId": plan_nat.id,
                "vmName": plan_nat.vm_name,
                "actionType": "DELETE_VM",
                "networkMode": "NAT",
                "commandArgs": del_cmd,
                "previewSha256": sha_del,
            },
        )
        assert code_del_nosnap == 409

        # None of those blocked actions ever ran VBoxManage!
        assert fx.executor.run_calls == []

        audit_raw = fx.audit_path.read_text(encoding="utf-8")
        assert "atlas_dev_vl_token_12345" not in audit_raw
        assert "atlas_con_vl_denied_secret_111" not in audit_raw
        assert "atlas_vl_con_secret_bridged_222" not in audit_raw
        assert "atlas_con_vl_mod_nosnap_333" not in audit_raw
        assert "atlas_con_vl_del_nosnap_444" not in audit_raw
        for line in audit_raw.splitlines():
            json.loads(line)
    finally:
        fx.close()


def test_execute_requires_vm_manage_capability_and_runs_consented_lifecycle(
    tmp_path: Path,
) -> None:
    fx_no_cap = _VlServerFixture(tmp_path / "no_vm_cap", ["read"])
    try:
        code_no_cap, _ = fx_no_cap.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "act_1",
                "consentToken": "atlas_con_vl_1",
                "planId": "plan_1",
                "vmName": "kali-lab-01",
                "actionType": "START_VM",
                "networkMode": "NAT",
                "commandArgs": ["VBoxManage", "startvm", "kali-lab-01"],
            },
        )
        assert code_no_cap == 403
        assert fx_no_cap.executor.run_calls == []
    finally:
        fx_no_cap.close()

    fx = _VlServerFixture(tmp_path / "vm_cap", ["read", "vm_manage"])
    try:
        plan = _make_plan(plan_id="plan_ok", vm_name="kali-lab-01", network_mode="NAT")
        plan_bridged = _make_plan(
            plan_id="plan_bridged_ok",
            vm_name="kali-bridged-01",
            network_mode="BRIDGED",
            bridged_accepted=True,
        )

        cases: list[tuple[str, str, VirtualLabPlanInfo, str | None, list[str], int]] = [
            (
                "act_create",
                "CREATE_VM",
                plan,
                None,
                [
                    "VBoxManage",
                    "createvm",
                    "--name",
                    plan.vm_name,
                    "--ostype",
                    "Debian_64",
                    "--register",
                ],
                0,
            ),
            (
                "act_snap",
                "CREATE_SNAPSHOT",
                plan,
                None,
                ["VBoxManage", "snapshot", plan.vm_name, "take", "baseline-01"],
                0,
            ),
            (
                "act_mod",
                "MODIFY_VM",
                plan,
                "HOST_ONLY",
                [
                    "VBoxManage",
                    "modifyvm",
                    plan.vm_name,
                    "--cpus",
                    "4",
                    "--memory",
                    "8192",
                    "--nic1",
                    "hostonly",
                ],
                1,
            ),
            (
                "act_start",
                "START_VM",
                plan,
                None,
                ["VBoxManage", "startvm", plan.vm_name, "--type", "headless"],
                1,
            ),
            (
                "act_start_bridged",
                "START_VM",
                plan_bridged,
                None,
                ["VBoxManage", "startvm", plan_bridged.vm_name, "--type", "headless"],
                0,
            ),
            (
                "act_stop",
                "STOP_VM",
                plan,
                None,
                ["VBoxManage", "controlvm", plan.vm_name, "acpipowerbutton"],
                1,
            ),
            (
                "act_del",
                "DELETE_VM",
                plan,
                None,
                ["VBoxManage", "unregistervm", plan.vm_name, "--delete"],
                1,
            ),
        ]

        for act_id, act_type, act_plan, eff_net, cmd, snap_cnt in cases:
            token = f"atlas_con_vl_{act_id}"
            sha = _register_action(
                fx,
                action_id=act_id,
                action_type=act_type,
                command_args=cmd,
                plan=act_plan,
                network_mode_for_hash=eff_net,
                snapshot_count=snap_cnt,
                consent_token=token,
            )
            req_body = {
                "actionId": act_id,
                "consentToken": token,
                "planId": act_plan.id,
                "vmName": act_plan.vm_name,
                "actionType": act_type,
                "networkMode": eff_net or act_plan.network_mode,
                "commandArgs": cmd,
                "previewSha256": sha,
            }
            code, resp = fx.post("/v1/virtual-lab/actions/execute", req_body)
            assert code == 200
            assert resp["actionId"] == act_id
            assert resp["exitCode"] == 0
            assert resp["reportSynced"] is True
            assert resp["previewSha256"] == sha

            # Replay with same single-use consentToken must be rejected (403)
            replay_code, _ = fx.post("/v1/virtual-lab/actions/execute", req_body)
            assert replay_code == 403

        assert len(fx.executor.run_calls) == len(cases)
        for idx, (_, _, _, _, cmd, _) in enumerate(cases):
            ran_args, _ = fx.executor.run_calls[idx]
            assert ran_args == [fx.executor.vbox_path, *cmd[1:]]

        assert len(fx.backend.vl_reports) == len(cases)
        assert len(fx.backend.synced_audits) == len(cases)
    finally:
        fx.close()


def test_http_backend_client_virtual_lab_endpoints_over_loopback() -> None:
    captured: list[tuple[str, str, dict[str, Any]]] = []
    sha = "a" * 64

    verify_resp = json.dumps(
        {
            "approved": True,
            "action": {
                "id": "vl_act_http_1",
                "workspaceId": "ws_1",
                "planId": "plan_1",
                "deviceId": "dev_1",
                "requestedByUserId": "usr_1",
                "actionType": "CREATE_VM",
                "status": "APPROVED",
                "commandArgs": [
                    "VBoxManage",
                    "createvm",
                    "--name",
                    "kali-lab-01",
                    "--ostype",
                    "Debian_64",
                    "--register",
                ],
                "previewText": (
                    "VBoxManage createvm --name kali-lab-01 --ostype Debian_64 --register"
                ),
                "previewSha256": sha,
            },
            "plan": {
                "id": "plan_1",
                "workspaceId": "ws_1",
                "createdByUserId": "usr_1",
                "name": "Kali Lab",
                "vmName": "kali-lab-01",
                "guestOs": "Debian_64",
                "cpuCount": 2,
                "memoryMb": 4096,
                "diskGb": 40,
                "networkMode": "NAT",
                "status": "DRAFT",
                "bridgedWarningAccepted": False,
            },
            "snapshotCount": 0,
        }
    ).encode("utf-8")

    class _Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length)
            captured.append((self.path, self.headers.get("Authorization", ""), json.loads(raw)))
            if self.path.endswith("/verify-consent"):
                body = verify_resp
            else:
                body = b'{"id":"vl_act_http_1","status":"EXECUTED"}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:  # noqa: A002
            return None

    srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
    port = int(srv.server_address[1])

    def _serve_two() -> None:
        srv.handle_request()
        srv.handle_request()

    t = threading.Thread(target=_serve_two, daemon=True)
    t.start()

    client = HttpBackendClient(f"http://127.0.0.1:{port}", 3)
    try:
        res = client.verify_virtual_lab_consent(
            "atlas_dev_tok",
            "vl_act_http_1",
            "atlas_con_tok",
            sha,
        )
        assert res.approved is True
        assert res.plan.vm_name == "kali-lab-01"
        assert res.snapshot_count == 0

        client.report_virtual_lab_action(
            "atlas_dev_tok",
            "vl_act_http_1",
            ReportVirtualLabExecutionRequest(
                consent_token="atlas_con_tok",
                preview_sha256=sha,
                execution_status="EXECUTED",
                exit_code=0,
                stdout="ok",
                stderr="",
            ),
        )
    finally:
        t.join(timeout=5)
        srv.server_close()

    assert len(captured) == 2
    assert captured[0][0] == "/local-agent/device/virtual-lab/actions/vl_act_http_1/verify-consent"
    assert captured[0][1] == "Bearer atlas_dev_tok"
    assert captured[0][2] == {"consentToken": "atlas_con_tok", "previewSha256": sha}
    assert captured[1][0] == "/local-agent/device/virtual-lab/actions/vl_act_http_1/complete"
    assert captured[1][2]["executionStatus"] == "EXECUTED"
    assert "errorMessage" not in captured[1][2]


def test_vm_manage_fails_closed_before_execution_when_audit_log_unwritable(
    tmp_path: Path,
) -> None:
    fx = _VlServerFixture(tmp_path, ["read", "vm_manage"])
    try:
        # Point audit log at an existing directory so audit.record() fails with OSError/AgentError
        bad_audit_dir = tmp_path / "audit_is_a_dir"
        bad_audit_dir.mkdir()
        fx.server.audit._path = bad_audit_dir

        plan = _make_plan(plan_id="plan_audit_fail", vm_name="kali-audit-fail")
        args = [
            "VBoxManage",
            "createvm",
            "--name",
            "kali-audit-fail",
            "--ostype",
            "Debian_64",
            "--register",
        ]
        sha = _register_action(
            fx,
            action_id="vl_act_audit_fail",
            action_type="CREATE_VM",
            command_args=args,
            plan=plan,
        )
        code, resp = fx.post(
            "/v1/virtual-lab/actions/execute",
            {
                "actionId": "vl_act_audit_fail",
                "planId": plan.id,
                "vmName": plan.vm_name,
                "networkMode": "NAT",
                "actionType": "CREATE_VM",
                "commandArgs": args,
                "consentToken": _DEFAULT_CONSENT_TOKEN,
                "previewSha256": sha,
            },
        )
        assert code == 500
        assert "audit" in resp["message"].lower()
        assert fx.executor.run_calls == []
    finally:
        fx.close()
