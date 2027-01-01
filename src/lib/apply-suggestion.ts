/**
 * Pure helpers for applying ```suggestion fences from review comments to
 * on-disk file contents. Extracted from the server route so the multi-line
 * splice logic is unit-testable.
 */

export interface ApplySuggestionInput {
  /** Full UTF-8 file content as currently on disk. */
  content: string
  /** 1-based end line of the comment range (inclusive). */
  lineNumber: number
  /** 1-based start line when the comment spans a range. */
  startLineNumber?: number
  /** Raw comment body containing a ```suggestion fence. */
  body: string
  /** Only additions-side comments are supported. */
  side: 'deletions' | 'additions'
}

export type ApplySuggestionResult =
  | { ok: true; content: string; replacedLines: number }
  | { ok: false; error: string }

/**
 * Extract the first ```suggestion ... ``` fence body from a comment.
 * Returns null when no fence is present.
 */
export function extractSuggestionBlock(body: string): string | null {
  const match = body.match(/```suggestion\r?\n([\s\S]*?)```/)
  if (!match) return null
  return match[1]
}

function splitContentLines(content: string): {
  lines: string[]
  eol: '\r\n' | '\n'
  hasTrailingNewline: boolean
} {
  if (content === '') {
    return { lines: [], eol: '\n', hasTrailingNewline: false }
  }
  const eol: '\r\n' | '\n' = content.includes('\r\n') ? '\r\n' : '\n'
  const hasTrailingNewline = content.endsWith('\n') || content.endsWith('\r\n')
  const raw = content.split(/\r?\n/)
  const lines = hasTrailingNewline ? raw.slice(0, -1) : raw
  return { lines, eol, hasTrailingNewline }
}

function resolveRange(
  lineNumber: number,
  startLineNumber: number | undefined,
  lineCount: number,
): { start: number; end: number } | null {
  const end = lineNumber
  const start =
    startLineNumber && startLineNumber > 0 && startLineNumber < end
      ? startLineNumber
      : end
  if (start < 1 || end < 1 || end > lineCount) return null
  return { start, end }
}

/**
 * Extract the 1-based inclusive target line span from file content using the
 * same line-splitting rules as {@link applySuggestionToContent}. Returns null
 * when the range is out of bounds.
 */
export function extractTargetLines(
  content: string,
  lineNumber: number,
  startLineNumber?: number,
): string | null {
  const { lines, eol } = splitContentLines(content)
  const range = resolveRange(lineNumber, startLineNumber, lines.length)
  if (!range) return null
  return lines.slice(range.start - 1, range.end).join(eol)
}

/**
 * Apply a suggestion fence to file content.
 *
 * - Single-line comments replace one line.
 * - Multi-line comments (startLineNumber..lineNumber) replace that span with
 *   the suggestion lines (which may be shorter or longer than the span).
 * - Suggestion content is split on any common newline style.
 */
export function applySuggestionToContent(input: ApplySuggestionInput): ApplySuggestionResult {
  if (input.side !== 'additions') {
    return { ok: false, error: 'Suggestions can only be applied to added or modified lines' }
  }

  const suggestion = extractSuggestionBlock(input.body)
  if (suggestion === null) {
    return { ok: false, error: 'No suggestion block found in comment body' }
  }

  const { lines, eol, hasTrailingNewline } = splitContentLines(input.content)
  const range = resolveRange(input.lineNumber, input.startLineNumber, lines.length)
  if (!range) {
    return { ok: false, error: 'Comment line number out of range' }
  }

  const startIdx = range.start - 1
  const deleteCount = range.end - range.start + 1
  // Empty suggestion deletes the targeted lines without inserting a blank line.
  // Otherwise drop a single trailing empty segment from a fence-closing newline.
  let suggestionLines: string[]
  if (suggestion === '') {
    suggestionLines = []
  } else {
    suggestionLines = suggestion.split(/\r?\n/)
    if (suggestionLines.length > 1 && suggestionLines[suggestionLines.length - 1] === '') {
      suggestionLines = suggestionLines.slice(0, -1)
    }
  }

  const next = [...lines]
  next.splice(startIdx, deleteCount, ...suggestionLines)
  const joined =
    next.length === 0 ? '' : next.join(eol) + (hasTrailingNewline ? eol : '')
  return { ok: true, content: joined, replacedLines: deleteCount }
}
