"""Core gRPC channel pooling, Atlas capability discovery, and client settings."""

from __future__ import annotations

import asyncio
import logging
import os
import sys
import time
import uuid
import weakref
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any, AsyncIterator
from urllib.parse import urlparse

import grpc

PROTO_DIR = Path(__file__).with_name("proto")
if str(PROTO_DIR) not in sys.path:
    sys.path.insert(0, str(PROTO_DIR))

import atlas_pb2  # type: ignore  # noqa: E402

CONSUMER_ID = f"robonix-client/gui/{os.getpid()}-{uuid.uuid4().hex[:12]}"
log = logging.getLogger(__name__)
DEFAULT_ATLAS = "127.0.0.1:50051"
DEFAULT_ATLAS_PORT = 50051
DEFAULT_LIAISON_PORT = 50081
GRPC_MAX_RECEIVE_BYTES = 32 * 1024 * 1024
GRPC_CHANNEL_OPTIONS = (
    ("grpc.enable_http_proxy", 0),
    ("grpc.max_receive_message_length", GRPC_MAX_RECEIVE_BYTES),
)

@dataclass(slots=True)
class ClientSettings:
    atlas_endpoint: str = DEFAULT_ATLAS
    liaison_endpoint: str = ""
    user_id: str = ""
    auth_session_token: str = ""
    session_id: str = ""
    record_seconds: int = 30
    language: str = ""
    mic_node_id: str = ""
    mic_device_id: str = ""
    asr_node_id: str = ""
    voiceprint_node_id: str = ""
    tts_node_id: str = ""
    speaker_node_id: str = ""
    speaker_device_id: str = ""
    model_id: str = ""
    reasoning_effort: str = ""
    temperature: float | None = None
    max_tokens: int | None = None

    @classmethod
    def from_payload(cls, payload: dict[str, Any] | None) -> "ClientSettings":
        payload = payload or {}
        atlas_endpoint = payload.get("atlasEndpoint") or ""
        if not atlas_endpoint and payload.get("robotHost"):
            atlas_port = payload.get("atlasPort") or DEFAULT_ATLAS_PORT
            atlas_endpoint = f"{payload.get('robotHost')}:{atlas_port}"
        return cls(
            atlas_endpoint=normalize_grpc_target(atlas_endpoint or DEFAULT_ATLAS),
            liaison_endpoint=normalize_grpc_target(payload.get("liaisonEndpoint") or ""),
            user_id=(payload.get("userId") or "").strip(),
            auth_session_token=(payload.get("authSessionToken") or "").strip(),
            session_id=(payload.get("sessionId") or "").strip(),
            record_seconds=max(0, int(payload.get("recordSeconds") or 30)),
            language=(payload.get("language") or "").strip(),
            mic_node_id=(payload.get("micNodeId") or "").strip(),
            mic_device_id=(payload.get("micDeviceId") or "").strip(),
            asr_node_id=(payload.get("asrNodeId") or "").strip(),
            voiceprint_node_id=(payload.get("voiceprintNodeId") or "").strip(),
            tts_node_id=(payload.get("ttsNodeId") or "").strip(),
            speaker_node_id=(payload.get("speakerNodeId") or "").strip(),
            speaker_device_id=(payload.get("speakerDeviceId") or "").strip(),
            model_id=(payload.get("modelId") or "").strip(),
            reasoning_effort=(payload.get("reasoningEffort") or "").strip().lower(),
            temperature=_parse_optional_float(payload.get("temperature"), 0.0, 2.0),
            max_tokens=_parse_optional_int(payload.get("maxTokens"), 256, 131_072),
        )


def _parse_optional_float(raw: Any, lo: float, hi: float) -> float | None:
    if raw is None or raw == "":
        return None
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if lo <= val <= hi else None


def _parse_optional_int(raw: Any, lo: int, hi: int) -> int | None:
    if raw is None or raw == "":
        return None
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return None
    return val if lo <= val <= hi else None


class RobonixApiError(RuntimeError):
    pass


