from __future__ import annotations

import logging
import logging.handlers
import os
import queue
import sys
import threading
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import yaml
from fastapi import FastAPI, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__
from . import account_api, audio_api, audio_server_control
from .update_api import router as update_router
from .api_common import (
    ClientSettingsRequest,
    payload_expected_turn_id,
    payload_steer,
    send_error,
)
from .audio_reverse_bridge import AudioReverseBridge
from .gateway_api import (
    default_gateway_url,
    gateway_session,
    gateway_url,
    normalize_gateway_url,
    panel_router,
    router as gateway_router,
)
from .health_api import router as health_router
from .interface_config import router as interface_config_router
from .pilot_transport import (
    abort_turn,
    compact_pilot_context,
    end_session,
    inspect_pilot_runtime,
    list_active_plans,
    submit_text,
    system_snapshot,
)
from .studio_api import router as studio_router
from .transport import (
    DEFAULT_ATLAS,
    ClientSettings,
    ExecutorQueryError,
    reset_connection_caches,
)
from .vitals_api import router as vitals_router
from .websocket_stream import relay_events

STATIC_DIR = Path(__file__).with_name("static")

log = logging.getLogger(__name__)


class _DroppingQueueHandler(logging.handlers.QueueHandler):
    """QueueHandler that drops oldest records instead of blocking the event loop."""

    def prepare(self, record: logging.LogRecord) -> logging.LogRecord:
        # Listeners run in-process, so preserve args/exc_info for custom formatters
        # such as uvicorn.logging.AccessFormatter.
        return record

    def enqueue(self, record: logging.LogRecord) -> None:
        try:
            self.queue.put_nowait(record)
        except queue.Full:
            with suppress(queue.Empty):
                self.queue.get_nowait()
            with suppress(queue.Full):
                self.queue.put_nowait(record)


class _NonBlockingLoggingGuard:
    """Offload synchronous StreamHandler writes to background threads."""

    def __init__(self, logger_names: tuple[str, ...] = ("", "uvicorn", "uvicorn.error", "uvicorn.access"), maxsize: int = 1024):
        self._logger_names = logger_names
        self._maxsize = maxsize
        self._installed: list[tuple[logging.Logger, logging.Handler, logging.Handler, queue.Queue[logging.LogRecord | None], threading.Event, threading.Thread]] = []

    @staticmethod
    def _drain(log_queue: queue.Queue[logging.LogRecord | None], handler: logging.Handler, stop_event: threading.Event) -> None:
        while not stop_event.is_set():
            try:
                record = log_queue.get(timeout=0.1)
            except queue.Empty:
                continue
            if record is None:
                break
            if record.levelno >= handler.level:
                with suppress(Exception):
                    handler.handle(record)

    def __enter__(self) -> "_NonBlockingLoggingGuard":
        for name in self._logger_names:
            target_logger = logging.getLogger(name)
            for handler in list(target_logger.handlers):
                if type(handler) is not logging.StreamHandler:
                    continue
                if handler.stream not in (sys.stdout, sys.stderr):
                    continue
                log_queue: queue.Queue[logging.LogRecord | None] = queue.Queue(maxsize=self._maxsize)
                q_handler = _DroppingQueueHandler(log_queue)
                q_handler.setLevel(handler.level)
                for flt in handler.filters:
                    q_handler.addFilter(flt)
                stop_event = threading.Event()
                worker = threading.Thread(
                    target=self._drain,
                    args=(log_queue, handler, stop_event),
                    name=f"log-writer-{name or 'root'}",
                    daemon=True,
                )
                worker.start()
                target_logger.removeHandler(handler)
                target_logger.addHandler(q_handler)
                self._installed.append((target_logger, handler, q_handler, log_queue, stop_event, worker))
        return self

    def __exit__(self, *exc_info: object) -> None:
        for target_logger, orig_handler, q_handler, log_queue, stop_event, worker in reversed(self._installed):
            target_logger.removeHandler(q_handler)
            target_logger.addHandler(orig_handler)
            stop_event.set()
            try:
                log_queue.put_nowait(None)
            except queue.Full:
                with suppress(queue.Empty):
                    log_queue.get_nowait()
                with suppress(queue.Full):
                    log_queue.put_nowait(None)
            worker.join(timeout=0.5)
        self._installed.clear()


