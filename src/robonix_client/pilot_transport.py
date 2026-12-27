"""Pilot, Liaison text/voice submission, and Executor plan transport."""

from __future__ import annotations

import json
import uuid
from contextlib import AsyncExitStack, asynccontextmanager
from typing import Any, AsyncIterator

import grpc

from .proto_codecs import (
    CONTRACT_EXECUTOR_LIST_ACTIVE,
    CONTRACT_LIAISON_SUBMIT,
    CONTRACT_LIAISON_VOICE,
    CONTRACT_LIAISON_VOICE_FINISH,
    _safe_json,
    decode_submit_event,
    decode_voice_event,
    liaison_pb2,
    pilot_event_to_dict,
    pilot_pb2,
    provider_to_dict,
    required_contracts,
    voice_event_to_dict,
)

import executor_pb2  # type: ignore  # noqa: E402

async def list_active_plans(settings: transport.ClientSettings) -> dict[str, Any]:
    """Read Executor's control-plane snapshot without creating an RTDL plan."""
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    return await transport._active_plans_cache.get_or_fetch(atlas, lambda: _list_active_plans_uncached(atlas))


async def _list_active_plans_uncached(atlas: str) -> dict[str, Any]:
    async with AsyncExitStack() as connections:
        async def discover() -> str:
            try:
                return await connections.enter_async_context(transport.capability_endpoint(atlas, CONTRACT_EXECUTOR_LIST_ACTIVE))
            except grpc.aio.AioRpcError as exc:
                raise transport.ExecutorQueryError("atlas_unreachable", atlas, transport._rpc_detail(exc)) from exc
            except transport.RobonixApiError as exc:
                raise transport.ExecutorQueryError("executor_not_registered", atlas, str(exc)) from exc

        async def query(endpoint: str) -> Any:
            return await transport._unary_unary(
                endpoint,
                "/robonix.contracts.RobonixSystemExecutorListActivePlans/ListActivePlans",
                executor_pb2.ListActivePlans_Request(),
                executor_pb2.ListActivePlans_Response,
            )

        endpoint = await discover()
        try:
            response = await query(endpoint)
        except grpc.aio.AioRpcError as exc:
            if not transport._is_unavailable(exc):
                raise transport.ExecutorQueryError("executor_unreachable", endpoint, transport._rpc_detail(exc)) from exc
            # The selected provider may be stale; rediscover and reconnect once.
            transport.forget_endpoint(atlas, CONTRACT_EXECUTOR_LIST_ACTIVE)
            endpoint = await discover()
            try:
                response = await query(endpoint)
            except grpc.aio.AioRpcError as retry_exc:
                raise transport.ExecutorQueryError("executor_unreachable", endpoint, transport._rpc_detail(retry_exc)) from retry_exc
        if not response.success:
            raise transport.ExecutorQueryError(
                "executor_error", endpoint, response.error or "Executor active-plan query failed"
            )
        payload = _safe_json(response.plans_json)
        if not isinstance(payload, dict) or not isinstance(payload.get("plans", []), list):
            raise transport.RobonixApiError("Executor returned an invalid active-plan snapshot")
        plans = []
        for plan in payload.get("plans", []):
            if not isinstance(plan, dict):
                continue
            plans.append(
                {
                    "planId": str(plan.get("plan_id", "")),
                    "description": str(plan.get("description", "")),
                    "opCount": int(plan.get("op_count", 0)),
                    "cancelled": bool(plan.get("cancelled", False)),
                    "stopPoints": int(plan.get("stop_points", 0)),
                    "ops": plan.get("ops", []),
                }
            )
        return {"available": True, "count": len(plans), "plans": plans}


@asynccontextmanager
async def resolve_liaison(settings: transport.ClientSettings, contract_id: str = CONTRACT_LIAISON_SUBMIT):
    async with AsyncExitStack() as connections:
        endpoint = settings.liaison_endpoint
        if not endpoint:
            try:
                endpoint = await connections.enter_async_context(
                    transport.capability_endpoint(settings.atlas_endpoint, contract_id))
            except transport.AtlasChannelCapacityError:
                raise
            except Exception:
                endpoint = transport._fallback_liaison(settings.atlas_endpoint)
        yield endpoint

