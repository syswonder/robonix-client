import unittest
from unittest.mock import patch

import grpc
from fastapi.testclient import TestClient

from robonix_client import app as app_module
from robonix_client.error_utils import classify_error_detail, classify_exception


class _FakeRpcError(grpc.aio.AioRpcError):
    def __init__(self, code: grpc.StatusCode, details: str):
        Exception.__init__(self, details)
        self._code = code
        self._details = details

    def code(self) -> grpc.StatusCode:
        return self._code

    def details(self) -> str:
        return self._details


class ErrorUtilsTest(unittest.TestCase):
    def test_private_provider_response_never_reaches_browser(self):
        private = "secret-token" * 500
        for detail in ("open VLM chat stream: HTTP 401 Unauthorized: " + private, private):
            out = classify_exception(_FakeRpcError(grpc.StatusCode.UNAUTHENTICATED, detail))
            self.assertNotIn("secret-token", str(out))
            self.assertLess(len(out["detail"]), 256)
            self.assertNotIn("retryable", out)

    def test_failed_precondition_preserves_dispatch_warning_without_raw_output(self):
        for reason, category in (
            ("The model returned an invalid plan", "rtdl"),
            ("The model connection dropped", "vlm_incomplete"),
            ("The model stopped responding", "vlm_incomplete"),
            ("The model reply was interrupted", "vlm_incomplete"),
            ("The model stream ended without a reply", "vlm_incomplete"),
        ):
            for state, warning in (
                ("The plan ended. Completed actions were not undone.", "Completed actions were not undone"),
                ("", "Actions may still be running"),
                ("Cancellation is unconfirmed. Actions may still be running.", "Actions may still be running"),
            ):
                with self.subTest(reason=reason, state=state):
                    detail = f"{reason} after dispatch. {state} Check execution results before asking to continue. PRIVATE_MARK"
                    rpc = _FakeRpcError(grpc.StatusCode.FAILED_PRECONDITION, detail)
                    for out in (classify_exception(rpc), classify_error_detail(detail)):
                        self.assertEqual(out["category"], category)
                        self.assertIn(warning, out["summary"])
                        self.assertNotIn("PRIVATE_MARK", str(out))

    def test_failed_precondition_only_reports_actual_turn_conflicts(self):
        for detail, category in (
            ("steer expected turn 1, but active turn is 2", "conflict"),
            ("no active turn or running plan exists for this session", "precondition"),
            ("unmet prerequisite PRIVATE_MARK", "precondition"),
        ):
            with self.subTest(detail=detail):
                out = classify_exception(_FakeRpcError(grpc.StatusCode.FAILED_PRECONDITION, detail))
                self.assertEqual(out["category"], category)
                self.assertEqual(out["code"], "FAILED_PRECONDITION")
                self.assertNotIn("PRIVATE_MARK", str(out))

    def test_incomplete_model_reply(self):
        for code, detail in (
            (grpc.StatusCode.INTERNAL, "Pilot: truncated JSON response (after 2 retries)"),
            (grpc.StatusCode.INTERNAL, "VLM stream chunk error: private connection details"),
            (grpc.StatusCode.UNAVAILABLE, "VLM response incomplete"),
        ):
            with self.subTest(detail=detail):
                out = classify_exception(_FakeRpcError(code, detail))
                self.assertEqual(out["category"], "vlm_incomplete")
                self.assertEqual(out["code"], code.name)
                self.assertEqual(out["summary"], "The model's reply was cut off")
                self.assertEqual(out["detail"], f"gRPC {code.name}: The model's reply was cut off")
                self.assertNotIn("private", str(out))

    def test_vlm_timeout_classification(self):
        err = _FakeRpcError(
            grpc.StatusCode.DEADLINE_EXCEEDED,
            "Pilot SubmitTask: open VLM chat stream: no response within 30.0s",
        )
        out = classify_exception(err)
        self.assertEqual(out["category"], "vlm_timeout")
        self.assertEqual(out["code"], "DEADLINE_EXCEEDED")
        self.assertEqual(out["summary"], "VLM request timed out ({seconds}s)")
        self.assertEqual(out["summaryParams"], {"seconds": "30.0"})
        self.assertIn("no response within 30.0s", out["detail"])

    def test_vlm_http_status_classifications(self):
        cases = [
            (grpc.StatusCode.RESOURCE_EXHAUSTED, "open VLM chat stream: HTTP 429: rate limit", "vlm_http"),
            (grpc.StatusCode.UNAUTHENTICATED, "open VLM chat stream: HTTP 401: invalid key", "auth"),
            (grpc.StatusCode.INVALID_ARGUMENT, "open VLM chat stream: HTTP 400: bad schema", "vlm_http"),
            (grpc.StatusCode.UNAVAILABLE, "open VLM chat stream: HTTP 503: upstream down", "vlm_http"),
        ]
        for code, msg, expected_category in cases:
            out = classify_error_detail(msg, code=code.name)
            self.assertEqual(out["category"], expected_category)

    def test_rtdl_and_service_unavailable_and_voice(self):
        rtdl = classify_error_detail("tool_calls in RTDL mode: look_around", code="INTERNAL")
        self.assertEqual(rtdl["category"], "rtdl")

        atlas = classify_error_detail("cannot reach Executor via atlas: Atlas offline", code="UNAVAILABLE")
        self.assertEqual(atlas["category"], "service_unavailable")
        self.assertEqual(atlas["summary"], "Atlas service registry is offline")

        asr = classify_error_detail("asr error: mic capture failed")
        self.assertEqual(asr["category"], "voice")
        self.assertEqual(asr["summary"], "Speech recognition (ASR) failed")

        ownership_unavailable = classify_error_detail(
            "cannot check Pilot session ownership",
            code="UNAVAILABLE",
        )
        self.assertEqual(ownership_unavailable["category"], "service_unavailable")

        ownership_denied = classify_error_detail(
            "session 's1' is owned by another user",
            code="PERMISSION_DENIED",
        )
        self.assertEqual(ownership_denied["category"], "auth")

    def test_task_and_speech_errors_do_not_echo_diagnostics(self):
        import liaison_pb2
        import pilot_pb2
        from robonix_client.proto_codecs import task_summary_to_dict, voice_event_to_dict

        task = pilot_pb2.TaskSummary(status="failed", status_reason="HTTP 503 PRIVATE_MARK")
        voice = liaison_pb2.VoiceEvent(event_kind=8, status_message="tts skipped: tts error: PRIVATE_MARK")
        summary = task_summary_to_dict(task)
        self.assertNotIn("PRIVATE_MARK", str(summary))
        self.assertEqual(summary["reasonParams"], {"status": 503})
        self.assertEqual(summary["reasonKey"], "VLM upstream service error (HTTP {status})")
        self.assertNotIn("PRIVATE_MARK", str(voice_event_to_dict(voice)))
        self.assertEqual(voice_event_to_dict(voice)["errorInfo"]["category"], "voice")

    def test_voice_event_dict_includes_structured_error_info(self):
        import liaison_pb2
        from robonix_client.proto_codecs import voice_event_to_dict

        event = liaison_pb2.VoiceEvent(
            event_kind=10,
            session_id="s1",
            error="Pilot stream error: open VLM chat stream: no response within 20.0s",
        )
        out = voice_event_to_dict(event)
        self.assertEqual(out["errorInfo"]["category"], "vlm_timeout")
        self.assertEqual(out["errorInfo"]["summaryParams"], {"seconds": "20.0"})

    def test_ws_task_returns_structured_error_on_rpc_failure(self):
        async def failing_submit(*args, **kwargs):
            raise _FakeRpcError(
                grpc.StatusCode.DEADLINE_EXCEEDED,
                "open VLM chat stream: no response within 45.0s",
            )
            yield  # pragma: no cover

        with patch.object(app_module, "submit_text", failing_submit):
            client = TestClient(app_module.app)
            with client.websocket_connect("/ws/task") as ws:
                ws.send_json({"text": "hello", "settings": {"sessionId": "s1"}})
                accepted = ws.receive_json()
                self.assertEqual(accepted["type"], "accepted")
                err = ws.receive_json()
                self.assertEqual(err["type"], "error")
                self.assertEqual(err["code"], "DEADLINE_EXCEEDED")
                self.assertEqual(err["category"], "vlm_timeout")
                self.assertEqual(err["summaryParams"], {"seconds": "45.0"})
                self.assertIn("45.0s", err["detail"])


if __name__ == "__main__":
    unittest.main()
