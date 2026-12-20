"""Deterministic in-memory async test doubles and shared pytest fixtures."""

from __future__ import annotations

import asyncio
import copy
import sys
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

import httpx
import pytest
import pytest_asyncio
from sqlalchemy.exc import IntegrityError
from sqlalchemy.sql import operators
from sqlalchemy.sql.elements import (
    BinaryExpression,
    BooleanClauseList,
    False_,
    Null,
    True_,
    UnaryExpression,
)
from sqlalchemy.sql.functions import Function as SQLFunction

from app.api.deps import (
    get_arq_pool,
    get_db,
    get_redis,
    get_shopify_client,
    get_whatsapp_client,
    hash_password,
)
from app.clients.gemini import GeminiTurnResult
from app.config import Settings, get_settings
from app.db.models import (
    FAQ,
    AdminUser,
    BotSetting,
    CatalogProduct,
    Conversation,
    HandoffTicket,
    Message,
)
from app.main import app
from app.worker.tools import normalize_e164


# ---------------------------------------------------------------------------
# FakeRedis & FakePubSub
# ---------------------------------------------------------------------------


class FakePubSub:
    """In-memory async Pub/Sub subscriber backed by asyncio.Queue."""

    def __init__(self, redis: FakeRedis) -> None:
        self._redis = redis
        self._channels: set[str] = set()
        self._queue: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()
        self._closed = False

    async def subscribe(self, *channels: str) -> None:
        for channel in channels:
            self._channels.add(channel)
            self._redis._subscribers.setdefault(channel, set()).add(self)

    async def unsubscribe(self, *channels: str) -> None:
        targets = channels or tuple(self._channels)
        for channel in targets:
            self._channels.discard(channel)
            subs = self._redis._subscribers.get(channel)
            if subs is not None:
                subs.discard(self)

    async def listen(self) -> AsyncIterator[dict[str, Any]]:
        while not self._closed:
            item = await self._queue.get()
            if item is None:
                break
            yield item

    def _enqueue(self, payload: dict[str, Any]) -> None:
        if not self._closed:
            self._queue.put_nowait(payload)

    async def aclose(self) -> None:
        if not self._closed:
            self._closed = True
            await self.unsubscribe()
            self._queue.put_nowait(None)

    async def close(self) -> None:
        await self.aclose()


class FakeRedis:
    """Deterministic async Redis double supporting locks, dedup, Pub/Sub, and queue depth."""

    def __init__(self) -> None:
        self._kv: dict[str, tuple[str, float | None]] = {}
        self._lists: dict[str, list[str]] = {}
        self._subscribers: dict[str, set[FakePubSub]] = {}
        self.published_events: list[tuple[str, str]] = []

    def _purge_if_expired(self, key: str) -> None:
        entry = self._kv.get(key)
        if entry is None:
            return
        _, expires_at = entry
        if expires_at is not None and time.monotonic() >= expires_at:
            self._kv.pop(key, None)

    async def get(self, key: str) -> str | None:
        self._purge_if_expired(key)
        entry = self._kv.get(key)
        return entry[0] if entry is not None else None

    async def set(
        self,
        key: str,
        val: Any,
        nx: bool = False,
        ex: int | float | None = None,
    ) -> bool | None:
        self._purge_if_expired(key)
        if nx and key in self._kv:
            return None
        expires_at = (time.monotonic() + float(ex)) if ex is not None else None
        self._kv[key] = (str(val), expires_at)
        return True

    async def delete(self, *keys: str) -> int:
        deleted = 0
        for key in keys:
            if key in self._kv:
                del self._kv[key]
                deleted += 1
        return deleted

    async def eval(
        self,
        script: str,
        numkeys: int,
        *keys_and_args: Any,
    ) -> int:
        if numkeys != 1 or len(keys_and_args) < 2:
            raise ValueError("FakeRedis.eval expects 1 key and at least 1 arg")
        if "redis.call('get', KEYS[1]) == ARGV[1]" in script:
            key = str(keys_and_args[0])
            expected_token = str(keys_and_args[1])
            current = await self.get(key)
            if current == expected_token:
                await self.delete(key)
                return 1
            return 0
        raise NotImplementedError(f"Unsupported Lua script in FakeRedis: {script}")

    async def publish(self, channel: str, message: Any) -> int:
        raw_message = message if isinstance(message, str) else str(message)
        self.published_events.append((channel, raw_message))
        subscribers = list(self._subscribers.get(channel, ()))
        for sub in subscribers:
            sub._enqueue(
                {
                    "type": "message",
                    "pattern": None,
                    "channel": channel,
                    "data": raw_message,
                }
            )
        return len(subscribers)

    def pubsub(self) -> FakePubSub:
        return FakePubSub(self)

    async def llen(self, key: str) -> int:
        return len(self._lists.get(key, []))

    def set_list(self, key: str, items: list[str]) -> None:
        self._lists[key] = list(items)

    async def aclose(self) -> None:
        for subs in list(self._subscribers.values()):
            for sub in list(subs):
                await sub.aclose()

    async def close(self) -> None:
        await self.aclose()


