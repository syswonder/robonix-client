"""Unit tests for Pilot runtime model/effort overrides, telemetry codec, and error mapping."""

from __future__ import annotations

import json

from robonix_client import error_utils, pilot_transport, proto_codecs, transport
from robonix_client.proto import pilot_pb2


def test_client_settings_parses_runtime_overrides():
    settings = transport.ClientSettings.from_payload(
        {
            "atlasEndpoint": "100.117.99.116:50051",
            "sessionId": "sess-1",
            "modelId": "deepseek-v4-pro",
            "reasoningEffort": "LOW",
            "temperature": "0.4",
            "maxTokens": "4096",
        }
    )
    assert settings.model_id == "deepseek-v4-pro"
    assert settings.reasoning_effort == "low"
    assert settings.temperature == 0.4
    assert settings.max_tokens == 4096


def test_build_text_task_includes_pilot_telemetry_and_runtime_overrides():
    settings = transport.ClientSettings(
        session_id="sess-2",
        model_id="deepseek-flash",
        reasoning_effort="none",
        temperature=0.2,
        max_tokens=2048,
    )
    task = pilot_transport.build_text_task(settings, "hello")
    ctx = json.loads(task.context_json)
    assert ctx["pilot_telemetry"] is True
    assert ctx["model_id"] == "deepseek-flash"
    assert ctx["reasoning_effort"] == "none"
    assert ctx["temperature"] == 0.2
    assert ctx["max_tokens"] == 2048


def test_build_voice_context_includes_runtime_overrides():
    settings = transport.ClientSettings(model_id="deepseek-v4-pro", reasoning_effort="low")
    ctx = pilot_transport.build_voice_context(steer=False, settings=settings)
    assert ctx["pilot_telemetry"] is True
    assert ctx["model_id"] == "deepseek-v4-pro"
    assert ctx["reasoning_effort"] == "low"


def test_pilot_meta_status_decodes_to_pilot_meta_event():
    payload = {
        "type": "pilot_runtime",
        "model": {"id": "deepseek-flash", "model": "deepseek-flash", "provider": "deepseek"},
        "context": {"window_tokens": 131072, "used_tokens": 12000, "used_pct": 9.2},
        "telemetry": {"tokens_per_sec": 48.5, "ttft_ms": 420, "cache_hit_pct": 80.0, "health": "stable"},
    }
    evt = pilot_pb2.PilotEvent(
        event_kind=3,
        session_id="sess-3",
        status=pilot_pb2.SessionStatusEvent(
            session_id="sess-3",
            state=0,
            message="__robonix_pilot_meta__:" + json.dumps(payload),
        ),
    )
    decoded = proto_codecs.pilot_event_to_dict(evt)
    assert decoded["kind"] == "pilot_meta"
    assert decoded["meta"]["model"]["id"] == "deepseek-flash"
    assert decoded["meta"]["telemetry"]["tokens_per_sec"] == 48.5
    assert decoded["status"]["message"] == ""


def test_error_utils_classifies_output_limit_and_context_window():
    out = error_utils.classify_error_detail(
        "Model 'deepseek-flash' hit its output limit before finishing the plan after 3 retries.",
        code="UNAVAILABLE",
    )
    assert out["category"] == "vlm_output_limit"
    ctx_err = error_utils.classify_error_detail(
        "VLM context window exceeded", code="RESOURCE_EXHAUSTED"
    )
    assert ctx_err["category"] == "vlm_context_limit"
    cfg_err = error_utils.classify_error_detail(
        "catalog model 'foo' requires environment variable FOO_KEY", code="INVALID_ARGUMENT"
    )
    assert cfg_err["category"] == "vlm_config"
def test_pilot_runtime_endpoint_treats_deadline_exceeded_as_transient(monkeypatch):
    from fastapi.testclient import TestClient
    from robonix_client import app as client_app

    async def boom(*_args, **_kwargs):
        raise RuntimeError("DEADLINE_EXCEEDED")

    monkeypatch.setattr(client_app, "inspect_pilot_runtime", boom)
    with TestClient(client_app.app) as client:
        resp = client.post("/api/pilot/runtime", json={"settings": {"sessionId": "sess-timeout"}, "applyConfig": False})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is False
    assert body["supported"] is None
    assert body["transient"] is True
    assert "DEADLINE_EXCEEDED" in body["error"]


def test_pilot_control_supported_distinguishes_transient_offline_from_unsupported(monkeypatch):
    import asyncio
    from types import SimpleNamespace

    async def atlas_down(_endpoint):
        raise RuntimeError("atlas unreachable")

    monkeypatch.setattr(transport, "query_atlas", atlas_down)
    settings = transport.ClientSettings(atlas_endpoint="127.0.0.1:50051")
    assert asyncio.run(pilot_transport.pilot_control_supported(settings)) is None

    async def no_pilot(_endpoint):
        return [SimpleNamespace(capabilities=[SimpleNamespace(contract_id="robonix/service/map", description="")])]

    monkeypatch.setattr(transport, "query_atlas", no_pilot)
    assert asyncio.run(pilot_transport.pilot_control_supported(settings)) is None

    async def old_pilot(_endpoint):
        return [SimpleNamespace(capabilities=[SimpleNamespace(contract_id="robonix/system/pilot", description="legacy")])]

    monkeypatch.setattr(transport, "query_atlas", old_pilot)
    assert asyncio.run(pilot_transport.pilot_control_supported(settings)) is False

    async def new_pilot(_endpoint):
        return [SimpleNamespace(capabilities=[SimpleNamespace(contract_id="robonix/system/pilot", description="pilot_control_v1")])]

    monkeypatch.setattr(transport, "query_atlas", new_pilot)
    assert asyncio.run(pilot_transport.pilot_control_supported(settings)) is True
