from __future__ import annotations

import asyncio
import os
import time
import unittest
import unittest.mock

import robonix_client.app as client_app


class AppLifecycleTest(unittest.TestCase):
    def test_shutdown_stops_reverse_bridge_before_owned_audio_server(self):
        events: list[str] = []

        class FakeReverseBridge:
            def stop(self) -> None:
                events.append("reverse")

        with (
            unittest.mock.patch.object(client_app, "_reverse_audio", FakeReverseBridge()),
            unittest.mock.patch.object(
                client_app.audio_server_control, "stop",
                lambda: events.append("server"),
            ),
        ):
            asyncio.run(client_app.stop_client_audio())

        self.assertEqual(events, ["reverse", "server"])
        self.assertIsNone(client_app._reverse_audio)

    def test_shutdown_stops_owned_audio_server_when_reverse_bridge_fails(self):
        events: list[str] = []

        class FailingReverseBridge:
            def stop(self) -> None:
                events.append("reverse")
                raise RuntimeError("reverse stop failed")

        with (
            unittest.mock.patch.object(client_app, "_reverse_audio", FailingReverseBridge()),
            unittest.mock.patch.object(
                client_app.audio_server_control, "stop",
                lambda: events.append("server"),
            ),
        ):
            with self.assertRaises(RuntimeError) as ctx:
                asyncio.run(client_app.stop_client_audio())
        self.assertEqual(str(ctx.exception), "reverse stop failed")

        self.assertEqual(events, ["reverse", "server"])
        self.assertIsNone(client_app._reverse_audio)

    def test_nonblocking_logging_guard_never_blocks_on_stalled_stream(self):
        import logging

        read_fd, write_fd = os.pipe()
        writer_stream = os.fdopen(write_fd, "w", buffering=1)
        test_logger = logging.getLogger("robonix_client.test_stalled_log")
        test_logger.handlers.clear()
        test_logger.propagate = False
        test_logger.setLevel(logging.INFO)
        stream_handler = logging.StreamHandler(writer_stream)
        test_logger.addHandler(stream_handler)

        with unittest.mock.patch.object(client_app.sys, "stderr", writer_stream):
            try:
                t0 = time.monotonic()
                with client_app._NonBlockingLoggingGuard(
                    logger_names=("robonix_client.test_stalled_log",), maxsize=8
                ):
                    payload = "x" * 2048
                    for i in range(100):
                        test_logger.info("line-%d %s", i, payload)
                elapsed = time.monotonic() - t0
                self.assertLess(elapsed, 1.5)
                self.assertEqual(test_logger.handlers, [stream_handler])
            finally:
                test_logger.handlers.clear()
                os.close(read_fd)
                writer_stream.close()

    def test_nonblocking_logging_guard_preserves_access_formatter_args(self):
        import io
        import logging
        from uvicorn.logging import AccessFormatter

        buf = io.StringIO()
        test_logger = logging.getLogger("robonix_client.test_access_log")
        test_logger.handlers.clear()
        test_logger.propagate = False
        test_logger.setLevel(logging.INFO)
        handler = logging.StreamHandler(buf)
        handler.setFormatter(
            AccessFormatter('%(client_addr)s - "%(request_line)s" %(status_code)s'))
        test_logger.addHandler(handler)

        with unittest.mock.patch.object(client_app.sys, "stdout", buf):
            try:
                with client_app._NonBlockingLoggingGuard(
                    logger_names=("robonix_client.test_access_log",), maxsize=16
                ):
                    test_logger.info(
                        '%s - "%s %s HTTP/%s" %d',
                        "127.0.0.1:1234", "POST",
                        "/api/gateway/v1/controllers/c1/command", "1.1", 204,
                    )
                    deadline = time.monotonic() + 1.0
                    while not buf.getvalue() and time.monotonic() < deadline:
                        time.sleep(0.01)
                self.assertIn(
                    '"POST /api/gateway/v1/controllers/c1/command HTTP/1.1" 204',
                    buf.getvalue())
            finally:
                test_logger.handlers.clear()


if __name__ == "__main__":
    unittest.main()