# ---------------------------------------------------------------------------
# FakeArqPool
# ---------------------------------------------------------------------------


@dataclass
class FakeArqPool:
    """In-memory ARQ pool recording enqueued jobs with optional failure injection."""

    redis: FakeRedis | None = None
    enqueued: list[dict[str, Any]] = field(default_factory=list)
    fail_next: bool = False

    async def enqueue_job(
        self,
        function_name: str,
        *args: Any,
        **kwargs: Any,
    ) -> dict[str, Any]:
        if self.fail_next:
            self.fail_next = False
            raise RuntimeError("Simulated ARQ enqueue failure")
        job = {
            "job_id": f"job-{len(self.enqueued) + 1}",
            "name": function_name,
            "args": args,
            "kwargs": kwargs,
        }
        self.enqueued.append(job)
        if self.redis is not None:
            self.redis._lists.setdefault("arq:queue", []).append(job["job_id"])
        return job

    async def aclose(self) -> None:
        return None

    async def close(self) -> None:
        return None


# ---------------------------------------------------------------------------
# InMemoryAsyncDB & FakeAsyncSession
# ---------------------------------------------------------------------------


_PK_ATTR: dict[type[Any], str] = {
    Conversation: "phone",
    Message: "id",
    AdminUser: "id",
    HandoffTicket: "id",
    CatalogProduct: "shopify_product_id",
    FAQ: "id",
    BotSetting: "key",
}

_AUTOINCREMENT_MODELS: frozenset[type[Any]] = frozenset(
    {Message, AdminUser, HandoffTicket, FAQ}
)


def _clone_orm(obj: Any) -> Any:
    """Create a detached copy of an ORM instance preserving all column attributes."""
    model_cls = type(obj)
    clone = model_cls()
    for col in model_cls.__table__.columns:
        setattr(clone, col.key, copy.deepcopy(getattr(obj, col.key, None)))
    return clone


def _copy_orm_attrs(src: Any, dst: Any) -> None:
    """Copy column attribute values from `src` to `dst` in place."""
    for col in type(src).__table__.columns:
        setattr(dst, col.key, copy.deepcopy(getattr(src, col.key, None)))


def _resolve_literal(node: Any) -> Any:
    if isinstance(node, True_):
        return True
    if isinstance(node, False_):
        return False
    if isinstance(node, Null):
        return None
    if hasattr(node, "value"):
        return node.value
    return node


