import { useState, useMemo, useRef, useEffect, useCallback } from "react";
import {
  GitPullRequest,
  Pencil,
  Trash2,
  Check,
  X,
  MessageSquare,
  MessageSquareWarning,
  AlertCircle,
  ExternalLink,
  FilePenLine,
} from "lucide-react";
import type { ReviewComment } from "../../lib/types";
import type { PrSession, PrDecision } from "../../lib/pr-session";
import { classifyPrComments } from "../../lib/pr-comments";
import { fileName } from "../utils";
import { Popover } from "../primitives/Popover";
import { MarkdownField } from "./MarkdownField";
import {
  useSubmitPrReview,
  type SubmitPrReviewResult,
} from "../hooks/usePrSession";
import { useFeedback } from "../hooks/useHaptics";
import {
  useSubmitPanelSize,
  SUBMIT_PANEL_PRESETS,
} from "../hooks/useSubmitPanelSize";

interface SubmitToGitHubPopoverProps {
  session: PrSession;
  comments: ReviewComment[];
  onEditComment: (id: string, body: string) => void | Promise<unknown>;
  onDeleteComment: (id: string) => void | Promise<unknown>;
  onSubmitted?: (result: SubmitPrReviewResult) => void;
  /** Optional controlled open state for shortcut-driven toggles. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * GitHub-style "finish your review" flow for PR mode. Same shape as
 * {@link SendReviewPopover} but the action POSTs to `/api/gh/submit` and the
 * success toast links to the just-created review on github.com.
 */
export function SubmitToGitHubPopover({
  session,
  comments,
  onEditComment,
  onDeleteComment,
  onSubmitted,
  open: openProp,
  onOpenChange,
}: SubmitToGitHubPopoverProps) {
  const { haptic, sound } = useFeedback();
  const submitMutation = useSubmitPrReview();
  const submitMutationResetRef = useRef(submitMutation.reset);
  submitMutationResetRef.current = submitMutation.reset;
  const [localOpen, setLocalOpen] = useState(false);
  const open = openProp ?? localOpen;
  const setOpen = useCallback(
    (next: boolean) => {
      setLocalOpen(next);
      onOpenChange?.(next);
    },
    [onOpenChange],
  );
  const [verdict, setVerdict] = useState<PrDecision | null>(
    session.reviewDecision ?? null,
  );
  const [general, setGeneral] = useState(session.reviewBody ?? "");
  const [partialFailureMsg, setPartialFailureMsg] = useState<string | null>(
    null,
  );
  const approveRef = useRef<HTMLButtonElement>(null);
  const submittingRef = useRef(false);
  const dirtyDraftRef = useRef(false);
  const draftRef = useRef({ body: general, decision: verdict });
  draftRef.current = { body: general, decision: verdict };
  const timerRef = useRef<number | null>(null);
  const draftAbortRef = useRef<AbortController | null>(null);
  const wasOpenRef = useRef(open);
  const {
    popoverStyle,
    activePreset,
    applyPreset,
    startResize,
    startLeftResize,
    startCornerResize,
    handleOpenChange,
    panelRef,
  } = useSubmitPanelSize();

  const clearDraftTimer = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const abortPendingDraftSave = useCallback(() => {
    clearDraftTimer();
    if (draftAbortRef.current) {
      draftAbortRef.current.abort();
      draftAbortRef.current = null;
    }
  }, [clearDraftTimer]);

  const flushDraft = useCallback(
    (keepalive = false) => {
      clearDraftTimer();
      if (!dirtyDraftRef.current) return;
      if (draftAbortRef.current) {
        draftAbortRef.current.abort();
        draftAbortRef.current = null;
      }
      const payload = draftRef.current;
      dirtyDraftRef.current = false;
      const controller = keepalive ? null : new AbortController();
      if (controller) draftAbortRef.current = controller;
      void fetch("/api/gh/pr-session/review-draft", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive,
        signal: controller?.signal,
      })
        .then((res) => {
          if (draftAbortRef.current === controller) draftAbortRef.current = null;
          if (!res.ok && !keepalive) dirtyDraftRef.current = true;
        })
        .catch((err) => {
          if (draftAbortRef.current === controller) draftAbortRef.current = null;
          if ((err as { name?: string } | null)?.name === "AbortError") return;
          if (!keepalive) dirtyDraftRef.current = true;
        });
    },
    [clearDraftTimer],
  );

  // Sync draft fields from the server session when not actively dirty.
  useEffect(() => {
    if (dirtyDraftRef.current) return;
    setVerdict(session.reviewDecision ?? null);
    setGeneral(session.reviewBody ?? "");
  }, [session.reviewDecision, session.reviewBody]);

