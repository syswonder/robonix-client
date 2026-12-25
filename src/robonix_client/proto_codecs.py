"""Protobuf decoders and dictionary codecs shared by transport modules."""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

PROTO_DIR = Path(__file__).with_name("proto")
if str(PROTO_DIR) not in sys.path:
    sys.path.insert(0, str(PROTO_DIR))

import liaison_pb2  # type: ignore  # noqa: E402
import pilot_pb2  # type: ignore  # noqa: E402

from .error_utils import classify_error_detail  # noqa: E402

CONTRACT_LIAISON_SUBMIT = "robonix/system/liaison/submit"
CONTRACT_LIAISON_VOICE = "robonix/system/liaison/voice"
CONTRACT_LIAISON_VOICE_FINISH = "robonix/system/liaison/voice/finish"
CONTRACT_PILOT = "robonix/system/pilot"
CONTRACT_EXECUTOR_EXECUTE = "robonix/system/executor/execute"
CONTRACT_EXECUTOR_GET_HEALTH = "robonix/system/executor/get_health"
CONTRACT_EXECUTOR_CONTROL_PLAN = "robonix/system/executor/control_plan"
CONTRACT_EXECUTOR_LIST_ACTIVE = "robonix/system/executor/list_active_plans"
CONTRACT_EXECUTOR_CANCEL_ALL = "robonix/system/executor/cancel_all_plans"
EXECUTOR_CONTRACTS = (
    CONTRACT_EXECUTOR_EXECUTE,
    CONTRACT_EXECUTOR_GET_HEALTH,
    CONTRACT_EXECUTOR_CONTROL_PLAN,
    CONTRACT_EXECUTOR_LIST_ACTIVE,
    CONTRACT_EXECUTOR_CANCEL_ALL,
)
CONTRACT_MIC = "robonix/primitive/audio/mic"
CONTRACT_SPEAKER = "robonix/primitive/audio/speaker"
CONTRACT_AUDIO_LIST_DEVICES = "robonix/primitive/audio/list_devices"
CONTRACT_AUDIO_SELECT_DEVICE = "robonix/primitive/audio/select_device"
CONTRACT_AUDIO_BRIDGE_INFO = "robonix/primitive/audio/bridge_info"
CONTRACT_ASR = "robonix/service/speech/asr"
CONTRACT_TTS = "robonix/service/speech/tts"
CONTRACT_TTS_STREAM = "robonix/service/speech/tts_stream"
TTS_STREAM_PATH = "/robonix.contracts.RobonixServiceSpeechTtsStream/SynthesizeStream"
CONTRACT_VOICEPRINT = "robonix/service/voiceprint/identify"
CONTRACT_VOICEPRINT_ENROLL = "robonix/service/voiceprint/enroll"
CONTRACT_VOICEPRINT_LIST = "robonix/service/voiceprint/list"
CONTRACT_VOICEPRINT_DELETE = "robonix/service/voiceprint/delete"
VOICEPRINT_LIST_PATH = "/robonix.contracts.RobonixServiceVoiceprintList/ListEnrolled"
VOICEPRINT_DELETE_PATH = "/robonix.contracts.RobonixServiceVoiceprintDelete/DeleteEnrolled"
CONTRACT_HANDSFREE_SET_ENABLED = "robonix/system/liaison/handsfree/set_enabled"
CONTRACT_HANDSFREE_STATUS = "robonix/system/liaison/handsfree/status"
CONTRACT_HANDSFREE_EVENTS = "robonix/system/liaison/handsfree/events"

PILOT_EVENT_NAMES = {
    0: "text_chunk",
    1: "plan",
    2: "batch_result",
    3: "status",
    4: "final_text",
    5: "node_state",
    6: "task_state",
}

VOICE_EVENT_NAMES = {
    0: "session_started",
    1: "recording_started",
    2: "recording_done",
    3: "asr_partial",
    4: "asr_final",
    5: "user_identified",
    6: "pilot",
    7: "tts_started",
    8: "tts_done",
    9: "session_done",
    10: "error",
}

NODE_KIND_NAMES = {
    0: "sequence",
    1: "parallel",
    2: "do",
    3: "if",
    4: "repeat",
    5: "while",
}

