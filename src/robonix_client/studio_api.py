"""Legacy Studio HTTP port discovery router for clients without a Gateway."""

from __future__ import annotations

import asyncio
import re
import urllib.error
import urllib.request
from contextlib import suppress
from typing import Any
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, HTTPException, Request, WebSocket
from fastapi.responses import RedirectResponse

from .api_common import proxy_http_request, relay_websocket

router = APIRouter()
_ALLOWED_STUDIO_TARGETS: set[tuple[str, int]] = set()

# Standalone Studio discovery when no Gateway is configured.
CANDIDATE_STUDIO_PORTS = (
    50107,  # Scene Perception Service
    8091,   # RTAB-Map SLAM Mapping
    4880,   # Robonix Console
    8080,   # Standard Robotics WebUI
    8085,   # Arm / Hand / Manipulator Control WebUI
    8765,   # Foxglove Studio Bridge / Web
    9090,   # Rosbridge WebSocket / Web Suite
    5000,   # Alternative Service Flask/FastAPI
    3000,   # Dashboard / Web App
)
_CANDIDATE_STUDIO_PORT_SET = frozenset(CANDIDATE_STUDIO_PORTS)


def _probe_http_port_sync(host: str, port: int, timeout: float = 0.35) -> dict[str, Any] | None:
    url = f"http://{host}:{port}/"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "RobonixStudio/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            content = resp.read(4096).decode("utf-8", errors="ignore")
            title_m = re.search(r"<title>(.*?)</title>", content, re.IGNORECASE | re.DOTALL)
            title = title_m.group(1).strip() if title_m else ""
            return {"port": port, "title": title, "status": resp.status, "online": True}
    except urllib.error.HTTPError as e:
        return {"port": port, "title": f"HTTP {e.code}", "status": e.code, "online": True}
    except Exception:
        return None


def _title_has_word(title_lower: str, *words: str) -> bool:
    return any(re.search(rf"\b{re.escape(w)}\b", title_lower) for w in words)


def _infer_service_metadata(port: int, raw_title: str) -> dict[str, str]:
    tl = raw_title.lower()
    if port == 50107 or _title_has_word(tl, "scene"):
        return {"name": "Scene Service", "icon": "👁️"}
    if port == 8091 or _title_has_word(tl, "mapping", "slam"):
        return {"name": "SLAM Mapping", "icon": "🗺️"}
    if port == 4880 or _title_has_word(tl, "console"):
        return {"name": "Robonix Console", "icon": "🌐"}
    if _title_has_word(tl, "audio"):
        return {"name": "Audio Server", "icon": "🔊"}
    if port == 8085 or _title_has_word(tl, "arm", "hand"):
        return {"name": "Manipulator Control", "icon": "🦾"}
    if port == 8765 or _title_has_word(tl, "foxglove"):
        return {"name": "Foxglove Bridge", "icon": "🦊"}
    clean_title = raw_title.replace("Robonix · ", "").replace("robonix ", "").strip()
    return {
        "name": clean_title or f"Service {port}",
        "icon": "⚙️",
    }


# A caller may supply a few of its own ports, but the scan must stay bounded:
# an unbounded list turns this endpoint into an arbitrary port scanner and can
# exhaust the probe thread pool.
MAX_STUDIO_EXTRA_PORTS = 8

# Cloud instance metadata services answer on these addresses and hand out
# credentials to any process that can reach them. Refuse to let the scan be
# pointed at them even though this client is not expected to run in the cloud.
_BLOCKED_SCAN_HOSTS = frozenset({"169.254.169.254", "fd00:ec2::254"})


def _validate_studio_host(raw: str) -> str | None:
    """Return a single, scannable host, or None if the input is not one.

    The scan probes whatever host the browser sends, so without this it can be
    aimed at any host the client machine can reach. Accept one bare hostname or
    IP only: anything carrying a scheme, path, credentials, or a separator that
    could smuggle a second target is rejected, as are the cloud metadata hosts.
    """
    host = (raw or "").strip()
    if not host:
        return "127.0.0.1"
    # A legitimate host has none of these; each is a way to express a second
    # target or a non-HTTP destination the scan has no business reaching.
    if any(c in host for c in (" ", "\t", ",", "/", "\\", "@", "?", "#")) or "://" in host:
        return None
    # urlparse pulls the bare hostname out of an optional "host:port"; a well
    # formed single host round-trips through it unchanged.
    parsed = urlparse(f"//{host}")
    if not parsed.hostname or parsed.hostname in _BLOCKED_SCAN_HOSTS:
        return None
    return parsed.hostname