def _eval_criterion(row: Any, expr: Any) -> bool:
    """Evaluate a SQLAlchemy WHERE criterion against an ORM model instance."""
    if isinstance(expr, BooleanClauseList):
        op_name = getattr(expr.operator, "__name__", "")
        results = [_eval_criterion(row, clause) for clause in expr.clauses]
        return any(results) if op_name == "or_" else all(results)

    if isinstance(expr, BinaryExpression):
        col_name = getattr(expr.left, "key", None)
        if col_name is None:
            raise NotImplementedError(f"Unsupported binary left operand: {expr.left!r}")
        actual = getattr(row, col_name, None)
        expected = _resolve_literal(expr.right)
        op = expr.operator
        op_name = getattr(op, "__name__", "")

        if op is operators.eq or op is operators.is_:
            return actual == expected
        if op is operators.ne or op is operators.is_not:
            return actual != expected
        if op is operators.in_op or op_name == "in_op":
            return actual in (expected or ())
        if op is operators.not_in_op or op_name == "not_in_op":
            return actual not in (expected or ())
        if op is operators.lt:
            return actual is not None and actual < expected
        if op is operators.le:
            return actual is not None and actual <= expected
        if op is operators.gt:
            return actual is not None and actual > expected
        if op is operators.ge:
            return actual is not None and actual >= expected
        raise NotImplementedError(f"Unsupported binary operator: {op!r}")

    if isinstance(expr, UnaryExpression):
        if expr.modifier is operators.not_:
            return not _eval_criterion(row, expr.element)

    raise NotImplementedError(f"Unsupported WHERE expression: {expr!r}")


class _FakeScalarResult:
    """Mimics SQLAlchemy ScalarResult."""

    def __init__(self, items: list[Any]) -> None:
        self._items = items

    def all(self) -> list[Any]:
        return list(self._items)

    def first(self) -> Any:
        return self._items[0] if self._items else None

    def one(self) -> Any:
        if len(self._items) != 1:
            raise RuntimeError(f"Expected 1 scalar row, got {len(self._items)}")
        return self._items[0]

    def one_or_none(self) -> Any:
        if len(self._items) > 1:
            raise RuntimeError(f"Expected at most 1 scalar row, got {len(self._items)}")
        return self._items[0] if self._items else None


class _FakeResult:
    """Mimics SQLAlchemy CursorResult / Result for select queries."""

    def __init__(self, rows: list[Any], *, is_entity: bool) -> None:
        self._rows = rows
        self._is_entity = is_entity

    def scalars(self) -> _FakeScalarResult:
        if self._is_entity:
            return _FakeScalarResult(self._rows)
        return _FakeScalarResult(
            [row[0] if isinstance(row, tuple) else row for row in self._rows]
        )

    def all(self) -> list[Any]:
        return list(self._rows)

    def first(self) -> Any:
        return self._rows[0] if self._rows else None

    def scalar_one(self) -> Any:
        return self.scalars().one()

    def scalar_one_or_none(self) -> Any:
        return self.scalars().one_or_none()


class InMemoryAsyncDB:
    """Stateful in-memory database backing all 7 ORM tables with sequence IDs."""

    def __init__(self) -> None:
        self.tables: dict[type[Any], dict[Any, Any]] = {
            model: {} for model in _PK_ATTR
        }
        self._sequences: dict[type[Any], int] = {
            model: 0 for model in _AUTOINCREMENT_MODELS
        }

    def next_id(self, model: type[Any]) -> int:
        self._sequences[model] += 1
        return self._sequences[model]

    def seed(self, *objects: Any) -> None:
        """Directly commit seed ORM objects into the in-memory store."""
        now = datetime.now(timezone.utc)
        for obj in objects:
            model = type(obj)
            pk_attr = _PK_ATTR[model]
            pk_val = getattr(obj, pk_attr, None)
            if pk_val is None and model in _AUTOINCREMENT_MODELS:
                pk_val = self.next_id(model)
                setattr(obj, pk_attr, pk_val)
            elif model in _AUTOINCREMENT_MODELS and isinstance(pk_val, int):
                self._sequences[model] = max(self._sequences[model], pk_val)
            self._apply_defaults(obj, now)
            self.tables[model][pk_val] = _clone_orm(obj)

    @staticmethod
    def _apply_defaults(obj: Any, now: datetime) -> None:
        if isinstance(obj, Conversation):
            if obj.human_takeover is None:
                obj.human_takeover = False
            if obj.updated_at is None:
                obj.updated_at = now
        elif isinstance(obj, Message):
            if obj.created_at is None:
                obj.created_at = now
        elif isinstance(obj, AdminUser):
            if obj.created_at is None:
                obj.created_at = now
        elif isinstance(obj, HandoffTicket):
            if obj.status is None:
                obj.status = "open"
            if obj.created_at is None:
                obj.created_at = now
        elif isinstance(obj, CatalogProduct):
            if obj.concerns is None:
                obj.concerns = []
            if obj.active is None:
                obj.active = True
            if obj.synced_at is None:
                obj.synced_at = now
        elif isinstance(obj, FAQ):
            if obj.active is None:
                obj.active = True
            if obj.updated_at is None:
                obj.updated_at = now
        elif isinstance(obj, BotSetting):
            if obj.updated_at is None:
                obj.updated_at = now

    def session_factory(self) -> Callable[[], FakeAsyncSession]:
        """Return a callable producing sessions bound to this InMemoryAsyncDB."""
        def _factory() -> FakeAsyncSession:
            return FakeAsyncSession(self)

        return _factory


