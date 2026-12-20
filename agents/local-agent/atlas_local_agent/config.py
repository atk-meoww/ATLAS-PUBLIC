"""Configuration loading and strict loopback/origin validation for ATLAS Local Agent."""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from pathlib import Path

from atlas_local_agent.errors import AgentError

DEFAULT_BIND_HOST = "127.0.0.1"
DEFAULT_BIND_PORT = 4765
DEFAULT_API_BASE_URL = "http://127.0.0.1:4000"
DEFAULT_MAX_HEADER_BYTES = 16 * 1024
DEFAULT_MAX_BODY_BYTES = 1024 * 1024
DEFAULT_MAX_READ_BYTES = 512 * 1024
DEFAULT_MAX_WRITE_BYTES = 512 * 1024
DEFAULT_MAX_COMMAND_OUTPUT_BYTES = 256 * 1024
DEFAULT_IO_TIMEOUT_SECS = 10

DEFAULT_ALLOWED_ORIGINS: tuple[str, ...] = (
    "http://localhost:3000",
    "http://127.0.0.1:3000",
)


def validate_loopback_bind_host(host: str) -> None:
    """Strictly permit ONLY loopback literal IP addresses (127.0.0.1 or ::1).

    Rejects 0.0.0.0, ::, LAN IPs, and hostnames (fails closed).
    """
    trimmed = host.strip()
    if trimmed not in ("127.0.0.1", "::1"):
        raise AgentError.forbidden(
            f"Refusing non-loopback bind host '{trimmed}': only 127.0.0.1 or ::1 is permitted"
        )


def _default_audit_log_path() -> Path:
    if sys.platform.startswith("win"):
        base = os.environ.get("LOCALAPPDATA", "").strip()
        root = Path(base) if base else (Path.home() / "AppData" / "Local")
    else:
        base = os.environ.get("XDG_STATE_HOME", "").strip()
        root = Path(base) if base else (Path.home() / ".local" / "state")
    return root / "atlas-local-agent" / "audit.jsonl"


@dataclass(slots=True)
class AgentConfig:
    bind_host: str = DEFAULT_BIND_HOST
    bind_port: int = DEFAULT_BIND_PORT
    api_base_url: str = DEFAULT_API_BASE_URL
    allowed_origins: list[str] = field(default_factory=lambda: list(DEFAULT_ALLOWED_ORIGINS))
    audit_log_path: Path = field(default_factory=_default_audit_log_path)
    max_header_bytes: int = DEFAULT_MAX_HEADER_BYTES
    max_body_bytes: int = DEFAULT_MAX_BODY_BYTES
    max_read_bytes: int = DEFAULT_MAX_READ_BYTES
    max_write_bytes: int = DEFAULT_MAX_WRITE_BYTES
    max_command_output_bytes: int = DEFAULT_MAX_COMMAND_OUTPUT_BYTES
    io_timeout_secs: int = DEFAULT_IO_TIMEOUT_SECS

    @classmethod
    def from_env(cls) -> AgentConfig:
        bind_host = os.environ.get("ATLAS_LOCAL_AGENT_HOST", DEFAULT_BIND_HOST).strip()

        raw_port = os.environ.get("ATLAS_LOCAL_AGENT_PORT")
        if raw_port is None or not raw_port.strip():
            raw_port = os.environ.get("LOCAL_AGENT_DEFAULT_PORT")

        if raw_port is not None and raw_port.strip():
            port_str = raw_port.strip()
            try:
                bind_port = int(port_str, 10)
            except ValueError as exc:
                raise AgentError.bad_request("Invalid ATLAS_LOCAL_AGENT_PORT") from exc
            if bind_port < 0 or bind_port > 65535:
                raise AgentError.bad_request("Invalid ATLAS_LOCAL_AGENT_PORT")
        else:
            bind_port = DEFAULT_BIND_PORT

        raw_api = os.environ.get("ATLAS_API_URL", "").strip()
        if not raw_api:
            raw_api = os.environ.get("NEXT_PUBLIC_API_URL", "").strip()
        api_base_url = (raw_api or DEFAULT_API_BASE_URL).rstrip("/")

        raw_origins = os.environ.get("ATLAS_LOCAL_AGENT_ORIGINS", "").strip()
        if not raw_origins:
            raw_origins = os.environ.get("CORS_ORIGIN", "").strip()

        if raw_origins:
            allowed_origins = [s.strip() for s in raw_origins.split(",") if s.strip()]
        else:
            allowed_origins = list(DEFAULT_ALLOWED_ORIGINS)

        raw_audit = os.environ.get("ATLAS_LOCAL_AGENT_AUDIT_LOG", "").strip()
        audit_log_path = Path(raw_audit) if raw_audit else _default_audit_log_path()

        cfg = cls(
            bind_host=bind_host,
            bind_port=bind_port,
            api_base_url=api_base_url,
            allowed_origins=allowed_origins,
            audit_log_path=audit_log_path,
        )
        cfg.validate()
        return cfg

    def validate(self) -> None:
        validate_loopback_bind_host(self.bind_host)

        if self.bind_port < 0 or self.bind_port > 65535 or (0 < self.bind_port < 1024):
            raise AgentError.bad_request(f"Bind port {self.bind_port} must be 0 or in 1024..=65535")

        if not self.allowed_origins:
            raise AgentError.bad_request("At least one explicit Origin must be configured")

        for origin in self.allowed_origins:
            if origin == "*" or "*" in origin:
                raise AgentError.forbidden("Wildcard '*' is forbidden in allowed_origins")
            if not origin.startswith("http://") and not origin.startswith("https://"):
                raise AgentError.bad_request(f"Invalid origin scheme in allowed_origins: {origin}")

        if not self.api_base_url.startswith("http://") and not self.api_base_url.startswith(
            "https://"
        ):
            raise AgentError.bad_request("api_base_url must start with http:// or https://")

    def socket_addr_string(self) -> str:
        if self.bind_host == "::1":
            return f"[::1]:{self.bind_port}"
        return f"{self.bind_host}:{self.bind_port}"
