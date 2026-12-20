"""Authenticated WebSocket endpoint forwarding Redis Pub/Sub events to the dashboard."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import authenticate_ws_token, get_db
from app.redis_client import subscribe_events

logger = logging.getLogger(__name__)

router = APIRouter(tags=["ws"])


@router.websocket("/api/admin/ws")
async def admin_events_ws(
    websocket: WebSocket,
    db: AsyncSession = Depends(get_db),
) -> None:
    """Authenticate WS handshake before accept() and stream Redis Pub/Sub events."""
    claims = await authenticate_ws_token(websocket, db=db)
    if claims is None:
        await websocket.close(code=1008)
        return

    if hasattr(db, "commit"):
        await db.commit()

    exp_raw = claims.get("exp")
    remaining_seconds: float | None = None
    if isinstance(exp_raw, (int, float)):
        remaining_seconds = float(exp_raw) - time.time()
        if remaining_seconds <= 0:
            await websocket.close(code=1008)
            return

    await websocket.accept()
    redis = websocket.app.state.redis

    async def _forward_events() -> None:
        async with contextlib.aclosing(subscribe_events(redis)) as events:
            async for event in events:
                await websocket.send_json(event)

    async def _watch_disconnect() -> None:
        while True:
            await websocket.receive_text()

    async def _watch_expiry(delay: float) -> None:
        await asyncio.sleep(delay)
        await websocket.close(code=1008)

    tasks: list[asyncio.Task[None]] = [
        asyncio.create_task(_forward_events()),
        asyncio.create_task(_watch_disconnect()),
    ]
    if remaining_seconds is not None:
        tasks.append(asyncio.create_task(_watch_expiry(remaining_seconds)))

    try:
        done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        for task in done:
            if task.cancelled():
                continue
            exc = task.exception()
            if exc is not None and not isinstance(exc, (WebSocketDisconnect, asyncio.CancelledError)):
                raise exc
    except (WebSocketDisconnect, asyncio.CancelledError):
        logger.debug("Admin WebSocket client disconnected")
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
