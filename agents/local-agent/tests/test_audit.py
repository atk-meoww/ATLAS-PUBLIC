import os
import stat
from pathlib import Path

import pytest

from atlas_local_agent.audit import AuditEntry, AuditLogger, redact_secrets
from atlas_local_agent.errors import AgentError


def _sample_entry() -> AuditEntry:
    return AuditEntry(
        timestamp="1700000000",
        event_type="action.file_write",
        device_id="dev_1",
        workspace_id="ws_1",
        action_type="FILE_WRITE",
        target_path="src/app.ts",
        allowed=True,
        status_code=200,
        detail="ok",
    )


def test_audit_logger_sets_posix_permissions_and_rejects_symlinks(tmp_path: Path) -> None:
    audit_dir = tmp_path / "state" / "atlas-local-agent"
    audit_path = audit_dir / "audit.jsonl"
    logger = AuditLogger(audit_path)
    logger.record(_sample_entry())

    assert audit_path.is_file()
    if os.name != "nt":
        assert stat.S_IMODE(audit_dir.stat().st_mode) == 0o700
        assert stat.S_IMODE(audit_path.stat().st_mode) == 0o600

    # Target directory instead of file fails closed with AgentError
    dir_audit = AuditLogger(tmp_path)
    with pytest.raises(AgentError):
        dir_audit.record(_sample_entry())

    # Symlink audit log target fails closed
    real_target = tmp_path / "real_target.jsonl"
    real_target.write_text("", encoding="utf-8")
    symlink_audit = tmp_path / "symlink_audit.jsonl"
    try:
        os.symlink(real_target, symlink_audit)
        symlink_created = True
    except OSError:
        symlink_created = False

    if symlink_created:
        try:
            with pytest.raises(AgentError):
                AuditLogger(symlink_audit).record(_sample_entry())
        finally:
            symlink_audit.unlink(missing_ok=True)


def test_redacts_tokens_keys_and_pem_blocks() -> None:
    raw = (
        "auth=Bearer atlas_dev_abc123456 sk-" + "proj-secret12345 ghp_" + "1234567890abcdef "
        "AKIA" + "IOSFODNN7EXAMPLE atlas_pair_xyz98765 atlas_con_qwert12345 "
        "atlas_vlc_vlab12345 atlas_vl_con_vlab67890 "
        "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----"
    )
    scrubbed = redact_secrets(raw)
    assert "atlas_dev_abc123456" not in scrubbed
    assert "sk-" + "proj-secret12345" not in scrubbed
    assert "ghp_" + "1234567890abcdef" not in scrubbed
    assert "AKIA" + "IOSFODNN7EXAMPLE" not in scrubbed
    assert "atlas_pair_xyz98765" not in scrubbed
    assert "atlas_con_qwert12345" not in scrubbed
    assert "atlas_vlc_vlab12345" not in scrubbed
    assert "atlas_vl_con_vlab67890" not in scrubbed
    assert "MIIE" not in scrubbed
    assert "[REDACTED]" in scrubbed
    assert "[REDACTED_PRIVATE_KEY]" in scrubbed
