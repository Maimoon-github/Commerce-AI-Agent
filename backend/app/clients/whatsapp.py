"""Async Meta WhatsApp Cloud API client with transient-only Tenacity retries."""

from __future__ import annotations

from typing import Any

import httpx
from tenacity import (
    RetryCallState,
    retry,
    retry_if_exception,
    stop_after_attempt,
    wait_exponential_jitter,
)

from app.config import get_settings

_FALLBACK_WAIT = wait_exponential_jitter(initial=0.5, max=4.0)


def _is_retryable_error(exc: BaseException) -> bool:
    """Return True only for pre-request connect errors, HTTP 429, or HTTP 5xx."""
    if isinstance(exc, (httpx.ConnectTimeout, httpx.ConnectError)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        status_code = exc.response.status_code
        return status_code == 429 or status_code >= 500
    return False


def _wait_with_retry_after(retry_state: RetryCallState) -> float:
    """Honor numeric Retry-After header (capped at 4.0s), falling back to exponential jitter."""
    outcome = retry_state.outcome
    if outcome is not None and outcome.failed:
        exc = outcome.exception()
        if isinstance(exc, httpx.HTTPStatusError):
            raw_retry_after = exc.response.headers.get("Retry-After")
            if raw_retry_after is not None:
                try:
                    seconds = float(raw_retry_after.strip())
                    if seconds >= 0:
                        return min(seconds, 4.0)
                except ValueError:
                    pass
    return _FALLBACK_WAIT(retry_state)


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
        wait=_wait_with_retry_after,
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
