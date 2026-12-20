export type AdminRole = "admin" | "operator";

export interface AdminUser {
  id: number;
  email: string;
  role: AdminRole;
  created_at?: string | null;
}

export interface LoginRequest {
  email: string;
  password: string;
}

export interface LoginResponse {
  access_token: string;
  token_type: string;
  user?: AdminUser | null;
}

export type TicketStatus = "open" | "in_progress" | "resolved";

export interface HandoffTicket {
  id: number;
  phone: string;
  reason: string;
  status: TicketStatus;
  assigned_to?: number | null;
  created_at: string;
  resolved_at?: string | null;
}

export interface TicketListResponse {
  tickets: HandoffTicket[];
  total: number;
}

export type MessageSender = "customer" | "bot" | "human";

export type WorkerToolName =
  | "recommend_products"
  | "get_price_and_stock"
  | "get_order_assistance"
  | "trigger_human_handoff";

export interface ToolCallTrace {
  name: string;
  args?: Record<string, unknown>;
  result?: Record<string, unknown> | unknown;
  [key: string]: unknown;
}

export interface MessageItem {
  id: number;
  wa_message_id?: string | null;
  phone: string;
  sender: MessageSender;
  body: string;
  tool_calls?: ToolCallTrace[] | ToolCallTrace | null;
  created_at: string;
}

export interface ShopifyOrderSummary {
  order_id?: string;
  order_number?: string;
  financial_status?: string;
  fulfillment_status?: string;
  tracking_urls?: string[];
  order_status_url?: string;
  customer_phone?: string;
  customer_email?: string;
  total_price?: string;
  currency?: string;
  created_at?: string;
  [key: string]: unknown;
}

export interface ConversationMessagesResponse {
  phone?: string | null;
  messages: MessageItem[];
  total: number;
  human_takeover: boolean;
  live_orders: ShopifyOrderSummary[];
}

export interface TakeoverRequest {
  reason?: string | null;
}

export interface TakeoverResponse {
  phone: string;
  human_takeover: boolean;
  ticket?: HandoffTicket | null;
}

export interface ReplyRequest {
  body: string;
}

export interface ReplyResponse {
  message: MessageItem;
  wa_message_id?: string | null;
}

export interface ResumeResponse {
  phone: string;
  human_takeover: boolean;
  resolved_ticket_ids: number[];
}

export interface FAQItemIn {
  id?: number | null;
  category: string;
  question: string;
  answer: string;
  active?: boolean;
}

export interface FAQItem {
  id: number;
  category: string;
  question: string;
  answer: string;
  active: boolean;
  updated_at: string;
}

export interface FAQListResponse {
  faqs: FAQItem[];
  total: number;
}

export interface FAQBulkUpdateRequest {
  faqs: FAQItemIn[];
}

export interface CatalogSyncResponse {
  synced_count: number;
  deactivated_count: number;
  synced_at: string;
}

export interface BotSettingItem {
  key: string;
  value: unknown;
  updated_at?: string | null;
}

export interface BotSettingsResponse {
  settings: BotSettingItem[];
}

export interface BotSettingsUpdateRequest {
  settings: Record<string, unknown> | BotSettingItem[];
}

export interface TopToolCallItem {
  tool?: string;
  name?: string;
  count: number;
  [key: string]: unknown;
}

export interface AnalyticsSummaryResponse {
  message_volume_by_sender: Record<string, number>;
  total_messages: number;
  handoff_total: number;
  handoff_rate: number;
  handoffs_by_reason: Record<string, number>;
  top_tool_calls: TopToolCallItem[];
  avg_resolution_seconds?: number | null;
  arq_queue_depth: number;
  failed_jobs: number;
}

export type WsEventType =
  | "message_created"
  | "handoff_triggered"
  | "takeover_updated"
  | "conversation_resumed"
  | string;

export interface WsEventEnvelope<T = Record<string, unknown>> {
  type: WsEventType;
  data: T;
  timestamp: string;
}

export type WsConnectionStatus =
  | "connecting"
  | "connected"
  | "disconnected"
  | "unauthorized";