class ExecutorQueryError(RobonixApiError):
    """Active-plan query failure tagged with the hop that failed.

    ``reason`` is one of ``atlas_unreachable``, ``executor_not_registered``,
    ``executor_unreachable`` or ``executor_error``; the browser turns it into
    an actionable message instead of showing a raw gRPC repr.
    """

    def __init__(self, reason: str, endpoint: str, detail: str) -> None:
        super().__init__(detail)
        self.reason = reason
        self.endpoint = endpoint
        self.detail = detail


def _rpc_detail(exc: grpc.aio.AioRpcError) -> str:
    return f"gRPC {exc.code().name}: {exc.details() or ''}".strip()


def normalize_grpc_target(raw: str) -> str:
    value = (raw or "").strip()
    if not value:
        return ""
    parsed = urlparse(value if "://" in value else f"grpc://{value}")
    host = parsed.hostname or value.split("/", 1)[0]
    port = f":{parsed.port}" if parsed.port else ""
    return f"{host}{port}"


def grpc_channel(target: str) -> grpc.aio.Channel:
    """Connect directly to robot capabilities, never through desktop proxies."""
    return grpc.aio.insecure_channel(
        normalize_grpc_target(target), options=GRPC_CHANNEL_OPTIONS
    )


def split_host_port(target: str) -> tuple[str, int | None]:
    normalized = normalize_grpc_target(target)
    if not normalized:
        return "", None
    parsed = urlparse(f"grpc://{normalized}")
    return parsed.hostname or "", parsed.port


def is_loopback_host(host: str) -> bool:
    value = (host or "").strip().lower()
    return value in {"", "127.0.0.1", "localhost", "::1", "0.0.0.0"}


def rewrite_remote_endpoint(endpoint: str, atlas_endpoint: str) -> str:
    endpoint_host, endpoint_port = split_host_port(endpoint)
    atlas_host, _ = split_host_port(atlas_endpoint)
    if not endpoint_port or not endpoint_host:
        return normalize_grpc_target(endpoint)
    if is_loopback_host(endpoint_host) and atlas_host and not is_loopback_host(atlas_host):
        return f"{atlas_host}:{endpoint_port}"
    return normalize_grpc_target(endpoint)


def rewrite_remote_websocket_endpoint(endpoint: str, atlas_endpoint: str) -> str:
    """Replace a provider's loopback advertise host with the known robot host."""
    parsed = urlparse(endpoint)
    if parsed.scheme not in {"ws", "wss"} or not parsed.hostname or parsed.port is None:
        raise RobonixApiError(f"invalid reverse audio endpoint: {endpoint!r}")
    atlas_host, _ = split_host_port(atlas_endpoint)
    host = atlas_host if is_loopback_host(parsed.hostname) and atlas_host else parsed.hostname
    if not host:
        raise RobonixApiError(f"reverse audio endpoint has no usable host: {endpoint!r}")
    return f"{parsed.scheme}://{host}:{parsed.port}{parsed.path or '/client'}"


def _fallback_liaison(atlas_endpoint: str) -> str:
    atlas = normalize_grpc_target(atlas_endpoint or DEFAULT_ATLAS)
    parsed = urlparse(f"grpc://{atlas}")
    host = parsed.hostname or "127.0.0.1"
    return f"{host}:{DEFAULT_LIAISON_PORT}"


def _now_ms() -> int:
    return int(time.time() * 1000)

