from __future__ import annotations

import asyncio
import base64
import hmac
import json
import os
import re
import time
from contextlib import asynccontextmanager
from ipaddress import ip_address
from pathlib import Path as FilePath
from typing import Annotated

import httpx
from fastapi import APIRouter, HTTPException, Path, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat
from websockets.asyncio.client import connect as websocket_connect

from .api_common import NoRedirectWebSocket, proxy_http_request, relay_websocket as _relay_websocket
from .panel_ports import PanelPorts

router = APIRouter(prefix="/api/gateway/v1")
panel_router = APIRouter()
InstanceId = Annotated[str, Path(pattern=r"^[A-Za-z0-9_-]{1,128}$")]
MediaOwner = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.-]{1,127}$")]
MediaName = Annotated[str, Path(pattern=r"^[A-Za-z0-9_.-]{1,127}$")]


DEFAULT_GATEWAY_PORT = 7870


def normalize_gateway_url(value: str) -> str:
    if not isinstance(value, str):
        raise ValueError("Gateway URL must be a string")
    value = value.strip()
    if not value:
        return ""
    try:
        url = httpx.URL(value)
    except httpx.InvalidURL as exc:
        raise ValueError("Invalid Gateway URL") from exc
    if (url.scheme not in {"http", "https"} or not url.host or url.userinfo
            or url.query or url.fragment):
        raise ValueError("Expected an HTTP or HTTPS Gateway URL")
    return str(url).rstrip("/")


def default_gateway_url(robot_host: str) -> str:
    return normalize_gateway_url(f"http://{robot_host}:{DEFAULT_GATEWAY_PORT}")


def gateway_url(saved: dict, robot_host: str) -> str:
    """Return the launch setting, the saved address, or the robot's default port."""
    configured = os.environ.get("ROBONIX_CLIENT_GATEWAY_URL")
    if configured is not None:
        return normalize_gateway_url(configured)
    return normalize_gateway_url(saved.get("gatewayUrl", "")) or default_gateway_url(robot_host)


def gateway_credentials() -> tuple[httpx.URL | None, dict[str, str]]:
    path = os.environ.get("ROBONIX_GATEWAY_TOKEN_FILE")
    if path is None:
        return None, {}
    try:
        token = FilePath(path).read_bytes().rstrip(b"\r\n")
    except OSError as exc:
        raise ValueError("Cannot read ROBONIX_GATEWAY_TOKEN_FILE") from exc
    if not re.fullmatch(rb"[0-9a-fA-F]{64}", token):
        raise ValueError("ROBONIX_GATEWAY_TOKEN_FILE must contain a 64-character hex token")
    endpoint = normalize_gateway_url(os.environ.get("ROBONIX_CLIENT_GATEWAY_URL", ""))
    if not endpoint:
        raise ValueError("Using a Gateway token requires --gateway-url or ROBONIX_CLIENT_GATEWAY_URL")
    url = httpx.URL(endpoint)
    if url.scheme != "https":
        try:
            loopback = ip_address(url.host).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise ValueError("Using a Gateway token requires HTTPS or a loopback HTTP URL")
    return url, {"Authorization": "Bearer " + token.decode("ascii")}


