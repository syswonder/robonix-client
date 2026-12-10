"""Serve a registered Gateway panel at its own HTTP root."""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from contextlib import nullcontext
from urllib.parse import quote

import httpx
import uvicorn
from fastapi import FastAPI, Request, WebSocket
from fastapi.responses import Response

from .api_common import proxy_http_request, relay_websocket


class PanelServer(uvicorn.Server):
    def capture_signals(self):
        # The Studio server owns process signals.
        return nullcontext()


class PanelPorts:
    def __init__(self, app):
        self.app = app
        self.lock = asyncio.Lock()
        self.listeners = {}

    async def open(self, request, gateway, owner, name):
        if request.url.scheme != "http" or not request.scope.get("server"):
            return None
        address = request.scope["server"][0]
        try:
            ip = ipaddress.ip_address(address)
            public = httpx.URL(str(request.base_url))
        except (ValueError, httpx.InvalidURL):
            return None
        if ip.is_unspecified or not public.host or public.userinfo:
            return None

        key = (address, public.host, gateway, owner, name)
        async with self.lock:
            if key in self.listeners:
                origin, _, task = self.listeners[key]
                if not task.done():
                    return origin
                del self.listeners[key]
            if len(self.listeners) >= 64:
                return None
            sock = socket.socket(socket.AF_INET6 if ip.version == 6 else socket.AF_INET)
            try:
                sock.bind((address, 0))
                sock.listen(128)
                sock.setblocking(False)
            except OSError:
                sock.close()
                return None
            origin = str(public.copy_with(port=sock.getsockname()[1], path="/")).rstrip("/")
            panel = self._app(origin, gateway, owner, name)
            server = PanelServer(uvicorn.Config(panel, lifespan="off", proxy_headers=False, ws="websockets",
                                                log_config=None, access_log=False,
                                                timeout_graceful_shutdown=1))

            async def serve():
                try:
                    if not server.should_exit:
                        await server.serve(sockets=[sock])
                finally:
                    sock.close()

            task = asyncio.create_task(serve())
            self.listeners[key] = (origin, server, task)
            return origin

    def _app(self, origin, gateway, owner, name):
        panel = FastAPI(openapi_url=None, docs_url=None, redoc_url=None)
        authority = httpx.URL(origin).netloc.decode("ascii")
        base = f"{gateway}/api/v1/panel-root/{owner}/{name}"

        def current(connection):
            return self.app.state.gateway_url() == gateway and connection.headers.get("host") == authority

        def raw_path(scope):
            return scope.get("raw_path", quote(scope["path"], safe="/").encode("ascii")).decode("ascii")

        @panel.api_route("/{path:path}", methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"])
        async def http(request: Request):
            if not current(request):
                return Response(status_code=404)
            return await proxy_http_request(
                self.app.state.gateway_http, request, base + raw_path(request.scope),
                upstream_label="Gateway panel",
                panel_origin=origin,
            )

        @panel.websocket("/{path:path}")
        async def websocket(connection: WebSocket):
            if not current(connection):
                await connection.close(code=4404)
                return
            target = base.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
            query = f"?{connection.url.query}" if connection.url.query else ""
            await relay_websocket(connection, target + raw_path(connection.scope) + query,
                                  duplex=True, panel_origin=origin,
                                  connect_fn=self.app.state.gateway_websocket_connect,
                                  extra_headers=self.app.state.gateway_authorization)

        return panel

    async def close(self, gateway=None, key=None):
        async with self.lock:
            listeners = []
            for identity in list(self.listeners):
                if gateway is None or (identity[2] == gateway and identity[3:] == key):
                    _, server, task = self.listeners.pop(identity)
                    server.should_exit = True
                    listeners.append(task)
        await asyncio.gather(*listeners, return_exceptions=True)
