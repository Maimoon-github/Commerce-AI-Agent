import type {
  AdminUser,
  AnalyticsSummaryResponse,
  BotSettingsResponse,
  BotSettingsUpdateRequest,
  CatalogSyncResponse,
  ConversationMessagesResponse,
  FAQBulkUpdateRequest,
  FAQListResponse,
  LoginRequest,
  LoginResponse,
  ReplyRequest,
  ReplyResponse,
  ResumeResponse,
  TakeoverRequest,
  TakeoverResponse,
  TicketListResponse,
  TicketStatus,
} from "@/types/admin";

const envApiBaseUrl = process.env.NEXT_PUBLIC_API_BASE_URL?.trim();

export const API_BASE_URL = (
  envApiBaseUrl
    ? envApiBaseUrl
    : process.env.NODE_ENV === "production"
      ? ""
      : "http://localhost:8000"
).replace(/\/+$/, "");

export class ApiError extends Error {
  readonly status: number;
  readonly detail: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, detail: string, retryAfterSeconds?: number) {
    super(detail);
    this.name = "ApiError";
    this.status = status;
    this.detail = detail;
    this.retryAfterSeconds = retryAfterSeconds;
    Object.setPrototypeOf(this, ApiError.prototype);
  }
}

let unauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function isSafeExternalUrl(url?: string | null): boolean {
  if (!url || typeof url !== "string") {
    return false;
  }
  const trimmed = url.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function parseRetryAfterSeconds(headerValue: string | null): number | undefined {
  if (!headerValue) {
    return undefined;
  }
  const trimmed = headerValue.trim();
  if (!trimmed) {
    return undefined;
  }
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.ceil(numeric);
  }
  const parsedDateMs = Date.parse(trimmed);
  if (!Number.isNaN(parsedDateMs)) {
    const deltaSeconds = Math.ceil((parsedDateMs - Date.now()) / 1000);
    return deltaSeconds > 0 ? deltaSeconds : 0;
  }
  return undefined;
}

function formatFastApiDetail(rawBody: unknown, status: number, statusText: string): string {
  if (rawBody && typeof rawBody === "object" && "detail" in rawBody) {
    const detail = (rawBody as { detail: unknown }).detail;
    if (typeof detail === "string" && detail.trim()) {
      return detail.trim();
    }
    if (Array.isArray(detail)) {
      const messages = detail
        .map((entry) => {
          if (typeof entry === "string") {
            return entry;
          }
          if (entry && typeof entry === "object") {
            const item = entry as { loc?: unknown; msg?: unknown };
            const msg = typeof item.msg === "string" ? item.msg : JSON.stringify(entry);
            if (Array.isArray(item.loc) && item.loc.length > 0) {
              const loc = item.loc.map((part) => String(part)).join(".");
              return `${loc}: ${msg}`;
            }
            return msg;
          }
          return String(entry);
        })
        .filter((msg) => msg.length > 0);
      if (messages.length > 0) {
        return messages.join("; ");
      }
    }
    if (detail !== undefined && detail !== null) {
      return JSON.stringify(detail);
    }
  }
  if (typeof rawBody === "string" && rawBody.trim()) {
    return rawBody.trim();
  }
  return statusText || `Request failed with status ${status}`;
}

export interface ApiRequestOptions extends RequestInit {
  suppressUnauthorizedRedirect?: boolean;
}

