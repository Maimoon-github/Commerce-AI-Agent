"""Async Redis helpers for wamid deduplication, per-phone locking, and Pub/Sub events."""

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from typing import Any
from uuid import uuid4

from arq import ArqRedis, create_pool
from arq.connections import RedisSettings
from redis.asyncio import Redis

from app.config import get_settings

logger = logging.getLogger(__name__)

EVENTS_CHANNEL = "commerce:events"

RELEASE_LOCK_SCRIPT = (
    "if redis.call('get', KEYS[1]) == ARGV[1] "
    "then return redis.call('del', KEYS[1]) "
    "else return 0 end"
)


def create_redis_client(
    url: str | None = None,
    socket_connect_timeout: float = 2.0,
    socket_timeout: float = 2.0,
) -> Redis:
    """Create an async Redis client decoding responses as UTF-8 strings."""
    target_url = url or get_settings().redis_url
    return Redis.from_url(
        target_url,
        decode_responses=True,
        socket_connect_timeout=socket_connect_timeout,
        socket_timeout=socket_timeout,
    )


def get_arq_redis_settings(url: str | None = None) -> RedisSettings:
    """Build ARQ RedisSettings from the configured Redis DSN."""
    target_url = url or get_settings().redis_url
    return RedisSettings.from_dsn(target_url)


async def create_arq_pool(url: str | None = None) -> ArqRedis:
    """Create an async ARQ Redis pool for enqueueing and inspecting jobs."""
    return await create_pool(get_arq_redis_settings(url))


async def deduplicate_wamid(
    redis: Redis,
    wamid: str,
    ttl: int = 86400,
) -> bool:
    """Atomically claim a WhatsApp message ID; return True if new, False if duplicate."""
    acquired = await redis.set(f"dedup:wamid:{wamid}", "1", nx=True, ex=ttl)
    return bool(acquired)


async def delete_wamid_dedup(redis: Redis, wamid: str) -> None:
    """Delete a claimed WhatsApp message ID deduplication key (e.g. on enqueue failure)."""
    await redis.delete(f"dedup:wamid:{wamid}")


def takeover_flag_key(e164_phone: str) -> str:
    """Return the Redis key storing fast-path human takeover state for a phone."""
    return f"takeover:phone:{e164_phone}"


async def set_takeover_flag(redis: Redis, phone: str, ttl: int = 300) -> None:
    """Set a short-lived Redis takeover flag so queued jobs observe takeover immediately."""
    await redis.set(takeover_flag_key(phone), "1", ex=ttl)


async def clear_takeover_flag(redis: Redis, phone: str) -> None:
    """Clear the Redis takeover flag when handing conversation back to the AI bot."""
    await redis.delete(takeover_flag_key(phone))


async def is_takeover_flag_set(redis: Redis, phone: str) -> bool:
    """Return True if the fast-path Redis takeover flag is currently set for the phone."""
    return (await redis.get(takeover_flag_key(phone))) is not None


async def _release_lock(redis: Redis, key: str, token: str) -> None:
    """Release lock only if the stored token still matches our ownership token."""
    try:
        await redis.eval(RELEASE_LOCK_SCRIPT, 1, key, token)
    except (AttributeError, NotImplementedError):
        # Fallback for minimal in-memory Redis test fakes that lack Lua eval support.
        current = await redis.get(key)
        if isinstance(current, bytes):
            current = current.decode("utf-8", errors="ignore")
        if current == token:
            await redis.delete(key)


@asynccontextmanager
async def phone_lock(
    redis: Redis,
    e164_phone: str,
    ttl: int = 60,
    wait_timeout: float = 30.0,
    poll_interval: float = 0.05,
) -> AsyncIterator[str]:
    """Serialize processing per customer E.164 phone using a token-guarded Redis lock."""
    key = f"lock:phone:{e164_phone}"
    token = str(uuid4())
    deadline = time.monotonic() + max(0.0, wait_timeout)

    while True:
        acquired = await redis.set(key, token, nx=True, ex=ttl)
        if acquired:
            break
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError(f"Timed out waiting for Redis phone lock '{key}'")
        await asyncio.sleep(min(poll_interval, remaining))

    try:
        yield token
    finally:
        await _release_lock(redis, key, token)


async def publish_event(
    redis: Redis,
    event_type: str,
    data: dict[str, Any],
) -> int:
    """Publish a structured JSON event envelope to the dashboard Pub/Sub channel."""
    envelope = {
        "type": event_type,
        "data": data,
        "timestamp": datetime.now(timezone.utc).isoformat(),
    }
    payload = json.dumps(envelope, default=str)
    receivers = await redis.publish(EVENTS_CHANNEL, payload)
    return int(receivers)


async def subscribe_events(
    redis: Redis,
    channel: str = EVENTS_CHANNEL,
) -> AsyncIterator[dict[str, Any]]:
    """Yield decoded JSON event dicts from Redis Pub/Sub and clean up on exit."""
    pubsub = redis.pubsub()
    await pubsub.subscribe(channel)
    try:
        async for raw_message in pubsub.listen():
            if not isinstance(raw_message, dict):
                continue
            if raw_message.get("type") != "message":
                continue

            raw_data = raw_message.get("data")
            if isinstance(raw_data, bytes):
                raw_data = raw_data.decode("utf-8", errors="replace")
            if not isinstance(raw_data, str):
                continue

            try:
                parsed = json.loads(raw_data)
            except json.JSONDecodeError:
                logger.warning("Skipping invalid JSON payload on channel %s", channel)
                continue

            if isinstance(parsed, dict):
                yield parsed
    finally:
        try:
            await pubsub.unsubscribe(channel)
        finally:
            if hasattr(pubsub, "aclose"):
                await pubsub.aclose()
            else:
                await pubsub.close()
