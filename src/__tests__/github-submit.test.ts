// @vitest-environment node
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  execWithInput,
  expandMultiLineComments,
  fetchExistingCommentsViaGh,
  fetchExistingCommentsViaGhDetailed,
  fetchExistingReviewsViaGh,
  fetchPrChecks,
  formatGithubErrors,
  isAmbiguousSubmitError,
  replyToPrComment,
  setPrReviewThreadResolved,
  submitReview,
} from '../lib/github.js'
import {
  addCommentsToPendingReviewViaGraphql,
  applyPrSuggestionViaGh,
  fetchPrConversationViaGh,
  fetchPrTimelineEventsDetailedViaGh,
  fetchRefShaViaGh,
} from '../lib/github-pr-actions.js'

describe('GitHub CLI submission transport', () => {
  it('writes the JSON payload to stdin and closes the stream', async () => {
    const script = [
      "let body = ''",
      "process.stdin.setEncoding('utf8')",
      "process.stdin.on('data', (chunk) => { body += chunk })",
      "process.stdin.on('end', () => process.stdout.write(body.toUpperCase()))",
    ].join(';')

    const result = await execWithInput(process.execPath, ['-e', script], '{"ok":true}', 2_000)
    expect(result.stdout).toBe('{"OK":TRUE}')
  })

  it('terminates commands that do not complete', async () => {
    const script = "process.stdin.resume(); setInterval(() => {}, 1000)"
    await expect(
      execWithInput(process.execPath, ['-e', script], '{}', 75),
    ).rejects.toThrow(/timed out/i)
  })

  it('delivers an existing-thread reply through gh stdin and maps the created reply', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-reply-'))
    const ghPath = join(binDir, 'gh')
    const originalPath = process.env.PATH
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "let body = ''",
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('data', (chunk) => { body += chunk })",
        "process.stdin.on('end', () => {",
        '  const request = JSON.parse(body)',
        '  process.stdout.write(JSON.stringify({',
        '    id: 77, body: request.body,',
        "    user: { login: 'reviewer', avatar_url: 'https://example.test/avatar.png' },",
        "    created_at: '2026-07-18T10:00:00.000Z',",
        "    updated_at: '2026-07-18T10:00:00.000Z'",
        '  }))',
        '})',
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`

    try {
      const result = await replyToPrComment({
        resolved: { owner: 'acme', repo: 'widget', pullNumber: 42, ref: '42' },
        inReplyTo: 11,
        body: 'Thanks for the context.',
      })

      expect(result.ok).toBe(true)
      expect(result.reply).toMatchObject({
        id: 77,
        author: { login: 'reviewer' },
        body: 'Thanks for the context.',
        createdAt: '2026-07-18T10:00:00.000Z',
      })
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('hydrates and mutates GitHub review-thread resolution state through GraphQL', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-thread-'))
    const ghPath = join(binDir, 'gh')
    const originalPath = process.env.PATH
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "const args = process.argv.slice(2).join(' ')",
        "if (args.includes('/reviews')) { process.stdout.write(JSON.stringify([{ id: 501, state: 'APPROVED', body: 'Approved again buddy@', submitted_at: '2026-07-18T20:00:00.000Z', html_url: 'https://github.test/review/501', commit_id: 'abc123', user: { login: 'reviewer', avatar_url: 'https://example.test/avatar.png' } }])); process.exit(0) }",
        "if (args.includes('?per_page=100')) {",
        "  process.stdout.write(JSON.stringify([{ id: 101, body: 'Feedback', path: 'src/x.ts', start_line: 11, start_side: 'RIGHT', line: 12, side: 'RIGHT', created_at: '2026-07-18T10:00:00.000Z', updated_at: '2026-07-18T10:00:00.000Z', user: { login: 'reviewer' } }]))",
        '  process.exit(0)',
        '}',
        "let body = ''",
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('data', (chunk) => { body += chunk })",
        "process.stdin.on('end', () => {",
        '  const request = JSON.parse(body)',
        "  if (request.query.includes('query ReviewThreads')) {",
        "    process.stdout.write(JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { nodes: [{ id: 'PRRT_thread', isResolved: true, viewerCanResolve: false, viewerCanUnresolve: true, comments: { nodes: [{ databaseId: 101, viewerDidAuthor: true }] } }], pageInfo: { hasNextPage: false, endCursor: null } } } } } }))",
        "  } else if (request.query.includes('resolveReviewThread') && request.variables.threadId === 'PRRT_thread') {",
        "    process.stdout.write(JSON.stringify({ data: { resolveReviewThread: { thread: { id: 'PRRT_thread', isResolved: true } } } }))",
        '  } else {',
        "    process.stdout.write(JSON.stringify({ errors: [{ message: 'unexpected GraphQL request' }] }))",
        '  }',
        '})',
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`

    try {
      const resolved = { owner: 'acme', repo: 'widget', pullNumber: 42, ref: '42' }
      const reviews = await fetchExistingReviewsViaGh(resolved)
      expect(reviews).toMatchObject([{
        id: 501,
        state: 'APPROVED',
        body: 'Approved again buddy@',
        author: { login: 'reviewer' },
        htmlUrl: 'https://github.test/review/501',
      }])
      const comments = await fetchExistingCommentsViaGh(resolved)
      expect(comments).toHaveLength(1)
      expect(comments[0]).toMatchObject({
        id: 101,
        startLine: 11,
        startSide: 'RIGHT',
        threadId: 'PRRT_thread',
        isResolved: true,
        viewerCanUnresolve: true,
        viewerDidAuthor: true,
      })
      await expect(setPrReviewThreadResolved({ threadId: 'PRRT_thread', resolved: true })).resolves.toEqual({ ok: true })
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('attaches pending review comments via GraphQL with exact partial-failure tracking and never calls REST comments endpoint', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-pending-gql-'))
    const ghPath = join(binDir, 'gh')
    const logPath = join(binDir, 'calls.log')
    const originalPath = process.env.PATH
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "const fs = require('node:fs')",
        `const logPath = ${JSON.stringify(logPath)}`,
        'const args = process.argv.slice(2)',
        "fs.appendFileSync(logPath, JSON.stringify(args) + '\\n')",
        "if (args[0] === '--version') { process.stdout.write('gh version 2.40.0\\n'); process.exit(0) }",
        "if (args[0] === 'auth' && args[1] === 'status') { process.stderr.write('Logged in to github.com account octocat\\n'); process.exit(0) }",
        "const joined = args.join(' ')",
        "if (joined.includes('/reviews/77') && args.includes('GET')) {",
        "  process.stdout.write(JSON.stringify({ id: 77, node_id: 'PRR_node_77' })); process.exit(0)",
        '}',
        "if (joined.includes('/reviews/77/comments')) { process.stderr.write('FORBIDDEN REST ENDPOINT'); process.exit(9) }",
        "let body = ''",
        "process.stdin.setEncoding('utf8')",
        "process.stdin.on('data', (c) => { body += c })",
        "process.stdin.on('end', () => {",
        '  const req = JSON.parse(body)',
        "  if (joined.includes('PUT') || args.includes('PUT')) { process.stdout.write(JSON.stringify({ id: 77, html_url: 'https://github.test/r/77' })); process.exit(0) }",
        "  if (req.variables && req.variables.path === 'bad.ts') {",
        "    process.stdout.write(JSON.stringify({ errors: [{ message: 'line must be part of the diff' }] })); process.exit(0)",
        '  }',
        "  process.stdout.write(JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: 'PRRT_new' } } } }))",
        '})',
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`
    try {
      const resolved = { owner: 'acme', repo: 'widget', pullNumber: 42, ref: '42' }
      const result = await addCommentsToPendingReviewViaGraphql(resolved, 77, undefined, [
        { path: 'good.ts', body: 'ok', line: 5, side: 'RIGHT' },
        { path: 'bad.ts', body: 'bad', line: 99, side: 'RIGHT' },
      ])
      expect(result.ok).toBe(false)
      expect(result.attached).toBe(1)
      expect(result.failed).toBe(1)
      expect(result.attachedIndexes).toEqual([0])
      expect(result.failedIndexes).toEqual([1])
      expect(result.failedErrors[0]?.error).toContain('line must be part of the diff')

      const submitResult = await submitReview({
        resolved,
        pendingReviewId: 77,
        decision: 'draft',
        body: 'Draft body',
        comments: [
          { id: 'c1', filePath: 'good.ts', side: 'additions', lineNumber: 5, lineContent: '', body: 'ok', status: 'open', createdAt: 1, replies: [] },
          { id: 'c2', filePath: 'bad.ts', side: 'additions', lineNumber: 99, lineContent: '', body: 'bad', status: 'open', createdAt: 2, replies: [] },
        ],
      })
      expect(submitResult.ok).toBe(false)
      expect(submitResult.submittedCommentIds).toEqual(['c1'])
      expect(submitResult.failedCommentIds).toEqual(['c2'])
      expect(submitResult.failedComments).toBe(1)

      const { readFile } = await import('node:fs/promises')
      const log = await readFile(logPath, 'utf8')
      expect(log).not.toContain('/reviews/77/comments')
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('supports token auth for pending review GraphQL attachment without invoking gh', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ id: 88, node_id: 'PRR_tok' }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ data: { addPullRequestReviewThread: { thread: { id: 'PRRT_tok' } } } }),
          { status: 200 },
        ),
      )
    vi.stubGlobal('fetch', fetchMock)
    try {
      const result = await addCommentsToPendingReviewViaGraphql(
        { owner: 'acme', repo: 'widget', pullNumber: 1, ref: '1', host: 'ghe.example.com' },
        88,
        undefined,
        [{ path: 'a.ts', body: 'hi', line: 3, start_line: 1, side: 'RIGHT', start_side: 'RIGHT' }],
        { authSource: 'token', token: 'tok' },
      )
      expect(result.ok).toBe(true)
      expect(fetchMock).toHaveBeenNthCalledWith(
        1,
        'https://ghe.example.com/api/v3/repos/acme/widget/pulls/1/reviews/88',
        expect.anything(),
      )
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        'https://ghe.example.com/api/graphql',
        expect.anything(),
      )
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('formats string and object errors and detects ambiguous submit failures', () => {
    expect(
      formatGithubErrors([
        'Pull request review thread line must be part of the diff',
        { message: 'Second error' },
      ]),
    ).toBe('Pull request review thread line must be part of the diff; Second error')
    expect(isAmbiguousSubmitError(Object.assign(new Error('boom'), { name: 'TimeoutError' }))).toBe(true)
    expect(isAmbiguousSubmitError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(true)
    expect(isAmbiguousSubmitError(new Error('HTTP 422: Validation Failed'))).toBe(false)
  })

  it('groups reply-to-reply chains, promotes orphans, handles cycles, and flags GraphQL errors', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-groups-'))
    const ghPath = join(binDir, 'gh')
    const originalPath = process.env.PATH
    const comments = [
      { id: 1, body: 'root', path: 'a.ts', line: 10, original_line: 8, original_start_line: 6, side: 'RIGHT', created_at: 't1', updated_at: 't1' },
      { id: 2, in_reply_to_id: 1, body: 'reply1', path: 'a.ts', line: 10, side: 'RIGHT', created_at: 't2', updated_at: 't2' },
      { id: 3, in_reply_to_id: 2, body: 'reply-to-reply', path: 'a.ts', line: 10, side: 'RIGHT', created_at: 't3', updated_at: 't3' },
      { id: 4, in_reply_to_id: 9999, body: 'orphan-root', path: 'b.ts', line: 2, side: 'RIGHT', created_at: 't4', updated_at: 't4' },
      { id: 5, in_reply_to_id: 6, body: 'cycle-a', path: 'c.ts', line: 1, side: 'RIGHT', created_at: 't5', updated_at: 't5' },
      { id: 6, in_reply_to_id: 5, body: 'cycle-b', path: 'c.ts', line: 1, side: 'RIGHT', created_at: 't6', updated_at: 't6' },
    ]
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "const args = process.argv.slice(2).join(' ')",
        "if (args.includes('?per_page=100')) {",
        `  process.stdout.write(JSON.stringify(${JSON.stringify(comments)})); process.exit(0)`,
        '}',
        "process.stdout.write(JSON.stringify({ errors: [{ message: 'graphql down' }] }))",
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`
    try {
      const detailed = await fetchExistingCommentsViaGhDetailed(
        { owner: 'acme', repo: 'widget', pullNumber: 1, ref: '1' },
        [],
      )
      expect(detailed.threadStateUnavailable).toBe(true)
      expect(detailed.comments.map((c) => c.id)).toEqual([1, 4, 5])
      expect(detailed.comments[0].originalLine).toBe(8)
      expect(detailed.comments[0].originalStartLine).toBe(6)
      expect(detailed.comments[0].replies.map((r) => r.id)).toEqual([2, 3])
      expect(detailed.comments[1].body).toBe('orphan-root')
      expect(detailed.comments[2].replies.map((r) => r.id)).toEqual([6])
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('keeps partial conversation results, preserves newest 200 timeline events, and merges commit statuses into checks', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-convo-'))
    const ghPath = join(binDir, 'gh')
    const originalPath = process.env.PATH
    const events = Array.from({ length: 205 }, (_, i) => ({
      id: i + 1,
      event: 'labeled',
      created_at: `2026-01-01T00:${String(i).padStart(3, '0')}:00Z`,
      label: { name: `l-${i + 1}` },
    }))
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "const args = process.argv.slice(2).join(' ')",
        "if (args.includes('/issues/1/comments')) { process.stderr.write('HTTP 500 boom'); process.exit(1) }",
        `if (args.includes('/issues/1/timeline')) { process.stdout.write(JSON.stringify(${JSON.stringify(events)})); process.exit(0) }`,
        "if (args.includes('/check-runs')) { process.stdout.write(JSON.stringify([{ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: 'https://ci' }] }])); process.exit(0) }",
        "if (args.includes('/status?per_page=100')) { process.stdout.write(JSON.stringify({ statuses: [{ context: 'legacy', state: 'failure', description: 'failed', target_url: 'https://status' }] })); process.exit(0) }",
        "process.stderr.write('unexpected ' + args); process.exit(1)",
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`
    try {
      const resolved = { owner: 'acme', repo: 'widget', pullNumber: 1, ref: '1' }
      const tl = await fetchPrTimelineEventsDetailedViaGh(resolved)
      expect(tl.truncated).toBe(true)
      expect(tl.events).toHaveLength(200)
      expect(tl.events[0]?.label).toBe('l-6')
      expect(tl.events[199]?.label).toBe('l-205')

      const convo = await fetchPrConversationViaGh(resolved)
      expect(convo.issueComments).toBeUndefined()
      expect(convo.timelineEvents).toHaveLength(200)
      expect(convo.timelineTruncated).toBe(true)
      expect(convo.warnings?.length).toBeGreaterThan(0)

      const checks = await fetchPrChecks(resolved, 'abc123')
      expect(checks).toEqual([
        { name: 'ci', state: 'success', conclusion: 'success', detailsUrl: 'https://ci' },
        { name: 'legacy', state: 'failure', conclusion: 'failed', detailsUrl: 'https://status' },
      ])
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('still returns check-runs when commit statuses fail', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-checks-partial-'))
    const ghPath = join(binDir, 'gh')
    const originalPath = process.env.PATH
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "const args = process.argv.slice(2).join(' ')",
        "if (args.includes('/check-runs')) { process.stdout.write(JSON.stringify([{ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success', html_url: 'https://ci' }] }])); process.exit(0) }",
        "if (args.includes('/status?per_page=100')) { process.stderr.write('HTTP 403 forbidden'); process.exit(1) }",
        "process.stderr.write('unexpected ' + args); process.exit(1)",
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`
    try {
      const checks = await fetchPrChecks(
        { owner: 'acme', repo: 'widget', pullNumber: 1, ref: '1' },
        'abc123',
      )
      expect(checks).toEqual([
        { name: 'ci', state: 'success', conclusion: 'success', detailsUrl: 'https://ci' },
      ])
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }
  })

  it('encodes slash branches per segment, guards PR suggestions, and normalizes multi-line draft replies', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'diffing-gh-suggest-'))
    const ghPath = join(binDir, 'gh')
    const originalPath = process.env.PATH
    await writeFile(
      ghPath,
      [
        '#!/usr/bin/env node',
        "const args = process.argv.slice(2).join(' ')",
        "if (args.includes('/git/ref/heads/feature/my%20branch')) {",
        "  process.stdout.write(JSON.stringify({ object: { sha: 'head123' } })); process.exit(0)",
        '}',
        "if (args.includes('/git/ref/heads/missing/branch')) { process.stderr.write('HTTP 404'); process.exit(1) }",
        "if (args.includes('/contents/src/a.ts')) {",
        "  process.stdout.write(JSON.stringify({ sha: 'blob1', encoding: 'none', content: 'raw' })); process.exit(0)",
        '}',
        "process.stderr.write('unexpected ' + args); process.exit(1)",
      ].join('\n'),
      'utf8',
    )
    await chmod(ghPath, 0o755)
    process.env.PATH = `${binDir}:${originalPath ?? ''}`
    try {
      const resolved = { owner: 'acme', repo: 'widget', pullNumber: 1, ref: '1' }
      await expect(fetchRefShaViaGh(resolved, 'feature/my branch')).resolves.toBe('head123')
      await expect(
        applyPrSuggestionViaGh({
          resolved,
          path: '../secret.ts',
          body: '```suggestion\nx\n```',
          line: 1,
          side: 'RIGHT',
          expectedHeadSha: 'head123',
          headRefName: 'feature/my branch',
        }),
      ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Invalid file path/) })
      await expect(
        applyPrSuggestionViaGh({
          resolved,
          path: 'src/a.ts',
          body: '```suggestion\nx\n```',
          line: 1,
          side: 'RIGHT',
          expectedHeadSha: 'head123',
          headRefName: 'missing/branch',
        }),
      ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Could not verify current PR head SHA/) })
      await expect(
        applyPrSuggestionViaGh({
          resolved,
          path: 'src/a.ts',
          body: '```suggestion\nx\n```',
          line: 1,
          side: 'RIGHT',
          expectedHeadSha: 'head123',
          headRefName: 'feature/my branch',
        }),
      ).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Unsupported file encoding/) })
    } finally {
      process.env.PATH = originalPath
      await rm(binDir, { recursive: true, force: true })
    }

    const expanded = expandMultiLineComments([
      {
        id: 'd1',
        filePath: 'src/x.ts',
        side: 'additions',
        startLineNumber: 12,
        lineNumber: 8,
        lineContent: '',
        body: 'Top note',
        status: 'open',
        createdAt: 1,
        replies: [
          { id: 'r1', body: 'Follow-up note', createdAt: 2, role: 'user' },
          { id: 'r2', body: 'Checked', createdAt: 3, role: 'agent', model: 'm1' },
        ],
      },
    ])
    expect(expanded[0]).toMatchObject({ start_line: 8, line: 12, start_side: 'RIGHT', side: 'RIGHT' })
    expect(expanded[0].body).toContain('Top note')
    expect(expanded[0].body).toContain('> Follow-up note')
    expect(expanded[0].body).toContain('> **agent (m1):** Checked')
  })
})
