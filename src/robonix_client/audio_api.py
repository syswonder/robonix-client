"""Audio routing, reverse-audio bridge, hands-free, voiceprint, and voice WebSocket routes."""

from __future__ import annotations

import asyncio
import logging
import time
from contextlib import suppress
from typing import Any

import grpc
from fastapi import APIRouter, Query, WebSocket, WebSocketDisconnect
from pydantic import BaseModel

from . import audio_server_control
from .api_common import (
    ClientSettingsRequest,
    payload_expected_turn_id,
    payload_steer,
    send_error,
)
from .audio_reverse_bridge import AudioReverseBridge, ReverseAudioBusy
from .audio_transport import (
    capture_warning,
    delete_voiceprint_user,
    discover_audio_bridge,
    enroll_voiceprint,
    get_handsfree_status,
    list_audio_devices,
    list_audio_providers,
    list_voiceprints,
    pcm16_stats,
    peak_dbfs,
    play_tts_test,
    record_pcm,
    select_audio_device,
    set_handsfree_enabled,
    watch_handsfree_events,
)
from .pilot_transport import finish_voice_capture, start_voice_session, voice_finish_supported
from .transport import ClientSettings, _TtlCache
from .websocket_stream import relay_events

log = logging.getLogger(__name__)
router = APIRouter()

_reverse_audio: AudioReverseBridge | None = None
# Provider id behind `_reverse_audio`, so the UI can offer to take it back.
_reverse_provider = ""
_reverse_audio_lock = asyncio.Lock()
# One websockets.connect can spend 3 s in open_timeout and the relay waits 1 s
# before retrying, so the UI waits for more than one retry cycle.
REVERSE_AUDIO_CONNECT_WAIT_SECONDS = 10.0
REVERSE_AUDIO_POLL_SECONDS = 0.1

class AudioServerStartRequest(BaseModel):
    host: str = audio_server_control.DEFAULT_BRIDGE_BIND_HOST
    port: int = audio_server_control.DEFAULT_BRIDGE_PORT
    uiHost: str = audio_server_control.DEFAULT_UI_HOST


class EnrollRequest(BaseModel):
    settings: dict[str, Any] = {}
    userId: str
    userName: str = ""
    seconds: float = 6.0


class VoiceprintDeleteRequest(BaseModel):
    settings: dict[str, Any] = {}
    userId: str


class AudioPlayTestRequest(BaseModel):
    settings: dict[str, Any] = {}
    text: str = "Robonix speaker test"


class AudioMicTestRequest(BaseModel):
    settings: dict[str, Any] = {}
    seconds: float = 1.0


class AudioReverseConnectRequest(BaseModel):
    settings: dict[str, Any] = {}
    providerId: str
    takeOver: bool = False


class HandsfreeSetRequest(BaseModel):
    settings: dict[str, Any] = {}
    enabled: bool


class AudioProviderDevicesRequest(BaseModel):
    settings: dict[str, Any] = {}
    providerId: str


class AudioRouteApplyRequest(BaseModel):
    settings: dict[str, Any] = {}
    providerId: str | None = None
    inputId: str | None = None
    outputId: str | None = None


@router.post("/api/voice/finish-supported")
async def voice_finish_supported_route(req: ClientSettingsRequest) -> dict[str, Any]:
    """Whether the connected liaison can accept a manual finish-capture request.

    Older liaisons never registered this capability, so callers should treat
    a False result as "not upgraded yet" and hide the finish-capture control,
    not as an error.
    """
    try:
        settings = ClientSettings.from_payload(req.settings)
        return {"supported": await voice_finish_supported(settings)}
    except Exception:
        return {"supported": False}


