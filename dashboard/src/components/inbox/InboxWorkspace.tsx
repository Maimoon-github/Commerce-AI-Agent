"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  getConversationMessages,
  getTickets,
  replyConversation,
  resumeConversation,
  takeoverConversation,
} from "@/lib/api";
import { AdminWebSocketClient } from "@/lib/ws";
import { useAuth } from "@/components/layout/AuthContext";
import { useSetWsStatus } from "@/components/layout/DashboardShell";
import { ChatThread } from "@/components/inbox/ChatThread";
import { OrderSidebar } from "@/components/inbox/OrderSidebar";
import { TicketQueue, type TicketStatusFilter } from "@/components/inbox/TicketQueue";
import type {
  HandoffTicket,
  MessageItem,
  MessageSender,
  ShopifyOrderSummary,
  ToolCallTrace,
  WsEventEnvelope,
} from "@/types/admin";

const PAGE_LIMIT = 50;

type MobilePane = "queue" | "chat" | "orders";

function mergeMessagesById(
  existing: MessageItem[],
  incoming: MessageItem[],
): MessageItem[] {
  const byId = new Map<number, MessageItem>();
  for (const item of existing) {
    byId.set(item.id, item);
  }
  for (const item of incoming) {
    byId.set(item.id, item);
  }
  return Array.from(byId.values()).sort((a, b) => {
    const aTime = Date.parse(a.created_at);
    const bTime = Date.parse(b.created_at);
    if (Number.isNaN(aTime) || Number.isNaN(bTime)) {
      return a.id - b.id;
    }
    return aTime - bTime || a.id - b.id;
  });
}

function extractMessageFromWsData(
  data: Record<string, unknown>,
  fallbackTimestamp: string,
): MessageItem | null {
  const candidate =
    data.message && typeof data.message === "object"
      ? (data.message as Record<string, unknown>)
      : data;

  if (
    typeof candidate.id !== "number" ||
    typeof candidate.phone !== "string" ||
    typeof candidate.body !== "string"
  ) {
    return null;
  }

  const sender: MessageSender =
    candidate.sender === "customer" ||
    candidate.sender === "bot" ||
    candidate.sender === "human"
      ? candidate.sender
      : "customer";

  const toolCalls = candidate.tool_calls as
    | ToolCallTrace[]
    | ToolCallTrace
    | null
    | undefined;

  return {
    id: candidate.id,
    wa_message_id:
      typeof candidate.wa_message_id === "string" || candidate.wa_message_id === null
        ? candidate.wa_message_id
        : null,
    phone: candidate.phone,
    sender,
    body: candidate.body,
    tool_calls: toolCalls ?? null,
    created_at:
      typeof candidate.created_at === "string"
        ? candidate.created_at
        : fallbackTimestamp,
  };
}

function formatApiError(err: unknown, fallback: string): {
  message: string;
  retryAfterSeconds: number | null;
} {
  if (err instanceof ApiError) {
    return {
      message: err.detail || fallback,
      retryAfterSeconds: err.retryAfterSeconds ?? null,
    };
  }
  if (err instanceof Error && err.message) {
    return { message: err.message, retryAfterSeconds: null };
  }
  return { message: fallback, retryAfterSeconds: null };
}

