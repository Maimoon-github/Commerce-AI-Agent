"""Async Shopify Admin REST API client with transient-only Tenacity retries."""

from __future__ import annotations

import re
from html import unescape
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

_HTML_TAG_RE = re.compile(r"<[^>]+>")
_WHITESPACE_RE = re.compile(r"\s+")
_DOMAIN_RE = re.compile(r"^[a-zA-Z0-9.-]+$")
_FALLBACK_WAIT = wait_exponential_jitter(initial=0.5, max=4.0)


def _is_retryable_error(exc: BaseException) -> bool:
    """Return True only for transport/timeout errors, HTTP 429, or HTTP 5xx."""
    if isinstance(exc, (httpx.TransportError, httpx.TimeoutException)):
        return True
    if isinstance(exc, httpx.HTTPStatusError):
        status_code = exc.response.status_code
        return status_code == 429 or status_code >= 500
    return False


def _wait_with_retry_after(retry_state: RetryCallState) -> float:
    """Honor numeric Retry-After header on 429/503 (capped at 4.0s), falling back to jitter."""
    outcome = retry_state.outcome
    if outcome is not None and outcome.failed:
        exc = outcome.exception()
        if isinstance(exc, httpx.HTTPStatusError) and exc.response.status_code in (429, 503):
            raw_retry_after = exc.response.headers.get("Retry-After")
            if raw_retry_after is not None:
                try:
                    seconds = float(raw_retry_after.strip())
                    if seconds >= 0:
                        return min(seconds, 4.0)
                except ValueError:
                    pass
    return _FALLBACK_WAIT(retry_state)


def _strip_html(raw_html: str | None) -> str:
    """Convert Shopify HTML product descriptions into clean plain text."""
    if not raw_html:
        return ""
    text = _HTML_TAG_RE.sub(" ", unescape(raw_html))
    return _WHITESPACE_RE.sub(" ", text).strip()


def _parse_tags(raw_tags: str | list[str] | None) -> tuple[list[str], str]:
    """Extract normalized skincare concerns and routine step from Shopify product tags."""
    if isinstance(raw_tags, list):
        tokens = [str(tag).strip() for tag in raw_tags if str(tag).strip()]
    elif isinstance(raw_tags, str):
        tokens = [tag.strip() for tag in raw_tags.split(",") if tag.strip()]
    else:
        tokens = []

    concerns: list[str] = []
    seen_concerns: set[str] = set()
    routine_step = "general"

    for token in tokens:
        lowered = token.lower()
        if lowered.startswith("concern:"):
            concern = lowered.split(":", 1)[1].strip()
            if concern and concern not in seen_concerns:
                seen_concerns.add(concern)
                concerns.append(concern)
        elif lowered.startswith("step:") and routine_step == "general":
            step = lowered.split(":", 1)[1].strip()
            if step:
                routine_step = step

    return concerns, routine_step


def _is_variant_in_stock(variant: dict[str, Any]) -> bool:
    """Determine live variant availability from Shopify inventory fields."""
    if "in_stock" in variant:
        return bool(variant["in_stock"])
    qty = variant.get("inventory_quantity")
    if qty is None:
        return (
            variant.get("inventory_management") is None
            or variant.get("inventory_policy") == "continue"
        )
    return int(qty) > 0 or variant.get("inventory_policy") == "continue"


def _extract_customer_phone(order: dict[str, Any]) -> str:
    """Return the first non-empty phone string associated with a Shopify order."""
    candidates = [
        order.get("phone"),
        (order.get("customer") or {}).get("phone"),
        (order.get("shipping_address") or {}).get("phone"),
        (order.get("billing_address") or {}).get("phone"),
    ]
    for candidate in candidates:
        if isinstance(candidate, str) and candidate.strip():
            return candidate.strip()
    return ""


