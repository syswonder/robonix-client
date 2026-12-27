"""Audio routing, hands-free bridge, voiceprint, and test capture transport."""

from __future__ import annotations

import asyncio
import json
import math
import struct
import time
from contextlib import AsyncExitStack, suppress
from typing import Any, AsyncIterator

import grpc
from google.protobuf.empty_pb2 import Empty

from .proto_codecs import (
    CONTRACT_AUDIO_BRIDGE_INFO,
    CONTRACT_AUDIO_LIST_DEVICES,
    CONTRACT_AUDIO_SELECT_DEVICE,
    CONTRACT_HANDSFREE_EVENTS,
    CONTRACT_HANDSFREE_SET_ENABLED,
    CONTRACT_HANDSFREE_STATUS,
    CONTRACT_MIC,
    CONTRACT_SPEAKER,
    CONTRACT_TTS,
    CONTRACT_TTS_STREAM,
    CONTRACT_VOICEPRINT_DELETE,
    CONTRACT_VOICEPRINT_ENROLL,
    CONTRACT_VOICEPRINT_LIST,
    TTS_STREAM_PATH,
    VOICEPRINT_DELETE_PATH,
    VOICEPRINT_LIST_PATH,
    decode_handsfree_event,
    voice_event_to_dict,
)

import audio_pb2  # type: ignore  # noqa: E402
import liaison_pb2  # type: ignore  # noqa: E402
import tts_pb2  # type: ignore  # noqa: E402
import voiceprint_pb2  # type: ignore  # noqa: E402

async def list_audio_providers(settings: transport.ClientSettings) -> dict[str, list[dict[str, str]]]:
    async def providers_for(contract_id: str) -> list[dict[str, str]]:
        providers = await transport.query_atlas(
            settings.atlas_endpoint,
            contract_id=contract_id,
            transport=1,
        )
        seen: set[str] = set()
        result: list[dict[str, str]] = []
        for provider in providers:
            provider_id = str(getattr(provider, "id", ""))
            if not provider_id or provider_id in seen:
                continue
            if not any(
                capability.contract_id == contract_id and capability.transport == 1
                for capability in provider.capabilities
            ):
                continue
            seen.add(provider_id)
            result.append(
                {
                    "id": provider_id,
                    "namespace": str(getattr(provider, "namespace", "")),
                    "description": str(getattr(provider, "description", "")),
                }
            )
        return result

    return {
        "micProviders": await providers_for(CONTRACT_MIC),
        "speakerProviders": await providers_for(CONTRACT_SPEAKER),
        "bridgeProviders": await providers_for(CONTRACT_AUDIO_BRIDGE_INFO),
    }


async def list_audio_devices(settings: transport.ClientSettings, provider_id: str) -> dict[str, Any]:
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_AUDIO_LIST_DEVICES, provider_id=provider_id) as endpoint:
        response = await transport._unary_unary(
            endpoint,
            "/robonix.contracts.RobonixPrimitiveAudioListDevices/ListAudioDevices",
            audio_pb2.ListAudioDevices_Request(),
            audio_pb2.ListAudioDevices_Response,
        )
        return {
            "providerId": provider_id,
            "devices": [
                {
                    "id": device.id,
                    "name": device.name,
                    "kind": device.kind,
                    "isDefault": bool(device.is_default),
                    "channels": int(device.channels),
                    "note": device.note,
                }
                for device in response.devices
            ],
            "currentInputId": response.current_input_id,
            "currentOutputId": response.current_output_id,
        }


async def discover_audio_bridge(settings: transport.ClientSettings, provider_id: str) -> dict[str, Any]:
    """Discover a reverse-audio endpoint through Atlas, never by port guesswork."""
    if not provider_id:
        raise transport.RobonixApiError("audio bridge provider is required")
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_AUDIO_BRIDGE_INFO, provider_id=provider_id) as endpoint:
        response = await transport._unary_unary(
            endpoint,
            "/robonix.contracts.RobonixPrimitiveAudioBridgeInfo/GetAudioBridgeInfo",
            audio_pb2.GetAudioBridgeInfo_Request(),
            audio_pb2.GetAudioBridgeInfo_Response,
        )
        if not response.reverse or not response.endpoint:
            raise transport.RobonixApiError(response.detail or f"{provider_id} is not a reverse audio bridge")
        return {
            "providerId": provider_id,
            "endpoint": transport.rewrite_remote_websocket_endpoint(
                response.endpoint, settings.atlas_endpoint
            ),
            "connected": bool(response.connected),
            "detail": response.detail,
        }