@asynccontextmanager
async def lifespan(app):
    with _NonBlockingLoggingGuard():
        async with gateway_session(app):
            await start_client_audio()
            try:
                yield
            finally:
                await stop_client_audio()


app = FastAPI(title="Robonix Client", version=__version__, lifespan=lifespan)


def _effective_robot_host(saved: dict[str, Any]) -> str:
    """An explicit --robot-host wins over the saved host, which wins over the default."""
    host, _ = _split_default_atlas(os.environ.get("ROBONIX_ATLAS_ENDPOINT", DEFAULT_ATLAS))
    host = os.environ.get("ROBONIX_ROBOT_HOST", host)
    if "ROBONIX_ROBOT_HOST" not in os.environ.get("ROBONIX_CLIENT_CLI_ENDPOINT_OVERRIDES", "").split(","):
        host = str(saved.get("robotHost") or host)
    return host.strip()


def effective_gateway_url():
    try:
        saved = _load_persisted_settings()
        return gateway_url(saved, _effective_robot_host(saved))
    except (OSError, ValueError, yaml.YAMLError) as exc:
        log.warning("Could not load Gateway URL: %s", exc)
        return ""


app.state.gateway_url = effective_gateway_url


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    if request.url.path.startswith("/api/gateway/"):
        errors = [{key: error[key] for key in ("type", "loc", "msg")} for error in exc.errors()]
        return JSONResponse({"detail": errors}, status_code=422)
    return await request_validation_exception_handler(request, exc)


class _RevalidatingStaticFiles(StaticFiles):
    """Serve the UI assets with `Cache-Control: no-cache`.

    Without it the browser is free to reuse a cached app.js for as long as it
    likes, so a rebuilt UI keeps showing the previous build until someone
    thinks to hard-reload -- the failure looks like the change never landed.
    `no-cache` still allows caching; it just forces the ETag revalidation that
    turns an unchanged asset into a 304, so the only cost is one conditional
    request per asset per load.
    """

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/static", _RevalidatingStaticFiles(directory=STATIC_DIR), name="static")

_PANEL_BOOT = r"""<script>
(function () {
  var prefix = %s;
  if (!prefix) return;
  window.__ROBONIX_PREFIX__ = prefix;
  var fix = function (value) {
    if (typeof value !== "string" || value.charAt(0) !== "/" || value.charAt(1) === "/") return value;
    if (value === prefix || value.indexOf(prefix + "/") === 0) return value;
    return prefix + value;
  };
  var fixWs = function (value) {
    if (typeof value !== "string") return value;
    var match = value.match(/^(wss?:\/\/[^/]+)(\/.*)$/);
    return match ? match[1] + fix(match[2]) : fix(value);
  };
  var nativeFetch = window.fetch;
  window.fetch = function (input, init) {
    if (typeof input === "string") input = fix(input);
    return nativeFetch.call(this, input, init);
  };
  var NativeWebSocket = window.WebSocket;
  var PatchedWebSocket = function (url, protocols) {
    return protocols === undefined
      ? new NativeWebSocket(fixWs(url))
      : new NativeWebSocket(fixWs(url), protocols);
  };
  PatchedWebSocket.prototype = NativeWebSocket.prototype;
  ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (key) {
    PatchedWebSocket[key] = NativeWebSocket[key];
  });
  window.WebSocket = PatchedWebSocket;
  var NativeEventSource = window.EventSource;
  if (NativeEventSource) {
    window.EventSource = function (url, config) { return new NativeEventSource(fix(url), config); };
  }
  var nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = fix(url);
    return nativeOpen.apply(this, args);
  };
  try {
    var src = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, "src");
    Object.defineProperty(HTMLImageElement.prototype, "src", {
      configurable: true,
      enumerable: src.enumerable,
      get: src.get,
      set: function (value) { src.set.call(this, fix(value)); },
    });
  } catch (error) { /* older engines keep absolute image URLs */ }
})();
</script>"""