def build_text_task(
    settings: transport.ClientSettings,
    text: str,
    attachments: list[dict[str, Any]] | None = None,
    *,
    steer: bool = False,
    expected_turn_id: str = "",
) -> Any:
    session_id = settings.session_id or str(uuid.uuid4())
    context: dict[str, Any] = {
        "modality": "image" if attachments else "text",
        "client": "robonix-client-gui",
        "interaction_mode": "steer" if steer else "task",
    }
    # Leave `user_id` out unless the operator configured one: Liaison then
    # fills `local:<system user>`, which is what its access whitelist expects.
    # A hard-coded client id would be rejected once the gate is enabled.
    if settings.user_id:
        context["user_id"] = settings.user_id
    if steer:
        context["steer"] = True
        if expected_turn_id:
            context["expected_turn_id"] = expected_turn_id
    if attachments:
        context["attachments"] = attachments
    _attach_runtime_context(context, settings)
    return pilot_pb2.Task(
        task_id=str(uuid.uuid4()),
        session_id=session_id,
        source=0,
        text=text,
        audio_data=b"",
        context_json=json.dumps(context, ensure_ascii=False),
        timestamp_ms=transport._now_ms(),
        auth_session_token=settings.auth_session_token,
    )


def build_abort_task(settings: transport.ClientSettings) -> Any:
    session_id = settings.session_id or str(uuid.uuid4())
    context: dict[str, Any] = {
        "abort_turn": True,
        "interaction_mode": "abort",
        "client": "robonix-client-gui",
    }
    if settings.user_id:
        context["user_id"] = settings.user_id
    return pilot_pb2.Task(
        task_id=str(uuid.uuid4()),
        session_id=session_id,
        source=0,
        text="",
        audio_data=b"",
        context_json=json.dumps(context, ensure_ascii=False),
        timestamp_ms=transport._now_ms(),
        auth_session_token=settings.auth_session_token,
    )


def build_session_end_task(settings: transport.ClientSettings) -> Any:
    session_id = settings.session_id or str(uuid.uuid4())
    context: dict[str, Any] = {
        "session_end": True,
        "client": "robonix-client-gui",
    }
    if settings.user_id:
        context["user_id"] = settings.user_id
    return pilot_pb2.Task(
        task_id=str(uuid.uuid4()),
        session_id=session_id,
        source=0,
        text="",
        audio_data=b"",
        context_json=json.dumps(context, ensure_ascii=False),
        timestamp_ms=transport._now_ms(),
        auth_session_token=settings.auth_session_token,
    )


async def submit_text(
    settings: transport.ClientSettings,
    text: str,
    attachments: list[dict[str, Any]] | None = None,
    *,
    steer: bool = False,
    expected_turn_id: str = "",
) -> AsyncIterator[dict[str, Any]]:
    async for item in _submit_text_once(
        settings,
        text,
        attachments,
        steer=steer,
        expected_turn_id=expected_turn_id,
    ):
        yield item


async def _submit_text_once(
    settings: transport.ClientSettings,
    text: str,
    attachments: list[dict[str, Any]] | None = None,
    *,
    steer: bool = False,
    expected_turn_id: str = "",
) -> AsyncIterator[dict[str, Any]]:
    # The turn changes which plans are running; do not serve a stale snapshot.
    transport._active_plans_cache.clear()
    async with resolve_liaison(settings, CONTRACT_LIAISON_SUBMIT) as endpoint:
        task = build_text_task(
            settings,
            text,
            attachments,
            steer=steer,
            expected_turn_id=expected_turn_id,
        )
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonSubmit/SubmitTask",
                request_serializer=pilot_pb2.Task.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            stream = call(task)
            async for raw in stream:
                yield {"type": "pilot_event", "event": pilot_event_to_dict(decode_submit_event(raw))}


