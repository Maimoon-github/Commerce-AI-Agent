"""FastAPI application entrypoint, lifespan resource management, CORS, and routers."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
import logging

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api import admin, webhook, ws
from app.clients.shopify import ShopifyClient
from app.clients.whatsapp import WhatsAppClient
from app.config import get_settings
from app.db.session import dispose_engine
from app.logging import configure_logging
from app.redis_client import create_arq_pool, create_redis_client

logger = logging.getLogger(__name__)


async def _close_async_resource(resource: object) -> None:
    """Close an async Redis or ARQ pool cleanly across redis-py/arq versions."""
    if resource is None:
        return
    if hasattr(resource, "aclose"):
        await resource.aclose()
    elif hasattr(resource, "close"):
        await resource.close()


async def _shutdown_resources(app: FastAPI) -> None:
    """Independently close all initialized lifespan resources without masking errors."""
    for attr_name in ("whatsapp_client", "shopify_client"):
        client = getattr(app.state, attr_name, None)
        if client is not None:
            try:
                await client.aclose()
            except Exception:
                logger.warning("Failed closing %s during shutdown", attr_name, exc_info=True)

    for attr_name in ("arq_pool", "redis"):
        resource = getattr(app.state, attr_name, None)
        if resource is not None:
            try:
                await _close_async_resource(resource)
            except Exception:
                logger.warning("Failed closing %s during shutdown", attr_name, exc_info=True)

    try:
        await dispose_engine()
    except Exception:
        logger.warning("Failed disposing DB engine during shutdown", exc_info=True)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Initialize shared Redis, ARQ, WhatsApp, and Shopify clients and clean up on shutdown."""
    settings = get_settings()
    configure_logging(settings.log_level)

    app.state.redis = None
    app.state.arq_pool = None
    app.state.whatsapp_client = None
    app.state.shopify_client = None

    try:
        app.state.redis = create_redis_client(settings.redis_url)
        app.state.arq_pool = await create_arq_pool(settings.redis_url)
        app.state.whatsapp_client = WhatsAppClient()
        app.state.shopify_client = ShopifyClient()
    except Exception:
        await _shutdown_resources(app)
        raise

    try:
        yield
    finally:
        await _shutdown_resources(app)


def create_app() -> FastAPI:
    """Create and configure the FastAPI application instance."""
    settings = get_settings()
    application = FastAPI(
        title="WhatsApp Commerce AI Agent",
        lifespan=lifespan,
    )

    application.add_middleware(
        CORSMiddleware,
        allow_origins=settings.cors_origins_list,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @application.get("/health")
    async def health() -> dict[str, str]:
        """Liveness health check endpoint."""
        return {"status": "ok"}

    application.include_router(webhook.router)
    application.include_router(admin.router)
    application.include_router(ws.router)

    return application


app = create_app()