class Velocity(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    linear_x: FiniteFloat
    linear_y: FiniteFloat = 0.0
    angular_z: FiniteFloat


class Move(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    forward_m: FiniteFloat = 0.0
    rotate_deg: FiniteFloat = 0.0
    request_id: str = Field(pattern=r"^[0-9]{13}-[0-9a-f]{32}$")
    deployment_id: str = Field(min_length=1, max_length=64)


@asynccontextmanager
async def gateway_session(app):
    stream_limits = httpx.Limits(max_connections=128, max_keepalive_connections=32)
    control_limits = httpx.Limits(max_connections=32, max_keepalive_connections=8)
    endpoint, authorization = gateway_credentials()

    async def authenticate_gateway_request(request: httpx.Request):
        if request.url.netloc != endpoint.netloc or request.url.scheme != endpoint.scheme:
            raise httpx.RequestError("Gateway request does not match the configured origin", request=request)
        request.headers.update(authorization)

    hooks = {"request": [authenticate_gateway_request]} if endpoint is not None else None
    async with (
        httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(4, read=5), limits=stream_limits,
                          event_hooks=hooks) as client,
        httpx.AsyncClient(trust_env=False, timeout=httpx.Timeout(1.5, connect=1.0), limits=control_limits,
                          event_hooks=hooks) as control_client,
    ):
        app.state.control_target_key = os.urandom(32)
        app.state.gateway_http = client
        app.state.gateway_control_http = control_client
        app.state.gateway_authorization = authorization
        app.state.gateway_websocket_connect = NoRedirectWebSocket if authorization else websocket_connect
        app.state.gateway_timeouts = None
        app.state.gateway_catalog_lock = asyncio.Lock()
        app.state.panel_ports = PanelPorts(app)
        try:
            yield
        finally:
            await app.state.panel_ports.close()


def control_http_client(request: Request) -> httpx.AsyncClient:
    """Use a dedicated HTTP pool for chassis commands so media/panel streams cannot starve it."""
    control_client = getattr(request.app.state, "gateway_control_http", None)
    shared_client = request.app.state.gateway_http
    if control_client is None:
        return shared_client
    if (
        isinstance(getattr(shared_client, "_transport", None), httpx.MockTransport)
        and not isinstance(getattr(control_client, "_transport", None), httpx.MockTransport)
    ):
        return shared_client
    return control_client


def base_url(request: Request) -> str:
    url = request.app.state.gateway_url()
    if not url:
        raise HTTPException(503, "Client Gateway is not configured")
    return url


def control_target_token(request, base, controller):
    payload = json.dumps([base, controller["id"], controller.get("registration_id", "")]).encode()
    signature = hmac.digest(request.app.state.control_target_key, payload, "sha256")
    return base64.urlsafe_b64encode(signature + payload).decode()


def verify_control_target(app, ident: str, token: str | None, control_id: str, *, stopping: bool = False):
    headers = {"X-Robonix-Control-ID": control_id}
    if token is None:
        url = app.state.gateway_url()
        if not url:
            raise HTTPException(503, "Client Gateway is not configured")
        return url, headers
    try:
        data = base64.b64decode(token, altchars=b"-_", validate=True)
        signature, payload = data[:32], data[32:]
        expected = hmac.digest(app.state.control_target_key, payload, "sha256")
        if not hmac.compare_digest(signature, expected):
            raise ValueError
        base, controller, registration = json.loads(payload)
    except (ValueError, UnicodeError):
        raise HTTPException(409, "Control target expired; arm the controller again")
    if controller != ident or (not stopping and base != app.state.gateway_url()):
        raise HTTPException(409, "Control target changed; arm the controller again")
    if registration:
        headers["X-Robonix-Registration-ID"] = registration
    return base, headers


def control_target(request, ident, *, stopping=False):
    return verify_control_target(
        request.app,
        ident,
        request.headers.get("x-robonix-control-target"),
        request.headers.get("x-robonix-control-id", ""),
        stopping=stopping,
    )


def upstream_detail(response: httpx.Response, fallback: str) -> str:
    """Forward the gateway's first-line reason instead of a generic message."""
    try:
        data = response.json()
    except ValueError:
        return fallback
    detail = data.get("detail") if isinstance(data, dict) else None
    return detail[:500] if isinstance(detail, str) and detail else fallback


def require_same_origin(request: Request, operation: str):
    if request.headers.get("origin") != str(request.base_url).rstrip("/"):
        raise HTTPException(403, f"Expected a same-origin {operation}")


async def invocation_timeout(request: Request, ident: str, base: str | None = None) -> float:
    base = base or base_url(request)
    def cached():
        value = request.app.state.gateway_timeouts
        return value if value and value[0] == base and value[1] > time.monotonic() else None

    value = cached()
    if value is None:
        async with request.app.state.gateway_catalog_lock:
            value = cached()
            if value is None:
                await gateway_json(request, "catalog", base)
                value = cached()
    return value[2].get(ident, 38) + 2


async def gateway_json(request: Request, name: str, base: str | None = None):
    base = base or base_url(request)
    try:
        upstream = await request.app.state.gateway_http.get(base + "/api/v1/" + name)
        upstream.raise_for_status()
        data = upstream.json()
        if name == "links":
            for link in data["links"]:
                path = link.pop("panel_path", None)
                if path is not None:
                    if not path.startswith("/panels/") or path.startswith("//"):
                        raise ValueError("Invalid panel path")
                    link["panel_url"] = path
                    if link.get("panel_root") and link.get("enabled") and link.get("status") == "available":
                        link["panel_url"] = "/api/gateway/v1/open-panel" + path.removeprefix("/panels").rstrip("/")
                elif link.get("panel_url"):
                    panel = httpx.URL(link["panel_url"])
                    if panel.scheme not in {"http", "https"} or not panel.host or panel.userinfo:
                        raise ValueError("Invalid panel URL")
                    panel_str = str(panel)
                    if panel_str.startswith(base + "/panels/"):
                        link["panel_url"] = panel_str[len(base):]
                media_path = link.get("media_path")
                if media_path is not None:
                    if not media_path.startswith("/api/v1/media/") or media_path.startswith("//"):
                        raise ValueError("Invalid media path")
                    link["media_url"] = "/api/gateway/v1" + media_path.removeprefix("/api/v1")
                desktop_path = link.get("desktop_path")
                if desktop_path is not None:
                    if not desktop_path.startswith("/api/v1/desktop/") or not desktop_path.endswith("/ws"):
                        raise ValueError("Invalid desktop path")
                    ws_base = str(request.base_url).rstrip("/").replace("https://", "wss://", 1).replace("http://", "ws://", 1)
                    link["desktop_url"] = ws_base + "/api/gateway/v1" + desktop_path.removeprefix("/api/v1")
        elif name == "catalog":
            for section in ("inputs", "actions", "rpcs"):
                data.pop(section, None)
            for controller in data.get("controllers", []):
                controller["control_target"] = control_target_token(request, base, controller)
            budgets = {entry["id"]: float(entry.get("invoke_timeout_s", 38))
                       for section in ("controllers", "queries")
                       for entry in data.get(section, [])}
            request.app.state.gateway_timeouts = (base, time.monotonic() + 5, budgets)
            for source in data.get("sources", []):
                path = source.get("binary_path")
                if path is not None:
                    if not path.startswith("/api/v1/sources/") or not path.endswith("/binary"):
                        raise ValueError("Invalid binary source path")
                    source["binary_url"] = "/api/gateway/v1/" + path.removeprefix("/api/v1/")
            for entry in data.get("queries", []):
                path = entry.get("invoke_path")
                if path is not None:
                    if not path.startswith("/api/v1/actions/") or not path.endswith("/invoke"):
                        raise ValueError("Invalid invoke path")
                    entry["invoke_url"] = "/api/gateway/v1/" + path.removeprefix("/api/v1/")
            for entry in data.get("queries", []):
                path = entry.get("snapshot_path")
                if path is not None:
                    if not path.startswith("/api/v1/rpc/") or not path.endswith("/snapshot"):
                        raise ValueError("Invalid snapshot path")
                    entry["snapshot_url"] = "/api/gateway/v1/" + path.removeprefix("/api/v1/")
            for entry in data.get("streams", []):
                path = entry.get("stream_path")
                if path is not None:
                    if not path.startswith("/api/v1/rpc/") or not path.endswith("/stream"):
                        raise ValueError("Invalid stream path")
                    entry["stream_url"] = "/api/gateway/v1/" + path.removeprefix("/api/v1/")
        return data
    except (httpx.HTTPError, ValueError, KeyError, AttributeError, TypeError) as exc:
        raise HTTPException(502, "Gateway directory unavailable") from exc


@router.get("/open-panel/{owner}/{name}")
@router.get("/open-panel/{owner}/{name}/{rest:path}")
async def open_panel(request: Request, owner: MediaOwner, name: MediaName, rest: str = ""):
    gateway = base_url(request)
    directory = await gateway_json(request, "links", gateway)
    link = next((link for link in directory["links"] if link["id"] == f"{owner}/{name}"), None)
    if (not link or not link.get("enabled") or link.get("status") != "available"
            or not link.get("panel_root") or ".." in rest.split("/")):
        raise HTTPException(404, "Panel or resource not found")
    origin = await request.app.state.panel_ports.open(request, gateway, owner, name)
    headers = {"cache-control": "no-store"}
    if origin is None:
        return HTMLResponse(
            '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">'
            '<title>Panel unavailable</title><main>'
            '<p lang="zh">无法为此面板分配专用代理端口。请稍后重试。</p>'
            '<p lang="en">Could not allocate a dedicated proxy port for this panel. Please try again.</p>'
            '<form method="get"><button type="submit">重试 / Retry</button></form></main>',
            status_code=503,
            headers=headers,
        )
    path = "/" + rest
    if request.url.query:
        path += "?" + request.url.query
    return RedirectResponse(origin + path, status_code=307, headers=headers)


@router.get("/links")
async def links(request: Request):
    return await gateway_json(request, "links")


async def manage_links(request: Request, path: str, *, base: str | None = None):
    if request.method != "GET":
        require_same_origin(request, "Link management request")
    base = base or base_url(request)
    headers = {}
    kwargs = {"headers": headers}
    if request.method != "GET":
        for name in ("x-robonix-deployment-id", "if-match", "idempotency-key"):
            if value := request.headers.get(name):
                headers[name] = value
        if request.method in {"POST", "PATCH"}:
            try:
                body = await request.json()
            except ValueError as exc:
                raise HTTPException(422, "Expected a JSON Link") from exc
            kwargs["json"] = body
    try:
        response = await request.app.state.gateway_http.request(request.method, base + path, **kwargs)
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Gateway Link request failed") from exc
    if response.status_code == 204:
        return Response(status_code=204, headers={"Cache-Control": "no-store"})
    if response.status_code not in {200, 201, 403, 404, 409, 412, 422}:
        raise HTTPException(502, "Gateway Link request failed")
    try:
        return JSONResponse(response.json(), status_code=response.status_code,
                            headers={"Cache-Control": "no-store"})
    except ValueError as exc:
        raise HTTPException(502, "Gateway returned an invalid Link response") from exc


@router.post("/links")
async def create_link(request: Request):
    return await manage_links(request, "/api/v1/links")


@router.api_route("/links/{owner}/{name}", methods=["PATCH", "DELETE"])
async def change_link(owner: MediaOwner, name: MediaName, request: Request):
    if ".." in owner or ".." in name:
        raise HTTPException(404, "Invalid Link ID")
    base = base_url(request)
    response = await manage_links(request, f"/api/v1/links/{owner}/{name}", base=base)
    if response.status_code in {200, 204}:
        await request.app.state.panel_ports.close(base, (owner, name))
    return response


@router.get("/catalog")
async def catalog(request: Request):
    return await gateway_json(request, "catalog")


@router.get("/transforms")
async def transform(request: Request, source_frame: str, target_frame: str, sec: int, nanosec: int):
    try:
        response = await request.app.state.gateway_http.get(
            base_url(request) + "/api/v1/transforms",
            params={"source_frame": source_frame, "target_frame": target_frame, "sec": sec, "nanosec": nanosec},
            timeout=2,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Gateway coordinate transform unavailable") from exc
    if response.status_code != 200:
        status = response.status_code if response.status_code in {404, 422, 503} else 502
        return JSONResponse({"detail": upstream_detail(response, "Coordinate transform unavailable")}, status_code=status)
    try:
        return JSONResponse(response.json())
    except ValueError as exc:
        raise HTTPException(502, "Invalid coordinate transform") from exc


@router.get("/joint-limits")
async def joint_limits(request: Request):
    return await gateway_json(request, "joint-limits")


async def source_response(request: Request, ident: str, operation: str):
    client = request.app.state.gateway_http
    url = base_url(request) + f"/api/v1/sources/{ident}/{operation}"
    keys = ("kind", "mapping", "fps", "quality") if operation == "stream" else ("kind", "mapping")
    params = {key: request.query_params[key] for key in keys if key in request.query_params}
    if params:
        url += "?" + str(httpx.QueryParams(params))
    try:
        headers = {"if-none-match": request.headers["if-none-match"]} if "if-none-match" in request.headers else {}
        if operation == "stream":
            # Slow cameras can be quiet indefinitely after the stream headers arrive.
            upstream_request = client.build_request("GET", url, headers=headers, timeout=httpx.Timeout(4, read=None))
            upstream = await asyncio.wait_for(client.send(upstream_request, stream=True), timeout=5)
        else:
            upstream = await client.send(client.build_request("GET", url, headers=headers), stream=True)
        if upstream.status_code == 304:
            headers = {"cache-control": "no-store"}
            if "etag" in upstream.headers:
                headers["ETag"] = upstream.headers["etag"]
            await upstream.aclose()
            return Response(status_code=304, headers=headers)
        if upstream.status_code != 200:
            await upstream.aread()
            await upstream.aclose()
            raise HTTPException(upstream.status_code if upstream.status_code in {404, 422, 503} else 502,
                                upstream_detail(upstream, "Source unavailable"))
    except (httpx.HTTPError, TimeoutError) as exc:
        raise HTTPException(502, "Gateway unavailable") from exc

    async def content():
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        except httpx.HTTPError:
            if operation != "stream":
                raise
    class SourceResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                await upstream.aclose()

    return SourceResponse(content(), media_type=upstream.headers.get("content-type"),
                          headers={"cache-control": "no-store"} | {
                              key: upstream.headers[key] for key in (
                                  "x-gateway-layout", "x-gateway-sequence", "x-gateway-received-at", "etag")
                              if key in upstream.headers})


@router.get("/sources/{ident}/snapshot")
async def snapshot(request: Request, ident: InstanceId):
    return await source_response(request, ident, "snapshot")


@router.get("/sources/{ident}/stream")
async def stream(request: Request, ident: InstanceId):
    return await source_response(request, ident, "stream")


@router.get("/sources/{ident}/binary")
async def binary(request: Request, ident: InstanceId):
    return await source_response(request, ident, "binary")


@router.get("/rpc/{ident}/snapshot")
async def rpc_snapshot(request: Request, ident: InstanceId):
    try:
        response = await request.app.state.gateway_http.get(
            base_url(request) + f"/api/v1/rpc/{ident}/snapshot", timeout=10)
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Gateway snapshot unavailable") from exc
    if response.status_code != 200:
        status = response.status_code if response.status_code in {404, 422, 503} else 502
        raise HTTPException(status, "Gateway rejected the snapshot")
    headers = {"cache-control": "no-store"}
    layout = response.headers.get("x-gateway-layout")
    if layout:
        headers["X-Gateway-Layout"] = layout
    return Response(response.content, media_type=response.headers.get("content-type"),
                    headers=headers)


async def invoke(request: Request, ident: str, path: str, operation: str):
    require_same_origin(request, operation)
    base = base_url(request)
    catalog = await gateway_json(request, "catalog", base)
    if not any(entry.get("id") == ident and entry.get("read_only") is True
               for entry in catalog.get("queries", [])):
        raise HTTPException(404, "Unknown query")
    try:
        body = await request.json()
    except ValueError as exc:
        raise HTTPException(422, f"{operation.capitalize()} request must be JSON") from exc
    if not isinstance(body, dict):
        raise HTTPException(422, f"{operation.capitalize()} request must be an object")
    try:
        response = await request.app.state.gateway_http.post(
            base + path, json=body,
            timeout=await invocation_timeout(request, ident, base))
    except httpx.HTTPError as exc:
        raise HTTPException(502, f"Gateway {operation} unavailable") from exc
    if response.status_code != 200:
        status = response.status_code if response.status_code in {403, 404, 409, 422, 503} else 502
        return JSONResponse({"detail": upstream_detail(response, f"Gateway rejected the {operation}")},
                            status_code=status)
    try:
        return JSONResponse(response.json())
    except ValueError as exc:
        raise HTTPException(502, f"Gateway returned an invalid {operation} response") from exc


@router.post("/rpc/{ident}/call")
async def rpc_call(request: Request, ident: InstanceId):
    return await invoke(request, ident, f"/api/v1/rpc/{ident}/call", "query")


async def relay_websocket(websocket: WebSocket, url: str, initial_payload=None, *, duplex=False, extra_headers=None):
    await _relay_websocket(
        websocket,
        url,
        initial_payload,
        duplex=duplex,
        connect_fn=websocket.app.state.gateway_websocket_connect,
        extra_headers=(extra_headers or {}) | websocket.app.state.gateway_authorization,
    )


def _validate_panel_subpath(request: Request, rest: str) -> str:
    raw_path = request.scope.get("raw_path") or b""
    if ".." in rest.split("/") or b"/../" in raw_path or raw_path.endswith(b"/..") or b"%2e%2e" in raw_path.lower():
        raise HTTPException(404, "Invalid panel path")
    return rest


@panel_router.api_route("/panels/{owner}/{name}", methods=["GET", "HEAD"])
async def panel_root_redirect(request: Request, owner: MediaOwner, name: MediaName):
    if ".." in owner or ".." in name:
        raise HTTPException(404, "Invalid panel path")
    suffix = f"?{request.url.query}" if request.url.query else ""
    return RedirectResponse(f"/panels/{owner}/{name}/{suffix}", status_code=307)


@panel_router.api_route(
    "/panels/{owner}/{name}/{rest:path}",
    methods=["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
)
async def proxy_panel_http(request: Request, owner: MediaOwner, name: MediaName, rest: str = ""):
    if ".." in owner or ".." in name:
        raise HTTPException(404, "Invalid panel path")
    rest = _validate_panel_subpath(request, rest)
    base = base_url(request)
    target = f"{base}/panels/{owner}/{name}/{rest}"
    return await proxy_http_request(
        request.app.state.gateway_http,
        request,
        target,
        rewrite_location=(f"{base}/panels/", "/panels/"),
        upstream_label="Gateway panel",
    )


@panel_router.websocket("/panels/{owner}/{name}/{rest:path}")
async def proxy_panel_ws(websocket: WebSocket, owner: str, name: str, rest: str = ""):
    if (
        not all(re.fullmatch(r"[A-Za-z0-9_.-]{1,127}", part) and ".." not in part for part in (owner, name))
        or ".." in rest.split("/")
    ):
        await websocket.close(code=4404)
        return
    base = normalize_gateway_url(str(websocket.app.state.gateway_url()))
    if not base:
        await websocket.close(code=4404)
        return
    ws_base = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    query = f"?{websocket.url.query}" if websocket.url.query else ""
    await relay_websocket(websocket, f"{ws_base}/panels/{owner}/{name}/{rest}{query}", duplex=True)


@router.websocket("/sources/ws")
async def sources_ws(websocket: WebSocket):
    base = normalize_gateway_url(str(websocket.app.state.gateway_url()))
    if not base:
        await websocket.close(code=4404)
        return
    url = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    await relay_websocket(websocket, f"{url}/api/v1/sources/ws", duplex=True)


@router.websocket("/sources/{ident}/ws")
async def source_stream(websocket: WebSocket, ident: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", ident):
        await websocket.close(code=4404)
        return
    base = normalize_gateway_url(str(websocket.app.state.gateway_url()))
    if not base:
        await websocket.close(code=4404)
        return
    url = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    params = {key: websocket.query_params[key] for key in ("kind", "mapping") if key in websocket.query_params}
    suffix = "?" + str(httpx.QueryParams(params)) if params else ""
    await relay_websocket(websocket, f"{url}/api/v1/sources/{ident}/ws{suffix}")


@router.websocket("/desktop/{owner}/{name}/ws")
async def desktop_stream(websocket: WebSocket, owner: str, name: str):
    if not all(re.fullmatch(r"[A-Za-z0-9_.-]{1,127}", part) and ".." not in part for part in (owner, name)):
        await websocket.close(code=4404)
        return
    base = normalize_gateway_url(str(websocket.app.state.gateway_url()))
    if not base:
        await websocket.close(code=4404)
        return
    url = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    await relay_websocket(websocket, f"{url}/api/v1/desktop/{owner}/{name}/ws", duplex=True)


@router.api_route("/media/{owner}/{name}/whep", methods=["POST", "PATCH", "DELETE"])
async def media_whep(request: Request, owner: MediaOwner, name: MediaName):
    require_same_origin(request, "media request")
    if request.method == "POST" and request.headers.get("content-type", "").split(";")[0].strip() != "application/sdp":
        raise HTTPException(415, "WebRTC signaling requires application/sdp")
    offer = await request.body()
    if request.method == "POST" and (not offer or len(offer) > 1_000_000):
        raise HTTPException(413, "Invalid WebRTC offer")
    try:
        response = await request.app.state.gateway_http.request(
            method=request.method,
            url=base_url(request) + f"/api/v1/media/{owner}/{name}/whep"
            + ("?session=" + httpx.QueryParams({"session": request.query_params["session"]})["session"]
               if "session" in request.query_params else ""),
            content=offer,
            headers={key: request.headers[key] for key in ("content-type", "if-match") if key in request.headers}
            | {"accept": "application/sdp"},
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Gateway media signaling unavailable") from exc
    if response.status_code not in ({200, 201} if request.method == "POST" else {200, 204}):
        status = response.status_code if response.status_code in {404, 413, 415} else 502
        raise HTTPException(status, "Gateway rejected the WebRTC offer")
    if request.method == "POST" and response.headers.get("content-type", "").split(";")[0].strip() != "application/sdp":
        raise HTTPException(502, "Gateway returned an invalid WebRTC answer")
    headers = {"cache-control": "no-store"}
    if "location" in response.headers:
        location = httpx.URL(response.headers["location"])
        if location.path.startswith("/api/v1/media/") and not location.host:
            headers["location"] = "/api/gateway/v1" + location.path.removeprefix("/api/v1") + (
                "?" + location.query.decode() if location.query else "")
    return Response(response.content, status_code=response.status_code,
                    media_type="application/sdp", headers=headers)


@router.post("/controllers/{ident}/command", status_code=204)
async def command(request: Request, ident: InstanceId, velocity: Velocity):
    require_same_origin(request, "command")
    base, headers = control_target(request, ident, stopping=not any((velocity.linear_x, velocity.linear_y, velocity.angular_z)))
    try:
        response = await control_http_client(request).post(
            base + f"/api/v1/controllers/{ident}/command",
            json=velocity.model_dump(exclude_defaults=True), timeout=1.5,
            headers=headers,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Gateway command unavailable") from exc
    if response.status_code == 204:
        return Response(status_code=204)
    status = response.status_code if response.status_code in {403, 404, 409, 422, 503} else 502
    return JSONResponse({"detail": upstream_detail(response, "Gateway rejected the command")},
                        status_code=status)


@router.post("/controllers/{ident}/move", status_code=204)
async def move(request: Request, ident: InstanceId, command: Move):
    require_same_origin(request, "command")
    base, headers = control_target(request, ident)
    try:
        response = await control_http_client(request).post(
            base + f"/api/v1/controllers/{ident}/move",
            json=command.model_dump(), timeout=await invocation_timeout(request, ident, base),
            headers=headers,
        )
    except httpx.HTTPError as exc:
        raise HTTPException(502, "Gateway move unavailable") from exc
    if response.status_code == 204:
        return Response(status_code=204)
    status = response.status_code if response.status_code in {403, 404, 409, 413, 422, 429, 503} else 502
    return JSONResponse({"detail": upstream_detail(response, "Gateway rejected the move")},
                        status_code=status)


@router.websocket("/controllers/{ident}/ws")
async def command_ws(websocket: WebSocket, ident: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", ident):
        await websocket.close(code=4404)
        return
    expected_origin = str(websocket.base_url).replace("wss://", "https://", 1).replace("ws://", "http://", 1).rstrip("/")
    if websocket.headers.get("origin") not in {None, expected_origin}:
        await websocket.close(code=4403)
        return
    await websocket.accept()
    try:
        arm = await asyncio.wait_for(websocket.receive_json(), timeout=5)
    except (ValueError, TimeoutError, WebSocketDisconnect):
        await websocket.close(code=4400)
        return
    if not isinstance(arm, dict) or arm.get("type") != "arm":
        await websocket.close(code=4400)
        return
    token = arm.get("control_target")
    control_id = arm.get("control_id", "")
    if (token is not None and not isinstance(token, str)) or not isinstance(control_id, str):
        await websocket.close(code=4422)
        return
    try:
        base, headers = verify_control_target(websocket.app, ident, token, control_id)
        base = normalize_gateway_url(base)
    except HTTPException as exc:
        await websocket.send_json({"type": "error", "status": exc.status_code, "detail": exc.detail})
        await websocket.close(code=4409 if exc.status_code == 409 else 4404)
        return
    except ValueError:
        await websocket.close(code=4404)
        return
    if not base:
        await websocket.close(code=4404)
        return
    ws_base = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    await relay_websocket(
        websocket,
        f"{ws_base}/api/v1/controllers/{ident}/ws",
        duplex=True,
        extra_headers=headers,
    )


@router.websocket("/rpc/{ident}/stream")
async def rpc_stream(websocket: WebSocket, ident: str):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", ident):
        await websocket.close(code=4404)
        return
    await websocket.accept()
    try:
        request = await asyncio.wait_for(websocket.receive_json(), timeout=10)
    except (ValueError, TimeoutError, WebSocketDisconnect):
        await websocket.close(code=4400)
        return
    if not isinstance(request, dict):
        await websocket.close(code=4400)
        return
    base = normalize_gateway_url(str(websocket.app.state.gateway_url()))
    if not base:
        await websocket.close(code=4404)
        return
    url = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    await relay_websocket(websocket, f"{url}/api/v1/rpc/{ident}/stream", request)


@router.post("/actions/{ident}/invoke")
async def invoke_action(request: Request, ident: InstanceId):
    return await invoke(request, ident, f"/api/v1/actions/{ident}/invoke", "action")
