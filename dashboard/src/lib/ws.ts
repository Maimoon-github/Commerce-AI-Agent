import { API_BASE_URL, ApiError, getMe } from "@/lib/api";
import type { WsConnectionStatus, WsEventEnvelope } from "@/types/admin";

const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 15000;
const WS_UNAUTHORIZED_CLOSE_CODE = 1008;
const WS_ABNORMAL_CLOSE_CODE = 1006;
const MAX_CONSECUTIVE_PREOPEN_1006 = 3;

export interface AdminWebSocketClientOptions {
  baseUrl?: string;
  onEvent: (event: WsEventEnvelope) => void;
  onStatusChange?: (status: WsConnectionStatus) => void;
  onUnauthorized?: () => void;
  onAuthProbeNeeded?: () => Promise<unknown>;
}

function toWebSocketBaseUrl(httpBaseUrl: string): string {
  const cleaned = httpBaseUrl.trim().replace(/\/+$/, "");
  if (!cleaned) {
    if (typeof window !== "undefined" && window.location) {
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${window.location.host}`;
    }
    return "";
  }
  if (cleaned.startsWith("https://")) {
    return `wss://${cleaned.slice("https://".length)}`;
  }
  if (cleaned.startsWith("http://")) {
    return `ws://${cleaned.slice("http://".length)}`;
  }
  if (cleaned.startsWith("ws://") || cleaned.startsWith("wss://")) {
    return cleaned;
  }
  return `ws://${cleaned}`;
}

function isUnauthorizedError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 401;
  }
  return (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    (err as { status?: unknown }).status === 401
  );
}

export class AdminWebSocketClient {
  private readonly baseUrl: string;
  private readonly onEvent: (event: WsEventEnvelope) => void;
  private readonly onStatusChange?: (status: WsConnectionStatus) => void;
  private readonly onUnauthorized?: () => void;
  private readonly onAuthProbeNeeded: () => Promise<unknown>;

  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private consecutivePreOpen1006 = 0;
  private manuallyDisconnected = false;

  constructor(options: AdminWebSocketClientOptions) {
    this.baseUrl = options.baseUrl ?? API_BASE_URL;
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.onUnauthorized = options.onUnauthorized;
    this.onAuthProbeNeeded =
      options.onAuthProbeNeeded ??
      (() => getMe({ suppressUnauthorizedRedirect: true }));
  }

  connect(): void {
    if (typeof window === "undefined" || typeof WebSocket === "undefined") {
      return;
    }
    if (
      this.socket &&
      (this.socket.readyState === WebSocket.OPEN ||
        this.socket.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    this.clearReconnectTimer();
    this.manuallyDisconnected = false;
    this.onStatusChange?.("connecting");

    const wsUrl = `${toWebSocketBaseUrl(this.baseUrl)}/api/admin/ws`;
    const socket = new WebSocket(wsUrl);
    this.socket = socket;
    let opened = false;

    socket.onopen = () => {
      if (this.socket !== socket) {
        return;
      }
      opened = true;
      this.reconnectAttempt = 0;
      this.consecutivePreOpen1006 = 0;
      this.onStatusChange?.("connected");
    };

    socket.onmessage = (messageEvent) => {
      if (typeof messageEvent.data !== "string") {
        return;
      }
      try {
        const parsed = JSON.parse(messageEvent.data) as unknown;
        if (
          parsed &&
          typeof parsed === "object" &&
          "type" in parsed &&
          typeof (parsed as { type: unknown }).type === "string"
        ) {
          this.onEvent(parsed as WsEventEnvelope);
        }
      } catch {
        // Ignore malformed JSON frames from the socket.
      }
    };

    socket.onerror = () => {
      // Browser WebSocket emits `onclose` after `onerror`; handle cleanup there.
    };

    socket.onclose = (closeEvent) => {
      if (this.socket === socket) {
        this.socket = null;
      }

      if (this.manuallyDisconnected) {
        this.onStatusChange?.("disconnected");
        return;
      }

      if (closeEvent.code === WS_UNAUTHORIZED_CLOSE_CODE) {
        this.consecutivePreOpen1006 = 0;
        this.clearReconnectTimer();
        this.onStatusChange?.("unauthorized");
        this.onUnauthorized?.();
        return;
      }

      if (!opened && closeEvent.code === WS_ABNORMAL_CLOSE_CODE) {
        this.consecutivePreOpen1006 += 1;
      } else {
        this.consecutivePreOpen1006 = 0;
      }

      if (this.consecutivePreOpen1006 >= MAX_CONSECUTIVE_PREOPEN_1006) {
        void this.probeAuthAndReconnect();
        return;
      }

      this.onStatusChange?.("disconnected");
      this.scheduleReconnect();
    };
  }

  disconnect(): void {
    this.manuallyDisconnected = true;
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.consecutivePreOpen1006 = 0;

    if (this.socket) {
      const activeSocket = this.socket;
      this.socket = null;
      activeSocket.onopen = null;
      activeSocket.onmessage = null;
      activeSocket.onerror = null;
      activeSocket.onclose = null;
      if (
        activeSocket.readyState === WebSocket.OPEN ||
        activeSocket.readyState === WebSocket.CONNECTING
      ) {
        activeSocket.close(1000, "Client disconnect");
      }
    }

    this.onStatusChange?.("disconnected");
  }

  private async probeAuthAndReconnect(): Promise<void> {
    this.onStatusChange?.("disconnected");
    try {
      await this.onAuthProbeNeeded();
    } catch (err) {
      if (this.manuallyDisconnected) {
        return;
      }
      if (isUnauthorizedError(err)) {
        this.clearReconnectTimer();
        this.consecutivePreOpen1006 = 0;
        this.onStatusChange?.("unauthorized");
        this.onUnauthorized?.();
        return;
      }
    }
    if (this.manuallyDisconnected) {
      return;
    }
    this.consecutivePreOpen1006 = 0;
    this.scheduleReconnect();
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    this.clearReconnectTimer();
    const delayMs = Math.min(
      MAX_RECONNECT_DELAY_MS,
      INITIAL_RECONNECT_DELAY_MS * 2 ** this.reconnectAttempt,
    );
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manuallyDisconnected) {
        this.connect();
      }
    }, delayMs);
  }
}