class _TtlCache:
    """Per-key results that expire, with concurrent misses sharing one fetch.

    Several pollers (and tabs) ask the same question at once; without the
    shared in-flight future they would all miss together and each run the
    full RPC chain. Failures are never stored, so an outage does not outlive
    the request that saw it.
    """

    def __init__(self, ttl: float, *, cancel_when_unused: bool = False) -> None:
        self.ttl = ttl
        self._waiters: dict[asyncio.Task, int] | None = {} if cancel_when_unused else None
        self._values: dict[Any, tuple[float, Any]] = {}
        self._inflight: dict[Any, asyncio.Task] = {}
        self._tasks: set[asyncio.Task] = set()

    def get(self, key: Any) -> Any:
        entry = self._values.get(key)
        if entry and entry[0] > time.monotonic():
            return entry[1]
        self._values.pop(key, None)
        return None

    def put(self, key: Any, value: Any) -> None:
        now = time.monotonic()
        for expired in [k for k, (deadline, _) in self._values.items() if deadline <= now]:
            del self._values[expired]
        self._values.pop(key, None)
        while len(self._values) >= 256:
            del self._values[next(iter(self._values))]
        self._values[key] = (now + self.ttl, value)

    def evict(self, key: Any, *, restart: bool = False) -> None:
        self._values.pop(key, None)
        if restart:
            task = self._inflight.pop(key, None)
            if task is not None:
                task.cancel()

    def clear(self) -> None:
        self._values.clear()
        self._inflight.clear()

    async def get_or_fetch(self, key: Any, fetch: Any) -> Any:
        while True:
            cached = self.get(key)
            if cached is not None:
                return cached
            task = self._inflight.get(key)
            if task is None:
                # The fetch runs as its own task so that cancelling whichever
                # caller started it does not cancel everyone sharing it.
                task = asyncio.ensure_future(self._fetch(key, fetch))
                self._inflight[key] = task
                self._tasks.add(task)
                task.add_done_callback(lambda done: self._settle(key, done))
            if self._waiters is None:
                return await asyncio.shield(task)

            # A shared fetch without a deadline needs an owner until it completes.
            waiters = self._waiters
            waiters[task] = waiters.get(task, 0) + 1
            try:
                return await asyncio.shield(task)
            except asyncio.CancelledError:
                # On refresh, join the replacement download or start another
                # if the refreshing tab already disconnected.
                if asyncio.current_task().cancelling() or not task.cancelled():
                    raise
            finally:
                waiters[task] -= 1
                if not waiters[task]:
                    del waiters[task]
                    if not task.done():
                        if self._inflight.get(key) is task:
                            del self._inflight[key]
                        task.cancel()

    async def _fetch(self, key: Any, fetch: Any) -> Any:
        value = await fetch()
        # A clear() while this ran means the answer may already be stale.
        if self._inflight.get(key) is asyncio.current_task():
            self.put(key, value)
        return value

    def _settle(self, key: Any, task: asyncio.Task) -> None:
        self._tasks.discard(task)
        if self._inflight.get(key) is task:
            del self._inflight[key]
        # Every caller may have been cancelled; nobody else reads the error.
        if not task.cancelled():
            task.exception()


# Unary calls reuse one channel per target instead of a TCP + HTTP/2
# handshake per poll. Streams keep their own channel: their lifetime is the
# stream's, and closing one must not cut off unrelated calls.
_unary_channels: dict[tuple[str, asyncio.AbstractEventLoop], grpc.aio.Channel] = {}
# Dropped channels close in the background once their in-flight calls end.
_closing_channels: set[asyncio.Task] = set()
_channel_users: dict[grpc.aio.Channel, int] = {}
MAX_IDLE_CHANNELS = 32
CHANNEL_CLOSE_GRACE_SECONDS = 5.0
# Atlas answers change only when a provider (re)registers. Only successful
# lookups are kept, so "not registered yet" is re-asked on every poll.
DISCOVERY_TTL_SECONDS = 30.0
_discovery_cache = _TtlCache(DISCOVERY_TTL_SECONDS)
# Long enough to merge overlapping pollers, far below the 2 s UI poll.
ACTIVE_PLANS_TTL_SECONDS = 1.0
_active_plans_cache = _TtlCache(ACTIVE_PLANS_TTL_SECONDS)
VOICE_FINISH_TTL_SECONDS = 30.0
_voice_finish_cache = _TtlCache(VOICE_FINISH_TTL_SECONDS)


