"use client";

import React, { useMemo, useState } from "react";
import type { MessageItem, ToolCallTrace } from "@/types/admin";

const MAX_REPLY_LENGTH = 4096;

export interface ChatThreadProps {
  phone: string | null;
  messages: MessageItem[];
  totalMessages: number;
  hasMore: boolean;
  humanTakeover: boolean;
  isLoading: boolean;
  isLoadingOlder: boolean;
  isUpdatingTakeover: boolean;
  isSendingReply: boolean;
  threadError?: string | null;
  actionError?: string | null;
  retryAfterSeconds?: number | null;
  onLoadOlder: () => void;
  onTakeover: () => Promise<void> | void;
  onResume: () => Promise<void> | void;
  onSendReply: (body: string) => Promise<boolean>;
}

const TOOL_BADGE_STYLES: Record<string, string> = {
  recommend_products:
    "border-violet-500/30 bg-violet-500/12 text-violet-700 dark:text-violet-300",
  get_price_and_stock:
    "border-sky-500/30 bg-sky-500/12 text-sky-700 dark:text-sky-300",
  get_order_assistance:
    "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300",
  trigger_human_handoff:
    "border-rose-500/30 bg-rose-500/12 text-rose-700 dark:text-rose-300",
};

function normalizeToolCalls(
  raw: MessageItem["tool_calls"],
): ToolCallTrace[] {
  if (!raw) {
    return [];
  }
  if (Array.isArray(raw)) {
    return raw.filter((item): item is ToolCallTrace => Boolean(item && typeof item === "object"));
  }
  if (typeof raw === "object") {
    return [raw];
  }
  return [];
}

