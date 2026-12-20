import { API_BASE_URL } from "@/lib/api";
import type { WsConnectionStatus, WsEventEnvelope } from "@/types/admin";

const INITIAL_RECONNECT_DELAY_MS = 1000;
const MAX_RECONNECT_DELAY_MS = 15000;
const WS_UNAUTHORIZED_CLOSE_CODE = 1008;

export interface AdminWebSocketClientOptions {
  baseUrl?: string;
  onEvent: (event: WsEventEnvelope) => void;
  onStatusChange?: (status: WsConnectionStatus) => void;
  onUnauthorized?: () => void;
}

function toWebSocketBaseUrl(httpBaseUrl: string): string {
  const cleaned = httpBaseUrl.replace(/\/+$/, "");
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

export class AdminWebSocketClient {
  private readonly wsUrl: string;
  private readonly onEvent: (event: WsEventEnvelope) => void;
  private readonly onStatusChange?: (status: WsConnectionStatus) => void;
  private readonly onUnauthorized?: () => void;

  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manuallyDisconnected = false;

  constructor(options: AdminWebSocketClientOptions) {
    const base = toWebSocketBaseUrl(options.baseUrl ?? API_BASE_URL);
    this.wsUrl = `${base}/api/admin/ws`;
    this.onEvent = options.onEvent;
    this.onStatusChange = options.onStatusChange;
    this.onUnauthorized = options.onUnauthorized;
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

    const socket = new WebSocket(this.wsUrl);
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket) {
        return;
      }
      this.reconnectAttempt = 0;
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
        this.clearReconnectTimer();
        this.onStatusChange?.("unauthorized");
        this.onUnauthorized?.();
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
