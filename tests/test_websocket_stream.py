import asyncio
import unittest
from unittest.mock import AsyncMock

from fastapi import WebSocketDisconnect

from robonix_client.websocket_stream import relay_events


class WebSocketRelayTest(unittest.IsolatedAsyncioTestCase):
    async def test_silent_upstream_closes_on_browser_disconnect_or_handler_cancellation(self):
        for reason in ('browser_disconnect', 'handler_cancel'):
            with self.subTest(reason=reason):
                started, closed = asyncio.Event(), asyncio.Event()
                messages = asyncio.Queue()
                ws = AsyncMock()
                ws.receive.side_effect = messages.get
                async def events():
                    try:
                        started.set()
                        await asyncio.Event().wait()
                        yield {}
                    finally:
                        closed.set()
                task = asyncio.create_task(relay_events(ws, events()))
                await asyncio.wait_for(started.wait(), 1)
                if reason == 'browser_disconnect':
                    await messages.put({'type': 'websocket.disconnect'})
                    error = WebSocketDisconnect
                else:
                    task.cancel()
                    error = asyncio.CancelledError
                with self.assertRaises(error):
                    await asyncio.wait_for(task, 1)
                self.assertTrue(closed.is_set())

    async def test_forwards_events_and_propagates_upstream_error_after_cleanup(self):
        ws = AsyncMock()
        ws.receive.side_effect = asyncio.Queue().get
        closed = asyncio.Event()
        async def events():
            try:
                yield {'type': 'ready'}
                raise ValueError('provider failed')
            finally:
                closed.set()
        with self.assertRaisesRegex(ValueError, 'provider failed'):
            await relay_events(ws, events())
        ws.send_json.assert_awaited_once_with({'type': 'ready'})
        self.assertTrue(closed.is_set())
