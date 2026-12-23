"""Tests for Admin REST API endpoints, RBAC, locking, analytics, and WebSocket streaming."""

from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx
import pytest
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.api.deps import create_access_token
from app.config import get_settings
import jwt
from app.db.models import (
    FAQ,
    AdminUser,
    CatalogProduct,
    Conversation,
    HandoffTicket,
    Message,
)
from app.main import app
from app.redis_client import EVENTS_CHANNEL, is_takeover_flag_set, set_takeover_flag
from tests.conftest import (
    FakeArqPool,
    FakeRedis,
    FakeShopifyClient,
    FakeWhatsAppClient,
    InMemoryAsyncDB,
    clear_test_app_state,
    configure_test_app_state,
)


def _auth_headers(user: AdminUser) -> dict[str, str]:
    token = create_access_token(user.id, user.email, user.role)
    return {"Authorization": f"Bearer {token}"}


@pytest.mark.asyncio
async def test_admin_auth_login_logout_and_unauthenticated_401(
    client: httpx.AsyncClient,
    admin_user: AdminUser,
) -> None:
    unauth = await client.get("/api/admin/tickets")
    assert unauth.status_code == 401
    for method, path in (
        ("GET", "/api/admin/settings"),
        ("GET", "/api/admin/faqs"),
        ("GET", "/api/admin/analytics/summary"),
        ("POST", "/api/admin/conversations/+15550001111/takeover"),
    ):
        resp = await client.request(method, path)
        assert resp.status_code == 401, f"Expected 401 on {method} {path}"

    bad_pw = await client.post(
        "/api/admin/auth/login",
        json={"email": admin_user.email, "password": "WrongPassword!"},
    )
    assert bad_pw.status_code == 401

    ok = await client.post(
        "/api/admin/auth/login",
        json={"email": admin_user.email, "password": "AdminPass123!"},
    )
    assert ok.status_code == 200
    data = ok.json()
    assert data["token_type"] == "bearer"
    assert data["access_token"]
    assert data["user"]["email"] == admin_user.email
    assert data["user"]["role"] == "admin"

    set_cookie_header = ok.headers.get("set-cookie", "")
    assert "access_token=" in set_cookie_header
    assert "httponly" in set_cookie_header.lower()

    logout = await client.post("/api/admin/auth/logout")
    assert logout.status_code == 200
    assert logout.json() == {"status": "ok"}
    logout_cookie = logout.headers.get("set-cookie", "")
    assert "access_token=" in logout_cookie


@pytest.mark.asyncio
async def test_admin_auth_me_endpoint(
    client: httpx.AsyncClient,
    admin_user: AdminUser,
    operator_user: AdminUser,
) -> None:
    unauth = await client.get("/api/admin/auth/me")
    assert unauth.status_code == 401

    bearer_resp = await client.get(
        "/api/admin/auth/me",
        headers=_auth_headers(admin_user),
    )
    assert bearer_resp.status_code == 200
    bearer_data = bearer_resp.json()
    assert bearer_data["id"] == admin_user.id
    assert bearer_data["email"] == admin_user.email
    assert bearer_data["role"] == "admin"

    operator_token = create_access_token(
        operator_user.id,
        operator_user.email,
        operator_user.role,
    )
    client.cookies.set("access_token", operator_token)
    try:
        cookie_resp = await client.get("/api/admin/auth/me")
    finally:
        client.cookies.clear()
    assert cookie_resp.status_code == 200
    cookie_data = cookie_resp.json()
    assert cookie_data["id"] == operator_user.id
    assert cookie_data["email"] == operator_user.email
    assert cookie_data["role"] == "operator"


@pytest.mark.asyncio
async def test_list_tickets_filters_by_status_and_assigned_to(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    admin_user: AdminUser,
    operator_user: AdminUser,
) -> None:
    now = datetime.now(timezone.utc)
    fake_db.seed(
        HandoffTicket(
            id=1,
            phone="+15551110001",
            reason="Refund request",
            status="open",
            assigned_to=None,
            created_at=now - timedelta(minutes=10),
        ),
        HandoffTicket(
            id=2,
            phone="+15551110002",
            reason="Damaged box",
            status="in_progress",
            assigned_to=operator_user.id,
            created_at=now - timedelta(minutes=5),
        ),
        HandoffTicket(
            id=3,
            phone="+15551110003",
            reason="Allergy reaction",
            status="in_progress",
            assigned_to=admin_user.id,
            created_at=now - timedelta(minutes=2),
        ),
    )

    resp_open = await client.get(
        "/api/admin/tickets",
        params={"status": "open"},
        headers=_auth_headers(operator_user),
    )
    assert resp_open.status_code == 200
    assert resp_open.json()["total"] == 1
    assert resp_open.json()["tickets"][0]["id"] == 1

    resp_assigned = await client.get(
        "/api/admin/tickets",
        params={"status": "in_progress", "assigned_to": operator_user.id},
        headers=_auth_headers(operator_user),
    )
    assert resp_assigned.status_code == 200
    assert resp_assigned.json()["total"] == 1
    assert resp_assigned.json()["tickets"][0]["id"] == 2


