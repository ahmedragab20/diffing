// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

vi.mock('../../hooks/useHaptics', () => ({
  useFeedback: () => ({ haptic: vi.fn(), sound: vi.fn() }),
}))

const { mockSettings } = vi.hoisted(() => ({
  mockSettings: { savedReplies: [] as Array<{ id: string; title: string; body: string }> },
}))
const { mockUpdateSettings } = vi.hoisted(() => ({ mockUpdateSettings: vi.fn() }))
vi.mock('../../hooks/useSettings', () => ({
  useSettings: () => ({ settings: mockSettings, updateSettings: mockUpdateSettings }),
}))

const { mockSetDraft, mockClearDraft } = vi.hoisted(() => ({
  mockSetDraft: vi.fn(),
  mockClearDraft: vi.fn(),
}))
vi.mock('../../drafts', () => ({
  getDraft: () => null,
  setDraft: mockSetDraft,
  clearDraft: mockClearDraft,
}))

vi.mock('../Markdown', () => ({
  Markdown: ({ content }: { content: string }) => <div data-testid="md">{content}</div>,
}))

vi.mock('../../ai/AiContext', () => ({
  useOptionalAi: () => ({ run: vi.fn(), selectedModel: 'codex/test' }),
}))

import { CommentForm } from '../CommentForm'

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })

beforeEach(() => {
  mockSettings.savedReplies = []
  mockSetDraft.mockReset()
  mockClearDraft.mockReset()
  mockUpdateSettings.mockReset()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ items: [{ path: 'src/foo.ts' }] }),
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  queryClient.clear()
})

