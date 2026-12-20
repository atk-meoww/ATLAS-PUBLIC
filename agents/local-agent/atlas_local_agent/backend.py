"""Backend HTTP client and domain models for communicating with the ATLAS API."""

from __future__ import annotations

import http.client
import json
import ssl
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import urlsplit

from atlas_local_agent.errors import AgentError

_MAX_RESPONSE_BYTES = 2 * 1024 * 1024


@dataclass(slots=True, frozen=True)
class DeviceInfo:
    id: str
    workspace_id: str
    status: str
    capabilities: list[str]
    token_expires_at: str | None


@dataclass(slots=True, frozen=True)
class AllowlistEntry:
    id: str
    workspace_id: str
    device_id: str
    repository_id: str
    local_path: str
    revoked_at: str | None


@dataclass(slots=True, frozen=True)
class DeviceSession:
    device: DeviceInfo
    allowlists: list[AllowlistEntry]
    capabilities: list[str]


@dataclass(slots=True, frozen=True)
class ActionRequestInfo:
    id: str
    workspace_id: str
    device_id: str
    repository_id: str
    action_type: str
    target_path: str
    preview_sha256: str
    command_args: list[str]
    write_content: str | None
    status: str
    allowlist_id: str | None = None
    approved_root: str | None = None


@dataclass(slots=True, frozen=True)
class VerifyConsentRequest:
    consent_token: str
    preview_sha256: str
    allowlist_id: str | None = None
    approved_root: str | None = None


@dataclass(slots=True, frozen=True)
class VerifyConsentResponse:
    approved: bool
    action: ActionRequestInfo


@dataclass(slots=True, frozen=True)
class ReportExecutionRequest:
    consent_token: str
    preview_sha256: str
    execution_status: str
    exit_code: int | None
    summary: str | None


@dataclass(slots=True, frozen=True)
class VirtualLabActionInfo:
    id: str
    workspace_id: str
    plan_id: str
    device_id: str
    action_type: str
    status: str
    command_args: list[str]
    preview_text: str
    preview_sha256: str


@dataclass(slots=True, frozen=True)
class VirtualLabPlanInfo:
    id: str
    workspace_id: str
    vm_name: str
    guest_os: str
    cpu_count: int
    memory_mb: int
    disk_gb: int
    network_mode: str
    status: str
    bridged_warning_accepted: bool


@dataclass(slots=True, frozen=True)
class VerifyVirtualLabConsentResponse:
    approved: bool
    action: VirtualLabActionInfo
    plan: VirtualLabPlanInfo
    snapshot_count: int


@dataclass(slots=True, frozen=True)
class ReportVirtualLabExecutionRequest:
    consent_token: str
    preview_sha256: str
    execution_status: str
    exit_code: int | None = None
    stdout: str | None = None
    stderr: str | None = None
    error_message: str | None = None
    snapshot_id: str | None = None


@dataclass(slots=True, frozen=True)
class LocalAuditSyncEvent:
    event_type: str
    action_type: str | None
    target_path: str | None
    allowed: bool
    detail: str | None
    timestamp: str


@dataclass(slots=True, frozen=True)
class PairingExchangeRequest:
    pairing_code: str
    device_name: str | None
    platform: str
    agent_version: str
    loopback_port: int


@dataclass(slots=True, frozen=True)
class PairingExchangeResponse:
    device: DeviceInfo
    device_token: str
    expires_at: str
    raw_device: dict[str, Any] | None = None