def _shared_channel(target: str) -> grpc.aio.Channel:
    key = (normalize_grpc_target(target), asyncio.get_running_loop())
    channel = _unary_channels.get(key)
    if channel is None:
        channel = grpc_channel(target)
        _unary_channels[key] = channel
    return channel


def _drop_shared_channel(target: str, expected: grpc.aio.Channel) -> None:
    key = (normalize_grpc_target(target), asyncio.get_running_loop())
    if _unary_channels.get(key) is not expected:
        return
    channel = _unary_channels.pop(key, None)
    if channel is not None:
        # Other calls may still be running on it; let them finish instead of
        # cancelling them with the close.
        closing = asyncio.ensure_future(channel.close(grace=CHANNEL_CLOSE_GRACE_SECONDS))
        _closing_channels.add(closing)
        closing.add_done_callback(_closing_channels.discard)


async def reset_connection_caches() -> None:
    """Close pooled channels and forget cached answers (shutdown and tests)."""
    loop = asyncio.get_running_loop()
    manager = _atlas_channels.get(loop)
    if manager is not None:
        await manager.stop()
    caches = (_discovery_cache, _active_plans_cache, _voice_finish_cache)
    tasks = {task for cache in caches for task in cache._tasks}
    for cache in caches:
        cache.clear()
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    channels = list(_unary_channels.values())
    _unary_channels.clear()
    closing = list(_closing_channels)
    _closing_channels.clear()
    if closing:
        await asyncio.gather(*closing, return_exceptions=True)
    for channel in channels:
        try:
            await channel.close()
        except Exception:
            pass
    if manager is not None and not manager.channels:
        _atlas_channels.pop(loop, None)


def _is_unavailable(exc: BaseException) -> bool:
    return isinstance(exc, grpc.aio.AioRpcError) and exc.code() == grpc.StatusCode.UNAVAILABLE


def _needs_rediscovery(exc: grpc.aio.AioRpcError) -> bool:
    return exc.code() in (
        grpc.StatusCode.UNAVAILABLE,
        grpc.StatusCode.UNIMPLEMENTED,
        grpc.StatusCode.DEADLINE_EXCEEDED,
    )


def _forget_unreachable(target: str) -> None:
    """A provider that stopped answering may have moved: rediscover it next time."""
    _discovery_cache.clear()


@asynccontextmanager
async def stream_channel(target: str) -> AsyncIterator[grpc.aio.Channel]:
    """A per-stream channel that also invalidates discovery when the peer is gone."""
    try:
        async with grpc_channel(target) as channel:
            yield channel
    except grpc.aio.AioRpcError as exc:
        if _needs_rediscovery(exc):
            _forget_unreachable(target)
        raise


async def _unary_unary(
    target: str,
    path: str,
    request: Any,
    response_type: Any,
    timeout: float | None = 4.0,
) -> Any:
    channel = _shared_channel(target)
    _channel_users[channel] = _channel_users.get(channel, 0) + 1
    try:
        call = channel.unary_unary(
            path,
            request_serializer=request.SerializeToString,
            response_deserializer=response_type.FromString,
        )
        return await call(request, timeout=timeout)
    except grpc.aio.AioRpcError as exc:
        # A peer that went away leaves the pooled channel in backoff; start
        # the next call on a fresh one instead of inheriting the wait.
        if _is_unavailable(exc):
            _drop_shared_channel(target, channel)
        if _needs_rediscovery(exc):
            _forget_unreachable(target)
        raise
    finally:
        remaining = _channel_users[channel] - 1
        if remaining:
            _channel_users[channel] = remaining
        else:
            del _channel_users[channel]
        idle = [(key, item) for key, item in _unary_channels.items()
                if key[1] is asyncio.get_running_loop() and item not in _channel_users]
        for (address, _), item in idle[:-MAX_IDLE_CHANNELS]:
            _drop_shared_channel(address, item)