class FakeAsyncSession:
    """AsyncSession test double supporting ORM identity map, flush, commit, rollback, and select."""

    bind = None

    def __init__(self, store: InMemoryAsyncDB) -> None:
        self._store = store
        self._new: list[Any] = []
        self._identity_map: dict[tuple[type[Any], Any], Any] = {}

    async def __aenter__(self) -> FakeAsyncSession:
        return self

    async def __aexit__(self, exc_type: Any, *_: Any) -> None:
        if exc_type is not None:
            await self.rollback()
        await self.close()

    def get_bind(self) -> None:
        return None

    def add(self, obj: Any) -> None:
        if obj not in self._new:
            self._new.append(obj)

    async def get(self, model: type[Any], pk: Any) -> Any | None:
        key = (model, pk)
        if key in self._identity_map:
            return self._identity_map[key]
        pk_attr = _PK_ATTR[model]
        for obj in self._new:
            if type(obj) is model and getattr(obj, pk_attr, None) == pk:
                return obj
        committed = self._store.tables[model].get(pk)
        if committed is None:
            return None
        working = _clone_orm(committed)
        self._identity_map[key] = working
        return working

    def _validate_and_stage(self, *, persist: bool) -> None:
        now = datetime.now(timezone.utc)
        staged_tables: dict[type[Any], dict[Any, Any]] = {
            model: dict(rows) for model, rows in self._store.tables.items()
        }

        for (model, pk), working in self._identity_map.items():
            InMemoryAsyncDB._apply_defaults(working, now)
            staged_tables[model][pk] = _clone_orm(working) if persist else working

        for obj in self._new:
            model = type(obj)
            pk_attr = _PK_ATTR[model]
            pk_val = getattr(obj, pk_attr, None)
            if pk_val is None and model in _AUTOINCREMENT_MODELS:
                pk_val = self._store.next_id(model)
                setattr(obj, pk_attr, pk_val)
            InMemoryAsyncDB._apply_defaults(obj, now)

            if pk_val in staged_tables[model]:
                raise IntegrityError("INSERT", {}, Exception(f"Duplicate PK {pk_val}"))

            if model is Message and obj.wa_message_id is not None:
                for existing in staged_tables[Message].values():
                    if existing.wa_message_id == obj.wa_message_id:
                        raise IntegrityError(
                            "INSERT",
                            {},
                            Exception(f"Duplicate wa_message_id {obj.wa_message_id}"),
                        )
            if model is AdminUser:
                for existing in staged_tables[AdminUser].values():
                    if existing.email == obj.email:
                        raise IntegrityError(
                            "INSERT",
                            {},
                            Exception(f"Duplicate email {obj.email}"),
                        )

            staged_tables[model][pk_val] = _clone_orm(obj) if persist else obj

        if persist:
            self._store.tables = staged_tables

    async def flush(self) -> None:
        self._validate_and_stage(persist=False)
        for obj in self._new:
            model = type(obj)
            pk_attr = _PK_ATTR[model]
            pk_val = getattr(obj, pk_attr)
            self._identity_map[(model, pk_val)] = obj
        self._new.clear()

    async def commit(self) -> None:
        self._validate_and_stage(persist=True)
        self._new.clear()
        self._identity_map.clear()

    async def rollback(self) -> None:
        self._new.clear()
        self._identity_map.clear()

    async def refresh(self, obj: Any) -> None:
        model = type(obj)
        pk_attr = _PK_ATTR[model]
        pk_val = getattr(obj, pk_attr, None)
        committed = self._store.tables[model].get(pk_val)
        if committed is not None:
            _copy_orm_attrs(committed, obj)
            return
        working = self._identity_map.get((model, pk_val))
        if working is not None and working is not obj:
            _copy_orm_attrs(working, obj)

    async def close(self) -> None:
        return None

    async def aclose(self) -> None:
        return None

    def _current_rows(self, model: type[Any]) -> list[Any]:
        pk_attr = _PK_ATTR[model]
        rows_by_pk: dict[Any, Any] = {}
        for pk, committed in self._store.tables[model].items():
            key = (model, pk)
            if key in self._identity_map:
                rows_by_pk[pk] = self._identity_map[key]
            else:
                working = _clone_orm(committed)
                self._identity_map[key] = working
                rows_by_pk[pk] = working
        for obj in self._new:
            if type(obj) is model:
                pk_val = getattr(obj, pk_attr, None)
                rows_by_pk[pk_val if pk_val is not None else id(obj)] = obj
        return list(rows_by_pk.values())

    async def execute(self, stmt: Any) -> _FakeResult:
        col_descs = stmt.column_descriptions
        if not col_descs:
            raise NotImplementedError(f"Unsupported statement: {stmt!r}")

        model = col_descs[0].get("entity")
        if model is None:
            raise NotImplementedError(f"Missing entity in select: {stmt!r}")

        rows = self._current_rows(model)

        for criterion in stmt._where_criteria:
            rows = [row for row in rows if _eval_criterion(row, criterion)]

        for clause in reversed(stmt._order_by_clauses):
            if isinstance(clause, UnaryExpression):
                is_desc = clause.modifier is operators.desc_op
                col_key = clause.element.key
            else:
                is_desc = False
                col_key = clause.key
            rows.sort(
                key=lambda r, k=col_key: (getattr(r, k) is None, getattr(r, k)),
                reverse=is_desc,
            )

        offset_val = getattr(stmt._offset_clause, "value", None)
        limit_val = getattr(stmt._limit_clause, "value", None)
        if offset_val is not None:
            rows = rows[int(offset_val) :]
        if limit_val is not None:
            rows = rows[: int(limit_val)]

        is_full_entity = (
            len(col_descs) == 1 and col_descs[0].get("expr") is model
        )
        if is_full_entity:
            return _FakeResult(rows, is_entity=True)

        first_expr = col_descs[0].get("expr")
        if isinstance(first_expr, SQLFunction) and first_expr.name == "count":
            return _FakeResult([(len(rows),)], is_entity=False)

        col_keys = [desc["expr"].key for desc in col_descs]
        projected = [tuple(getattr(row, key) for key in col_keys) for row in rows]
        return _FakeResult(projected, is_entity=False)


