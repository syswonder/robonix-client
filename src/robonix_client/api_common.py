"""Shared Pydantic models and WebSocket helpers across API routers."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

import httpx
from fastapi import HTTPException, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel
from starlette.websockets import WebSocketState
from websockets.asyncio.client import connect as websocket_connect
from websockets.exceptions import InvalidStatus, WebSocketException

from .error_utils import classify_error_detail, classify_exception

log = logging.getLogger(__name__)

_HOP_BY_HOP_HEADERS = frozenset({
    "connection",
    "content-encoding",
    "content-length",
    "host",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
})


class NoRedirectWebSocket(websocket_connect):
    def process_redirect(self, exc: Exception) -> Exception:
        return exc


class ClientSettingsRequest(BaseModel):
    settings: dict[str, Any] = {}


def payload_steer(payload: dict[str, Any]) -> bool:
    return bool(payload.get("steer") or payload.get("interactionMode") == "steer")


def payload_expected_turn_id(payload: dict[str, Any]) -> str:
    return str(payload.get("expectedTurnId") or "").strip()


async def send_error(ws: WebSocket, message: str | Exception) -> None:
    payload = (
        classify_exception(message)
        if isinstance(message, Exception)
        else classify_error_detail(message)
    )
    try:
        await ws.send_json({"type": "error", **payload})
    except (RuntimeError, WebSocketDisconnect):
        pass


async def proxy_http_request(
    client: httpx.AsyncClient,
    request: Request,
    target_url: str,
    *,
    rewrite_location: tuple[str, str] | None = None,
    upstream_label: str = "Upstream",
    panel_origin: str | None = None,
) -> Response:
    """Reverse-proxy an HTTP request and stream the upstream response."""
    if request.url.query:
        target_url = f"{target_url}?{request.url.query}"
    req_headers = {
        key: value
        for key, value in request.headers.items()
        if key.lower() not in _HOP_BY_HOP_HEADERS and key.lower() != "accept-encoding"
    }
    if panel_origin:
        # Browser cookies use the hostname even across different ports.
        req_headers.pop("cookie", None)
        req_headers.pop("authorization", None)
        req_headers["x-robonix-panel-origin"] = panel_origin
        req_headers["accept-encoding"] = "identity"
    body = await request.body()
    try:
        upstream_req = client.build_request(
            request.method,
            target_url,
            headers=req_headers,
            content=body if body else None,
            timeout=httpx.Timeout(10, read=None),
        )
        upstream = await client.send(upstream_req, stream=True)
    except (httpx.HTTPError, TimeoutError) as exc:
        raise HTTPException(502, f"{upstream_label} unavailable") from exc

    resp_headers: dict[str, str] = {}
    for key, value in upstream.headers.items():
        lower = key.lower()
        if panel_origin and lower == "set-cookie":
            continue
        if lower in _HOP_BY_HOP_HEADERS and not (panel_origin and lower in {"content-length", "content-encoding"}):
            continue
        if lower == "location" and rewrite_location is not None:
            upstream_prefix, local_prefix = rewrite_location
            if value.startswith(upstream_prefix):
                value = local_prefix + value[len(upstream_prefix):]
        resp_headers[key] = value

    if request.method == "HEAD" or upstream.status_code in {204, 304}:
        await upstream.aclose()
        return Response(status_code=upstream.status_code, headers=resp_headers)

    async def content():
        if panel_origin:
            if upstream.is_stream_consumed:
                yield upstream.content
            else:
                async for chunk in upstream.aiter_raw():
                    yield chunk
            return
        try:
            async for chunk in upstream.aiter_bytes():
                yield chunk
        except httpx.HTTPError:
            pass

    class _ProxiedResponse(StreamingResponse):
        async def __call__(self, scope, receive, send):
            try:
                await super().__call__(scope, receive, send)
            finally:
                await upstream.aclose()

    return _ProxiedResponse(
        content(),
        status_code=upstream.status_code,
        media_type=upstream.headers.get("content-type"),
        headers=resp_headers,
    )


async def relay_websocket(
    websocket: WebSocket,
    url: str,
    initial_payload=None,
    *,
    duplex=False,
    connect_fn=websocket_connect,
    panel_origin: str | None = None,
    extra_headers: dict[str, str] | None = None,
):
    """Bridge a browser WebSocket to an upstream service WebSocket."""
    expected_origin = str(websocket.base_url).replace("wss://", "https://", 1).replace("ws://", "http://", 1).rstrip("/")
    if websocket.headers.get("origin") not in {None, expected_origin}:
        await websocket.close(code=4403)
        return

    async def downstream(upstream):
        while True:
            message = await websocket.receive()
            if message["type"] == "websocket.disconnect":
                return
            if duplex:
                await upstream.send(message.get("bytes") if message.get("bytes") is not None else message["text"])

    try:
        options = {}
        headers = dict(extra_headers or {})
        if panel_origin:
            options["origin"] = panel_origin
            headers["x-robonix-panel-origin"] = panel_origin
            options["subprotocols"] = websocket.scope.get("subprotocols", [])
        if headers:
            options["additional_headers"] = headers
        # Match the HTTP relay, which connects to the configured target directly.
        async with connect_fn(url, proxy=None, open_timeout=5, close_timeout=2,
                              max_size=16 * 1024 * 1024, **options) as upstream:
            if websocket.application_state == WebSocketState.CONNECTING:
                await websocket.accept(subprotocol=upstream.subprotocol if panel_origin else None)
            if initial_payload is not None:
                await upstream.send(json.dumps(initial_payload))

            async def forward():
                async for message in upstream:
                    if isinstance(message, str):
                        await websocket.send_text(message)
                    else:
                        await websocket.send_bytes(message)

            tasks = [asyncio.create_task(forward()), asyncio.create_task(downstream(upstream))]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for task in done:
                    task.result()
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
    except WebSocketDisconnect:
        pass
    except (OSError, WebSocketException) as exc:
        reason = f"HTTP {exc.response.status_code}" if isinstance(exc, InvalidStatus) else type(exc).__name__
        log.warning("Upstream WebSocket failed for %s (%s)", websocket.url.path, reason)
        if websocket.application_state == WebSocketState.CONNECTING:
            if "websocket.http.response" in websocket.scope.get("extensions", {}):
                await websocket.send_denial_response(
                    JSONResponse({"detail": "Upstream WebSocket unavailable"}, status_code=502)
                )
            else:
                await websocket.close(code=1011)
        elif websocket.application_state == WebSocketState.CONNECTED:
            try:
                await websocket.close(code=1011)
            except (RuntimeError, WebSocketDisconnect):
                pass
    finally:
        if websocket.application_state == WebSocketState.CONNECTED:
            try:
                await websocket.close()
            except (RuntimeError, WebSocketDisconnect):
                pass
