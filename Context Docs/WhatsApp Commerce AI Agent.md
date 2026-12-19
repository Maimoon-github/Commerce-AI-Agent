# WhatsApp Commerce AI Agent: Canonical Core Architecture & Web Dashboard Specification

## 1. Prerequisites & Runtime Topology
- **Meta Channel:** Meta Business Portfolio linked to a Meta Developer App (WhatsApp product enabled) and an attached WhatsApp Business phone number. If the number is active on the WhatsApp Business mobile app, use Meta Coexistence (where supported) or migrate the number to Cloud API. Customers use standard WhatsApp or WhatsApp Business with no separate client UI.
- **Core Services:** Python `3.12` or `3.13` (single codebase running FastAPI web process + ARQ worker processes), Redis (ARQ job queue, `wamid` dedup keys, per-phone mutex locks, Pub/Sub event bus), and PostgreSQL (primary state store).
- **External APIs:** Meta WhatsApp Cloud API, Google Gemini API (`google-genai`), Shopify Store API.

---

## 2. Canonical Architecture

```mermaid
flowchart TD
    C["Customers (WhatsApp)"] <--> WA["Meta WhatsApp Cloud API (Portfolio + App + Number)"]

    WA -->|"HTTPS POST /webhook"| WH["FastAPI Webhook (HMAC verify, drop status events, Redis wamid dedup, 200 OK)"]
    WH -->|"Enqueue job"| R["Redis (ARQ Queue + lock:phone:e164 + Pub/Sub)"]
    R -->|"Dequeue + lock per phone"| W["ARQ Async Workers (Parallel across phones, FIFO per phone)"]

    W <-->|"Read/write state & history"| DB["PostgreSQL (conversations, messages, handoff_tickets, catalog_products, faqs, bot_settings, admin_users)"]
    W <-->|"Prompts & function-call JSON"| GEM["Google Gemini API (google-genai)"]

    subgraph WorkerTools["Worker-Executed Tools (Not called by Gemini directly)"]
        T1["1. Product Recommendation (Catalog + skin concerns + FAQs)"]
        T2["2. Real-Time Price & Stock (Live Shopify lookup)"]
        T3["3. Order Assistance (Verified status, tracking, fulfillment, checkout link)"]
        T4["4. Mandatory Human Handoff (human_takeover=true + ticket + alert)"]
    end

    W --> T1
    W --> T2
    W --> T3
    W --> T4

    T1 <--> DB
    T2 <--> SH["Shopify Store API (Live prices, stock, orders)"]
    T3 <--> SH
    T4 --> DB
    T4 -->|"Publish alert"| R

    W -->|"Shared Sender: POST /{phone-number-id}/messages (only if human_takeover=false)"| WA

    UI["Web Dashboard (Next.js + TypeScript)"] <-->|"HTTPS /api/admin/* + WS /api/admin/ws (JWT Auth)"| ADM["FastAPI Admin API (Same FastAPI process)"]
    ADM <--> DB
    ADM <-->|"Pub/Sub + lock:phone:e164"| R
    ADM <-->|"Read-only order context & catalog sync"| SH
    ADM -->|"Shared Sender: POST /{phone-number-id}/messages (human reply)"| WA
```

> **Execution Boundary:** Gemini never accesses PostgreSQL, Shopify, Redis, or WhatsApp. Gemini emits structured function-call requests; the ARQ worker validates arguments, executes the tool, feeds structured output back to Gemini, and enforces both `human_takeover` gates.

---

## 3. End-to-End Execution Flow
1. **Webhook Ingress (`POST /webhook`):** FastAPI verifies `X-Hub-Signature-256` (Meta HMAC), ignores non-message status webhooks (`sent`, `delivered`, `read`), atomically deduplicates by WhatsApp message ID in Redis (`SET dedup:wamid:{wamid} 1 NX EX 86400`), enqueues the payload to ARQ, and immediately returns `200 OK`.
2. **Per-Phone Serialization & Durable Persist:** An ARQ worker acquires `lock:phone:{e164}` in Redis so concurrent customers run in parallel while messages from the same phone execute strictly in order. The worker upserts `conversations` and inserts the inbound row into `messages` (`ON CONFLICT (wa_message_id) DO NOTHING` as a durable second-layer dedup), then publishes the message event to Redis Pub/Sub.
3. **Pre-LLM Handoff Gate:** Worker checks `conversations.human_takeover`. If `true`, it releases the lock and exits without calling Gemini.
4. **Gemini Reasoning & Tool Loop:** If `human_takeover = false`, the worker loads recent `messages` (including prior human operator messages) and `bot_settings`, calls `google-genai`, and executes requested tools (Section 4) until Gemini produces a final reply or triggers handoff.
5. **Post-LLM Handoff Gate & Send:** Immediately before outbound delivery, the worker re-reads `conversations.human_takeover` from PostgreSQL. If an operator took over during inference (or Tool 4 fired), the bot draft is discarded. Otherwise, the worker calls the shared WhatsApp sender (`POST /{phone-number-id}/messages`), persists the outbound `bot` message, and publishes to Redis Pub/Sub.
6. **Human Takeover, Reply & Resume:** Operators claim/reply via `/api/admin/*` and release the thread via `/resume`, which sets `human_takeover = false` and resolves the ticket.