@router.get("/api/studio/services")
async def discover_studio_services(
    robot_host: str = "127.0.0.1",
    extra_ports: str = "",
) -> dict[str, Any]:
    if not isinstance(robot_host, str):
        robot_host = "127.0.0.1"
    if not isinstance(extra_ports, str):
        extra_ports = ""
    host = _validate_studio_host(robot_host)
    if host is None:
        return {"ok": False, "error": "invalid robot host", "services": []}
    # Preserve candidate order for standalone Studio tabs.
    ports = list(CANDIDATE_STUDIO_PORTS)
    if extra_ports:
        added = 0
        # Only inspect as many tokens as could ever be accepted, so a payload of
        # thousands of (even duplicate) entries cannot spin the parse loop.
        for ep in extra_ports.split(",")[: MAX_STUDIO_EXTRA_PORTS * 4]:
            if added >= MAX_STUDIO_EXTRA_PORTS:
                break
            with suppress(ValueError):
                p = int(ep.strip())
                # urllib does not reject a port above 65535: 99999 wraps to
                # 34463 and happily answers, so the scan would report a service
                # on an unrelated port with a URL nobody can open.
                if 1 <= p <= 65535 and p not in ports:
                    ports.append(p)
                    added += 1

    tasks = [asyncio.to_thread(_probe_http_port_sync, host, port) for port in ports]
    results = await asyncio.gather(*tasks)

    discovered = []
    for r in results:
        if not r:
            continue
        _ALLOWED_STUDIO_TARGETS.add((host, r["port"]))
        meta = _infer_service_metadata(r["port"], r["title"])
        discovered.append({
            "id": f"service_{r['port']}",
            "port": r["port"],
            "name": meta["name"],
            "icon": meta["icon"],
            "title": r["title"],
            "url": f"/api/studio/proxy/{host}/{r['port']}/",
            "direct_url": f"http://{host}:{r['port']}/",
            "online": True,
        })

    def _sort_key(s: dict[str, Any]) -> int:
        order = {50107: 1, 8091: 2, 4880: 3}
        return order.get(s["port"], 100 + s["port"])

    discovered.sort(key=_sort_key)
    return {"ok": True, "host": host, "services": discovered}


def _validate_proxy_target(raw_host: str, port: int) -> tuple[str, int]:
    host = _validate_studio_host(raw_host)
    if host is None or not 1 <= port <= 65535:
        raise HTTPException(404, "Invalid Studio target")
    if (host, port) not in _ALLOWED_STUDIO_TARGETS and port not in _CANDIDATE_STUDIO_PORT_SET:
        raise HTTPException(403, "Studio target is not in the discovered or candidate allowlist")
    return host, port


@router.api_route("/api/studio/proxy/{host}/{port:int}", methods=["GET", "HEAD"])
async def studio_proxy_root_redirect(request: Request, host: str, port: int):
    clean_host, clean_port = _validate_proxy_target(host, port)
    suffix = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(f"/api/studio/proxy/{clean_host}/{clean_port}/{suffix}", status_code=307)


@router.api_route(
    "/api/studio/proxy/{host}/{port:int}/{rest:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
)
async def studio_proxy_http(request: Request, host: str, port: int, rest: str = ""):
    clean_host, clean_port = _validate_proxy_target(host, port)
    if ".." in rest.split("/"):
        raise HTTPException(404, "Invalid path")
    upstream_base = f"http://{clean_host}:{clean_port}/"
    local_prefix = f"/api/studio/proxy/{clean_host}/{clean_port}/"
    target = f"{upstream_base}{rest}"
    shared_client = getattr(request.app.state, "gateway_http", None)
    if shared_client is not None:
        return await proxy_http_request(
            shared_client,
            request,
            target,
            rewrite_location=(upstream_base, local_prefix),
            upstream_label="Studio service",
        )
    async with httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(10, read=None)) as client:
        return await proxy_http_request(
            client,
            request,
            target,
            rewrite_location=(upstream_base, local_prefix),
            upstream_label="Studio service",
        )


@router.websocket("/api/studio/proxy/{host}/{port:int}/{rest:path}")
async def studio_proxy_ws(websocket: WebSocket, host: str, port: int, rest: str = ""):
    try:
        clean_host, clean_port = _validate_proxy_target(host, port)
    except HTTPException:
        await websocket.close(code=4404)
        return
    if ".." in rest.split("/"):
        await websocket.close(code=4404)
        return
    query = f"?{websocket.url.query}" if websocket.url.query else ""
    await relay_websocket(websocket, f"ws://{clean_host}:{clean_port}/{rest}{query}", duplex=True)