RTDL_NODE_STATE_NAMES = {
    0: "PENDING",
    1: "RUNNING",
    2: "SUCCEEDED",
    3: "FAILED",
    4: "CANCELED",
    5: "TIMEOUT",
    6: "PAUSED",
    7: "VERIFYING",
}

STATE_NAMES = {
    0: "UNSPECIFIED",
    1: "REGISTERED",
    2: "INACTIVE",
    3: "ACTIVE",
    4: "ERROR",
    5: "TERMINATED",
}

KIND_NAMES = {
    0: "unspecified",
    1: "primitive",
    2: "service",
    3: "skill",
}

TRANSPORT_NAMES = {
    0: "unspecified",
    1: "grpc",
    2: "ros2",
    3: "mcp",
}

def _safe_json(raw: str) -> Any:
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return raw

def decode_submit_event(raw: bytes) -> Any:
    """Decode liaison SubmitTask stream events.

    Older/current liaison builds stream raw PilotEvent messages. The checked-in
    liaison.proto also defines a SubmitTask_Response wrapper. Accept both so
    the GUI does not depend on one deployment's generated shape.
    """
    wrapped = liaison_pb2.SubmitTask_Response.FromString(raw)
    if wrapped.HasField("event"):
        return wrapped.event
    return pilot_pb2.PilotEvent.FromString(raw)


def decode_voice_event(raw: bytes) -> Any:
    """Decode liaison voice stream events in wrapper or raw format."""
    wrapped = liaison_pb2.StartVoiceSession_Response.FromString(raw)
    if wrapped.HasField("event"):
        return wrapped.event
    return liaison_pb2.VoiceEvent.FromString(raw)


def decode_handsfree_event(raw: bytes) -> Any:
    """Decode the hands-free observation wrapper or a raw VoiceEvent."""
    wrapped = liaison_pb2.WatchHandsfreeEvents_Response.FromString(raw)
    if wrapped.HasField("event"):
        return wrapped.event
    return liaison_pb2.VoiceEvent.FromString(raw)