describe('CommentForm — @-mention dropdown offset parent', () => {
  const renderForm = (onSubmit: (body: string) => void | Promise<unknown>) =>
    render(
      <QueryClientProvider client={queryClient}>
        <CommentForm showSeverity={false} onSubmit={onSubmit} onCancel={vi.fn()} />
      </QueryClientProvider>,
    )

  it('submits only once while a Cmd+Enter submission is pending', async () => {
    const user = userEvent.setup()
    let resolve!: () => void
    const onSubmit = vi.fn(() => new Promise<void>((done) => { resolve = done }))
    renderForm(onSubmit)
    const textarea = screen.getByLabelText('Comment body')
    await user.type(textarea, 'draft')
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    expect(onSubmit).toHaveBeenCalledTimes(1)
    resolve()

    await screen.findByRole('button', { name: 'Comment' })
  })

  it('shows rejected submission errors and keeps the draft', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn().mockRejectedValue(new Error('save failed'))
    renderForm(onSubmit)
    const textarea = screen.getByLabelText('Comment body')
    await user.type(textarea, 'keep this')
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
    expect(await screen.findByRole('alert')).toHaveTextContent('save failed')
    expect(textarea).toHaveValue('keep this')
  })

  it('does not submit on plain Enter', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const textarea = screen.getByLabelText('Comment body')
    await user.type(textarea, 'line')
    fireEvent.keyDown(textarea, { key: 'Enter' })
    expect(onSubmit).not.toHaveBeenCalled()
    expect(textarea).toHaveValue('line')
  })

  it('does not submit Cmd+Enter during IME composition', async () => {
    const user = userEvent.setup()
    const onSubmit = vi.fn()
    renderForm(onSubmit)
    const textarea = screen.getByLabelText('Comment body')
    await user.type(textarea, '日本語')
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true, isComposing: true, keyCode: 229 })
    expect(onSubmit).not.toHaveBeenCalled()
  })
	it('adds the exact selected diff range to Ask without submitting a comment', async () => {
		const onAddToAsk = vi.fn()
		const onSubmit = vi.fn()
		render(
			<QueryClientProvider client={queryClient}>
				<CommentForm
					lineContent={'one\ntwo\nthree'}
					showSeverity={false}
					aiSurface="diff"
					aiContext={{ kind: 'selection', filePath: 'src/device.ts', side: 'additions', startLine: 14, endLine: 16, selectedText: 'one\ntwo\nthree' }}
					onAddToAsk={onAddToAsk}
					onSubmit={onSubmit}
					onCancel={vi.fn()}
				/>
			</QueryClientProvider>,
		)
		await userEvent.click(screen.getByRole('button', { name: /Add to Ask/i }))
		expect(onAddToAsk).toHaveBeenCalledWith({ filePath: 'src/device.ts', side: 'additions', startLine: 14, endLine: 16, selectedText: 'one\ntwo\nthree' })
		expect(onSubmit).not.toHaveBeenCalled()
	})
  it('portals the @-mention dropdown to document.body outside .comment-form-editor with listbox ARIA wiring', async () => {
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={queryClient}>
        <CommentForm
          lineContent="const x = 1"
          showSeverity={false}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    )

    const editor = document.querySelector('.comment-form-editor') as HTMLElement
    expect(editor).not.toBeNull()

    // Type "@a" to open the file-mention dropdown.
    const textarea = screen.getByLabelText('Comment body') as HTMLTextAreaElement
    await user.type(textarea, '@a')

    // Dropdown renders portaled to document.body so overflow: hidden cannot clip it.
    const dropdown = (await screen
      .findByRole('listbox', { name: 'File suggestions' })
      .then((lb) => lb.closest('.mention-dropdown') as HTMLElement))!
    expect(dropdown).not.toBeNull()
    expect(dropdown.parentElement).toBe(document.body)
    expect(editor.contains(dropdown)).toBe(false)
    expect(dropdown.style.position).toBe('fixed')
    expect(dropdown.querySelectorAll('[role="option"]').length).toBeGreaterThan(0)
    expect(textarea).toHaveAttribute('aria-controls', dropdown.id)
    expect(textarea).toHaveAttribute('aria-expanded', 'true')
    expect(textarea).toHaveAttribute('aria-activedescendant', `${dropdown.id}-option-0`)
  })

  it('stops Escape propagation when closing the @-mention dropdown without canceling the form', async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    const parentKeyDown = vi.fn()
    render(
      <div onKeyDown={parentKeyDown}>
        <QueryClientProvider client={queryClient}>
          <CommentForm showSeverity={false} onSubmit={vi.fn()} onCancel={onCancel} />
        </QueryClientProvider>
      </div>,
    )

    const textarea = screen.getByLabelText('Comment body')
    await user.type(textarea, '@a')
    await screen.findByRole('listbox', { name: 'File suggestions' })

    parentKeyDown.mockClear()
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    const stopImmediate = vi.spyOn(event, 'stopImmediatePropagation')
    textarea.dispatchEvent(event)

    expect(event.defaultPrevented).toBe(true)
    expect(stopImmediate).toHaveBeenCalled()
    expect(parentKeyDown).not.toHaveBeenCalled()
    expect(onCancel).not.toHaveBeenCalled()
  })

  it('renders Saved replies inside a portaled popover and closes it on Escape without canceling', async () => {
    mockSettings.savedReplies = [{ id: 'r1', title: 'Ask for test', body: 'Please add a test.' }]
    const user = userEvent.setup()
    const onCancel = vi.fn()
    render(
      <QueryClientProvider client={queryClient}>
        <CommentForm showSeverity={false} onSubmit={vi.fn()} onCancel={onCancel} />
      </QueryClientProvider>,
    )

    const form = screen.getByRole('form', { name: 'Comment form' })
    await user.click(screen.getByRole('button', { name: 'Saved replies' }))
    const list = await screen.findByRole('listbox', { name: 'Saved replies' })
    expect(form.contains(list)).toBe(false)

    fireEvent.keyDown(list, { key: 'Escape' })
    expect(onCancel).not.toHaveBeenCalled()
    expect(screen.queryByRole('listbox', { name: 'Saved replies' })).not.toBeInTheDocument()
  })

  it('uses the design-system input dialog when saving a reply template', async () => {
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={queryClient}>
        <CommentForm showSeverity={false} onSubmit={vi.fn()} onCancel={vi.fn()} />
      </QueryClientProvider>,
    )

    await user.type(screen.getByLabelText('Comment body'), 'Please add regression coverage')
    await user.click(screen.getByRole('button', { name: 'Save template' }))

    const dialog = await screen.findByRole('dialog', { name: 'Save reply template' })
    expect(dialog).toBeInTheDocument()
    const title = within(dialog).getByRole('textbox', { name: 'Template name' })
    await user.clear(title)
    await user.type(title, 'Regression coverage')
    await user.click(within(dialog).getByRole('button', { name: 'Save template' }))

    expect(mockUpdateSettings).toHaveBeenCalledWith({
      savedReplies: [
        expect.objectContaining({
          title: 'Regression coverage',
          body: 'Please add regression coverage',
        }),
      ],
    })
  })

  it('strips exactly one trailing newline and normalizes CRLF in insertSuggestion', async () => {
    const user = userEvent.setup()
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <CommentForm
          lineContent={'  - item\n'}
          showSeverity={false}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    )

    await user.click(screen.getByRole('button', { name: 'Suggest change' }))
    expect(screen.getByLabelText('Comment body')).toHaveValue(
      '```suggestion\n  - item\n```\n',
    )

    await user.clear(screen.getByLabelText('Comment body'))
    rerender(
      <QueryClientProvider client={queryClient}>
        <CommentForm
          lineContent={'line 1\r\nline 2\r\n'}
          showSeverity={false}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    )
    await user.click(screen.getByRole('button', { name: 'Suggest change' }))
    expect(screen.getByLabelText('Comment body')).toHaveValue(
      '```suggestion\nline 1\nline 2\n```\n',
    )
  })

  it('preserves exact leading indentation and +/- characters in insertSuggestion', async () => {
    const user = userEvent.setup()
    render(
      <QueryClientProvider client={queryClient}>
        <CommentForm
          lineContent={'  +value\n-flag\n\tindented'}
          showSeverity={false}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />
      </QueryClientProvider>,
    )

    await user.click(screen.getByRole('button', { name: 'Suggest change' }))
    expect(screen.getByLabelText('Comment body')).toHaveValue(
      '```suggestion\n  +value\n-flag\n\tindented\n```\n',
    )
  })

  it('does not write untouched initialBody to draft storage and clears draft on Cancel and Escape', async () => {
    const user = userEvent.setup()
    const onCancel = vi.fn()
    render(
      <QueryClientProvider client={queryClient}>
        <CommentForm
          draftKey="edit:c1"
          initialBody="existing text"
          showSeverity={false}
          onSubmit={vi.fn()}
          onCancel={onCancel}
        />
      </QueryClientProvider>,
    )

    expect(mockSetDraft).not.toHaveBeenCalled()
    const textarea = screen.getByLabelText('Comment body')
    await user.type(textarea, '!')
    expect(mockSetDraft).toHaveBeenCalledWith('existing text!', 'edit:c1')

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(mockClearDraft).toHaveBeenCalledWith('edit:c1')
    expect(onCancel).toHaveBeenCalledTimes(1)

    mockClearDraft.mockReset()
    fireEvent.keyDown(textarea, { key: 'Escape' })
    expect(mockClearDraft).toHaveBeenCalledWith('edit:c1')
    expect(onCancel).toHaveBeenCalledTimes(2)
  })
})
