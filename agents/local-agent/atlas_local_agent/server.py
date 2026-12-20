"""Loopback-only HTTP server, capability checks, consent enforcement, and safe execution."""

from __future__ import annotations

import contextlib
import hashlib
import hmac
import http.server
import json
import os
import secrets
import shutil
import socket
import stat
import subprocess
import sys
import threading
from enum import StrEnum
from pathlib import Path
from typing import Any

from atlas_local_agent import __version__
from atlas_local_agent.audit import AuditEntry, AuditLogger, now_unix_iso_like, redact_secrets
from atlas_local_agent.backend import (
    AllowlistEntry,
    BackendClient,
    DeviceSession,
    LocalAuditSyncEvent,
    PairingExchangeRequest,
    ReportExecutionRequest,
    VerifyConsentRequest,
)
from atlas_local_agent.config import DEFAULT_BIND_PORT, AgentConfig
from atlas_local_agent.errors import AgentError, ErrorCode
from atlas_local_agent.http_utils import (
    HttpRequest,
    parse_json_strict,
    read_http_request,
    write_error_response,
    write_http_json_response,
    write_options_preflight_response,
)
from atlas_local_agent.path_guard import (
    ResolvedTarget,
    _is_symlink_or_reparse_point,
    path_is_contained_in,
    resolve_existing_path,
    resolve_existing_path_in_allowlist,
    resolve_write_target_in_allowlist,
    strip_windows_verbatim_prefix,
)
from atlas_local_agent.virtual_lab import (
    DefaultVirtualLabExecutor,
    VirtualLabExecutor,
    handle_host_resources,
    handle_verify_sha256,
    handle_virtual_lab_action_execute,
    redact_virtual_lab_text,
)

MAX_LIST_ENTRIES = 500
MAX_ACTIVE_CONNECTIONS = 32

BLOCKED_SHELL_WRAPPERS: frozenset[str] = frozenset(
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
    }
)

BLOCKED_ADMIN_COMMANDS: frozenset[str] = frozenset(
    {
        "sudo",
        "su",
        "doas",
        "pkexec",
        "runas",
        "mkfs",
        "mkfs.ext4",
        "mkfs.xfs",
        "mkfs.btrfs",
        "fdisk",
        "parted",
        "dd",
        "shutdown",
        "reboot",
        "halt",
        "poweroff",
        "init",
        "systemctl",
        "service",
        "diskpart",
        "format",
        "bcdedit",
        "reg",
        "regedit",
        "sc",
        "net",
        "netsh",
        "takeown",
        "icacls",
        "cipher",
        "vssadmin",
        "wmic",
        "mount",
        "umount",
        "insmod",
        "rmmod",
        "modprobe",
        "useradd",
        "usermod",
        "userdel",
        "passwd",
    }
)

_SHELL_METACHARS = frozenset("|;&`$><")

ALLOWED_RUN_TESTS_EXECUTABLES: frozenset[str] = frozenset(
    {
        "pnpm",
        "npm",
        "npx",
        "pytest",
        "vitest",
        "jest",
        "python",
        "python3",
    }
)

ALLOWED_INSTALL_PACKAGE_EXECUTABLES: frozenset[str] = frozenset(
    {
        "pnpm",
        "npm",
        "pip",
        "pip3",
        "uv",
    }
)

_SAFE_PKG_MANAGER_VALUE_FLAGS: frozenset[str] = frozenset(
    {
        "--filter",
        "-f",
        "--workspace",
        "-w",
        "--dir",
    }
)

_SAFE_PKG_MANAGER_BOOL_FLAGS: frozenset[str] = frozenset(
    {
        "--silent",
        "-s",
        "--quiet",
        "-q",
        "--workspaces",
        "--offline",
        "--frozen-lockfile",
        "--prefer-offline",
    }
)

_SAFE_NPX_BOOL_FLAGS: frozenset[str] = frozenset(
    {
        "-y",
        "--yes",
        "--no",
        "--no-install",
        "-q",
        "--quiet",
    }
)

_COMMON_BLOCKED_EXEC_FLAGS: frozenset[str] = frozenset(
    {
        "-c",
        "-e",
        "--eval",
        "--import",
        "--require",
        "--call",
        "--shell-mode",
        "--node-options",
        "--script-shell",
        "--shell",
        "--exec",
        "--loader",
        "--experimental-loader",
    }
)


class MutatingActionKind(StrEnum):
    FILE_WRITE = "FILE_WRITE"
    RUN_TESTS = "RUN_TESTS"
    INSTALL_PACKAGE = "INSTALL_PACKAGE"
    SHELL_COMMAND = "SHELL_COMMAND"

    @classmethod
    def parse(cls, raw: str) -> MutatingActionKind:
        normalized = raw.strip().upper()
        for member in cls:
            if member.value == normalized:
                return member
        raise AgentError.bad_request(f"Unsupported actionType '{normalized}'")

    def required_capability(self) -> str:
        if self is MutatingActionKind.FILE_WRITE:
            return "file_write"
        if self is MutatingActionKind.RUN_TESTS:
            return "run_tests"
        if self is MutatingActionKind.INSTALL_PACKAGE:
            return "install_package"
        return "shell_command"


def _normalize_slashes(raw: str) -> str:
    trimmed = raw.strip().replace("\\", "/")
    return trimmed if trimmed else "."


