"""ARQ worker lifecycle hooks and WorkerSettings configuration."""

from __future__ import annotations

from typing import Any

from app.clients.gemini import GeminiClient
from app.clients.shopify import ShopifyClient
from app.clients.whatsapp import WhatsAppClient
from app.config import get_settings
from app.db.session import dispose_engine, get_session_factory
from app.logging import configure_logging
from app.redis_client import create_redis_client, get_arq_redis_settings
from app.worker.tasks import process_inbound_message


async def on_startup(ctx: dict[str, Any]) -> None:
    """Initialize shared clients, database session factory, and Redis in worker ctx."""
    settings = get_settings()
    configure_logging(settings.log_level)

    ctx["settings"] = settings
    ctx["redis"] = create_redis_client(settings.redis_url)
    ctx["session_factory"] = get_session_factory()
    ctx["whatsapp"] = WhatsAppClient()
    ctx["shopify"] = ShopifyClient()
    ctx["gemini"] = GeminiClient()


async def on_shutdown(ctx: dict[str, Any]) -> None:
    """Gracefully close clients, Redis connection, and database engine."""
    whatsapp = ctx.get("whatsapp")
    if whatsapp is not None:
        await whatsapp.aclose()

    shopify = ctx.get("shopify")
    if shopify is not None:
        await shopify.aclose()

    redis = ctx.get("redis")
    if redis is not None:
        if hasattr(redis, "aclose"):
            await redis.aclose()
        elif hasattr(redis, "close"):
            await redis.close()

    await dispose_engine()


class WorkerSettings:
    """ARQ worker configuration for WhatsApp Commerce AI Agent."""

    functions = [process_inbound_message]
    redis_settings = get_arq_redis_settings()
    on_startup = on_startup
    on_shutdown = on_shutdown
    max_jobs = 10
    job_timeout = 120
