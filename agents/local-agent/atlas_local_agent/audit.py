"""Thread-safe JSONL audit logging and secret redaction for ATLAS Local Agent."""

from __future__ import annotations

import json
import os
import stat
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from atlas_local_agent.errors import AgentError

_FILE_ATTRIBUTE_REPARSE_POINT = 0x0400

_PREFIXES: tuple[str, ...] = (
    "atlas_pair_",
    "atlas_dev_",
    "atlas_con_",
    "atlas_vlc_",
    "atlas_vl_con_",
    "github_pat_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "sk-",
    "AKIA",
    "ASIA",
    "xoxb-",
    "xoxp-",
    "AIza",
    "eyJ",
)

_SENSITIVE_KEYS: tuple[str, ...] = (
    "password",
    "secret",
    "token",
    "api_key",
    "apikey",
    "client_secret",
    "access_token",
    "refresh_token",
    "consent_token",
    "authorization",
)


def _is_token_char(ch: str) -> bool:
    return ch.isascii() and (ch.isalnum() or ch in "_-.+/=")


def _redact_pem_blocks(text: str) -> str:
    out: list[str] = []
    rest = text
    while True:
        start = rest.find("-----BEGIN ")
        if start == -1:
            break
        out.append(rest[:start])
        after_begin = rest[start:]
        end_marker = after_begin.find("-----END ")
        if end_marker != -1:
            after_end = after_begin[end_marker:]
            end_dashes = after_end.find("-----")
            if end_dashes != -1:
                tail = after_end[end_dashes + 5 :]
                final_dashes = tail.find("-----")
                if final_dashes != -1:
                    out.append("[REDACTED_PRIVATE_KEY]")
                    rest = tail[final_dashes + 5 :]
                    continue
        out.append("[REDACTED_PRIVATE_KEY]")
        return "".join(out)
    out.append(rest)
    return "".join(out)


def _redact_bearer_tokens(text: str) -> str:
    out: list[str] = []
    n = len(text)
    i = 0
    while i < n:
        if i + 7 <= n and text[i : i + 7].lower() == "bearer ":
            boundary_ok = i == 0 or not (text[i - 1].isascii() and text[i - 1].isalnum())
            if boundary_ok:
                out.append("Bearer [REDACTED]")
                i += 7
                while i < n and text[i] == " ":
                    i += 1
                while i < n and _is_token_char(text[i]):
                    i += 1
                continue
        out.append(text[i])
        i += 1
    return "".join(out)


def _redact_prefixed_tokens(text: str) -> str:
    out: list[str] = []
    n = len(text)
    i = 0
    while i < n:
        matched_end: int | None = None
        for prefix in _PREFIXES:
            if text.startswith(prefix, i):
                boundary_ok = i == 0 or not _is_token_char(text[i - 1])
                if boundary_ok:
                    end = i + len(prefix)
                    while end < n and (_is_token_char(text[end]) or text[end] == "."):
                        end += 1
                    token = text[i:end]
                    if prefix == "eyJ":
                        is_secret = token.count(".") >= 2 and len(token) >= 20
                    else:
                        is_secret = (end - (i + len(prefix))) >= 4
                    if is_secret:
                        matched_end = end
                        break
        if matched_end is not None:
            out.append("[REDACTED]")
            i = matched_end
        else:
            out.append(text[i])
            i += 1
    return "".join(out)


def _redact_key_value_secrets(text: str) -> str:
    out: list[str] = []
    lower = text.lower()
    n = len(text)
    i = 0
    while i < n:
        replaced: tuple[str, int] | None = None
        for key in _SENSITIVE_KEYS:
            if lower.startswith(key, i):
                prev_ok = i == 0 or not (text[i - 1].isascii() and text[i - 1].isalnum())
                after = i + len(key)
                if prev_ok and after < n and text[after] in ("=", ":"):
                    val_start = after + 1
                    while val_start < n and text[val_start] == " ":
                        val_start += 1
                    val_end = val_start
                    if val_start < n and text[val_start] in ('"', "'"):
                        quote = text[val_start]
                        val_end = val_start + 1
                        while val_end < n and text[val_end] != quote:
                            val_end += 1
                        if val_end < n:
                            val_end += 1
                    else:
                        while (
                            val_end < n
                            and not (text[val_end].isascii() and text[val_end].isspace())
                            and text[val_end] not in (",", ";")
                        ):
                            val_end += 1
                    if val_end > val_start:
                        replaced = (text[i : after + 1], val_end)
                        break
        if replaced is not None:
            prefix_slice, val_end = replaced
            out.append(prefix_slice)
            out.append("[REDACTED]")
            i = val_end
        else:
            out.append(text[i])
            i += 1
    return "".join(out)


