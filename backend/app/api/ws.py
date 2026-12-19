"""Authenticated WebSocket endpoint forwarding Redis Pub/Sub events to the dashboard."""

from __future__ import annotations

import logging

from fastapi import APIRouter, WebSocket, WebSocketDisconnect

from app.api.deps import authenticate_ws_token
from app.redis_client import subscribe_events

logger = logging.getLogger(__name__)

router = APIRouter(tags=["ws"])


@router.websocket("/api/admin/ws")
async def admin_events_ws(websocket: WebSocket) -> None:
    """Authenticate WS handshake before accept() and stream Redis Pub/Sub events."""
    claims = authenticate_ws_token(websocket)
    if claims is None:
        await websocket.close(code=1008)
        return

    await websocket.accept()
    redis = websocket.app.state.redis

    try:
        async for event in subscribe_events(redis):
            await websocket.send_json(event)
    except WebSocketDisconnect:
        logger.debug("Admin WebSocket client disconnected")