class BackendClient(Protocol):
    def verify_session(self, device_token: str) -> DeviceSession: ...

    def verify_and_consume_consent(
        self,
        device_token: str,
        action_id: str,
        req: VerifyConsentRequest,
    ) -> VerifyConsentResponse: ...

    def report_action_complete(
        self,
        device_token: str,
        action_id: str,
        req: ReportExecutionRequest,
    ) -> None: ...

    def sync_audit_events(
        self,
        device_token: str,
        events: list[LocalAuditSyncEvent],
    ) -> None: ...

    def exchange_pairing(
        self,
        req: PairingExchangeRequest,
    ) -> PairingExchangeResponse: ...

    def verify_virtual_lab_consent(
        self,
        token: str,
        action_id: str,
        consent_token: str,
        preview_sha256: str,
    ) -> VerifyVirtualLabConsentResponse: ...

    def report_virtual_lab_action(
        self,
        token: str,
        action_id: str,
        payload: ReportVirtualLabExecutionRequest | dict[str, Any],
    ) -> None: ...


def _validate_path_segment(seg: str) -> None:
    if not seg or "/" in seg or "\\" in seg or ".." in seg or any(ord(c) < 0x20 for c in seg):
        raise AgentError.bad_request("Invalid identifier path segment")


def _get_str_any(obj: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, str):
            return val
    return None


def _get_bool_any(obj: dict[str, Any], keys: tuple[str, ...]) -> bool | None:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, bool):
            return val
    return None


def _get_int_any(obj: dict[str, Any], keys: tuple[str, ...]) -> int | None:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, int) and not isinstance(val, bool):
            return val
    return None


def _get_str_list_any(obj: dict[str, Any], keys: tuple[str, ...]) -> list[str] | None:
    for key in keys:
        val = obj.get(key)
        if isinstance(val, list):
            return [item for item in val if isinstance(item, str)]
    return None


def _parse_device_info(data: Any) -> DeviceInfo:
    if not isinstance(data, dict):
        raise AgentError.service_unavailable("Missing device object in backend response")
    dev_id = _get_str_any(data, ("id",))
    if not dev_id:
        raise AgentError.service_unavailable("Missing device.id")
    workspace_id = _get_str_any(data, ("workspaceId", "workspace_id")) or ""
    status = _get_str_any(data, ("status",)) or "UNKNOWN"
    token_expires_at = _get_str_any(data, ("tokenExpiresAt", "token_expires_at"))
    capabilities = _get_str_list_any(data, ("capabilities",)) or []
    return DeviceInfo(
        id=dev_id,
        workspace_id=workspace_id,
        status=status,
        capabilities=capabilities,
        token_expires_at=token_expires_at,
    )


def _parse_allowlist_entry(data: Any) -> AllowlistEntry:
    if not isinstance(data, dict):
        raise AgentError.service_unavailable("Invalid allowlist object in backend response")
    entry_id = _get_str_any(data, ("id",))
    if not entry_id:
        raise AgentError.service_unavailable("Missing allowlist.id")
    workspace_id = _get_str_any(data, ("workspaceId", "workspace_id")) or ""
    device_id = _get_str_any(data, ("deviceId", "device_id")) or ""
    repository_id = _get_str_any(data, ("repositoryId", "repository_id"))
    if not repository_id:
        raise AgentError.service_unavailable("Missing allowlist.repositoryId")
    local_path = _get_str_any(data, ("localPath", "local_path"))
    if not local_path:
        raise AgentError.service_unavailable("Missing allowlist.localPath")
    revoked_at = _get_str_any(data, ("revokedAt", "revoked_at"))
    return AllowlistEntry(
        id=entry_id,
        workspace_id=workspace_id,
        device_id=device_id,
        repository_id=repository_id,
        local_path=local_path,
        revoked_at=revoked_at,
    )


def _parse_device_session(data: Any) -> DeviceSession:
    if not isinstance(data, dict):
        raise AgentError.service_unavailable("Invalid session response from backend")
    device = _parse_device_info(data.get("device"))
    allowlists_raw = data.get("allowlists")
    if not isinstance(allowlists_raw, list):
        raise AgentError.service_unavailable("Missing allowlists in session response")
    allowlists = [_parse_allowlist_entry(item) for item in allowlists_raw]
    capabilities = _get_str_list_any(data, ("capabilities",))
    if capabilities is None:
        capabilities = list(device.capabilities)
    return DeviceSession(device=device, allowlists=allowlists, capabilities=capabilities)