def required_contracts(provider_rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    expected = [
        ("Liaison submit", (CONTRACT_LIAISON_SUBMIT,)),
        ("Liaison voice", (CONTRACT_LIAISON_VOICE,)),
        ("Pilot", (CONTRACT_PILOT,)),
        ("Executor", EXECUTOR_CONTRACTS),
        ("Mic", (CONTRACT_MIC,)),
        ("Speaker", (CONTRACT_SPEAKER,)),
        ("ASR", (CONTRACT_ASR,)),
        ("Voiceprint", (CONTRACT_VOICEPRINT,)),
        ("Voice enroll", (CONTRACT_VOICEPRINT_ENROLL,)),
        ("TTS", (CONTRACT_TTS,)),
    ]
    out = []
    for label, contracts in expected:
        matches = []
        for provider in provider_rows:
            provider_contracts = {
                cap["contractId"] for cap in provider["capabilities"]
            }
            if provider_contracts.intersection(contracts):
                matches.append(provider["id"])
        out.append(
            {
                "label": label,
                "contractId": contracts[0],
                "available": bool(matches),
                "providers": matches,
            }
        )
    return out


def _capability_params(cap: Any) -> dict[str, str]:
    params = getattr(cap, "params", None)
    kind = params.WhichOneof("kind") if params is not None else None
    if kind == "grpc":
        return {
            "protoFile": params.grpc.proto_file,
            "serviceName": params.grpc.service_name,
            "method": params.grpc.method,
        }
    if kind == "ros2":
        return {"qosProfile": params.ros2.qos_profile}
    if kind == "mcp":
        return {"inputSchema": params.mcp.input_schema_json}
    return {}


def _contract_flags(contract: Any) -> dict[str, bool]:
    """Per-contract flags Atlas keeps on the ContractDescriptor, not the Capability."""
    if contract is None:
        # Unknown contract: report Atlas' defaults.
        return {"crossNamespace": False, "llmCallable": True}
    return {
        "crossNamespace": bool(contract.cross_namespace),
        # Absent means true, for Atlas builds that predate the field.
        "llmCallable": contract.llm_callable if contract.HasField("llm_callable") else True,
    }


def provider_to_dict(provider: Any, contracts: dict[str, Any] | None = None) -> dict[str, Any]:
    contracts = contracts or {}
    return {
        "id": provider.id,
        "kind": KIND_NAMES.get(provider.kind, str(provider.kind)),
        "namespace": provider.namespace,
        "state": STATE_NAMES.get(provider.state, str(provider.state)),
        "stateDetail": provider.state_detail,
        "lastHeartbeatMs": int(provider.last_heartbeat_ms),
        "capabilityMd": getattr(provider, "capability_md", ""),
        "registrationId": getattr(provider, "registration_id", ""),
        "capabilities": [
            {
                "contractId": cap.contract_id,
                "transport": TRANSPORT_NAMES.get(cap.transport, str(cap.transport)),
                "description": cap.description,
                "params": _capability_params(cap),
                "namespaceMismatch": bool(getattr(cap, "namespace_mismatch", False)),
                **_contract_flags(contracts.get(cap.contract_id)),
            }
            for cap in provider.capabilities
        ],
    }


def pilot_event_to_dict(event: Any) -> dict[str, Any]:
    if event is None:
        return {
            "kindId": -1,
            "kind": "empty",
            "sessionId": "",
            "textChunk": "",
            "finalText": "",
        }
    data: dict[str, Any] = {
        "kindId": int(event.event_kind),
        "kind": PILOT_EVENT_NAMES.get(event.event_kind, f"unknown_{event.event_kind}"),
        "sessionId": event.session_id,
        "textChunk": event.text_chunk,
        "finalText": event.final_text,
    }
    if event.HasField("status"):
        status_message = event.status.message
        status_state = int(event.status.state)
        if status_message.startswith("__robonix_pilot_meta__:"):
            parsed_meta = _safe_json(status_message[len("__robonix_pilot_meta__:"):])
            data["kind"] = "pilot_meta"
            data["meta"] = parsed_meta if isinstance(parsed_meta, dict) else {}
            data["status"] = {
                "sessionId": event.status.session_id,
                "state": status_state,
                "message": "",
            }
            return data
        status_data: dict[str, Any] = {
            "sessionId": event.status.session_id,
            "state": status_state,
            "message": status_message,
        }
        if status_state == 2 and status_message and status_message.strip().lower() != "interrupted":
            info = classify_error_detail(status_message)
            status_data.update(message=info["error"], errorInfo=info)
        data["status"] = status_data
    if event.HasField("plan"):
        data["plan"] = plan_to_dict(event.plan)
    if event.HasField("batch_result"):
        data["batchResult"] = batch_result_to_dict(event.batch_result)
    if hasattr(event, "node_state") and event.HasField("node_state"):
        data["nodeState"] = node_state_to_dict(event.node_state)
    if hasattr(event, "task_state") and event.HasField("task_state"):
        data["taskState"] = {
            "taskId": event.task_state.task_id,
            "goal": event.task_state.goal,
            "successCriterion": event.task_state.success_criterion,
            "status": event.task_state.status,
            "tasks": [task_summary_to_dict(t) for t in event.task_state.tasks],
        }
    return data


def task_summary_to_dict(task: Any) -> dict[str, Any]:
    data: dict[str, Any] = {
        "taskId": task.task_id,
        "goal": task.goal,
        "successCriterion": task.success_criterion,
        "status": task.status,
        "statusReason": task.status_reason,
        "messageIds": list(task.message_ids),
        "planIds": list(task.plan_ids),
    }
    if task.status_reason and task.status.lower() in {"failed", "timeout", "canceled", "cancelled", "aborted"}:
        info = classify_error_detail(task.status_reason)
        data["statusReason"] = info["error"]
        data["reasonKey"] = info["summary"]
        if "summaryParams" in info:
            data["reasonParams"] = info["summaryParams"]
    return data


def voice_event_to_dict(event: Any) -> dict[str, Any]:
    if event is None:
        return {
            "kindId": -1,
            "kind": "empty",
            "sessionId": "",
            "text": "",
            "userId": "",
            "confidence": 0.0,
            "error": "",
            "statusMessage": "",
            "timestampMs": 0,
        }
    data: dict[str, Any] = {
        "kindId": int(event.event_kind),
        "kind": VOICE_EVENT_NAMES.get(event.event_kind, f"unknown_{event.event_kind}"),
        "sessionId": event.session_id,
        "text": event.text,
        "userId": event.user_id,
        "confidence": float(event.confidence),
        "error": event.error,
        "statusMessage": event.status_message,
        "timestampMs": int(event.timestamp_ms),
    }
    if data["kind"] == "tts_done" and "skipped" in event.status_message.lower():
        data["statusMessage"] = "tts skipped"
        data["errorInfo"] = classify_error_detail("tts error")
    if event.error:
        info = classify_error_detail(event.error)
        data.update(error=info["error"], errorInfo=info)
    if event.HasField("pilot"):
        data["pilot"] = pilot_event_to_dict(event.pilot)
    return data


def plan_to_dict(plan: Any) -> dict[str, Any]:
    return {
        "planId": plan.plan_id,
        "sessionId": plan.session_id,
        "round": int(plan.round),
        "rootIndex": int(plan.root_index),
        "nodes": [node_to_dict(i, node) for i, node in enumerate(plan.nodes)],
        "calls": [
            call_to_dict(node.call)
            for node in plan.nodes
            if node.HasField("call") and node.call.contract_id
        ],
    }


def node_to_dict(index: int, node: Any) -> dict[str, Any]:
    out = {
        "index": index,
        "kindId": int(node.node_kind),
        "kind": NODE_KIND_NAMES.get(node.node_kind, f"kind_{node.node_kind}"),
        "children": [int(child) for child in node.children],
        "opId": getattr(node, "op_id", ""),
        "description": getattr(node, "description", ""),
    }
    if node.HasField("call"):
        out["call"] = call_to_dict(node.call)
    condition = getattr(node, "condition_json", "")
    if condition:
        out["conditionJson"] = condition
        # _safe_json returns the raw string on bad JSON, never None.
        parsed = _safe_json(condition)
        if not isinstance(parsed, str):
            out["condition"] = parsed
    bind = getattr(node, "bind", "")
    if bind:
        out["bind"] = bind
    repeat_count = int(getattr(node, "repeat_count", 0))
    if repeat_count:
        out["repeatCount"] = repeat_count
    max_iterations = int(getattr(node, "max_iterations", 0))
    if max_iterations:
        out["maxIterations"] = max_iterations
    return out


def call_to_dict(call: Any) -> dict[str, Any]:
    return {
        "callId": call.call_id,
        "providerId": call.provider_id,
        "contractId": call.contract_id,
        "name": call.contract_id.rsplit("/", 1)[-1] if call.contract_id else "",
        "argsRaw": call.args_json,
        "args": _safe_json(call.args_json),
    }


def batch_result_to_dict(result: Any) -> dict[str, Any]:
    return {
        "planId": result.plan_id,
        "sessionId": result.session_id,
        "round": int(result.round),
        "anyFailed": bool(result.any_failed),
        "results": [node_state_to_dict(item) for item in result.results],
    }


def node_state_to_dict(state: Any) -> dict[str, Any]:
    out = {
        "planId": state.plan_id,
        "nodeIndex": int(state.node_index),
        "nodeKindId": int(state.node_kind),
        "nodeKind": NODE_KIND_NAMES.get(state.node_kind, f"kind_{state.node_kind}"),
        "stateId": int(state.state),
        "state": RTDL_NODE_STATE_NAMES.get(state.state, str(state.state)),
        "operatorDetail": state.operator_detail,
        "opId": getattr(state, "op_id", ""),
        "description": getattr(state, "description", ""),
    }
    if state.HasField("leaf_result"):
        out["leafResult"] = call_result_to_dict(state.leaf_result)
    return out


def call_result_to_dict(result: Any) -> dict[str, Any]:
    return {
        "callId": result.call_id,
        "providerId": result.provider_id,
        "contractId": result.contract_id,
        "name": result.contract_id.rsplit("/", 1)[-1] if result.contract_id else "",
        "success": bool(result.success),
        "output": result.output,
        "error": result.error,
    }