def redact_secrets(input_text: str) -> str:
    """Scrub bearer tokens, ATLAS tokens, API keys, AWS keys, JWTs, PEM blocks, and KV secrets."""
    text = _redact_pem_blocks(input_text)
    text = _redact_bearer_tokens(text)
    text = _redact_prefixed_tokens(text)
    text = _redact_key_value_secrets(text)
    return text


def now_unix_iso_like() -> str:
    return str(int(time.time()))


@dataclass(slots=True)
class AuditEntry:
    timestamp: str
    event_type: str
    device_id: str | None
    workspace_id: str | None
    action_type: str | None
    target_path: str | None
    allowed: bool
    status_code: int
    detail: str


class AuditLogger:
    def __init__(self, path: Path) -> None:
        self._path = path
        self._lock = threading.Lock()

    @property
    def path(self) -> Path:
        return self._path

    def record(self, entry: AuditEntry) -> None:
        parent = self._path.parent
        payload = {
            "timestamp": entry.timestamp,
            "eventType": redact_secrets(entry.event_type),
            "deviceId": redact_secrets(entry.device_id) if entry.device_id is not None else None,
            "workspaceId": (
                redact_secrets(entry.workspace_id) if entry.workspace_id is not None else None
            ),
            "actionType": (
                redact_secrets(entry.action_type) if entry.action_type is not None else None
            ),
            "targetPath": (
                redact_secrets(entry.target_path) if entry.target_path is not None else None
            ),
            "allowed": entry.allowed,
            "statusCode": entry.status_code,
            "detail": redact_secrets(entry.detail),
        }
        json_line = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)

        with self._lock:
            try:
                if str(parent) not in ("", "."):
                    if parent.is_symlink():
                        raise AgentError.internal("Failed to write local audit log")
                    parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    parent_st = os.lstat(parent)
                    parent_attrs = getattr(parent_st, "st_file_attributes", 0)
                    if (
                        stat.S_ISLNK(parent_st.st_mode)
                        or (parent_attrs & _FILE_ATTRIBUTE_REPARSE_POINT) != 0
                        or not stat.S_ISDIR(parent_st.st_mode)
                    ):
                        raise AgentError.internal("Failed to write local audit log")
                    getuid = getattr(os, "getuid", None)
                    if os.name != "nt" and callable(getuid) and parent_st.st_uid == getuid():
                        os.chmod(parent, 0o700)

                if os.path.islink(self._path):
                    raise AgentError.internal("Failed to write local audit log")
                try:
                    existing_st = os.lstat(self._path)
                except FileNotFoundError:
                    existing_st = None
                if existing_st is not None:
                    existing_attrs = getattr(existing_st, "st_file_attributes", 0)
                    if (
                        stat.S_ISLNK(existing_st.st_mode)
                        or (existing_attrs & _FILE_ATTRIBUTE_REPARSE_POINT) != 0
                        or not stat.S_ISREG(existing_st.st_mode)
                    ):
                        raise AgentError.internal("Failed to write local audit log")

                flags = (
                    os.O_WRONLY
                    | os.O_CREAT
                    | os.O_APPEND
                    | getattr(os, "O_NOFOLLOW", 0)
                    | getattr(os, "O_BINARY", 0)
                )
                fd = os.open(str(self._path), flags, 0o600)
                try:
                    file_st = os.fstat(fd)
                    if not stat.S_ISREG(file_st.st_mode):
                        raise AgentError.internal("Failed to write local audit log")
                    fh = os.fdopen(fd, "a", encoding="utf-8", newline="\n")
                except BaseException:
                    os.close(fd)
                    raise
                with fh:
                    fh.write(f"{json_line}\n")
                    fh.flush()
            except AgentError:
                raise
            except OSError as exc:
                raise AgentError.internal("Failed to write local audit log") from exc
