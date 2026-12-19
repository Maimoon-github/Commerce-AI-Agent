"""Async Meta WhatsApp Cloud API client with transient-only Tenacity retries."""

from __future__ import annotations

from typing import Any

import httpx
from tenacity import (
    retry,
    retry_if_exception,
    stop_after_attempt,
    wait_exponential_jitter,
)

from app.config import get_settings


def _is_retryable_error(exc: BaseException) -> bool:
    """Return True only for transport/timeout errors, HTTP 429, or HTTP 5xx."""
    if isinstance(exc, (httpx.TransportError, httpx.TimeoutException)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        status_code = exc.response.status_code
        return status_code == 429 or status_code >= 500
    return False


class WhatsAppClient:
    """Shared async client for sending outbound WhatsApp messages via Meta Cloud API."""

    BASE_URL = "https://graph.facebook.com"

    def __init__(
        self,
        *,
        access_token: str | None = None,
        phone_number_id: str | None = None,
        api_version: str | None = None,
        client: httpx.AsyncClient | None = None,
        timeout: float = 15.0,
    ) -> None:
        settings = get_settings()
        self.access_token = (
            settings.meta_access_token if access_token is None else access_token
        )
        self.phone_number_id = (
            settings.meta_phone_number_id
            if phone_number_id is None
            else phone_number_id
        )
        self.api_version = (
            settings.meta_api_version if api_version is None else api_version
        )
        self._owns_client = client is None
        self._client = client if client is not None else httpx.AsyncClient(timeout=timeout)

    async def __aenter__(self) -> WhatsAppClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    @retry(
        retry=retry_if_exception(_is_retryable_error),
        stop=stop_after_attempt(3),
        wait=wait_exponential_jitter(initial=0.5, max=4.0),
        reraise=True,
    )
    async def send_text_message(self, to_phone: str, body: str) -> dict[str, Any]:
        """Send a plain-text WhatsApp message to an E.164 recipient number."""
        url = (
            f"{self.BASE_URL}/{self.api_version}/"
            f"{self.phone_number_id}/messages"
        )
        headers = {
            "Authorization": f"Bearer {self.access_token}",
            "Content-Type": "application/json",
        }
        payload = {
            "messaging_product": "whatsapp",
            "to": to_phone,
            "type": "text",
            "text": {"body": body},
        }
        response = await self._client.post(url, json=payload, headers=headers)
        response.raise_for_status()
        return response.json() if response.content else {}

    async def aclose(self) -> None:
        """Close the underlying HTTP client only if owned by this instance."""
        if self._owns_client:
            await self._client.aclose()