def _panel_prefix(request: Request) -> str:
    """Prefix set by the Client Gateway panel proxy, e.g. /panels/owner/name."""
    raw = (request.headers.get("x-forwarded-prefix") or "").strip()
    if (not raw.startswith("/") or raw.startswith("//") or ".." in raw
            or any(ord(char) < 32 for char in raw)):
        return ""
    return raw.rstrip("/")


def _panel_html(html: str, prefix: str) -> str:
    """Rewrite root-absolute static URLs and teach runtime URLs about the prefix."""
    import json

    html = html.replace('href="/static/', f'href="{prefix}/static/')
    html = html.replace('src="/static/', f'src="{prefix}/static/')
    boot = _PANEL_BOOT % json.dumps(prefix)
    return html.replace("<head>", "<head>\n" + boot, 1)


app.include_router(vitals_router)
app.include_router(health_router)
app.include_router(gateway_router)
app.include_router(panel_router)
app.include_router(interface_config_router)
app.include_router(studio_router)
app.include_router(account_api.router)
app.include_router(audio_api.router)
app.include_router(update_router)
_reverse_audio: AudioReverseBridge | None = None

SETTINGS_PATH = Path(
    os.environ.get(
        "ROBONIX_CLIENT_SETTINGS",
        Path.home() / ".config" / "robonix-client" / "settings.yaml",
    )
).expanduser()
app.state.interface_config_path = lambda: SETTINGS_PATH.with_name(SETTINGS_PATH.stem + ".interfaces.json")
PERSISTED_SETTING_KEYS = {
    "robotHost", "atlasPort", "gatewayUrl", "liaisonEndpoint", "userId", "recordSeconds",
    "language", "micNodeId", "micDeviceId", "speakerNodeId",
    "speakerDeviceId", "ttsNodeId", "enrollUserId", "enrollUserName",
    "modelId", "reasoningEffort", "temperature", "maxTokens",
}


def _split_default_atlas(raw: str) -> tuple[str, int]:
    target = (raw or DEFAULT_ATLAS).strip()
    parsed = urlparse(target if "://" in target else f"grpc://{target}")
    host = parsed.hostname or "127.0.0.1"
    port = parsed.port or 50051
    return host, port


def _load_persisted_settings() -> dict[str, Any]:
    if not SETTINGS_PATH.exists():
        return {}
    raw = yaml.safe_load(SETTINGS_PATH.read_text(encoding="utf-8")) or {}
    if not isinstance(raw, dict):
        raise ValueError(f"settings file must contain a mapping: {SETTINGS_PATH}")
    return {key: raw[key] for key in PERSISTED_SETTING_KEYS if key in raw}


def _save_persisted_settings(settings: dict[str, Any]) -> dict[str, Any]:
    selected = {key: settings[key] for key in PERSISTED_SETTING_KEYS if key in settings}
    ClientSettings.from_payload(selected)
    saved = _load_persisted_settings()
    if "gatewayUrl" not in selected and "gatewayUrl" in saved:
        selected["gatewayUrl"] = saved["gatewayUrl"]
    if "gatewayUrl" in selected:
        url = normalize_gateway_url(selected["gatewayUrl"])
        # The form shows the derived address; storing it would pin Client to this robot.
        if url and url in {default_gateway_url(_effective_robot_host(item)) for item in (saved, selected)}:
            url = ""
        selected["gatewayUrl"] = url
    SETTINGS_PATH.parent.mkdir(parents=True, exist_ok=True)
    temporary = SETTINGS_PATH.with_suffix(f"{SETTINGS_PATH.suffix}.tmp")
    temporary.write_text(
        yaml.safe_dump(selected, allow_unicode=True, sort_keys=True),
        encoding="utf-8",
    )
    temporary.replace(SETTINGS_PATH)
    return selected


async def start_client_audio() -> None:
    """Start local device I/O. The robot endpoint is Atlas-discovered later."""
    if os.environ.get("ROBONIX_CLIENT_REVERSE_AUDIO", "1").lower() in {"0", "false", "no"}:
        return
    audio_server_control.start()