async def query_atlas(
    atlas_endpoint: str,
    *,
    provider_id: str = "",
    contract_id: str = "",
    transport: int = 0,
) -> list[Any]:
    req = atlas_pb2.QueryRequest(
        kind=0,
        id=provider_id,
        contract_id=contract_id,
        namespace_prefix="",
        transport=transport,
    )
    resp = await _unary_unary(
        atlas_endpoint,
        "/robonix.atlas.Atlas/Query",
        req,
        atlas_pb2.QueryResponse,
    )
    return list(resp.providers)


async def list_contracts(atlas_endpoint: str) -> dict[str, Any]:
    """Atlas contract descriptors keyed by contract id."""
    resp = await _unary_unary(
        atlas_endpoint,
        "/robonix.atlas.Atlas/ListContracts",
        atlas_pb2.ListContractsRequest(namespace_prefix=""),
        atlas_pb2.ListContractsResponse,
    )
    return {contract.id: contract for contract in resp.contracts}


class AtlasChannelCapacityError(RobonixApiError):
    """Channel ownership is full or shutting down; direct fallback is disabled."""


MAX_ATLAS_CHANNELS = 128


class _AtlasChannels:
    """Own one event loop's Atlas registrations, including failed releases."""

    def __init__(self) -> None:
        self.channels: dict[tuple[str, str], asyncio.Task | None] = {}
        self.opening: set[asyncio.Task] = set()
        self.closing: dict[tuple[str, str], asyncio.Task] = {}
        self.attempts: dict[tuple[str, str], int] = {}
        self.retry: asyncio.Task | None = None
        self.stopping = False
        self.shutdown: asyncio.Task | None = None

    async def open(self, atlas: str, provider: str, contract: str, owner: asyncio.Task) -> tuple[tuple[str, str], str]:
        response = await _unary_unary(
            atlas, "/robonix.atlas.Atlas/ConnectCapability",
            atlas_pb2.ConnectCapabilityRequest(consumer_id=CONSUMER_ID, provider_id=provider,
                                              contract_id=contract, transport=1),
            atlas_pb2.ConnectCapabilityResponse,
        )
        if not response.channel_id:
            raise RobonixApiError("Atlas returned an empty channel id")
        key = (atlas, response.channel_id)
        self.channels[key] = owner
        # Record ownership before endpoint validation can fail.
        try:
            endpoint = rewrite_remote_endpoint(response.endpoint, atlas)
            if not endpoint:
                raise RobonixApiError("Atlas returned an empty endpoint")
            return key, endpoint
        except BaseException:
            await self.close(key)
            raise

    def late_close(self, task: asyncio.Task) -> None:
        if not task.cancelled() and task.exception() is None:
            key, _ = task.result()
            self.close_task(key)

    def close_task(self, key: tuple[str, str]) -> asyncio.Task | None:
        if key not in self.channels:
            return None
        task = self.closing.get(key)
        if task is None:
            self.channels[key] = None
            task = asyncio.create_task(self.disconnect(key))
            self.closing[key] = task
            task.add_done_callback(lambda done: self.closing.pop(key, None))
        return task

    async def close(self, key: tuple[str, str]) -> None:
        task = self.close_task(key)
        if task is not None:
            await asyncio.shield(task)

    async def disconnect(self, key: tuple[str, str]) -> None:
        atlas, ident = key
        self.attempts[key] = self.attempts.get(key, 0) + 1
        try:
            await _unary_unary(atlas, "/robonix.atlas.Atlas/DisconnectCapability",
                               atlas_pb2.DisconnectCapabilityRequest(channel_id=ident),
                               atlas_pb2.DisconnectCapabilityResponse, timeout=1.0)
        except Exception as exc:
            log.warning("Atlas channel release failed (%s, attempt %d): %s",
                        ident, self.attempts[key], type(exc).__name__)
            if not self.stopping and self.retry is None:
                self.retry = asyncio.create_task(self.retry_releases())
        else:
            self.channels.pop(key, None)
            self.attempts.pop(key, None)

    def pending_releases(self) -> list[tuple[str, str]]:
        return [key for key, owner in self.channels.items()
                if owner is None and self.attempts.get(key, 0) < 3]

    async def retry_releases(self) -> None:
        try:
            for delay in (.2, 1.0):
                await asyncio.sleep(delay)
                await asyncio.gather(*(self.close(key) for key in self.pending_releases()))
        finally:
            self.retry = None
            if not self.stopping and self.pending_releases():
                self.retry = asyncio.create_task(self.retry_releases())

    async def stop(self) -> None:
        if self.shutdown is None:
            self.stopping = True
            self.shutdown = asyncio.create_task(self._stop(asyncio.current_task()))
        cancelled = False
        while True:
            try:
                await asyncio.shield(self.shutdown)
                break
            except asyncio.CancelledError:
                if self.shutdown.cancelled():
                    raise
                # Repeated lifespan cancellation must still drain allocated IDs.
                cancelled = True
        if cancelled:
            raise asyncio.CancelledError

    async def _stop(self, caller: asyncio.Task) -> None:
        if self.retry is not None:
            self.retry.cancel()
            await asyncio.gather(self.retry, return_exceptions=True)
        if self.opening:
            await asyncio.gather(*self.opening, return_exceptions=True)
        owners = {owner for owner in self.channels.values()
                  if owner is not None and owner is not caller and not owner.done()}
        for owner in owners:
            owner.cancel()
        if owners:
            await asyncio.gather(*owners, return_exceptions=True)
        await asyncio.gather(*(self.close(key) for key in list(self.channels)))
        if self.closing:
            await asyncio.gather(*self.closing.values())
        if self.channels:
            log.error("Atlas registrations still need cleanup for %s: %s", CONSUMER_ID,
                      [key[1] for key in self.channels])


