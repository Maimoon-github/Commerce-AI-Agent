"""ARQ background tasks for inbound WhatsApp message processing."""

from __future__ import annotations

import logging
import re
from typing import Any

import httpx
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db.models import BotSetting, Conversation, Message
from app.redis_client import is_takeover_flag_set, phone_lock, publish_event
from app.worker.tools import execute_tool, normalize_e164

logger = logging.getLogger(__name__)

_ZERO_WIDTH_RE = re.compile(r"[\u200b-\u200f\u202a-\u202e\u2060\ufeff]")
_CONTROL_KEEP_NL_TAB_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
_HUMAN_AGENT_SPOOF_RE = re.compile(r"\[\s*Human\s+Support\s+Agent\s*\]\s*:", re.IGNORECASE)


def _mask_phone(phone: str) -> str:
    """Mask phone digits in logs, retaining only the last 4 digits."""
    if len(phone) <= 4:
        return "****"
    return f"***{phone[-4:]}"


def _sanitize_customer_body(text: str) -> str:
    """Strip zero-width/control chars, neutralize spoofed agent tags, and cap to 2000 chars."""
    cleaned = _ZERO_WIDTH_RE.sub("", text)
    cleaned = _CONTROL_KEEP_NL_TAB_RE.sub("", cleaned)
    cleaned = _HUMAN_AGENT_SPOOF_RE.sub("[Customer Quote - Human Support Agent]:", cleaned)
    return cleaned.strip()[:2000]


def _sanitize_reply(text: str) -> str:
    """Strip control chars (keeping newline/tab) and cap outbound reply to 4096 chars."""
    cleaned = _CONTROL_KEEP_NL_TAB_RE.sub("", text)
    return cleaned.strip()[:4096]


def _get_dialect_name(db: AsyncSession) -> str:
    """Safely return the database dialect name for the active session."""
    bind = getattr(db, "bind", None)
    if bind is None:
        try:
            bind = db.get_bind()
        except Exception:
            return ""
    dialect = getattr(bind, "dialect", None)
    return str(getattr(dialect, "name", "") or "")


def build_system_instruction(bot_settings: dict[str, Any]) -> str:
    """Compose the Gemini system prompt from runtime bot_settings and hard safety rules."""
    tone = bot_settings.get("tone_guidelines") or bot_settings.get("tone") or (
        "Warm, concise, helpful skincare and order-support assistant suitable for WhatsApp."
    )
    handoff_rules = bot_settings.get("handoff_triggers") or bot_settings.get(
        "handoff_rules"
    ) or (
        "Escalate immediately for refunds, cancellations, damaged items, complaints, "
        "medical/allergy reactions, low confidence, or explicit requests for a human."
    )
    custom_prompt = bot_settings.get("system_prompt") or ""

    sections = [
        "You are a WhatsApp customer commerce & skincare assistant.",
        f"Tone Guidelines: {tone}",
        f"Handoff Rules: {handoff_rules}",
    ]
    if custom_prompt:
        sections.append(f"Additional Brand Instructions: {custom_prompt}")
    sections.append(
        "Hard Safety Rules:\n"
        "1. NEVER invent or guess product prices, discounts, or stock availability. "
        "ALWAYS call `get_price_and_stock` before quoting any price or stock status.\n"
        "2. NEVER invent order status, fulfillment, or tracking links. "
        "ALWAYS call `get_order_assistance` for order questions.\n"
        "3. Only recommend active products returned by `recommend_products`.\n"
        "4. ALWAYS call `trigger_human_handoff` on refunds, cancellations, damaged items, "
        "complaints, low confidence, or whenever the customer asks to speak with a human.\n"
        "5. Keep replies clear, accurate, and concise for WhatsApp."
    )
    return "\n\n".join(sections)


async def _ensure_conversation_exists(db: AsyncSession, phone: str) -> None:
    """Insert a Conversation row if it does not already exist."""
    dialect = _get_dialect_name(db)
    if dialect == "postgresql":
        stmt = (
            pg_insert(Conversation)
            .values(phone=phone)
            .on_conflict_do_nothing(index_elements=["phone"])
        )
        await db.execute(stmt)
        return
    if dialect == "sqlite":
        stmt = (
            sqlite_insert(Conversation)
            .values(phone=phone)
            .on_conflict_do_nothing(index_elements=["phone"])
        )
        await db.execute(stmt)
        return

    existing = await db.get(Conversation, phone)
    if existing is None:
        db.add(Conversation(phone=phone))
        await db.flush()


