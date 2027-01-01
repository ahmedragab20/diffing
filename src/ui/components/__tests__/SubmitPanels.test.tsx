// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SUBMIT_PANEL_SIZE_KEY, SUBMIT_PANEL_WIDTH_KEY } from '../../hooks/useSubmitPanelSize'

// ── Mocks ──

vi.mock('lucide-react', () => ({
  Bot: () => <svg data-testid="lucide-bot" />,
  Pencil: () => <svg data-testid="lucide-pencil" />,
  Trash2: () => <svg data-testid="lucide-trash2" />,
  Check: () => <svg data-testid="lucide-check" />,
  X: () => <svg data-testid="lucide-x" />,
  MessageSquareWarning: () => <svg data-testid="lucide-msg-warn" />,
  MessageSquare: () => <svg data-testid="lucide-msg" />,
  GitPullRequest: () => <svg data-testid="lucide-git-pr" />,
  ClipboardCheck: () => <svg data-testid="lucide-clipboard" />,
  RefreshCw: () => <svg data-testid="lucide-refresh" />,
  AlertCircle: () => <svg data-testid="lucide-alert" />,
  AlertTriangle: () => <svg data-testid="lucide-alert-triangle" />,
  Loader2: () => <svg data-testid="lucide-loader" />,
  ShieldAlert: () => <svg data-testid="lucide-shield-alert" />,
  ExternalLink: () => <svg data-testid="lucide-external" />,
  FilePenLine: () => <svg data-testid="lucide-file-pen" />,
}))

vi.mock('../../hooks/useHaptics', () => ({
  useFeedback: () => ({ haptic: vi.fn(), sound: vi.fn() }),
}))

const mockUiStateGet = vi.fn()
const mockUiStateSet = vi.fn()
const mockUiStateRemove = vi.fn()
vi.mock('../../utils/uiState', () => ({
  getUiStateItem: (...args: any[]) => mockUiStateGet(...args),
  setUiStateItem: (...args: any[]) => mockUiStateSet(...args),
  removeUiStateItem: (...args: any[]) => mockUiStateRemove(...args),
  registerUiStateBeforeFlush: () => () => {},
}))

vi.mock('@base-ui-components/react/popover', () => ({
  Popover: {
    Root: ({ children }: any) => {
      return <div data-testid="popover-root">{children}</div>
    },
    Trigger: ({ render }: any) => <div data-testid="popover-trigger">{render}</div>,
    Portal: ({ children }: any) => <>{children}</>,
    Positioner: ({ children }: any) => <>{children}</>,
    Popup: ({ children, className }: any) => <div className={className} data-testid="popover-popup">{children}</div>,
    Close: ({ children }: any) => <button>{children}</button>,
  },
}))

const { mockSubmitReview, mockSubmitReset } = vi.hoisted(() => ({
  mockSubmitReview: vi.fn(),
  mockSubmitReset: vi.fn(),
}))

// SubmitToGitHubPopover needs useSubmitPrReview
vi.mock('../../hooks/usePrSession', () => ({
  useSubmitPrReview: () => ({ mutateAsync: mockSubmitReview, reset: mockSubmitReset, isPending: false, error: null }),
}))