_atlas_channels = weakref.WeakKeyDictionary()


@asynccontextmanager
async def capability_endpoint(
    atlas_endpoint: str, contract_id: str, provider_hint: str = "", *, provider_id: str = ""
) -> AsyncIterator[str]:
    atlas = normalize_grpc_target(atlas_endpoint or DEFAULT_ATLAS)
    loop = asyncio.get_running_loop()
    manager = _atlas_channels.get(loop)
    if manager is None:
        manager = _atlas_channels[loop] = _AtlasChannels()
    if manager.stopping or len(manager.channels) + len(manager.opening) >= MAX_ATLAS_CHANNELS:
        raise AtlasChannelCapacityError("Client Atlas channel capacity exhausted; wait for releases")
    cache_key = _discovery_key(atlas, contract_id, provider_hint)
    for attempt in range(2):
        provider = provider_id or await _discovery_cache.get_or_fetch(
            cache_key, lambda: _discover_provider(atlas, contract_id, provider_hint),
        )
        if manager.stopping or len(manager.channels) + len(manager.opening) >= MAX_ATLAS_CHANNELS:
            raise AtlasChannelCapacityError("Client Atlas channel capacity exhausted; wait for releases")
        task = asyncio.create_task(manager.open(atlas, provider, contract_id, asyncio.current_task()))
        manager.opening.add(task)
        task.add_done_callback(manager.opening.discard)
        try:
            key, endpoint = await asyncio.shield(task)
            break
        except asyncio.CancelledError:
            task.add_done_callback(manager.late_close)
            raise
        except grpc.aio.AioRpcError as exc:
            if exc.code() != grpc.StatusCode.NOT_FOUND or provider_id or attempt:
                raise
            _discovery_cache.evict(cache_key)
    try:
        if manager.stopping:
            raise AtlasChannelCapacityError("Client connections are closing")
        yield endpoint
    finally:
        await manager.close(key)


def _discovery_key(atlas_endpoint: str, contract_id: str, provider_hint: str = "") -> tuple[str, str, str]:
    return (normalize_grpc_target(atlas_endpoint), contract_id, provider_hint)


def forget_endpoint(atlas_endpoint: str, contract_id: str, provider_hint: str = "") -> None:
    _discovery_cache.evict(_discovery_key(atlas_endpoint, contract_id, provider_hint))