@router.post("/api/handsfree/set")
async def handsfree_set(req: HandsfreeSetRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        bridge = await _connect_selected_reverse_audio(settings) if req.enabled else None
        response = await set_handsfree_enabled(settings, req.enabled)
        if bridge is not None:
            response["audioBridge"] = bridge
        return response
    except ReverseAudioBusy as exc:
        return {
            "available": False, "ok": False, "enabled": False, "state": "unavailable",
            "busy": True, "providerId": exc.provider_id, "error": str(exc),
        }
    except Exception as exc:
        return {"available": False, "ok": False, "enabled": False, "state": "unavailable", "error": str(exc)}


@router.post("/api/handsfree/status")
async def handsfree_status(req: ClientSettingsRequest) -> dict[str, Any]:
    try:
        return await get_handsfree_status(ClientSettings.from_payload(req.settings))
    except Exception as exc:
        return {"available": False, "enabled": False, "state": "unavailable", "error": str(exc)}


@router.post("/api/audio-route/providers")
async def audio_route_providers(req: ClientSettingsRequest) -> dict[str, Any]:
    try:
        return await list_audio_providers(ClientSettings.from_payload(req.settings))
    except Exception as exc:
        return {"micProviders": [], "speakerProviders": [], "error": str(exc)}


# The audio page asks for each provider's devices in a burst; the provider
# list behind that answer only changes when a provider registers.
_bridge_ids_cache = _TtlCache(2.0)


async def _bridge_provider_ids(settings: ClientSettings) -> set[str]:
    async def fetch() -> set[str]:
        providers = await list_audio_providers(settings)
        return {
            str(provider.get("id") or "")
            for provider in providers.get("bridgeProviders", [])
            if isinstance(provider, dict)
        }

    return await _bridge_ids_cache.get_or_fetch(settings.atlas_endpoint, fetch)


async def _provider_devices(settings: ClientSettings, provider_id: str) -> dict[str, Any]:
    """List devices for one provider.

    A reverse bridge is answered from this machine's own audio server: asking
    the bridge would return whichever client holds it, not necessarily us.
    """
    if provider_id in await _bridge_provider_ids(settings):
        return await audio_server_control.local_devices(provider_id)
    return await list_audio_devices(settings, provider_id)


async def _active_device(
    settings: ClientSettings, provider_id: str, kind: str
) -> dict[str, str] | None:
    """The device a provider is using right now, or None when it cannot say.

    `list_devices` is an optional contract, so a provider without it, or one
    that is unreachable, yields None rather than failing the test around it.
    An empty current id means the provider is on the OS default.
    """
    if not provider_id:
        return None
    try:
        listing = await _provider_devices(settings, provider_id)
    except Exception:
        return None
    current = str(listing.get("currentInputId" if kind == "input" else "currentOutputId") or "")
    name = next(
        (str(d.get("name") or current) for d in listing.get("devices", []) if str(d.get("id")) == current),
        current,
    )
    return {"id": current, "name": name or "OS default"}


async def _speaker_test_device(settings: ClientSettings) -> dict[str, str] | None:
    """The device the speaker test played on, as far as this client can tell.

    A bridge plays on whichever client holds it. Report this machine's device
    only when that is us; otherwise this machine's device would be a wrong answer.
    """
    provider_id = settings.speaker_node_id
    if provider_id and provider_id in await _bridge_provider_ids(settings):
        if _reverse_audio is None or _reverse_provider != provider_id or not _reverse_audio.status().get("connected"):
            return None
    return await _active_device(settings, provider_id, "output")


@router.post("/api/audio-route/devices")
async def audio_route_devices(req: AudioProviderDevicesRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        if req.providerId not in await _bridge_provider_ids(settings):
            result = await list_audio_devices(settings, req.providerId)
            return {**result, "isBridge": False}

        result = {"providerId": req.providerId, "devices": [], "isBridge": True}
        try:
            result.update(await audio_server_control.local_devices(req.providerId))
        except Exception as exc:
            result["deviceError"] = str(exc)

        try:
            bridge = await discover_audio_bridge(settings, req.providerId)
            result["bridgeConnected"] = bridge["connected"]
            result["bridgeDetail"] = bridge["detail"]
            result["mine"] = _reverse_audio is not None and _reverse_audio.holds(bridge["endpoint"])
        except Exception as exc:
            result["bridgeError"] = str(exc)
        return result
    except Exception as exc:
        return {"providerId": req.providerId, "devices": [], "error": str(exc)}


@router.post("/api/audio-route/apply")
async def audio_route_apply(req: AudioRouteApplyRequest) -> dict[str, Any]:
    """Select the chosen devices without taking the audio bridge.

    A bridge route changes this machine's device server only; whether the robot
    uses it depends on this client holding the bridge.
    """
    try:
        settings = ClientSettings.from_payload(req.settings)
        bridge_ids = await _bridge_provider_ids(settings)
        if req.providerId:
            routes = [
                (req.providerId, kind, device_id)
                for kind, device_id in (("input", req.inputId), ("output", req.outputId))
                if device_id is not None
            ]
        else:
            routes = [
                (node_id, kind, device_id)
                for node_id, kind, device_id in (
                    (settings.mic_node_id, "input", settings.mic_device_id),
                    (settings.speaker_node_id, "output", settings.speaker_device_id),
                )
                if node_id and device_id
            ]

        selected = []
        for node_id, kind, device_id in routes:
            if node_id in bridge_ids:
                await audio_server_control.select_local_device(kind, device_id)
                selected.append({"ok": True, "providerId": node_id, "kind": kind, "deviceId": device_id})
            else:
                selected.append(await select_audio_device(settings, node_id, kind, device_id))
        return {"ok": True, "selected": selected}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.post("/api/audio-server/start")
async def audio_server_start(req: AudioServerStartRequest) -> dict[str, Any]:
    return audio_server_control.start(req.host, req.port, req.uiHost)


@router.post("/api/audio-server/stop")
async def audio_server_stop() -> dict[str, Any]:
    return audio_server_control.stop()


@router.get("/api/audio-server/status")
async def audio_server_status() -> dict[str, Any]:
    return audio_server_control.status()


@router.post("/api/audio-reverse/connect")
async def audio_reverse_connect(req: AudioReverseConnectRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        bridge = await _connect_reverse_audio(settings, req.providerId, take_over=req.takeOver)
        return {"ok": True, **bridge}
    except ReverseAudioBusy as exc:
        return {"ok": False, "busy": True, "providerId": exc.provider_id, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.get("/api/audio-reverse/status")
async def audio_reverse_status() -> dict[str, Any]:
    if _reverse_audio is None:
        return {"connected": False, "target": "", "lastError": "", "takenOver": False, "providerId": ""}
    return {**_reverse_audio.status(), "providerId": _reverse_provider}


async def _connect_reverse_audio(
    settings: ClientSettings, provider_id: str, *, take_over: bool = False
) -> dict[str, Any]:
    """Discover and connect one selected reverse-audio provider via Atlas."""
    global _reverse_audio, _reverse_provider
    async with _reverse_audio_lock:
        bridge = await discover_audio_bridge(settings, provider_id)
        endpoint = bridge["endpoint"]
        relay = _reverse_audio
        if relay is not None and relay.holds(endpoint):
            status = relay.status()
            if status["connected"]:
                return {**bridge, **status, "fresh": False}
        if bridge["connected"] and not take_over:
            if relay is not None and relay.status()["target"] == endpoint:
                # A relay that is still retrying in the background would take
                # the slot without asking; stop it until the user decides.
                relay.disconnect()
            raise ReverseAudioBusy(provider_id)
        if relay is None:
            relay = AudioReverseBridge(endpoint, audio_server_control.local_port())
            _reverse_audio = relay
        else:
            relay.local_port = audio_server_control.local_port()
        relay.connect(endpoint)
        _reverse_provider = provider_id

        try:
            for _ in range(
                int(REVERSE_AUDIO_CONNECT_WAIT_SECONDS / REVERSE_AUDIO_POLL_SECONDS)
            ):
                status = relay.status()
                if status["takenOver"]:
                    raise ReverseAudioBusy(provider_id)
                if status["connected"] and relay.holds(endpoint):
                    await _restore_saved_devices(settings, provider_id)
                    status = relay.status()
                    if status["connected"]:
                        return {**bridge, **status, "fresh": True}
                    if status["takenOver"]:
                        raise ReverseAudioBusy(provider_id)
                    break
                await asyncio.sleep(REVERSE_AUDIO_POLL_SECONDS)
        except asyncio.CancelledError:
            relay.disconnect()
            raise

        status = relay.status()
        relay.disconnect()
        raise RuntimeError(
            f"audio bridge did not connect to {endpoint}: {status['lastError'] or 'timeout'}"
        )


async def _restore_saved_devices(settings: ClientSettings, provider_id: str) -> None:
    """Re-apply the saved device choice after a new connection.

    The device server keeps its selection in memory, so after it restarts it
    is back on the OS default; the saved choice is put back on this machine's
    server, the same path audio_route_apply uses for a bridge.
    """
    for node_id, kind, device_id in (
        (settings.mic_node_id, "input", settings.mic_device_id),
        (settings.speaker_node_id, "output", settings.speaker_device_id),
    ):
        if node_id != provider_id or not device_id:
            continue
        try:
            await audio_server_control.select_local_device(kind, device_id)
        except Exception as exc:  # noqa: BLE001
            # The relay still works on the OS default; the device list shows what is in use.
            log.warning("could not restore saved %s device %s: %s", kind, device_id, exc)


async def _connect_selected_reverse_audio(settings: ClientSettings) -> dict[str, Any] | None:
    """Connect only when the current audio route selects an Atlas bridge.

    Device selection remains provider-agnostic: a robot USB driver needs no
    client-side connection, while a reverse bridge is discovered from its
    declared capability rather than a provider name or fixed port.
    """
    selected = [
        provider_id
        for provider_id in (settings.mic_node_id, settings.speaker_node_id)
        if provider_id
    ]
    if not selected:
        return None
    providers = await list_audio_providers(settings)
    bridge_ids = {
        str(provider.get("id") or "")
        for provider in providers.get("bridgeProviders", [])
        if isinstance(provider, dict)
    }
    for provider_id in selected:
        if provider_id in bridge_ids:
            return await _connect_reverse_audio(settings, provider_id)
    return None


@router.get("/api/audio-server/health")
async def audio_server_health(
    host: str = Query(audio_server_control.DEFAULT_BRIDGE_HOST),
    port: int = Query(audio_server_control.DEFAULT_BRIDGE_PORT),
) -> dict[str, Any]:
    return await audio_server_control.health(host, port)


@router.post("/api/voiceprint/enroll")
async def voiceprint_enroll(req: EnrollRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        return await enroll_voiceprint(settings, req.userId, req.userName, req.seconds)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.post("/api/voiceprint/users")
async def voiceprint_users(req: ClientSettingsRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        return await list_voiceprints(settings)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.post("/api/voiceprint/delete")
async def voiceprint_delete(req: VoiceprintDeleteRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        return await delete_voiceprint_user(settings, req.userId)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.post("/api/audio/play-test")
async def audio_play_test(req: AudioPlayTestRequest) -> dict[str, Any]:
    try:
        settings = ClientSettings.from_payload(req.settings)
        result = await play_tts_test(settings, req.text)
    except Exception as exc:
        return {"ok": False, "error": str(exc)}

    try:
        result["device"] = await _speaker_test_device(settings)
    except Exception:
        result["device"] = None
    return result


@router.post("/api/audio/mic-test")
async def audio_mic_test(req: AudioMicTestRequest) -> dict[str, Any]:
    """Verify the selected Robonix microphone path with a short PCM capture."""
    try:
        settings = ClientSettings.from_payload(req.settings)
        handsfree = await get_handsfree_status(settings)
        if (
            handsfree.get("enabled")
            and handsfree.get("micProviderId") == settings.mic_node_id
        ):
            return {
                "ok": False,
                "error": "Hands-free is listening on this microphone. Turn it off before running an exclusive microphone test.",
            }
        try:
            await _connect_selected_reverse_audio(settings)
        except ReverseAudioBusy as exc:
            return {"ok": False, "busy": True, "providerId": exc.provider_id, "error": str(exc)}
        seconds = min(3.0, max(0.5, float(req.seconds)))
        started = time.monotonic()
        pcm = await record_pcm(settings, seconds)
        capture_ms = round((time.monotonic() - started) * 1000.0)
        stats = pcm16_stats(pcm)
        return {
            "ok": True,
            "bytes": len(pcm),
            "seconds": seconds,
            "rms": round(float(stats["rms"]), 4),
            "peak": stats["peak"],
            "peakDbfs": peak_dbfs(int(stats["peak"])),
            "nonzeroRatio": round(float(stats["nonzeroRatio"]), 6),
            "captureMs": capture_ms,
            "providerId": settings.mic_node_id or "auto",
            "warning": capture_warning(stats),
            "device": await _active_device(settings, settings.mic_node_id, "input"),
        }
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


@router.websocket("/ws/voice")
async def voice_ws(ws: WebSocket) -> None:
    await ws.accept()
    try:
        payload = await ws.receive_json()
        settings = ClientSettings.from_payload(payload.get("settings"))
        steer = payload_steer(payload)
        expected_turn_id = payload_expected_turn_id(payload)
        try:
            await _connect_selected_reverse_audio(settings)
        except ReverseAudioBusy as exc:
            await ws.send_json(
                {"type": "bridge_busy", "providerId": exc.provider_id, "message": str(exc)}
            )
            return
        await ws.send_json({"type": "accepted", "sessionId": settings.session_id})

        async def relay_voice() -> None:
            async for item in start_voice_session(
                settings,
                steer=steer,
                expected_turn_id=expected_turn_id,
            ):
                await ws.send_json(item)

        async def wait_for_stop() -> None:
            while True:
                control = await ws.receive_json()
                control_type = control.get("type")
                if control_type == "stop":
                    return
                if control_type == "finish":
                    # Ask Liaison to stop capturing and submit whatever it has
                    # already recognized, instead of discarding the turn. The
                    # relay task keeps running -- Liaison flushes a normal
                    # asr_final/session_done sequence down the same stream.
                    try:
                        result = await finish_voice_capture(settings)
                        await ws.send_json({"type": "finish_requested", **result})
                    except grpc.aio.AioRpcError as exc:
                        await ws.send_json(
                            {
                                "type": "finish_requested",
                                "ok": False,
                                "detail": f"gRPC {exc.code().name}: {exc.details()}",
                            }
                        )
                    except Exception as exc:
                        await ws.send_json({"type": "finish_requested", "ok": False, "detail": str(exc)})

        relay_task = asyncio.create_task(relay_voice())
        stop_task = asyncio.create_task(wait_for_stop())
        try:
            done, _ = await asyncio.wait(
                {relay_task, stop_task},
                return_when=asyncio.FIRST_COMPLETED,
            )
            if stop_task in done:
                relay_task.cancel()
                with suppress(asyncio.CancelledError):
                    await relay_task
                await ws.send_json({"type": "status", "message": "voice session stopped"})
            else:
                stop_task.cancel()
                with suppress(asyncio.CancelledError):
                    await stop_task
                await relay_task
        finally:
            relay_task.cancel()
            stop_task.cancel()
            await asyncio.gather(relay_task, stop_task, return_exceptions=True)
        await ws.send_json({"type": "done"})
    except WebSocketDisconnect:
        return
    except grpc.aio.AioRpcError as exc:
        await send_error(ws, f"gRPC {exc.code().name}: {exc.details()}")
    except Exception as exc:
        await send_error(ws, str(exc))


@router.websocket("/ws/handsfree-events")
async def handsfree_events_ws(ws: WebSocket) -> None:
    """Relay Liaison's persistent robot-local hands-free VoiceEvent stream."""
    await ws.accept()
    try:
        payload = await ws.receive_json()
        settings = ClientSettings.from_payload(payload.get("settings"))
        # Hands-free may already be on at the robot after this client restarts; without
        # the bridge the wake word hears nothing. A free slot is taken; a held one is left
        # alone, since taking it needs the user's consent.
        try:
            await _connect_selected_reverse_audio(settings)
        except ReverseAudioBusy as exc:
            await ws.send_json({"type": "bridge_busy", "providerId": exc.provider_id, "message": str(exc)})
        except Exception as exc:  # noqa: BLE001
            log.warning("audio bridge auto-connect failed: %s", exc)
        await ws.send_json({"type": "accepted", "sessionId": settings.session_id})
        await relay_events(ws, watch_handsfree_events(settings))
    except WebSocketDisconnect:
        return
    except grpc.aio.AioRpcError as exc:
        await send_error(ws, f"gRPC {exc.code().name}: {exc.details()}")
    except Exception as exc:
        await send_error(ws, str(exc))


def stop_reverse_bridge() -> None:
    """Stop any active reverse-audio relay owned by the audio API."""
    global _reverse_audio, _reverse_provider
    try:
        if _reverse_audio is not None:
            _reverse_audio.stop()
    finally:
        _reverse_audio = None
        _reverse_provider = ""
