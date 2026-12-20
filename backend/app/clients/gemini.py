"""Google Gemini client using the official `google-genai` SDK.

Execution boundary: this module MUST NOT import or touch database, SQLAlchemy,
Shopify, Redis, or WhatsApp modules.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any

from google import genai
from google.genai import types
import httpx
from tenacity import (
    retry,
    retry_if_exception,
    stop_after_attempt,
    wait_exponential_jitter,
)

from app.config import get_settings

_RETRYABLE_STATUS_CODES = frozenset({429, 500, 502, 503, 504})


def _is_retryable_gemini_error(exc: BaseException) -> bool:
    """Return True strictly for transient Gemini/network/timeout errors (never 400/401/403/404)."""
    if isinstance(
        exc,
        (
            TimeoutError,
            asyncio.TimeoutError,
            ConnectionError,
            httpx.TimeoutException,
            httpx.TransportError,
        ),
    ):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        return exc.response.status_code in _RETRYABLE_STATUS_CODES
    status_code = getattr(exc, "code", None)
    if status_code is None:
        status_code = getattr(exc, "status_code", None)
    if isinstance(status_code, int):
        return status_code in _RETRYABLE_STATUS_CODES
    return False


@dataclass(slots=True)
class GeminiTurnResult:
    """Structured output from a single Gemini generation turn."""

    text: str | None = None
    tool_calls: list[dict[str, Any]] = field(default_factory=list)


TOOL_DECLARATIONS: list[types.FunctionDeclaration] = [
    types.FunctionDeclaration(
        name="recommend_products",
        description=(
            "Search active skincare catalog metadata and brand FAQs by skin concerns, "
            "routine step, and optional budget note. Does not return live prices or stock."
        ),
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "concerns": types.Schema(
                    type=types.Type.ARRAY,
                    items=types.Schema(type=types.Type.STRING),
                    description="Customer skincare concerns such as acne, dryness, or sensitivity.",
                ),
                "routine_step": types.Schema(
                    type=types.Type.STRING,
                    description="Skincare routine step such as cleanser, serum, moisturizer, or sunscreen.",
                ),
                "budget_note": types.Schema(
                    type=types.Type.STRING,
                    description="Optional customer budget preference.",
                ),
            },
            required=["concerns"],
        ),
    ),
    types.FunctionDeclaration(
        name="get_price_and_stock",
        description=(
            "Fetch live product prices, compare-at prices, and stock availability from Shopify. "
            "Always call this before quoting any price or availability."
        ),
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "product_query": types.Schema(
                    type=types.Type.STRING,
                    description="Product title or search phrase to look up live in Shopify.",
                ),
            },
            required=["product_query"],
        ),
    ),
    types.FunctionDeclaration(
        name="get_order_assistance",
        description=(
            "Look up live order status, fulfillment, tracking URLs, and checkout/status links "
            "for the verified WhatsApp caller."
        ),
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "order_number": types.Schema(
                    type=types.Type.STRING,
                    description="Order number provided by the customer (e.g., #1001 or 1001).",
                ),
            },
            required=["order_number"],
        ),
    ),
    types.FunctionDeclaration(
        name="trigger_human_handoff",
        description=(
            "Escalate the conversation to a human support agent immediately. Required for "
            "refunds, cancellations, damaged items, complaints, low confidence, or explicit "
            "requests for a human."
        ),
        parameters=types.Schema(
            type=types.Type.OBJECT,
            properties={
                "reason": types.Schema(
                    type=types.Type.STRING,
                    description="Concise summary of why human assistance is required.",
                ),
            },
            required=["reason"],
        ),
    ),
]


def build_gemini_tools() -> list[types.Tool]:
    """Build the Gemini Tool list containing the four worker-executed declarations."""
    return [types.Tool(function_declarations=TOOL_DECLARATIONS)]


def _to_genai_part(raw_part: Any) -> types.Part:
    """Normalize a dict or string part payload into a `google.genai.types.Part`."""
    if isinstance(raw_part, types.Part):
        return raw_part
    if isinstance(raw_part, str):
        return types.Part.from_text(text=raw_part)
    if isinstance(raw_part, dict):
        if "function_call" in raw_part:
            fc = raw_part["function_call"]
            return types.Part.from_function_call(
                name=str(fc["name"]),
                args=dict(fc.get("args") or {}),
            )
        if "function_response" in raw_part:
            fr = raw_part["function_response"]
            return types.Part.from_function_response(
                name=str(fr["name"]),
                response=dict(fr.get("response") or {}),
            )
        if "text" in raw_part:
            return types.Part.from_text(text=str(raw_part["text"]))
    return types.Part.from_text(text=str(raw_part))


def _to_genai_contents(contents: list[dict[str, Any]]) -> list[types.Content]:
    """Convert conversation turns into typed `google.genai.types.Content` items."""
    typed_contents: list[types.Content] = []
    for item in contents:
        role = str(item.get("role") or "user")
        if "parts" in item:
            raw_parts = item["parts"]
            parts = [_to_genai_part(p) for p in raw_parts]
        elif "text" in item:
            parts = [types.Part.from_text(text=str(item["text"]))]
        else:
            parts = []
        typed_contents.append(types.Content(role=role, parts=parts))
    return typed_contents


def _extract_turn_result(response: Any) -> GeminiTurnResult:
    """Parse text and function-call requests from a Gemini response object."""
    text_fragments: list[str] = []
    tool_calls: list[dict[str, Any]] = []

    candidates = getattr(response, "candidates", None) or []
    if candidates:
        content = getattr(candidates[0], "content", None)
        parts = getattr(content, "parts", None) or []
        for part in parts:
            part_text = getattr(part, "text", None)
            if isinstance(part_text, str) and part_text:
                text_fragments.append(part_text)
            func_call = getattr(part, "function_call", None)
            if func_call is not None and getattr(func_call, "name", None):
                raw_args = getattr(func_call, "args", None)
                tool_calls.append(
                    {
                        "name": str(func_call.name),
                        "args": dict(raw_args) if raw_args else {},
                    }
                )
    else:
        raw_calls = getattr(response, "function_calls", None) or []
        for func_call in raw_calls:
            if getattr(func_call, "name", None):
                raw_args = getattr(func_call, "args", None)
                tool_calls.append(
                    {
                        "name": str(func_call.name),
                        "args": dict(raw_args) if raw_args else {},
                    }
                )
        raw_text = getattr(response, "text", None)
        if isinstance(raw_text, str) and raw_text:
            text_fragments.append(raw_text)

    combined_text = "\n".join(text_fragments).strip() if text_fragments else None
    return GeminiTurnResult(text=combined_text, tool_calls=tool_calls)


class GeminiClient:
    """Async wrapper around `google-genai` returning structured text and tool calls."""

    def __init__(
        self,
        *,
        api_key: str | None = None,
        model: str | None = None,
        client: genai.Client | None = None,
        temperature: float = 0.3,
        timeout_seconds: float = 30.0,
    ) -> None:
        settings = get_settings()
        self.api_key = settings.gemini_api_key if api_key is None else api_key
        self.model = settings.gemini_model if model is None else model
        self.temperature = temperature
        self.timeout_seconds = timeout_seconds
        self._owns_client = client is None
        self._client: genai.Client | None = client
        if self._client is None and self.api_key:
            self._client = genai.Client(api_key=self.api_key)

    def _get_client(self) -> genai.Client:
        if self._client is None:
            self._client = genai.Client(api_key=self.api_key)
        return self._client

    @retry(
        retry=retry_if_exception(_is_retryable_gemini_error),
        stop=stop_after_attempt(3),
        wait=wait_exponential_jitter(initial=0.5, max=4.0),
        reraise=True,
    )
    async def generate_turn(
        self,
        system_instruction: str,
        contents: list[dict[str, Any]],
    ) -> GeminiTurnResult:
        """Generate one reasoning/tool-call turn from Gemini without executing tools."""
        client = self._get_client()
        typed_contents = _to_genai_contents(contents)
        config = types.GenerateContentConfig(
            system_instruction=system_instruction,
            tools=build_gemini_tools(),
            temperature=self.temperature,
        )

        aio_client = getattr(client, "aio", None)
        aio_models = getattr(aio_client, "models", None) if aio_client is not None else None
        if aio_models is not None and hasattr(aio_models, "generate_content"):
            try:
                response = await asyncio.wait_for(
                    aio_models.generate_content(
                        model=self.model,
                        contents=typed_contents,
                        config=config,
                    ),
                    timeout=self.timeout_seconds,
                )
                return _extract_turn_result(response)
            except NotImplementedError:
                pass

        response = await asyncio.wait_for(
            asyncio.to_thread(
                client.models.generate_content,
                model=self.model,
                contents=typed_contents,
                config=config,
            ),
            timeout=self.timeout_seconds,
        )
        return _extract_turn_result(response)

    async def aclose(self) -> None:
        """Close the underlying Gemini SDK client if owned by this instance."""
        if not self._owns_client or self._client is None:
            return
        aio_client = getattr(self._client, "aio", None)
        if aio_client is not None:
            if hasattr(aio_client, "aclose"):
                await aio_client.aclose()
            elif hasattr(aio_client, "close"):
                res = aio_client.close()
                if asyncio.iscoroutine(res):
                    await res
        if hasattr(self._client, "close"):
            self._client.close()