async def stop_client_audio() -> None:
    global _reverse_audio
    try:
        if _reverse_audio is not None:
            _reverse_audio.stop()
        audio_api.stop_reverse_bridge()
    finally:
        _reverse_audio = None
        audio_server_control.stop()
        await reset_connection_caches()


@app.get("/")
async def index(request: Request) -> HTMLResponse:
    html = (STATIC_DIR / "index.html").read_text(encoding="utf-8")
    prefix = _panel_prefix(request)
    if prefix:
        html = _panel_html(html, prefix)
    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})


@app.get("/api/defaults")
async def defaults() -> dict[str, Any]:
    atlas_endpoint = os.environ.get("ROBONIX_ATLAS_ENDPOINT", DEFAULT_ATLAS)
    robot_host, atlas_port = _split_default_atlas(atlas_endpoint)
    robot_host = os.environ.get("ROBONIX_ROBOT_HOST", robot_host)
    atlas_port = int(os.environ.get("ROBONIX_ATLAS_PORT", str(atlas_port)))
    cli_endpoint_overrides = os.environ.get("ROBONIX_CLIENT_CLI_ENDPOINT_OVERRIDES", "").split(",")
    launch_overrides = [
        key for key in ("ROBONIX_ROBOT_HOST", "ROBONIX_ATLAS_PORT")
        if key in cli_endpoint_overrides and os.environ.get(key)
    ]
    if launch_overrides:
        atlas_endpoint = f"{robot_host}:{atlas_port}"
    for key in (
        "ROBONIX_CLIENT_USER_ID",
        "ROBONIX_CLIENT_SESSION_ID",
        "ROBONIX_CLIENT_SESSION_TITLE",
        "ROBONIX_CLIENT_MIC_NODE_ID",
        "ROBONIX_CLIENT_MIC_DEVICE_ID",
        "ROBONIX_CLIENT_SPEAKER_NODE_ID",
        "ROBONIX_CLIENT_SPEAKER_DEVICE_ID",
        "ROBONIX_CLIENT_TTS_NODE_ID",
    ):
        if os.environ.get(key):
            launch_overrides.append(key)
    return {
        "atlasEndpoint": atlas_endpoint,
        "gatewayUrl": effective_gateway_url(),
        "gatewayOverride": "ROBONIX_CLIENT_GATEWAY_URL" in os.environ,
        "robotHost": robot_host,
        "atlasPort": atlas_port,
        "liaisonEndpoint": os.environ.get("ROBONIX_LIAISON_ENDPOINT", ""),
        "userId": os.environ.get("ROBONIX_CLIENT_USER_ID", ""),
        "sessionId": os.environ.get("ROBONIX_CLIENT_SESSION_ID", ""),
        "sessionTitle": os.environ.get("ROBONIX_CLIENT_SESSION_TITLE", ""),
        "micNodeId": os.environ.get("ROBONIX_CLIENT_MIC_NODE_ID", ""),
        "micDeviceId": os.environ.get("ROBONIX_CLIENT_MIC_DEVICE_ID", ""),
        "speakerNodeId": os.environ.get("ROBONIX_CLIENT_SPEAKER_NODE_ID", ""),
        "speakerDeviceId": os.environ.get("ROBONIX_CLIENT_SPEAKER_DEVICE_ID", ""),
        "ttsNodeId": os.environ.get("ROBONIX_CLIENT_TTS_NODE_ID", ""),
        "recordSeconds": int(os.environ.get("ROBONIX_CLIENT_RECORD_SECONDS", "30")),
        "audioServer": {
            "host": audio_server_control.DEFAULT_BRIDGE_HOST,
            "bindHost": audio_server_control.DEFAULT_BRIDGE_BIND_HOST,
            "port": audio_server_control.DEFAULT_BRIDGE_PORT,
            "uiHost": audio_server_control.DEFAULT_UI_HOST,
        },
        "launchOverrides": launch_overrides,
    }


