import asyncio
import json
import os
import pathlib
import struct
import tempfile
import time
import unittest
import unittest.mock

import httpx
from fastapi import FastAPI
from fastapi.testclient import TestClient
from starlette.testclient import WebSocketDenialResponse
from websockets.datastructures import Headers
from websockets.exceptions import InvalidStatus
from websockets.http11 import Response as WebSocketResponse

import robonix_client.app as client_app
from robonix_client import gateway_api


MOVE_ID_FIELDS = {"request_id": "1796794074000-" + "a" * 32, "deployment_id": "fixture-deployment"}


class GatewayApiTest(unittest.TestCase):
    def setUp(self):
        self._patches = []

    def tearDown(self):
        for p in reversed(self._patches):
            p.stop()

    def _env(self, **kwargs):
        p = unittest.mock.patch.dict(os.environ, kwargs)
        p.start()
        self._patches.append(p)

    def _patch(self, target, attr, value):
        p = unittest.mock.patch.object(target, attr, value)
        p.start()
        self._patches.append(p)

    def _tmp_settings(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        path = pathlib.Path(tmp.name) / "settings.yaml"
        self._patch(client_app, "SETTINGS_PATH", path)

    def _default_env(self, gateway_url="http://gateway:7870"):
        self._env(ROBONIX_CLIENT_REVERSE_AUDIO="0",
                  ROBONIX_CLIENT_GATEWAY_URL=gateway_url)

    def test_gateway_token_is_added_to_http_and_websocket(self):
        self._default_env("https://gateway.test")
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "gateway.token"
            token = "a" * 64
            path.write_text(token + "\n")
            self._env(ROBONIX_GATEWAY_TOKEN_FILE=str(path))
            authorization = "Bearer " + token

            def upstream(request):
                self.assertEqual(request.headers["authorization"], authorization)
                if request.method == "POST":
                    self.assertEqual(request.headers["x-robonix-control-id"], "driver")
                    return httpx.Response(204)
                if request.url.path.startswith("/panels/"):
                    return httpx.Response(200, text="panel response")
                return httpx.Response(200, json={})

            class Upstream:
                async def __aenter__(self):
                    return self

                async def __aexit__(self, *args):
                    return None

                def __aiter__(self):
                    return self

                async def __anext__(self):
                    await asyncio.sleep(0.01)
                    return "telemetry"

            def connect(url, **kwargs):
                self.assertEqual(url, "wss://gateway.test/api/v1/sources/ws")
                self.assertEqual(kwargs["additional_headers"], {"Authorization": authorization})
                return Upstream()

            self._patch(gateway_api, "NoRedirectWebSocket", connect)
            with TestClient(client_app.app) as client:
                http = client_app.app.state.gateway_http
                http._transport = httpx.MockTransport(upstream)
                client_app.app.state.gateway_control_http._transport = httpx.MockTransport(upstream)
                self.assertEqual(client.get("/api/gateway/v1/catalog").status_code, 200)
                self.assertEqual(client.get("/panels/map/view/asset", headers={"Authorization": "browser"}).text, "panel response")
                response = client.post("/api/gateway/v1/controllers/base/command",
                                       headers={"Origin": "http://testserver", "X-Robonix-Control-ID": "driver"},
                                       json={"linear_x": 0, "angular_z": 0})
                self.assertEqual(response.status_code, 204)
                with client.websocket_connect("/api/gateway/v1/sources/ws") as websocket:
                    self.assertEqual(websocket.receive_text(), "telemetry")
                self.assertNotIn(token, client.get("/api/defaults").text)
                self._patch(client_app.app.state, "gateway_url", lambda: "https://other.test")
                self.assertEqual(client.get("/api/gateway/v1/catalog").status_code, 502)

    def test_gateway_address_follows_the_robot_host_until_one_is_set(self):
        self._tmp_settings()
        self._env(ROBONIX_CLIENT_REVERSE_AUDIO="0", ROBONIX_ROBOT_HOST="robot-a",
                  ROBONIX_CLIENT_CLI_ENDPOINT_OVERRIDES="")
        os.environ.pop("ROBONIX_CLIENT_GATEWAY_URL", None)

        def save(**settings):
            result = client.put("/api/settings", json={"settings": settings}).json()
            self.assertTrue(result["ok"], result)
            return result["settings"]["gatewayUrl"]

        with TestClient(client_app.app) as client:
            self.assertEqual(client.get("/api/defaults").json()["gatewayUrl"], "http://robot-a:7870")
            # Saving the form with the derived address must not pin Client to robot-a.
            self.assertEqual(save(robotHost="robot-b", gatewayUrl="http://robot-a:7870"), "http://robot-b:7870")
            self.assertEqual(save(robotHost="robot-b", gatewayUrl="https://proxy.test"), "https://proxy.test")
            self.assertEqual(save(robotHost="robot-c"), "https://proxy.test")
            self.assertEqual(save(robotHost="robot-c", gatewayUrl=""), "http://robot-c:7870")
            self._env(ROBONIX_CLIENT_CLI_ENDPOINT_OVERRIDES="ROBONIX_ROBOT_HOST")
            self.assertEqual(client.get("/api/defaults").json()["gatewayUrl"], "http://robot-a:7870")
            self._env(ROBONIX_CLIENT_GATEWAY_URL="")
            self.assertEqual(client.get("/api/defaults").json()["gatewayUrl"], "")

    def test_gateway_token_requires_an_explicit_secure_endpoint(self):
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "gateway.token"
            path.write_text("a" * 64)
            self._env(ROBONIX_GATEWAY_TOKEN_FILE=str(path), ROBONIX_CLIENT_GATEWAY_URL="")
            with self.assertRaisesRegex(ValueError, "requires --gateway-url"):
                gateway_api.gateway_credentials()
            self._env(ROBONIX_CLIENT_GATEWAY_URL="http://gateway.test")
            with self.assertRaisesRegex(ValueError, "requires HTTPS"):
                gateway_api.gateway_credentials()
            self._env(ROBONIX_CLIENT_GATEWAY_URL="http://127.0.0.1:17870")
            endpoint, _ = gateway_api.gateway_credentials()
            self.assertEqual(endpoint.host, "127.0.0.1")

    def test_gateway_relay_and_command_origin(self):
        self._default_env()
        self._tmp_settings()
        requests = []

        def upstream(request):
            requests.append(request)
            if request.url.path.endswith("/links"):
                return httpx.Response(200, json={"links": [
                    {"id": "owner/demo", "panel_path": "/panels/owner/demo/",
                     "kind": "video", "media_path": "/api/v1/media/owner/demo/whep"},
                    {"id": "owner/desktop", "panel_path": "/panels/owner/desktop/",
                     "kind": "desktop", "desktop_path": "/api/v1/desktop/owner/desktop/ws"},
                ]})
            if request.url.path.endswith("/stream"):
                return httpx.Response(200, content=b"--frame", headers={
                    "content-type": "multipart/x-mixed-replace; boundary=frame",
                })
            if request.url.path.endswith("/command") or request.url.path.endswith("/move"):
                return httpx.Response(204)
            if request.url.path.endswith("/catalog"):
                return httpx.Response(200, json={
                    "discovery_ok": True,
                    "sources": [{"id": "camera", "binary_path": "/api/v1/sources/camera/binary"}],
                    "actions": [{"id": "base", "invoke_path": "/api/v1/actions/base/invoke"}],
                    "queries": [{
                        "id": "scene", "read_only": True,
                        "invoke_path": "/api/v1/actions/scene/invoke",
                        "snapshot_path": "/api/v1/rpc/scene/snapshot",
                    }],
                    "inputs": [{"id": "cmd", "publish_path": "/api/v1/inputs/cmd/publish"}],
                    "streams": [{"id": "lidar", "stream_path": "/api/v1/rpc/lidar/stream"}],
                })
            if request.url.path.endswith("/rpc/scene/snapshot"):
                return httpx.Response(200, content=b"\xff\xd8snapshot", headers={
                    "content-type": "image/jpeg",
                    "x-gateway-layout": '{"width":2}',
                })
            if request.url.path.endswith("/rpc/scene/call") or request.url.path.endswith("/actions/base/invoke"):
                return httpx.Response(200, json={"ok": True})
            if request.url.path.endswith("/whep"):
                if request.method == "POST":
                    return httpx.Response(201, content=b"v=0\\r\\nanswer", headers={
                        "content-type": "application/sdp",
                        "location": "/api/v1/media/owner/demo/whep?session=%2Ffront%2Fsession%2F1",
                    })
                return httpx.Response(204)
            if request.url.path == "/panels/owner/demo/":
                return httpx.Response(200, content=b"<main>Panel</main>", headers={"content-type": "text/html"})
            if request.url.path == "/panels/owner/demo/api/state":
                return httpx.Response(200, json={"view": request.url.params.get("view", "")})
            if request.url.path == "/panels/owner/demo/api/viewer":
                return httpx.Response(200, json={"url": "rerun+http://127.0.0.1:50107/proxy", "detail": ""})
            if request.url.path == "/panels/owner/demo/action" and request.method == "POST":
                return httpx.Response(200, json={"echo": request.content.decode()})
            return httpx.Response(503)

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            self.assertTrue(client.get("/api/defaults").json()["gatewayOverride"])
            link = client.get("/api/gateway/v1/links").json()["links"][0]
            self.assertEqual(link["panel_url"], "/panels/owner/demo/")
            self.assertEqual(link["media_url"], "/api/gateway/v1/media/owner/demo/whep")
            desktop = client.get("/api/gateway/v1/links").json()["links"][1]
            self.assertEqual(desktop["desktop_url"], "ws://testserver/api/gateway/v1/desktop/owner/desktop/ws")
            self.assertEqual(client.get("/panels/owner/demo/").text, "<main>Panel</main>")
            self.assertEqual(client.get("/panels/owner/demo/api/state?view=3d").json(), {"view": "3d"})
            self.assertEqual(client.get("/panels/owner/demo/api/viewer").json()["url"],
                             "rerun+http://127.0.0.1:50107/proxy")
            count = len(requests)
            self.assertEqual(client.post(
                "/rerun.sdk_comms.v1alpha1.MessageProxyService/ReadMessages",
                content=b"req",
                headers={"referer": "http://testserver/panels/owner/demo/rerun?view=2d"},
            ).status_code, 404)
            self.assertEqual(len(requests), count)
            self.assertEqual(client.post("/panels/owner/demo/action", json={"ok": True}).json(),
                             {"echo": '{"ok":true}'})
            self.assertEqual(client.get("/panels/owner/demo/%2e%2e/etc/passwd").status_code, 404)
            self.assertEqual(client.get("/api/gateway/v1/sources/camera/stream").content, b"--frame")
            self.assertEqual(client.get("/api/gateway/v1/sources/camera/snapshot").status_code, 503)
            command = "/api/gateway/v1/controllers/base/command"
            payload = {"linear_x": 0.2, "angular_z": 0}
            count = len(requests)
            self.assertEqual(
                client.post(command, json=payload, headers={"origin": "https://elsewhere"}).status_code, 403)
            self.assertEqual(len(requests), count)
            self.assertEqual(
                client.post(command, json=payload, headers={"origin": "http://testserver"}).status_code, 204)
            self.assertEqual(requests[-1].url.path, "/api/v1/controllers/base/command")
            media = "/api/gateway/v1/media/owner/demo/whep"
            response = client.post(media, content=b"v=0\\r\\noffer", headers={
                "origin": "http://testserver", "content-type": "application/sdp",
            })
            self.assertEqual(response.status_code, 201)
            self.assertEqual(response.headers["location"],
                             "/api/gateway/v1/media/owner/demo/whep?session=%2Ffront%2Fsession%2F1")
            self.assertEqual(requests[-1].content, b"v=0\\r\\noffer")
            self.assertEqual(requests[-1].headers["accept"], "application/sdp")
            session_path = response.headers["location"]
            self.assertEqual(client.patch(session_path, content=b"candidate", headers={
                "origin": "http://testserver", "content-type": "application/trickle-ice-sdpfrag",
            }).status_code, 204)
            self.assertEqual(requests[-1].method, "PATCH")
            self.assertEqual(requests[-1].url.params["session"], "/front/session/1")
            self.assertEqual(client.delete(session_path, headers={"origin": "http://testserver"}).status_code, 204)
            move_path = "/api/gateway/v1/controllers/base/move"
            self.assertEqual(client.post(move_path, json={"forward_m": 0.1, **MOVE_ID_FIELDS}, headers={
                "origin": "http://testserver",
            }).status_code, 204)
            self.assertEqual(requests[-1].url.path, "/api/v1/controllers/base/move")
            self.assertEqual(json.loads(requests[-1].content),
                             {"forward_m": 0.1, "rotate_deg": 0.0, **MOVE_ID_FIELDS})
            catalog = client.get("/api/gateway/v1/catalog").json()
            self.assertEqual(catalog["sources"][0]["binary_url"], "/api/gateway/v1/sources/camera/binary")
            self.assertNotIn("actions", catalog)
            query = catalog["queries"][0]
            self.assertEqual(query["invoke_url"], "/api/gateway/v1/actions/scene/invoke")
            self.assertEqual(query["snapshot_url"], "/api/gateway/v1/rpc/scene/snapshot")
            self.assertNotIn("inputs", catalog)
            self.assertEqual(catalog["streams"][0]["stream_url"], "/api/gateway/v1/rpc/lidar/stream")
            snapshot = client.get(query["snapshot_url"])
            self.assertEqual(snapshot.status_code, 200)
            self.assertEqual(snapshot.headers["content-type"], "image/jpeg")
            self.assertEqual(snapshot.headers["x-gateway-layout"], '{"width":2}')
            self.assertEqual(
                client.post("/api/gateway/v1/actions/base/invoke", json={},
                            headers={"origin": "http://testserver"}).status_code, 404)
            call = "/api/gateway/v1/rpc/scene/call"
            self.assertEqual(
                client.post(call, json={}, headers={"origin": "https://elsewhere"}).status_code, 403)
            self.assertEqual(
                client.post(call, json={}, headers={"origin": "http://testserver"}).status_code, 200)
            self.assertEqual(requests[-1].url.path, "/api/v1/rpc/scene/call")

    def test_gateway_input_publish_and_rpc_stream(self):
        self._default_env()
        self._tmp_settings()
        frames = []

        class Upstream:
            async def send(self, message):
                frames.append(message)

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return False

            def __aiter__(self):
                async def stream():
                    yield '{"progress": 0.5}'

                return stream()

        def upstream(request):
            if request.url.path.endswith("/inputs/cmd/publish"):
                return httpx.Response(204) if request.content == b'{"velocity":1}' else httpx.Response(
                    429, headers={"retry-after": "0.01"})
            return httpx.Response(503)

        self._patch(gateway_api, "websocket_connect", lambda *args, **kwargs: Upstream())
        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            publish = "/api/gateway/v1/inputs/cmd/publish"
            same_origin = {"origin": "http://testserver"}
            self.assertEqual(
                client.post(publish, json={"velocity": 1}, headers=same_origin).status_code, 404)
            with client.websocket_connect("/api/gateway/v1/rpc/lidar/stream") as socket:
                socket.send_json({"channel": "front"})
                self.assertEqual(socket.receive_text(), '{"progress": 0.5}')
        self.assertEqual(frames, ['{"channel": "front"}'])

    def test_gateway_failure_detail_is_forwarded(self):
        for route, section in [("rpc/scene/call", "queries"),
                              ("actions/scene/invoke", "queries")]:
            with self.subTest(route=route):
                self._default_env()
                self._tmp_settings()

                def upstream(request):
                    if request.url.path.endswith("/catalog"):
                        return httpx.Response(200, json={
                            section: [{"id": "scene", "invoke_timeout_s": 9, "read_only": True}]})
                    if request.url.path == "/api/v1/" + route:
                        self.assertEqual(request.extensions["timeout"]["read"], 11)
                        return httpx.Response(503, json={
                            "detail": "Action invocation failed: MCP tool error: boom"})
                    return httpx.Response(404)

                with TestClient(client_app.app) as client:
                    client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
                    response = client.post("/api/gateway/v1/" + route, json={},
                                           headers={"origin": "http://testserver"})
                    self.assertEqual(response.status_code, 503)
                    self.assertIn("boom", response.json()["detail"])

    def test_render_query_and_validation_errors_are_relayed(self):
        self._default_env()
        self._tmp_settings()
        observed = []

        def upstream(request):
            observed.append(request)
            return httpx.Response(422, json={"detail": "Cannot render as pose: missing robot_pose"})

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            response = client.get("/api/gateway/v1/sources/example/snapshot", params={
                "kind": "pose", "mapping": '{"pose":"robot_pose"}', "unrelated": "discard"})
            self.assertEqual(response.status_code, 422)
            self.assertIn("robot_pose", response.json()["detail"])
            self.assertEqual(dict(observed[-1].url.params),
                             {"kind": "pose", "mapping": '{"pose":"robot_pose"}'})

    def test_binary_layout_and_sequence_are_relayed_with_the_payload(self):
        self._default_env()
        self._tmp_settings()
        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(
                lambda request: httpx.Response(
                    200, content=b"abc", headers={"content-type": "application/octet-stream",
                                                  "x-gateway-layout": '{"width":3,"height":1}',
                                                  "x-gateway-sequence": "9",
                                                  "x-gateway-received-at": "123.5"}))
            result = client.get("/api/gateway/v1/sources/grid/binary")
            self.assertEqual(result.content, b"abc")
            self.assertEqual(result.headers["x-gateway-layout"], '{"width":3,"height":1}')
            self.assertEqual(result.headers["x-gateway-sequence"], "9")

    def test_invocation_wait_uses_gateway_budget_and_forwards_execution_conflict(self):
        self._default_env()
        self._tmp_settings()
        requests = []

        def upstream(request):
            requests.append(request)
            if request.url.path.endswith("/catalog"):
                return httpx.Response(200, json={
                    "queries": [{"id": "nav", "invoke_timeout_s": 37, "read_only": True}]})
            return httpx.Response(409, json={"detail": "An execution is still active"})

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            result = client.post("/api/gateway/v1/actions/nav/invoke", json={},
                                 headers={"origin": "http://testserver"})
            self.assertEqual(result.status_code, 409)
            self.assertIn("still active", result.json()["detail"])
            self.assertEqual(requests[-1].extensions["timeout"]["read"], 39)

    def test_gateway_controller_command_and_move_timeout_relay(self):
        self._default_env()
        self._tmp_settings()
        requests = []

        def upstream(request):
            requests.append(request)
            if request.url.path.endswith("/controllers/base/command"):
                return httpx.Response(204)
            if request.url.path.endswith("/catalog"):
                return httpx.Response(200, json={
                    "controllers": [{"id": "chassis", "invoke_timeout_s": 34}]})
            self.assertEqual(request.extensions["timeout"]["read"], 36)
            return httpx.Response(503, json={"detail": "Move blocked"})

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            same_origin = {"origin": "http://testserver", "X-Robonix-Control-ID": "browser-operation"}
            cmd = client.post("/api/gateway/v1/controllers/base/command",
                              json={"linear_x": 0.2, "angular_z": 0.0}, headers=same_origin)
            self.assertEqual(cmd.status_code, 204)
            self.assertEqual(requests[-1].headers["x-robonix-control-id"], "browser-operation")
            self.assertEqual(requests[-1].extensions["timeout"]["read"], 1.5)
            move = client.post("/api/gateway/v1/controllers/chassis/move",
                               json={"forward_m": 0.1, "rotate_deg": 0, **MOVE_ID_FIELDS}, headers=same_origin)
            self.assertEqual(move.status_code, 503)
            self.assertEqual(requests[-1].headers["x-robonix-control-id"], "browser-operation")
            self.assertEqual(move.json()["detail"], "Move blocked")

    def test_catalog_timeout_cache_is_reused_and_isolated_by_gateway(self):
        self._default_env(gateway_url="http://one:7870")
        self._tmp_settings()
        catalogs = []

        def upstream(request):
            if request.url.path.endswith("/catalog"):
                catalogs.append(request.url.host)
                budget = 9 if request.url.host == "one" else 19
                return httpx.Response(200, json={
                    "queries": [{"id": "rpc", "invoke_timeout_s": budget, "read_only": True}]})
            self.assertEqual(request.extensions["timeout"]["read"],
                             11 if request.url.host == "one" else 21)
            return httpx.Response(200, json={"ok": True})

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            client.get("/api/gateway/v1/catalog")
            for _ in range(2):
                self.assertEqual(
                    client.post("/api/gateway/v1/rpc/rpc/call", json={},
                                headers={"origin": "http://testserver"}).status_code, 200)
            self.assertEqual(catalogs, ["one", "one", "one"])
            os.environ["ROBONIX_CLIENT_GATEWAY_URL"] = "http://two:7870"
            self.assertEqual(
                client.post("/api/gateway/v1/rpc/rpc/call", json={},
                            headers={"origin": "http://testserver"}).status_code, 200)
            self.assertEqual(catalogs, ["one", "one", "one", "two"])

    def test_binary_conditional_headers_and_empty_304_are_relayed(self):
        self._default_env()
        self._tmp_settings()

        def upstream(request):
            if request.headers.get("if-none-match") == 'W/"sample"':
                return httpx.Response(304, headers={"etag": 'W/"sample"'})
            return httpx.Response(200, content=b"binary", headers={"etag": 'W/"sample"'})

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            path = "/api/gateway/v1/sources/scan/binary"
            first = client.get(path)
            self.assertEqual(first.content, b"binary")
            second = client.get(path, headers={"if-none-match": first.headers["etag"]})
            self.assertEqual(second.status_code, 304)
            self.assertEqual(second.content, b"")
            self.assertEqual(second.headers["etag"], first.headers["etag"])

    def test_move_preserves_control_conflict(self):
        self._default_env()
        self._tmp_settings()

        def upstream(request):
            if request.url.path.endswith("/catalog"):
                return httpx.Response(200, json={
                    "controllers": [{"id": "base", "invoke_timeout_s": 2}]})
            return httpx.Response(409, json={"detail": "Controller is busy"})

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            response = client.post("/api/gateway/v1/controllers/base/move",
                                   json={"forward_m": .1, **MOVE_ID_FIELDS},
                                   headers={"origin": "http://testserver",
                                            "X-Robonix-Control-ID": "test"})
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.json()["detail"], "Controller is busy")

    def test_lateral_velocity_is_forwarded_to_gateway(self):
        self._default_env()
        self._tmp_settings()
        requests = []

        def upstream(request):
            requests.append(request)
            return httpx.Response(204)

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            result = client.post("/api/gateway/v1/controllers/base/command",
                                 json={"linear_x": 0, "linear_y": -0.1, "angular_z": 0},
                                 headers={"origin": "http://testserver",
                                          "X-Robonix-Control-ID": "test"})
            self.assertEqual(result.status_code, 204)
            self.assertEqual(requests[-1].read(),
                             b'{"linear_x":0.0,"linear_y":-0.1,"angular_z":0.0}')

    def test_control_target_switch_and_stream_options(self):
        app = FastAPI(lifespan=gateway_api.gateway_session)
        app.include_router(gateway_api.router)
        app.state.gateway_url = lambda: "http://robot-a"
        calls = []

        def upstream(request):
            calls.append(request)
            if request.url.path.endswith("/catalog"):
                return httpx.Response(200, json={
                    "controllers": [{"id": "base", "registration_id": "first"}]})
            if request.url.path.endswith("/stream"):
                return httpx.Response(200, content=b"frame")
            return httpx.Response(204)

        with TestClient(app) as client:
            app.state.gateway_http._transport = httpx.MockTransport(upstream)
            prefix = "/api/gateway/v1"
            token = client.get(prefix + "/catalog").json()["controllers"][0]["control_target"]
            headers = {"Origin": "http://testserver", "X-Robonix-Control-ID": "owner",
                       "X-Robonix-Control-Target": token}
            path = prefix + "/controllers/base/command"
            body = {"linear_x": .1, "angular_z": 0}
            self.assertEqual(client.post(path, headers=headers, json=body).status_code, 204)
            self.assertEqual(calls[-1].headers["x-robonix-registration-id"], "first")
            app.state.gateway_url = lambda: "http://robot-b"
            count = len(calls)
            self.assertEqual(client.post(path, headers=headers, json=body).status_code, 409)
            self.assertEqual(
                client.post(path.replace("/command", "/move"), headers=headers,
                            json={"forward_m": .1, **MOVE_ID_FIELDS}).status_code, 409)
            self.assertEqual(len(calls), count)
            self.assertEqual(
                client.post(path, headers=headers, json={**body, "linear_x": 0}).status_code, 204)
            self.assertEqual(calls[-1].url.host, "robot-a")
            self.assertEqual(
                client.get(prefix + "/sources/cam/stream?kind=rgb&fps=5&quality=40&extra=x").status_code, 200)
            self.assertEqual(dict(calls[-1].url.params),
                             {"kind": "rgb", "fps": "5", "quality": "40"})

    def test_root_panel_ports_are_reused_and_keep_links_separate(self):
        self._default_env()
        names = {"one", "two"}

        def upstream(request):
            if request.url.path == "/api/v1/links":
                return httpx.Response(200, json={"links": [
                    {"id": f"maps/{name}", "panel_path": f"/panels/maps/{name}/",
                     "panel_root": True, "kind": "http", "status": "available",
                     "enabled": True} for name in sorted(names)
                ]})
            if request.method == "PATCH" and request.url.path == "/api/v1/links/maps/one":
                names.remove("one")
                return httpx.Response(200, json={"enabled": False})
            return httpx.Response(200,
                                  json={"path": request.url.raw_path.decode(),
                                        "origin": request.headers.get("x-robonix-panel-origin"),
                                        "cookie": request.headers.get("cookie")},
                                  headers={"set-cookie": "test=private"})

        async def app(scope, receive, send):
            if scope["type"] == "http":
                scope["server"] = ("127.0.0.1", 7860)
            await client_app.app(scope, receive, send)

        with TestClient(app, base_url="http://127.0.0.1:7860") as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            one, two = client.get("/api/gateway/v1/links").json()["links"]
            self.assertEqual(one["panel_url"], "/api/gateway/v1/open-panel/maps/one")
            first = client.get(one["panel_url"], follow_redirects=False).headers["location"]
            self.assertEqual(
                client.get(one["panel_url"], follow_redirects=False).headers["location"], first)
            second = client.get(two["panel_url"], follow_redirects=False).headers["location"]
            self.assertNotEqual(first, second)
            with httpx.Client(trust_env=False, timeout=3) as browser:
                for url, name in [(first, "one"), (second, "two")]:
                    result = browser.get(url + "api/state?q=1&q=2",
                                         headers={"cookie": "studio=session"})
                    self.assertEqual(result.json(),
                                     {"path": f"/api/v1/panel-root/maps/{name}/api/state?q=1&q=2",
                                      "origin": url.rstrip("/"), "cookie": None})
                    self.assertNotIn("set-cookie", result.headers)
                self.assertEqual(
                    client.patch("/api/gateway/v1/links/maps/one",
                                 json={"enabled": False},
                                 headers={"origin": "http://127.0.0.1:7860"}).status_code, 200)
                with self.assertRaises(httpx.ConnectError):
                    browser.get(first)
                self.assertEqual(browser.get(second).status_code, 200)

    def test_root_panel_allocation_failure_is_visible_without_a_redirect(self):
        self._default_env()
        with TestClient(client_app.app, base_url="https://studio.example") as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(
                lambda _request: httpx.Response(200, json={"links": [
                    {"id": "maps/one", "panel_path": "/panels/maps/one/", "panel_root": True,
                     "kind": "http", "status": "available", "enabled": True},
                ]}),
            )
            response = client.get("/api/gateway/v1/open-panel/maps/one",
                                  follow_redirects=False)
            self.assertEqual(response.status_code, 503)
            self.assertEqual(response.headers["cache-control"], "no-store")
            self.assertNotIn("location", response.headers)
            self.assertTrue(response.headers["content-type"].startswith("text/html"))
            self.assertIn("Could not allocate a dedicated proxy port", response.text)

    def test_open_manual_proxy_panel_preserves_subpath_and_query(self):
        self._default_env()

        def upstream(request):
            if request.url.path == "/api/v1/links":
                return httpx.Response(200, json={"links": [{
                    "id": "studio-manual/link-1", "enabled": True, "status": "available",
                    "panel_path": "/panels/studio-manual/link-1/", "panel_root": True,
                }]})
            raise AssertionError(request.url)

        async def open_panel_port(request, gateway, owner, name):
            self.assertEqual((owner, name), ("studio-manual", "link-1"))
            return "http://127.0.0.1:46369"

        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            self._patch(client_app.app.state.panel_ports, "open", open_panel_port)
            response = client.get(
                "/api/gateway/v1/open-panel/studio-manual/link-1/assets/app.js?view=2d",
                follow_redirects=False,
            )
            self.assertEqual(response.status_code, 307)
            self.assertEqual(response.headers["location"],
                             "http://127.0.0.1:46369/assets/app.js?view=2d")

    def test_control_commands_use_isolated_http_pool(self):
        self._default_env()
        control_requests = []

        def control_upstream(request):
            control_requests.append(request)
            return httpx.Response(204)

        with TestClient(client_app.app) as client:
            self.assertIsNot(client_app.app.state.gateway_control_http,
                             client_app.app.state.gateway_http)
            client_app.app.state.gateway_http._transport = httpx.MockTransport(
                lambda _req: httpx.Response(503))
            client_app.app.state.gateway_control_http._transport = httpx.MockTransport(
                control_upstream)
            response = client.post(
                "/api/gateway/v1/controllers/base/command",
                json={"linear_x": 0.15, "angular_z": 0.0},
                headers={"Origin": "http://testserver", "X-Robonix-Control-ID": "driver"},
            )
            self.assertEqual(response.status_code, 204)
            self.assertEqual(len(control_requests), 1)
            self.assertEqual(control_requests[0].url.path,
                             "/api/v1/controllers/base/command")

    def test_controller_websocket_verifies_target_and_relays_commands(self):
        self._default_env()
        recorded = {"url": None, "headers": None, "sent": []}

        class Upstream:
            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            async def send(self, data):
                recorded["sent"].append(data)

            def __aiter__(self):
                return self

            async def __anext__(self):
                if not recorded["sent"]:
                    await asyncio.sleep(0.05)
                    return '{"type":"error","status":422,"detail":"Velocity exceeds controller limits"}'
                raise StopAsyncIteration

        def fake_connect(url, **kwargs):
            recorded["url"] = url
            recorded["headers"] = kwargs.get("additional_headers")
            return Upstream()

        def upstream(request):
            if request.url.path.endswith("/catalog"):
                return httpx.Response(200, json={
                    "discovery_ok": True,
                    "controllers": [{
                        "id": "base",
                        "registration_id": "reg-1",
                        "command_path": "/api/v1/controllers/base/command",
                        "command_ws_path": "/api/v1/controllers/base/ws",
                    }],
                    "sources": [], "queries": [], "streams": [],
                })
            return httpx.Response(503)

        self._patch(gateway_api, "websocket_connect", fake_connect)
        with TestClient(client_app.app) as client:
            client_app.app.state.gateway_http._transport = httpx.MockTransport(upstream)
            token = client.get("/api/gateway/v1/catalog").json()["controllers"][0]["control_target"]

            with client.websocket_connect("/api/gateway/v1/controllers/base/ws") as socket:
                socket.send_json({"type": "arm", "control_id": "op-1",
                                  "control_target": "tampered"})
                err = socket.receive_json()
                self.assertEqual(err["status"], 409)

            with client.websocket_connect("/api/gateway/v1/controllers/base/ws") as socket:
                socket.send_json({"type": "arm", "control_id": "op-1",
                                  "control_target": token})
                socket.send_json({"linear_x": 0.2, "angular_z": 0.1})
                deadline = time.monotonic() + 1.0
                while not recorded["sent"] and time.monotonic() < deadline:
                    time.sleep(0.01)

        self.assertEqual(recorded["url"], "ws://gateway:7870/api/v1/controllers/base/ws")
        self.assertEqual(recorded["headers"],
                         {"X-Robonix-Control-ID": "op-1", "X-Robonix-Registration-ID": "reg-1"})
        self.assertIn(recorded["sent"],
                      [['{"linear_x": 0.2, "angular_z": 0.1}'],
                       ['{"linear_x":0.2,"angular_z":0.1}']])

    def test_sources_multiplexed_websocket_relays_binary_and_json_duplex(self):
        self._default_env()
        recorded = {"url": None, "max_size": None, "proxy": True, "sent": []}

        frame_hdr = b'{"id":"cam","seq":1,"kind":"rgb","mime":"image/jpeg"}'
        binary_frame = struct.pack(">I", len(frame_hdr)) + frame_hdr + b"\xff\xd8\xff\xe0"

        class Upstream:
            def __init__(self):
                self._items = [
                    binary_frame,
                    '{"op":"sample","id":"odom","seq":2,"kind":"odometry","data":{}}',
                ]

            async def __aenter__(self):
                return self

            async def __aexit__(self, *args):
                return None

            async def send(self, data):
                recorded["sent"].append(data)

            def __aiter__(self):
                return self

            async def __anext__(self):
                if self._items:
                    return self._items.pop(0)
                await asyncio.sleep(0.05)
                raise StopAsyncIteration

        def fake_connect(url, **kwargs):
            recorded["url"] = url
            recorded["max_size"] = kwargs["max_size"]
            recorded["proxy"] = kwargs["proxy"]
            return Upstream()

        self._patch(gateway_api, "websocket_connect", fake_connect)
        with TestClient(client_app.app) as client:
            with client.websocket_connect("/api/gateway/v1/sources/ws") as socket:
                socket.send_json({"op": "subscribe", "id": "cam", "fps": 15})
                msg1 = socket.receive()
                msg2 = socket.receive()

        self.assertEqual(recorded["url"], "ws://gateway:7870/api/v1/sources/ws")
        self.assertEqual(recorded["max_size"], 16 * 1024 * 1024)
        self.assertIsNone(recorded["proxy"])
        self.assertEqual(msg1["bytes"], binary_frame)
        self.assertIn('"op":"sample"', msg2["text"])
        self.assertTrue(any('"op"' in item and '"cam"' in item for item in recorded["sent"]))

    def test_sources_websocket_reports_upstream_handshake_failure(self):
        self._default_env()
        cases = [
            (ConnectionRefusedError(), "ConnectionRefusedError"),
            (TimeoutError(), "TimeoutError"),
            (InvalidStatus(WebSocketResponse(403, "Forbidden", Headers())), "HTTP 403"),
        ]
        for failure, reason in cases:
            with self.subTest(reason=reason):
                class FailedConnect:
                    async def __aenter__(self):
                        raise failure

                    async def __aexit__(self, *args):
                        return None

                self._patch(gateway_api, "websocket_connect",
                            lambda *args, **kwargs: FailedConnect())
                import logging
                with self.assertLogs("robonix_client.api_common", level=logging.WARNING) as cm:
                    with TestClient(client_app.app) as client:
                        with self.assertRaises(WebSocketDenialResponse) as error:
                            with client.websocket_connect("/api/gateway/v1/sources/ws"):
                                self.fail("Upstream handshake failure should deny the upgrade")

                self.assertEqual(error.exception.status_code, 502)
                self.assertEqual(error.exception.json()["detail"],
                                 "Upstream WebSocket unavailable")
                self.assertTrue(any(
                    f"Upstream WebSocket failed for /api/gateway/v1/sources/ws ({reason})" in line
                    for line in cm.output))


if __name__ == "__main__":
    unittest.main()
