"""Tests for Meta WhatsApp webhook verification, HMAC security, dedup, and fast-ack."""

from __future__ import annotations

import ast
import hashlib
import hmac
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from app.api import webhook as webhook_module
from app.config import get_settings
from app.db.session import get_db
from app.main import app
from tests.conftest import FakeArqPool, FakeRedis


def _sign_body(raw_body: bytes, secret: str) -> str:
    digest = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def _build_whatsapp_payload(wamid: str, from_phone: str = "15551234567", body: str = "Hi") -> dict[str, Any]:
    return {
        "object": "whatsapp_business_account",
        "entry": [
            {
                "id": "waba_1",
                "changes": [
                    {
                        "field": "messages",
                        "value": {
                            "messaging_product": "whatsapp",
                            "messages": [
                                {
                                    "from": from_phone,
                                    "id": wamid,
                                    "timestamp": "1730000000",
                                    "type": "text",
                                    "text": {"body": body},
                                }
                            ],
                        },
                    }
                ],
            }
        ],
    }


@pytest.mark.asyncio
async def test_webhook_get_verification_success_and_failure(
    client: httpx.AsyncClient,
    test_settings: Any,
) -> None:
    ok_resp = await client.get(
        "/webhook",
        params={
            "hub.mode": "subscribe",
            "hub.verify_token": test_settings.meta_verify_token,
            "hub.challenge": "challenge_abc_123",
        },
    )
    assert ok_resp.status_code == 200
    assert ok_resp.text == "challenge_abc_123"

    bad_token_resp = await client.get(
        "/webhook",
        params={
            "hub.mode": "subscribe",
            "hub.verify_token": "wrong-token",
            "hub.challenge": "challenge_abc_123",
        },
    )
    assert bad_token_resp.status_code == 403

    bad_mode_resp = await client.get(
        "/webhook",
        params={
            "hub.mode": "unsubscribe",
            "hub.verify_token": test_settings.meta_verify_token,
            "hub.challenge": "challenge_abc_123",
        },
    )
    assert bad_mode_resp.status_code == 403


@pytest.mark.asyncio
async def test_webhook_post_valid_hmac_enqueues_job(
    client: httpx.AsyncClient,
    test_settings: Any,
    fake_arq: FakeArqPool,
) -> None:
    payload = _build_whatsapp_payload("wamid.valid.1", body="Need a moisturizer")
    raw_body = json.dumps(payload).encode("utf-8")
    sig = _sign_body(raw_body, test_settings.meta_app_secret)

    resp = await client.post(
        "/webhook",
        content=raw_body,
        headers={
            "Content-Type": "application/json",
            "X-Hub-Signature-256": sig,
        },
    )
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "enqueued": 1}
    assert len(fake_arq.enqueued) == 1
    job = fake_arq.enqueued[0]
    assert job["name"] == "process_inbound_message"
    assert job["args"][0] == {
        "wa_message_id": "wamid.valid.1",
        "phone": "15551234567",
        "body": "Need a moisturizer",
    }


@pytest.mark.asyncio
async def test_webhook_post_missing_invalid_and_empty_secret_rejected(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_arq: FakeArqPool,
) -> None:
    payload = _build_whatsapp_payload("wamid.auth.1")
    raw_body = json.dumps(payload).encode("utf-8")

    missing_sig = await client.post(
        "/webhook",
        content=raw_body,
        headers={"Content-Type": "application/json"},
    )
    assert missing_sig.status_code == 401

    invalid_sig = await client.post(
        "/webhook",
        content=raw_body,
        headers={
            "Content-Type": "application/json",
            "X-Hub-Signature-256": "sha256=" + "0" * 64,
        },
    )
    assert invalid_sig.status_code == 403

    monkeypatch.setenv("META_APP_SECRET", "")
    get_settings.cache_clear()
    empty_secret_resp = await client.post(
        "/webhook",
        content=raw_body,
        headers={
            "Content-Type": "application/json",
            "X-Hub-Signature-256": _sign_body(raw_body, ""),
        },
    )
    assert empty_secret_resp.status_code == 403
    assert fake_arq.enqueued == []


