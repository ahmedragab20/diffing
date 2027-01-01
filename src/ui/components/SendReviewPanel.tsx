import { useState, useMemo, useRef, useEffect } from 'react'
import {
  Bot,
  Check,
  Pencil,
  Trash2,
  X,
  MessageSquareWarning,
  MessageSquare,
  ShieldAlert,
  Sparkles,
} from 'lucide-react'
import { useFeedback } from '../hooks/useHaptics'
import type { ReviewComment, ReviewDecision, ReviewMode } from '../../lib/types'
import { fileName } from '../utils'
import { MarkdownField } from './MarkdownField'
import {
  useSubmitPanelSize,
  SUBMIT_PANEL_PRESETS,
  type UseSubmitPanelSize,
} from '../hooks/useSubmitPanelSize'
import { ConfirmDialog } from '../primitives/ConfirmDialog'
import { useOptionalAi } from '../ai/AiContext'
import { getDraft, setDraft, clearDraft } from '../drafts'

interface SecretFinding {
  rule: string
  snippet: string
  source: string
}

export interface SendReviewPanelProps {
  comments: ReviewComment[]
  totalFileCount: number
  viewedFileCount: number
  requireViewAllBeforeSend: boolean
  onEditComment: (id: string, body: string) => void | Promise<unknown>
  onDeleteComment: (id: string) => void | Promise<unknown>
  onSend: (
    decision: ReviewDecision,
    generalComment?: string,
    mode?: ReviewMode,
    force?: boolean,
  ) => Promise<unknown>
  sending: boolean
  agentWaiting: boolean
  waitingAgents?: Array<{ id: string; model?: string; label?: string; connectedAt: number }>
  onCopyComments?: () => Promise<void>
  onCopyMarkdown?: () => Promise<void>
  /** Dismiss the wrapping surface (popover or dialog). */
  onCancel: () => void
  /** Render the left edge width-resize handle. The centered dialog has none. */
  showLeftResize?: boolean
  /** Optional initial overall review summary text. */
  initialGeneral?: string
  /** Optional storage scope key for persisting the overall review summary draft. */
  draftKey?: string
  /**
   * Attached to the Approve verdict button so wrappers can make it the
   * initial focus on open (via Popover/Dialog initialFocus) — the user's
   * first action is usually picking a verdict, not a size preset.
   */
  initialFocusRef?: React.RefObject<HTMLButtonElement | null>
  /** Lifted panel-size state from SendReviewPopover so drag handles guard dismiss. */
  popoverStyle?: UseSubmitPanelSize['popoverStyle']
  activePreset?: UseSubmitPanelSize['activePreset']
  applyPreset?: UseSubmitPanelSize['applyPreset']
  startResize?: UseSubmitPanelSize['startResize']
  startLeftResize?: UseSubmitPanelSize['startLeftResize']
  startCornerResize?: UseSubmitPanelSize['startCornerResize']
  panelRef?: UseSubmitPanelSize['panelRef']
}

type LiftedPanelSize = Pick<
  UseSubmitPanelSize,
  | 'popoverStyle'
  | 'activePreset'
  | 'applyPreset'
  | 'startResize'
  | 'startLeftResize'
  | 'startCornerResize'
  | 'panelRef'
>

const VERDICT_OPTIONS: {
  value: ReviewDecision
  label: string
  description: string
  icon: typeof Check
  className: string
}[] = [
  {
    value: 'approved',
    label: 'Approve',
    description: 'The changes look good — the agent can proceed.',
    icon: Check,
    className: 'plan-verdict-approve',
  },
  {
    value: 'changes-requested',
    label: 'Request edits',
    description: 'The agent should address the comments and apply edits.',
    icon: MessageSquareWarning,
    className: 'plan-verdict-changes',
  },
  {
    value: 'rejected',
    label: 'Reject',
    description: "Don't keep building on this — the approach needs rethinking.",
    icon: X,
    className: 'plan-verdict-reject',
  },
  {
    value: 'comment-only',
    label: 'Comment only',
    description: 'Agent must NOT edit files — only reply to comments. General note goes to chat.',
    icon: MessageSquare,
    className: 'plan-verdict-comment-only',
  },
]