def _parse_verify_consent_response(data: Any) -> VerifyConsentResponse:
    if not isinstance(data, dict):
        raise AgentError.service_unavailable("Invalid verify-consent response from backend")
    approved = _get_bool_any(data, ("approved",))
    approved_bool = approved if approved is not None else False
    action_raw = data.get("action")
    if not isinstance(action_raw, dict):
        raise AgentError.service_unavailable("Missing action in verify-consent response")

    action_id = _get_str_any(action_raw, ("id",))
    if not action_id:
        raise AgentError.service_unavailable("Missing action.id")
    workspace_id = _get_str_any(action_raw, ("workspaceId", "workspace_id")) or ""
    device_id = _get_str_any(action_raw, ("deviceId", "device_id")) or ""
    repository_id = _get_str_any(action_raw, ("repositoryId", "repository_id")) or ""
    action_type = _get_str_any(action_raw, ("actionType", "action_type"))
    if not action_type:
        raise AgentError.service_unavailable("Missing action.actionType")
    target_path = _get_str_any(action_raw, ("targetPath", "target_path"))
    if not target_path:
        raise AgentError.service_unavailable("Missing action.targetPath")
    preview_sha256 = _get_str_any(action_raw, ("previewSha256", "preview_sha256"))
    if not preview_sha256:
        raise AgentError.service_unavailable("Missing action.previewSha256")
    status = _get_str_any(action_raw, ("status",)) or ""
    command_args = _get_str_list_any(action_raw, ("commandArgs", "command_args")) or []
    write_content = _get_str_any(action_raw, ("writeContent", "write_content"))
    allowlist_id = _get_str_any(action_raw, ("allowlistId", "allowlist_id"))
    approved_root = _get_str_any(action_raw, ("approvedRoot", "approved_root"))

    return VerifyConsentResponse(
        approved=approved_bool,
        action=ActionRequestInfo(
            id=action_id,
            workspace_id=workspace_id,
            device_id=device_id,
            repository_id=repository_id,
            action_type=action_type,
            target_path=target_path,
            preview_sha256=preview_sha256,
            command_args=command_args,
            write_content=write_content,
            status=status,
            allowlist_id=allowlist_id,
            approved_root=approved_root,
        ),
    )