# ---------------------------------------------------------------------------
# Fake External Clients (WhatsApp, Shopify, Gemini)
# ---------------------------------------------------------------------------


class FakeWhatsAppClient:
    """In-memory WhatsApp client recording outbound `(to_phone, body)` messages."""

    def __init__(self) -> None:
        self.sent_messages: list[tuple[str, str]] = []

    async def send_text_message(self, to_phone: str, body: str) -> dict[str, Any]:
        self.sent_messages.append((to_phone, body))
        return {
            "messaging_product": "whatsapp",
            "messages": [{"id": f"wamid.out.{len(self.sent_messages)}"}],
        }

    async def aclose(self) -> None:
        return None


class FakeShopifyClient:
    """Configurable in-memory Shopify client enforcing E.164 order ownership."""

    def __init__(
        self,
        *,
        catalog_products: list[dict[str, Any]] | None = None,
        price_stock_map: dict[str, dict[str, Any]] | None = None,
        orders: list[dict[str, Any]] | None = None,
    ) -> None:
        self.catalog_products: list[dict[str, Any]] = catalog_products or [
            {
                "shopify_product_id": "prod_1",
                "title": "HydraBarrier Gentle Cleanser",
                "handle": "hydrabarrier-cleanser",
                "concerns": ["dryness", "sensitivity"],
                "routine_step": "cleanser",
                "description": "Ceramide-rich fragrance-free daily cleanser.",
                "active": True,
            },
            {
                "shopify_product_id": "prod_2",
                "title": "ClearCalm Salicylic Serum",
                "handle": "clearcalm-serum",
                "concerns": ["acne", "blemishes"],
                "routine_step": "serum",
                "description": "2% BHA clarifying serum.",
                "active": False,
            },
        ]
        self.price_stock_map: dict[str, dict[str, Any]] = price_stock_map or {}
        self.orders: list[dict[str, Any]] = orders or []
        self.price_stock_queries: list[str] = []

    async def get_price_and_stock(self, product_query: str) -> dict[str, Any]:
        self.price_stock_queries.append(product_query)
        key = product_query.strip().lower()
        if key in self.price_stock_map:
            return self.price_stock_map[key]
        return {
            "found": True,
            "query": product_query,
            "currency": "USD",
            "products": [
                {
                    "shopify_product_id": "prod_1",
                    "title": product_query,
                    "handle": "hydrabarrier-cleanser",
                    "variants": [
                        {
                            "variant_id": "var_1",
                            "title": "150ml",
                            "price": "28.00",
                            "compare_at_price": None,
                            "inventory_quantity": 14,
                            "in_stock": True,
                        }
                    ],
                }
            ],
        }

    async def get_orders_for_customer(
        self,
        phone: str,
        order_number: str | None = None,
    ) -> list[dict[str, Any]]:
        try:
            target_phone = normalize_e164(phone)
        except ValueError:
            return []
        if not target_phone:
            return []

        target_num = order_number.strip().lstrip("#").lower() if order_number else ""
        matched: list[dict[str, Any]] = []
        for order in self.orders:
            try:
                order_phone = normalize_e164(str(order.get("customer_phone") or ""))
            except ValueError:
                continue
            if not order_phone or order_phone != target_phone:
                continue
            order_num = str(order.get("order_number") or "").lstrip("#").lower()
            if target_num and order_num != target_num:
                continue
            matched.append(dict(order))
        return matched

    async def fetch_catalog_products(self) -> list[dict[str, Any]]:
        return [dict(item) for item in self.catalog_products]

    async def aclose(self) -> None:
        return None