async def select_audio_device(
    settings: transport.ClientSettings,
    provider_id: str,
    kind: str,
    device_id: str,
) -> dict[str, Any]:
    if kind not in {"input", "output"}:
        raise transport.RobonixApiError(f"unsupported audio device kind: {kind}")
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_AUDIO_SELECT_DEVICE, provider_id=provider_id) as endpoint:
        response = await transport._unary_unary(
            endpoint,
            "/robonix.contracts.RobonixPrimitiveAudioSelectDevice/SelectAudioDevice",
            audio_pb2.SelectAudioDevice_Request(kind=kind, id=device_id),
            audio_pb2.SelectAudioDevice_Response,
        )
        if not response.ok:
            raise transport.RobonixApiError(response.error or f"{provider_id} rejected {kind} device")
        return {"ok": True, "providerId": provider_id, "kind": kind, "deviceId": device_id}


async def get_handsfree_status(settings: transport.ClientSettings) -> dict[str, Any]:
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_HANDSFREE_STATUS) as endpoint:
        response = await transport._unary_unary(
            endpoint,
            "/robonix.contracts.RobonixSystemLiaisonHandsfreeStatus/GetHandsfreeStatus",
            liaison_pb2.GetHandsfreeStatus_Request(session_token=settings.auth_session_token),
            liaison_pb2.GetHandsfreeStatus_Response,
        )
        return {
            "available": True,
            "enabled": bool(response.enabled),
            "state": response.state,
            "keyword": response.keyword,
            "lastWakeMs": int(response.last_wake_ms),
            "lastTranscript": response.last_transcript,
            "lastError": response.last_error,
            "micProviderId": response.mic_provider_id,
            "speakerProviderId": response.speaker_provider_id,
        }


async def set_handsfree_enabled(settings: transport.ClientSettings, enabled: bool) -> dict[str, Any]:
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_HANDSFREE_SET_ENABLED) as endpoint:
        response = await transport._unary_unary(
            endpoint,
            "/robonix.contracts.RobonixSystemLiaisonHandsfreeSetEnabled/SetHandsfree",
            liaison_pb2.SetHandsfree_Request(
                enabled=enabled,
                mic_provider_id=settings.mic_node_id,
                speaker_provider_id=settings.speaker_node_id,
                session_token=settings.auth_session_token,
            ),
            liaison_pb2.SetHandsfree_Response,
        )
        return {
            "available": True,
            "ok": bool(response.ok),
            "enabled": bool(response.enabled),
            "state": response.state,
            "detail": response.detail,
        }


async def watch_handsfree_events(settings: transport.ClientSettings) -> AsyncIterator[dict[str, Any]]:
    """Forward the robot-local hands-free turn as the standard VoiceEvent stream."""
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_HANDSFREE_EVENTS) as endpoint:
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonHandsfreeEvents/WatchHandsfreeEvents",
                request_serializer=liaison_pb2.WatchHandsfreeEvents_Request.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            async for raw in call(
                liaison_pb2.WatchHandsfreeEvents_Request(session_token=settings.auth_session_token)
            ):
                yield {
                    "type": "voice_event",
                    "event": voice_event_to_dict(decode_handsfree_event(raw)),
                }