async def abort_turn(settings: transport.ClientSettings) -> AsyncIterator[dict[str, Any]]:
    # The turn changes which plans are running; do not serve a stale snapshot.
    transport._active_plans_cache.clear()
    async with resolve_liaison(settings, CONTRACT_LIAISON_SUBMIT) as endpoint:
        task = build_abort_task(settings)
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonSubmit/SubmitTask",
                request_serializer=pilot_pb2.Task.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            async for raw in call(task):
                yield {"type": "pilot_event", "event": pilot_event_to_dict(decode_submit_event(raw))}


def build_pilot_control_task(
    settings: transport.ClientSettings,
    action: str,
    *,
    include_reset_nulls: bool = False,
) -> Any:
    session_id = settings.session_id or str(uuid.uuid4())
    context: dict[str, Any] = {
        "pilot_control": action,
        "client": "robonix-client-gui",
    }
    if settings.user_id:
        context["user_id"] = settings.user_id
    _attach_runtime_context(context, settings, include_reset_nulls=include_reset_nulls)
    return pilot_pb2.Task(
        task_id=str(uuid.uuid4()),
        session_id=session_id,
        source=0,
        text="",
        audio_data=b"",
        context_json=json.dumps(context, ensure_ascii=False),
        timestamp_ms=transport._now_ms(),
        auth_session_token=settings.auth_session_token,
    )


async def pilot_control_supported(settings: transport.ClientSettings) -> bool | None:
    """Check whether Pilot advertises pilot_control_v1 via Atlas.

    Returns True if supported, False if Pilot is registered without pilot_control_v1,
    or None if Atlas is unreachable or Pilot is not registered yet (transient).
    """
    if settings.liaison_endpoint and not settings.atlas_endpoint:
        return True
    try:
        providers = await transport.query_atlas(settings.atlas_endpoint)
    except Exception:
        return None
    saw_pilot = False
    for provider in providers:
        for cap in getattr(provider, "capabilities", ()):
            if cap.contract_id == "robonix/system/pilot":
                saw_pilot = True
                if "pilot_control_v1" in (getattr(cap, "description", "") or ""):
                    return True
    return False if saw_pilot else None


async def inspect_pilot_runtime(
    settings: transport.ClientSettings,
    *,
    apply_config: bool = False,
    timeout: float = 8.0,
) -> dict[str, Any]:
    supported = await pilot_control_supported(settings)
    if supported is False:
        return {"ok": True, "supported": False, "meta": None}
    if supported is None:
        return {"ok": False, "supported": None, "transient": True, "error": "Pilot runtime temporarily unavailable", "meta": None}
    action = "set_config" if apply_config else "inspect"
    async with resolve_liaison(settings, CONTRACT_LIAISON_SUBMIT) as endpoint:
        task = build_pilot_control_task(settings, action, include_reset_nulls=apply_config)
        meta: dict[str, Any] | None = None
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonSubmit/SubmitTask",
                request_serializer=pilot_pb2.Task.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            stream = call(task, timeout=timeout)
            async for raw in stream:
                decoded = pilot_event_to_dict(decode_submit_event(raw))
                if decoded.get("kind") == "pilot_meta":
                    meta = decoded.get("meta")
        return {"ok": True, "supported": True, "meta": meta}


