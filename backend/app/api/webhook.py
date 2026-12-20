"""Meta WhatsApp Cloud API webhook verification and fast-ack ingestion endpoints."""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
from typing import Any

from arq import ArqRedis
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import PlainTextResponse
from redis.asyncio import Redis

from app.api.deps import get_arq_pool, get_redis
from app.config import get_settings
from app.redis_client import deduplicate_wamid, delete_wamid_dedup

logger = logging.getLogger(__name__)

router = APIRouter(tags=["webhook"])


def _extract_message_body(message: dict[str, Any]) -> str:
    """Extract readable text from standard and interactive WhatsApp message payloads."""
    text_obj = message.get("text")
    if isinstance(text_obj, dict):
        body = text_obj.get("body")
        if isinstance(body, str) and body.strip():
            return body.strip()

    button_obj = message.get("button")
    if isinstance(button_obj, dict):
        for key in ("text", "payload"):
            val = button_obj.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()

    interactive_obj = message.get("interactive")
    if isinstance(interactive_obj, dict):
        for reply_key in ("button_reply", "list_reply"):
            reply_obj = interactive_obj.get(reply_key)
            if isinstance(reply_obj, dict):
                for field in ("title", "id"):
                    val = reply_obj.get(field)
                    if isinstance(val, str) and val.strip():
                        return val.strip()

    for media_key in ("image", "video", "document", "audio", "sticker"):
        media_obj = message.get(media_key)
        if isinstance(media_obj, dict):
            caption = media_obj.get("caption")
            if isinstance(caption, str) and caption.strip():
                return caption.strip()

    top_caption = message.get("caption")
    if isinstance(top_caption, str) and top_caption.strip():
        return top_caption.strip()

    msg_type = message.get("type")
    if isinstance(msg_type, str) and msg_type.strip():
        return f"[{msg_type.strip()}]"
    return ""


def _verify_meta_signature(raw_body: bytes, signature_header: str | None, app_secret: str) -> None:
    """Validate X-Hub-Signature-256 HMAC-SHA256 digest in constant time (fail closed)."""
    if not app_secret:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Webhook app secret is not configured",
        )
    if not signature_header or not signature_header.startswith("sha256="):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or malformed X-Hub-Signature-256 header",
        )

    provided_digest = signature_header[len("sha256=") :].strip().lower()
    expected_digest = hmac.new(
        app_secret.encode("utf-8"),
        raw_body,
        hashlib.sha256,
    ).hexdigest()

    if not hmac.compare_digest(provided_digest, expected_digest):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Invalid webhook signature",
        )


@router.get("/webhook")
async def verify_webhook(
    hub_mode: str = Query(default="", alias="hub.mode"),
    hub_verify_token: str = Query(default="", alias="hub.verify_token"),
    hub_challenge: str = Query(default="", alias="hub.challenge"),
) -> PlainTextResponse:
    """Respond to Meta webhook subscription verification challenges."""
    settings = get_settings()
    if (
        hub_mode == "subscribe"
        and bool(settings.meta_verify_token)
        and hmac.compare_digest(hub_verify_token, settings.meta_verify_token)
    ):
        return PlainTextResponse(content=hub_challenge)

    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Webhook verification failed",
    )


@router.post("/webhook")
async def receive_webhook(
    request: Request,
    redis: Redis = Depends(get_redis),
    arq_pool: ArqRedis = Depends(get_arq_pool),
) -> dict[str, Any]:
    """Verify Meta HMAC signature, deduplicate wamid, enqueue ARQ job, and ack 200 OK."""
    settings = get_settings()
    max_bytes = settings.webhook_max_body_bytes
    content_length_raw = request.headers.get("content-length")
    if content_length_raw is not None:
        try:
            content_length = int(content_length_raw.strip())
        except ValueError:
            content_length = -1
        if content_length > max_bytes:
            raise HTTPException(
                status_code=413,
                detail="Webhook payload exceeds maximum allowed size",
            )

    chunks: list[bytes] = []
    total_bytes = 0
    async for chunk in request.stream():
        total_bytes += len(chunk)
        if total_bytes > max_bytes:
            raise HTTPException(
                status_code=413,
                detail="Webhook payload exceeds maximum allowed size",
            )
        chunks.append(chunk)
    raw_body = b"".join(chunks)

    _verify_meta_signature(
        raw_body,
        request.headers.get("X-Hub-Signature-256"),
        settings.meta_app_secret,
    )

    try:
        payload = json.loads(raw_body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid JSON payload",
        ) from exc

    if not isinstance(payload, dict):
        return {"status": "ok", "enqueued": 0}

    enqueued = 0
    entries = payload.get("entry")
    if not isinstance(entries, list):
        return {"status": "ok", "enqueued": 0}

    for entry in entries:
        if not isinstance(entry, dict):
            continue
        changes = entry.get("changes")
        if not isinstance(changes, list):
            continue
        for change in changes:
            if not isinstance(change, dict):
                continue
            value = change.get("value")
            if not isinstance(value, dict):
                continue
            messages = value.get("messages")
            if not isinstance(messages, list) or not messages:
                # Ignore status-only events (`statuses` without `messages`).
                continue

            for msg in messages:
                if not isinstance(msg, dict):
                    continue
                wamid = msg.get("id")
                from_phone = msg.get("from")
                if not isinstance(wamid, str) or not wamid.strip():
                    continue
                if not isinstance(from_phone, str) or not from_phone.strip():
                    continue

                wamid_clean = wamid.strip()
                from_clean = from_phone.strip()
                body = _extract_message_body(msg)

                is_new = await deduplicate_wamid(
                    redis,
                    wamid_clean,
                    ttl=settings.wamid_dedup_ttl_seconds,
                )
                if not is_new:
                    continue

                job_payload = {
                    "wa_message_id": wamid_clean,
                    "phone": from_clean,
                    "body": body,
                }
                try:
                    await arq_pool.enqueue_job("process_inbound_message", job_payload)
                except Exception as exc:
                    try:
                        await delete_wamid_dedup(redis, wamid_clean)
                    except Exception:
                        logger.warning(
                            "Failed cleaning wamid dedup key after enqueue error",
                            exc_info=True,
                        )
                    raise HTTPException(
                        status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                        detail="Failed to enqueue inbound message",
                    ) from exc
                enqueued += 1

    return {"status": "ok", "enqueued": enqueued}