@app.get("/api/settings")
async def get_settings() -> dict[str, Any]:
    try:
        return {
            "ok": True,
            "settings": _load_persisted_settings(),
            "path": str(SETTINGS_PATH),
        }
    except Exception as exc:
        return {
            "ok": False,
            "settings": {},
            "path": str(SETTINGS_PATH),
            "error": str(exc),
        }


@app.put("/api/settings")
async def put_settings(req: ClientSettingsRequest) -> dict[str, Any]:
    try:
        settings = _save_persisted_settings(req.settings)
        settings["gatewayUrl"] = effective_gateway_url()
        return {"ok": True, "settings": settings, "path": str(SETTINGS_PATH)}
    except Exception as exc:
        return {"ok": False, "error": str(exc), "path": str(SETTINGS_PATH)}


@app.get("/api/system")
async def system(atlas: str = Query(DEFAULT_ATLAS)) -> dict[str, Any]:
    try:
        return await system_snapshot(atlas)
    except Exception as exc:
        return {
            "atlasEndpoint": atlas,
            "summary": {"providers": 0, "active": 0, "errors": 1, "terminated": 0, "state": "offline"},
            "requiredContracts": [],
            "providers": [],
            "error": str(exc),
        }


class PilotRuntimeRequest(ClientSettingsRequest):
    applyConfig: bool = False


@app.post("/api/pilot/runtime")
async def pilot_runtime(req: PilotRuntimeRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        return await inspect_pilot_runtime(settings, apply_config=req.applyConfig)
    except Exception as exc:
        return {"ok": False, "supported": None, "transient": True, "error": str(exc), "meta": None}


@app.post("/api/pilot/compact")
async def pilot_compact(req: ClientSettingsRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        return await compact_pilot_context(settings)
    except Exception as exc:
        return {"ok": False, "supported": True, "error": str(exc), "meta": None}


@app.post("/api/session/end")
async def session_end(req: ClientSettingsRequest) -> dict[str, Any]:
    """Tell Pilot the conversation is over so it can compact memory."""
    try:
        settings = ClientSettings.from_payload(req.settings)
        if not settings.session_id:
            return {"ok": False, "error": "session id is required"}
        return await end_session(settings)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@app.post("/api/executor/active-plans")
async def executor_active_plans(req: ClientSettingsRequest) -> dict[str, Any]:
    try:
        return await list_active_plans(ClientSettings.from_payload(req.settings))
    except ExecutorQueryError as exc:
        return {
            "available": False,
            "count": 0,
            "plans": [],
            "reason": exc.reason,
            "endpoint": exc.endpoint,
            "error": exc.detail,
        }
    except Exception as exc:
        return {"available": False, "count": 0, "plans": [], "reason": "unknown", "error": str(exc)}



@app.websocket("/ws/task")
async def task_ws(ws: WebSocket) -> None:
    await ws.accept()
    try:
        payload = await ws.receive_json()
        settings = ClientSettings.from_payload(payload.get("settings"))
        text = (payload.get("text") or "").strip()
        attachments = payload.get("attachments") or []
        steer = payload_steer(payload)
        expected_turn_id = payload_expected_turn_id(payload)
        if not text and not attachments:
            await send_error(ws, "empty task")
            return
        await ws.send_json({"type": "accepted", "sessionId": settings.session_id})
        await relay_events(ws, submit_text(
            settings,
            text,
            attachments,
            steer=steer,
            expected_turn_id=expected_turn_id,
        ))
        await ws.send_json({"type": "done"})
    except WebSocketDisconnect:
        return
    except Exception as exc:
        await send_error(ws, exc)


@app.websocket("/ws/abort")
async def abort_ws(ws: WebSocket) -> None:
    await ws.accept()
    try:
        payload = await ws.receive_json()
        settings = ClientSettings.from_payload(payload.get("settings"))
        await ws.send_json({"type": "accepted", "sessionId": settings.session_id})
        await relay_events(ws, abort_turn(settings))
        await ws.send_json({"type": "done"})
    except WebSocketDisconnect:
        return
    except Exception as exc:
        await send_error(ws, exc)