export async function apiRequest<T>(
  path: string,
  init: ApiRequestOptions = {},
): Promise<T> {
  const { suppressUnauthorizedRedirect = false, ...fetchInit } = init;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${API_BASE_URL}${normalizedPath}`;

  const headers = new Headers(fetchInit.headers);
  if (!headers.has("Accept")) {
    headers.set("Accept", "application/json");
  }
  const method = (fetchInit.method ?? "GET").toUpperCase();
  if ((method === "POST" || method === "PUT") && !headers.has("X-Requested-With")) {
    headers.set("X-Requested-With", "fetch");
  }
  if (
    fetchInit.body !== undefined &&
    !(typeof FormData !== "undefined" && fetchInit.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(url, {
    ...fetchInit,
    credentials: "include",
    headers,
  });

  const text = await response.text();
  let parsedBody: unknown = undefined;
  if (text) {
    try {
      parsedBody = JSON.parse(text) as unknown;
    } catch {
      parsedBody = text;
    }
  }

  if (!response.ok) {
    const pathWithoutQuery = normalizedPath.split("?")[0];
    if (
      response.status === 401 &&
      !suppressUnauthorizedRedirect &&
      pathWithoutQuery !== "/api/admin/auth/login"
    ) {
      unauthorizedHandler?.();
    }

    const retryAfterSeconds =
      response.status === 429 || response.status === 503
        ? parseRetryAfterSeconds(response.headers.get("Retry-After"))
        : undefined;

    const detail = formatFastApiDetail(
      parsedBody,
      response.status,
      response.statusText,
    );
    throw new ApiError(response.status, detail, retryAfterSeconds);
  }

  if (response.status === 204 || !text) {
    return undefined as T;
  }

  return parsedBody as T;
}

export function login(payload: LoginRequest): Promise<LoginResponse> {
  return apiRequest<LoginResponse>("/api/admin/auth/login", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function logout(): Promise<{ status: string }> {
  return apiRequest<{ status: string }>("/api/admin/auth/logout", {
    method: "POST",
  });
}

export function getMe(options?: {
  suppressUnauthorizedRedirect?: boolean;
}): Promise<AdminUser> {
  return apiRequest<AdminUser>("/api/admin/auth/me", {
    suppressUnauthorizedRedirect: options?.suppressUnauthorizedRedirect ?? false,
  });
}

export interface GetTicketsParams {
  status?: TicketStatus | string;
  assigned_to?: number;
}

export function getTickets(
  params?: GetTicketsParams,
): Promise<TicketListResponse> {
  const search = new URLSearchParams();
  if (params?.status) {
    search.set("status", params.status);
  }
  if (params?.assigned_to !== undefined && params.assigned_to !== null) {
    search.set("assigned_to", String(params.assigned_to));
  }
  const qs = search.toString();
  return apiRequest<TicketListResponse>(
    qs ? `/api/admin/tickets?${qs}` : "/api/admin/tickets",
  );
}

export interface GetConversationMessagesParams {
  limit?: number;
  offset?: number;
}

export function getConversationMessages(
  phone: string,
  params?: GetConversationMessagesParams,
): Promise<ConversationMessagesResponse> {
  const search = new URLSearchParams();
  if (params?.limit !== undefined) {
    search.set("limit", String(params.limit));
  }
  if (params?.offset !== undefined) {
    search.set("offset", String(params.offset));
  }
  const qs = search.toString();
  const basePath = `/api/admin/conversations/${encodeURIComponent(phone)}/messages`;
  return apiRequest<ConversationMessagesResponse>(
    qs ? `${basePath}?${qs}` : basePath,
  );
}

export function takeoverConversation(
  phone: string,
  payload?: TakeoverRequest,
): Promise<TakeoverResponse> {
  return apiRequest<TakeoverResponse>(
    `/api/admin/conversations/${encodeURIComponent(phone)}/takeover`,
    {
      method: "POST",
      ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
    },
  );
}

export function replyConversation(
  phone: string,
  payload: ReplyRequest,
): Promise<ReplyResponse> {
  return apiRequest<ReplyResponse>(
    `/api/admin/conversations/${encodeURIComponent(phone)}/reply`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
}

export function resumeConversation(phone: string): Promise<ResumeResponse> {
  return apiRequest<ResumeResponse>(
    `/api/admin/conversations/${encodeURIComponent(phone)}/resume`,
    {
      method: "POST",
    },
  );
}

export function getFaqs(): Promise<FAQListResponse> {
  return apiRequest<FAQListResponse>("/api/admin/faqs");
}

export function updateFaqs(
  payload: FAQBulkUpdateRequest,
): Promise<FAQListResponse> {
  return apiRequest<FAQListResponse>("/api/admin/faqs", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function syncCatalog(): Promise<CatalogSyncResponse> {
  return apiRequest<CatalogSyncResponse>("/api/admin/catalog/sync", {
    method: "POST",
  });
}

export function getSettings(): Promise<BotSettingsResponse> {
  return apiRequest<BotSettingsResponse>("/api/admin/settings");
}

export function updateSettings(
  payload: BotSettingsUpdateRequest,
): Promise<BotSettingsResponse> {
  return apiRequest<BotSettingsResponse>("/api/admin/settings", {
    method: "PUT",
    body: JSON.stringify(payload),
  });
}

export function getAnalyticsSummary(): Promise<AnalyticsSummaryResponse> {
  return apiRequest<AnalyticsSummaryResponse>("/api/admin/analytics/summary");
}
