"""Structured error classification for Chat task and voice WebSocket streams."""

from __future__ import annotations

import re
from typing import Any

import grpc

_HTTP_STATUS_RE = re.compile(r"\bHTTP\s+(\d{3})\b", re.IGNORECASE)
_SECONDS_RE = re.compile(r"within\s+([0-9]+(?:\.[0-9]+)?)s", re.IGNORECASE)


def _result(
    *,
    category: str,
    summary: str,
    code: str = "",
    summary_params: dict[str, Any] | None = None,
    detail_override: str = "",
) -> dict[str, Any]:
    # Only forward known diagnostics. Provider text may contain credentials or user input.
    detail = detail_override or summary.format(**(summary_params or {}))
    if not detail_override and category == "vlm_timeout" and summary_params:
        detail = f"open VLM chat stream: no response within {summary_params['seconds']}s"
    elif not detail_override and summary_params and "status" in summary_params:
        detail = f"open VLM chat stream: HTTP {summary_params['status']}"
    if code:
        detail = f"gRPC {code}: {detail}"
    payload: dict[str, Any] = {
        "error": summary.format(**(summary_params or {})),
        "summary": summary,
        "detail": detail,
        "code": code,
        "category": category,
    }
    if summary_params:
        payload["summaryParams"] = summary_params
    return payload