async def _insert_inbound_message_dedup(
    db: AsyncSession,
    *,
    wa_message_id: str,
    phone: str,
    body: str,
) -> int | None:
    """Insert an inbound customer message durably; return its ID or None if duplicate."""
    dialect = _get_dialect_name(db)
    if dialect == "postgresql":
        stmt = (
            pg_insert(Message)
            .values(
                wa_message_id=wa_message_id,
                phone=phone,
                sender="customer",
                body=body,
            )
            .on_conflict_do_nothing(index_elements=["wa_message_id"])
            .returning(Message.id)
        )
        result = await db.execute(stmt)
        return result.scalar_one_or_none()

    existing_id = (
        await db.execute(
            select(Message.id).where(Message.wa_message_id == wa_message_id)
        )
    ).scalar_one_or_none()
    if existing_id is not None:
        return None

    msg = Message(
        wa_message_id=wa_message_id,
        phone=phone,
        sender="customer",
        body=body,
    )
    db.add(msg)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        return None
    return msg.id


async def _is_human_takeover(db: AsyncSession, phone: str) -> bool:
    """Read the latest committed `conversations.human_takeover` flag from the DB."""
    stmt = (
        select(Conversation.human_takeover)
        .where(Conversation.phone == phone)
        .execution_options(populate_existing=True)
    )
    value = (await db.execute(stmt)).scalar_one_or_none()
    return bool(value)


def _history_to_gemini_contents(messages: list[Message]) -> list[dict[str, Any]]:
    """Convert chronological DB messages into Gemini `contents` turns."""
    contents: list[dict[str, Any]] = []
    for msg in messages:
        if msg.sender == "customer":
            contents.append(
                {
                    "role": "user",
                    "parts": [{"text": _sanitize_customer_body(str(msg.body or ""))}],
                }
            )
        elif msg.sender == "human":
            contents.append(
                {
                    "role": "model",
                    "parts": [{"text": f"[Human Support Agent]: {msg.body}"}],
                }
            )
        else:
            contents.append({"role": "model", "parts": [{"text": msg.body}]})
    return contents


