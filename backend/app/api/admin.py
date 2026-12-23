"""Admin and operator REST API endpoints for auth, inbox, handoff, catalog, and analytics."""

from __future__ import annotations

import logging
from collections import Counter
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response, status
from redis.asyncio import Redis
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.deps import (
    create_access_token,
    get_current_admin,
    get_db,
    get_redis,
    get_shopify_client,
    get_whatsapp_client,
    require_admin_role,
    verify_password,
)
from app.api.schemas import (
    AdminUserOut,
    AnalyticsSummaryResponse,
    BotSettingItem,
    BotSettingsResponse,
    BotSettingsUpdateRequest,
    CatalogSyncResponse,
    ConversationMessagesResponse,
    FAQBulkUpdateRequest,
    FAQListResponse,
    FAQOut,
    HandoffTicketOut,
    LoginRequest,
    LoginResponse,
    MessageOut,
    ReplyRequest,
    ReplyResponse,
    ResumeResponse,
    TakeoverRequest,
    TakeoverResponse,
    TicketListResponse,
)
from app.clients.shopify import ShopifyClient
from app.clients.whatsapp import WhatsAppClient
from app.config import get_settings
from app.db.models import (
    FAQ,
    AdminUser,
    BotSetting,
    CatalogProduct,
    Conversation,
    HandoffTicket,
    Message,
)
from app.redis_client import (
    clear_takeover_flag,
    phone_lock,
    publish_event,
    set_takeover_flag,
)
from app.worker.tools import normalize_e164

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/admin", tags=["admin"])


def _mask_phone(phone: str) -> str:
    """Mask phone digits for logs, keeping at most the last 4 characters."""
    if len(phone) <= 4:
        return "****"
    return f"***{phone[-4:]}"


def _require_normalized_phone(raw_phone: str) -> str:
    """Normalize a path phone parameter to E.164 or raise HTTP 400."""
    try:
        normalized = normalize_e164(raw_phone)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid phone number",
        ) from exc
    if not normalized:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid phone number",
        )
    return normalized


def _ensure_utc(dt: datetime) -> datetime:
    """Attach UTC timezone to naive datetimes for safe duration arithmetic."""
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


async def _upsert_conversation_takeover(
    db: AsyncSession,
    phone: str,
    *,
    human_takeover: bool,
    now: datetime,
) -> Conversation:
    """Dialect-safe select/insert/update for Conversation.human_takeover."""
    conv = await db.get(Conversation, phone)
    if conv is None:
        conv = Conversation(
            phone=phone,
            human_takeover=human_takeover,
            updated_at=now,
        )
        db.add(conv)
        await db.flush()
    else:
        conv.human_takeover = human_takeover
        conv.updated_at = now
    return conv


async def _is_conversation_taken_over(db: AsyncSession, phone: str) -> bool:
    """Read the current `conversations.human_takeover` flag from the database."""
    stmt = (
        select(Conversation.human_takeover)
        .where(Conversation.phone == phone)
        .execution_options(populate_existing=True)
    )
    value = (await db.execute(stmt)).scalar_one_or_none()
    return bool(value)


@router.post("/auth/login", response_model=LoginResponse)
async def login_admin(
    payload: LoginRequest,
    response: Response,
    db: AsyncSession = Depends(get_db),
) -> LoginResponse:
    """Authenticate an admin/operator with Argon2 and issue an HttpOnly JWT cookie."""
    email = payload.email.strip()
    user = (
        await db.execute(select(AdminUser).where(AdminUser.email == email))
    ).scalar_one_or_none()

    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
        )

    settings = get_settings()
    token = create_access_token(user.id, user.email, user.role)
    response.set_cookie(
        key="access_token",
        value=token,
        httponly=True,
        samesite="lax",
        secure=(settings.environment.strip().lower() == "production"),
        max_age=settings.jwt_expire_minutes * 60,
        path="/",
    )

    return LoginResponse(
        access_token=token,
        token_type="bearer",
        user=AdminUserOut.model_validate(user),
    )


@router.post("/auth/logout")
async def logout_admin(response: Response) -> dict[str, str]:
    """Clear the HttpOnly admin authentication cookie."""
    settings = get_settings()
    response.delete_cookie(
        key="access_token",
        httponly=True,
        samesite="lax",
        secure=(settings.environment.strip().lower() == "production"),
        path="/",
    )
    return {"status": "ok"}