export function InboxWorkspace() {
  const { user, clearSession } = useAuth();
  const setWsStatus = useSetWsStatus();

  const [mobilePane, setMobilePane] = useState<MobilePane>("queue");
  const [statusFilter, setStatusFilter] = useState<TicketStatusFilter>("all");
  const [assignedToMe, setAssignedToMe] = useState(false);

  const [tickets, setTickets] = useState<HandoffTicket[]>([]);
  const [isLoadingTickets, setIsLoadingTickets] = useState(true);
  const [ticketsError, setTicketsError] = useState<string | null>(null);

  const [selectedPhone, setSelectedPhone] = useState<string | null>(null);
  const [unreadPhones, setUnreadPhones] = useState<Set<string>>(() => new Set());

  const [messages, setMessages] = useState<MessageItem[]>([]);
  const [totalMessages, setTotalMessages] = useState(0);
  const [humanTakeover, setHumanTakeover] = useState(false);
  const [liveOrders, setLiveOrders] = useState<ShopifyOrderSummary[]>([]);
  const [isLoadingThread, setIsLoadingThread] = useState(false);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [threadError, setThreadError] = useState<string | null>(null);

  const [isUpdatingTakeover, setIsUpdatingTakeover] = useState(false);
  const [isSendingReply, setIsSendingReply] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [retryAfterSeconds, setRetryAfterSeconds] = useState<number | null>(null);

  const selectedPhoneRef = useRef<string | null>(null);
  const activeThreadRequestRef = useRef(0);

  const fetchTickets = useCallback(async () => {
    setIsLoadingTickets(true);
    setTicketsError(null);
    try {
      const response = await getTickets({
        status: statusFilter === "all" ? undefined : statusFilter,
        assigned_to: assignedToMe && user ? user.id : undefined,
      });
      setTickets(response.tickets);
    } catch (err) {
      const parsed = formatApiError(err, "Unable to load handoff tickets.");
      setTicketsError(parsed.message);
    } finally {
      setIsLoadingTickets(false);
    }
  }, [assignedToMe, statusFilter, user]);

  const fetchTicketsRef = useRef(fetchTickets);

  useEffect(() => {
    selectedPhoneRef.current = selectedPhone;
  }, [selectedPhone]);

  useEffect(() => {
    fetchTicketsRef.current = fetchTickets;
  }, [fetchTickets]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await getTickets({
          status: statusFilter === "all" ? undefined : statusFilter,
          assigned_to: assignedToMe && user ? user.id : undefined,
        });
        if (!cancelled) {
          setTickets(response.tickets);
          setTicketsError(null);
        }
      } catch (err) {
        if (!cancelled) {
          const parsed = formatApiError(err, "Unable to load handoff tickets.");
          setTicketsError(parsed.message);
        }
      } finally {
        if (!cancelled) {
          setIsLoadingTickets(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [assignedToMe, statusFilter, user]);

  const handleStatusFilterChange = useCallback((nextStatus: TicketStatusFilter) => {
    setIsLoadingTickets(true);
    setTicketsError(null);
    setStatusFilter(nextStatus);
  }, []);

  const handleAssignedToMeChange = useCallback((nextAssigned: boolean) => {
    setIsLoadingTickets(true);
    setTicketsError(null);
    setAssignedToMe(nextAssigned);
  }, []);

  const loadThread = useCallback(async (phone: string) => {
    const requestId = activeThreadRequestRef.current + 1;
    activeThreadRequestRef.current = requestId;

    setIsLoadingThread(true);
    setThreadError(null);
    setActionError(null);
    setRetryAfterSeconds(null);

    try {
      const response = await getConversationMessages(phone, {
        limit: PAGE_LIMIT,
        offset: 0,
      });
      if (activeThreadRequestRef.current !== requestId) {
        return;
      }
      setMessages(mergeMessagesById([], response.messages));
      setTotalMessages(response.total);
      setHumanTakeover(response.human_takeover);
      setLiveOrders(response.live_orders ?? []);
    } catch (err) {
      if (activeThreadRequestRef.current !== requestId) {
        return;
      }
      const parsed = formatApiError(err, "Failed to load conversation messages.");
      setThreadError(parsed.message);
    } finally {
      if (activeThreadRequestRef.current === requestId) {
        setIsLoadingThread(false);
      }
    }
  }, []);

  const handleSelectPhone = useCallback(
    (phone: string) => {
      setSelectedPhone(phone);
      setMobilePane("chat");
      setUnreadPhones((prev) => {
        if (!prev.has(phone)) {
          return prev;
        }
        const next = new Set(prev);
        next.delete(phone);
        return next;
      });
      void loadThread(phone);
    },
    [loadThread],
  );

  const handleLoadOlder = useCallback(async () => {
    if (!selectedPhone || isLoadingOlder) {
      return;
    }
    const targetPhone = selectedPhone;
    const currentOffset = messages.length;
    setIsLoadingOlder(true);
    setThreadError(null);

    try {
      const response = await getConversationMessages(targetPhone, {
        limit: PAGE_LIMIT,
        offset: currentOffset,
      });
      if (selectedPhoneRef.current !== targetPhone) {
        return;
      }
      setMessages((prev) => mergeMessagesById(prev, response.messages));
      setTotalMessages(response.total);
      setHumanTakeover(response.human_takeover);
      if (response.live_orders) {
        setLiveOrders(response.live_orders);
      }
    } catch (err) {
      const parsed = formatApiError(err, "Failed to load older messages.");
      setThreadError(parsed.message);
    } finally {
      setIsLoadingOlder(false);
    }
  }, [isLoadingOlder, messages.length, selectedPhone]);

  // Countdown timer for 429 / 503 Retry-After responses
  useEffect(() => {
    if (retryAfterSeconds === null || retryAfterSeconds <= 0) {
      return;
    }
    const timer = setInterval(() => {
      setRetryAfterSeconds((prev) => {
        if (prev === null || prev <= 1) {
          return null;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [retryAfterSeconds]);

  // Live Admin WebSocket subscription
  useEffect(() => {
    const client = new AdminWebSocketClient({
      onStatusChange: (status) => {
        setWsStatus(status);
      },
      onUnauthorized: () => {
        clearSession();
      },
      onEvent: (envelope: WsEventEnvelope) => {
        const data = envelope.data ?? {};
        const activePhone = selectedPhoneRef.current;

        if (envelope.type === "message_created") {
          const incomingMessage = extractMessageFromWsData(
            data,
            envelope.timestamp,
          );
          if (incomingMessage) {
            if (activePhone && incomingMessage.phone === activePhone) {
              setMessages((prev) => mergeMessagesById(prev, [incomingMessage]));
              setTotalMessages((prev) => Math.max(prev + 1, 1));
            } else {
              setUnreadPhones((prev) => {
                const next = new Set(prev);
                next.add(incomingMessage.phone);
                return next;
              });
            }
          }
          void fetchTicketsRef.current();
          return;
        }

        if (envelope.type === "handoff_triggered") {
          const eventPhone =
            typeof data.phone === "string" ? data.phone : null;
          if (activePhone && eventPhone === activePhone) {
            setHumanTakeover(true);
          } else if (eventPhone) {
            setUnreadPhones((prev) => {
              const next = new Set(prev);
              next.add(eventPhone);
              return next;
            });
          }
          void fetchTicketsRef.current();
          return;
        }

        if (envelope.type === "takeover_updated") {
          const eventPhone =
            typeof data.phone === "string" ? data.phone : null;
          if (activePhone && eventPhone === activePhone) {
            setHumanTakeover(
              typeof data.human_takeover === "boolean"
                ? data.human_takeover
                : true,
            );
          }
          void fetchTicketsRef.current();
          return;
        }

        if (envelope.type === "conversation_resumed") {
          const eventPhone =
            typeof data.phone === "string" ? data.phone : null;
          if (activePhone && eventPhone === activePhone) {
            setHumanTakeover(false);
          }
          void fetchTicketsRef.current();
        }
      },
    });

    client.connect();
    return () => {
      client.disconnect();
      setWsStatus("disconnected");
    };
  }, [clearSession, setWsStatus]);

  const handleTakeover = useCallback(async () => {
    if (!selectedPhone || isUpdatingTakeover) {
      return;
    }
    setIsUpdatingTakeover(true);
    setActionError(null);
    setRetryAfterSeconds(null);

    try {
      const response = await takeoverConversation(selectedPhone);
      setHumanTakeover(response.human_takeover);
      void fetchTickets();
    } catch (err) {
      const parsed = formatApiError(err, "Unable to take over conversation.");
      setActionError(parsed.message);
      setRetryAfterSeconds(parsed.retryAfterSeconds);
    } finally {
      setIsUpdatingTakeover(false);
    }
  }, [fetchTickets, isUpdatingTakeover, selectedPhone]);

  const handleResume = useCallback(async () => {
    if (!selectedPhone || isUpdatingTakeover) {
      return;
    }
    setIsUpdatingTakeover(true);
    setActionError(null);
    setRetryAfterSeconds(null);

    try {
      const response = await resumeConversation(selectedPhone);
      setHumanTakeover(response.human_takeover);
      void fetchTickets();
    } catch (err) {
      const parsed = formatApiError(err, "Unable to resume AI bot.");
      setActionError(parsed.message);
      setRetryAfterSeconds(parsed.retryAfterSeconds);
    } finally {
      setIsUpdatingTakeover(false);
    }
  }, [fetchTickets, isUpdatingTakeover, selectedPhone]);

  const handleSendReply = useCallback(
    async (body: string): Promise<boolean> => {
      if (!selectedPhone || isSendingReply) {
        return false;
      }
      setIsSendingReply(true);
      setActionError(null);
      setRetryAfterSeconds(null);

      try {
        const response = await replyConversation(selectedPhone, { body });
        if (response.message) {
          setMessages((prev) => mergeMessagesById(prev, [response.message]));
          setTotalMessages((prev) => Math.max(prev + 1, 1));
        }
        return true;
      } catch (err) {
        const parsed = formatApiError(err, "Failed to send WhatsApp reply.");
        setActionError(parsed.message);
        setRetryAfterSeconds(parsed.retryAfterSeconds);
        return false;
      } finally {
        setIsSendingReply(false);
      }
    },
    [isSendingReply, selectedPhone],
  );

  const hasMoreMessages = messages.length < totalMessages;

  return (
    <div className="flex h-[calc(100vh-3.5rem)] flex-col overflow-hidden lg:h-screen">
      {/* Mobile pane switcher */}
      <div
        role="tablist"
        aria-label="Inbox panels"
        className="grid shrink-0 grid-cols-3 border-b border-[var(--border)] bg-[var(--surface)] lg:hidden"
      >
        {(
          [
            { id: "queue", label: `Queue (${tickets.length})` },
            { id: "chat", label: selectedPhone ? "Chat" : "Chat (—)" },
            { id: "orders", label: `Orders (${liveOrders.length})` },
          ] as Array<{ id: MobilePane; label: string }>
        ).map((tab) => {
          const active = mobilePane === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setMobilePane(tab.id)}
              className={`border-b-2 py-2.5 text-xs font-semibold transition-colors ${
                active
                  ? "border-[var(--accent)] text-[var(--accent)]"
                  : "border-transparent text-[var(--muted)]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* 3-pane operator workspace */}
      <div className="min-h-0 flex-1 lg:grid lg:grid-cols-[310px_minmax(0,1fr)_310px] xl:grid-cols-[340px_minmax(0,1fr)_340px]">
        <div
          className={`h-full min-h-0 ${
            mobilePane === "queue" ? "block" : "hidden"
          } lg:block`}
        >
          <TicketQueue
            tickets={tickets}
            selectedPhone={selectedPhone}
            currentUserId={user?.id ?? null}
            statusFilter={statusFilter}
            assignedToMe={assignedToMe}
            unreadPhones={unreadPhones}
            isLoading={isLoadingTickets}
            error={ticketsError}
            onStatusFilterChange={handleStatusFilterChange}
            onAssignedToMeChange={handleAssignedToMeChange}
            onSelectPhone={handleSelectPhone}
            onRefresh={() => void fetchTickets()}
          />
        </div>

        <div
          className={`h-full min-h-0 ${
            mobilePane === "chat" ? "block" : "hidden"
          } lg:block`}
        >
          <ChatThread
            phone={selectedPhone}
            messages={messages}
            totalMessages={totalMessages}
            hasMore={hasMoreMessages}
            humanTakeover={humanTakeover}
            isLoading={isLoadingThread}
            isLoadingOlder={isLoadingOlder}
            isUpdatingTakeover={isUpdatingTakeover}
            isSendingReply={isSendingReply}
            threadError={threadError}
            actionError={actionError}
            retryAfterSeconds={retryAfterSeconds}
            onLoadOlder={() => void handleLoadOlder()}
            onTakeover={handleTakeover}
            onResume={handleResume}
            onSendReply={handleSendReply}
          />
        </div>

        <div
          className={`h-full min-h-0 ${
            mobilePane === "orders" ? "block" : "hidden"
          } lg:block`}
        >
          <OrderSidebar
            phone={selectedPhone}
            orders={liveOrders}
            isLoading={isLoadingThread}
          />
        </div>
      </div>
    </div>
  );
}
