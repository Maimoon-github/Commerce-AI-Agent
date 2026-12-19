"""Worker-executed tool implementations and strict argument dispatcher."""

from __future__ import annotations

import logging
import re
from datetime import datetime, timezone
from typing import Any

import httpx
from redis.asyncio import Redis
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.clients.shopify import ShopifyClient
from app.db.models import CatalogProduct, Conversation, FAQ, HandoffTicket
from app.redis_client import publish_event

logger = logging.getLogger(__name__)

_PHONE_STRIP_RE = re.compile(r"[\s\-().]+")

ALLOWED_TOOLS: frozenset[str] = frozenset(
    {
        "recommend_products",
        "get_price_and_stock",
        "get_order_assistance",
        "trigger_human_handoff",
    }
)


def normalize_e164(phone: str) -> str:
    """Normalize a phone string into canonical E.164 format (`+` followed by digits)."""
    if not isinstance(phone, str):
        return ""
    cleaned = _PHONE_STRIP_RE.sub("", phone.strip())
    if not cleaned:
        return ""
    if cleaned.startswith("00"):
        cleaned = "+" + cleaned[2:]
    has_plus = cleaned.startswith("+")
    digits = "".join(ch for ch in cleaned if ch.isdigit())
    if not digits:
        return ""
    return f"+{digits}" if has_plus or digits else ""


def _get_dialect_name(db: AsyncSession) -> str:
    """Safely determine the SQLAlchemy dialect name for the current session."""
    bind = getattr(db, "bind", None)
    if bind is None:
        try:
            bind = db.get_bind()
        except Exception:
            return ""
    dialect = getattr(bind, "dialect", None)
    return str(getattr(dialect, "name", "") or "")


async def _upsert_conversation(
    db: AsyncSession,
    phone: str,
    *,
    human_takeover: bool,
) -> None:
    """Atomically upsert a Conversation row with updated timestamp and takeover flag."""
    now = datetime.now(timezone.utc)
    dialect = _get_dialect_name(db)
    if dialect == "postgresql":
        stmt = (
            pg_insert(Conversation)
            .values(phone=phone, human_takeover=human_takeover, updated_at=now)
            .on_conflict_do_update(
                index_elements=["phone"],
                set_={"human_takeover": human_takeover, "updated_at": now},
            )
        )
        await db.execute(stmt)
        return
    if dialect == "sqlite":
        stmt = (
            sqlite_insert(Conversation)
            .values(phone=phone, human_takeover=human_takeover, updated_at=now)
            .on_conflict_do_update(
                index_elements=["phone"],
                set_={"human_takeover": human_takeover, "updated_at": now},
            )
        )
        await db.execute(stmt)
        return

    existing = await db.get(Conversation, phone)
    if existing is None:
        db.add(Conversation(phone=phone, human_takeover=human_takeover, updated_at=now))
    else:
        existing.human_takeover = human_takeover
        existing.updated_at = now
    await db.flush()


async def recommend_products(
    db: AsyncSession,
    concerns: list[str] | None = None,
    routine_step: str | None = None,
    budget_note: str | None = None,
) -> dict[str, Any]:
    """Recommend active catalog products and relevant FAQs without quoting prices or stock."""
    products_result = await db.execute(
        select(CatalogProduct).where(CatalogProduct.active.is_(True))
    )
    active_products = list(products_result.scalars().all())

    faqs_result = await db.execute(select(FAQ).where(FAQ.active.is_(True)))
    active_faqs = list(faqs_result.scalars().all())

    req_concerns = [
        c.strip().lower()
        for c in (concerns or [])
        if isinstance(c, str) and c.strip()
    ]
    req_step = routine_step.strip().lower() if isinstance(routine_step, str) else ""

    scored_products: list[tuple[tuple[int, int, int, str], CatalogProduct]] = []
    for product in active_products:
        prod_concerns = [
            str(c).strip().lower() for c in (product.concerns or []) if str(c).strip()
        ]
        overlap = sum(
            1
            for rc in req_concerns
            if any(rc == pc or rc in pc or pc in rc for pc in prod_concerns)
        )
        step_match = (
            1
            if req_step and product.routine_step.strip().lower() == req_step
            else 0
        )
        searchable = f"{product.title} {product.description}".lower()
        keyword_hits = sum(1 for rc in req_concerns if rc in searchable)
        score = (overlap, step_match, keyword_hits, product.title.lower())
        if not req_concerns and not req_step:
            scored_products.append((score, product))
        elif overlap > 0 or step_match > 0 or keyword_hits > 0:
            scored_products.append((score, product))

    scored_products.sort(key=lambda item: (-item[0][0], -item[0][1], -item[0][2], item[0][3]))
    selected_products = [item[1] for item in scored_products[:5]]

    faq_terms = list(req_concerns)
    if req_step:
        faq_terms.append(req_step)
    if isinstance(budget_note, str) and budget_note.strip():
        faq_terms.extend(
            tok for tok in budget_note.lower().split() if len(tok) > 2
        )

    scored_faqs: list[tuple[int, FAQ]] = []
    for faq in active_faqs:
        haystack = f"{faq.category} {faq.question} {faq.answer}".lower()
        hits = sum(1 for term in faq_terms if term in haystack)
        if not faq_terms or hits > 0:
            scored_faqs.append((hits, faq))

    scored_faqs.sort(key=lambda item: (-item[0], item[1].id))
    selected_faqs = [item[1] for item in scored_faqs[:5]]

    return {
        "products": [
            {
                "shopify_product_id": p.shopify_product_id,
                "title": p.title,
                "handle": p.handle,
                "concerns": list(p.concerns or []),
                "routine_step": p.routine_step,
                "description": p.description,
            }
            for p in selected_products
        ],
        "faqs": [
            {
                "category": f.category,
                "question": f.question,
                "answer": f.answer,
            }
            for f in selected_faqs
        ],
        "budget_note": budget_note or "",
        "pricing_note": "Call get_price_and_stock for live pricing and stock",
    }