  // Debounce draft saves while the popover is open and dirty.
  useEffect(() => {
    if (!open || !dirtyDraftRef.current) return;
    clearDraftTimer();
    timerRef.current = window.setTimeout(() => {
      flushDraft(false);
    }, 400);
    return clearDraftTimer;
  }, [general, verdict, open, clearDraftTimer, flushDraft]);

  // Reset stale errors on open/close and flush any pending draft when closing.
  useEffect(() => {
    if (wasOpenRef.current !== open) {
      submitMutationResetRef.current?.();
      setPartialFailureMsg(null);
    }
    if (wasOpenRef.current && !open) {
      flushDraft(true);
    }
    wasOpenRef.current = open;
  }, [open, flushDraft]);

  // Abort pending non-keepalive saves and flush on pagehide / unmount.
  useEffect(() => {
    const onPageHide = () => flushDraft(true);
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      abortPendingDraftSave();
      flushDraft(true);
    };
  }, [abortPendingDraftSave, flushDraft]);

  const handleVerdictChange = (next: PrDecision) => {
    dirtyDraftRef.current = true;
    submitMutation.reset?.();
    setPartialFailureMsg(null);
    setVerdict(next);
  };

  const handleGeneralChange = (next: string) => {
    dirtyDraftRef.current = true;
    submitMutation.reset?.();
    setPartialFailureMsg(null);
    setGeneral(next);
  };

  const pendingReview = (session.existingReviews ?? []).find(
    (review) => review.state === "PENDING",
  );
  const classified = useMemo(() => classifyPrComments(comments), [comments]);
  const publishable = useMemo(
    () =>
      [...classified.inline, ...classified.fileLevel].sort(
        (a, b) => a.createdAt - b.createdAt,
      ),
    [classified],
  );
  const count = publishable.length;

  const alreadySubmitted =
    !!session.submittedAt || session.publication?.state === "confirmed";

  const handleSubmit = async () => {
    if (!verdict || submittingRef.current || submitMutation.isPending) return;
    submittingRef.current = true;
    abortPendingDraftSave();
    setPartialFailureMsg(null);
    haptic("heavy");
    sound("send");
    try {
      const result = await submitMutation.mutateAsync({
        decision: verdict,
        body: general,
        pendingReviewId: pendingReview?.id,
      });
      onSubmitted?.(result);
      if (result.dryRun || (result.failedComments ?? 0) > 0) {
        if ((result.failedComments ?? 0) > 0) {
          setPartialFailureMsg(
            `${result.failedComments} inline comment${result.failedComments === 1 ? "" : "s"} failed to publish. Your draft has been kept so you can retry.`,
          );
        }
        return;
      }
      abortPendingDraftSave();
      dirtyDraftRef.current = false;
      setGeneral("");
      setVerdict(null);
      setOpen(false);
    } catch {
      // surfaced via submitMutation.error
    } finally {
      submittingRef.current = false;
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (!next && document.querySelector('[role="alertdialog"]')) {
          details?.cancel?.();
          return;
        }
        handleOpenChange(next, details, setOpen);
      }}
      ariaLabel="Submit your review to GitHub"
      className="submit-to-github-popover"
      initialFocus={approveRef}
      trigger={
        <button
          className="btn btn-primary btn-sm send-review-btn"
          disabled={submitMutation.isPending}
          title={
            alreadySubmitted
              ? "Already submitted"
              : "Submit your review to the PR on GitHub"
          }
          style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}
        >
          <GitPullRequest size={14} />
          <span className="btn-label">
            {submitMutation.isPending
              ? "Submitting…"
              : alreadySubmitted
                ? "Submitted ✓"
                : count > 0
                  ? `Submit to GitHub (${count})`
                  : "Submit to GitHub"}
          </span>
        </button>
      }
    >
      <div className="srp" ref={panelRef} style={popoverStyle}>
        <div
          className="srp-resize-handle-left"
          onPointerDown={startLeftResize}
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize submit panel width"
        />
        <div className="srp-head">
          <GitPullRequest size={15} aria-hidden="true" />
          <span className="srp-title">Submit review to GitHub</span>
          <div
            className="srp-size-presets"
            role="group"
            aria-label="Panel size"
          >
            {SUBMIT_PANEL_PRESETS.map((p, i) => (
              <button
                key={p.label}
                className="srp-preset-btn"
                role="radio"
                aria-checked={activePreset === i}
                aria-pressed={activePreset === i}
                onClick={() => applyPreset(p)}
                title={`${p.width}×${p.height}px`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <span className="srp-count">
            {count} comment{count === 1 ? "" : "s"}
          </span>
        </div>

        <div className="srp-scroll">
          {alreadySubmitted && (
            <div className="srp-already-submitted">
              <Check size={13} />
              <span>
                Already submitted as{" "}
                {session.submittedReviewUrl ? (
                  <a
                    href={session.submittedReviewUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    review #{session.submittedReviewId}{" "}
                    <ExternalLink size={11} />
                  </a>
                ) : (
                  `review #${session.submittedReviewId}`
                )}
                . Re-submitting will post a new review on the same PR.
              </span>
            </div>
          )}

          <div
            className="plan-verdict-options"
            role="radiogroup"
            aria-label="Verdict"
          >
            {VERDICT_OPTIONS.map((opt, optIndex) => {
              const Icon = opt.icon;
              const selected = verdict === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  ref={optIndex === 0 ? approveRef : undefined}
                  className={`plan-verdict-option ${opt.className} ${selected ? "plan-verdict-option-selected" : ""}`}
                  onClick={() => handleVerdictChange(opt.value)}
                >
                  <span className="plan-verdict-icon">
                    <Icon size={15} aria-hidden="true" />
                  </span>
                  <span className="plan-verdict-text">
                    <span className="plan-verdict-label">{opt.label}</span>
                    <span className="plan-verdict-desc">{opt.description}</span>
                  </span>
                  <span className="plan-verdict-radio" aria-hidden="true" />
                </button>
              );
            })}
          </div>

          {count > 0 ? (
            <section
              className="srp-comments-section"
              aria-labelledby="srp-gh-comments-title"
            >
              <div className="srp-section-heading" id="srp-gh-comments-title">
                <MessageSquare size={13} aria-hidden="true" />
                <span>Inline comments to publish</span>
                <span className="srp-section-count">{count}</span>
              </div>
              <ul className="srp-list" aria-label="Comments to send">
                {publishable.map((c) => (
                  <CommentRow
                    key={c.id}
                    comment={c}
                    onEdit={onEditComment}
                    onDelete={onDeleteComment}
                  />
                ))}
              </ul>
            </section>
          ) : (
            <p className="srp-empty">
              No inline comments — your verdict and overall note will be sent on
              their own.
            </p>
          )}

          <div className="srp-general">
            <label className="srp-general-label" htmlFor="srp-gh-general-input">
              Overall comment{" "}
              <span className="srp-optional">(optional · Markdown)</span>
            </label>
            <MarkdownField
              id="srp-gh-general-input"
              value={general}
              onChange={handleGeneralChange}
              textareaClassName="srp-general-input"
              placeholder="Add an overall note for the PR that applies to the whole review…"
              rows={3}
              ariaLabel="Overall PR review comment"
              onSubmitShortcut={() => {
                if (!submittingRef.current && !submitMutation.isPending && verdict) {
                  void handleSubmit();
                }
              }}
            />
          </div>

          {pendingReview && (
            <p className="srp-pending-hint">
              A pending GitHub review (#{pendingReview.id}) will receive these
              drafts instead of creating a new review.
            </p>
          )}

          {partialFailureMsg && (
            <div className="srp-error" role="alert">
              <AlertCircle size={13} />
              <span>{partialFailureMsg}</span>
            </div>
          )}

          {submitMutation.isError && (
            <div className="srp-error" role="alert">
              <AlertCircle size={13} />
              <span>{submitMutation.error?.message ?? "Submit failed"}</span>
            </div>
          )}
        </div>

        <div className="srp-footer">
          <button
            className="btn btn-sm"
            onClick={() => setOpen(false)}
            disabled={submitMutation.isPending}
          >
            Cancel
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={handleSubmit}
            disabled={!verdict || submitMutation.isPending}
          >
            {submitMutation.isPending
              ? "Submitting…"
              : verdict === "draft"
                ? "Save draft review"
                : "Submit review"}
          </button>
        </div>
        <div
          className="srp-resize-handle"
          onPointerDown={startResize}
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize submit panel"
        />
        <div
          className="srp-resize-handle-corner"
          onPointerDown={startCornerResize}
          role="separator"
          aria-label="Resize submit panel width and height"
        />
      </div>
    </Popover>
  );
}

const VERDICT_OPTIONS: {
  value: PrDecision;
  label: string;
  description: string;
  icon: typeof Check;
  className: string;
}[] = [
  {
    value: "approve",
    label: "Approve",
    description: "The PR is good — submit an APPROVE review.",
    icon: Check,
    className: "plan-verdict-approve",
  },
  {
    value: "comment",
    label: "Comment",
    description: "Leave neutral feedback (no approve / no request changes).",
    icon: MessageSquareWarning,
    className: "plan-verdict-changes",
  },
  {
    value: "request-changes",
    label: "Request changes",
    description: "The author must address the comments before merging.",
    icon: X,
    className: "plan-verdict-reject",
  },
  {
    value: "draft",
    label: "Save as draft",
    description:
      "Post a PENDING review on GitHub — resume, submit, or discard it here.",
    icon: FilePenLine,
    className: "plan-verdict-comment-only",
  },
];

function CommentRow({
  comment,
  onEdit,
  onDelete,
}: {
  comment: ReviewComment;
  onEdit: (id: string, body: string) => void | Promise<unknown>;
  onDelete: (id: string) => void | Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(comment.body);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const savingRef = useRef(false);
  const deletingRef = useRef(false);
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!editing) setDraft(comment.body);
  }, [comment.body, editing]);

  useEffect(() => {
    if (editing) {
      ref.current?.focus();
      ref.current?.select();
    }
  }, [editing]);

  const lineLabel =
    comment.lineNumber > 0
      ? comment.startLineNumber &&
        comment.startLineNumber !== comment.lineNumber
        ? `:${comment.startLineNumber}-${comment.lineNumber}`
        : `:${comment.lineNumber}`
      : " · file";

  const save = async () => {
    if (savingRef.current) return;
    const trimmed = draft.trim();
    if (!trimmed || trimmed === comment.body) {
      setEditError(null);
      setEditing(false);
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setEditError(null);
    try {
      await onEdit(comment.id, trimmed);
      setEditing(false);
    } catch (err) {
      setEditError(
        err instanceof Error ? err.message : "Could not save comment.",
      );
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (deletingRef.current || savingRef.current) return;
    deletingRef.current = true;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete(comment.id);
    } catch (err) {
      setDeleteError(
        err instanceof Error ? err.message : "Could not delete comment.",
      );
    } finally {
      deletingRef.current = false;
      setDeleting(false);
    }
  };

  return (
    <li className="srp-item">
      <div className="srp-item-top">
        <span className="srp-item-loc">
          <span className="srp-item-file">{fileName(comment.filePath)}</span>
          <span className="srp-item-line">{lineLabel}</span>
        </span>
        {comment.status === "resolved" && (
          <span className="srp-item-resolved">resolved</span>
        )}
        <span className="srp-item-actions">
          {editing ? (
            <>
              <button
                className="srp-icon-btn"
                onClick={() => void save()}
                disabled={saving}
                title="Save edit"
              >
                <Check size={13} aria-hidden="true" />
              </button>
              <button
                className="srp-icon-btn"
                onClick={() => {
                  setDraft(comment.body);
                  setEditError(null);
                  setEditing(false);
                }}
                disabled={saving}
                title="Cancel edit"
              >
                <X size={13} aria-hidden="true" />
              </button>
            </>
          ) : (
            <button
              className="srp-icon-btn"
              onClick={() => {
                setDraft(comment.body);
                setEditError(null);
                setEditing(true);
              }}
              disabled={deleting}
              title="Edit comment"
            >
              <Pencil size={13} aria-hidden="true" />
            </button>
          )}
          <button
            className="srp-icon-btn srp-icon-btn-danger"
            onClick={() => void handleDelete()}
            disabled={saving || deleting}
            title="Remove from review"
          >
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </span>
      </div>

      {comment.lineContent?.trim() && (
        <code className="srp-item-code">
          {comment.lineContent.trim().slice(0, 160)}
        </code>
      )}

      {editing ? (
        <>
          <textarea
            ref={ref}
            className="srp-item-edit"
            value={draft}
            rows={2}
            disabled={saving}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                void save();
              } else if (e.key === "Escape") {
                if (savingRef.current) return;
                e.preventDefault();
                e.stopPropagation();
                e.nativeEvent.stopImmediatePropagation?.();
                setDraft(comment.body);
                setEditError(null);
                setEditing(false);
              }
            }}
          />
          {editError && (
            <p className="srp-item-error" role="alert">
              {editError}
            </p>
          )}
        </>
      ) : (
        <p className="srp-item-body">{comment.body}</p>
      )}
      {deleteError && (
        <p className="srp-item-error" role="alert">
          {deleteError}
        </p>
      )}
    </li>
  );
}