class FakeGeminiClient:
    """Scripted Gemini turn client with optional async hook for race/takeover tests."""

    def __init__(
        self,
        turns: list[GeminiTurnResult] | None = None,
        *,
        on_call: Callable[[int, str, list[dict[str, Any]]], Awaitable[None] | None] | None = None,
    ) -> None:
        self._turns: list[GeminiTurnResult] = list(turns or [])
        self._on_call = on_call
        self.calls: list[dict[str, Any]] = []

    async def generate_turn(
        self,
        system_instruction: str,
        contents: list[dict[str, Any]],
    ) -> GeminiTurnResult:
        call_index = len(self.calls)
        self.calls.append(
            {
                "system_instruction": system_instruction,
                "contents": copy.deepcopy(contents),
            }
        )
        if self._on_call is not None:
            res = self._on_call(call_index, system_instruction, contents)
            if asyncio.iscoroutine(res):
                await res
        if not self._turns:
            return GeminiTurnResult(text="Default assistant reply")
        return self._turns.pop(0)

    async def aclose(self) -> None:
        return None


# ---------------------------------------------------------------------------
# App Wiring Helper & Pytest Fixtures
# ---------------------------------------------------------------------------


def configure_test_app_state(
    *,
    db: InMemoryAsyncDB,
    redis: FakeRedis,
    arq_pool: FakeArqPool,
    whatsapp: FakeWhatsAppClient,
    shopify: FakeShopifyClient,
) -> None:
    """Bind in-memory test doubles onto FastAPI `app.state` and dependency overrides."""
    app.state.redis = redis
    app.state.arq_pool = arq_pool
    app.state.whatsapp_client = whatsapp
    app.state.shopify_client = shopify

    session_factory = db.session_factory()

    async def _override_get_db() -> AsyncIterator[FakeAsyncSession]:
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = _override_get_db
    app.dependency_overrides[get_redis] = lambda: redis
    app.dependency_overrides[get_arq_pool] = lambda: arq_pool
    app.dependency_overrides[get_whatsapp_client] = lambda: whatsapp
    app.dependency_overrides[get_shopify_client] = lambda: shopify


