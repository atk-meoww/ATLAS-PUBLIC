"""Virtual Lab host inspection, streaming SHA-256 verification, and consent-gated VBoxManage."""

from __future__ import annotations

import contextlib
import ctypes
import hashlib
import hmac
import json
import os
import re
import shutil
import stat
import subprocess
import sys
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

from atlas_local_agent.audit import redact_secrets
from atlas_local_agent.backend import (
    BackendClient,
    DeviceSession,
    ReportVirtualLabExecutionRequest,
)
from atlas_local_agent.config import AgentConfig
from atlas_local_agent.errors import AgentError, ErrorCode
from atlas_local_agent.path_guard import resolve_existing_path

VIRTUAL_LAB_NAME_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$")
GUEST_OS_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
SHA256_HEX_PATTERN = re.compile(r"^[0-9a-fA-F]{64}$")
VIRTUAL_LAB_CONSENT_TOKEN_PATTERN = re.compile(r"\b(?:atlas_vl_con|atlas_vlc)_[A-Za-z0-9_-]{4,}\b")

VALID_VIRTUAL_LAB_ACTIONS: frozenset[str] = frozenset(
    {
        "CREATE_VM",
        "CREATE_SNAPSHOT",
        "MODIFY_VM",
        "START_VM",
        "STOP_VM",
        "DELETE_VM",
    }
)

VALID_NETWORK_MODES: frozenset[str] = frozenset(
    {
        "NAT",
        "HOST_ONLY",
        "INTERNAL",
        "BRIDGED",
    }
)

_NIC1_TO_NETWORK_MODE: dict[str, str] = {
    "nat": "NAT",
    "hostonly": "HOST_ONLY",
    "intnet": "INTERNAL",
    "bridged": "BRIDGED",
}

_BLOCKED_ELEVATION_OR_SHELL: frozenset[str] = frozenset(
    {
        "sh",
        "bash",
        "zsh",
        "fish",
        "dash",
        "ksh",
        "csh",
        "tcsh",
        "cmd",
        "powershell",
        "pwsh",
        "wscript",
        "cscript",
        "mshta",
        "sudo",
        "su",
        "doas",
        "pkexec",
        "runas",
    }
)

_SHELL_METACHARS = frozenset("|;&`$><")
_SHA256_CHUNK_BYTES = 1024 * 1024  # 1 MiB streaming chunks


@dataclass(slots=True, frozen=True)
class CommandResult:
    exit_code: int
    stdout: bytes
    stderr: bytes


class VirtualLabExecutor(Protocol):
    """Abstraction for locating and executing VBoxManage / read-only OS probes."""

    def which(self, executable: str) -> str | None: ...

    def run(self, args: list[str], timeout_secs: int) -> CommandResult: ...


class DefaultVirtualLabExecutor:
    """Production executor backed by real ``shutil.which`` and ``subprocess.run(shell=False)``."""

    def which(self, executable: str) -> str | None:
        return shutil.which(executable)

    def run(self, args: list[str], timeout_secs: int) -> CommandResult:
        proc = subprocess.run(  # noqa: S603
            args,
            shell=False,
            capture_output=True,
            timeout=timeout_secs,
            check=False,
        )
        return CommandResult(
            exit_code=int(proc.returncode),
            stdout=proc.stdout,
            stderr=proc.stderr,
        )


class _MemoryStatusEx(ctypes.Structure):
    _fields_ = [
        ("dwLength", ctypes.c_ulong),
        ("dwMemoryLoad", ctypes.c_ulong),
        ("ullTotalPhys", ctypes.c_ulonglong),
        ("ullAvailPhys", ctypes.c_ulonglong),
        ("ullTotalPageFile", ctypes.c_ulonglong),
        ("ullAvailPageFile", ctypes.c_ulonglong),
        ("ullTotalVirtual", ctypes.c_ulonglong),
        ("ullAvailVirtual", ctypes.c_ulonglong),
        ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
    ]


class AuditCallback(Protocol):
    def record_denial(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        err: AgentError,
    ) -> None: ...

    def record_executing(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
    ) -> None: ...

    def record_allow(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
        device_token: str,
    ) -> None: ...

    def record_allow_strict(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
        device_token: str,
    ) -> None: ...


def redact_virtual_lab_text(text: str) -> str:
    scrubbed = redact_secrets(text)
    return VIRTUAL_LAB_CONSENT_TOKEN_PATTERN.sub("[REDACTED]", scrubbed)