async def enroll_voiceprint(
    settings: transport.ClientSettings,
    user_id: str,
    user_name: str = "",
    seconds: float = 6.0,
) -> dict[str, Any]:
    clean_user_id = normalize_voiceprint_user_id(user_id)
    if not clean_user_id:
        raise transport.RobonixApiError("voiceprint user id is required")
    capture_seconds = max(1.0, float(seconds or 6.0))
    pcm = await record_pcm(settings, capture_seconds)
    if len(pcm) < 16000 * 2:
        raise transport.RobonixApiError(f"recorded only {len(pcm)} bytes; need at least about 1 second")

    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_VOICEPRINT_ENROLL, settings.voiceprint_node_id) as endpoint:
        req = voiceprint_pb2.Enroll_Request(
            user_id=clean_user_id,
            user_name=user_name or clean_user_id,
            audio_data=pcm,
            encoding="pcm_s16le",
            sample_rate_hz=16000,
        )
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_unary(
                "/robonix.contracts.RobonixServiceVoiceprintEnroll/Enroll",
                request_serializer=voiceprint_pb2.Enroll_Request.SerializeToString,
                response_deserializer=voiceprint_pb2.Enroll_Response.FromString,
            )
            resp = await call(req, timeout=max(10.0, capture_seconds + 10.0))
        if not resp.success:
            error = resp.error or "voiceprint enroll failed"
            if is_already_enrolled_error(error):
                return {
                    "ok": True,
                    "alreadyEnrolled": True,
                    "userId": clean_user_id,
                    "userName": user_name or clean_user_id,
                    "bytes": len(pcm),
                    "seconds": capture_seconds,
                    "message": error,
                }
            raise transport.RobonixApiError(error)
        return {
            "ok": True,
            "alreadyEnrolled": False,
            "userId": clean_user_id,
            "userName": user_name or clean_user_id,
            "bytes": len(pcm),
            "seconds": capture_seconds,
        }


async def list_voiceprints(settings: transport.ClientSettings) -> dict[str, Any]:
    """Read the enrolled-speaker catalog.

    On load the service keeps only records whose `model` is "campplus_zh" and
    drops the rest, including records with no `model` written by an earlier
    voiceprint model. An empty catalog while the contract is online therefore
    means those users must be re-enrolled, which is what the settings page
    surfaces.
    """
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_VOICEPRINT_LIST, settings.voiceprint_node_id) as endpoint:
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_unary(
                VOICEPRINT_LIST_PATH,
                request_serializer=voiceprint_pb2.ListEnrolled_Request.SerializeToString,
                response_deserializer=voiceprint_pb2.ListEnrolled_Response.FromString,
            )
            resp = await call(voiceprint_pb2.ListEnrolled_Request(), timeout=5.0)
        users: list[dict[str, Any]] = []
        try:
            users = json.loads(resp.users_json or "[]")
        except json.JSONDecodeError:
            users = []
        return {
            "ok": not resp.error,
            "count": int(resp.count),
            "users": users,
            "error": resp.error,
        }


async def delete_voiceprint_user(settings: transport.ClientSettings, user_id: str) -> dict[str, Any]:
    """Remove one enrolled speaker. Idempotent: absent ids still succeed."""
    clean_user_id = normalize_voiceprint_user_id(user_id)
    if not clean_user_id:
        raise transport.RobonixApiError("voiceprint user id is required")
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_VOICEPRINT_DELETE, settings.voiceprint_node_id) as endpoint:
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_unary(
                VOICEPRINT_DELETE_PATH,
                request_serializer=voiceprint_pb2.DeleteEnrolled_Request.SerializeToString,
                response_deserializer=voiceprint_pb2.DeleteEnrolled_Response.FromString,
            )
            resp = await call(
                voiceprint_pb2.DeleteEnrolled_Request(user_id=clean_user_id),
                timeout=5.0,
            )
        if not resp.success:
            raise transport.RobonixApiError(resp.error or "voiceprint delete failed")
        return {"ok": True, "userId": clean_user_id}


async def record_pcm(settings: transport.ClientSettings, seconds: float) -> bytes:
    async with transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_MIC, settings.mic_node_id) as endpoint:
        deadline = time.monotonic() + seconds
        chunks: list[bytes] = []
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixPrimitiveAudioMic/Mic",
                request_serializer=Empty.SerializeToString,
                response_deserializer=audio_pb2.AudioChunk.FromString,
            )
            stream = call(Empty(), timeout=max(5.0, seconds + 5.0))
            async for chunk in stream:
                chunks.append(bytes(chunk.data))
                if time.monotonic() >= deadline:
                    stream.cancel()
                    break
        pcm = b"".join(chunks)
        if not pcm:
            raise transport.RobonixApiError(
                "mic stream returned no audio. Ensure the robot-side mic primitive is pointed at a "
                "reachable audio device server host and that the server is serving ws://<client-host>:60000/mic."
            )
        stats = pcm16_stats(pcm)
        if stats["samples"] and stats["peak"] == 0:
            raise transport.RobonixApiError(
                "mic stream returned digital silence: every PCM sample was zero. "
                "Check the selected capture device, hardware mute, ALSA/PulseAudio routing, "
                "and provider device configuration before using ASR or voice enrollment."
            )
        return pcm


