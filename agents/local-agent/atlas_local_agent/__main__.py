"""CLI entrypoint for ATLAS Python Local Agent."""

from __future__ import annotations

import os
import sys

from atlas_local_agent import __version__
from atlas_local_agent.backend import HttpBackendClient, PairingExchangeRequest
from atlas_local_agent.config import DEFAULT_BIND_PORT, AgentConfig
from atlas_local_agent.errors import AgentError
from atlas_local_agent.server import LocalAgentServer


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv

    try:
        config = AgentConfig.from_env()
    except AgentError as err:
        print(f"ATLAS Local Agent configuration error: {err}", file=sys.stderr, flush=True)
        return 1

    try:
        backend = HttpBackendClient(config.api_base_url, config.io_timeout_secs)
    except AgentError as err:
        print(f"ATLAS Local Agent backend client error: {err}", file=sys.stderr, flush=True)
        return 1

    if len(args) >= 2 and args[0] == "--pair":
        pairing_code = args[1]
        raw_device_name = os.environ.get("ATLAS_LOCAL_AGENT_DEVICE_NAME", "").strip()
        loopback_port = config.bind_port if config.bind_port >= 1024 else DEFAULT_BIND_PORT
        req = PairingExchangeRequest(
            pairing_code=pairing_code,
            device_name=raw_device_name or None,
            platform=sys.platform,
            agent_version=__version__,
            loopback_port=loopback_port,
        )
        try:
            res = backend.exchange_pairing(req)
        except AgentError as err:
            print(f"Pairing failed: {err}", file=sys.stderr, flush=True)
            return 1

        print(
            f"Paired device {res.device.id} (expiresAt={res.expires_at}). "
            "Store the device token securely; it is shown once.",
            flush=True,
        )
        print(f"ATLAS_LOCAL_AGENT_TOKEN={res.device_token}", flush=True)
        return 0

    try:
        server = LocalAgentServer(config, backend)
        httpd, bound_port = server.create_http_server()
    except AgentError as err:
        print(f"Failed to initialize/bind ATLAS Local Agent: {err}", file=sys.stderr, flush=True)
        return 1

    host_display = f"[{config.bind_host}]" if config.bind_host == "::1" else config.bind_host
    print(
        f"ATLAS Local Agent v{__version__} listening on http://{host_display}:{bound_port}",
        file=sys.stderr,
        flush=True,
    )

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