@router.get("/auth/me", response_model=AdminUserOut)
async def get_current_admin_profile(
    current_admin: AdminUser = Depends(get_current_admin),
) -> AdminUserOut:
    """Return the authenticated admin/operator profile."""
    return AdminUserOut.model_validate(current_admin)


@router.get("/tickets", response_model=TicketListResponse)
async def list_tickets(
    ticket_status: str | None = Query(default=None, alias="status"),
    assigned_to: int | None = Query(default=None),
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> TicketListResponse:
    """List handoff tickets filtered by optional status and assignee, ordered FIFO."""
    stmt = select(HandoffTicket)
    if ticket_status is not None:
        stmt = stmt.where(HandoffTicket.status == ticket_status)
    if assigned_to is not None:
        stmt = stmt.where(HandoffTicket.assigned_to == assigned_to)
    stmt = stmt.order_by(HandoffTicket.created_at.asc(), HandoffTicket.id.asc())

    tickets = list((await db.execute(stmt)).scalars().all())
    return TicketListResponse(
        tickets=[HandoffTicketOut.model_validate(ticket) for ticket in tickets],
        total=len(tickets),
    )


@router.get("/conversations/{phone}/messages", response_model=ConversationMessagesResponse)
async def get_conversation_messages(
    phone: str,
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
    shopify: ShopifyClient = Depends(get_shopify_client),
) -> ConversationMessagesResponse:
    """Return paginated message history, takeover state, and best-effort Shopify orders."""
    normalized_phone = _require_normalized_phone(phone)

    total_stmt = select(func.count(Message.id)).where(Message.phone == normalized_phone)
    total = int((await db.execute(total_stmt)).scalar_one() or 0)

    msg_stmt = (
        select(Message)
        .where(Message.phone == normalized_phone)
        .order_by(Message.created_at.asc(), Message.id.asc())
        .limit(limit)
        .offset(offset)
    )
    messages = list((await db.execute(msg_stmt)).scalars().all())

    human_takeover = await _is_conversation_taken_over(db, normalized_phone)
    message_outs = [MessageOut.model_validate(msg) for msg in messages]

    # End read transaction before calling external Shopify API.
    await db.commit()

    live_orders: list[dict[str, Any]] = []
    try:
        fetched = await shopify.get_orders_for_customer(normalized_phone)
        if isinstance(fetched, list):
            live_orders = fetched
    except Exception as exc:
        logger.warning(
            "Failed to fetch live Shopify orders for %s: %s",
            _mask_phone(normalized_phone),
            exc,
        )
        live_orders = []

    return ConversationMessagesResponse(
        phone=normalized_phone,
        messages=message_outs,
        total=total,
        human_takeover=human_takeover,
        live_orders=live_orders,
    )


@router.post("/conversations/{phone}/takeover", response_model=TakeoverResponse)
async def takeover_conversation(
    phone: str,
    req: TakeoverRequest | None = Body(default=None),
    current_admin: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
) -> TakeoverResponse:
    """Immediately pause bot replies and claim a conversation without waiting on phone_lock."""
    normalized_phone = _require_normalized_phone(phone)
    now = datetime.now(timezone.utc)

    await _upsert_conversation_takeover(
        db,
        normalized_phone,
        human_takeover=True,
        now=now,
    )

    ticket_stmt = (
        select(HandoffTicket)
        .where(
            HandoffTicket.phone == normalized_phone,
            HandoffTicket.status.in_(("open", "in_progress")),
        )
        .order_by(HandoffTicket.created_at.desc(), HandoffTicket.id.desc())
        .limit(1)
    )
    ticket = (await db.execute(ticket_stmt)).scalar_one_or_none()
    reason_override = (
        req.reason.strip()
        if req is not None and isinstance(req.reason, str) and req.reason.strip()
        else None
    )

    if ticket is not None:
        ticket.status = "in_progress"
        ticket.assigned_to = current_admin.id
        if reason_override is not None:
            ticket.reason = reason_override
    else:
        ticket = HandoffTicket(
            phone=normalized_phone,
            reason=reason_override or "Manual operator takeover",
            status="in_progress",
            assigned_to=current_admin.id,
        )
        db.add(ticket)

    await db.commit()
    await db.refresh(ticket)

    try:
        await set_takeover_flag(redis, normalized_phone)
    except Exception as exc:
        logger.warning(
            "Best-effort set_takeover_flag failed for %s: %s",
            _mask_phone(normalized_phone),
            exc,
        )

    try:
        await publish_event(
            redis,
            "takeover_updated",
            {
                "phone": normalized_phone,
                "human_takeover": True,
                "ticket_id": ticket.id,
                "status": ticket.status,
                "assigned_to": ticket.assigned_to,
            },
        )
    except Exception as exc:
        logger.warning(
            "Best-effort publish_event failed for takeover (%s): %s",
            _mask_phone(normalized_phone),
            exc,
        )

    return TakeoverResponse(
        phone=normalized_phone,
        human_takeover=True,
        ticket=HandoffTicketOut.model_validate(ticket),
    )


@router.post("/conversations/{phone}/reply", response_model=ReplyResponse)
async def reply_to_conversation(
    phone: str,
    req: ReplyRequest,
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
    whatsapp: WhatsAppClient = Depends(get_whatsapp_client),
) -> ReplyResponse:
    """Send an outbound human WhatsApp reply under per-phone lock when takeover is active."""
    normalized_phone = _require_normalized_phone(phone)
    is_taken_over = await _is_conversation_taken_over(db, normalized_phone)
    await db.commit()
    if not is_taken_over:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Human takeover must be active before sending a manual reply",
        )

    settings = get_settings()
    try:
        async with phone_lock(
            redis,
            normalized_phone,
            ttl=settings.phone_lock_ttl_seconds,
            wait_timeout=settings.phone_lock_wait_seconds,
        ):
            is_taken_over = await _is_conversation_taken_over(db, normalized_phone)
            await db.commit()
            if not is_taken_over:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Human takeover must be active before sending a manual reply",
                )

            wa_response = await whatsapp.send_text_message(normalized_phone, req.body)
            wa_message_id: str | None = None
            if isinstance(wa_response, dict):
                wa_messages = wa_response.get("messages")
                if isinstance(wa_messages, list) and wa_messages and isinstance(wa_messages[0], dict):
                    raw_id = wa_messages[0].get("id")
                    if isinstance(raw_id, str) and raw_id.strip():
                        wa_message_id = raw_id.strip()

            msg = Message(
                wa_message_id=wa_message_id,
                phone=normalized_phone,
                sender="human",
                body=req.body,
            )
            db.add(msg)
            await db.commit()
            await db.refresh(msg)
            msg_out = MessageOut.model_validate(msg)
    except TimeoutError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Conversation is currently busy; please retry shortly",
            headers={"Retry-After": "5"},
        ) from exc

    try:
        await publish_event(
            redis,
            "message_created",
            {
                "id": msg_out.id,
                "wa_message_id": msg_out.wa_message_id,
                "phone": normalized_phone,
                "sender": "human",
                "body": msg_out.body,
            },
        )
    except Exception as exc:
        logger.warning(
            "Best-effort publish_event failed for manual reply (%s): %s",
            _mask_phone(normalized_phone),
            exc,
        )

    return ReplyResponse(
        message=msg_out,
        wa_message_id=wa_message_id,
    )