def _extract_tracking_urls(order: dict[str, Any]) -> list[str]:
    """Collect unique non-empty tracking URLs across order fulfillments."""
    urls: list[str] = []
    seen: set[str] = set()
    for fulfillment in order.get("fulfillments") or []:
        if not isinstance(fulfillment, dict):
            continue
        single = fulfillment.get("tracking_url")
        if isinstance(single, str) and single.strip() and single.strip() not in seen:
            seen.add(single.strip())
            urls.append(single.strip())
        for multi in fulfillment.get("tracking_urls") or []:
            if isinstance(multi, str) and multi.strip() and multi.strip() not in seen:
                seen.add(multi.strip())
                urls.append(multi.strip())
    return urls


def _normalize_domain(domain: str) -> str:
    """Strip URL scheme and trailing slashes from a Shopify store domain and validate host."""
    cleaned = domain.strip()
    for prefix in ("https://", "http://"):
        if cleaned.startswith(prefix):
            cleaned = cleaned[len(prefix) :]
    cleaned = cleaned.rstrip("/")
    if cleaned and not _DOMAIN_RE.match(cleaned):
        raise ValueError(f"Invalid Shopify store domain: {domain!r}")
    return cleaned


class ShopifyClient:
    """Async client for live Shopify price/stock, order lookups, and catalog metadata sync."""

    def __init__(
        self,
        *,
        store_domain: str | None = None,
        access_token: str | None = None,
        api_version: str | None = None,
        client: httpx.AsyncClient | None = None,
        timeout: float = 15.0,
    ) -> None:
        settings = get_settings()
        self.store_domain = _normalize_domain(
            settings.shopify_store_domain if store_domain is None else store_domain
        )
        self.access_token = (
            settings.shopify_access_token if access_token is None else access_token
        )
        self.api_version = (
            settings.shopify_api_version if api_version is None else api_version
        )
        self._owns_client = client is None
        self._client = client if client is not None else httpx.AsyncClient(timeout=timeout)

    async def __aenter__(self) -> ShopifyClient:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    def _build_url(self, resource: str) -> str:
        path = f"/admin/api/{self.api_version}/{resource.lstrip('/')}"
        if self.store_domain:
            return f"https://{self.store_domain}{path}"
        if str(self._client.base_url):
            return path
        raise ValueError("shopify_store_domain is not configured")

    @retry(
        retry=retry_if_exception(_is_retryable_error),
        stop=stop_after_attempt(3),
        wait=_wait_with_retry_after,
        reraise=True,
    )
    async def _get_json(
        self,
        resource: str,
        *,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Perform a GET request against Shopify Admin REST API with transient retries."""
        headers = {
            "X-Shopify-Access-Token": self.access_token,
            "Accept": "application/json",
        }
        response = await self._client.get(
            self._build_url(resource),
            params=params,
            headers=headers,
        )
        response.raise_for_status()
        return response.json() if response.content else {}

    async def get_price_and_stock(self, product_query: str) -> dict[str, Any]:
        """Fetch live variant pricing and inventory for a product title/query."""
        query = product_query.strip()
        if not query:
            return {"found": False, "query": product_query, "currency": "USD", "products": []}

        data = await self._get_json(
            "products.json",
            params={"title": query, "status": "active", "limit": 10},
        )
        raw_products = data.get("products") or []

        # If a mock or broad endpoint returned multiple items, prefer matching titles/handles.
        query_lower = query.lower()
        matched = [
            p
            for p in raw_products
            if query_lower in str(p.get("title", "")).lower()
            or query_lower in str(p.get("handle", "")).lower()
        ]
        selected = matched if matched else raw_products

        currency = str(data.get("currency") or "USD")
        normalized_products: list[dict[str, Any]] = []
        for product in selected:
            variants_out: list[dict[str, Any]] = []
            for variant in product.get("variants") or []:
                if currency == "USD":
                    presentment = variant.get("presentment_prices") or []
                    if presentment and isinstance(presentment[0], dict):
                        price_obj = presentment[0].get("price") or {}
                        if price_obj.get("currency_code"):
                            currency = str(price_obj["currency_code"])
                compare_at = variant.get("compare_at_price")
                variants_out.append(
                    {
                        "variant_id": str(variant.get("id", "")),
                        "title": str(variant.get("title", "")),
                        "price": str(variant.get("price", "")),
                        "compare_at_price": (
                            str(compare_at) if compare_at is not None else None
                        ),
                        "inventory_quantity": int(variant.get("inventory_quantity") or 0),
                        "in_stock": _is_variant_in_stock(variant),
                    }
                )
            normalized_products.append(
                {
                    "shopify_product_id": str(product.get("id", "")),
                    "title": str(product.get("title", "")),
                    "handle": str(product.get("handle", "")),
                    "variants": variants_out,
                }
            )

        return {
            "found": bool(normalized_products),
            "query": product_query,
            "currency": currency,
            "products": normalized_products,
        }

    async def get_orders_for_customer(
        self,
        phone: str,
        order_number: str | None = None,
    ) -> list[dict[str, Any]]:
        """Fetch live orders from Shopify and strictly filter to the caller's E.164 phone."""
        from app.worker.tools import normalize_e164

        try:
            target_phone = normalize_e164(phone)
        except ValueError:
            return []
        if not target_phone:
            return []

        params: dict[str, Any] = {"status": "any", "limit": 50}
        cleaned_order_number = order_number.strip() if order_number else ""
        if cleaned_order_number:
            params["name"] = cleaned_order_number

        data = await self._get_json("orders.json", params=params)
        raw_orders = data.get("orders") or []

        target_num = cleaned_order_number.lstrip("#").lower()
        normalized_orders: list[dict[str, Any]] = []
        for order in raw_orders:
            order_name = str(order.get("name") or order.get("order_number") or "")
            if target_num and order_name.lstrip("#").lower() != target_num:
                continue

            raw_customer_phone = _extract_customer_phone(order)
            try:
                normalized_customer_phone = normalize_e164(raw_customer_phone)
            except ValueError:
                continue
            if not normalized_customer_phone or normalized_customer_phone != target_phone:
                continue

            email = (
                order.get("email")
                or order.get("contact_email")
                or (order.get("customer") or {}).get("email")
                or ""
            )
            normalized_orders.append(
                {
                    "order_id": str(order.get("id", "")),
                    "order_number": order_name,
                    "financial_status": str(order.get("financial_status") or ""),
                    "fulfillment_status": str(
                        order.get("fulfillment_status") or "unfulfilled"
                    ),
                    "tracking_urls": _extract_tracking_urls(order),
                    "order_status_url": str(order.get("order_status_url") or ""),
                    "customer_phone": normalized_customer_phone,
                    "customer_email": str(email),
                    "total_price": str(order.get("total_price") or ""),
                    "currency": str(order.get("currency") or "USD"),
                    "created_at": str(order.get("created_at") or ""),
                }
            )
        return normalized_orders

    async def fetch_catalog_products(self) -> list[dict[str, Any]]:
        """Fetch non-pricing product metadata for PostgreSQL catalog synchronization."""
        data = await self._get_json("products.json", params={"limit": 250})
        raw_products = data.get("products") or []

        catalog: list[dict[str, Any]] = []
        for product in raw_products:
            concerns, routine_step = _parse_tags(product.get("tags"))
            catalog.append(
                {
                    "shopify_product_id": str(product.get("id", "")),
                    "title": str(product.get("title", "")),
                    "handle": str(product.get("handle", "")),
                    "concerns": concerns,
                    "routine_step": routine_step,
                    "description": _strip_html(product.get("body_html")),
                    "active": product.get("status", "active") == "active",
                }
            )
        return catalog

    async def aclose(self) -> None:
        """Close the underlying HTTP client only if owned by this instance."""
        if self._owns_client:
            await self._client.aclose()
