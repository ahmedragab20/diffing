import { parseGitDiffHeaderPaths } from './git-path.js'
import type { ReviewComment } from './types.js'

/**
 * Badge-only outdated detection: a comment is outdated when its captured
 * line snapshot no longer appears in the current file text (or unified patch
 * for that file). No auto-remap — just a flag for the UI.
 */

export type FileContentSides = {
  additions?: string
  deletions?: string
}

/** Strip leading +/- / space markers from a diff-style line snapshot. */
export function stripDiffMarkers(lineContent: string): string {
  return lineContent
    .split('\n')
    .map((l) => l.replace(/^[+\- ]/, ''))
    .join('\n')
    .trimEnd()
}

/**
 * Build a per-file haystack for a given diff side from a whole-repo unified
 * patch, accumulating ALL sections matching `filePath` (e.g. staged + unstaged):
 *   - for `additions`: keep `+` and ` ` lines with marker stripped, drop `-`;
 *   - for `deletions`: keep `-` and ` ` lines with marker stripped, drop `+`.
 *
 * Returns `undefined` when the file is not in the patch and `''` for binary files.
 */
export function fileSideContentFromPatch(
  patch: string,
  filePath: string,
  side: 'additions' | 'deletions',
): string | undefined {
  if (!patch || !filePath) return undefined
  const lines = patch.replace(/\r\n/g, '\n').split('\n')
  const sections: string[] = []

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const parsed = parseGitDiffHeaderPaths(line)
    if (!parsed) {
      i++
      continue
    }
    const [oldPath, newPath] = parsed
    const matches =
      newPath === filePath || (side === 'deletions' && oldPath === filePath)

    let endIdx = lines.length
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].startsWith('diff --git ')) {
        endIdx = j
        break
      }
    }

    if (matches) {
      const out: string[] = []
      for (let j = i; j < endIdx; j++) {
        const sline = lines[j]
        // Skip file-meta headers and hunk headers.
        if (
          sline.startsWith('diff --git ') ||
          sline.startsWith('index ') ||
          sline.startsWith('--- ') ||
          sline.startsWith('+++ ') ||
          sline.startsWith('new file mode') ||
          sline.startsWith('deleted file mode') ||
          sline.startsWith('old mode') ||
          sline.startsWith('new mode') ||
          sline.startsWith('similarity index') ||
          sline.startsWith('rename from') ||
          sline.startsWith('rename to') ||
          sline.startsWith('copy from') ||
          sline.startsWith('copy to') ||
          sline.startsWith('diffing-content-sha256 ') ||
          sline.startsWith('Binary files') ||
          sline.startsWith('GIT binary patch') ||
          sline.startsWith('@@')
        ) {
          continue
        }
        // "No newline" reflector line — drop.
        if (sline.startsWith('\\ No newline')) continue
        if (sline === '') {
          // Blank line inside a patch is real content (context with empty body).
          out.push('')
          continue
        }
        const ch = sline[0]
        if (ch === '+') {
          if (side === 'additions') out.push(sline.slice(1))
        } else if (ch === '-') {
          if (side === 'deletions') out.push(sline.slice(1))
        } else if (ch === ' ') {
          out.push(sline.slice(1))
        } else {
          // Any other content line (rare): keep verbatim.
          out.push(sline)
        }
      }
      sections.push(out.join('\n'))
    }

    i = endIdx
  }

  return sections.length === 0 ? undefined : sections.join('\n')
}

/**
 * Build a per-file additions-side haystack from a whole-repo unified patch by
 * slicing every matching section for `filePath` and reconstructing its current
 * content (context + `+` lines, markers stripped).
 *
 * Returns `undefined` when the file is not in the patch (caller leaves the
 * comment's `outdated` flag untouched) and `''` for binary / deleted files.
 */
export function fileContentFromPatch(
  patch: string,
  filePath: string,
): string | undefined {
  return fileSideContentFromPatch(patch, filePath, 'additions')
}

/**
 * Return true when the comment's anchored code is no longer present in
 * `haystack` (file content or file-specific patch chunk).
 *
 * File-level comments (`lineNumber === 0`) and empty snapshots are never outdated.
 */
export function isCommentOutdated(comment: ReviewComment, haystack: string | null | undefined): boolean {
  if (comment.lineNumber === 0) return false
  const raw = (comment.lineContent ?? '').replace(/\r\n/g, '\n').trimEnd()
  if (!raw) return false
  if (haystack == null || haystack === '') return false
  // Normalize both sides to LF so CRLF files don't false-positive.
  const hay = haystack.replace(/\r\n/g, '\n')
  if (hay.includes(raw)) return false
  const nonEmptyLines = raw.split('\n').filter((l) => l.length > 0)
  if (nonEmptyLines.length > 0 && nonEmptyLines.every((l) => /^[+\- ]/.test(l))) {
    const stripped = stripDiffMarkers(comment.lineContent ?? '').replace(/\r\n/g, '\n')
    if (!stripped) return false
    return !hay.includes(stripped)
  }
  return true
}

/**
 * Annotate a list of comments with `outdated` using a map of filePath → content
 * (or per-side `{ additions, deletions }`). Comments whose files or sides are
 * missing from the map are left unchanged.
 */
export function markOutdatedComments(
  comments: ReviewComment[],
  fileContents: Map<string, string | FileContentSides>,
): ReviewComment[] {
  return comments.map((c) => {
    const entry = fileContents.get(c.filePath)
    if (entry === undefined) return c
    const content = typeof entry === 'string' ? entry : entry[c.side]
    if (content === undefined) return c
    const outdated = isCommentOutdated(c, content)
    if (c.outdated === outdated) return c
    return { ...c, outdated }
  })
}
