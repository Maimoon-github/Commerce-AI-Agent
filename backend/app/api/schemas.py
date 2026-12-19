"""Pydantic v2 request and response schemas for the Admin API."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


# ---------------------------------------------------------------------------
# Auth
# ---------------------------------------------------------------------------


class LoginRequest(BaseModel):
    """Credentials payload for operator/admin login."""

    email: str = Field(..., min_length=1)
    password: str = Field(..., min_length=1)


class AdminUserOut(BaseModel):
    """Serialized admin/operator user profile (never exposes password_hash)."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    email: str
    role: str
    created_at: datetime | None = None


class LoginResponse(BaseModel):
    """JWT login response containing bearer token and user profile."""

    access_token: str
    token_type: str = "bearer"
    user: AdminUserOut | None = None


# ---------------------------------------------------------------------------
# Handoff Tickets
# ---------------------------------------------------------------------------


class HandoffTicketOut(BaseModel):
    """Serialized handoff escalation ticket."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    phone: str
    reason: str
    status: str
    assigned_to: int | None = None
    created_at: datetime
    resolved_at: datetime | None = None


class TicketListResponse(BaseModel):
    """Filtered list of handoff tickets."""

    tickets: list[HandoffTicketOut]
    total: int


# ---------------------------------------------------------------------------
# Conversations & Messages
# ---------------------------------------------------------------------------


class MessageOut(BaseModel):
    """Serialized inbound or outbound conversation message."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    wa_message_id: str | None = None
    phone: str
    sender: str
    body: str
    tool_calls: list[dict[str, Any]] | dict[str, Any] | None = None
    created_at: datetime


class ConversationMessagesResponse(BaseModel):
    """Paginated message history alongside takeover state and live Shopify orders."""

    phone: str | None = None
    messages: list[MessageOut]
    total: int
    human_takeover: bool
    live_orders: list[dict[str, Any]] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# Operator Actions
# ---------------------------------------------------------------------------


class TakeoverRequest(BaseModel):
    """Optional payload when an operator claims a customer conversation."""

    reason: str | None = None


class TakeoverResponse(BaseModel):
    """Result of pausing the bot and claiming a conversation."""

    phone: str
    human_takeover: bool = True
    ticket: HandoffTicketOut | None = None


class ReplyRequest(BaseModel):
    """Manual outbound WhatsApp message body from a human operator."""

    body: str = Field(..., min_length=1, max_length=4096)


class ReplyResponse(BaseModel):
    """Persisted human reply result."""

    message: MessageOut
    wa_message_id: str | None = None


class ResumeResponse(BaseModel):
    """Result of releasing a conversation back to the AI bot."""

    phone: str
    human_takeover: bool = False
    resolved_ticket_ids: list[int] = Field(default_factory=list)


# ---------------------------------------------------------------------------
# FAQs & Catalog
# ---------------------------------------------------------------------------


class FAQItemIn(BaseModel):
    """Input FAQ entry for bulk create/update operations."""

    id: int | None = None
    category: str = Field(..., min_length=1)
    question: str = Field(..., min_length=1)
    answer: str = Field(..., min_length=1)
    active: bool = True


class FAQOut(BaseModel):
    """Serialized FAQ entry."""

    model_config = ConfigDict(from_attributes=True)

    id: int
    category: str
    question: str
    answer: str
    active: bool
    updated_at: datetime


class FAQListResponse(BaseModel):
    """List of managed FAQ entries."""

    faqs: list[FAQOut]
    total: int = 0


class FAQBulkUpdateRequest(BaseModel):
    """Bulk replace/upsert payload for brand FAQs."""

    faqs: list[FAQItemIn]


class CatalogSyncResponse(BaseModel):
    """Summary of a manual Shopify-to-PostgreSQL catalog metadata sync."""

    synced_count: int
    deactivated_count: int = 0
    synced_at: datetime = Field(default_factory=lambda: datetime.now(timezone.utc))


# ---------------------------------------------------------------------------
# Bot Settings
# ---------------------------------------------------------------------------


class BotSettingItem(BaseModel):
    """Single key-value runtime bot configuration item."""

    model_config = ConfigDict(from_attributes=True)

    key: str = Field(..., min_length=1)
    value: Any
    updated_at: datetime | None = None


class BotSettingsResponse(BaseModel):
    """All runtime bot configuration entries."""

    settings: list[BotSettingItem]


class BotSettingsUpdateRequest(BaseModel):
    """Update payload for runtime bot configuration."""

    settings: dict[str, Any] | list[BotSettingItem]


# ---------------------------------------------------------------------------
# Analytics
# ---------------------------------------------------------------------------


class AnalyticsSummaryResponse(BaseModel):
    """Operational, tool-usage, handoff, and ARQ queue metrics summary."""

    message_volume_by_sender: dict[str, int]
    total_messages: int
    handoff_total: int
    handoff_rate: float
    handoffs_by_reason: dict[str, int]
    top_tool_calls: list[dict[str, Any]]
    avg_resolution_seconds: float | None = None
    arq_queue_depth: int
    failed_jobs: int
