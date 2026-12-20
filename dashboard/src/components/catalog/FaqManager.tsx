"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ApiError, getFaqs, updateFaqs } from "@/lib/api";
import type { FAQItem, FAQItemIn } from "@/types/admin";

interface EditableFaqRow {
  clientKey: string;
  id?: number | null;
  category: string;
  question: string;
  answer: string;
  active: boolean;
  updated_at?: string | null;
}

function toEditableRow(item: FAQItem): EditableFaqRow {
  return {
    clientKey: `faq-${item.id}`,
    id: item.id,
    category: item.category,
    question: item.question,
    answer: item.answer,
    active: item.active,
    updated_at: item.updated_at,
  };
}

function serializeRowsForDiff(rows: EditableFaqRow[]): string {
  return JSON.stringify(
    rows.map((row) => ({
      id: row.id ?? null,
      category: row.category,
      question: row.question,
      answer: row.answer,
      active: row.active,
    })),
  );
}

function formatError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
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

function formatUpdatedAt(iso?: string | null): string {
  if (!iso) {
    return "Draft (unsaved)";
  }
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso;
  }
  return new Date(parsed).toLocaleString(undefined, {
    dateStyle: "short",
    timeStyle: "short",
  });
}

export function FaqManager() {
  const [rows, setRows] = useState<EditableFaqRow[]>([]);
  const [savedRows, setSavedRows] = useState<EditableFaqRow[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);

  const [searchQuery, setSearchQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [activeOnly, setActiveOnly] = useState(false);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const draftCounterRef = useRef(0);

  const loadFaqs = useCallback(async () => {
    setIsLoading(true);
    setErrorMessage(null);
    try {
      const response = await getFaqs();
      const mapped = response.faqs.map(toEditableRow);
      setRows(mapped);
      setSavedRows(mapped);
    } catch (err) {
      setErrorMessage(formatError(err, "Failed to load FAQs."));
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await getFaqs();
        if (!cancelled) {
          const mapped = response.faqs.map(toEditableRow);
          setRows(mapped);
          setSavedRows(mapped);
          setErrorMessage(null);
        }
      } catch (err) {
        if (!cancelled) {
          setErrorMessage(formatError(err, "Failed to load FAQs."));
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
  }, []);

  const hasUnsavedChanges = useMemo(
    () => serializeRowsForDiff(rows) !== serializeRowsForDiff(savedRows),
    [rows, savedRows],
  );

  const categories = useMemo(() => {
    const unique = new Set<string>();
    for (const row of rows) {
      const trimmed = row.category.trim();
      if (trimmed) {
        unique.add(trimmed);
      }
    }
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const filteredRows = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase();
    return rows.filter((row) => {
      if (activeOnly && !row.active) {
        return false;
      }
      if (
        categoryFilter !== "all" &&
        row.category.trim() !== categoryFilter
      ) {
        return false;
      }
      if (!needle) {
        return true;
      }
      return (
        row.category.toLowerCase().includes(needle) ||
        row.question.toLowerCase().includes(needle) ||
        row.answer.toLowerCase().includes(needle)
      );
    });
  }, [activeOnly, categoryFilter, rows, searchQuery]);

  const handleAddRow = () => {
    draftCounterRef.current += 1;
    const nextDraft: EditableFaqRow = {
      clientKey: `draft-${Date.now()}-${draftCounterRef.current}`,
      id: null,
      category: categoryFilter !== "all" ? categoryFilter : "",
      question: "",
      answer: "",
      active: true,
      updated_at: null,
    };
    setRows((prev) => [nextDraft, ...prev]);
    setSuccessMessage(null);
    setErrorMessage(null);
  };

  const handleUpdateRow = (
    clientKey: string,
    patch: Partial<Pick<EditableFaqRow, "category" | "question" | "answer" | "active">>,
  ) => {
    setRows((prev) =>
      prev.map((row) =>
        row.clientKey === clientKey ? { ...row, ...patch } : row,
      ),
    );
    setSuccessMessage(null);
  };

  const handleRemoveDraftRow = (clientKey: string) => {
    setRows((prev) =>
      prev.filter((row) => !(row.clientKey === clientKey && row.id == null)),
    );
    setSuccessMessage(null);
    setErrorMessage(null);
  };

  const handleDiscardChanges = () => {
    setRows(savedRows);
    setErrorMessage(null);
    setSuccessMessage(null);
  };

  const handleSave = async () => {
    if (isSaving) {
      return;
    }
    setErrorMessage(null);
    setSuccessMessage(null);

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index];
      const label = row.question.trim() || `Row #${index + 1}`;
      if (!row.category.trim()) {
        setErrorMessage(`Category is required for "${label}".`);
        return;
      }
      if (!row.question.trim()) {
        setErrorMessage(`Question is required for FAQ entry #${index + 1}.`);
        return;
      }
      if (!row.answer.trim()) {
        setErrorMessage(`Answer is required for "${label}".`);
        return;
      }
    }

    const payloadFaqs: FAQItemIn[] = rows.map((row) => {
      const base: FAQItemIn = {
        category: row.category.trim(),
        question: row.question.trim(),
        answer: row.answer.trim(),
        active: row.active,
      };
      if (typeof row.id === "number" && Number.isFinite(row.id)) {
        base.id = row.id;
      }
      return base;
    });

    setIsSaving(true);
    try {
      const response = await updateFaqs({ faqs: payloadFaqs });
      const mapped = response.faqs.map(toEditableRow);
      setRows(mapped);
      setSavedRows(mapped);
      setSuccessMessage(
        `Saved ${response.faqs.length} FAQ ${response.faqs.length === 1 ? "entry" : "entries"} to PostgreSQL.`,
      );
    } catch (err) {
      setErrorMessage(formatError(err, "Failed to save FAQ changes."));
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <section
      aria-labelledby="faq-manager-heading"
      className="rounded-2xl border border-[var(--border)] bg-[var(--surface)] p-5 shadow-sm"
    >
      <div className="flex flex-col gap-4 border-b border-[var(--border)] pb-4 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id="faq-manager-heading"
              className="text-base font-semibold tracking-tight text-[var(--foreground)]"
            >
              FAQ Knowledge Base
            </h2>
            <span className="rounded-full border border-[var(--border)] bg-[var(--surface-muted)] px-2.5 py-0.5 text-xs font-medium text-[var(--muted)]">
              {rows.length} total
            </span>
            {hasUnsavedChanges && (
              <span className="rounded-full border border-amber-500/30 bg-amber-500/12 px-2.5 py-0.5 text-xs font-semibold text-amber-700 dark:text-amber-300">
                Unsaved changes
              </span>
            )}
          </div>
          <p className="mt-1 text-sm text-[var(--muted)]">
            Manage store policies, shipping, and sizing FAQs queried alongside{" "}
            <code className="font-mono text-xs">catalog_products</code>.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadFaqs()}
            disabled={isLoading || isSaving}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--surface-muted)] disabled:cursor-not-allowed disabled:opacity-60"
          >
            Refresh
          </button>

          {hasUnsavedChanges && (
            <button
              type="button"
              onClick={handleDiscardChanges}
              disabled={isSaving}
              className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--surface-muted)] hover:text-[var(--foreground)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              Discard
            </button>
          )}

          <button
            type="button"
            onClick={handleAddRow}
            disabled={isLoading || isSaving}
            className="rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] px-3.5 py-2 text-xs font-semibold text-[var(--foreground)] transition-colors hover:bg-[var(--border)]/40 disabled:cursor-not-allowed disabled:opacity-60"
          >
            + Add FAQ
          </button>

          <button
            type="button"
            onClick={() => void handleSave()}
            disabled={isLoading || isSaving || !hasUnsavedChanges}
            className="inline-flex items-center gap-2 rounded-lg bg-[var(--accent)] px-4 py-2 text-xs font-semibold text-[var(--accent-foreground)] shadow-sm transition-opacity hover:opacity-95 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isSaving ? "Saving…" : "Save Changes"}
          </button>
        </div>
      </div>

      {/* Filters */}
      <div className="mt-4 grid gap-3 sm:grid-cols-[minmax(0,1fr)_200px_auto] sm:items-center">
        <div>
          <label htmlFor="faq-search" className="sr-only">
            Search FAQs
          </label>
          <input
            id="faq-search"
            type="search"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            placeholder="Search question, answer, or category…"
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)]"
          />
        </div>

        <div>
          <label htmlFor="faq-category-filter" className="sr-only">
            Filter by category
          </label>
          <select
            id="faq-category-filter"
            value={categoryFilter}
            onChange={(event) => setCategoryFilter(event.target.value)}
            className="w-full rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-sm text-[var(--foreground)]"
          >
            <option value="all">All categories</option>
            {categories.map((category) => (
              <option key={category} value={category}>
                {category}
              </option>
            ))}
          </select>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border)] bg-[var(--background)] px-3 py-2 text-xs font-medium text-[var(--foreground)]">
          <input
            type="checkbox"
            checked={activeOnly}
            onChange={(event) => setActiveOnly(event.target.checked)}
            className="h-4 w-4 rounded border-[var(--border)] accent-[var(--accent)]"
          />
          <span>Active only</span>
        </label>
      </div>

      {errorMessage && (
        <div
          role="alert"
          className="mt-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-sm text-rose-700 dark:text-rose-300"
        >
          {errorMessage}
        </div>
      )}

      {successMessage && (
        <div
          role="status"
          className="mt-4 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-sm text-emerald-700 dark:text-emerald-300"
        >
          {successMessage}
        </div>
      )}

      {/* FAQ list */}
      <div className="mt-4 space-y-3">
        {isLoading ? (
          <div className="space-y-3">
            <div className="h-28 animate-pulse rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/60" />
            <div className="h-28 animate-pulse rounded-xl border border-[var(--border)] bg-[var(--surface-muted)]/60" />
          </div>
        ) : filteredRows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--border)] bg-[var(--background)]/60 px-4 py-8 text-center text-sm text-[var(--muted)]">
            {rows.length === 0
              ? "No FAQs configured yet. Click + Add FAQ to create your first entry."
              : "No FAQs match your current search or filter criteria."}
          </div>
        ) : (
          filteredRows.map((row) => {
            const isDraft = row.id == null;
            return (
              <div
                key={row.clientKey}
                className={`rounded-xl border p-4 transition-colors ${
                  isDraft
                    ? "border-[var(--accent)]/45 bg-[var(--accent-soft)]/30"
                    : "border-[var(--border)] bg-[var(--background)]"
                }`}
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] font-medium text-[var(--muted)]">
                      {isDraft ? "NEW DRAFT" : `ID #${row.id}`}
                    </span>
                    <span className="text-[11px] text-[var(--muted)]">•</span>
                    <span className="text-[11px] text-[var(--muted)]">
                      {formatUpdatedAt(row.updated_at)}
                    </span>
                  </div>

                  <div className="flex items-center gap-3">
                    <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-medium text-[var(--foreground)]">
                      <input
                        type="checkbox"
                        checked={row.active}
                        onChange={(event) =>
                          handleUpdateRow(row.clientKey, {
                            active: event.target.checked,
                          })
                        }
                        disabled={isSaving}
                        className="h-4 w-4 rounded border-[var(--border)] accent-[var(--accent)]"
                      />
                      <span>{row.active ? "Active" : "Inactive"}</span>
                    </label>

                    {isDraft && (
                      <button
                        type="button"
                        onClick={() => handleRemoveDraftRow(row.clientKey)}
                        disabled={isSaving}
                        className="rounded-md border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-700 transition-colors hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-60 dark:text-rose-300"
                      >
                        Remove Draft
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid gap-3 md:grid-cols-[200px_minmax(0,1fr)]">
                  <div>
                    <label
                      htmlFor={`${row.clientKey}-category`}
                      className="mb-1 block text-xs font-medium text-[var(--muted)]"
                    >
                      Category
                    </label>
                    <input
                      id={`${row.clientKey}-category`}
                      type="text"
                      value={row.category}
                      onChange={(event) =>
                        handleUpdateRow(row.clientKey, {
                          category: event.target.value,
                        })
                      }
                      disabled={isSaving}
                      placeholder="e.g. shipping"
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)]"
                    />
                  </div>

                  <div>
                    <label
                      htmlFor={`${row.clientKey}-question`}
                      className="mb-1 block text-xs font-medium text-[var(--muted)]"
                    >
                      Question
                    </label>
                    <input
                      id={`${row.clientKey}-question`}
                      type="text"
                      value={row.question}
                      onChange={(event) =>
                        handleUpdateRow(row.clientKey, {
                          question: event.target.value,
                        })
                      }
                      disabled={isSaving}
                      placeholder="What is your return policy?"
                      className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)]"
                    />
                  </div>
                </div>

                <div className="mt-3">
                  <label
                    htmlFor={`${row.clientKey}-answer`}
                    className="mb-1 block text-xs font-medium text-[var(--muted)]"
                  >
                    Answer
                  </label>
                  <textarea
                    id={`${row.clientKey}-answer`}
                    rows={3}
                    value={row.answer}
                    onChange={(event) =>
                      handleUpdateRow(row.clientKey, {
                        answer: event.target.value,
                      })
                    }
                    disabled={isSaving}
                    placeholder="Provide clear policy or product guidance for the assistant…"
                    className="w-full rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-sm text-[var(--foreground)] placeholder:text-[var(--muted)]"
                  />
                </div>
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