async def compact_pilot_context(
    settings: transport.ClientSettings,
    timeout: float = 45.0,
) -> dict[str, Any]:
    supported = await pilot_control_supported(settings)
    if supported is False:
        return {"ok": False, "supported": False, "error": "Pilot does not support manual compaction"}
    if supported is None:
        return {"ok": False, "supported": None, "transient": True, "error": "Pilot is temporarily unavailable"}
    async with resolve_liaison(settings, CONTRACT_LIAISON_SUBMIT) as endpoint:
        task = build_pilot_control_task(settings, "compact")
        meta: dict[str, Any] | None = None
        messages: list[str] = []
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonSubmit/SubmitTask",
                request_serializer=pilot_pb2.Task.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            stream = call(task, timeout=timeout)
            async for raw in stream:
                decoded = pilot_event_to_dict(decode_submit_event(raw))
                if decoded.get("kind") == "pilot_meta":
                    meta = decoded.get("meta")
                elif decoded.get("kind") == "status":
                    msg = (decoded.get("status") or {}).get("message") or ""
                    if msg.strip():
                        messages.append(msg.strip())
        final_msg = messages[-1] if messages else "Context compacted."
        compacted = "already compact" not in final_msg.lower()
        return {
            "ok": True,
            "supported": True,
            "compacted": compacted,
            "message": final_msg,
            "meta": meta,
        }


async def end_session(
    settings: transport.ClientSettings,
    timeout: float = 10.0,
) -> dict[str, Any]:
    """Close a conversation: Pilot compacts memory and skips a VLM turn.

    Pilot only compacts on this explicit signal; a new session id alone leaves
    the previous conversation's memory uncompacted.
    """
    async with resolve_liaison(settings, CONTRACT_LIAISON_SUBMIT) as endpoint:
        task = build_session_end_task(settings)
        events = 0
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonSubmit/SubmitTask",
                request_serializer=pilot_pb2.Task.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            stream = call(task, timeout=timeout)
            async for _raw in stream:
                events += 1
        return {"ok": True, "sessionId": task.session_id, "events": events}


async def start_voice_session(
    settings: transport.ClientSettings,
    *,
    steer: bool = False,
    expected_turn_id: str = "",
) -> AsyncIterator[dict[str, Any]]:
    async with resolve_liaison(settings, CONTRACT_LIAISON_VOICE) as endpoint:
        context = build_voice_context(steer=steer, expected_turn_id=expected_turn_id, settings=settings)
        req = liaison_pb2.StartVoiceSession_Request(
            session_id=settings.session_id or str(uuid.uuid4()),
            client_user_id=settings.user_id,
            record_seconds=settings.record_seconds,
            language=settings.language,
            tts_enabled=True,
            mic_node_id=settings.mic_node_id,
            asr_node_id=settings.asr_node_id,
            voiceprint_node_id=settings.voiceprint_node_id,
            tts_node_id=settings.tts_node_id,
            speaker_node_id=settings.speaker_node_id,
            context_json=json.dumps(context, ensure_ascii=False),
            session_token=settings.auth_session_token,
        )
        async with transport.stream_channel(endpoint) as channel:
            call = channel.unary_stream(
                "/robonix.contracts.RobonixSystemLiaisonVoice/StartVoiceSession",
                request_serializer=liaison_pb2.StartVoiceSession_Request.SerializeToString,
                response_deserializer=lambda raw: raw,
            )
            stream = call(req)
            async for raw in stream:
                yield {"type": "voice_event", "event": voice_event_to_dict(decode_voice_event(raw))}


async def voice_finish_supported(settings: transport.ClientSettings) -> bool:
    """Whether the connected liaison advertises the manual finish-capture RPC.

    Older liaisons (pre voice/finish) simply never registered this capability
    with Atlas, so absence is the normal "not upgraded yet" case, not an
    error -- callers should hide the finish-capture control rather than
    surfacing a gRPC UNIMPLEMENTED failure.

    Only a positive answer is cached: support appears when Liaison is
    upgraded, and a "no" must not hide the control for the cache lifetime.
    """
    atlas = transport.normalize_grpc_target(settings.atlas_endpoint or transport.DEFAULT_ATLAS)
    if transport._voice_finish_cache.get(atlas):
        return True
    supported = await _voice_finish_supported_uncached(settings)
    if supported:
        transport._voice_finish_cache.put(atlas, True)
    return supported


