// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PrConversationTimeline } from '../PrConversationTimeline'

function makeItems(start: number, count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `item-${start + idx + 1}`,
    kind: 'issue-comment' as const,
    createdAt: '2026-01-01T00:00:00.000Z',
    author: 'octocat',
    body: `Item ${start + idx + 1}`,
  }))
}

describe('PrConversationTimeline', () => {
  it('renders the PR description as a conversation item', () => {
    render(
      <PrConversationTimeline
        items={[
          {
            id: 'pr-description',
            kind: 'pr-description',
            createdAt: '2026-01-01T00:00:00.000Z',
            author: 'octocat',
            body: 'Fixes the widget race.',
          },
        ]}
        total={1}
        cursor={0}
      />,
    )
    expect(screen.getByText('Description')).toBeInTheDocument()
    expect(screen.getByText('Fixes the widget race.')).toBeInTheDocument()
  })

  it('renders nothing when the timeline is empty', () => {
    const { container } = render(
      <PrConversationTimeline items={[]} total={0} cursor={0} />,
    )
    expect(container).toBeEmptyDOMElement()
  })

  it('steps from item 20 to item 21 and back to item 20 using explicit pageSize', () => {
    const onPage = vi.fn()
    const pageSize = 20
    const total = 45
    const { rerender } = render(
      <PrConversationTimeline
        items={makeItems(0, 20)}
        total={total}
        cursor={0}
        pageSize={pageSize}
        onPage={onPage}
      />,
    )

    const next = screen.getByRole('button', { name: 'Older conversation item' })
    for (let i = 0; i < 19; i++) fireEvent.click(next)
    expect(screen.getByText('20 / 45')).toBeInTheDocument()

    fireEvent.click(next)
    expect(onPage).toHaveBeenCalledWith(20)
    rerender(
      <PrConversationTimeline
        items={makeItems(20, 20)}
        total={total}
        cursor={20}
        pageSize={pageSize}
        onPage={onPage}
      />,
    )
    expect(screen.getByText('21 / 45')).toBeInTheDocument()
    expect(screen.getByText('Item 21')).toBeInTheDocument()

    // Stepping backward from a partial final page uses pageSize (not items.length).
    rerender(
      <PrConversationTimeline
        items={makeItems(40, 5)}
        total={total}
        cursor={40}
        pageSize={pageSize}
        onPage={onPage}
      />,
    )
    const prev = screen.getByRole('button', { name: 'Newer conversation item' })
    fireEvent.click(prev)
    expect(onPage).toHaveBeenLastCalledWith(20)
    rerender(
      <PrConversationTimeline
        items={makeItems(20, 20)}
        total={total}
        cursor={20}
        pageSize={pageSize}
        onPage={onPage}
      />,
    )
    expect(screen.getByText('40 / 45')).toBeInTheDocument()
    expect(screen.getByText('Item 40')).toBeInTheDocument()
  })
})