def pcm16_stats(pcm: bytes) -> dict[str, float | int]:
    """Return exact activity statistics for little-endian signed 16-bit PCM."""
    sample_bytes = pcm[: len(pcm) - (len(pcm) % 2)]
    count = 0
    nonzero = 0
    peak = 0
    sum_sq = 0.0
    for (sample,) in struct.iter_unpack("<h", sample_bytes):
        magnitude = abs(sample)
        peak = max(peak, magnitude)
        nonzero += int(sample != 0)
        sum_sq += float(sample) * float(sample)
        count += 1
    return {
        "samples": count,
        "peak": peak,
        "nonzeroSamples": nonzero,
        "nonzeroRatio": nonzero / count if count else 0.0,
        "rms": math.sqrt(sum_sq / count) / 32768.0 if count else 0.0,
    }


NEAR_SILENCE_PEAK = 33  # about -60 dBFS: a live mic in a quiet room still exceeds this


def capture_warning(stats: dict[str, float | int]) -> str:
    """Name a capture that is not exactly silent but carries no usable signal."""
    if stats["samples"] and stats["peak"] < NEAR_SILENCE_PEAK:
        return "near_silence"
    return ""


def peak_dbfs(peak: int) -> float | None:
    """Peak level of a 16-bit capture in dBFS, or None for exact silence."""
    return round(20.0 * math.log10(peak / 32768.0), 1) if peak > 0 else None


async def _stream_tts_to_speaker(
    tts_endpoint: str,
    speaker_endpoint: str,
    request: Any,
    stats: dict[str, Any],
) -> None:
    """Pipe server-streamed TTS chunks straight into the speaker stream.

    Playback starts on the first chunk instead of after the whole utterance is
    synthesized; the queue keeps at most 32 chunks in flight so a slow speaker
    throttles the TTS stream rather than growing memory. `stats` is filled as
    chunks arrive, so a caller that catches an error can still tell whether
    any audio reached the speaker.
    """
    queue: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=32)
    stats.update({"bytes": 0, "encoding": "", "sampleRateHz": 0})

    async def produce() -> None:
        cancelled = False
        try:
            async with transport.stream_channel(tts_endpoint) as channel:
                call = channel.unary_stream(
                    TTS_STREAM_PATH,
                    request_serializer=tts_pb2.SynthesizeStream_Request.SerializeToString,
                    response_deserializer=tts_pb2.SynthesizeAudioChunk.FromString,
                )
                async for chunk in call(request, timeout=30.0):
                    # `chunk` is an audio.AudioChunk message; the PCM is in `.data`.
                    data = bytes(chunk.chunk.data)
                    if not data:
                        continue
                    stats["encoding"] = stats["encoding"] or chunk.encoding
                    stats["sampleRateHz"] = stats["sampleRateHz"] or int(chunk.sample_rate_hz)
                    stats["bytes"] += len(data)
                    await queue.put(data)
        except asyncio.CancelledError:
            cancelled = True
            raise
        finally:
            # Cancellation means the speaker side is gone: a blocking put on a
            # full queue would then never return.
            if not cancelled:
                await queue.put(None)

    async def chunks() -> AsyncIterator[Any]:
        seq = 0
        while True:
            data = await queue.get()
            if data is None:
                return
            sample_rate = stats["sampleRateHz"] or 16000
            yield audio_pb2.AudioChunk(
                timestamp_ns=time.time_ns(),
                data=data,
                sequence=seq,
                duration_s=len(data) / float(sample_rate * 2),
            )
            seq += 1

    producer = asyncio.create_task(produce())
    try:
        async with transport.stream_channel(speaker_endpoint) as channel:
            call = channel.stream_unary(
                "/robonix.contracts.RobonixPrimitiveAudioSpeaker/Speaker",
                request_serializer=audio_pb2.AudioChunk.SerializeToString,
                response_deserializer=Empty.FromString,
            )
            await call(chunks(), timeout=30.0)
    finally:
        if producer.done():
            error = producer.exception()
            if error is not None:
                raise error
        else:
            producer.cancel()
            with suppress(asyncio.CancelledError):
                await producer