async def _voice_finish_supported_uncached(settings: transport.ClientSettings) -> bool:
    try:
        providers = await transport.query_atlas(
            settings.atlas_endpoint,
            contract_id=CONTRACT_LIAISON_VOICE_FINISH,
            transport=1,
        )
    except Exception:
        return False
    return any(
        cap.contract_id == CONTRACT_LIAISON_VOICE_FINISH and cap.transport == 1
        for provider in providers
        for cap in provider.capabilities
    )


async def finish_voice_capture(settings: transport.ClientSettings) -> dict[str, Any]:
    """Manually end capture for the caller's in-flight voice session.

    Mirrors `abort_turn`'s use of `settings.session_id`, which the frontend
    always populates before opening `/ws/voice`, so the id sent here is the
    same one Liaison registered in `StartVoiceSession`.
    """
    async with resolve_liaison(settings, CONTRACT_LIAISON_VOICE_FINISH) as endpoint:
        req = liaison_pb2.FinishVoiceCapture_Request(
            session_id=settings.session_id or "",
        )
        resp = await transport._unary_unary(
            endpoint,
            "/robonix.contracts.RobonixSystemLiaisonVoiceFinish/FinishVoiceCapture",
            req,
            liaison_pb2.FinishVoiceCapture_Response,
        )
        return {"ok": resp.ok, "sessionId": resp.session_id, "detail": resp.detail}


def _attach_runtime_context(
    context: dict[str, Any],
    settings: transport.ClientSettings | None,
    *,
    include_reset_nulls: bool = False,
) -> None:
    context["pilot_telemetry"] = True
    if settings is None:
        return
    if settings.model_id:
        context["model_id"] = settings.model_id
    elif include_reset_nulls:
        context["model_id"] = ""
    if settings.reasoning_effort:
        context["reasoning_effort"] = settings.reasoning_effort
    elif include_reset_nulls:
        context["reasoning_effort"] = "auto"
    if settings.temperature is not None:
        context["temperature"] = settings.temperature
    elif include_reset_nulls:
        context["temperature"] = None
    if settings.max_tokens is not None:
        context["max_tokens"] = settings.max_tokens
    elif include_reset_nulls:
        context["max_tokens"] = None


def build_voice_context(
    *,
    steer: bool = False,
    expected_turn_id: str = "",
    settings: transport.ClientSettings | None = None,
) -> dict[str, Any]:
    context: dict[str, Any] = {
        "client": "robonix-client-gui",
        "interaction_mode": "steer" if steer else "voice",
        "barge_in": True,
    }
    if steer:
        context["steer"] = True
        if expected_turn_id:
            context["expected_turn_id"] = expected_turn_id
    if settings is not None:
        _attach_runtime_context(context, settings)
    return context

async def system_snapshot(atlas_endpoint: str) -> dict[str, Any]:
    atlas = transport.normalize_grpc_target(atlas_endpoint or transport.DEFAULT_ATLAS)
    providers = await transport.query_atlas(atlas)
    try:
        contracts = await transport.list_contracts(atlas)
    except grpc.aio.AioRpcError:
        # Contract flags only annotate the provider list; an Atlas without
        # ListContracts still yields a usable snapshot.
        contracts = {}
    provider_rows = [provider_to_dict(provider, contracts) for provider in providers]
    contract_presence = required_contracts(provider_rows)
    active = sum(1 for row in provider_rows if row["state"] == "ACTIVE")
    errors = [row for row in provider_rows if row["state"] == "ERROR"]
    terminated = [row for row in provider_rows if row["state"] == "TERMINATED"]
    degraded = bool(errors or terminated)
    return {
        "atlasEndpoint": atlas,
        "summary": {
            "providers": len(provider_rows),
            "active": active,
            "errors": len(errors),
            "terminated": len(terminated),
            "state": "degraded" if degraded else "ready" if active else "idle",
        },
        "requiredContracts": contract_presence,
        "providers": provider_rows,
        "updatedAtMs": transport._now_ms(),
    }

from . import transport  # noqa: E402