@pytest.mark.asyncio
async def test_webhook_post_oversized_body_returns_413_before_hmac(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_arq: FakeArqPool,
) -> None:
    monkeypatch.setenv("WEBHOOK_MAX_BODY_BYTES", "64")
    get_settings.cache_clear()

    oversized = b'{"entry": "' + (b"x" * 128) + b'"}'
    # Omit X-Hub-Signature-256 to prove size cap runs before HMAC check (returns 413, not 401).
    resp = await client.post(
        "/webhook",
        content=oversized,
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 413
    assert fake_arq.enqueued == []


@pytest.mark.asyncio
async def test_webhook_post_chunked_streaming_oversized_body_returns_413(
    client: httpx.AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    fake_arq: FakeArqPool,
) -> None:
    monkeypatch.setenv("WEBHOOK_MAX_BODY_BYTES", "64")
    get_settings.cache_clear()

    async def _chunked_body():
        yield b'{"entry": "'
        yield b"x" * 40
        yield b"y" * 40
        yield b'"}'

    # Async generator sends Transfer-Encoding: chunked without Content-Length,
    # exercising the streaming byte-counter path inside webhook.py before HMAC.
    resp = await client.post(
        "/webhook",
        content=_chunked_body(),
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 413
    assert fake_arq.enqueued == []


@pytest.mark.asyncio
async def test_webhook_post_ignores_status_only_events(
    client: httpx.AsyncClient,
    test_settings: Any,
    fake_arq: FakeArqPool,
) -> None:
    status_payload = {
        "object": "whatsapp_business_account",
        "entry": [
            {
                "id": "waba_1",
                "changes": [
                    {
                        "field": "messages",
                        "value": {
                            "messaging_product": "whatsapp",
                            "statuses": [
                                {"id": "wamid.s1", "status": "sent"},
                                {"id": "wamid.s2", "status": "delivered"},
                                {"id": "wamid.s3", "status": "read"},
                            ],
                        },
                    }
                ],
            }
        ],
    }
    raw_body = json.dumps(status_payload).encode("utf-8")
    sig = _sign_body(raw_body, test_settings.meta_app_secret)

    resp = await client.post(
        "/webhook",
        content=raw_body,
        headers={"Content-Type": "application/json", "X-Hub-Signature-256": sig},
    )
    assert resp.status_code == 200
    assert resp.json() == {"status": "ok", "enqueued": 0}
    assert fake_arq.enqueued == []


@pytest.mark.asyncio
async def test_webhook_post_deduplicates_duplicate_wamid(
    client: httpx.AsyncClient,
    test_settings: Any,
    fake_arq: FakeArqPool,
) -> None:
    payload = _build_whatsapp_payload("wamid.dup.1", body="Hello")
    raw_body = json.dumps(payload).encode("utf-8")
    sig = _sign_body(raw_body, test_settings.meta_app_secret)
    headers = {"Content-Type": "application/json", "X-Hub-Signature-256": sig}

    first = await client.post("/webhook", content=raw_body, headers=headers)
    second = await client.post("/webhook", content=raw_body, headers=headers)

    assert first.status_code == 200
    assert first.json() == {"status": "ok", "enqueued": 1}
    assert second.status_code == 200
    assert second.json() == {"status": "ok", "enqueued": 0}
    assert len(fake_arq.enqueued) == 1


@pytest.mark.asyncio
async def test_webhook_post_arq_failure_rolls_back_dedup_so_retry_succeeds(
    client: httpx.AsyncClient,
    test_settings: Any,
    fake_arq: FakeArqPool,
    fake_redis: FakeRedis,
) -> None:
    payload = _build_whatsapp_payload("wamid.retry.1", body="Order status?")
    raw_body = json.dumps(payload).encode("utf-8")
    sig = _sign_body(raw_body, test_settings.meta_app_secret)
    headers = {"Content-Type": "application/json", "X-Hub-Signature-256": sig}

    fake_arq.fail_next = True
    failed_resp = await client.post("/webhook", content=raw_body, headers=headers)
    assert failed_resp.status_code == 503
    assert await fake_redis.get("dedup:wamid:wamid.retry.1") is None
    assert fake_arq.enqueued == []

    retry_resp = await client.post("/webhook", content=raw_body, headers=headers)
    assert retry_resp.status_code == 200
    assert retry_resp.json() == {"status": "ok", "enqueued": 1}
    assert len(fake_arq.enqueued) == 1


@pytest.mark.asyncio
async def test_webhook_has_zero_db_shopify_or_gemini_imports_or_io(
    client: httpx.AsyncClient,
    test_settings: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    webhook_path = Path(webhook_module.__file__)
    tree = ast.parse(webhook_path.read_text(encoding="utf-8"))
    imported_modules: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported_modules.add(alias.name)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported_modules.add(node.module)

    forbidden_substrings = ("sqlalchemy", "app.db", "shopify", "gemini", "google.genai")
    for mod in imported_modules:
        assert not any(bad in mod for bad in forbidden_substrings), (
            f"Webhook must not import DB/Shopify/Gemini module: {mod}"
        )

    # Runtime proof: override get_db to explode if invoked during /webhook
    async def _explode_db() -> None:
        raise AssertionError("get_db must never be invoked by /webhook")

    app.dependency_overrides[get_db] = _explode_db

    payload = _build_whatsapp_payload("wamid.isolated.1")
    raw_body = json.dumps(payload).encode("utf-8")
    sig = _sign_body(raw_body, test_settings.meta_app_secret)
    resp = await client.post(
        "/webhook",
        content=raw_body,
        headers={"Content-Type": "application/json", "X-Hub-Signature-256": sig},
    )
    assert resp.status_code == 200
