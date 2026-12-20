"""Structured error types mapped to HTTP status codes for ATLAS Local Agent."""

from __future__ import annotations

from enum import StrEnum


class ErrorCode(StrEnum):
    BAD_REQUEST = "BAD_REQUEST"
    UNAUTHORIZED = "UNAUTHORIZED"
    FORBIDDEN = "FORBIDDEN"
    NOT_FOUND = "NOT_FOUND"
    CONFLICT = "CONFLICT"
    PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE"
    SERVICE_UNAVAILABLE = "SERVICE_UNAVAILABLE"
    INTERNAL = "INTERNAL"


_HTTP_STATUS_MAP: dict[ErrorCode, tuple[int, str]] = {
    ErrorCode.BAD_REQUEST: (400, "Bad Request"),
    ErrorCode.UNAUTHORIZED: (401, "Unauthorized"),
    ErrorCode.FORBIDDEN: (403, "Forbidden"),
    ErrorCode.NOT_FOUND: (404, "Not Found"),
    ErrorCode.CONFLICT: (409, "Conflict"),
    ErrorCode.PAYLOAD_TOO_LARGE: (413, "Payload Too Large"),
    ErrorCode.SERVICE_UNAVAILABLE: (503, "Service Unavailable"),
    ErrorCode.INTERNAL: (500, "Internal Server Error"),
}


class AgentError(Exception):
    """Domain error with deterministic HTTP status mapping."""

    def __init__(self, code: ErrorCode, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def http_status(self) -> tuple[int, str]:
        return _HTTP_STATUS_MAP[self.code]

    @classmethod
    def bad_request(cls, message: str) -> AgentError:
        return cls(ErrorCode.BAD_REQUEST, message)

    @classmethod
    def unauthorized(cls, message: str) -> AgentError:
        return cls(ErrorCode.UNAUTHORIZED, message)

    @classmethod
    def forbidden(cls, message: str) -> AgentError:
        return cls(ErrorCode.FORBIDDEN, message)

    @classmethod
    def not_found(cls, message: str) -> AgentError:
        return cls(ErrorCode.NOT_FOUND, message)

    @classmethod
    def conflict(cls, message: str) -> AgentError:
        return cls(ErrorCode.CONFLICT, message)

    @classmethod
    def payload_too_large(cls, message: str) -> AgentError:
        return cls(ErrorCode.PAYLOAD_TOO_LARGE, message)

    @classmethod
    def service_unavailable(cls, message: str) -> AgentError:
        return cls(ErrorCode.SERVICE_UNAVAILABLE, message)

    @classmethod
    def internal(cls, message: str) -> AgentError:
        return cls(ErrorCode.INTERNAL, message)

    def __str__(self) -> str:
        return self.message