def classify_error_detail(detail: str, *, code: str = "") -> dict[str, Any]:
    """Classify a backend error string and optional gRPC status code."""
    clean = (detail or "")[:2048].strip()
    upper_code = (code or "").strip().upper()
    lowered = clean.lower()

    # Ignore the response body even when connected to an older Pilot.
    http_match = _HTTP_STATUS_RE.search(clean)
    if http_match:
        lowered = lowered[:http_match.end()]
    if any(marker in lowered for marker in (
        "vlm output limit", "hit its output limit", "output length limit",
    )):
        return _result(
            category="vlm_output_limit",
            summary="The model hit its output limit while thinking",
            code=upper_code,
        )
    if any(marker in lowered for marker in (
        "vlm context window exceeded", "context length exceeded", "maximum context length",
    )):
        return _result(
            category="vlm_context_limit",
            summary="Conversation exceeded the model's context window",
            code=upper_code,
        )
    if any(marker in lowered for marker in (
        "not in pilot model catalog", "requires environment variable", "robonix_llm_catalog is not configured",
    )):
        return _result(
            category="vlm_config",
            summary="Selected model is unavailable",
            code=upper_code,
        )
    if any(marker in lowered for marker in (
        "truncated json response", "vlm stream chunk error", "vlm response incomplete",
    )):
        return _result(
            category="vlm_incomplete",
            summary="The model's reply was cut off",
            code=upper_code,
        )
    if "no response within" in lowered:
        match = _SECONDS_RE.search(clean)
        if match and len(match.group(1)) <= 12:
            return _result(
                category="vlm_timeout",
                summary="VLM request timed out ({seconds}s)",
                summary_params={"seconds": match.group(1)},
                code=upper_code,
            )
        return _result(
            category="vlm_timeout",
            summary="VLM request timed out before responding",
            code=upper_code,
        )

    if "vlm stream idle timeout" in lowered:
        return _result(
            category="vlm_timeout",
            summary="VLM stream stalled and timed out",
            code=upper_code,
        )

    if http_match:
        status = int(http_match.group(1))
        if status in (401, 403):
            return _result(
                category="auth",
                summary="VLM authentication or permission failed (HTTP {status})",
                summary_params={"status": status},
                code=upper_code,
            )
        if status == 429:
            return _result(
                category="vlm_http",
                summary="VLM rate limit exceeded (HTTP 429)",
                code=upper_code,
            )
        if status in (400, 422):
            return _result(
                category="vlm_http",
                summary="VLM rejected the request (HTTP {status})",
                summary_params={"status": status},
                code=upper_code,
            )
        if status >= 500:
            return _result(
                category="vlm_http",
                summary="VLM upstream service error (HTTP {status})",
                summary_params={"status": status},
                code=upper_code,
            )
        return _result(
            category="vlm_http",
            summary="VLM request failed (HTTP {status})",
            summary_params={"status": status},
            code=upper_code,
        )

    if "open vlm chat stream" in lowered:
        return _result(
            category="vlm_network",
            summary="Failed to connect to VLM service",
            code=upper_code,
        )

    # Pilot can reject a plan or lose the stream after actions have started.
    # Keep the execution warning even for task history without a gRPC code.
    invalid = "invalid plan after dispatch." in lowered
    if invalid or any(reason in lowered for reason in (
        "model stopped responding after dispatch.",
        "model stream ended without a reply after dispatch.",
        "model reply was interrupted after dispatch.",
        "model connection dropped after dispatch.",
    )):
        if "the plan ended. completed actions were not undone." in lowered:
            summary = (
                "Invalid plan after dispatch. Completed actions were not undone. Check before retrying."
                if invalid
                else "Model reply interrupted after dispatch. Completed actions were not undone. Check before retrying."
            )
        else:
            summary = (
                "Invalid plan after dispatch. Actions may still be running. Check before retrying."
                if invalid
                else "Model reply interrupted after dispatch. Actions may still be running. Check before retrying."
            )
        return _result(
            category="rtdl" if invalid else "vlm_incomplete",
            summary=summary,
            code=upper_code,
        )

    if "tool_calls in rtdl mode" in lowered:
        return _result(
            category="rtdl",
            summary="Model emitted tool calls instead of valid RTDL",
            code=upper_code,
        )

    if any(token in lowered for token in ("rtdl", "meta op", "incremental plan mismatch")):
        return _result(
            category="rtdl",
            summary="Model output failed RTDL validation",
            code=upper_code,
        )

    if "atlas offline" in lowered:
        return _result(
            category="service_unavailable",
            summary="Atlas service registry is offline",
            code=upper_code,
        )

    if any(
        token in lowered
        for token in (
            "cannot reach executor",
            "executor eof",
            "executor transport failed",
        )
    ):
        return _result(
            category="service_unavailable",
            summary="Executor service is unreachable or disconnected",
            code=upper_code,
        )

    if "keystone" in lowered and (upper_code == "DEADLINE_EXCEEDED" or "timed out" in lowered):
        return _result(
            category="auth",
            summary="Keystone authentication timed out",
            code=upper_code,
        )

    if upper_code == "DEADLINE_EXCEEDED" or "timed out" in lowered:
        return _result(
            category="timeout",
            summary="Request timed out",
            code=upper_code,
        )

    if upper_code == "UNAUTHENTICATED" or "login session is required" in lowered:
        return _result(
            category="auth",
            summary="Login session is required",
            code=upper_code,
        )

    if upper_code == "PERMISSION_DENIED" or "access denied" in lowered or "owned by" in lowered:
        return _result(
            category="auth",
            summary="Permission denied for this session",
            code=upper_code,
        )

    if re.search(r"\bactive turn\b", lowered) and "no active turn" not in lowered:
        return _result(
            category="conflict",
            summary="Session state conflict with an active turn",
            code=upper_code,
        )

    if upper_code == "FAILED_PRECONDITION":
        return _result(
            category="precondition",
            summary="The operation's prerequisites are not met",
            code=upper_code,
        )

    if upper_code == "RESOURCE_EXHAUSTED":
        return _result(
            category="service_unavailable",
            summary="Service rate or capacity limit reached",
            code=upper_code,
        )

    if upper_code == "UNAVAILABLE" or any(
        token in lowered
        for token in (
            "no atlas provider",
            "does not offer",
            "control unavailable",
            "cannot check pilot session ownership",
        )
    ):
        return _result(
            category="service_unavailable",
            summary="Robonix service is unavailable",
            code=upper_code,
        )

    if "asr error" in lowered:
        return _result(
            category="voice",
            summary="Speech recognition (ASR) failed",
            code=upper_code,
        )

    if "tts error" in lowered:
        return _result(
            category="voice",
            summary="Speech synthesis (TTS) failed",
            code=upper_code,
        )

    if upper_code == "INVALID_ARGUMENT" or lowered == "empty task":
        return _result(
            category="validation",
            summary="Invalid task request",
            code=upper_code,
        )

    return _result(
        category="unknown",
        summary="Task failed",
        code=upper_code,
    )


def classify_exception(exc: Exception) -> dict[str, Any]:
    """Build a structured WebSocket error payload from an exception."""
    if isinstance(exc, grpc.aio.AioRpcError):
        code = exc.code().name
        details = (exc.details() or "").strip()
        return classify_error_detail(details, code=code)
    return classify_error_detail(str(exc))