@router.post("/conversations/{phone}/resume", response_model=ResumeResponse)
async def resume_conversation(
    phone: str,
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
) -> ResumeResponse:
    """Release a conversation back to AI control and resolve active handoff tickets."""
    normalized_phone = _require_normalized_phone(phone)
    settings = get_settings()

    resolved_ids: list[int] = []
    try:
        async with phone_lock(
            redis,
            normalized_phone,
            ttl=settings.phone_lock_ttl_seconds,
            wait_timeout=settings.phone_lock_wait_seconds,
        ):
            now = datetime.now(timezone.utc)
            await _upsert_conversation_takeover(
                db,
                normalized_phone,
                human_takeover=False,
                now=now,
            )

            tickets_stmt = select(HandoffTicket).where(
                HandoffTicket.phone == normalized_phone,
                HandoffTicket.status.in_(("open", "in_progress")),
            )
            open_tickets = list((await db.execute(tickets_stmt)).scalars().all())
            for ticket in open_tickets:
                ticket.status = "resolved"
                ticket.resolved_at = now
                resolved_ids.append(ticket.id)

            await db.commit()

            try:
                await clear_takeover_flag(redis, normalized_phone)
            except Exception as exc:
                logger.warning(
                    "Best-effort clear_takeover_flag failed for %s: %s",
                    _mask_phone(normalized_phone),
                    exc,
                )
    except TimeoutError as exc:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Conversation is currently busy; please retry shortly",
            headers={"Retry-After": "5"},
        ) from exc

    try:
        await publish_event(
            redis,
            "conversation_resumed",
            {
                "phone": normalized_phone,
                "human_takeover": False,
                "resolved_ticket_ids": resolved_ids,
            },
        )
    except Exception as exc:
        logger.warning(
            "Best-effort publish_event failed for resume (%s): %s",
            _mask_phone(normalized_phone),
            exc,
        )

    return ResumeResponse(
        phone=normalized_phone,
        human_takeover=False,
        resolved_ticket_ids=resolved_ids,
    )


