"""Strict HTTP request parsing, Host/Origin defense, and RFC 8259 JSON utilities."""

from __future__ import annotations

import json
import socket
from dataclasses import dataclass
from typing import Any

from atlas_local_agent.config import AgentConfig
from atlas_local_agent.errors import AgentError

MAX_JSON_DEPTH = 64


@dataclass(slots=True)
class HttpRequest:
    method: str
    path: str
    headers: list[tuple[str, str]]
    body: bytes
    matched_origin: str | None

    def header(self, name: str) -> str | None:
        target = name.lower()
        for k, v in self.headers:
            if k == target:
                return v
        return None

    def bearer_token(self) -> str | None:
        auth = self.header("authorization")
        if auth is None:
            return None
        trimmed = auth.strip()
        if len(trimmed) >= 7 and trimmed[:7].lower() == "bearer ":
            token = trimmed[7:].strip()
            if token:
                return token
        return None


def _reject_json_constant(val: str) -> Any:
    raise AgentError.bad_request(f"Non-finite or invalid JSON constant: {val}")


def _validate_json_value(value: Any, depth: int) -> None:
    if depth > MAX_JSON_DEPTH:
        raise AgentError.bad_request("JSON nesting depth limit exceeded")
    if isinstance(value, str):
        # Reject unpaired UTF-16 surrogates (RFC 8259 / valid UTF-8 requirement).
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as exc:
            raise AgentError.bad_request("Unpaired UTF-16 surrogate in JSON string") from exc
    elif isinstance(value, list):
        for item in value:
            _validate_json_value(item, depth + 1)
    elif isinstance(value, dict):
        for k, v in value.items():
            _validate_json_value(k, depth + 1)
            _validate_json_value(v, depth + 1)


def parse_json_strict(raw: str) -> Any:
    """Parse RFC 8259 JSON strictly, rejecting NaN/Infinity, lone surrogates, and trailing data."""
    if not raw or not raw.strip():
        raise AgentError.bad_request("Empty JSON value")
    try:
        parsed = json.loads(raw, parse_constant=_reject_json_constant)
    except AgentError:
        raise
    except (json.JSONDecodeError, ValueError, RecursionError) as exc:
        raise AgentError.bad_request(f"Invalid JSON input: {exc}") from exc
    _validate_json_value(parsed, 0)
    return parsed


def to_compact_json(value: Any) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


def validate_loopback_host_header(host: str, bound_port: int) -> None:
    trimmed = host.strip()
    if not trimmed or "/" in trimmed or "@" in trimmed:
        raise AgentError.forbidden("Invalid Host header")

    hostname: str
    port_opt: int | None
    if trimmed.startswith("["):
        rest = trimmed[1:]
        end = rest.find("]")
        if end == -1:
            raise AgentError.forbidden("Malformed IPv6 Host header")
        ip = rest[:end]
        after = rest[end + 1 :]
        if after.startswith(":"):
            port_str = after[1:]
            if not port_str.isdigit():
                raise AgentError.forbidden("Invalid port in Host header")
            port_opt = int(port_str, 10)
            if port_opt > 65535:
                raise AgentError.forbidden("Invalid port in Host header")
        elif after == "":
            port_opt = None
        else:
            raise AgentError.forbidden("Malformed Host header")
        hostname = f"[{ip}]"
    elif ":" in trimmed:
        h, p = trimmed.rsplit(":", 1)
        if not p.isdigit():
            raise AgentError.forbidden("Invalid port in Host header")
        port_opt = int(p, 10)
        if port_opt > 65535:
            raise AgentError.forbidden("Invalid port in Host header")
        hostname = h
    else:
        hostname = trimmed
        port_opt = None

    host_ok = hostname in ("127.0.0.1", "[::1]") or hostname.lower() == "localhost"
    if not host_ok:
        raise AgentError.forbidden(
            f"Untrusted Host header '{trimmed}' rejected (DNS-rebinding defense)"
        )

    port_ok = port_opt == bound_port if port_opt is not None else bound_port == 80
    if not port_ok:
        raise AgentError.forbidden(f"Host port mismatch for '{trimmed}' (expected {bound_port})")


def validate_allowed_origin(origin: str, allowed_origins: list[str]) -> str:
    normalized = origin.strip().rstrip("/")
    if not normalized or normalized == "null" or normalized == "*":
        raise AgentError.forbidden("Untrusted Origin header rejected")

    for allowed in allowed_origins:
        candidate = allowed.strip().rstrip("/")
        if candidate == "*" or "*" in candidate:
            continue
        if normalized.lower() == candidate.lower():
            return origin.strip()

    raise AgentError.forbidden(f"Origin '{normalized}' is not in the configured allowlist")