---

## 4. Mandatory Worker-Executed Tools

| Tool | Source of Truth | Execution & Safety Contract |
| --- | --- | --- |
| `recommend_products` | PostgreSQL (`catalog_products`, `faqs`) | Matches customer skin concern, routine step, and budget against synced catalog metadata and FAQs. Recommends only active catalog items; never quotes price or stock from PostgreSQL. |
| `get_price_and_stock` | Shopify Store API (live via `httpx`) | Mandatory before quoting any price, discount, or inventory availability. Never answered from prompt memory or cached catalog rows. |
| `get_order_assistance` | Shopify Store API (live via `httpx`) | Fetches live order status, fulfillment, tracking URLs, and checkout links. Worker verifies ownership against the caller's E.164 phone (or order number matched to phone/email) before returning data to Gemini. |
| `trigger_human_handoff` | PostgreSQL + Redis Pub/Sub | Mandatory on refunds, cancellations, damaged items, complaints, low model confidence, or explicit human request. Atomically sets `conversations.human_takeover = true`, creates/updates an `open` row in `handoff_tickets`, and publishes a handoff alert event (plus optional webhook to Slack/Chatwoot). |

---

## 5. PostgreSQL Schema

- **`conversations`**: `phone` (`TEXT` PK, E.164), `human_takeover` (`BOOLEAN NOT NULL DEFAULT false`), `updated_at` (`TIMESTAMPTZ`).
- **`messages`**: `id` (`BIGSERIAL` PK), `wa_message_id` (`TEXT UNIQUE NULL`), `phone` (`TEXT` FK -> `conversations.phone`), `sender` (`TEXT` check: `customer` | `bot` | `human`), `body` (`TEXT`), `tool_calls` (`JSONB NULL`), `created_at` (`TIMESTAMPTZ`).
- **`handoff_tickets`**: `id` (`BIGSERIAL` PK), `phone` (`TEXT` FK -> `conversations.phone`), `reason` (`TEXT`), `status` (`TEXT` check: `open` | `in_progress` | `resolved`), `assigned_to` (`BIGINT NULL` FK -> `admin_users.id`), `created_at` (`TIMESTAMPTZ`), `resolved_at` (`TIMESTAMPTZ NULL`).
- **`catalog_products`**: `shopify_product_id` (`TEXT` PK), `title` (`TEXT`), `handle` (`TEXT`), `concerns` (`TEXT[]`), `routine_step` (`TEXT`), `description` (`TEXT`), `active` (`BOOLEAN`), `synced_at` (`TIMESTAMPTZ`).
- **`faqs`**: `id` (`BIGSERIAL` PK), `category` (`TEXT`), `question` (`TEXT`), `answer` (`TEXT`), `active` (`BOOLEAN`), `updated_at` (`TIMESTAMPTZ`).
- **`bot_settings`**: `key` (`TEXT` PK — tone, handoff rules, prompt config), `value` (`JSONB`), `updated_at` (`TIMESTAMPTZ`).
- **`admin_users`**: `id` (`BIGSERIAL` PK), `email` (`TEXT UNIQUE`), `password_hash` (`TEXT`, Argon2), `role` (`TEXT` check: `admin` | `operator`), `created_at` (`TIMESTAMPTZ`).

---

## 6. Web Dashboard & Admin API Specification

### UI Stack Decision
- **Primary Production UI:** **Next.js + TypeScript** SPA (aligned with `enterprise_os`), consuming `/api/admin/*` and `WS /api/admin/ws` behind the same HTTPS reverse proxy.
- **Supported Alternatives:** React (Vite) SPA, or server-rendered `Jinja2 + HTMX` inside FastAPI for a single-deployable MVP.
- **Day-1 Rollout Option:** Go live with the backend first by routing Redis/worker handoff alerts to Slack or Chatwoot, then attach the Next.js dashboard without backend changes. (Do not use Grafana for v1 chat/takeover workflows.)