def _sanitize_tool_args(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Strip untrusted phone keys from recorded tool arguments."""
    if name in ("get_order_assistance", "trigger_human_handoff"):
        return {
            k: v
            for k, v in args.items()
            if k not in ("phone", "caller_phone", "customer_phone")
        }
    return dict(args)


def _summarize_tool_result(name: str, result: dict[str, Any]) -> dict[str, Any]:
    """Produce a concise, safe summary of tool output for message persistence."""
    if "error" in result:
        return {"error": result["error"]}
    if name == "recommend_products":
        return {
            "product_count": len(result.get("products") or []),
            "faq_count": len(result.get("faqs") or []),
        }
    if name == "get_price_and_stock":
        return {
            "found": bool(result.get("found")),
            "query": result.get("query"),
            "product_count": len(result.get("products") or []),
        }
    if name == "get_order_assistance":
        orders = result.get("orders") or []
        return {
            "verified": bool(result.get("verified")),
            "order_numbers": [o.get("order_number") for o in orders],
        }
    if name == "trigger_human_handoff":
        return {
            "handed_off": bool(result.get("handed_off")),
            "ticket_id": result.get("ticket_id"),
            "status": result.get("status"),
        }
    return dict(result)


async def process_inbound_message(
    ctx: dict[str, Any],
    payload: dict[str, Any],
) -> dict[str, Any]:
    """Process one inbound WhatsApp message under a per-phone Redis lock."""
    try:
        phone = normalize_e164(str(payload.get("phone") or payload.get("from") or ""))
    except ValueError:
        return {"status": "ignored", "reason": "invalid_phone"}
    wa_message_id = str(
        payload.get("wa_message_id") or payload.get("wamid") or ""
    ).strip()
    body = _sanitize_customer_body(str(payload.get("body") or payload.get("text") or ""))

    if not phone or not wa_message_id or not body:
        return {"status": "ignored", "reason": "missing_fields"}

    redis = ctx["redis"]
    session_factory = ctx["session_factory"]
    whatsapp = ctx["whatsapp"]
    shopify = ctx["shopify"]
    gemini = ctx["gemini"]
    settings = ctx.get("settings") or get_settings()

    async with phone_lock(
        redis,
        phone,
        ttl=settings.phone_lock_ttl_seconds,
        wait_timeout=settings.phone_lock_wait_seconds,
    ):
        async with session_factory() as db:
            await _ensure_conversation_exists(db, phone)
            inbound_msg_id = await _insert_inbound_message_dedup(
                db,
                wa_message_id=wa_message_id,
                phone=phone,
                body=body,
            )
            if inbound_msg_id is None:
                await db.rollback()
                return {"status": "duplicate", "wa_message_id": wa_message_id}

            await db.commit()

            try:
                await publish_event(
                    redis,
                    "message_created",
                    {
                        "id": inbound_msg_id,
                        "wa_message_id": wa_message_id,
                        "phone": phone,
                        "sender": "customer",
                        "body": body,
                    },
                )
            except Exception as exc:
                logger.warning(
                    "Best-effort publish_event failed for inbound message (%s): %s",
                    _mask_phone(phone),
                    exc,
                )

            # Pre-LLM Handoff Gate
            if await _is_human_takeover(db, phone):
                await db.commit()
                return {"status": "skipped_human_takeover", "phone": phone}

            history_stmt = (
                select(Message)
                .where(Message.phone == phone)
                .order_by(Message.created_at.desc(), Message.id.desc())
                .limit(20)
            )
            recent_messages = list((await db.execute(history_stmt)).scalars().all())
            recent_messages.reverse()

            settings_rows = (await db.execute(select(BotSetting))).scalars().all()
            bot_settings = {row.key: row.value for row in settings_rows}

            # End read transaction before external Gemini/Shopify network calls.
            await db.commit()

            system_instruction = build_system_instruction(bot_settings)
            contents = _history_to_gemini_contents(recent_messages)

            executed_tool_calls: list[dict[str, Any]] = []
            consecutive_failures: dict[str, int] = {}
            handoff_triggered = False
            final_reply: str | None = None

            for _ in range(settings.max_tool_iterations):
                turn = await gemini.generate_turn(
                    system_instruction=system_instruction,
                    contents=contents,
                )

                if turn.tool_calls:
                    contents.append(
                        {
                            "role": "model",
                            "parts": [
                                {
                                    "function_call": {
                                        "name": tc["name"],
                                        "args": tc.get("args") or {},
                                    }
                                }
                                for tc in turn.tool_calls
                            ],
                        }
                    )

                    response_parts: list[dict[str, Any]] = []
                    for tc in turn.tool_calls:
                        tool_name = str(tc["name"])
                        tool_args = dict(tc.get("args") or {})
                        if consecutive_failures.get(tool_name, 0) >= 2:
                            tool_result = {
                                "error": (
                                    f"Tool '{tool_name}' short-circuited after repeated failures."
                                )
                            }
                        else:
                            try:
                                tool_result = await execute_tool(
                                    tool_name,
                                    tool_args,
                                    db=db,
                                    redis=redis,
                                    shopify=shopify,
                                    caller_phone=phone,
                                    alert_webhook_url=settings.handoff_alert_webhook_url,
                                )
                                consecutive_failures[tool_name] = 0
                                if tool_name == "recommend_products":
                                    await db.commit()
                            except (ValueError, httpx.HTTPError) as exc:
                                consecutive_failures[tool_name] = (
                                    consecutive_failures.get(tool_name, 0) + 1
                                )
                                logger.warning(
                                    "Tool execution error for %s (%s): %s",
                                    tool_name,
                                    _mask_phone(phone),
                                    exc,
                                )
                                tool_result = {"error": str(exc)}

                        executed_tool_calls.append(
                            {
                                "name": tool_name,
                                "args": _sanitize_tool_args(tool_name, tool_args),
                                "result": _summarize_tool_result(tool_name, tool_result),
                            }
                        )
                        response_parts.append(
                            {
                                "function_response": {
                                    "name": tool_name,
                                    "response": tool_result,
                                }
                            }
                        )

                        if (
                            tool_name == "trigger_human_handoff"
                            and tool_result.get("handed_off")
                        ):
                            handoff_triggered = True
                            break

                    if handoff_triggered:
                        break
                    contents.append({"role": "user", "parts": response_parts})
                else:
                    if turn.text and turn.text.strip():
                        cleaned_reply = _sanitize_reply(turn.text)
                        if cleaned_reply:
                            final_reply = cleaned_reply
                    break

            if handoff_triggered:
                return {
                    "status": "handed_off",
                    "phone": phone,
                    "tool_calls": executed_tool_calls,
                }

            # Post-LLM Handoff Gate (end any prior read txn snapshot first)
            await db.commit()
            db_takeover = await _is_human_takeover(db, phone)
            await db.commit()
            redis_takeover = await is_takeover_flag_set(redis, phone)
            if db_takeover or redis_takeover or not final_reply:
                return {"status": "discarded_human_takeover", "phone": phone}

            await whatsapp.send_text_message(phone, final_reply)

            outbound_msg = Message(
                phone=phone,
                sender="bot",
                body=final_reply,
                tool_calls=executed_tool_calls or None,
            )
            db.add(outbound_msg)
            await db.commit()
            await db.refresh(outbound_msg)

            try:
                await publish_event(
                    redis,
                    "message_created",
                    {
                        "id": outbound_msg.id,
                        "phone": phone,
                        "sender": "bot",
                        "body": final_reply,
                        "tool_calls": executed_tool_calls or None,
                    },
                )
            except Exception as exc:
                logger.warning(
                    "Best-effort publish_event failed for outbound message (%s): %s",
                    _mask_phone(phone),
                    exc,
                )

            return {
                "status": "sent",
                "phone": phone,
                "message_id": outbound_msg.id,
                "tool_calls": executed_tool_calls,
            }
