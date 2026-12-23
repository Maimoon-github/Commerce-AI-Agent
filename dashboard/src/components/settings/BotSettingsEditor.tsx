"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getSettings, updateSettings } from "@/lib/api";
import { useAuth } from "@/components/layout/AuthContext";
import type { BotSettingItem } from "@/types/admin";

const STANDARD_KEYS = new Set([
  "tone_guidelines",
  "system_prompt",
  "handoff_triggers",
  "confidence_threshold",
]);

const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

interface CustomSettingEntry {
  id: string;
  key: string;
  rawJson: string;
  updatedAt?: string | null;
}

interface ParsedSettingsState {
  toneGuidelines: string;
  systemPrompt: string;
  handoffTriggers: string[];
  confidenceThreshold: number;
  customEntries: CustomSettingEntry[];
  updatedAtByKey: Record<string, string | null>;
}

function clampConfidence(value: unknown, fallback = 0.7): number {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : Number.NaN;
  if (!Number.isFinite(num)) {
    return fallback;
  }
  const clamped = Math.min(1, Math.max(0, num));
  return Math.round(clamped * 100) / 100;
}

function normalizeStringSetting(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function normalizeTriggersSetting(value: unknown): string[] {
  if (Array.isArray(value)) {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of value) {
      const text = String(item ?? "").trim();
      if (text && !seen.has(text)) {
        seen.add(text);
        list.push(text);
      }
    }
    return list;
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((part) => part.trim())
      .filter((part, idx, arr) => part.length > 0 && arr.indexOf(part) === idx);
  }
  return [];
}

function parseSettingsItems(
  items: BotSettingItem[],
  idSeed: number,
): ParsedSettingsState {
  let toneGuidelines = "";
  let systemPrompt = "";
  let handoffTriggers: string[] = [];
  let confidenceThreshold = 0.7;
  const customEntries: CustomSettingEntry[] = [];
  const updatedAtByKey: Record<string, string | null> = {};

  let counter = 0;
  for (const item of items) {
    updatedAtByKey[item.key] = item.updated_at ?? null;
    if (item.key === "tone_guidelines") {
      toneGuidelines = normalizeStringSetting(item.value);
    } else if (item.key === "system_prompt") {
      systemPrompt = normalizeStringSetting(item.value);
    } else if (item.key === "handoff_triggers") {
      handoffTriggers = normalizeTriggersSetting(item.value);
    } else if (item.key === "confidence_threshold") {
      confidenceThreshold = clampConfidence(item.value, 0.7);
    } else {
      counter += 1;
      let formatted = "null";
      try {
        formatted = JSON.stringify(item.value, null, 2) ?? "null";
      } catch {
        formatted = JSON.stringify(String(item.value));
      }
      customEntries.push({
        id: `custom-${idSeed}-${counter}`,
        key: item.key,
        rawJson: formatted,
        updatedAt: item.updated_at ?? null,
      });
    }
  }

  return {
    toneGuidelines,
    systemPrompt,
    handoffTriggers,
    confidenceThreshold,
    customEntries,
    updatedAtByKey,
  };
}

function validateJsonValue(rawJson: string): {
  valid: boolean;
  value?: unknown;
  error?: string;
} {
  const trimmed = rawJson.trim();
  if (!trimmed) {
    return { valid: false, error: "JSON value cannot be empty." };
  }
  try {
    return { valid: true, value: JSON.parse(trimmed) as unknown };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : "Invalid JSON syntax.",
    };
  }
}

function formatError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    if (err.status === 403) {
      return `Forbidden (403): ${err.detail || "Only administrators can modify bot settings."}`;
    }
    const retryHint =
      err.retryAfterSeconds !== undefined
        ? ` (retry in ${err.retryAfterSeconds}s)`
        : "";
    return `${err.detail}${retryHint}`;
  }
  if (err instanceof Error && err.message) {
    return err.message;
  }
  return fallback;
}