def clear_test_app_state() -> None:
    """Reset FastAPI dependency overrides and app.state references."""
    app.dependency_overrides.clear()
    app.state.redis = None
    app.state.arq_pool = None
    app.state.whatsapp_client = None
    app.state.shopify_client = None


@pytest.fixture
def test_settings(monkeypatch: pytest.MonkeyPatch) -> Settings:
    """Configure deterministic non-production Settings for tests."""
    env_overrides = {
        "META_APP_SECRET": "test-meta-app-secret",
        "META_VERIFY_TOKEN": "test-meta-verify-token",
        "META_ACCESS_TOKEN": "test-meta-access-token",
        "META_PHONE_NUMBER_ID": "1234567890",
        "GEMINI_API_KEY": "test-gemini-key",
        "SHOPIFY_STORE_DOMAIN": "test-store.myshopify.com",
        "SHOPIFY_ACCESS_TOKEN": "shpat_test_token",
        "JWT_SECRET_KEY": "test-jwt-secret-key-at-least-32-chars-long",
        "JWT_ALGORITHM": "HS256",
        "JWT_EXPIRE_MINUTES": "60",
        "ENVIRONMENT": "test",
        "CORS_ORIGINS": "http://localhost:3000",
        "PHONE_LOCK_TTL_SECONDS": "10",
        "PHONE_LOCK_WAIT_SECONDS": "1",
        "WEBHOOK_MAX_BODY_BYTES": "1048576",
        "HANDOFF_ALERT_WEBHOOK_URL": "",
    }
    for key, value in env_overrides.items():
        monkeypatch.setenv(key, value)
    get_settings.cache_clear()
    settings = get_settings()
    yield settings
    get_settings.cache_clear()


@pytest.fixture
def fake_redis() -> FakeRedis:
    return FakeRedis()


@pytest.fixture
def fake_arq(fake_redis: FakeRedis) -> FakeArqPool:
    return FakeArqPool(redis=fake_redis)


@pytest.fixture
def fake_db() -> InMemoryAsyncDB:
    return InMemoryAsyncDB()


@pytest.fixture
def fake_whatsapp() -> FakeWhatsAppClient:
    return FakeWhatsAppClient()


@pytest.fixture
def fake_shopify() -> FakeShopifyClient:
    return FakeShopifyClient()


@pytest.fixture
def admin_user(fake_db: InMemoryAsyncDB) -> AdminUser:
    user = AdminUser(
        id=1,
        email="admin@commerce.test",
        password_hash=hash_password("AdminPass123!"),
        role="admin",
    )
    fake_db.seed(user)
    return user


@pytest.fixture
def operator_user(fake_db: InMemoryAsyncDB) -> AdminUser:
    user = AdminUser(
        id=2,
        email="operator@commerce.test",
        password_hash=hash_password("OperatorPass123!"),
        role="operator",
    )
    fake_db.seed(user)
    return user


@pytest_asyncio.fixture
async def client(
    test_settings: Settings,
    fake_db: InMemoryAsyncDB,
    fake_redis: FakeRedis,
    fake_arq: FakeArqPool,
    fake_whatsapp: FakeWhatsAppClient,
    fake_shopify: FakeShopifyClient,
) -> AsyncIterator[httpx.AsyncClient]:
    """HTTPX AsyncClient bound to the FastAPI app with in-memory fakes."""
    configure_test_app_state(
        db=fake_db,
        redis=fake_redis,
        arq_pool=fake_arq,
        whatsapp=fake_whatsapp,
        shopify=fake_shopify,
    )
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as ac:
        yield ac
    clear_test_app_state()
