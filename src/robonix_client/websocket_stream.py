"""Release upstream streams promptly when a browser disconnects."""

import asyncio
from contextlib import aclosing
from typing import Any, AsyncGenerator

from fastapi import WebSocket, WebSocketDisconnect


async def relay_events(ws: WebSocket, events: AsyncGenerator[dict[str, Any], None]) -> None:
    async def send() -> None:
        async with aclosing(events):
            async for event in events:
                await ws.send_json(event)

    async def disconnected() -> None:
        while (await ws.receive())["type"] != "websocket.disconnect":
            pass

    sender = asyncio.create_task(send())
    receiver = asyncio.create_task(disconnected())
    try:
        done, _ = await asyncio.wait({sender, receiver}, return_when=asyncio.FIRST_COMPLETED)
        if sender in done:
            await sender
        else:
            await receiver
            raise WebSocketDisconnect()
    finally:
        sender.cancel()
        receiver.cancel()
        await asyncio.gather(sender, receiver, return_exceptions=True)