def _truncate_utf8(raw_bytes: bytes, max_bytes: int) -> str:
    sliced = raw_bytes[:max_bytes] if len(raw_bytes) > max_bytes else raw_bytes
    return sliced.decode("utf-8", errors="replace")


def _require_capability(session: DeviceSession, required: str) -> None:
    combined = [*session.capabilities, *session.device.capabilities]
    if not any(cap.lower() == required.lower() for cap in combined):
        raise AgentError.forbidden(f"Device lacks required capability '{required}'")


def _get_opt_str(obj: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, str):
            return val
    return None


def _get_memory_mb() -> tuple[int, int]:
    if os.name == "nt":
        windll = getattr(ctypes, "windll", None)
        if windll is not None:
            mem_status = _MemoryStatusEx()
            mem_status.dwLength = ctypes.sizeof(_MemoryStatusEx)
            if windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(mem_status)):
                total_mb = int(mem_status.ullTotalPhys // (1024 * 1024))
                avail_mb = int(mem_status.ullAvailPhys // (1024 * 1024))
                return total_mb, avail_mb
        return 0, 0

    meminfo_path = Path("/proc/meminfo")
    if meminfo_path.is_file():
        try:
            content = meminfo_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return 0, 0
        total_kb = 0
        avail_kb: int | None = None
        free_kb = 0
        for line in content.splitlines():
            parts = line.split()
            if len(parts) < 2 or not parts[1].isdigit():
                continue
            key = parts[0].rstrip(":")
            val_kb = int(parts[1], 10)
            if key == "MemTotal":
                total_kb = val_kb
            elif key == "MemAvailable":
                avail_kb = val_kb
            elif key == "MemFree":
                free_kb = val_kb
        effective_avail_kb = avail_kb if avail_kb is not None else free_kb
        return total_kb // 1024, effective_avail_kb // 1024

    return 0, 0


def _probe_hypervisors(executor: VirtualLabExecutor, timeout_secs: int) -> dict[str, Any]:
    vbox_path = executor.which("VBoxManage")
    vbox_version: str | None = None
    vbox_available = vbox_path is not None
    if vbox_path is not None:
        try:
            res = executor.run([vbox_path, "--version"], min(max(timeout_secs, 5), 10))
            if res.exit_code == 0:
                parsed_ver = res.stdout.decode("utf-8", errors="replace").strip()
                vbox_version = parsed_ver or None
        except (OSError, subprocess.SubprocessError):
            vbox_version = None

    hyper_v_available: bool | None = None
    hyper_v_status: str | None = None
    if os.name == "nt":
        sc_path = executor.which("sc")
        if sc_path is not None:
            try:
                res = executor.run([sc_path, "query", "vmms"], min(max(timeout_secs, 5), 10))
                combined = (res.stdout + b"\n" + res.stderr).decode("utf-8", errors="replace")
                upper = combined.upper()
                if "RUNNING" in upper:
                    hyper_v_available = True
                    hyper_v_status = "RUNNING"
                elif "STOPPED" in upper:
                    hyper_v_available = False
                    hyper_v_status = "STOPPED"
                elif res.exit_code != 0 or "1060" in combined:
                    hyper_v_available = False
                    hyper_v_status = "Not installed or service unavailable"
                else:
                    hyper_v_available = False
                    hyper_v_status = "Unknown"
            except (OSError, subprocess.SubprocessError):
                hyper_v_available = False
                hyper_v_status = "Unavailable"
        else:
            hyper_v_available = False
            hyper_v_status = "sc utility not found"

    return {
        "virtualBoxAvailable": vbox_available,
        "vboxManagePath": vbox_path,
        "vboxManageVersion": vbox_version,
        "hyperVAvailable": hyper_v_available,
        "hyperVStatus": hyper_v_status,
    }


def compute_virtual_lab_preview_sha256(
    action_type: str,
    plan_id: str,
    vm_name: str,
    network_mode: str,
    command_args: list[str],
) -> str:
    """Compute canonical SHA-256 hex matching NestJS ``JSON.stringify`` byte-for-byte."""
    canonical = json.dumps(
        {
            "actionType": action_type,
            "planId": plan_id,
            "vmName": vm_name,
            "networkMode": network_mode,
            "commandArgs": list(command_args),
        },
        separators=(",", ":"),
        ensure_ascii=False,
        sort_keys=False,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _executable_basename(program: str) -> str:
    file_name = Path(program.replace("\\", "/")).name
    lower = file_name.lower()
    for ext in (".exe", ".cmd", ".bat", ".com"):
        if lower.endswith(ext):
            return lower[: -len(ext)]
    return lower


def validate_vboxmanage_command(
    action_type: str,
    vm_name: str,
    network_mode: str,
    command_args: list[str],
) -> None:
    """Validate ``VBoxManage`` commandArgs per actionType without shell or flag injection."""
    if action_type not in VALID_VIRTUAL_LAB_ACTIONS:
        raise AgentError.bad_request(f"Unsupported Virtual Lab actionType '{action_type}'")
    if network_mode not in VALID_NETWORK_MODES:
        raise AgentError.bad_request(f"Unsupported Virtual Lab networkMode '{network_mode}'")
    if not VIRTUAL_LAB_NAME_PATTERN.fullmatch(vm_name):
        raise AgentError.bad_request(
            "vmName must start with an alphanumeric character and contain only [A-Za-z0-9._-]"
        )

    if not command_args:
        raise AgentError.bad_request("commandArgs must not be empty")

    for arg in command_args:
        if "\0" in arg or "\r" in arg or "\n" in arg:
            raise AgentError.forbidden("Command arguments must not contain null bytes or newlines")
        if any(ch in _SHELL_METACHARS for ch in arg):
            raise AgentError.forbidden("Command arguments must not contain shell metacharacters")

    first = command_args[0]
    if _executable_basename(first) in _BLOCKED_ELEVATION_OR_SHELL:
        raise AgentError.forbidden(
            f"Shell or privilege-escalation wrapper '{first}' is strictly forbidden"
        )
    if first != "VBoxManage":
        raise AgentError.forbidden("commandArgs[0] must be exact 'VBoxManage'")

    if len(command_args) < 3:
        raise AgentError.bad_request("VBoxManage commandArgs must include subcommand and vmName")

    subcmd = command_args[1]
    target_vm = command_args[2]

    if action_type == "CREATE_VM":
        if subcmd != "createvm":
            raise AgentError.forbidden("CREATE_VM only allows 'createvm' subcommand")
        # Expect: ["VBoxManage", "createvm", "--name", vmName, "--ostype", guestOs, "--register"]
        if len(command_args) not in (6, 7):
            raise AgentError.forbidden("Unexpected argument count for VBoxManage createvm")
        if command_args[2] != "--name" or command_args[3] != vm_name:
            raise AgentError.forbidden("createvm --name must match plan vmName")
        if command_args[4] != "--ostype" or not GUEST_OS_PATTERN.fullmatch(command_args[5]):
            raise AgentError.forbidden("createvm requires a valid --ostype identifier")
        if len(command_args) == 7 and command_args[6] != "--register":
            raise AgentError.forbidden("Unsupported flag in VBoxManage createvm")
        return

    if target_vm != vm_name:
        raise AgentError.forbidden(
            f"VBoxManage target '{target_vm}' does not match vmName '{vm_name}'"
        )

    if action_type == "CREATE_SNAPSHOT":
        if (
            len(command_args) != 5
            or subcmd != "snapshot"
            or command_args[3] != "take"
            or not VIRTUAL_LAB_NAME_PATTERN.fullmatch(command_args[4])
        ):
            raise AgentError.forbidden(
                "CREATE_SNAPSHOT only allows 'VBoxManage snapshot <vmName> take <snapshotName>'"
            )
        return

    if action_type == "MODIFY_VM":
        if subcmd != "modifyvm" or len(command_args) < 5 or (len(command_args) - 3) % 2 != 0:
            raise AgentError.forbidden(
                "MODIFY_VM only allows 'VBoxManage modifyvm <vmName>' with bounded flag pairs"
            )
        seen_flags: set[str] = set()
        idx = 3
        while idx < len(command_args):
            flag = command_args[idx]
            val = command_args[idx + 1]
            if flag in seen_flags:
                raise AgentError.forbidden(f"Duplicate modifyvm flag '{flag}'")
            seen_flags.add(flag)
            if flag == "--cpus":
                if not val.isdigit() or not (1 <= int(val, 10) <= 16):
                    raise AgentError.forbidden("modifyvm --cpus must be an integer in 1..16")
            elif flag == "--memory":
                if not val.isdigit() or not (512 <= int(val, 10) <= 65536):
                    raise AgentError.forbidden("modifyvm --memory must be an integer in 512..65536")
            elif flag == "--nic1":
                mapped_mode = _NIC1_TO_NETWORK_MODE.get(val)
                if mapped_mode is None or mapped_mode != network_mode:
                    raise AgentError.forbidden(
                        "modifyvm --nic1 value must match the approved networkMode"
                    )
            else:
                raise AgentError.forbidden(f"Non-allowlisted modifyvm flag '{flag}' rejected")
            idx += 2
        return

    if action_type == "START_VM":
        if subcmd != "startvm":
            raise AgentError.forbidden("START_VM only allows 'startvm' subcommand")
        if len(command_args) == 3:
            return
        if len(command_args) == 5 and command_args[3] == "--type" and command_args[4] == "headless":
            return
        raise AgentError.forbidden(
            "START_VM only allows 'VBoxManage startvm <vmName> [--type headless]'"
        )

    if action_type == "STOP_VM":
        if len(command_args) != 4 or subcmd != "controlvm" or command_args[3] != "acpipowerbutton":
            raise AgentError.forbidden(
                "STOP_VM only allows 'VBoxManage controlvm <vmName> acpipowerbutton'"
            )
        return

    if action_type == "DELETE_VM":
        if len(command_args) != 4 or subcmd != "unregistervm" or command_args[3] != "--delete":
            raise AgentError.forbidden(
                "DELETE_VM only allows 'VBoxManage unregistervm <vmName> --delete'"
            )
        return


def handle_host_resources(
    *,
    session: DeviceSession,
    payload: dict[str, Any],
    device_token: str,
    config: AgentConfig,
    executor: VirtualLabExecutor,
    audit: AuditCallback,
) -> dict[str, Any]:
    """Read-only host CPU/RAM/disk/hypervisor check requiring 'read' capability."""
    try:
        _require_capability(session, "read")
    except AgentError as err:
        audit.record_denial(session, "virtual_lab.host_resources", "HOST_RESOURCES", None, err)
        raise

    repository_id = _get_opt_str(payload, ("repositoryId", "repository_id"))
    raw_target = _get_opt_str(payload, ("targetPath", "target_path"))
    trimmed_target = raw_target.strip() if raw_target else ""

    audit_target: str | None = None
    if trimmed_target:
        try:
            resolved = resolve_existing_path(
                session.allowlists, repository_id, trimmed_target, True
            )
        except AgentError as err:
            audit.record_denial(
                session, "virtual_lab.host_resources", "HOST_RESOURCES", trimmed_target, err
            )
            raise
        disk_probe_path = (
            resolved.resolved_path
            if resolved.resolved_path.is_dir()
            else resolved.resolved_path.parent
        )
        audit_target = resolved.relative_repo_path
    else:
        if os.name == "nt":
            sys_drive = os.environ.get("SYSTEMDRIVE", "C:").strip() or "C:"
            disk_probe_path = Path(f"{sys_drive}\\")
        else:
            disk_probe_path = Path("/")

    cpu_cores = int(os.cpu_count() or 0)
    total_memory_mb, available_memory_mb = _get_memory_mb()

    try:
        usage = shutil.disk_usage(disk_probe_path)
        total_disk_gb = round(usage.total / (1024**3), 2)
        free_disk_gb = round(usage.free / (1024**3), 2)
    except OSError:
        total_disk_gb = 0.0
        free_disk_gb = 0.0

    hypervisor = _probe_hypervisors(executor, config.io_timeout_secs)

    warnings: list[str] = []
    if cpu_cores < 4:
        warnings.append(f"Host reports {cpu_cores} CPU core(s) (< 4 recommended for VM workloads).")
    if total_memory_mb < 8192:
        warnings.append(
            f"Host total RAM is {total_memory_mb} MB (< 8192 MB recommended for VM isolation)."
        )
    if available_memory_mb < 4096:
        warnings.append(
            f"Host available RAM is {available_memory_mb} MB (< 4096 MB free recommended)."
        )
    if free_disk_gb < 25.0:
        warnings.append(
            f"Free disk space is {free_disk_gb} GB (< 25 GB recommended for Kali VM images)."
        )
    if not hypervisor["virtualBoxAvailable"]:
        warnings.append(
            "VirtualBox (VBoxManage) is not available on PATH; "
            "ATLAS never installs hypervisors or modifies host OS automatically."
        )

    checked_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")

    audit.record_allow(
        session,
        "virtual_lab.host_resources",
        "HOST_RESOURCES",
        audit_target,
        f"Inspected host resources (virtualBoxAvailable={hypervisor['virtualBoxAvailable']})",
        device_token,
    )

    return {
        "platform": sys.platform,
        "cpuCores": cpu_cores,
        "totalMemoryMb": total_memory_mb,
        "availableMemoryMb": available_memory_mb,
        "freeDiskGb": free_disk_gb,
        "totalDiskGb": total_disk_gb,
        "hypervisor": hypervisor,
        "warnings": warnings,
        "checkedAt": checked_at,
    }


def handle_verify_sha256(
    *,
    session: DeviceSession,
    payload: dict[str, Any],
    device_token: str,
    audit: AuditCallback,
) -> dict[str, Any]:
    """Read-only streaming SHA-256 verification inside an active allowlisted directory."""
    try:
        _require_capability(session, "read")
    except AgentError as err:
        audit.record_denial(session, "virtual_lab.verify_sha256", "VERIFY_SHA256", None, err)
        raise

    repository_id = _get_opt_str(payload, ("repositoryId", "repository_id"))
    raw_file_path = _get_opt_str(payload, ("filePath", "file_path", "path"))
    if raw_file_path is None or not raw_file_path.strip():
        raise AgentError.bad_request("filePath is required")

    raw_expected = _get_opt_str(payload, ("expectedSha256", "expected_sha256"))
    if raw_expected is None or not SHA256_HEX_PATTERN.fullmatch(raw_expected.strip()):
        raise AgentError.bad_request("expectedSha256 must be a valid 64-character hex digest")
    expected_lower = raw_expected.strip().lower()

    try:
        resolved = resolve_existing_path(session.allowlists, repository_id, raw_file_path, False)
    except AgentError as err:
        audit.record_denial(
            session, "virtual_lab.verify_sha256", "VERIFY_SHA256", raw_file_path, err
        )
        raise

    try:
        st = os.lstat(resolved.resolved_path)
    except OSError as exc:
        denial = AgentError.forbidden(f"Failed to inspect target file: {exc}")
        audit.record_denial(
            session,
            "virtual_lab.verify_sha256",
            "VERIFY_SHA256",
            resolved.relative_repo_path,
            denial,
        )
        raise denial from exc

    if not stat.S_ISREG(st.st_mode):
        denial = AgentError.bad_request("Target path for verify-sha256 must be a regular file")
        audit.record_denial(
            session,
            "virtual_lab.verify_sha256",
            "VERIFY_SHA256",
            resolved.relative_repo_path,
            denial,
        )
        raise denial

    digest = hashlib.sha256()
    total_read = 0
    try:
        with resolved.resolved_path.open("rb") as fh:
            while True:
                chunk = fh.read(_SHA256_CHUNK_BYTES)
                if not chunk:
                    break
                digest.update(chunk)
                total_read += len(chunk)
    except OSError as exc:
        raise AgentError.internal(f"Failed streaming file for SHA-256 verification: {exc}") from exc

    actual_sha256 = digest.hexdigest().lower()
    matches = hmac.compare_digest(actual_sha256, expected_lower)

    audit.record_allow(
        session,
        "virtual_lab.verify_sha256",
        "VERIFY_SHA256",
        resolved.relative_repo_path,
        f"Verified SHA-256 ({total_read} bytes, matches={matches})",
        device_token,
    )

    return {
        "filePath": resolved.relative_repo_path,
        "sizeBytes": total_read,
        "actualSha256": actual_sha256,
        "expectedSha256": expected_lower,
        "matches": matches,
    }


def handle_virtual_lab_action_execute(
    *,
    session: DeviceSession,
    payload: dict[str, Any],
    device_token: str,
    config: AgentConfig,
    backend: BackendClient,
    executor: VirtualLabExecutor,
    audit: AuditCallback,
) -> dict[str, Any]:
    """Consent-gated, snapshot-verified VBoxManage execution requiring 'vm_manage' capability."""
    action_type_raw = _get_opt_str(payload, ("actionType", "action_type"))
    action_type = action_type_raw.strip().upper() if action_type_raw else ""
    vm_name_raw = _get_opt_str(payload, ("vmName", "vm_name"))
    vm_name = vm_name_raw.strip() if vm_name_raw else ""

    # 1. Require 'vm_manage' capability first.
    try:
        _require_capability(session, "vm_manage")
    except AgentError as err:
        audit.record_denial(
            session,
            "virtual_lab.denied_capability",
            action_type or None,
            vm_name or None,
            err,
        )
        raise

    # 2. Validate input fields strictly before touching consent or hypervisor.
    action_id_raw = _get_opt_str(payload, ("actionId", "action_id"))
    action_id = action_id_raw.strip() if action_id_raw and action_id_raw.strip() else None

    consent_raw = _get_opt_str(payload, ("consentToken", "consent_token"))
    consent_token = consent_raw.strip() if consent_raw and consent_raw.strip() else None

    plan_id_raw = _get_opt_str(payload, ("planId", "plan_id"))
    plan_id = plan_id_raw.strip() if plan_id_raw and plan_id_raw.strip() else None

    network_mode_raw = _get_opt_str(payload, ("networkMode", "network_mode"))
    network_mode = network_mode_raw.strip().upper() if network_mode_raw else ""

    raw_cmd_args = payload.get("commandArgs", payload.get("command_args"))
    if not isinstance(raw_cmd_args, list) or not all(isinstance(x, str) for x in raw_cmd_args):
        denial = AgentError.bad_request("commandArgs must be a list of strings")
        audit.record_denial(
            session, "virtual_lab.invalid_request", action_type or None, vm_name or None, denial
        )
        raise denial
    command_args: list[str] = list(raw_cmd_args)

    if not action_type or not vm_name or not plan_id or not network_mode:
        denial = AgentError.bad_request(
            "actionType, planId, vmName, networkMode, and commandArgs are required"
        )
        audit.record_denial(
            session, "virtual_lab.invalid_request", action_type or None, vm_name or None, denial
        )
        raise denial

    try:
        validate_vboxmanage_command(action_type, vm_name, network_mode, command_args)
    except AgentError as err:
        audit.record_denial(session, "virtual_lab.blocked_command", action_type, vm_name, err)
        raise

    if action_id is None or consent_token is None:
        denial = AgentError.forbidden(
            "Explicit human consent (actionId + consentToken) is required before VM execution"
        )
        audit.record_denial(session, "virtual_lab.missing_consent", action_type, vm_name, denial)
        raise denial

    computed_preview_sha256 = compute_virtual_lab_preview_sha256(
        action_type=action_type,
        plan_id=plan_id,
        vm_name=vm_name,
        network_mode=network_mode,
        command_args=command_args,
    )

    caller_sha = _get_opt_str(payload, ("previewSha256", "preview_sha256"))
    if caller_sha is not None:
        trimmed_sha = caller_sha.strip().lower()
        if not SHA256_HEX_PATTERN.fullmatch(trimmed_sha) or not hmac.compare_digest(
            trimmed_sha, computed_preview_sha256
        ):
            denial = AgentError.forbidden(
                "Client previewSha256 does not match canonicalized Virtual Lab action preview"
            )
            audit.record_denial(
                session, "virtual_lab.preview_mismatch", action_type, vm_name, denial
            )
            raise denial

    # 3. Honest hypervisor check BEFORE consuming single-use consentToken!
    vboxmanage_path = executor.which("VBoxManage")
    if vboxmanage_path is None:
        unavailable_err = AgentError.service_unavailable(
            "VBoxManage not available on this host; ATLAS never installs hypervisors automatically"
        )
        audit.record_denial(
            session, "virtual_lab.hypervisor_unavailable", action_type, vm_name, unavailable_err
        )
        raise unavailable_err

    # 4. Verify and consume single-use consent via live backend.
    try:
        verified = backend.verify_virtual_lab_consent(
            device_token,
            action_id,
            consent_token,
            computed_preview_sha256,
        )
    except AgentError as err:
        denial_err = (
            err
            if err.code is ErrorCode.UNAUTHORIZED
            else AgentError.forbidden(
                redact_virtual_lab_text(
                    f"Virtual Lab consent verification denied execution: {err.message}"
                )
            )
        )
        audit.record_denial(
            session, "virtual_lab.consent_rejected", action_type, vm_name, denial_err
        )
        raise denial_err from err

    # 5. Cross-check verified action, plan, bridged confirmation, and snapshot-before-change.
    if (
        not verified.approved
        or verified.action.action_type.upper() != action_type
        or not hmac.compare_digest(verified.action.preview_sha256.lower(), computed_preview_sha256)
        or verified.plan.id != plan_id
        or verified.plan.vm_name != vm_name
        or verified.action.command_args != command_args
    ):
        denial = AgentError.forbidden(
            "Backend Virtual Lab consent mismatch or action not approved; execution aborted"
        )
        audit.record_denial(session, "virtual_lab.consent_mismatch", action_type, vm_name, denial)
        raise denial

    has_nic1_change = action_type == "MODIFY_VM" and "--nic1" in command_args
    if not has_nic1_change and verified.plan.network_mode.upper() != network_mode:
        denial = AgentError.forbidden(
            "Plan networkMode does not match requested action networkMode"
        )
        audit.record_denial(session, "virtual_lab.network_mismatch", action_type, vm_name, denial)
        raise denial

    if (network_mode == "BRIDGED" or verified.plan.network_mode.upper() == "BRIDGED") and (
        not verified.plan.bridged_warning_accepted
        or verified.plan.network_mode.upper() != "BRIDGED"
    ):
        denial = AgentError.forbidden(
            "BRIDGED networking requires explicit warning acceptance and confirmation on the plan"
        )
        audit.record_denial(
            session, "virtual_lab.bridged_unconfirmed", action_type, vm_name, denial
        )
        raise denial

    if action_type in ("MODIFY_VM", "DELETE_VM") and verified.snapshot_count < 1:
        denial = AgentError.conflict("Snapshot required before modifying or deleting VM")
        audit.record_denial(session, "virtual_lab.snapshot_required", action_type, vm_name, denial)
        raise denial

    # 6. Fail-closed pre-execution audit BEFORE spawning VBoxManage.
    audit.record_executing(
        session,
        "virtual_lab.action_executing",
        action_type,
        vm_name,
        redact_virtual_lab_text(f"Executing VBoxManage {command_args[1]} for VM '{vm_name}'"),
    )

    # 7. Execute [vboxmanage_path, *command_args[1:]] with shell=False.
    exec_args = [vboxmanage_path, *command_args[1:]]
    timeout_secs = max(config.io_timeout_secs, 60)
    try:
        proc = executor.run(exec_args, timeout_secs)
    except (OSError, subprocess.SubprocessError) as exc:
        err_msg = redact_virtual_lab_text(f"Failed executing VBoxManage: {exc}")
        with contextlib.suppress(AgentError):
            backend.report_virtual_lab_action(
                device_token,
                action_id,
                ReportVirtualLabExecutionRequest(
                    consent_token=consent_token,
                    preview_sha256=computed_preview_sha256,
                    execution_status="FAILED",
                    exit_code=-1,
                    error_message=err_msg,
                ),
            )
        spawn_err = AgentError.internal(err_msg)
        audit.record_denial(session, "virtual_lab.spawn_failed", action_type, vm_name, spawn_err)
        raise spawn_err from exc

    exit_code = proc.exit_code
    stdout = redact_virtual_lab_text(_truncate_utf8(proc.stdout, config.max_command_output_bytes))
    stderr = redact_virtual_lab_text(_truncate_utf8(proc.stderr, config.max_command_output_bytes))
    exec_status = "EXECUTED" if exit_code == 0 else "FAILED"
    error_message: str | None = (
        redact_virtual_lab_text(f"VBoxManage exited with code {exit_code}")
        if exit_code != 0
        else None
    )

    report_synced = False
    try:
        backend.report_virtual_lab_action(
            device_token,
            action_id,
            ReportVirtualLabExecutionRequest(
                consent_token=consent_token,
                preview_sha256=computed_preview_sha256,
                execution_status=exec_status,
                exit_code=exit_code,
                stdout=stdout,
                stderr=stderr,
                error_message=error_message,
            ),
        )
        report_synced = True
    except AgentError:
        report_synced = False

    audit_detail = redact_virtual_lab_text(
        f"Executed VBoxManage {command_args[1]} for VM '{vm_name}' (exitCode={exit_code})"
    )
    audit.record_allow_strict(
        session,
        "virtual_lab.action_executed",
        action_type,
        vm_name,
        audit_detail,
        device_token,
    )

    return {
        "actionId": action_id,
        "planId": plan_id,
        "vmName": vm_name,
        "actionType": action_type,
        "networkMode": network_mode,
        "exitCode": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "previewSha256": computed_preview_sha256,
        "reportSynced": report_synced,
    }