async def _discover_provider(atlas_endpoint: str, contract_id: str, provider_hint: str = "") -> str:
    providers = await query_atlas(atlas_endpoint, provider_id=provider_hint,
                                  contract_id=contract_id, transport=1)
    for provider in providers:
        if provider_hint and provider.id != provider_hint and provider.namespace != provider_hint:
            continue
        if any(cap.contract_id == contract_id and cap.transport == 1 for cap in provider.capabilities):
            return provider.id
    raise RobonixApiError(f"no provider found for {contract_id}")

# Public domain re-exports so existing callers and test mocks importing from
# `robonix_client.transport` keep working after the transport split.
from .proto_codecs import (  # noqa: E402, F401
    CONTRACT_ASR,
    CONTRACT_AUDIO_BRIDGE_INFO,
    CONTRACT_AUDIO_LIST_DEVICES,
    CONTRACT_AUDIO_SELECT_DEVICE,
    CONTRACT_EXECUTOR_CANCEL_ALL,
    CONTRACT_EXECUTOR_CONTROL_PLAN,
    CONTRACT_EXECUTOR_EXECUTE,
    CONTRACT_EXECUTOR_GET_HEALTH,
    CONTRACT_EXECUTOR_LIST_ACTIVE,
    CONTRACT_HANDSFREE_EVENTS,
    CONTRACT_HANDSFREE_SET_ENABLED,
    CONTRACT_HANDSFREE_STATUS,
    CONTRACT_LIAISON_SUBMIT,
    CONTRACT_LIAISON_VOICE,
    CONTRACT_LIAISON_VOICE_FINISH,
    CONTRACT_MIC,
    CONTRACT_PILOT,
    CONTRACT_SPEAKER,
    CONTRACT_TTS,
    CONTRACT_TTS_STREAM,
    CONTRACT_VOICEPRINT,
    CONTRACT_VOICEPRINT_DELETE,
    CONTRACT_VOICEPRINT_ENROLL,
    CONTRACT_VOICEPRINT_LIST,
    EXECUTOR_CONTRACTS,
    KIND_NAMES,
    NODE_KIND_NAMES,
    PILOT_EVENT_NAMES,
    RTDL_NODE_STATE_NAMES,
    STATE_NAMES,
    TRANSPORT_NAMES,
    TTS_STREAM_PATH,
    VOICEPRINT_DELETE_PATH,
    VOICEPRINT_LIST_PATH,
    VOICE_EVENT_NAMES,
    _capability_params,
    _contract_flags,
    _safe_json,
    batch_result_to_dict,
    call_result_to_dict,
    call_to_dict,
    decode_handsfree_event,
    decode_submit_event,
    decode_voice_event,
    node_state_to_dict,
    node_to_dict,
    pilot_event_to_dict,
    plan_to_dict,
    provider_to_dict,
    required_contracts,
    task_summary_to_dict,
    voice_event_to_dict,
)
from .pilot_transport import (  # noqa: E402, F401
    _list_active_plans_uncached,
    _submit_text_once,
    _voice_finish_supported_uncached,
    abort_turn,
    build_abort_task,
    build_session_end_task,
    build_text_task,
    build_voice_context,
    end_session,
    finish_voice_capture,
    list_active_plans,
    resolve_liaison,
    start_voice_session,
    submit_text,
    system_snapshot,
    voice_finish_supported,
)
from .audio_transport import (  # noqa: E402, F401
    NEAR_SILENCE_PEAK,
    _stream_tts_to_speaker,
    capture_warning,
    delete_voiceprint_user,
    discover_audio_bridge,
    enroll_voiceprint,
    get_handsfree_status,
    is_already_enrolled_error,
    list_audio_devices,
    list_audio_providers,
    list_voiceprints,
    normalize_voiceprint_user_id,
    pcm16_stats,
    peak_dbfs,
    play_tts_test,
    record_pcm,
    select_audio_device,
    set_handsfree_enabled,
    watch_handsfree_events,
)