def _parse_verify_virtual_lab_consent_response(data: Any) -> VerifyVirtualLabConsentResponse:
    if not isinstance(data, dict):
        raise AgentError.service_unavailable(
            "Invalid virtual-lab verify-consent response from backend"
        )
    approved = _get_bool_any(data, ("approved",))
    approved_bool = approved if approved is not None else False

    action_raw = data.get("action")
    if not isinstance(action_raw, dict):
        raise AgentError.service_unavailable("Missing action in virtual-lab verify-consent")
    action_id = _get_str_any(action_raw, ("id",))
    if not action_id:
        raise AgentError.service_unavailable("Missing virtual-lab action.id")
    action_workspace_id = _get_str_any(action_raw, ("workspaceId", "workspace_id")) or ""
    action_plan_id = _get_str_any(action_raw, ("planId", "plan_id"))
    if not action_plan_id:
        raise AgentError.service_unavailable("Missing virtual-lab action.planId")
    action_device_id = _get_str_any(action_raw, ("deviceId", "device_id")) or ""
    action_type = _get_str_any(action_raw, ("actionType", "action_type"))
    if not action_type:
        raise AgentError.service_unavailable("Missing virtual-lab action.actionType")
    action_status = _get_str_any(action_raw, ("status",)) or ""
    command_args = _get_str_list_any(action_raw, ("commandArgs", "command_args"))
    if command_args is None:
        raise AgentError.service_unavailable("Missing virtual-lab action.commandArgs")
    preview_text = _get_str_any(action_raw, ("previewText", "preview_text")) or ""
    preview_sha256 = _get_str_any(action_raw, ("previewSha256", "preview_sha256"))
    if not preview_sha256:
        raise AgentError.service_unavailable("Missing virtual-lab action.previewSha256")

    plan_raw = data.get("plan")
    if not isinstance(plan_raw, dict):
        raise AgentError.service_unavailable("Missing plan in virtual-lab verify-consent")
    plan_id = _get_str_any(plan_raw, ("id",))
    if not plan_id:
        raise AgentError.service_unavailable("Missing virtual-lab plan.id")
    plan_workspace_id = _get_str_any(plan_raw, ("workspaceId", "workspace_id")) or ""
    vm_name = _get_str_any(plan_raw, ("vmName", "vm_name"))
    if not vm_name:
        raise AgentError.service_unavailable("Missing virtual-lab plan.vmName")
    guest_os = _get_str_any(plan_raw, ("guestOs", "guest_os")) or ""
    cpu_count = _get_int_any(plan_raw, ("cpuCount", "cpu_count")) or 0
    memory_mb = _get_int_any(plan_raw, ("memoryMb", "memory_mb")) or 0
    disk_gb = _get_int_any(plan_raw, ("diskGb", "disk_gb")) or 0
    network_mode = _get_str_any(plan_raw, ("networkMode", "network_mode"))
    if not network_mode:
        raise AgentError.service_unavailable("Missing virtual-lab plan.networkMode")
    plan_status = _get_str_any(plan_raw, ("status",)) or ""
    bridged_accepted = _get_bool_any(
        plan_raw, ("bridgedWarningAccepted", "bridged_warning_accepted")
    )
    if bridged_accepted is None:
        raise AgentError.service_unavailable("Missing virtual-lab plan.bridgedWarningAccepted")

    snapshot_count = _get_int_any(data, ("snapshotCount", "snapshot_count"))
    if snapshot_count is None or snapshot_count < 0:
        raise AgentError.service_unavailable("Missing or invalid snapshotCount")

    return VerifyVirtualLabConsentResponse(
        approved=approved_bool,
        action=VirtualLabActionInfo(
            id=action_id,
            workspace_id=action_workspace_id,
            plan_id=action_plan_id,
            device_id=action_device_id,
            action_type=action_type,
            status=action_status,
            command_args=command_args,
            preview_text=preview_text,
            preview_sha256=preview_sha256,
        ),
        plan=VirtualLabPlanInfo(
            id=plan_id,
            workspace_id=plan_workspace_id,
            vm_name=vm_name,
            guest_os=guest_os,
            cpu_count=cpu_count,
            memory_mb=memory_mb,
            disk_gb=disk_gb,
            network_mode=network_mode,
            status=plan_status,
            bridged_warning_accepted=bridged_accepted,
        ),
        snapshot_count=snapshot_count,
    )