async def play_tts_test(settings: transport.ClientSettings, text: str = "Robonix speaker test") -> dict[str, Any]:
    async with AsyncExitStack() as connections:
        phrase = (text or "Robonix speaker test").strip()
        speaker_endpoint = await connections.enter_async_context(transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_SPEAKER, settings.speaker_node_id))

        # tts_stream is optional: older deployments only advertise the unary
        # contract, so probe for it. A stream that fails or yields nothing before
        # any audio played falls back to unary; once audio played, a failure is
        # real and retrying would replay the phrase.
        try:
            stream_endpoint = await connections.enter_async_context(transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_TTS_STREAM, settings.tts_node_id))
        except Exception:
            stream_endpoint = ""
        if stream_endpoint:
            stream_req = tts_pb2.SynthesizeStream_Request(
                text=phrase,
                language=settings.language,
                voice="",
                speed=1.0,
            )
            stats: dict[str, Any] = {}
            try:
                await _stream_tts_to_speaker(stream_endpoint, speaker_endpoint, stream_req, stats)
            except grpc.aio.AioRpcError:
                if stats.get("bytes"):
                    raise
            if stats.get("bytes"):
                return {
                    "ok": True,
                    "text": phrase,
                    "bytes": stats["bytes"],
                    "encoding": stats["encoding"],
                    "sampleRateHz": stats["sampleRateHz"],
                    "ttsEndpoint": stream_endpoint,
                    "speakerEndpoint": speaker_endpoint,
                    "streamed": True,
                }

        tts_endpoint = await connections.enter_async_context(transport.capability_endpoint(settings.atlas_endpoint, CONTRACT_TTS, settings.tts_node_id))

        synth = tts_pb2.Synthesize_Request(
            text=phrase,
            language=settings.language,
            voice="",
            speed=1.0,
        )
        async with transport.stream_channel(tts_endpoint) as channel:
            call = channel.unary_unary(
                "/robonix.contracts.RobonixServiceSpeechTts/Synthesize",
                request_serializer=tts_pb2.Synthesize_Request.SerializeToString,
                response_deserializer=tts_pb2.Synthesize_Response.FromString,
            )
            resp = await call(synth, timeout=15.0)
        if resp.error:
            raise transport.RobonixApiError(resp.error)
        audio = bytes(resp.audio_data)
        if not audio:
            raise transport.RobonixApiError("TTS returned no audio")

        async def chunks() -> AsyncIterator[Any]:
            sample_rate = resp.sample_rate_hz or 16000
            frame_bytes = 2
            chunk_size = 32000
            for seq, start in enumerate(range(0, len(audio), chunk_size)):
                data = audio[start : start + chunk_size]
                yield audio_pb2.AudioChunk(
                    timestamp_ns=time.time_ns(),
                    data=data,
                    sequence=seq,
                    duration_s=len(data) / float(sample_rate * frame_bytes),
                )

        async with transport.stream_channel(speaker_endpoint) as channel:
            call = channel.stream_unary(
                "/robonix.contracts.RobonixPrimitiveAudioSpeaker/Speaker",
                request_serializer=audio_pb2.AudioChunk.SerializeToString,
                response_deserializer=Empty.FromString,
            )
            await call(chunks(), timeout=20.0)

        return {
            "ok": True,
            "text": phrase,
            "bytes": len(audio),
            "encoding": resp.encoding,
            "sampleRateHz": int(resp.sample_rate_hz),
            "ttsEndpoint": tts_endpoint,
            "speakerEndpoint": speaker_endpoint,
        }


def normalize_voiceprint_user_id(user_id: str) -> str:
    value = (user_id or "").strip()
    if value.startswith("voice:"):
        return value.split(":", 1)[1].strip()
    if value.startswith("local:"):
        return value.split(":", 1)[1].strip()
    return value


def is_already_enrolled_error(error: str) -> bool:
    lower = error.lower()
    return (
        "already enrolled" in lower
        or "already registered" in lower
        or "已注册" in error
        or "已经注册" in error
    )

from . import transport  # noqa: E402