/**
 * The "finish your review" panel: verdict picker (approve / request edits /
 * reject / comment-only), every inline comment that will be handed off (each
 * editable or removable), an optional overall note, and the secret-scan /
 * unviewed-files guards. Shared by the toolbar popover (SendReviewPopover) and
 * the centered dialog opened with ⌘Enter (SendReviewModal) — both wrappers are
 * thin, so the two surfaces can never drift apart.
 */
export function SendReviewPanel(props: SendReviewPanelProps) {
  const {
    popoverStyle,
    activePreset,
    applyPreset,
    startResize,
    startLeftResize,
    startCornerResize,
    panelRef,
  } = props
  if (
    popoverStyle &&
    activePreset !== undefined &&
    applyPreset &&
    startResize &&
    startLeftResize &&
    startCornerResize &&
    panelRef
  ) {
    return (
      <SendReviewPanelView
        {...props}
        panelSize={{
          popoverStyle,
          activePreset,
          applyPreset,
          startResize,
          startLeftResize,
          startCornerResize,
          panelRef,
        }}
      />
    )
  }
  return <SendReviewPanelWithOwnSize {...props} />
}

function SendReviewPanelWithOwnSize(props: SendReviewPanelProps) {
  const panelSize = useSubmitPanelSize()
  return <SendReviewPanelView {...props} panelSize={panelSize} />
}