def compute_preview_sha256(
    action_type: str,
    target_path: str,
    command_args: list[str],
    write_content: str | None,
    *,
    allowlist_id: str,
    approved_root: str,
) -> str:
    """Compute canonical SHA-256 hex matching JS ``JSON.stringify`` in local-agent.service.ts."""
    canonical = json.dumps(
        {
            "actionType": action_type.strip().upper(),
            "allowlistId": allowlist_id,
            "approvedRoot": approved_root,
            "commandArgs": list(command_args),
            "targetPath": _normalize_slashes(target_path),
            "writeContent": write_content,
        },
        separators=(",", ":"),
        ensure_ascii=False,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _contains_shell_metacharacters(s: str) -> bool:
    return any(ch in _SHELL_METACHARS for ch in s)


def _executable_basename(program: str) -> str:
    file_name = Path(program.replace("\\", "/")).name
    lower = file_name.lower()
    for ext in (".exe", ".cmd", ".bat", ".com"):
        if lower.endswith(ext):
            return lower[: -len(ext)]
    return lower


def _check_blocked_flags(
    args: list[str],
    *,
    blocked_names: frozenset[str],
    blocked_short_prefixes: tuple[str, ...],
    kind_label: str,
) -> None:
    """Reject dangerous flags in space-separated, '='-joined, and short-attached forms."""
    for raw in args:
        arg = raw.strip()
        lower_arg = arg.lower()
        flag_name = lower_arg.split("=", 1)[0]
        if flag_name in blocked_names:
            raise AgentError.forbidden(f"Flag '{arg}' is forbidden for {kind_label}")
        if (
            lower_arg.startswith("-")
            and not lower_arg.startswith("--")
            and any(lower_arg.startswith(prefix) for prefix in blocked_short_prefixes)
        ):
            raise AgentError.forbidden(f"Flag '{arg}' is forbidden for {kind_label}")


def _extract_pkg_manager_subcommand(args: list[str]) -> tuple[str | None, int]:
    """Return the first non-flag subcommand token and its index for pnpm/npm/uv/pip."""
    idx = 1
    while idx < len(args):
        arg = args[idx].strip()
        lower_arg = arg.lower()
        flag_name = lower_arg.split("=", 1)[0]
        if lower_arg in _SAFE_PKG_MANAGER_VALUE_FLAGS or arg == "-C":
            idx += 2
            continue
        if "=" in lower_arg and flag_name in _SAFE_PKG_MANAGER_VALUE_FLAGS:
            idx += 1
            continue
        if lower_arg in _SAFE_PKG_MANAGER_BOOL_FLAGS:
            idx += 1
            continue
        if lower_arg.startswith("-"):
            raise AgentError.forbidden(
                f"Flag '{arg}' is not permitted before subcommand in {args[0].strip()}"
            )
        return lower_arg, idx
    return None, -1


def _extract_npx_package(args: list[str]) -> str | None:
    """Return the target package for npx after strictly allowlisted boolean flags only."""
    for raw in args[1:]:
        arg = raw.strip()
        lower_arg = arg.lower()
        if lower_arg in _SAFE_NPX_BOOL_FLAGS:
            continue
        if lower_arg.startswith("-"):
            raise AgentError.forbidden(f"Flag '{arg}' is forbidden before npx package name")
        return lower_arg
    return None


def validate_command_safety(kind: MutatingActionKind, command_args: list[str]) -> None:
    """Validate command safety with strict per-action allowlists for RUN_TESTS and INSTALL_PACKAGE.

    ``SHELL_COMMAND`` relies on single-use human consent (``previewSha256`` + ``consentToken``),
    the shell-wrapper/admin-command denylist, metacharacter rejection, and ``shell=False``.
    """
    if not command_args:
        raise AgentError.bad_request("commandArgs must contain at least the executable program")

    program = command_args[0].strip()
    if not program:
        raise AgentError.bad_request("Executable program must not be empty")

    for arg in command_args:
        if "\0" in arg or "\r" in arg or "\n" in arg:
            raise AgentError.forbidden("Command arguments must not contain null bytes or newlines")

    if _contains_shell_metacharacters(program):
        raise AgentError.forbidden("Executable program must not contain shell metacharacters")

    base = _executable_basename(program)
    if base in BLOCKED_SHELL_WRAPPERS:
        raise AgentError.forbidden(
            f"Shell wrapper '{base}' is forbidden; pass program and arguments directly"
        )
    if base in BLOCKED_ADMIN_COMMANDS:
        raise AgentError.forbidden(f"Dangerous system/admin command '{base}' is forbidden")

    if base in ("rm", "del", "rmdir", "rd"):
        for arg in command_args[1:]:
            trimmed = arg.strip()
            if trimmed in ("/", "/*", "\\") or trimmed.lower() in ("c:\\", "c:/"):
                raise AgentError.forbidden(
                    "Destructive filesystem root removal command is forbidden"
                )

    for arg in command_args[1:]:
        if _contains_shell_metacharacters(arg):
            raise AgentError.forbidden(f"Shell metacharacter injection rejected for {kind.value}")

    if kind is MutatingActionKind.RUN_TESTS:
        if base not in ALLOWED_RUN_TESTS_EXECUTABLES:
            raise AgentError.forbidden(f"Executable '{base}' is not allowlisted for RUN_TESTS")

        rest = [a.strip() for a in command_args[1:]]
        run_tests_blocked = _COMMON_BLOCKED_EXEC_FLAGS | frozenset({"-r", "-p", "--package"})
        run_tests_short_prefixes: tuple[str, ...] = (
            ("-c", "-e", "-r", "-p") if base == "npx" else ("-c", "-e", "-r")
        )
        _check_blocked_flags(
            rest,
            blocked_names=run_tests_blocked,
            blocked_short_prefixes=run_tests_short_prefixes,
            kind_label="RUN_TESTS",
        )

        if base in ("python", "python3"):
            if (
                len(command_args) < 3
                or command_args[1].strip() != "-m"
                or command_args[2].strip() not in ("pytest", "unittest")
            ):
                raise AgentError.forbidden(
                    "RUN_TESTS with python/python3 requires '-m pytest' or '-m unittest'"
                )
            return

        if base in ("pnpm", "npm"):
            if rest == ["--version"]:
                return
            subcmd, sub_idx = _extract_pkg_manager_subcommand(command_args)
            if subcmd in ("exec", "dlx", "x", "create", "init", "shell"):
                raise AgentError.forbidden(
                    f"Subcommand '{subcmd}' is forbidden for pnpm/npm RUN_TESTS"
                )
            if subcmd not in ("test", "t", "run", "vitest", "jest"):
                raise AgentError.forbidden(
                    "RUN_TESTS with pnpm/npm only permits 'test', 'run <script>', "
                    "'vitest', or 'jest'"
                )
            if subcmd == "run" and (
                sub_idx + 1 >= len(command_args)
                or command_args[sub_idx + 1].strip().startswith("-")
            ):
                raise AgentError.forbidden(
                    "RUN_TESTS with 'pnpm/npm run' requires an explicit script name"
                )
            return

        if base == "npx":
            pkg = _extract_npx_package(command_args)
            if pkg not in ("vitest", "jest"):
                raise AgentError.forbidden("RUN_TESTS with npx only permits 'vitest' or 'jest'")
            return

        return

    if kind is MutatingActionKind.INSTALL_PACKAGE:
        if base not in ALLOWED_INSTALL_PACKAGE_EXECUTABLES:
            raise AgentError.forbidden(
                f"Executable '{base}' is not allowlisted for INSTALL_PACKAGE"
            )

        rest = [a.strip() for a in command_args[1:]]
        if rest == ["--version"]:
            return

        if base in ("pnpm", "npm"):
            _check_blocked_flags(
                rest,
                blocked_names=_COMMON_BLOCKED_EXEC_FLAGS | frozenset({"-r", "-p", "--package"}),
                blocked_short_prefixes=("-c", "-e", "-r", "-p"),
                kind_label=f"{base} INSTALL_PACKAGE",
            )
            subcmd, _ = _extract_pkg_manager_subcommand(command_args)
            if subcmd not in ("install", "i", "add", "ci"):
                raise AgentError.forbidden(
                    f"INSTALL_PACKAGE with {base} only permits 'install', 'add', or 'ci'"
                )
            return

        _check_blocked_flags(
            rest,
            blocked_names=_COMMON_BLOCKED_EXEC_FLAGS,
            blocked_short_prefixes=("-c", "-e"),
            kind_label=f"{base} INSTALL_PACKAGE",
        )

        if base in ("pip", "pip3"):
            subcmd, _ = _extract_pkg_manager_subcommand(command_args)
            if subcmd != "install":
                raise AgentError.forbidden(
                    f"INSTALL_PACKAGE with {base} only permits the 'install' subcommand"
                )
            return

        if base == "uv":
            subcmd, sub_idx = _extract_pkg_manager_subcommand(command_args)
            if subcmd == "pip":
                next_arg = (
                    command_args[sub_idx + 1].strip().lower()
                    if sub_idx + 1 < len(command_args)
                    else ""
                )
                if next_arg != "install":
                    raise AgentError.forbidden(
                        "INSTALL_PACKAGE with 'uv pip' only permits 'install'"
                    )
                return
            if subcmd not in ("install", "add", "sync"):
                raise AgentError.forbidden(
                    "INSTALL_PACKAGE with uv only permits 'install', 'add', 'sync', "
                    "or 'pip install'"
                )
            return

        return


def _require_capability(session: DeviceSession, required: str) -> None:
    combined = [*session.capabilities, *session.device.capabilities]
    if not any(cap.lower() == required.lower() for cap in combined):
        raise AgentError.forbidden(f"Device lacks required capability '{required}'")


def _truncate_utf8(raw_bytes: bytes, max_bytes: int) -> str:
    sliced = raw_bytes[:max_bytes] if len(raw_bytes) > max_bytes else raw_bytes
    return sliced.decode("utf-8", errors="replace")


def _get_opt_str(obj: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, str):
            return val
    return None


def _get_opt_str_list(obj: dict[str, Any], keys: tuple[str, ...]) -> list[str]:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, list):
            return [item for item in val if isinstance(item, str)]
    return []