### Four Dashboard Views
1. **Inbox & Handoff Queue:** Open/in-progress tickets sorted by wait time (phone, trigger reason, assignee, unread count), chronological chat view (`customer`, `bot`, `human` + `tool_calls` badges), live Shopify order sidebar, manual reply box, and **Take Over / Resume Bot** toggle.
2. **Catalog & FAQs:** CRUD for `faqs` and manual/scheduled Shopify -> `catalog_products` sync trigger + status.
3. **Bot Settings:** Edit `bot_settings` (tone guidelines, handoff triggers/thresholds) without code redeployment.
4. **Audit & Analytics:** Message volume, handoff rate by reason, top product/order tool calls, resolution latency, and failed ARQ job counts queried from PostgreSQL and Redis.

### FastAPI `/api/admin/*` Contract (JWT Cookie/Bearer Auth)

| Endpoint | Purpose | Execution & State Rules |
| --- | --- | --- |
| `POST /api/admin/auth/login` | Authenticate operator | Verifies Argon2 hash (`pwdlib`), issues signed JWT (`pyjwt`). |
| `GET /api/admin/tickets` | Filter handoff queue | Filters `handoff_tickets` by `status`, `assigned_to`. |
| `GET /api/admin/conversations/{phone}/messages` | Load thread & sidebar context | Paginated `messages` + `conversations.human_takeover` + live Shopify order summary. |
| `POST /api/admin/conversations/{phone}/takeover` | Pause bot & claim thread | Immediately sets `human_takeover = true` (does not wait on `lock:phone:{e164}` so in-flight workers trip the post-LLM gate), opens/assigns ticket, publishes Pub/Sub event. |
| `POST /api/admin/conversations/{phone}/reply` | Send human WhatsApp reply | Requires `human_takeover = true`; acquires `lock:phone:{e164}`, calls shared WhatsApp sender (`POST /{phone-number-id}/messages`), inserts `human` row in `messages`, publishes Pub/Sub event. |
| `POST /api/admin/conversations/{phone}/resume` | Release thread to bot | Acquires `lock:phone:{e164}`, sets `human_takeover = false`, sets ticket `status = resolved` + `resolved_at`, publishes Pub/Sub event. |
| `GET/PUT /api/admin/faqs` & `POST /api/admin/catalog/sync` | Manage knowledge & catalog | Updates `faqs`; syncs non-pricing product metadata from Shopify into `catalog_products`. |
| `GET/PUT /api/admin/settings` | Manage runtime bot behavior | Reads/writes `bot_settings` (`admin` role required for `PUT`). |
| `GET /api/admin/analytics/summary` | Operational & commerce metrics | Aggregates volume, tool usage, handoff reasons, resolution SLA, and queue depth. |
| `WS /api/admin/ws` | Real-time dashboard stream | Authenticates JWT, subscribes to Redis Pub/Sub for inbound/outbound messages and ticket state changes. |

---

## 7. Verified Invariants
- **Sub-second `200 OK` Webhook Latency:** `/webhook` performs only HMAC verification, status-event drop, Redis `wamid` `SET NX`, and Redis enqueue—zero PostgreSQL, Shopify, or Gemini I/O on the webhook path.
- **Per-Phone Ordering:** `lock:phone:{e164}` serializes worker processing and human outbound replies per customer without blocking other customers.
- **Strict Auth Boundary:** `/webhook` enforces Meta HMAC signature validation; `/api/admin/*` and `/api/admin/ws` enforce JWT + role validation. The browser never talks directly to PostgreSQL, Redis, Shopify, or Meta.
- **Zero-Leakage Bot Pause:** Non-blocking `/takeover` write + dual `human_takeover` checks (pre-LLM and post-LLM pre-send) guarantee the bot cannot send a late reply after human takeover.

---

## 8. Python `requirements.txt` (Python 3.12 / 3.13)

```txt
# Web server, webhook, admin REST & WebSockets
fastapi
uvicorn[standard]

# Config & schema validation (.env loaded natively via pydantic-settings)
pydantic
pydantic-settings

# Admin authentication
pyjwt[crypto]
pwdlib[argon2]

# Official Google Gemini SDK
google-genai

# Async HTTP client (WhatsApp Cloud API + Shopify Store API)
httpx

# Queue, parallel async workers, per-phone locks & Pub/Sub
redis
arq

# PostgreSQL ORM, async driver & migrations
sqlalchemy[asyncio]
asyncpg
alembic

# Retries & structured logging
tenacity
structlog

# Testing
pytest
pytest-asyncio
```