@pytest.mark.asyncio
async def test_get_conversation_messages_paginated_orders_and_invalid_phone(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_shopify: FakeShopifyClient,
    operator_user: AdminUser,
) -> None:
    phone = "+15552223333"
    now = datetime.now(timezone.utc)
    fake_db.seed(
        Conversation(phone=phone, human_takeover=True),
        Message(
            id=1,
            wa_message_id="wamid.m1",
            phone=phone,
            sender="customer",
            body="First",
            created_at=now - timedelta(minutes=3),
        ),
        Message(
            id=2,
            wa_message_id=None,
            phone=phone,
            sender="bot",
            body="Second",
            created_at=now - timedelta(minutes=2),
        ),
        Message(
            id=3,
            wa_message_id="wamid.m3",
            phone=phone,
            sender="human",
            body="Third",
            created_at=now - timedelta(minutes=1),
        ),
    )
    fake_shopify.orders = [
        {"order_id": "o1", "order_number": "#1001", "customer_phone": phone},
        {"order_id": "o2", "order_number": "#9999", "customer_phone": "+15559990000"},
    ]

    resp = await client.get(
        f"/api/admin/conversations/{phone}/messages",
        params={"limit": 2, "offset": 1},
        headers=_auth_headers(operator_user),
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["phone"] == phone
    assert body["total"] == 3
    assert body["human_takeover"] is True
    assert [m["body"] for m in body["messages"]] == ["Second", "Third"]
    assert [o["order_number"] for o in body["live_orders"]] == ["#1001"]

    bad = await client.get(
        "/api/admin/conversations/invalid-phone/messages",
        headers=_auth_headers(operator_user),
    )
    assert bad.status_code == 400


@pytest.mark.asyncio
async def test_takeover_succeeds_while_phone_lock_is_held(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_redis: FakeRedis,
    operator_user: AdminUser,
) -> None:
    phone = "+15553334444"
    fake_db.seed(
        Conversation(phone=phone, human_takeover=False),
        HandoffTicket(id=10, phone=phone, reason="Escalated", status="open"),
    )
    # Actively hold the per-phone lock to verify takeover is strictly non-blocking.
    await fake_redis.set(f"lock:phone:{phone}", "worker-lock-token", nx=True, ex=60)

    resp = await client.post(
        f"/api/admin/conversations/{phone}/takeover",
        json={"reason": "VIP intervention"},
        headers=_auth_headers(operator_user),
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["phone"] == phone
    assert data["human_takeover"] is True
    assert data["ticket"]["status"] == "in_progress"
    assert data["ticket"]["assigned_to"] == operator_user.id
    assert data["ticket"]["reason"] == "VIP intervention"

    assert await is_takeover_flag_set(fake_redis, phone) is True
    assert any(
        ch == EVENTS_CHANNEL and json.loads(msg)["type"] == "takeover_updated"
        for ch, msg in fake_redis.published_events
    )


@pytest.mark.asyncio
async def test_reply_requires_takeover_handles_lock_timeout_and_sends_when_active(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_redis: FakeRedis,
    fake_whatsapp: FakeWhatsAppClient,
    operator_user: AdminUser,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    phone = "+15554445555"
    fake_db.seed(Conversation(phone=phone, human_takeover=False))

    # 1) 409 when human_takeover is False
    conflict = await client.post(
        f"/api/admin/conversations/{phone}/reply",
        json={"body": "Hello from agent"},
        headers=_auth_headers(operator_user),
    )
    assert conflict.status_code == 409
    assert fake_whatsapp.sent_messages == []

    # Enable takeover
    async with fake_db.session_factory()() as db:
        conv = await db.get(Conversation, phone)
        assert conv is not None
        conv.human_takeover = True
        await db.commit()

    # 2) 503 with Retry-After when phone_lock times out
    monkeypatch.setenv("PHONE_LOCK_WAIT_SECONDS", "0")
    get_settings.cache_clear()
    await fake_redis.set(f"lock:phone:{phone}", "busy-worker", nx=True, ex=30)

    busy = await client.post(
        f"/api/admin/conversations/{phone}/reply",
        json={"body": "Hello from agent"},
        headers=_auth_headers(operator_user),
    )
    assert busy.status_code == 503
    assert busy.headers.get("retry-after") == "5"
    assert fake_whatsapp.sent_messages == []

    # 3) Release lock -> 200 sends WhatsApp, stores human Message, publishes event
    await fake_redis.delete(f"lock:phone:{phone}")
    monkeypatch.setenv("PHONE_LOCK_WAIT_SECONDS", "1")
    get_settings.cache_clear()

    ok = await client.post(
        f"/api/admin/conversations/{phone}/reply",
        json={"body": "Happy to help with your order!"},
        headers=_auth_headers(operator_user),
    )
    assert ok.status_code == 200
    payload = ok.json()
    assert payload["message"]["sender"] == "human"
    assert payload["message"]["body"] == "Happy to help with your order!"
    assert payload["wa_message_id"] == "wamid.out.1"
    assert fake_whatsapp.sent_messages == [(phone, "Happy to help with your order!")]
    assert any(
        ch == EVENTS_CHANNEL and json.loads(msg)["type"] == "message_created"
        for ch, msg in fake_redis.published_events
    )


@pytest.mark.asyncio
async def test_resume_conversation_clears_takeover_resolves_tickets_and_publishes(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_redis: FakeRedis,
    operator_user: AdminUser,
) -> None:
    phone = "+15556667777"
    fake_db.seed(
        Conversation(phone=phone, human_takeover=True),
        HandoffTicket(id=21, phone=phone, reason="Issue 1", status="open"),
        HandoffTicket(id=22, phone=phone, reason="Issue 2", status="in_progress"),
    )
    await set_takeover_flag(fake_redis, phone)

    resp = await client.post(
        f"/api/admin/conversations/{phone}/resume",
        headers=_auth_headers(operator_user),
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["phone"] == phone
    assert data["human_takeover"] is False
    assert set(data["resolved_ticket_ids"]) == {21, 22}

    assert await is_takeover_flag_set(fake_redis, phone) is False
    async with fake_db.session_factory()() as db:
        conv = await db.get(Conversation, phone)
        assert conv is not None and conv.human_takeover is False
        for tid in (21, 22):
            t = await db.get(HandoffTicket, tid)
            assert t is not None
            assert t.status == "resolved"
            assert t.resolved_at is not None

    assert any(
        ch == EVENTS_CHANNEL and json.loads(msg)["type"] == "conversation_resumed"
        for ch, msg in fake_redis.published_events
    )


@pytest.mark.asyncio
async def test_faqs_get_and_put_ignores_unknown_client_id_on_insert(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    operator_user: AdminUser,
) -> None:
    fake_db.seed(
        FAQ(
            id=1,
            category="shipping",
            question="Shipping time?",
            answer="2-4 business days.",
            active=True,
        )
    )

    get_resp = await client.get("/api/admin/faqs", headers=_auth_headers(operator_user))
    assert get_resp.status_code == 200
    assert get_resp.json()["total"] == 1

    put_resp = await client.put(
        "/api/admin/faqs",
        json={
            "faqs": [
                {
                    "id": 1,
                    "category": "shipping",
                    "question": "Shipping time?",
                    "answer": "1-3 business days.",
                    "active": True,
                },
                {
                    "id": 9999,
                    "category": "returns",
                    "question": "Return window?",
                    "answer": "30 days.",
                    "active": True,
                },
            ]
        },
        headers=_auth_headers(operator_user),
    )
    assert put_resp.status_code == 200
    faqs = put_resp.json()["faqs"]
    assert put_resp.json()["total"] == 2
    assert faqs[0]["id"] == 1
    assert faqs[0]["answer"] == "1-3 business days."
    assert faqs[1]["id"] == 2  # Client-supplied unknown ID 9999 ignored on insert
    assert faqs[1]["question"] == "Return window?"


@pytest.mark.asyncio
async def test_admin_expired_and_tampered_jwt_rejected_401(
    client: httpx.AsyncClient,
    admin_user: AdminUser,
    test_settings: Any,
) -> None:
    expired_token = jwt.encode(
        {
            "sub": str(admin_user.id),
            "email": admin_user.email,
            "role": admin_user.role,
            "exp": datetime.now(timezone.utc) - timedelta(minutes=5),
        },
        test_settings.jwt_secret_key,
        algorithm=test_settings.jwt_algorithm,
    )
    expired_resp = await client.get(
        "/api/admin/settings",
        headers={"Authorization": f"Bearer {expired_token}"},
    )
    assert expired_resp.status_code == 401

    tampered_token = jwt.encode(
        {
            "sub": str(admin_user.id),
            "email": admin_user.email,
            "role": admin_user.role,
            "exp": datetime.now(timezone.utc) + timedelta(minutes=30),
        },
        "wrong-signing-secret-with-at-least-32-chars",
        algorithm=test_settings.jwt_algorithm,
    )
    tampered_resp = await client.get(
        "/api/admin/settings",
        headers={"Authorization": f"Bearer {tampered_token}"},
    )
    assert tampered_resp.status_code == 401


@pytest.mark.asyncio
async def test_catalog_product_schema_and_sync_exclude_pricing_columns(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_shopify: FakeShopifyClient,
    operator_user: AdminUser,
) -> None:
    column_names = {col.name for col in CatalogProduct.__table__.columns}
    for forbidden in ("price", "compare_at_price", "inventory_quantity", "in_stock"):
        assert forbidden not in column_names

    fake_shopify.catalog_products = [
        {
            "shopify_product_id": "prod_pricing_test",
            "title": "Mineral SPF",
            "handle": "mineral-spf",
            "concerns": ["sun"],
            "routine_step": "spf",
            "description": "Lightweight SPF 50.",
            "active": True,
            "price": "99.99",
            "inventory_quantity": 42,
        }
    ]
    resp = await client.post(
        "/api/admin/catalog/sync",
        headers=_auth_headers(operator_user),
    )
    assert resp.status_code == 200
    async with fake_db.session_factory()() as db:
        synced = await db.get(CatalogProduct, "prod_pricing_test")
        assert synced is not None
        assert synced.title == "Mineral SPF"
        assert not hasattr(synced, "price")
        assert not hasattr(synced, "inventory_quantity")


@pytest.mark.asyncio
async def test_catalog_sync_upserts_non_pricing_metadata(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_shopify: FakeShopifyClient,
    operator_user: AdminUser,
) -> None:
    fake_db.seed(
        CatalogProduct(
            shopify_product_id="prod_2",
            title="Old Title",
            handle="clearcalm-serum",
            concerns=["acne"],
            routine_step="serum",
            description="Old desc",
            active=True,
        )
    )

    resp = await client.post(
        "/api/admin/catalog/sync",
        headers=_auth_headers(operator_user),
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["synced_count"] == 2
    assert data["deactivated_count"] == 1

    async with fake_db.session_factory()() as db:
        p1 = await db.get(CatalogProduct, "prod_1")
        p2 = await db.get(CatalogProduct, "prod_2")
        assert p1 is not None and p1.active is True
        assert p2 is not None and p2.active is False


@pytest.mark.asyncio
async def test_settings_rbac_operator_403_and_admin_200(
    client: httpx.AsyncClient,
    admin_user: AdminUser,
    operator_user: AdminUser,
) -> None:
    op_get = await client.get("/api/admin/settings", headers=_auth_headers(operator_user))
    assert op_get.status_code == 200

    op_put = await client.put(
        "/api/admin/settings",
        json={"settings": {"tone_guidelines": "Friendly"}},
        headers=_auth_headers(operator_user),
    )
    assert op_put.status_code == 403

    admin_put = await client.put(
        "/api/admin/settings",
        json={"settings": {"tone_guidelines": "Warm & concise"}},
        headers=_auth_headers(admin_user),
    )
    assert admin_put.status_code == 200
    items = admin_put.json()["settings"]
    assert len(items) == 1
    assert items[0]["key"] == "tone_guidelines"
    assert items[0]["value"] == "Warm & concise"


@pytest.mark.asyncio
async def test_analytics_summary_aggregations_and_queue_depth(
    client: httpx.AsyncClient,
    fake_db: InMemoryAsyncDB,
    fake_redis: FakeRedis,
    operator_user: AdminUser,
) -> None:
    t0 = datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
    fake_db.seed(
        Conversation(phone="+15550001111", human_takeover=False),
        Conversation(phone="+15550002222", human_takeover=True),
        Message(
            id=1,
            wa_message_id="w1",
            phone="+15550001111",
            sender="customer",
            body="Hi",
            created_at=t0,
        ),
        Message(
            id=2,
            phone="+15550001111",
            sender="bot",
            body="Hello",
            tool_calls=[{"name": "recommend_products"}, {"name": "get_price_and_stock"}],
            created_at=t0 + timedelta(seconds=5),
        ),
        Message(
            id=3,
            phone="+15550002222",
            sender="human",
            body="Taking over",
            created_at=t0 + timedelta(seconds=10),
        ),
        HandoffTicket(
            id=1,
            phone="+15550002222",
            reason="Refund",
            status="resolved",
            created_at=t0,
            resolved_at=t0 + timedelta(seconds=120),
        ),
    )
    fake_redis.set_list("arq:queue", ["job-1", "job-2", "job-3"])

    resp = await client.get(
        "/api/admin/analytics/summary",
        headers=_auth_headers(operator_user),
    )
    assert resp.status_code == 200
    summary = resp.json()
    assert summary["message_volume_by_sender"] == {"customer": 1, "bot": 1, "human": 1}
    assert summary["total_messages"] == 3
    assert summary["handoff_total"] == 1
    assert summary["handoff_rate"] == 0.5
    assert summary["handoffs_by_reason"] == {"Refund": 1}
    assert {tc["name"]: tc["count"] for tc in summary["top_tool_calls"]} == {
        "recommend_products": 1,
        "get_price_and_stock": 1,
    }
    assert summary["avg_resolution_seconds"] == 120.0
    assert summary["arq_queue_depth"] == 3


def test_websocket_auth_origin_and_live_pubsub_streaming(
    test_settings: Any,
    fake_db: InMemoryAsyncDB,
    fake_redis: FakeRedis,
    fake_arq: FakeArqPool,
    fake_whatsapp: FakeWhatsAppClient,
    fake_shopify: FakeShopifyClient,
    operator_user: AdminUser,
) -> None:
    token = create_access_token(operator_user.id, operator_user.email, operator_user.role)
    configure_test_app_state(
        db=fake_db,
        redis=fake_redis,
        arq_pool=fake_arq,
        whatsapp=fake_whatsapp,
        shopify=fake_shopify,
    )
    try:
        sync_client = TestClient(app)

        # 1) Unauthenticated WS rejected with 1008
        with pytest.raises(WebSocketDisconnect) as exc_unauth:
            with sync_client.websocket_connect("/api/admin/ws"):
                pass
        assert exc_unauth.value.code == 1008

        # 2) Query param ?token=... rejected with 1008
        with pytest.raises(WebSocketDisconnect) as exc_query:
            with sync_client.websocket_connect(f"/api/admin/ws?token={token}"):
                pass
        assert exc_query.value.code == 1008

        # 3) Cookie auth with disallowed Origin rejected with 1008
        sync_client.cookies.set("access_token", token)
        with pytest.raises(WebSocketDisconnect) as exc_origin:
            with sync_client.websocket_connect(
                "/api/admin/ws",
                headers={"origin": "https://evil.example.com"},
            ):
                pass
        assert exc_origin.value.code == 1008

        # 4) Valid cookie + allowed Origin accepts and streams live published Pub/Sub event
        with sync_client.websocket_connect(
            "/api/admin/ws",
            headers={"origin": "http://localhost:3000"},
        ) as ws:
            deadline = time.monotonic() + 2.0
            while not fake_redis._subscribers.get(EVENTS_CHANNEL) and time.monotonic() < deadline:
                time.sleep(0.005)
            assert fake_redis._subscribers.get(EVENTS_CHANNEL)

            post_resp = sync_client.post(
                "/api/admin/conversations/+15557778888/takeover",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert post_resp.status_code == 200

            event = ws.receive_json()
            assert event["type"] == "takeover_updated"
            assert event["data"]["phone"] == "+15557778888"
            assert event["data"]["human_takeover"] is True

        # 5) Valid Bearer header auth also accepts and streams live published Pub/Sub event
        sync_client.cookies.clear()
        with sync_client.websocket_connect(
            "/api/admin/ws",
            headers={"Authorization": f"Bearer {token}"},
        ) as ws_bearer:
            deadline = time.monotonic() + 2.0
            while not fake_redis._subscribers.get(EVENTS_CHANNEL) and time.monotonic() < deadline:
                time.sleep(0.005)
            assert fake_redis._subscribers.get(EVENTS_CHANNEL)

            post_resp2 = sync_client.post(
                "/api/admin/conversations/+15557779999/takeover",
                headers={"Authorization": f"Bearer {token}"},
            )
            assert post_resp2.status_code == 200

            event2 = ws_bearer.receive_json()
            assert event2["type"] == "takeover_updated"
            assert event2["data"]["phone"] == "+15557779999"
    finally:
        clear_test_app_state()