function SendReviewPanelView({
  comments,
  totalFileCount,
  viewedFileCount,
  requireViewAllBeforeSend,
  onEditComment,
  onDeleteComment,
  onSend,
  sending,
  agentWaiting,
  waitingAgents = [],
  onCopyComments,
  onCopyMarkdown,
  onCancel,
  showLeftResize = true,
  initialGeneral,
  draftKey,
  initialFocusRef,
  panelSize,
}: SendReviewPanelProps & { panelSize: LiftedPanelSize }) {
  const { haptic, sound } = useFeedback()
  const generalDraftKey =
    draftKey ??
    `send-review-general:${typeof window !== 'undefined' ? window.location.pathname : 'default'}`
  const baselineGeneral = initialGeneral ?? ''
  const hasStoredGeneralDraftRef = useRef(false)
  const [general, setGeneral] = useState(() => {
    const stored = getDraft(generalDraftKey)
    if (stored) {
      hasStoredGeneralDraftRef.current = true
      return stored
    }
    return baselineGeneral
  })
  const [verdict, setVerdict] = useState<ReviewDecision | null>(null)
  const [copied, setCopied] = useState(false)
  const [secretFindings, setSecretFindings] = useState<SecretFinding[] | null>(null)
  const [unviewedConfirmed, setUnviewedConfirmed] = useState(false)
  const [unviewedConfirmOpen, setUnviewedConfirmOpen] = useState(false)
  const [submissionError, setSubmissionError] = useState<string | null>(null)
  const [aiDrafting, setAiDrafting] = useState(false)
  const [aiDraftError, setAiDraftError] = useState<string | null>(null)
  const submittingRef = useRef(false)
  const ai = useOptionalAi()

  useEffect(() => {
    if (general.trim() && general !== baselineGeneral) {
      hasStoredGeneralDraftRef.current = true
      setDraft(general, generalDraftKey)
    } else if (hasStoredGeneralDraftRef.current) {
      hasStoredGeneralDraftRef.current = false
      clearDraft(generalDraftKey)
    }
  }, [general, baselineGeneral, generalDraftKey])
  const {
    popoverStyle,
    activePreset,
    applyPreset,
    startResize,
    startLeftResize,
    startCornerResize,
    panelRef,
  } = panelSize

  const handleCopy = async () => {
    if (onCopyComments) {
      await onCopyComments()
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }

  const count = comments.length

  const sorted = useMemo(() => [...comments].sort((a, b) => a.createdAt - b.createdAt), [comments])

  const unviewedCount = Math.max(0, totalFileCount - viewedFileCount)

  const submitReview = async (force: boolean): Promise<'sent' | 'blocked' | 'error'> => {
    if (!verdict || submittingRef.current) return 'blocked'
    submittingRef.current = true
    setSubmissionError(null)
    haptic('heavy')
    sound('send')
    const mode: ReviewMode = verdict === 'comment-only' ? 'comment-only' : 'standard'
    try {
      await onSend(verdict, general, mode, force)
      hasStoredGeneralDraftRef.current = false
      clearDraft(generalDraftKey)
      setGeneral('')
      setVerdict(null)
      setUnviewedConfirmOpen(false)
      onCancel()
      setSecretFindings(null)
      setUnviewedConfirmed(false)
      return 'sent'
    } catch (err: any) {
      // Surface structured secret findings so the reviewer can
      // either redact the credentials or explicitly force-send.
      if (err?.kind === 'secrets') {
        setSecretFindings(err.findings as SecretFinding[])
        return 'blocked'
      }
      setSubmissionError(err?.message ?? 'The review could not be sent. Please try again.')
      return 'error'
    } finally {
      submittingRef.current = false
    }
  }

  const handleSend = async () => {
    if (!verdict || submittingRef.current || sending) return
    // A design-system decision dialog keeps the reviewer in context while
    // preserving the view-all guard without invoking browser-native chrome.
    if (requireViewAllBeforeSend && unviewedCount > 0 && !unviewedConfirmed) {
      haptic('medium')
      setSubmissionError(null)
      setUnviewedConfirmOpen(true)
      return
    }

    await submitReview(false)
  }

  return (
    <>
      <div className="srp" ref={panelRef} style={popoverStyle}>
        {showLeftResize && (
          <div
            className="srp-resize-handle-left"
            onPointerDown={startLeftResize}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize submit panel width"
          />
        )}
        <div className="srp-head">
          <Bot size={15} aria-hidden="true" />
          <span className="srp-title">Submit review</span>
          <div className="srp-size-presets" role="group" aria-label="Panel size">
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
          {count > 0 && (
            <span className="srp-count">
              {count} comment{count === 1 ? '' : 's'}
            </span>
          )}
        </div>

        {waitingAgents.length > 0 && (
          <div className="srp-agents" aria-label="Waiting agents">
            <span className="srp-agents-label">
              {waitingAgents.length === 1
                ? 'Agent waiting'
                : `${waitingAgents.length} agents waiting`}
            </span>
            <ul className="srp-agents-list">
              {waitingAgents.map((a) => (
                <li key={a.id} className="srp-agent-chip" title={a.id}>
                  <span className="agent-waiting-dot" aria-hidden="true" />
                  <span className="srp-agent-name">{a.label || a.model || a.id.slice(0, 8)}</span>
                  {a.model && a.label && <span className="srp-agent-model">{a.model}</span>}
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="srp-scroll">
          <div className="plan-verdict-options" role="radiogroup" aria-label="Verdict">
            {VERDICT_OPTIONS.map((opt, optIndex) => {
              const Icon = opt.icon
              const selected = verdict === opt.value
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  ref={optIndex === 0 ? initialFocusRef : undefined}
                  className={`plan-verdict-option ${opt.className} ${selected ? 'plan-verdict-option-selected' : ''}`}
                  onClick={() => setVerdict(opt.value)}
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
              )
            })}
          </div>

          {count > 0 ? (
            <ul className="srp-list" aria-label="Comments to send">
              {sorted.map((c) => (
                <SendReviewItem
                  key={c.id}
                  comment={c}
                  onEdit={onEditComment}
                  onDelete={onDeleteComment}
                />
              ))}
            </ul>
          ) : (
            <p className="srp-empty">
              No inline comments — your verdict and overall note will be sent on their own.
            </p>
          )}

          {unviewedCount > 0 && (
            <div className="srp-warning" role="note" data-tone="muted">
              <span>
                <strong>{unviewedCount}</strong> of <strong>{totalFileCount}</strong> file
                {totalFileCount === 1 ? '' : 's'} still unviewed.
                {requireViewAllBeforeSend && <> Sending will require an extra confirmation.</>}
              </span>
            </div>
          )}

          {secretFindings && (
            <div className="srp-warning srp-warning-danger" role="alert" data-tone="danger">
              <div className="srp-warning-head">
                <ShieldAlert size={14} aria-hidden="true" />
                <strong>
                  {secretFindings.length} possible secret
                  {secretFindings.length === 1 ? '' : 's'} detected
                </strong>
              </div>
              <ul className="srp-warning-list">
                {secretFindings.map((f, i) => (
                  <li key={i}>
                    <code>{f.rule}</code>: <code>{f.snippet}</code>{' '}
                    <span className="srp-warning-source">in {f.source}</span>
                  </li>
                ))}
              </ul>
              <div className="srp-warning-actions">
                <button
                  className="btn btn-sm"
                  onClick={() => setSecretFindings(null)}
                  disabled={sending}
                >
                  Cancel &amp; edit
                </button>
                <button
                  className="btn btn-sm btn-danger"
                  onClick={() => {
                    setSecretFindings(null)
                    void submitReview(true)
                  }}
                  disabled={sending}
                >
                  Send anyway
                </button>
              </div>
            </div>
          )}

          {submissionError && (
            <div className="srp-warning srp-warning-danger" role="alert" data-tone="danger">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>{submissionError}</span>
            </div>
          )}

          <div className="srp-general">
            <label className="srp-general-label" htmlFor="srp-general-input">
              Overall comment <span className="srp-optional">(optional · Markdown)</span>
            </label>
            {ai && ai.models.length > 0 && (
              <button
                type="button"
                className="btn btn-sm ai-review-summary-btn"
                disabled={aiDrafting || comments.length === 0}
                onClick={async () => {
                  setAiDrafting(true)
                  setAiDraftError(null)
                  try {
                    const result = await ai.run({
                      surface: 'diff',
                      action: 'draft-review-summary',
                      prompt: 'Draft a concise overall review comment from these inline comments.',
                      context: {
                        kind: 'comment-thread',
                        commentBody: comments.map((comment) => `${comment.filePath}:${comment.lineNumber} — ${comment.body}`).join('\n'),
                      },
                    })
                    setGeneral(result.text)
                  } catch (error) {
                    setAiDraftError(error instanceof Error ? error.message : String(error))
                  } finally {
                    setAiDrafting(false)
                  }
                }}
              >
                <Sparkles size={12} /> {aiDrafting ? 'Drafting…' : 'Draft summary'}
              </button>
            )}
            <MarkdownField
              id="srp-general-input"
              value={general}
              onChange={setGeneral}
              textareaClassName="srp-general-input"
              placeholder="Add an overall note for the agent that applies to the whole review…"
              rows={3}
              ariaLabel="Overall review comment"
              onSubmitShortcut={() => {
                if (!submittingRef.current && !sending && verdict) {
                  void handleSend()
                }
              }}
            />
            {aiDraftError && <div className="ai-run-error" role="alert">{aiDraftError}</div>}
          </div>
        </div>

        <div className="srp-footer">
          {onCopyComments && (
            <div style={{ marginRight: 'auto', display: 'flex', gap: 6 }}>
              <button className="btn btn-sm" onClick={handleCopy} disabled={count === 0}>
                {copied ? 'Copied!' : 'Copy XML'}
              </button>
              {onCopyMarkdown && (
                <button
                  className="btn btn-sm"
                  onClick={async () => {
                    try {
                      await onCopyMarkdown()
                      setCopied(true)
                      setTimeout(() => setCopied(false), 1500)
                    } catch {
                      /* ignore */
                    }
                  }}
                  disabled={count === 0}
                  title="Copy review as Markdown"
                >
                  Copy MD
                </button>
              )}
            </div>
          )}
          <button className="btn btn-sm" onClick={onCancel} disabled={sending}>
            Cancel
          </button>
          <button
            className="btn btn-primary btn-sm"
            onClick={handleSend}
            disabled={!verdict || sending}
          >
            {sending ? 'Sending…' : 'Send review'}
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
      <ConfirmDialog
        open={unviewedConfirmOpen}
        title={`Send with ${unviewedCount} unviewed file${unviewedCount === 1 ? '' : 's'}?`}
        description="The review may miss changes in files you have not marked as viewed. Send only if you intentionally want to continue."
        confirmLabel="Send anyway"
        busyLabel="Sending…"
        variant="warning"
        busy={sending}
        error={submissionError}
        onConfirm={async () => {
          setUnviewedConfirmed(true)
          const result = await submitReview(false)
          if (result !== 'error') setUnviewedConfirmOpen(false)
        }}
        onCancel={() => {
          setUnviewedConfirmOpen(false)
          setUnviewedConfirmed(false)
          setSubmissionError(null)
        }}
      />
    </>
  )
}

function SendReviewItem({
  comment,
  onEdit,
  onDelete,
}: {
  comment: ReviewComment
  onEdit: (id: string, body: string) => void | Promise<unknown>
  onDelete: (id: string) => void | Promise<unknown>
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(comment.body)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [editError, setEditError] = useState<string | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const savingRef = useRef(false)
  const deletingRef = useRef(false)
  const ref = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (!editing) {
      setDraft(comment.body)
    }
  }, [comment.body, editing])

  useEffect(() => {
    if (editing) {
      ref.current?.focus()
      ref.current?.select()
    }
  }, [editing])

  const lineLabel =
    comment.lineNumber > 0
      ? comment.startLineNumber && comment.startLineNumber !== comment.lineNumber
        ? `:${comment.startLineNumber}-${comment.lineNumber}`
        : `:${comment.lineNumber}`
      : ' · file'

  const save = async () => {
    if (savingRef.current) return
    const trimmed = draft.trim()
    if (!trimmed || trimmed === comment.body) {
      setEditError(null)
      setEditing(false)
      return
    }
    savingRef.current = true
    setSaving(true)
    setEditError(null)
    try {
      await onEdit(comment.id, trimmed)
      setEditing(false)
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Could not save comment.')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const handleDelete = async () => {
    if (deletingRef.current || savingRef.current) return
    deletingRef.current = true
    setDeleting(true)
    setDeleteError(null)
    try {
      await onDelete(comment.id)
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Could not delete comment.')
    } finally {
      deletingRef.current = false
      setDeleting(false)
    }
  }

  return (
    <li className="srp-item">
      <div className="srp-item-top">
        <span className="srp-item-loc">
          <span className="srp-item-file">{fileName(comment.filePath)}</span>
          <span className="srp-item-line">{lineLabel}</span>
        </span>
        {comment.status === 'resolved' && <span className="srp-item-resolved">resolved</span>}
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
                  setDraft(comment.body)
                  setEditError(null)
                  setEditing(false)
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
                setDraft(comment.body)
                setEditError(null)
                setEditing(true)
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
        <code className="srp-item-code">{comment.lineContent.trim().slice(0, 160)}</code>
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
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                void save()
              } else if (e.key === 'Escape') {
                if (savingRef.current) return
                e.preventDefault()
                e.stopPropagation()
                e.nativeEvent.stopImmediatePropagation?.()
                setDraft(comment.body)
                setEditError(null)
                setEditing(false)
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
  )
}