async def get_price_and_stock(
    shopify: ShopifyClient,
    product_query: str,
) -> dict[str, Any]:
    """Fetch live pricing and stock availability from Shopify."""
    return await shopify.get_price_and_stock(product_query)


async def get_order_assistance(
    shopify: ShopifyClient,
    caller_phone: str,
    order_number: str | None = None,
) -> dict[str, Any]:
    """Look up Shopify orders and strictly enforce E.164 caller phone ownership."""
    normalized_caller = normalize_e164(caller_phone)
    if not normalized_caller:
        return {
            "verified": False,
            "orders": [],
            "error": "Order not found or phone ownership verification failed",
        }

    orders = await shopify.get_orders_for_customer(
        phone=normalized_caller,
        order_number=order_number,
    )

    verified_orders = [
        order
        for order in orders
        if (
            (order_phone := normalize_e164(str(order.get("customer_phone") or "")))
            and order_phone == normalized_caller
        )
    ]

    if not verified_orders:
        return {
            "verified": False,
            "orders": [],
            "error": "Order not found or phone ownership verification failed",
        }

    return {
        "verified": True,
        "orders": verified_orders,
    }


async def trigger_human_handoff(
    db: AsyncSession,
    redis: Redis,
    phone: str,
    reason: str,
    alert_webhook_url: str = "",
) -> dict[str, Any]:
    """Enable human takeover, create/update an open ticket, and notify listeners."""
    normalized_phone = normalize_e164(phone)
    if not normalized_phone:
        raise ValueError("A valid E.164 phone number is required for human handoff")

    cleaned_reason = reason.strip() if isinstance(reason, str) else ""
    if not cleaned_reason:
        cleaned_reason = "Human assistance requested"

    await _upsert_conversation(db, normalized_phone, human_takeover=True)

    existing_stmt = (
        select(HandoffTicket)
        .where(
            HandoffTicket.phone == normalized_phone,
            HandoffTicket.status.in_(("open", "in_progress")),
        )
        .order_by(HandoffTicket.created_at.desc(), HandoffTicket.id.desc())
        .limit(1)
    )
    ticket = (await db.execute(existing_stmt)).scalar_one_or_none()
    if ticket is not None:
        ticket.reason = cleaned_reason
    else:
        ticket = HandoffTicket(
            phone=normalized_phone,
            reason=cleaned_reason,
            status="open",
        )
        db.add(ticket)

    await db.commit()
    await db.refresh(ticket)

    event_payload = {
        "phone": normalized_phone,
        "ticket_id": ticket.id,
        "status": ticket.status,
        "reason": ticket.reason,
    }
    await publish_event(redis, "handoff_triggered", event_payload)

    if alert_webhook_url:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                await client.post(
                    alert_webhook_url,
                    json={"event": "handoff_triggered", **event_payload},
                )
        except Exception as exc:
            logger.warning(
                "Best-effort handoff alert webhook failed for %s: %s",
                normalized_phone,
                exc,
            )

    return {
        "handed_off": True,
        "phone": normalized_phone,
        "ticket_id": ticket.id,
        "status": ticket.status,
        "reason": ticket.reason,
    }


def _validate_optional_str(args: dict[str, Any], key: str) -> str | None:
    """Validate that an optional tool argument is None or a string."""
    val = args.get(key)
    if val is None:
        return None
    if not isinstance(val, str):
        raise ValueError(f"Tool argument '{key}' must be a string")
    return val


async def execute_tool(
    name: str,
    args: dict[str, Any],
    *,
    db: AsyncSession,
    redis: Redis,
    shopify: ShopifyClient,
    caller_phone: str,
    alert_webhook_url: str = "",
) -> dict[str, Any]:
    """Validate tool name and argument types, then execute with trusted caller identity."""
    if name not in ALLOWED_TOOLS:
        raise ValueError(f"Unsupported tool: {name}")
    if not isinstance(args, dict):
        raise ValueError("Tool arguments must be a dictionary")

    if name == "recommend_products":
        raw_concerns = args.get("concerns")
        if raw_concerns is not None:
            if not isinstance(raw_concerns, list) or not all(
                isinstance(item, str) for item in raw_concerns
            ):
                raise ValueError("Tool argument 'concerns' must be a list of strings")
        routine_step = _validate_optional_str(args, "routine_step")
        budget_note = _validate_optional_str(args, "budget_note")
        return await recommend_products(
            db,
            concerns=raw_concerns,
            routine_step=routine_step,
            budget_note=budget_note,
        )

    if name == "get_price_and_stock":
        product_query = args.get("product_query")
        if not isinstance(product_query, str) or not product_query.strip():
            raise ValueError(
                "Tool argument 'product_query' must be a non-empty string"
            )
        return await get_price_and_stock(shopify, product_query=product_query)

    if name == "get_order_assistance":
        order_number = _validate_optional_str(args, "order_number")
        # Strictly ignore any LLM-supplied phone override; always use verified caller_phone.
        return await get_order_assistance(
            shopify,
            caller_phone=caller_phone,
            order_number=order_number,
        )

    # name == "trigger_human_handoff"
    reason = args.get("reason")
    if not isinstance(reason, str) or not reason.strip():
        raise ValueError("Tool argument 'reason' must be a non-empty string")
    # Strictly ignore any LLM-supplied phone override; always use verified caller_phone.
    return await trigger_human_handoff(
        db,
        redis,
        phone=caller_phone,
        reason=reason,
        alert_webhook_url=alert_webhook_url,
    )
