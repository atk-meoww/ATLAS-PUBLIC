import sys
import tempfile
from pathlib import Path

import pytest

from atlas_local_agent.config import (
    AgentConfig,
    _default_audit_log_path,
    validate_loopback_bind_host,
)
from atlas_local_agent.errors import AgentError


def test_default_audit_log_path_is_per_user_and_not_shared_temp(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    real_default = _default_audit_log_path()
    assert Path(tempfile.gettempdir()) not in real_default.parents
    assert real_default.name == "audit.jsonl"
    assert real_default.parent.name == "atlas-local-agent"

    if sys.platform.startswith("win"):
        custom_local = tmp_path / "LocalAppData"
        monkeypatch.setenv("LOCALAPPDATA", str(custom_local))
        resolved = _default_audit_log_path()
        assert resolved == custom_local / "atlas-local-agent" / "audit.jsonl"
        monkeypatch.delenv("LOCALAPPDATA", raising=False)
        assert _default_audit_log_path() == (
            Path.home() / "AppData" / "Local" / "atlas-local-agent" / "audit.jsonl"
        )
    else:
        custom_state = tmp_path / "xdg_state"
        monkeypatch.setenv("XDG_STATE_HOME", str(custom_state))
        resolved = _default_audit_log_path()
        assert resolved == custom_state / "atlas-local-agent" / "audit.jsonl"
        monkeypatch.delenv("XDG_STATE_HOME", raising=False)
        assert _default_audit_log_path() == (
            Path.home() / ".local" / "state" / "atlas-local-agent" / "audit.jsonl"
        )


def test_rejects_non_loopback_bind_hosts() -> None:
    for bad in ("0.0.0.0", "::", "192.168.1.10", "localhost"):
        with pytest.raises(AgentError):
            validate_loopback_bind_host(bad)

    validate_loopback_bind_host("127.0.0.1")
    validate_loopback_bind_host("::1")


def test_config_rejects_0_0_0_0_and_wildcard_origin() -> None:
    cfg = AgentConfig(
        bind_host="0.0.0.0",
        bind_port=4765,
        api_base_url="http://127.0.0.1:4000",
        allowed_origins=["http://localhost:3000"],
        audit_log_path=Path("audit.jsonl"),
    )
    with pytest.raises(AgentError):
        cfg.validate()

    cfg.bind_host = "127.0.0.1"
    cfg.allowed_origins = ["*"]
    with pytest.raises(AgentError):
        cfg.validate()

    cfg.allowed_origins = ["ftp://localhost"]
    with pytest.raises(AgentError):
        cfg.validate()

    cfg.allowed_origins = ["http://127.0.0.1:3000"]
    cfg.validate()