// MarkdownField uses a tabs pattern that may not render well in JSDOM
vi.mock('../MarkdownField', () => ({
  MarkdownField: ({ value, onChange, placeholder, ariaLabel, onSubmitShortcut }: any) => (
    <textarea
      aria-label={ariaLabel}
      placeholder={placeholder}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          onSubmitShortcut?.()
        }
      }}
      data-testid="markdown-field"
    />
  ),
}))

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
function Wrapper({ children }: { children: React.ReactNode }) {
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

// ── Imports (after mocks) ──
import { SendReviewPopover } from '../SendReviewPopover'
import { SubmitPlanReviewPopover } from '../SubmitPlanReviewPopover'
import { SubmitToGitHubPopover } from '../SubmitToGitHubPopover'

const noop = async () => {}

function renderSend(
  open = true,
  overrides: Partial<React.ComponentProps<typeof SendReviewPopover>> = {},
) {
  return render(
    <SendReviewPopover
      comments={[]}
      totalFileCount={0}
      viewedFileCount={0}
      requireViewAllBeforeSend={false}
      onEditComment={noop as any}
      onDeleteComment={noop as any}
      onSend={noop as any}
      sending={false}
      agentWaiting={false}
      {...overrides}
    />
  )
}

function renderPlan(open = true) {
  return render(
    <SubmitPlanReviewPopover
      openCommentCount={0}
      onSubmit={noop as any}
      submitting={false}
      agentWaiting={false}
      currentDecision="pending"
    />
  )
}

function renderMockup(
  overrides: Partial<React.ComponentProps<typeof SubmitPlanReviewPopover>> = {},
) {
  return render(
    <SubmitPlanReviewPopover
      kind="mockup"
      openCommentCount={0}
      onSubmit={noop as any}
      submitting={false}
      agentWaiting={false}
      currentDecision="pending"
      {...overrides}
    />
  )
}

function renderGitHub(open = true, comments: any[] = [], onSubmitted?: (result: any) => void) {
  return render(
    <Wrapper>
      <SubmitToGitHubPopover
        session={{ submittedAt: null } as any}
        comments={comments}
        onEditComment={noop as any}
        onDeleteComment={noop as any}
        onSubmitted={onSubmitted}
      />
    </Wrapper>
  )
}

beforeEach(() => {
  mockUiStateGet.mockReset()
  mockUiStateSet.mockReset()
  mockUiStateRemove.mockReset()
  mockUiStateGet.mockReturnValue(null)
  mockSubmitReview.mockReset()
  mockSubmitReset.mockReset()
  mockSubmitReview.mockResolvedValue({ ok: true, reviewId: 9, reviewUrl: 'https://github.test/review/9', authSource: 'gh' })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('SendReviewPopover', () => {
  it('renders verdict options', () => {
    renderSend()
    expect(screen.getByRole('radiogroup', { name: /verdict/i })).toBeInTheDocument()
  })

  it('renders resize handle', () => {
    renderSend()
    expect(screen.getByRole('separator', { name: /^resize submit panel$/i })).toBeInTheDocument()
  })

  it('renders left width resize handle', () => {
    renderSend()
    const handle = screen.getByRole('separator', { name: 'Resize submit panel width' })
    expect(handle).toBeInTheDocument()
    expect(handle).toHaveAttribute('aria-orientation', 'vertical')
  })

  it('renders corner bidirectional resize handle', () => {
    renderSend()
    expect(
      screen.getByRole('separator', { name: 'Resize submit panel width and height' }),
    ).toBeInTheDocument()
  })

  it('renders size presets', () => {
    renderSend()
    expect(screen.getByRole('group', { name: /panel size/i })).toBeInTheDocument()
    const buttons = screen.getAllByRole('radio', { name: /S|M|L|XL/ })
    expect(buttons).toHaveLength(4)
  })

  it('supports controlled mode: open=true renders the panel and Cancel reports close', async () => {
    const onOpenChange = vi.fn()
    renderSend(true, { open: true, onOpenChange })

    // The panel content is visible while controlled-open.
    expect(screen.getByRole('radiogroup', { name: /verdict/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^Send review$/ })).toBeInTheDocument()

    // The internal Cancel handler routes through onOpenChange so the App can
    // sync its own ⌘Enter state back to closed.
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onOpenChange).toHaveBeenCalledWith(false)
  })

  it('uses an in-app dialog before sending with unviewed files', async () => {
    const user = userEvent.setup()
    const onSend = vi.fn().mockResolvedValue(undefined)
    renderSend(true, {
      totalFileCount: 3,
      viewedFileCount: 1,
      requireViewAllBeforeSend: true,
      onSend,
    })

    await user.click(screen.getByRole('radio', { name: /Approve/ }))
    await user.click(screen.getByRole('button', { name: /^Send review$/ }))

    expect(
      await screen.findByRole('alertdialog', { name: 'Send with 2 unviewed files?' }),
    ).toBeInTheDocument()
    expect(onSend).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Send anyway' }))
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith('approved', '', 'standard', false),
    )
  })

  it('passes force=true only from the explicit secret-findings Send anyway button', async () => {
    const user = userEvent.setup()
    const secretErr = Object.assign(new Error('Secrets detected'), {
      kind: 'secrets',
      findings: [{ rule: 'aws-key', snippet: 'AKIA…', source: 'comment' }],
    })
    const onSend = vi.fn()
      .mockRejectedValueOnce(secretErr)
      .mockResolvedValueOnce(undefined)
    renderSend(true, {
      totalFileCount: 2,
      viewedFileCount: 0,
      requireViewAllBeforeSend: true,
      onSend,
    })

    await user.click(screen.getByRole('radio', { name: /Approve/ }))
    await user.click(screen.getByRole('button', { name: /^Send review$/ }))
    await user.click(screen.getByRole('button', { name: 'Send anyway' }))

    expect(await screen.findByText(/possible secret detected/i)).toBeInTheDocument()
    expect(onSend).toHaveBeenNthCalledWith(1, 'approved', '', 'standard', false)

    await user.click(screen.getByRole('button', { name: 'Send anyway' }))
    await waitFor(() =>
      expect(onSend).toHaveBeenNthCalledWith(2, 'approved', '', 'standard', true),
    )
  })

  it('keeps SendReviewItem open with inline error when onEditComment rejects and syncs draft when not editing', async () => {
    const user = userEvent.setup()
    const onEditComment = vi.fn().mockRejectedValue(new Error('edit failed'))
    const comment = {
      id: 'c1',
      filePath: 'src/a.ts',
      side: 'additions' as const,
      lineNumber: 3,
      lineContent: 'const a = 1',
      body: 'original body',
      status: 'open' as const,
      createdAt: 1,
      replies: [],
    }
    const { rerender } = renderSend(true, { comments: [comment], onEditComment })

    await user.click(screen.getByTitle('Edit comment'))
    const box = screen.getByDisplayValue('original body')
    await user.clear(box)
    await user.type(box, 'updated body')
    await user.click(screen.getByTitle('Save edit'))

    expect(await screen.findByRole('alert')).toHaveTextContent('edit failed')
    expect(screen.getByDisplayValue('updated body')).toBeInTheDocument()

    await user.click(screen.getByTitle('Cancel edit'))
    rerender(
      <SendReviewPopover
        comments={[{ ...comment, body: 'synced from server' }]}
        totalFileCount={0}
        viewedFileCount={0}
        requireViewAllBeforeSend={false}
        onEditComment={onEditComment}
        onDeleteComment={noop as any}
        onSend={noop as any}
        sending={false}
        agentWaiting={false}
      />,
    )
    await user.click(screen.getByTitle('Edit comment'))
    expect(screen.getByDisplayValue('synced from server')).toBeInTheDocument()
  })

  it('prevents double-submit on rapid Cmd+Enter shortcuts and clears persisted general draft on send', async () => {
    const user = userEvent.setup()
    let resolveSend!: () => void
    const onSend = vi.fn(() => new Promise<void>((resolve) => { resolveSend = resolve }))
    renderSend(true, { onSend })

    await user.click(screen.getByRole('radio', { name: /Approve/ }))
    const note = screen.getByLabelText('Overall review comment')
    await user.type(note, 'Looks solid overall')
    fireEvent.keyDown(note, { key: 'Enter', metaKey: true })
    fireEvent.keyDown(note, { key: 'Enter', metaKey: true })

    expect(onSend).toHaveBeenCalledTimes(1)
    expect(onSend).toHaveBeenCalledWith('approved', 'Looks solid overall', 'standard', false)
    resolveSend()
    await waitFor(() => expect(mockUiStateRemove).toHaveBeenCalled())
    expect(note).toHaveValue('')
  })

  it('stops Escape propagation when canceling inline item edit', async () => {
    const user = userEvent.setup()
    const comment = {
      id: 'c1',
      filePath: 'src/a.ts',
      side: 'additions' as const,
      lineNumber: 3,
      lineContent: 'const a = 1',
      body: 'original body',
      status: 'open' as const,
      createdAt: 1,
      replies: [],
    }
    renderSend(true, { comments: [comment] })
    await user.click(screen.getByTitle('Edit comment'))
    const box = screen.getByDisplayValue('original body')
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    const stopImmediate = vi.spyOn(event, 'stopImmediatePropagation')
    act(() => {
      box.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(stopImmediate).toHaveBeenCalled()
    expect(screen.getByText('original body')).toBeInTheDocument()
  })
})

describe('SubmitPlanReviewPopover', () => {
  it('renders verdict options', () => {
    renderPlan()
    expect(screen.getByRole('radiogroup', { name: /verdict/i })).toBeInTheDocument()
  })

  it('renders resize handle', () => {
    renderPlan()
    expect(screen.getByRole('separator', { name: /^resize submit panel$/i })).toBeInTheDocument()
  })

  it('renders left width resize handle', () => {
    renderPlan()
    const handle = screen.getByRole('separator', { name: 'Resize submit panel width' })
    expect(handle).toBeInTheDocument()
    expect(handle).toHaveAttribute('aria-orientation', 'vertical')
  })

  it('renders corner bidirectional resize handle', () => {
    renderPlan()
    expect(
      screen.getByRole('separator', { name: 'Resize submit panel width and height' }),
    ).toBeInTheDocument()
  })

  it('renders size presets', () => {
    renderPlan()
    expect(screen.getByRole('group', { name: /panel size/i })).toBeInTheDocument()
  })

  it('clicking preset calls setUiStateItem', async () => {
    renderPlan()
    const user = userEvent.setup()
    const buttons = screen.getAllByRole('radio', { name: /[SML]/ })
    await user.click(buttons[0]!)
    expect(mockUiStateSet).toHaveBeenCalledWith(SUBMIT_PANEL_SIZE_KEY, '340')
    expect(mockUiStateSet).toHaveBeenCalledWith(SUBMIT_PANEL_WIDTH_KEY, '420')
  })

  it('renders XL preset', () => {
    renderPlan()
    const buttons = screen.getAllByRole('radio', { name: /S|M|L|XL/ })
    expect(buttons).toHaveLength(4)
    expect(buttons[3]).toHaveAccessibleName(/XL/i)
  })

  it('clicking XL preset persists 760', async () => {
    renderPlan()
    const user = userEvent.setup()
    const buttons = screen.getAllByRole('radio', { name: /S|M|L|XL/ })
    await user.click(buttons[3])
    expect(mockUiStateSet).toHaveBeenCalledWith(SUBMIT_PANEL_SIZE_KEY, '760')
    expect(mockUiStateSet).toHaveBeenCalledWith(SUBMIT_PANEL_WIDTH_KEY, '640')
  })
})

describe('SubmitPlanReviewPopover mockup mode', () => {
  it('titles the panel “Submit mockup review”', () => {
    renderMockup()
    expect(screen.getByText('Submit mockup review')).toBeInTheDocument()
  })

  it('words the verdict descriptions with the mockup noun', () => {
    renderMockup()
    expect(
      screen.getByText('The mockup looks good — the agent should proceed.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('The agent should revise the mockup and resubmit it.'),
    ).toBeInTheDocument()
  })

  it('reports scoped vs total open counts when scopedOpenCount is provided', () => {
    renderMockup({ openCommentCount: 5, scopedOpenCount: 2 })
    expect(screen.getByText('2 open in view · 5 open total')).toBeInTheDocument()
  })

  it('falls back to the plural comment count without a scoped count', () => {
    renderMockup({ openCommentCount: 3 })
    expect(screen.getByText('3 open comments')).toBeInTheDocument()
  })

  it('omits the count entirely when there are no open comments', () => {
    renderMockup({ openCommentCount: 0, scopedOpenCount: 0 })
    expect(screen.queryByText(/open in view/)).not.toBeInTheDocument()
    expect(screen.queryByText(/open comments/)).not.toBeInTheDocument()
  })

  it('labels an already-decided mockup as an update', () => {
    renderMockup({ currentDecision: 'approved' })
    expect(screen.getByText('Update mockup review')).toBeInTheDocument()
  })
})

describe('SubmitToGitHubPopover', () => {
  it('renders verdict options', () => {
    renderGitHub()
    expect(screen.getByRole('radiogroup', { name: /verdict/i })).toBeInTheDocument()
  })

  it('renders resize handle', () => {
    renderGitHub()
    expect(screen.getByRole('separator', { name: /^resize submit panel$/i })).toBeInTheDocument()
  })

  it('renders left width resize handle', () => {
    renderGitHub()
    const handle = screen.getByRole('separator', { name: 'Resize submit panel width' })
    expect(handle).toBeInTheDocument()
    expect(handle).toHaveAttribute('aria-orientation', 'vertical')
  })

  it('renders corner bidirectional resize handle', () => {
    renderGitHub()
    expect(
      screen.getByRole('separator', { name: 'Resize submit panel width and height' }),
    ).toBeInTheDocument()
  })

  it('renders size presets', () => {
    renderGitHub()
    expect(screen.getByRole('group', { name: /panel size/i })).toBeInTheDocument()
  })

  it('uses submit-to-github-popover class', () => {
    renderGitHub()
    // The popover mock renders the Popup with className
    const popup = screen.getByTestId('popover-popup')
    expect(popup.className).toContain('submit-to-github-popover')
  })

  it('labels and renders the inline comments that will be published', () => {
    renderGitHub(true, [{
      id: 'c1',
      filePath: 'src/example.ts',
      side: 'additions',
      lineNumber: 12,
      lineContent: 'const answer = 42',
      body: 'Please explain this value.',
      status: 'open',
      createdAt: 1,
      replies: [],
    }])

    expect(screen.getByText('Inline comments to publish')).toBeInTheDocument()
    expect(screen.getByText('Please explain this value.')).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Comments to send' })).toBeInTheDocument()
  })

  it('emits a page-lifetime success event after submission', async () => {
    const onSubmitted = vi.fn()
    renderGitHub(true, [], onSubmitted)
    const user = userEvent.setup()
    await user.click(screen.getByRole('radio', { name: /^ApproveThe PR is good/i }))
    await user.click(screen.getByRole('button', { name: 'Submit review' }))
    expect(onSubmitted).toHaveBeenCalledWith(expect.objectContaining({ reviewId: 9, authSource: 'gh' }))
  })

  it('keeps draft and popover state when failedComments > 0 or dryRun is true', async () => {
    const user = userEvent.setup()
    const onSubmitted = vi.fn()
    mockSubmitReview.mockResolvedValueOnce({
      ok: true,
      reviewId: 11,
      authSource: 'gh',
      failedComments: 2,
    })
    renderGitHub(true, [], onSubmitted)
    await user.click(screen.getByRole('radio', { name: /^ApproveThe PR is good/i }))
    const note = screen.getByLabelText('Overall PR review comment')
    await user.type(note, 'Keep this draft')
    await user.click(screen.getByRole('button', { name: 'Submit review' }))

    expect(await screen.findByRole('alert')).toHaveTextContent('2 inline comments failed to publish')
    expect(note).toHaveValue('Keep this draft')
    expect(onSubmitted).toHaveBeenCalledTimes(1)

    mockSubmitReview.mockResolvedValueOnce({
      ok: true,
      authSource: 'gh',
      dryRun: true,
    })
    await user.click(screen.getByRole('button', { name: 'Submit review' }))
    await waitFor(() => expect(onSubmitted).toHaveBeenCalledTimes(2))
    expect(note).toHaveValue('Keep this draft')
  })

  it('flushes dirty review draft on pagehide with keepalive', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(
      <Wrapper>
        <SubmitToGitHubPopover
          open
          session={{ submittedAt: null } as any}
          comments={[]}
          onEditComment={noop as any}
          onDeleteComment={noop as any}
        />
      </Wrapper>,
    )
    await user.type(screen.getByLabelText('Overall PR review comment'), 'Saved before unload')

    window.dispatchEvent(new Event('pagehide'))
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/gh/pr-session/review-draft',
      expect.objectContaining({
        method: 'PUT',
        keepalive: true,
        body: JSON.stringify({ body: 'Saved before unload', decision: null }),
      }),
    )
    vi.unstubAllGlobals()
  })

  it('resets mutation state on edits, guards Cmd+Enter double-submit, and aborts pending draft PUT before submit', async () => {
    let aborted = false
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      init?.signal?.addEventListener('abort', () => { aborted = true })
      return new Promise(() => {})
    })
    vi.stubGlobal('fetch', fetchMock)
    let resolveSubmit!: (val: any) => void
    mockSubmitReview.mockImplementationOnce(() => new Promise((resolve) => { resolveSubmit = resolve }))

    render(
      <Wrapper>
        <SubmitToGitHubPopover
          open
          session={{ submittedAt: null } as any}
          comments={[]}
          onEditComment={noop as any}
          onDeleteComment={noop as any}
        />
      </Wrapper>,
    )
    await userEvent.click(screen.getByRole('radio', { name: /^ApproveThe PR is good/i }))
    expect(mockSubmitReset).toHaveBeenCalled()

    const note = screen.getByLabelText('Overall PR review comment')
    fireEvent.change(note, { target: { value: 'Draft in flight' } })
    await new Promise((r) => setTimeout(r, 450))
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fireEvent.keyDown(note, { key: 'Enter', metaKey: true })
    fireEvent.keyDown(note, { key: 'Enter', metaKey: true })
    expect(aborted).toBe(true)
    expect(mockSubmitReview).toHaveBeenCalledTimes(1)

    resolveSubmit({ ok: true, reviewId: 42, authSource: 'gh' })
    await waitFor(() => expect(note).toHaveValue(''))
  })

  it('surfaces rejected onDeleteComment errors in both SendReviewPanel and SubmitToGitHubPopover', async () => {
    const user = userEvent.setup()
    const comment = {
      id: 'del-1',
      filePath: 'src/a.ts',
      side: 'additions' as const,
      lineNumber: 3,
      lineContent: 'const a = 1',
      body: 'Delete me',
      status: 'open' as const,
      createdAt: 1,
      replies: [],
    }
    const failingDelete = vi.fn().mockRejectedValue(new Error('delete boom'))

    const sendRender = renderSend(true, {
      comments: [comment],
      onDeleteComment: failingDelete,
    })
    await user.click(screen.getByTitle('Remove from review'))
    expect(await screen.findByRole('alert')).toHaveTextContent('delete boom')
    sendRender.unmount()

    render(
      <Wrapper>
        <SubmitToGitHubPopover
          open
          session={{ submittedAt: null } as any}
          comments={[comment]}
          onEditComment={noop as any}
          onDeleteComment={failingDelete}
        />
      </Wrapper>,
    )
    await user.click(screen.getByTitle('Remove from review'))
    expect(await screen.findByRole('alert')).toHaveTextContent('delete boom')
    expect(failingDelete).toHaveBeenCalledTimes(2)
  })
})