export function BotSettingsEditor() {
  const { user } = useAuth();
  const isAdmin = user?.role === "admin";

  const [toneGuidelines, setToneGuidelines] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [handoffTriggers, setHandoffTriggers] = useState<string[]>([]);
  const [newTriggerInput, setNewTriggerInput] = useState("");
  const [confidenceThreshold, setConfidenceThreshold] = useState(0.7);
  const [customEntries, setCustomEntries] = useState<CustomSettingEntry[]>([]);
  const [updatedAtByKey, setUpdatedAtByKey] = useState<
    Record<string, string | null>
  >({});

  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const seedCounterRef = useRef(0);

  const applyResponse = useCallback((items: BotSettingItem[]) => {
    seedCounterRef.current += 1;
    const parsed = parseSettingsItems(items, seedCounterRef.current);
    setToneGuidelines(parsed.toneGuidelines);
    setSystemPrompt(parsed.systemPrompt);
    setHandoffTriggers(parsed.handoffTriggers);
    setConfidenceThreshold(parsed.confidenceThreshold);
    setCustomEntries(parsed.customEntries);
    setUpdatedAtByKey(parsed.updatedAtByKey);
  }, []);

  const loadSettings = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    setSuccessMessage(null);
    try {
      const response = await getSettings();
      applyResponse(response.settings);
    } catch (err) {
      setErrorMessage(formatError(err, "Failed to load bot settings."));
    } finally {
      setIsLoading(false);
    }
  }, [applyResponse]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await getSettings();
        if (!cancelled) {
          applyResponse(response.settings);
          setErrorMessage(null);
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(formatError(err, "Failed to load bot settings."));
        }
      } finally {
        if (!cancelled) {
          setIsLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [applyResponse]);

  const customEntryValidation = useMemo(() => {
    const keyCounts = new Map<string, number>();
    for (const entry of customEntries) {
      const trimmedKey = entry.key.trim();
      if (trimmedKey) {
        keyCounts.set(trimmedKey, (keyCounts.get(trimmedKey) ?? 0) + 1);
      }
    }

    return customEntries.map((entry) => {
      const trimmedKey = entry.key.trim();
      let keyError: string | null = null;
      if (!trimmedKey) {
        keyError = "Key name is required.";
      } else if (RESERVED_OBJECT_KEYS.has(trimmedKey)) {
        keyError = `Key "${trimmedKey}" is reserved and cannot be used.`;
      } else if (STANDARD_KEYS.has(trimmedKey)) {
        keyError = `"${trimmedKey}" is managed by the standard section above.`;
      } else if ((keyCounts.get(trimmedKey) ?? 0) > 1) {
        keyError = `Duplicate key "${trimmedKey}".`;
      }

      const jsonCheck = validateJsonValue(entry.rawJson);
      return {
        id: entry.id,
        keyError,
        jsonError: jsonCheck.valid ? null : (jsonCheck.error ?? "Invalid JSON."),
        parsedValue: jsonCheck.value,
      };
    });
  }, [customEntries]);

  const hasCustomErrors = customEntryValidation.some(
    (item) => item.keyError !== null || item.jsonError !== null,
  );

  const handleAddTrigger = () => {
    if (!isAdmin || isSaving) {
      return;
    }
    const candidate = newTriggerInput.trim();
    if (!candidate) {
      return;
    }
    if (!handoffTriggers.includes(candidate)) {
      setHandoffTriggers((prev) => [...prev, candidate]);
    }
    setNewTriggerInput("");
    setSuccessMessage(null);
  };

  const handleRemoveTrigger = (trigger: string) => {
    if (!isAdmin || isSaving) {
      return;
    }
    setHandoffTriggers((prev) => prev.filter((item) => item !== trigger));
    setSuccessMessage(null);
  };

  const handleAddCustomEntry = () => {
    if (!isAdmin || isSaving) {
      return;
    }
    seedCounterRef.current += 1;
    setCustomEntries((prev) => [
      ...prev,
      {
        id: `custom-new-${seedCounterRef.current}`,
        key: "",
        rawJson: "{}",
        updatedAt: null,
      },
    ]);
    setSuccessMessage(null);
  };

  const handleUpdateCustomEntry = (
    id: string,
    patch: Partial<Pick<CustomSettingEntry, "key" | "rawJson">>,
  ) => {
    if (!isAdmin || isSaving) {
      return;
    }
    setCustomEntries((prev) =>
      prev.map((entry) => (entry.id === id ? { ...entry, ...patch } : entry)),
    );
    setSuccessMessage(null);
  };

  const handleRemoveCustomEntry = (id: string) => {
    if (!isAdmin || isSaving) {
      return;
    }
    setCustomEntries((prev) => prev.filter((entry) => entry.id !== id));
    setSuccessMessage(null);
  };

  const handleSave = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!isAdmin || isSaving) {
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);

    if (hasCustomErrors) {
      setErrorMessage(
        "Resolve validation errors in custom JSONB entries before saving.",
      );
      return;
    }

    const payload = Object.create(null) as Record<string, unknown>;
    payload.tone_guidelines = toneGuidelines;
    payload.system_prompt = systemPrompt;
    payload.handoff_triggers = handoffTriggers;
    payload.confidence_threshold = clampConfidence(confidenceThreshold, 0.7);

    for (let idx = 0; idx < customEntries.length; idx += 1) {
      const entry = customEntries[idx];
      const trimmedKey = entry.key.trim();
      if (RESERVED_OBJECT_KEYS.has(trimmedKey)) {
        setErrorMessage(`Key "${trimmedKey}" is reserved and cannot be used.`);
        return;
      }
      const validation = customEntryValidation[idx];
      payload[trimmedKey] = validation.parsedValue;
    }

    setIsSaving(true);
    try {
      const response = await updateSettings({ settings: payload });
      applyResponse(response.settings);
      setSuccessMessage("Bot settings updated successfully.");
    } catch (err) {
      setErrorMessage(formatError(err, "Failed to update bot settings."));
    } finally {
      setIsSaving(false);
    }
  };

  const fieldsDisabled = !isAdmin || isLoading || isSaving;

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-6 sm:px-6 lg:px-8">
      <header className="flex flex-col gap-3 border-b border-[var(--border)] pb-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-[var(--foreground)]">
            Bot Settings
          </h1>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Configure assistant persona, prompt instructions, confidence
            thresholds, and escalation rules stored in{" "}
            <code className="font-mono text-xs">bot_settings</code>.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadSettings()}
          disabled={isLoading || isSaving}
          className="self-start rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2 text-xs font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--surface-muted)] disabled:cursor-not-allowed disabled:opacity-60 sm:self-auto"
        >
          Reload Settings
        </button>
      </header>

      {!isAdmin && (
        <div
          role="status"
          className="flex items-start gap-3 rounded-xl border border-amber-500/35 bg-amber-500/10 px-4 py-3 text-sm text-amber-800 dark:text-amber-200"
        >
          <svg
            className="mt-0.5 h-5 w-5 shrink-0 text-amber-600 dark:text-amber-400"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          <div>
            <p className="font-semibold">
              Read-only access: only administrators can modify bot settings (PUT
              /api/admin/settings).
            </p>
            <p className="mt-0.5 text-xs opacity-90">
              Signed in as <span className="font-mono">{user?.role ?? "operator"}</span>.
              All fields are locked to prevent unauthorized changes.
            </p>
          </div>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-700 dark:text-rose-300"
        >
          {errorMessage}
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-700 dark:text-emerald-300"
        >
          {successMessage}
        </div>
      )}

      {isLoading ? (
        <div className="space-y-4">
          <div className="h-36 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
          <div className="h-44 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
          <div className="h-40 animate-pulse rounded-2xl border border-[var(--border)] bg-[var(--surface)]" />
        </div>
      ) : (
        <form onSubmit={(event) => void handleSave(event)} className="space-y-6">
          {/* Tone & Prompt */}
          <section className="space-y-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="setting-tone-guidelines"
                  className="text-sm font-semibold text-[var(--foreground)]"
                >
                  Tone Guidelines{" "}
                  <span className="ml-1 font-mono text-xs font-normal text-[var(--muted)]">
                    tone_guidelines
                  </span>
                </label>
                {updatedAtByKey.tone_guidelines && (
                  <span className="text-[11px] text-[var(--muted)]">
                    Updated{" "}
                    {new Date(updatedAtByKey.tone_guidelines).toLocaleString()}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-[var(--muted)]">
                Voice, conciseness, formatting, and WhatsApp brand style
                instructions.
              </p>
              <textarea
                id="setting-tone-guidelines"
                rows={3}
                value={toneGuidelines}
                onChange={(event) => {
                  setToneGuidelines(event.target.value);
                  setSuccessMessage(null);
                }}
                disabled={fieldsDisabled}
                placeholder="Friendly, concise, WhatsApp-native responses with clear product names..."
                className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-65"
              />
            </div>

            <div className="border-t border-[var(--border)] pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="setting-system-prompt"
                  className="text-sm font-semibold text-[var(--foreground)]"
                >
                  System Prompt{" "}
                  <span className="ml-1 font-mono text-xs font-normal text-[var(--muted)]">
                    system_prompt
                  </span>
                </label>
                {updatedAtByKey.system_prompt && (
                  <span className="text-[11px] text-[var(--muted)]">
                    Updated{" "}
                    {new Date(updatedAtByKey.system_prompt).toLocaleString()}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-[var(--muted)]">
                Core shopping assistant instructions for the LLM runtime.
              </p>
              <textarea
                id="setting-system-prompt"
                rows={5}
                value={systemPrompt}
                onChange={(event) => {
                  setSystemPrompt(event.target.value);
                  setSuccessMessage(null);
                }}
                disabled={fieldsDisabled}
                placeholder="You are the official WhatsApp commerce assistant..."
                className="mt-2 w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 font-mono text-xs leading-relaxed text-[var(--foreground)] placeholder:text-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-65"
              />
              <div className="mt-2 rounded-lg border border-sky-500/25 bg-sky-500/10 px-3 py-2 text-xs text-sky-800 dark:text-sky-200">
                <span className="font-semibold">Guardrail Note:</span> The
                backend automatically appends immutable{" "}
                <span className="font-semibold">Hard Safety Rules</span> AFTER{" "}
                <code className="font-mono">system_prompt</code> (live pricing via
                Shopify only, no fabricated order data, mandatory handoff rules).
              </div>
            </div>
          </section>

          {/* Escalation & Confidence */}
          <section className="space-y-5 rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] pb-3">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-[var(--foreground)]">
                  Escalation &amp; Confidence Controls
                </h2>
                <p className="mt-0.5 text-xs text-[var(--muted)]">
                  Controls when the AI agent escalates conversations to human
                  operators via{" "}
                  <code className="font-mono">trigger_human_handoff</code>.
                </p>
              </div>
              <span className="inline-flex items-center rounded-md border border-rose-500/30 bg-rose-500/12 px-2.5 py-1 font-mono text-xs font-medium text-rose-700 dark:text-rose-300">
                trigger_human_handoff
              </span>
            </div>

            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="setting-new-trigger"
                  className="text-sm font-semibold text-[var(--foreground)]"
                >
                  Handoff Triggers{" "}
                  <span className="ml-1 font-mono text-xs font-normal text-[var(--muted)]">
                    handoff_triggers
                  </span>
                </label>
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--muted)]">
                  Invokes
                  <code className="rounded bg-rose-500/12 px-1.5 py-0.5 font-mono text-rose-700 dark:text-rose-300">
                    trigger_human_handoff
                  </code>
                </span>
              </div>

              <div className="mt-2.5 flex flex-wrap gap-2">
                {handoffTriggers.length === 0 ? (
                  <span className="text-xs italic text-[var(--muted)]">
                    No explicit handoff triggers configured.
                  </span>
                ) : (
                  handoffTriggers.map((trigger) => (
                    <span
                      key={trigger}
                      className="inline-flex items-center gap-1.5 rounded-full border border-rose-500/30 bg-rose-500/10 px-3 py-1 text-xs font-medium text-rose-800 dark:text-rose-200"
                    >
                      <span>{trigger}</span>
                      <button
                        type="button"
                        onClick={() => handleRemoveTrigger(trigger)}
                        disabled={fieldsDisabled}
                        aria-label={`Remove trigger ${trigger}`}
                        className="rounded-full p-0.5 hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>

              <div className="mt-3 flex gap-2">
                <input
                  id="setting-new-trigger"
                  type="text"
                  value={newTriggerInput}
                  onChange={(event) => setNewTriggerInput(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleAddTrigger();
                    }
                  }}
                  disabled={fieldsDisabled}
                  placeholder="Add trigger keyword or scenario (e.g. refund_dispute)"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)] disabled:cursor-not-allowed disabled:opacity-65"
                />
                <button
                  type="button"
                  onClick={handleAddTrigger}
                  disabled={fieldsDisabled || !newTriggerInput.trim()}
                  className="shrink-0 rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] px-3.5 py-2 text-xs font-semibold text-[var(--foreground)] transition-colors hover:bg-[var(--border)]/40 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  Add Pill
                </button>
              </div>
            </div>

            <div className="border-t border-[var(--border)] pt-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="setting-confidence-range"
                  className="text-sm font-semibold text-[var(--foreground)]"
                >
                  Confidence Threshold{" "}
                  <span className="ml-1 font-mono text-xs font-normal text-[var(--muted)]">
                    confidence_threshold
                  </span>
                </label>
                <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-[var(--muted)]">
                  Below threshold invokes
                  <code className="rounded bg-rose-500/12 px-1.5 py-0.5 font-mono text-rose-700 dark:text-rose-300">
                    trigger_human_handoff
                  </code>
                </span>
              </div>

              <div className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-center">
                <input
                  id="setting-confidence-range"
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={confidenceThreshold}
                  onChange={(event) => {
                    setConfidenceThreshold(
                      clampConfidence(event.target.value, 0.7),
                    );
                    setSuccessMessage(null);
                  }}
                  disabled={fieldsDisabled}
                  className="h-2 w-full cursor-pointer accent-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-65"
                />
                <div className="flex items-center gap-2">
                  <label htmlFor="setting-confidence-number" className="sr-only">
                    Confidence threshold numeric value
                  </label>
                  <input
                    id="setting-confidence-number"
                    type="number"
                    min={0}
                    max={1}
                    step={0.05}
                    value={confidenceThreshold}
                    onChange={(event) => {
                      setConfidenceThreshold(
                        clampConfidence(event.target.value, 0.7),
                      );
                      setSuccessMessage(null);
                    }}
                    disabled={fieldsDisabled}
                    className="w-24 rounded-lg border border-[var(--border)] bg-[var(--background)] px-2.5 py-1.5 text-right font-mono text-sm font-semibold text-[var(--foreground)] disabled:cursor-not-allowed disabled:opacity-65"
                  />
                </div>
              </div>
              <div className="mt-1.5 flex justify-between text-[11px] text-[var(--muted)]">
                <span>0.00 (Always autonomous)</span>
                <span>0.50</span>
                <span>1.00 (Escalate aggressively)</span>
              </div>
            </div>
          </section>

          {/* Custom JSONB settings */}
          <section className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3">
              <div>
                <h2 className="text-base font-semibold tracking-tight text-[var(--foreground)]">
                  Custom JSONB Settings
                </h2>
                <p className="mt-0.5 text-xs text-[var(--muted)]">
                  Additional key-value JSON entries persisted in{" "}
                  <code className="font-mono">bot_settings</code>.
                </p>
              </div>
              <button
                type="button"
                onClick={handleAddCustomEntry}
                disabled={fieldsDisabled}
                className="rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] px-3 py-1.5 text-xs font-semibold text-[var(--foreground)] transition-colors hover:bg-[var(--border)]/40 disabled:cursor-not-allowed disabled:opacity-50"
              >
                + Add Custom Key
              </button>
            </div>

            {customEntries.length === 0 ? (
              <p className="mt-4 text-xs text-[var(--muted)]">
                No additional JSONB keys configured.
              </p>
            ) : (
              <div className="mt-4 space-y-4">
                {customEntries.map((entry, idx) => {
                  const validation = customEntryValidation[idx];
                  return (
                    <div
                      key={entry.id}
                      className="rounded-xl border border-[var(--border)] bg-[var(--background)] p-4"
                    >
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="flex-1">
                          <label
                            htmlFor={`${entry.id}-key`}
                            className="mb-1 block text-xs font-medium text-[var(--muted)]"
                          >
                            Setting Key
                          </label>
                          <input
                            id={`${entry.id}-key`}
                            type="text"
                            value={entry.key}
                            onChange={(event) =>
                              handleUpdateCustomEntry(entry.id, {
                                key: event.target.value,
                              })
                            }
                            disabled={fieldsDisabled}
                            placeholder="e.g. business_hours"
                            className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-1.5 font-mono text-xs text-[var(--foreground)] disabled:cursor-not-allowed disabled:opacity-65"
                          />
                          {validation?.keyError && (
                            <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">
                              {validation.keyError}
                            </p>
                          )}
                        </div>

                        <button
                          type="button"
                          onClick={() => handleRemoveCustomEntry(entry.id)}
                          disabled={fieldsDisabled}
                          className="self-end rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-50 dark:text-rose-300"
                        >
                          Remove
                        </button>
                      </div>

                      <div className="mt-3">
                        <div className="mb-1 flex items-center justify-between">
                          <label
                            htmlFor={`${entry.id}-value`}
                            className="text-xs font-medium text-[var(--muted)]"
                          >
                            JSON Value
                          </label>
                          <span
                            className={`text-[11px] font-medium ${
                              validation?.jsonError
                                ? "text-rose-600 dark:text-rose-400"
                                : "text-emerald-600 dark:text-emerald-400"
                            }`}
                          >
                            {validation?.jsonError ? "Invalid JSON" : "Valid JSON"}
                          </span>
                        </div>
                        <textarea
                          id={`${entry.id}-value`}
                          rows={3}
                          value={entry.rawJson}
                          onChange={(event) =>
                            handleUpdateCustomEntry(entry.id, {
                              rawJson: event.target.value,
                            })
                          }
                          disabled={fieldsDisabled}
                          className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 font-mono text-xs text-[var(--foreground)] disabled:cursor-not-allowed disabled:opacity-65"
                        />
                        {validation?.jsonError && (
                          <p className="mt-1 text-xs text-rose-600 dark:text-rose-400">
                            {validation.jsonError}
                          </p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="flex items-center justify-end gap-3">
            <button
              type="submit"
              disabled={fieldsDisabled || hasCustomErrors}
              className="inline-flex items-center gap-2 rounded-lg bg-[var(--accent)] px-5 py-2.5 text-sm font-semibold text-[var(--accent-foreground)] shadow-sm transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {isSaving ? "Saving Settings…" : "Save Settings"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