class _LoopbackIPv4HTTPServer(http.server.ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class _LoopbackIPv6HTTPServer(http.server.ThreadingHTTPServer):
    address_family = socket.AF_INET6
    daemon_threads = True
    allow_reuse_address = True


class LocalAgentServer:
    """Loopback-only HTTP server enforcing Host/Origin, live device auth, and human consent."""

    def __init__(
        self,
        config: AgentConfig,
        backend: BackendClient,
        *,
        virtual_lab_executor: VirtualLabExecutor | None = None,
    ) -> None:
        config.validate()
        self.config = config
        self.backend = backend
        self.audit = AuditLogger(config.audit_log_path)
        self._virtual_lab_executor: VirtualLabExecutor = (
            virtual_lab_executor
            if virtual_lab_executor is not None
            else DefaultVirtualLabExecutor()
        )
        self._conn_lock = threading.Lock()
        self._active_conns = 0

    def create_http_server(self) -> tuple[http.server.ThreadingHTTPServer, int]:
        self.config.validate()
        agent_server = self

        class _RequestHandler(http.server.BaseHTTPRequestHandler):
            def handle(self) -> None:
                agent_server._handle_raw_connection(self.connection, bound_port)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return None

        server_cls: type[http.server.ThreadingHTTPServer] = (
            _LoopbackIPv6HTTPServer if self.config.bind_host == "::1" else _LoopbackIPv4HTTPServer
        )
        try:
            httpd = server_cls((self.config.bind_host, self.config.bind_port), _RequestHandler)
        except OSError as exc:
            raise AgentError.internal(
                f"Failed to bind loopback address {self.config.socket_addr_string()}: {exc}"
            ) from exc

        bound_port = int(httpd.server_port)
        return httpd, bound_port

    def _handle_raw_connection(self, sock: socket.socket, bound_port: int) -> None:
        with self._conn_lock:
            if self._active_conns >= MAX_ACTIVE_CONNECTIONS:
                err = AgentError.service_unavailable(
                    "Too many concurrent connections to local agent"
                )
                with contextlib.suppress(OSError):
                    write_error_response(sock, err, None)
                return
            self._active_conns += 1

        try:
            self.handle_connection(sock, bound_port)
        finally:
            with self._conn_lock:
                self._active_conns -= 1

    def handle_connection(self, sock: socket.socket, bound_port: int) -> None:
        try:
            req = read_http_request(sock, self.config, bound_port)
        except AgentError as err:
            code, _ = err.http_status()
            self._write_audit(
                "http.rejected",
                None,
                None,
                None,
                None,
                False,
                code,
                err.message,
            )
            with contextlib.suppress(OSError):
                write_error_response(sock, err, None)
            return

        matched_origin = req.matched_origin
        if req.method == "OPTIONS":
            try:
                if matched_origin is not None:
                    write_options_preflight_response(sock, matched_origin)
                else:
                    write_error_response(
                        sock,
                        AgentError.forbidden("OPTIONS preflight requires an allowed Origin"),
                        None,
                    )
            except OSError:
                pass
            return

        with contextlib.suppress(OSError):
            try:
                payload = self.dispatch(req, bound_port)
                write_http_json_response(sock, 200, "OK", matched_origin, payload)
            except AgentError as err:
                write_error_response(sock, err, matched_origin)

    def dispatch(self, req: HttpRequest, bound_port: int) -> dict[str, Any]:
        if req.method == "GET" and req.path == "/health":
            return {
                "status": "ok",
                "service": "atlas-local-agent",
                "version": __version__,
                "bindHost": self.config.bind_host,
                "port": bound_port,
            }

        if not req.path.startswith("/v1/"):
            raise AgentError.not_found("Route not found")

        if req.path == "/v1/pair":
            if req.method != "POST":
                raise AgentError.bad_request("POST method required for /v1/pair")
            payload = self._parse_request_json(req.body)
            return self._handle_pair(payload, bound_port)

        device_token = req.bearer_token()
        if device_token is None:
            err = AgentError.unauthorized("Missing Authorization: Bearer <device_token>")
            self._write_audit(
                "auth.missing_token",
                None,
                None,
                None,
                req.path,
                False,
                401,
                err.message,
            )
            raise err

        try:
            session = self._verify_active_session(device_token)
        except AgentError as err:
            code, _ = err.http_status()
            self._write_audit(
                "auth.session_rejected",
                None,
                None,
                None,
                req.path,
                False,
                code,
                err.message,
            )
            raise

        if req.method != "POST":
            raise AgentError.bad_request("POST method required for /v1/*")

        payload = self._parse_request_json(req.body)

        if req.path == "/v1/fs/list":
            return self._handle_fs_list(session, payload, device_token)
        if req.path == "/v1/fs/read":
            return self._handle_fs_read(session, payload, device_token)
        if req.path == "/v1/git/status":
            return self._handle_git_status(session, payload, device_token)
        if req.path == "/v1/actions/execute":
            return self._handle_action_execute(session, payload, device_token)
        if req.path == "/v1/virtual-lab/host-resources":
            return self._handle_virtual_lab_host_resources(session, payload, device_token)
        if req.path == "/v1/virtual-lab/verify-sha256":
            return self._handle_virtual_lab_verify_sha256(session, payload, device_token)
        if req.path == "/v1/virtual-lab/actions/execute":
            return self._handle_virtual_lab_action_execute(session, payload, device_token)
        raise AgentError.not_found("Unknown /v1 route")

    def _parse_request_json(self, raw_body: bytes) -> dict[str, Any]:
        try:
            body_str = raw_body.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AgentError.bad_request("Request body must be valid UTF-8 JSON") from exc
        if not body_str.strip():
            return {}
        parsed = parse_json_strict(body_str)
        if not isinstance(parsed, dict):
            raise AgentError.bad_request("JSON request body must be an object")
        return parsed

    def _verify_active_session(self, device_token: str) -> DeviceSession:
        session = self.backend.verify_session(device_token)
        if session.device.status.upper() != "ACTIVE":
            raise AgentError.unauthorized(f"Device is not active (status: {session.device.status})")
        return session

    def _handle_pair(self, payload: dict[str, Any], bound_port: int) -> dict[str, Any]:
        pairing_code = _get_opt_str(payload, ("pairingCode", "pairing_code"))
        if pairing_code is None or not pairing_code.strip():
            raise AgentError.bad_request("pairingCode is required")

        device_name_raw = _get_opt_str(payload, ("deviceName", "device_name"))
        stripped_name = device_name_raw.strip() if device_name_raw else ""
        device_name = stripped_name or None

        raw_port = payload.get("loopbackPort", payload.get("loopback_port"))
        if raw_port is not None:
            if isinstance(raw_port, bool) or not isinstance(raw_port, int):
                raise AgentError.bad_request("loopbackPort must be an integer in 1024..65535")
            if raw_port < 1024 or raw_port > 65535:
                raise AgentError.bad_request("loopbackPort must be in 1024..65535")
            loopback_port = raw_port
        elif 1024 <= bound_port <= 65535:
            loopback_port = bound_port
        elif 1024 <= self.config.bind_port <= 65535:
            loopback_port = self.config.bind_port
        else:
            loopback_port = DEFAULT_BIND_PORT

        req = PairingExchangeRequest(
            pairing_code=pairing_code.strip(),
            device_name=device_name,
            platform=sys.platform,
            agent_version=__version__,
            loopback_port=loopback_port,
        )
        res = self.backend.exchange_pairing(req)

        self._write_audit(
            "pairing.exchanged",
            res.device.id,
            res.device.workspace_id,
            None,
            None,
            True,
            200,
            f"Paired device {res.device.id}",
        )

        device_payload: dict[str, Any] = (
            res.raw_device
            if res.raw_device is not None
            else {
                "id": res.device.id,
                "workspaceId": res.device.workspace_id,
                "status": res.device.status,
                "capabilities": res.device.capabilities,
                "tokenExpiresAt": res.device.token_expires_at,
            }
        )
        return {
            "device": device_payload,
            "deviceToken": res.device_token,
            "expiresAt": res.expires_at,
        }

    def _handle_fs_list(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        try:
            _require_capability(session, "read")
        except AgentError as err:
            self._audit_session_denial(session, "fs.list", "LIST_DIRECTORY", None, err)
            raise

        repository_id = _get_opt_str(payload, ("repositoryId", "repository_id"))
        raw_path = _get_opt_str(payload, ("path", "targetPath", "target_path")) or "."

        try:
            resolved = resolve_existing_path(session.allowlists, repository_id, raw_path, True)
        except AgentError as err:
            self._audit_session_denial(session, "fs.list", "LIST_DIRECTORY", raw_path, err)
            raise

        if not resolved.resolved_path.is_dir():
            denial = AgentError.bad_request("Target path for fs/list must be a directory")
            self._audit_session_denial(
                session, "fs.list", "LIST_DIRECTORY", resolved.relative_repo_path, denial
            )
            raise denial

        entries: list[tuple[str, str, int]] = []
        try:
            with os.scandir(resolved.resolved_path) as it:
                for item in it:
                    name = item.name
                    if name.lower() == ".git":
                        continue
                    try:
                        st = item.stat(follow_symlinks=True)
                    except OSError:
                        continue
                    if item.is_dir(follow_symlinks=True):
                        kind = "directory"
                        size_bytes = 0
                    elif item.is_file(follow_symlinks=True):
                        kind = "file"
                        size_bytes = int(st.st_size)
                    else:
                        kind = "other"
                        size_bytes = 0
                    entries.append((name, kind, size_bytes))
                    if len(entries) >= MAX_LIST_ENTRIES:
                        break
        except OSError as exc:
            raise AgentError.internal(f"Failed to read directory entries: {exc}") from exc

        entries.sort(key=lambda entry: entry[0])
        json_entries = [
            {"name": name, "kind": kind, "sizeBytes": size_bytes}
            for name, kind, size_bytes in entries
        ]

        self._audit_session_allow(
            session,
            "fs.list",
            "LIST_DIRECTORY",
            resolved.relative_repo_path,
            "Listed allowlisted directory",
            device_token,
        )

        return {
            "repositoryId": resolved.allowlist.repository_id,
            "path": resolved.relative_repo_path,
            "entries": json_entries,
        }

    def _handle_fs_read(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        try:
            _require_capability(session, "read")
        except AgentError as err:
            self._audit_session_denial(session, "fs.read", "READ_FILE", None, err)
            raise

        repository_id = _get_opt_str(payload, ("repositoryId", "repository_id"))
        raw_path = _get_opt_str(payload, ("path", "targetPath", "target_path"))
        if raw_path is None:
            raise AgentError.bad_request("path is required for fs/read")

        try:
            resolved = resolve_existing_path(session.allowlists, repository_id, raw_path, False)
        except AgentError as err:
            self._audit_session_denial(session, "fs.read", "READ_FILE", raw_path, err)
            raise

        try:
            st = os.stat(resolved.resolved_path)
        except OSError as exc:
            raise AgentError.forbidden(f"Failed to inspect target file: {exc}") from exc

        if not resolved.resolved_path.is_file():
            denial = AgentError.bad_request("Target path for fs/read must be a regular file")
            self._audit_session_denial(
                session, "fs.read", "READ_FILE", resolved.relative_repo_path, denial
            )
            raise denial

        if st.st_size > self.config.max_read_bytes:
            denial = AgentError.payload_too_large(
                f"File exceeds maximum readable size of {self.config.max_read_bytes} bytes"
            )
            self._audit_session_denial(
                session, "fs.read", "READ_FILE", resolved.relative_repo_path, denial
            )
            raise denial

        try:
            raw_bytes = resolved.resolved_path.read_bytes()
        except OSError as exc:
            raise AgentError.internal(f"Failed to read file: {exc}") from exc

        try:
            content = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AgentError.bad_request("Target file is not valid UTF-8 text") from exc

        self._audit_session_allow(
            session,
            "fs.read",
            "READ_FILE",
            resolved.relative_repo_path,
            "Read allowlisted file",
            device_token,
        )

        return {
            "repositoryId": resolved.allowlist.repository_id,
            "path": resolved.relative_repo_path,
            "sizeBytes": len(raw_bytes),
            "content": content,
        }

    def _handle_git_status(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        try:
            _require_capability(session, "read")
        except AgentError as err:
            self._audit_session_denial(session, "git.status", "GIT_STATUS", None, err)
            raise

        repository_id = _get_opt_str(payload, ("repositoryId", "repository_id"))
        raw_path = _get_opt_str(payload, ("path", "targetPath", "target_path")) or "."

        try:
            resolved = resolve_existing_path(session.allowlists, repository_id, raw_path, True)
        except AgentError as err:
            self._audit_session_denial(session, "git.status", "GIT_STATUS", raw_path, err)
            raise

        if not resolved.resolved_path.is_dir():
            raise AgentError.bad_request("Target path for git/status must be a directory")

        git_exe = shutil.which("git")
        if git_exe is None:
            raise AgentError.internal("git executable not found on PATH")

        try:
            proc = subprocess.run(
                [git_exe, "status", "--porcelain=v1", "-b"],
                cwd=str(resolved.resolved_path),
                shell=False,
                capture_output=True,
                timeout=max(self.config.io_timeout_secs, 30),
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise AgentError.internal(f"Failed running git status: {exc}") from exc

        stdout = _truncate_utf8(proc.stdout, self.config.max_command_output_bytes)
        stderr = _truncate_utf8(proc.stderr, self.config.max_command_output_bytes)
        exit_code = int(proc.returncode)

        self._audit_session_allow(
            session,
            "git.status",
            "GIT_STATUS",
            resolved.relative_repo_path,
            f"git status exited with code {exit_code}",
            device_token,
        )

        return {
            "repositoryId": resolved.allowlist.repository_id,
            "path": resolved.relative_repo_path,
            "exitCode": exit_code,
            "stdout": stdout,
            "stderr": stderr,
        }

    def _resolve_action_allowlist(
        self,
        allowlists: list[AllowlistEntry],
        *,
        allowlist_id: str | None,
        repository_id: str | None,
    ) -> AllowlistEntry:
        active = [entry for entry in allowlists if entry.revoked_at is None]
        if allowlist_id is not None:
            matches = [
                entry
                for entry in active
                if entry.id == allowlist_id
                and (repository_id is None or entry.repository_id == repository_id)
            ]
            if len(matches) != 1:
                raise AgentError.forbidden(
                    "Requested allowlistId is not active for this device and repository"
                )
            return matches[0]

        if repository_id is None:
            raise AgentError.forbidden(
                "repositoryId or allowlistId is required to resolve an active allowlist"
            )
        matches = [entry for entry in active if entry.repository_id == repository_id]
        if len(matches) != 1:
            raise AgentError.forbidden(
                "Expected exactly one active allowlist entry for the requested repository"
            )
        return matches[0]

    def _execute_file_write(self, resolved: ResolvedTarget, encoded: bytes) -> None:
        parent = resolved.resolved_path.parent
        try:
            parent.mkdir(parents=True, exist_ok=True)
        except OSError as exc:
            raise AgentError.internal(
                f"Failed creating parent directories for write target: {exc}"
            ) from exc

        # Re-verify parent directory remains non-symlink/non-junction inside canonical_root.
        resolve_existing_path_in_allowlist(resolved.allowlist, str(parent), True)

        try:
            parent_st = os.lstat(parent)
        except OSError as exc:
            raise AgentError.forbidden("Write target parent directory is inaccessible") from exc
        if _is_symlink_or_reparse_point(parent, parent_st) or not stat.S_ISDIR(parent_st.st_mode):
            raise AgentError.forbidden(
                "Symlink or reparse-point parent directory is forbidden for file_write"
            )

        existing_mode: int | None = None
        try:
            target_st = os.lstat(resolved.resolved_path)
        except FileNotFoundError:
            target_st = None
        except OSError as exc:
            raise AgentError.forbidden("Write target is inaccessible") from exc

        if target_st is not None:
            if _is_symlink_or_reparse_point(resolved.resolved_path, target_st):
                raise AgentError.forbidden(
                    "Symlink or reparse-point targets are forbidden for file_write"
                )
            if stat.S_ISDIR(target_st.st_mode):
                raise AgentError.forbidden("Cannot overwrite a directory with file_write")
            existing_mode = stat.S_IMODE(target_st.st_mode)

        tmp_path = parent / f".atlas-tmp-{secrets.token_hex(12)}"
        flags = (
            os.O_WRONLY
            | os.O_CREAT
            | os.O_EXCL
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_BINARY", 0)
        )
        try:
            fd = os.open(str(tmp_path), flags, 0o600)
            try:
                view = memoryview(encoded)
                written = 0
                while written < len(encoded):
                    written += os.write(fd, view[written:])
                os.fsync(fd)
            finally:
                os.close(fd)

            if existing_mode is not None and os.name != "nt":
                os.chmod(tmp_path, existing_mode)

            # Immediately before replace: re-check parent and target against symlink/junction race.
            pre_parent_st = os.lstat(parent)
            if _is_symlink_or_reparse_point(parent, pre_parent_st) or not stat.S_ISDIR(
                pre_parent_st.st_mode
            ):
                raise AgentError.forbidden(
                    "Symlink or reparse-point parent directory detected before write replace"
                )
            canon_parent = strip_windows_verbatim_prefix(parent.resolve(strict=True))
            if (
                not path_is_contained_in(resolved.canonical_root, canon_parent)
                or not path_is_contained_in(canon_parent, parent)
                or not path_is_contained_in(parent, canon_parent)
            ):
                raise AgentError.forbidden("Write parent directory escaped approved allowlist root")

            try:
                pre_target_st = os.lstat(resolved.resolved_path)
            except FileNotFoundError:
                pre_target_st = None
            if pre_target_st is not None:
                if _is_symlink_or_reparse_point(resolved.resolved_path, pre_target_st):
                    raise AgentError.forbidden(
                        "Symlink or reparse-point target detected before write replace"
                    )
                if stat.S_ISDIR(pre_target_st.st_mode):
                    raise AgentError.forbidden("Cannot replace directory with file_write")

            os.replace(tmp_path, resolved.resolved_path)
        finally:
            with contextlib.suppress(OSError):
                tmp_path.unlink(missing_ok=True)

    def _handle_action_execute(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        action_type_raw = _get_opt_str(payload, ("actionType", "action_type"))
        if action_type_raw is None:
            raise AgentError.bad_request("actionType is required")
        action_kind = MutatingActionKind.parse(action_type_raw)
        action_name = action_kind.value

        action_id_raw = _get_opt_str(payload, ("actionId", "action_id"))
        action_id = action_id_raw.strip() if action_id_raw and action_id_raw.strip() else None

        consent_raw = _get_opt_str(payload, ("consentToken", "consent_token"))
        consent_token = consent_raw.strip() if consent_raw and consent_raw.strip() else None

        repository_id_raw = _get_opt_str(payload, ("repositoryId", "repository_id"))
        repository_id = (
            repository_id_raw.strip() if repository_id_raw and repository_id_raw.strip() else None
        )
        allowlist_id_raw = _get_opt_str(payload, ("allowlistId", "allowlist_id"))
        allowlist_id = (
            allowlist_id_raw.strip() if allowlist_id_raw and allowlist_id_raw.strip() else None
        )
        approved_root_raw = _get_opt_str(payload, ("approvedRoot", "approved_root"))
        approved_root = (
            approved_root_raw.strip() if approved_root_raw and approved_root_raw.strip() else None
        )

        raw_target_path = _get_opt_str(payload, ("targetPath", "target_path", "path"))
        if raw_target_path is None:
            raw_target_path = "" if action_kind is MutatingActionKind.FILE_WRITE else "."

        command_args = _get_opt_str_list(payload, ("commandArgs", "command_args"))
        write_content = _get_opt_str(payload, ("writeContent", "write_content"))

        # 1. Check device capability first.
        try:
            _require_capability(session, action_kind.required_capability())
        except AgentError as err:
            self._audit_session_denial(
                session, "action.denied_capability", action_name, raw_target_path, err
            )
            raise

        # 2. Pre-consent command safety & injection checks.
        if action_kind is MutatingActionKind.FILE_WRITE:
            if write_content is None:
                denial = AgentError.bad_request("writeContent is required for FILE_WRITE")
                self._audit_session_denial(
                    session, "action.invalid", action_name, raw_target_path, denial
                )
                raise denial
            if len(write_content.encode("utf-8")) > self.config.max_write_bytes:
                denial = AgentError.payload_too_large(
                    f"writeContent exceeds maximum size of {self.config.max_write_bytes} bytes"
                )
                self._audit_session_denial(
                    session, "action.rejected_size", action_name, raw_target_path, denial
                )
                raise denial
        else:
            try:
                validate_command_safety(action_kind, command_args)
            except AgentError as err:
                self._audit_session_denial(
                    session, "action.blocked_command", action_name, raw_target_path, err
                )
                raise

        # 3. Resolve the exact target allowlist and verify root + path BEFORE consuming consent.
        try:
            allowlist = self._resolve_action_allowlist(
                session.allowlists,
                allowlist_id=allowlist_id,
                repository_id=repository_id,
            )
            if action_kind is MutatingActionKind.FILE_WRITE:
                resolved = resolve_write_target_in_allowlist(allowlist, raw_target_path)
            else:
                resolved = resolve_existing_path_in_allowlist(allowlist, raw_target_path, True)
        except AgentError as err:
            self._audit_session_denial(
                session, "action.blocked_path", action_name, raw_target_path, err
            )
            raise

        if approved_root is not None and approved_root != allowlist.local_path:
            denial = AgentError.forbidden(
                "Requested approvedRoot does not match active allowlisted directory"
            )
            self._audit_session_denial(
                session, "action.root_mismatch", action_name, resolved.relative_repo_path, denial
            )
            raise denial

        if action_kind is not MutatingActionKind.FILE_WRITE and not resolved.resolved_path.is_dir():
            denial = AgentError.bad_request("Command targetPath must resolve to a directory")
            self._audit_session_denial(
                session, "action.invalid_cwd", action_name, resolved.relative_repo_path, denial
            )
            raise denial

        # 4. Require explicit consent credentials and validate previewSha256 BEFORE backend call.
        if action_id is None or consent_token is None:
            denial = AgentError.forbidden(
                "Explicit human consent (actionId + consentToken) is required before execution"
            )
            self._audit_session_denial(
                session, "action.missing_consent", action_name, resolved.relative_repo_path, denial
            )
            raise denial

        computed_preview_sha256 = compute_preview_sha256(
            action_name,
            resolved.relative_repo_path,
            command_args,
            write_content,
            allowlist_id=allowlist.id,
            approved_root=allowlist.local_path,
        )

        caller_sha = _get_opt_str(payload, ("previewSha256", "preview_sha256"))
        if caller_sha is not None and not hmac.compare_digest(
            caller_sha.strip().lower(), computed_preview_sha256.lower()
        ):
            denial = AgentError.forbidden(
                "Client previewSha256 does not match canonicalized action preview"
            )
            self._audit_session_denial(
                session, "action.preview_mismatch", action_name, resolved.relative_repo_path, denial
            )
            raise denial

        try:
            consent = self.backend.verify_and_consume_consent(
                device_token,
                action_id,
                VerifyConsentRequest(
                    consent_token=consent_token,
                    preview_sha256=computed_preview_sha256,
                    allowlist_id=allowlist.id,
                    approved_root=allowlist.local_path,
                ),
            )
        except AgentError as err:
            denial_err = (
                err
                if err.code is ErrorCode.UNAUTHORIZED
                else AgentError.forbidden(
                    f"Consent verification denied action execution: {err.message}"
                )
            )
            self._audit_session_denial(
                session,
                "action.consent_rejected",
                action_name,
                resolved.relative_repo_path,
                denial_err,
            )
            raise denial_err from err

        if (
            not consent.approved
            or consent.action.action_type.upper() != action_name
            or not hmac.compare_digest(
                consent.action.preview_sha256.lower(), computed_preview_sha256.lower()
            )
            or _normalize_slashes(consent.action.target_path) != resolved.relative_repo_path
            or consent.action.allowlist_id != allowlist.id
            or consent.action.approved_root != allowlist.local_path
        ):
            denial = AgentError.forbidden(
                "Backend consent mismatch or action not approved; execution aborted"
            )
            self._audit_session_denial(
                session, "action.consent_mismatch", action_name, resolved.relative_repo_path, denial
            )
            raise denial

        if (
            consent.action.repository_id
            and consent.action.repository_id != resolved.allowlist.repository_id
        ):
            denial = AgentError.forbidden(
                "Consented action repositoryId does not match resolved allowlist repository"
            )
            self._audit_session_denial(
                session, "action.repo_mismatch", action_name, resolved.relative_repo_path, denial
            )
            raise denial

        # 5. Fail-closed pre-execution audit BEFORE any filesystem write or subprocess spawn.
        self._write_audit_strict(
            "action.executing",
            session.device.id,
            session.device.workspace_id,
            action_name,
            resolved.relative_repo_path,
            True,
            200,
            f"Executing consented {action_name} in allowlist {allowlist.id}",
        )

        # 6. Execute the consented action inside the canonicalized allowlisted boundary.
        if action_kind is MutatingActionKind.FILE_WRITE:
            encoded = (write_content or "").encode("utf-8")
            try:
                self._execute_file_write(resolved, encoded)
            except AgentError as err:
                with contextlib.suppress(AgentError):
                    self.backend.report_action_complete(
                        device_token,
                        action_id,
                        ReportExecutionRequest(
                            consent_token=consent_token,
                            preview_sha256=computed_preview_sha256,
                            execution_status="FAILED",
                            exit_code=1,
                            summary=redact_secrets(f"file_write blocked: {err.message}"),
                        ),
                    )
                self._audit_session_denial(
                    session, "action.write_blocked", action_name, resolved.relative_repo_path, err
                )
                raise
            except OSError as exc:
                with contextlib.suppress(AgentError):
                    self.backend.report_action_complete(
                        device_token,
                        action_id,
                        ReportExecutionRequest(
                            consent_token=consent_token,
                            preview_sha256=computed_preview_sha256,
                            execution_status="FAILED",
                            exit_code=1,
                            summary=redact_secrets(f"file_write failed: {exc}"),
                        ),
                    )
                raise AgentError.internal(f"Failed writing file: {exc}") from exc

            summary = f"Wrote {len(encoded)} bytes to {resolved.relative_repo_path}"
            report_synced = False
            try:
                self.backend.report_action_complete(
                    device_token,
                    action_id,
                    ReportExecutionRequest(
                        consent_token=consent_token,
                        preview_sha256=computed_preview_sha256,
                        execution_status="EXECUTED",
                        exit_code=0,
                        summary=summary,
                    ),
                )
                report_synced = True
            except AgentError:
                report_synced = False

            self._audit_session_allow_strict(
                session,
                "action.file_write",
                action_name,
                resolved.relative_repo_path,
                summary,
                device_token,
            )

            return {
                "actionId": action_id,
                "actionType": action_name,
                "allowlistId": allowlist.id,
                "targetPath": resolved.relative_repo_path,
                "bytesWritten": len(encoded),
                "previewSha256": computed_preview_sha256,
                "reportSynced": report_synced,
            }

        program = command_args[0]
        try:
            proc = subprocess.run(
                command_args,
                cwd=str(resolved.resolved_path),
                shell=False,
                capture_output=True,
                timeout=max(self.config.io_timeout_secs, 30),
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            summary = redact_secrets(f"Failed spawning command '{program}': {exc}")
            with contextlib.suppress(AgentError):
                self.backend.report_action_complete(
                    device_token,
                    action_id,
                    ReportExecutionRequest(
                        consent_token=consent_token,
                        preview_sha256=computed_preview_sha256,
                        execution_status="FAILED",
                        exit_code=-1,
                        summary=summary,
                    ),
                )
            spawn_err = AgentError.internal(summary)
            self._audit_session_denial(
                session, "action.spawn_failed", action_name, resolved.relative_repo_path, spawn_err
            )
            raise spawn_err from exc

        exit_code = int(proc.returncode)
        stdout = _truncate_utf8(proc.stdout, self.config.max_command_output_bytes)
        stderr = _truncate_utf8(proc.stderr, self.config.max_command_output_bytes)
        exec_status = "EXECUTED" if exit_code == 0 else "FAILED"
        summary = redact_secrets(
            f"Command '{program}' exited with code {exit_code} in {resolved.relative_repo_path}"
        )

        report_synced = False
        try:
            self.backend.report_action_complete(
                device_token,
                action_id,
                ReportExecutionRequest(
                    consent_token=consent_token,
                    preview_sha256=computed_preview_sha256,
                    execution_status=exec_status,
                    exit_code=exit_code,
                    summary=summary,
                ),
            )
            report_synced = True
        except AgentError:
            report_synced = False

        self._audit_session_allow_strict(
            session,
            "action.command",
            action_name,
            resolved.relative_repo_path,
            summary,
            device_token,
        )

        return {
            "actionId": action_id,
            "actionType": action_name,
            "allowlistId": allowlist.id,
            "targetPath": resolved.relative_repo_path,
            "exitCode": exit_code,
            "stdout": stdout,
            "stderr": stderr,
            "previewSha256": computed_preview_sha256,
            "reportSynced": report_synced,
        }

    def _write_audit_strict(
        self,
        event_type: str,
        device_id: str | None,
        workspace_id: str | None,
        action_type: str | None,
        target_path: str | None,
        allowed: bool,
        status_code: int,
        detail: str,
    ) -> None:
        entry = AuditEntry(
            timestamp=now_unix_iso_like(),
            event_type=event_type,
            device_id=device_id,
            workspace_id=workspace_id,
            action_type=action_type,
            target_path=target_path,
            allowed=allowed,
            status_code=status_code,
            detail=detail,
        )
        self.audit.record(entry)

    def _write_audit(
        self,
        event_type: str,
        device_id: str | None,
        workspace_id: str | None,
        action_type: str | None,
        target_path: str | None,
        allowed: bool,
        status_code: int,
        detail: str,
    ) -> None:
        with contextlib.suppress(AgentError):
            self._write_audit_strict(
                event_type,
                device_id,
                workspace_id,
                action_type,
                target_path,
                allowed,
                status_code,
                detail,
            )

    def _audit_session_denial(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        err: AgentError,
    ) -> None:
        code, _ = err.http_status()
        self._write_audit(
            event_type,
            session.device.id,
            session.device.workspace_id,
            action_type,
            target_path,
            False,
            code,
            err.message,
        )

    def _audit_session_allow(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
        device_token: str,
    ) -> None:
        ts = now_unix_iso_like()
        self._write_audit(
            event_type,
            session.device.id,
            session.device.workspace_id,
            action_type,
            target_path,
            True,
            200,
            detail,
        )
        sync_ev = LocalAuditSyncEvent(
            event_type=redact_secrets(event_type),
            action_type=action_type,
            target_path=redact_secrets(target_path) if target_path is not None else None,
            allowed=True,
            detail=redact_secrets(detail),
            timestamp=ts,
        )
        with contextlib.suppress(AgentError):
            self.backend.sync_audit_events(device_token, [sync_ev])

    def _audit_session_allow_strict(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
        device_token: str,
    ) -> None:
        ts = now_unix_iso_like()
        self._write_audit_strict(
            event_type,
            session.device.id,
            session.device.workspace_id,
            action_type,
            target_path,
            True,
            200,
            detail,
        )
        sync_ev = LocalAuditSyncEvent(
            event_type=redact_secrets(event_type),
            action_type=action_type,
            target_path=redact_secrets(target_path) if target_path is not None else None,
            allowed=True,
            detail=redact_secrets(detail),
            timestamp=ts,
        )
        with contextlib.suppress(AgentError):
            self.backend.sync_audit_events(device_token, [sync_ev])

    def _virtual_lab_audit_adapter(self) -> _ServerVirtualLabAuditAdapter:
        return _ServerVirtualLabAuditAdapter(self)

    def _handle_virtual_lab_host_resources(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        return handle_host_resources(
            session=session,
            payload=payload,
            device_token=device_token,
            config=self.config,
            executor=self._virtual_lab_executor,
            audit=self._virtual_lab_audit_adapter(),
        )

    def _handle_virtual_lab_verify_sha256(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        return handle_verify_sha256(
            session=session,
            payload=payload,
            device_token=device_token,
            audit=self._virtual_lab_audit_adapter(),
        )

    def _handle_virtual_lab_action_execute(
        self,
        session: DeviceSession,
        payload: dict[str, Any],
        device_token: str,
    ) -> dict[str, Any]:
        return handle_virtual_lab_action_execute(
            session=session,
            payload=payload,
            device_token=device_token,
            config=self.config,
            backend=self.backend,
            executor=self._virtual_lab_executor,
            audit=self._virtual_lab_audit_adapter(),
        )


class _ServerVirtualLabAuditAdapter:
    def __init__(self, server: LocalAgentServer) -> None:
        self._server = server

    def record_denial(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        err: AgentError,
    ) -> None:
        code, _ = err.http_status()
        self._server._write_audit(
            event_type,
            session.device.id,
            session.device.workspace_id,
            action_type,
            target_path,
            False,
            code,
            redact_virtual_lab_text(err.message),
        )

    def record_executing(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
    ) -> None:
        self._server._write_audit_strict(
            event_type,
            session.device.id,
            session.device.workspace_id,
            action_type,
            target_path,
            True,
            200,
            redact_virtual_lab_text(detail),
        )

    def record_allow(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
        device_token: str,
    ) -> None:
        self._server._audit_session_allow(
            session,
            event_type,
            action_type,
            target_path,
            redact_virtual_lab_text(detail),
            device_token,
        )

    def record_allow_strict(
        self,
        session: DeviceSession,
        event_type: str,
        action_type: str | None,
        target_path: str | None,
        detail: str,
        device_token: str,
    ) -> None:
        self._server._audit_session_allow_strict(
            session,
            event_type,
            action_type,
            target_path,
            redact_virtual_lab_text(detail),
            device_token,
        )