def read_http_request(
    sock: socket.socket,
    config: AgentConfig,
    bound_port: int,
) -> HttpRequest:
    timeout = float(max(config.io_timeout_secs, 1))
    sock.settimeout(timeout)

    buf = bytearray()
    header_end = -1
    while True:
        idx = buf.find(b"\r\n\r\n")
        if idx != -1:
            header_end = idx
            break
        if len(buf) >= config.max_header_bytes:
            raise AgentError.payload_too_large("HTTP request headers exceed maximum size")
        try:
            chunk = sock.recv(2048)
        except OSError as exc:
            raise AgentError.bad_request(f"Failed reading HTTP request: {exc}") from exc
        if not chunk:
            raise AgentError.bad_request("Empty or incomplete HTTP request")
        if len(buf) + len(chunk) > config.max_header_bytes:
            raise AgentError.payload_too_large("HTTP request headers exceed 16 KiB limit")
        buf.extend(chunk)

    try:
        header_str = bytes(buf[:header_end]).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise AgentError.bad_request("HTTP request headers must be valid UTF-8") from exc

    lines = header_str.split("\r\n")
    if not lines:
        raise AgentError.bad_request("Missing HTTP request line")

    request_line = lines[0]
    req_parts = request_line.split()
    if len(req_parts) != 3:
        raise AgentError.bad_request("Unsupported HTTP request line")

    method = req_parts[0].upper()
    target = req_parts[1]
    version = req_parts[2]
    if version not in ("HTTP/1.1", "HTTP/1.0"):
        raise AgentError.bad_request("Unsupported HTTP request line")

    path = target.split("?", 1)[0]

    headers: list[tuple[str, str]] = []
    host_values: list[str] = []
    origin_values: list[str] = []
    content_length: int | None = None

    for line in lines[1:]:
        if not line:
            continue
        if ":" not in line:
            raise AgentError.bad_request("Malformed HTTP header line")
        raw_name, raw_val = line.split(":", 1)
        name = raw_name.strip().lower()
        val = raw_val.strip()
        if not name or any(c.isspace() for c in name):
            raise AgentError.bad_request("Invalid HTTP header name")

        if name == "host":
            host_values.append(val)
        elif name == "origin":
            origin_values.append(val)
        elif name == "transfer-encoding":
            if "chunked" in val.lower():
                raise AgentError.bad_request("Chunked request bodies are not supported")
        elif name == "content-length":
            if not val.isdigit():
                raise AgentError.bad_request("Invalid Content-Length header")
            parsed_len = int(val, 10)
            if content_length is not None and content_length != parsed_len:
                raise AgentError.bad_request("Conflicting Content-Length headers")
            content_length = parsed_len

        headers.append((name, val))

    if len(host_values) != 1:
        raise AgentError.forbidden("Request must include a single valid loopback Host header")
    validate_loopback_host_header(host_values[0], bound_port)

    matched_origin: str | None
    if not origin_values:
        matched_origin = None
    elif len(origin_values) == 1:
        matched_origin = validate_allowed_origin(origin_values[0], config.allowed_origins)
    else:
        raise AgentError.forbidden("Duplicate Origin headers are forbidden")

    expected_len = content_length if content_length is not None else 0
    if expected_len > config.max_body_bytes:
        raise AgentError.payload_too_large(
            f"Request body exceeds maximum size of {config.max_body_bytes} bytes"
        )

    already_read = bytes(buf[header_end + 4 :])
    if len(already_read) > expected_len:
        raise AgentError.bad_request("Request sent more body bytes than Content-Length")

    body_buf = bytearray(already_read)
    while len(body_buf) < expected_len:
        remaining = expected_len - len(body_buf)
        try:
            chunk = sock.recv(min(remaining, 2048))
        except OSError as exc:
            raise AgentError.bad_request(f"Failed reading HTTP body: {exc}") from exc
        if not chunk:
            raise AgentError.bad_request("Connection closed before full request body was received")
        body_buf.extend(chunk)

    return HttpRequest(
        method=method,
        path=path,
        headers=headers,
        body=bytes(body_buf),
        matched_origin=matched_origin,
    )


def write_http_json_response(
    sock: socket.socket,
    status_code: int,
    reason: str,
    matched_origin: str | None,
    body: Any,
) -> None:
    json_bytes = to_compact_json(body).encode("utf-8")
    lines = [
        f"HTTP/1.1 {status_code} {reason}",
        "Content-Type: application/json; charset=utf-8",
        f"Content-Length: {len(json_bytes)}",
        "X-Content-Type-Options: nosniff",
        "Cache-Control: no-store",
        "Connection: close",
    ]
    if matched_origin is not None:
        lines.extend(
            [
                f"Access-Control-Allow-Origin: {matched_origin}",
                "Vary: Origin",
                "Access-Control-Allow-Methods: GET, POST, OPTIONS",
                "Access-Control-Allow-Headers: Authorization, Content-Type",
            ]
        )
    header_bytes = ("\r\n".join(lines) + "\r\n\r\n").encode("utf-8")
    sock.sendall(header_bytes + json_bytes)


def write_options_preflight_response(sock: socket.socket, matched_origin: str) -> None:
    resp = (
        "HTTP/1.1 204 No Content\r\n"
        f"Access-Control-Allow-Origin: {matched_origin}\r\n"
        "Vary: Origin\r\n"
        "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        "Access-Control-Allow-Headers: Authorization, Content-Type\r\n"
        "Access-Control-Max-Age: 300\r\n"
        "Content-Length: 0\r\n"
        "Connection: close\r\n\r\n"
    )
    sock.sendall(resp.encode("utf-8"))


def write_error_response(
    sock: socket.socket,
    err: AgentError,
    matched_origin: str | None,
) -> None:
    code, reason = err.http_status()
    payload = {
        "statusCode": code,
        "error": reason,
        "message": err.message,
    }
    write_http_json_response(sock, code, reason, matched_origin, payload)