class HttpBackendClient:
    """Stdlib HTTP/HTTPS client talking to the ATLAS NestJS backend API."""

    def __init__(self, api_base_url: str, timeout_secs: int) -> None:
        trimmed = api_base_url.strip().rstrip("/")
        if not trimmed.startswith("http://") and not trimmed.startswith("https://"):
            raise AgentError.bad_request("ATLAS_API_URL must start with http:// or https://")

        parsed = urlsplit(trimmed)
        if not parsed.hostname:
            raise AgentError.bad_request("ATLAS_API_URL has empty host")

        self._scheme = parsed.scheme.lower()
        self._host = parsed.hostname
        default_port = 443 if self._scheme == "https" else 80
        try:
            self._port = parsed.port if parsed.port is not None else default_port
        except ValueError as exc:
            raise AgentError.bad_request("Invalid port in ATLAS_API_URL") from exc
        self._base_path = parsed.path.rstrip("/")
        self._timeout = float(max(timeout_secs, 1))

    def _request_json(
        self,
        method: str,
        path: str,
        bearer_token: str | None = None,
        body: dict[str, Any] | None = None,
    ) -> Any:
        full_path = f"{self._base_path}{path}" or "/"
        headers: dict[str, str] = {
            "Accept": "application/json",
            "Connection": "close",
        }
        if bearer_token is not None:
            headers["Authorization"] = f"Bearer {bearer_token}"

        encoded_body: bytes | None = None
        if body is not None:
            encoded_body = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode(
                "utf-8"
            )
            headers["Content-Type"] = "application/json"

        conn: http.client.HTTPConnection
        if self._scheme == "https":
            conn = http.client.HTTPSConnection(
                self._host,
                self._port,
                timeout=self._timeout,
                context=ssl.create_default_context(),
            )
        else:
            conn = http.client.HTTPConnection(
                self._host,
                self._port,
                timeout=self._timeout,
            )

        try:
            conn.request(method, full_path, body=encoded_body, headers=headers)
            resp = conn.getresponse()
            raw_bytes = resp.read(_MAX_RESPONSE_BYTES + 1)
            status_code = resp.status
        except (OSError, http.client.HTTPException, TimeoutError) as exc:
            raise AgentError.service_unavailable(
                f"Failed to communicate with ATLAS backend: {exc}"
            ) from exc
        finally:
            conn.close()

        if len(raw_bytes) > _MAX_RESPONSE_BYTES:
            raise AgentError.service_unavailable("ATLAS backend response exceeded 2 MiB limit")

        try:
            body_text = raw_bytes.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise AgentError.service_unavailable(
                "ATLAS backend returned non-UTF-8 response"
            ) from exc

        if 200 <= status_code < 300:
            if not body_text.strip():
                return None
            try:
                return json.loads(body_text)
            except json.JSONDecodeError as exc:
                raise AgentError.service_unavailable(
                    "ATLAS backend returned invalid JSON response"
                ) from exc

        backend_msg: str | None = None
        try:
            err_json = json.loads(body_text)
            if isinstance(err_json, dict):
                backend_msg = _get_str_any(err_json, ("message", "error"))
        except json.JSONDecodeError:
            backend_msg = None

        msg = backend_msg or f"Backend rejected request with HTTP {status_code}"
        if status_code == 400:
            raise AgentError.bad_request(msg)
        if status_code == 401:
            raise AgentError.unauthorized(msg)
        if status_code == 403:
            raise AgentError.forbidden(msg)
        if status_code == 404:
            raise AgentError.not_found(msg)
        if status_code == 409:
            raise AgentError.conflict(msg)
        raise AgentError.service_unavailable(msg)

    def verify_session(self, device_token: str) -> DeviceSession:
        data = self._request_json(
            "GET",
            "/local-agent/device/session",
            bearer_token=device_token,
        )
        return _parse_device_session(data)

    def verify_and_consume_consent(
        self,
        device_token: str,
        action_id: str,
        req: VerifyConsentRequest,
    ) -> VerifyConsentResponse:
        _validate_path_segment(action_id)
        payload: dict[str, Any] = {
            "consentToken": req.consent_token,
            "previewSha256": req.preview_sha256,
        }
        if req.allowlist_id is not None:
            payload["allowlistId"] = req.allowlist_id
        if req.approved_root is not None:
            payload["approvedRoot"] = req.approved_root
        data = self._request_json(
            "POST",
            f"/local-agent/device/actions/{action_id}/verify-consent",
            bearer_token=device_token,
            body=payload,
        )
        return _parse_verify_consent_response(data)

    def report_action_complete(
        self,
        device_token: str,
        action_id: str,
        req: ReportExecutionRequest,
    ) -> None:
        _validate_path_segment(action_id)
        payload: dict[str, Any] = {
            "consentToken": req.consent_token,
            "previewSha256": req.preview_sha256,
            "executionStatus": req.execution_status,
            "exitCode": req.exit_code,
        }
        if req.summary is not None:
            payload["summary"] = req.summary
        self._request_json(
            "POST",
            f"/local-agent/device/actions/{action_id}/complete",
            bearer_token=device_token,
            body=payload,
        )

    def sync_audit_events(
        self,
        device_token: str,
        events: list[LocalAuditSyncEvent],
    ) -> None:
        if not events:
            return
        items: list[dict[str, Any]] = []
        for ev in events:
            item: dict[str, Any] = {
                "eventType": ev.event_type,
                "allowed": ev.allowed,
                "timestamp": ev.timestamp,
            }
            if ev.action_type is not None:
                item["actionType"] = ev.action_type
            if ev.target_path is not None:
                item["targetPath"] = ev.target_path
            if ev.detail is not None:
                item["detail"] = ev.detail
            items.append(item)
        self._request_json(
            "POST",
            "/local-agent/device/audit",
            bearer_token=device_token,
            body={"events": items},
        )

    def exchange_pairing(self, req: PairingExchangeRequest) -> PairingExchangeResponse:
        payload: dict[str, Any] = {
            "pairingCode": req.pairing_code,
            "platform": req.platform,
            "agentVersion": req.agent_version,
            "loopbackPort": req.loopback_port,
        }
        if req.device_name is not None:
            payload["deviceName"] = req.device_name
        data = self._request_json(
            "POST",
            "/local-agent/pairings/exchange",
            body=payload,
        )
        if not isinstance(data, dict):
            raise AgentError.service_unavailable("Invalid pairing response from backend")
        raw_device_obj = data.get("device")
        device = _parse_device_info(raw_device_obj)
        device_token = _get_str_any(data, ("deviceToken", "device_token"))
        if not device_token:
            raise AgentError.service_unavailable("Missing deviceToken in pairing response")
        expires_at = _get_str_any(data, ("expiresAt", "expires_at")) or ""
        return PairingExchangeResponse(
            device=device,
            device_token=device_token,
            expires_at=expires_at,
            raw_device=raw_device_obj if isinstance(raw_device_obj, dict) else None,
        )

    def verify_virtual_lab_consent(
        self,
        token: str,
        action_id: str,
        consent_token: str,
        preview_sha256: str,
    ) -> VerifyVirtualLabConsentResponse:
        _validate_path_segment(action_id)
        payload: dict[str, Any] = {
            "consentToken": consent_token,
            "previewSha256": preview_sha256,
        }
        data = self._request_json(
            "POST",
            f"/local-agent/device/virtual-lab/actions/{action_id}/verify-consent",
            bearer_token=token,
            body=payload,
        )
        return _parse_verify_virtual_lab_consent_response(data)

    def report_virtual_lab_action(
        self,
        token: str,
        action_id: str,
        payload: ReportVirtualLabExecutionRequest | dict[str, Any],
    ) -> None:
        _validate_path_segment(action_id)
        if isinstance(payload, ReportVirtualLabExecutionRequest):
            body: dict[str, Any] = {
                "consentToken": payload.consent_token,
                "previewSha256": payload.preview_sha256,
                "executionStatus": payload.execution_status,
            }
            if payload.exit_code is not None:
                body["exitCode"] = payload.exit_code
            if payload.stdout is not None:
                body["stdout"] = payload.stdout
            if payload.stderr is not None:
                body["stderr"] = payload.stderr
            if payload.error_message is not None and payload.error_message.strip():
                body["errorMessage"] = payload.error_message.strip()[:4000]
            if payload.snapshot_id is not None and payload.snapshot_id.strip():
                body["snapshotId"] = payload.snapshot_id.strip()[:128]
        else:
            body = dict(payload)

        self._request_json(
            "POST",
            f"/local-agent/device/virtual-lab/actions/{action_id}/complete",
            bearer_token=token,
            body=body,
        )