@router.get("/faqs", response_model=FAQListResponse)
async def list_faqs(
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> FAQListResponse:
    """Return all configured brand policy and product-support FAQs."""
    faqs = list((await db.execute(select(FAQ).order_by(FAQ.id.asc()))).scalars().all())
    return FAQListResponse(
        faqs=[FAQOut.model_validate(item) for item in faqs],
        total=len(faqs),
    )


@router.put("/faqs", response_model=FAQListResponse)
async def upsert_faqs(
    req: FAQBulkUpdateRequest,
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> FAQListResponse:
    """Create or update FAQ entries by ID using dialect-safe persistence."""
    now = datetime.now(timezone.utc)
    for item in req.faqs:
        existing = await db.get(FAQ, item.id) if item.id is not None else None
        if existing is not None:
            existing.category = item.category
            existing.question = item.question
            existing.answer = item.answer
            existing.active = item.active
            existing.updated_at = now
        else:
            faq_kwargs: dict[str, Any] = {
                "category": item.category,
                "question": item.question,
                "answer": item.answer,
                "active": item.active,
                "updated_at": now,
            }
            db.add(FAQ(**faq_kwargs))

    await db.commit()

    faqs = list((await db.execute(select(FAQ).order_by(FAQ.id.asc()))).scalars().all())
    return FAQListResponse(
        faqs=[FAQOut.model_validate(item) for item in faqs],
        total=len(faqs),
    )


@router.post("/catalog/sync", response_model=CatalogSyncResponse)
async def sync_catalog(
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
    shopify: ShopifyClient = Depends(get_shopify_client),
) -> CatalogSyncResponse:
    """Sync non-pricing Shopify product metadata into PostgreSQL `catalog_products`."""
    products = await shopify.fetch_catalog_products()
    now = datetime.now(timezone.utc)
    synced_count = 0
    deactivated_count = 0

    for item in products:
        product_id = str(item.get("shopify_product_id") or "").strip()
        if not product_id:
            continue

        is_active = bool(item.get("active", True))
        existing = await db.get(CatalogProduct, product_id)
        if existing is None:
            db.add(
                CatalogProduct(
                    shopify_product_id=product_id,
                    title=str(item.get("title") or ""),
                    handle=str(item.get("handle") or ""),
                    concerns=list(item.get("concerns") or []),
                    routine_step=str(item.get("routine_step") or "general"),
                    description=str(item.get("description") or ""),
                    active=is_active,
                    synced_at=now,
                )
            )
            if not is_active:
                deactivated_count += 1
        else:
            if existing.active and not is_active:
                deactivated_count += 1
            existing.title = str(item.get("title") or "")
            existing.handle = str(item.get("handle") or "")
            existing.concerns = list(item.get("concerns") or [])
            existing.routine_step = str(item.get("routine_step") or "general")
            existing.description = str(item.get("description") or "")
            existing.active = is_active
            existing.synced_at = now
        synced_count += 1

    await db.commit()
    return CatalogSyncResponse(
        synced_count=synced_count,
        deactivated_count=deactivated_count,
        synced_at=now,
    )


@router.get("/settings", response_model=BotSettingsResponse)
async def get_bot_settings(
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
) -> BotSettingsResponse:
    """List all runtime bot configuration entries."""
    rows = list(
        (await db.execute(select(BotSetting).order_by(BotSetting.key.asc())))
        .scalars()
        .all()
    )
    return BotSettingsResponse(
        settings=[BotSettingItem.model_validate(row) for row in rows]
    )


@router.put("/settings", response_model=BotSettingsResponse)
async def update_bot_settings(
    req: BotSettingsUpdateRequest,
    _: AdminUser = Depends(require_admin_role),
    db: AsyncSession = Depends(get_db),
) -> BotSettingsResponse:
    """Upsert runtime bot configuration entries (strictly restricted to `admin` role)."""
    pairs: list[tuple[str, Any]]
    if isinstance(req.settings, dict):
        pairs = [(str(k), v) for k, v in req.settings.items()]
    else:
        pairs = [(item.key, item.value) for item in req.settings]

    now = datetime.now(timezone.utc)
    for key, value in pairs:
        cleaned_key = key.strip()
        if not cleaned_key:
            continue
        existing = await db.get(BotSetting, cleaned_key)
        if existing is None:
            db.add(BotSetting(key=cleaned_key, value=value, updated_at=now))
        else:
            existing.value = value
            existing.updated_at = now

    await db.commit()

    rows = list(
        (await db.execute(select(BotSetting).order_by(BotSetting.key.asc())))
        .scalars()
        .all()
    )
    return BotSettingsResponse(
        settings=[BotSettingItem.model_validate(row) for row in rows]
    )


@router.get("/analytics/summary", response_model=AnalyticsSummaryResponse)
async def get_analytics_summary(
    _: AdminUser = Depends(get_current_admin),
    db: AsyncSession = Depends(get_db),
    redis: Redis = Depends(get_redis),
) -> AnalyticsSummaryResponse:
    """Compute message volume, handoff rate, tool usage, resolution time, and queue depth."""
    message_rows = (
        await db.execute(select(Message.sender, Message.tool_calls))
    ).all()

    sender_counts: Counter[str] = Counter()
    tool_counts: Counter[str] = Counter()
    for sender, tool_calls in message_rows:
        sender_counts[str(sender)] += 1
        if isinstance(tool_calls, list):
            for tc in tool_calls:
                if isinstance(tc, dict) and tc.get("name"):
                    tool_counts[str(tc["name"])] += 1
        elif isinstance(tool_calls, dict) and tool_calls.get("name"):
            tool_counts[str(tool_calls["name"])] += 1

    total_messages = sum(sender_counts.values())

    ticket_rows = (
        await db.execute(
            select(
                HandoffTicket.reason,
                HandoffTicket.created_at,
                HandoffTicket.resolved_at,
            )
        )
    ).all()
    handoff_total = len(ticket_rows)

    reason_counts: Counter[str] = Counter()
    resolution_durations: list[float] = []
    for reason, created_at, resolved_at in ticket_rows:
        reason_counts[str(reason)] += 1
        if created_at is not None and resolved_at is not None:
            duration = (
                _ensure_utc(resolved_at) - _ensure_utc(created_at)
            ).total_seconds()
            if duration >= 0:
                resolution_durations.append(duration)

    total_conversations = int(
        (await db.execute(select(func.count(Conversation.phone)))).scalar_one() or 0
    )
    denominator = total_conversations if total_conversations > 0 else total_messages
    handoff_rate = round(handoff_total / denominator, 4) if denominator > 0 else 0.0

    avg_resolution_seconds = (
        round(sum(resolution_durations) / len(resolution_durations), 2)
        if resolution_durations
        else None
    )

    top_tool_calls = [
        {"name": name, "count": count}
        for name, count in tool_counts.most_common()
    ]

    arq_queue_depth = 0
    try:
        raw_depth = await redis.llen("arq:queue")
        arq_queue_depth = int(raw_depth or 0)
    except Exception:
        arq_queue_depth = 0

    failed_jobs = 0

    return AnalyticsSummaryResponse(
        message_volume_by_sender=dict(sender_counts),
        total_messages=total_messages,
        handoff_total=handoff_total,
        handoff_rate=handoff_rate,
        handoffs_by_reason=dict(reason_counts),
        top_tool_calls=top_tool_calls,
        avg_resolution_seconds=avg_resolution_seconds,
        arq_queue_depth=arq_queue_depth,
        failed_jobs=failed_jobs,
    )