function formatMessageTime(isoDate: string): string {
  const parsed = Date.parse(isoDate);
  if (Number.isNaN(parsed)) {
    return "";
  }
  return new Date(parsed).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatJsonBlock(value: unknown): string {
  if (value === undefined) {
    return "undefined";
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function ToolCallBadgeList({ toolCalls }: { toolCalls: ToolCallTrace[] }) {
  const [expandedIndexes, setExpandedIndexes] = useState<Set<number>>(() => new Set());

  if (toolCalls.length === 0) {
    return null;
  }

  const toggleIndex = (index: number) => {
    setExpandedIndexes((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  return (
    <div className="mt-2.5 space-y-1.5 border-t border-current/10 pt-2">
      <div className="flex flex-wrap gap-1.5">
        {toolCalls.map((toolCall, idx) => {
          const toolName =
            typeof toolCall.name === "string" && toolCall.name
              ? toolCall.name
              : "tool_call";
          const isExpanded = expandedIndexes.has(idx);
          const styleClass =
            TOOL_BADGE_STYLES[toolName] ??
            "border-[var(--border)] bg-[var(--surface-muted)] text-[var(--foreground)]";

          return (
            <button
              key={`${toolName}-${idx}`}
              type="button"
              onClick={() => toggleIndex(idx)}
              aria-expanded={isExpanded}
              className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] font-medium transition-opacity hover:opacity-85 ${styleClass}`}
            >
              <span>{toolName}</span>
              <span aria-hidden="true">{isExpanded ? "▾" : "▸"}</span>
            </button>
          );
        })}
      </div>

      {toolCalls.map((toolCall, idx) => {
        if (!expandedIndexes.has(idx)) {
          return null;
        }
        const toolName =
          typeof toolCall.name === "string" && toolCall.name
            ? toolCall.name
            : "tool_call";

        return (
          <div
            key={`trace-${toolName}-${idx}`}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5 text-[11px] text-[var(--foreground)]"
          >
            <div className="mb-1.5 font-mono font-semibold text-[var(--muted)]">
              {toolName}
            </div>
            {toolCall.args !== undefined && (
              <div className="mb-2">
                <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                  Args
                </div>
                <pre className="max-h-40 overflow-auto rounded bg-[var(--surface-muted)] p-2 font-mono text-[11px] leading-relaxed">
                  {formatJsonBlock(toolCall.args)}
                </pre>
              </div>
            )}
            {toolCall.result !== undefined && (
              <div>
                <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-[var(--muted)]">
                  Result
                </div>
                <pre className="max-h-48 overflow-auto rounded bg-[var(--surface-muted)] p-2 font-mono text-[11px] leading-relaxed">
                  {formatJsonBlock(toolCall.result)}
                </pre>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ChatThread({
  phone,
  messages,
  totalMessages,
  hasMore,
  humanTakeover,
  isLoading,
  isLoadingOlder,
  isUpdatingTakeover,
  isSendingReply,
  threadError,
  actionError,
  retryAfterSeconds,
  onLoadOlder,
  onTakeover,
  onResume,
  onSendReply,
}: ChatThreadProps) {
  const [draft, setDraft] = useState("");

  const orderedMessages = useMemo(() => {
    return [...messages].sort((a, b) => {
      const aTime = Date.parse(a.created_at);
      const bTime = Date.parse(b.created_at);
      if (Number.isNaN(aTime) || Number.isNaN(bTime)) {
        return a.id - b.id;
      }
      return aTime - bTime || a.id - b.id;
    });
  }, [messages]);

  const submitDraft = async () => {
    const trimmed = draft.trim();
    if (!trimmed || !humanTakeover || isSendingReply) {
      return;
    }
    const sent = await onSendReply(trimmed);
    if (sent) {
      setDraft("");
    }
  };

  const handleFormSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitDraft();
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      void submitDraft();
    }
  };

  if (!phone) {
    return (
      <section
        aria-label="Conversation thread"
        className="flex h-full min-h-0 flex-col items-center justify-center bg-[var(--background)] p-8 text-center"
      >
        <div className="max-w-sm rounded-2xl border border-dashed border-[var(--border)] bg-[var(--surface)] p-6">
          <h2 className="text-sm font-semibold text-[var(--foreground)]">
            Select a conversation
          </h2>
          <p className="mt-1.5 text-xs leading-relaxed text-[var(--muted)]">
            Choose an escalated customer from the queue on the left or enter an E.164 phone number to inspect live messages and orders.
          </p>
        </div>
      </section>
    );
  }

  return (
    <section
      aria-label={`Conversation with ${phone}`}
      className="flex h-full min-h-0 flex-col bg-[var(--background)]"
    >
      {/* Thread header */}
      <header className="shrink-0 border-b border-[var(--border)] bg-[var(--surface)] px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <h2 className="truncate font-mono text-sm font-semibold text-[var(--foreground)]">
                {phone}
              </h2>
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                  humanTakeover
                    ? "border-amber-500/30 bg-amber-500/12 text-amber-700 dark:text-amber-300"
                    : "border-indigo-500/30 bg-indigo-500/12 text-indigo-700 dark:text-indigo-300"
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    humanTakeover ? "bg-amber-500" : "bg-indigo-500"
                  }`}
                />
                {humanTakeover ? "Human Takeover" : "AI Bot Active"}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[var(--muted)]">
              {totalMessages} {totalMessages === 1 ? "message" : "messages"} •{" "}
              {humanTakeover
                ? "AI replies are paused until you resume the bot."
                : "Take over to pause AI replies and respond directly."}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {humanTakeover ? (
              <button
                type="button"
                onClick={() => void onResume()}
                disabled={isUpdatingTakeover || isLoading}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600/30 bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isUpdatingTakeover && (
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                )}
                <span>{isUpdatingTakeover ? "Resuming…" : "Resume Bot"}</span>
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void onTakeover()}
                disabled={isUpdatingTakeover || isLoading}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-1.5 text-xs font-semibold text-[var(--accent-foreground)] shadow-sm transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-60"
              >
                {isUpdatingTakeover && (
                  <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />
                )}
                <span>{isUpdatingTakeover ? "Taking over…" : "Take Over"}</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* Scrollable transcript */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {threadError && (
          <div
            role="alert"
            className="mb-3 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300"
          >
            {threadError}
          </div>
        )}

        {hasMore && (
          <div className="mb-4 flex justify-center">
            <button
              type="button"
              onClick={onLoadOlder}
              disabled={isLoadingOlder}
              className="rounded-full border border-[var(--border)] bg-[var(--surface)] px-3.5 py-1.5 text-xs font-medium text-[var(--foreground)] shadow-xs transition-colors hover:bg-[var(--surface-muted)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isLoadingOlder ? "Loading older messages…" : "Load older messages"}
            </button>
          </div>
        )}

        {isLoading && orderedMessages.length === 0 ? (
          <div className="space-y-3" aria-label="Loading conversation">
            {[0, 1, 2].map((idx) => (
              <div
                key={idx}
                className={`flex ${idx % 2 === 0 ? "justify-start" : "justify-end"}`}
              >
                <div className="h-16 w-2/3 max-w-md animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
              </div>
            ))}
          </div>
        ) : orderedMessages.length === 0 ? (
          <div className="flex h-full min-h-[180px] items-center justify-center text-center text-xs text-[var(--muted)]">
            No messages recorded for this phone number yet.
          </div>
        ) : (
          <div className="space-y-3">
            {orderedMessages.map((msg) => {
              const isCustomer = msg.sender === "customer";
              const isHuman = msg.sender === "human";
              const toolCalls = msg.sender === "bot" ? normalizeToolCalls(msg.tool_calls) : [];

              const bubbleClass = isCustomer
                ? "border-[var(--border)] bg-[var(--surface)] text-[var(--foreground)]"
                : isHuman
                  ? "border-emerald-500/30 bg-emerald-500/10 text-[var(--foreground)]"
                  : "border-indigo-500/25 bg-indigo-500/10 text-[var(--foreground)]";

              return (
                <div
                  key={msg.id}
                  className={`flex ${isCustomer ? "justify-start" : "justify-end"}`}
                >
                  <article
                    className={`w-fit max-w-[85%] rounded-2xl border px-3.5 py-2.5 shadow-2xs sm:max-w-[75%] ${bubbleClass}`}
                  >
                    <div className="mb-1 flex items-center justify-between gap-3 text-[11px]">
                      <span
                        className={`font-semibold ${
                          isCustomer
                            ? "text-[var(--muted)]"
                            : isHuman
                              ? "text-emerald-700 dark:text-emerald-300"
                              : "text-indigo-700 dark:text-indigo-300"
                        }`}
                      >
                        {isCustomer ? "Customer" : isHuman ? "Operator" : "AI Bot"}
                      </span>
                      <time
                        dateTime={msg.created_at}
                        className="font-mono text-[10px] text-[var(--muted)]"
                        title={msg.created_at}
                      >
                        {formatMessageTime(msg.created_at)}
                      </time>
                    </div>

                    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">
                      {msg.body}
                    </p>

                    {toolCalls.length > 0 && <ToolCallBadgeList toolCalls={toolCalls} />}
                  </article>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Bottom reply composer */}
      <div className="shrink-0 border-t border-[var(--border)] bg-[var(--surface)] p-3.5">
        {!humanTakeover && (
          <div className="mb-2.5 rounded-lg border border-indigo-500/25 bg-indigo-500/8 px-3 py-2 text-xs text-indigo-800 dark:text-indigo-200">
            Click <strong>Take Over</strong> above to pause the AI bot and reply directly.
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-700 dark:text-rose-300"
          >
            <span>{actionError}</span>
            {retryAfterSeconds !== null &&
              retryAfterSeconds !== undefined &&
              retryAfterSeconds > 0 && (
                <span className="rounded bg-rose-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold">
                  Retry in {retryAfterSeconds}s
                </span>
              )}
          </div>
        )}

        <form onSubmit={handleFormSubmit} className="space-y-2">
          <label htmlFor="operator-reply-input" className="sr-only">
            Reply to customer
          </label>
          <textarea
            id="operator-reply-input"
            rows={3}
            maxLength={MAX_REPLY_LENGTH}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={!humanTakeover || isSendingReply}
            placeholder={
              humanTakeover
                ? "Type a WhatsApp reply… (Ctrl/Cmd + Enter to send)"
                : "Take over the conversation to enable replies"
            }
            className="w-full resize-none rounded-xl border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-55"
          />

          <div className="flex items-center justify-between gap-3">
            <span className="font-mono text-[11px] text-[var(--muted)]">
              {draft.length} / {MAX_REPLY_LENGTH}
            </span>

            <button
              type="submit"
              disabled={!humanTakeover || isSendingReply || !draft.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[var(--accent)] px-4 py-1.5 text-xs font-semibold text-[var(--accent-foreground)] shadow-sm transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSendingReply && (
                <span className="h-3 w-3 animate-spin rounded-full border-2 border-white/40 border-t-white" />
              )}
              <span>{isSendingReply ? "Sending…" : "Send Reply"}</span>
            </button>
          </div>
        </form>
      </div>
    </section>
  );
}
