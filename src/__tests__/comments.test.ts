import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { InMemoryCommentStore, FileCommentStore, type CommentStore } from '../lib/comments.js'
import type { ReviewComment, CommentReply } from '../lib/types.js'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'

function makeComment(overrides: Partial<ReviewComment> = {}): ReviewComment {
  return {
    id: 'c1',
    filePath: 'src/index.ts',
    side: 'additions',
    lineNumber: 10,
    lineContent: 'const x = 1',
    body: 'Nice work',
    status: 'open',
    createdAt: Date.now(),
    replies: [],
    ...overrides,
  }
}

function makeReply(overrides: Partial<CommentReply> = {}): CommentReply {
  return {
    id: 'r1',
    body: 'Thanks!',
    createdAt: Date.now(),
    ...overrides,
  }
}

const tempDir = join(process.cwd(), 'src/__tests__/temp_comments_test')

const suites = [
  {
    name: 'InMemoryCommentStore',
    create: () => new InMemoryCommentStore(),
    cleanup: async () => {},
  },
  {
    name: 'FileCommentStore',
    create: () => new FileCommentStore(tempDir),
    cleanup: async () => {
      try {
        await rm(tempDir, { recursive: true, force: true })
      } catch {}
    },
  },
]

for (const suite of suites) {
  describe(suite.name, () => {
    let store: CommentStore

    beforeEach(async () => {
      await suite.cleanup()
      store = suite.create()
    })

    afterEach(async () => {
      await suite.cleanup()
    })

    describe('getAll', () => {
      it('returns an empty array when no comments exist', async () => {
        const comments = await store.getAll()
        expect(comments).toEqual([])
      })

      it('returns all added comments', async () => {
        await store.add(makeComment({ id: 'c1' }))
        await store.add(makeComment({ id: 'c2' }))
        const comments = await store.getAll()
        expect(comments).toHaveLength(2)
        expect(comments.map((c) => c.id)).toEqual(['c1', 'c2'])
      })
    })

    describe('add', () => {
      it('adds a comment to the store', async () => {
        const comment = makeComment()
        const result = await store.add(comment)
        expect(result.id).toBe(comment.id)
        const all = await store.getAll()
        expect(all[0].id).toBe(comment.id)
      })

      it('stores comments with startLineNumber range correctly', async () => {
        const comment = makeComment({ id: 'c3', lineNumber: 15, startLineNumber: 12 })
        const result = await store.add(comment)
        expect(result.startLineNumber).toBe(12)
        const all = await store.getAll()
        const found = all.find((c) => c.id === 'c3')
        expect(found).toBeDefined()
        expect(found!.startLineNumber).toBe(12)
      })

      it('stores multiple comments independently', async () => {
        const c1 = makeComment({ id: 'c1', lineNumber: 5 })
        const c2 = makeComment({ id: 'c2', lineNumber: 15 })
        await store.add(c1)
        await store.add(c2)
        const all = await store.getAll()
        expect(all).toHaveLength(2)
      })

      it('preserves every concurrent addition', async () => {
        const comments = Array.from({ length: 20 }, (_, index) =>
          makeComment({ id: `c${index}`, lineNumber: index + 1 }),
        )

        await Promise.all(comments.map((comment) => store.add(comment)))

        const all = await store.getAll()
        expect(all).toHaveLength(comments.length)
        expect(new Set(all.map((comment) => comment.id))).toEqual(
          new Set(comments.map((comment) => comment.id)),
        )
      })
    })

    describe('update', () => {
      it('updates the body of an existing comment', async () => {
        const comment = makeComment()
        await store.add(comment)
        const updated = await store.update('c1', { body: 'Updated body' })
        expect(updated).not.toBeNull()
        expect(updated!.body).toBe('Updated body')
        expect(updated!.status).toBe('open')
      })

      it('updates the status of an existing comment', async () => {
        await store.add(makeComment())
        const updated = await store.update('c1', { status: 'resolved' })
        expect(updated!.status).toBe('resolved')
      })

      it('updates both body and status', async () => {
        await store.add(makeComment())
        const updated = await store.update('c1', { body: 'New', status: 'resolved' })
        expect(updated!.body).toBe('New')
        expect(updated!.status).toBe('resolved')
      })

      it('returns null for a non-existent comment', async () => {
        const result = await store.update('non-existent', { body: 'x' })
        expect(result).toBeNull()
      })

      it('does not change fields not provided', async () => {
        await store.add(makeComment({ body: 'Original', status: 'open' }))
        await store.update('c1', { body: 'Only body changed' })
        const comment = (await store.getAll())[0]
        expect(comment.body).toBe('Only body changed')
        expect(comment.status).toBe('open')
      })

      it('deletes startLineNumber when cleared or equal to lineNumber', async () => {
        await store.add(makeComment({ id: 'c1', lineNumber: 10, startLineNumber: 6 }))
        const cleared = await store.update('c1', { startLineNumber: undefined })
        expect(cleared).not.toBeNull()
        expect('startLineNumber' in cleared!).toBe(false)

        await store.update('c1', { lineNumber: 10, startLineNumber: 6 })
        const collapsed = await store.update('c1', { lineNumber: 8, startLineNumber: 8 })
        expect('startLineNumber' in collapsed!).toBe(false)

        await store.update('c1', { lineNumber: 10, startLineNumber: 6 })
        const shrunk = await store.update('c1', { lineNumber: 6 })
        expect('startLineNumber' in shrunk!).toBe(false)
      })
    })

    describe('updateAnchors', () => {
      it('atomically updates present comments, skips missing IDs, and collapses startLineNumber', async () => {
        await store.add(makeComment({ id: 'c1', lineNumber: 10, startLineNumber: 6 }))
        await store.add(makeComment({ id: 'c2', lineNumber: 20, startLineNumber: 18 }))

        const res = await store.updateAnchors([
          { id: 'c1', side: 'deletions', lineNumber: 12, startLineNumber: 12 },
          { id: 'c2', lineNumber: 25, startLineNumber: undefined },
          { id: 'missing', lineNumber: 99 },
        ])
        expect(res).toEqual({ updated: 2, skipped: 1 })

        const all = await store.getAll()
        const c1 = all.find((c) => c.id === 'c1')!
        const c2 = all.find((c) => c.id === 'c2')!
        expect(c1.side).toBe('deletions')
        expect(c1.lineNumber).toBe(12)
        expect('startLineNumber' in c1).toBe(false)
        expect(c2.lineNumber).toBe(25)
        expect('startLineNumber' in c2).toBe(false)
      })
    })

    describe('remove', () => {
      it('removes an existing comment', async () => {
        await store.add(makeComment())
        const result = await store.remove('c1')
        expect(result).toBe(true)
        const all = await store.getAll()
        expect(all).toHaveLength(0)
      })

      it('returns false for a non-existent comment', async () => {
        const result = await store.remove('non-existent')
        expect(result).toBe(false)
      })

      it('does not remove other comments', async () => {
        await store.add(makeComment({ id: 'c1' }))
        await store.add(makeComment({ id: 'c2' }))
        await store.remove('c1')
        const all = await store.getAll()
        expect(all).toHaveLength(1)
        expect(all[0].id).toBe('c2')
      })
    })

    describe('addReply', () => {
      it('adds a reply to an existing comment', async () => {
        await store.add(makeComment())
        const reply = makeReply()
        const updated = await store.addReply('c1', reply)
        expect(updated).not.toBeNull()
        expect(updated!.replies).toHaveLength(1)
        expect(updated!.replies[0].id).toBe(reply.id)
      })

      it('appends replies in order', async () => {
        await store.add(makeComment())
        await store.addReply('c1', makeReply({ id: 'r1', body: 'First' }))
        await store.addReply('c1', makeReply({ id: 'r2', body: 'Second' }))
        const comment = (await store.getAll())[0]
        expect(comment.replies).toHaveLength(2)
        expect(comment.replies[0].body).toBe('First')
        expect(comment.replies[1].body).toBe('Second')
      })

      it('returns null for a non-existent comment', async () => {
        const result = await store.addReply('non-existent', makeReply())
        expect(result).toBeNull()
      })
    })

    describe('resolveAllOpen', () => {
      it('resolves every open comment and returns the count', async () => {
        await store.add(makeComment({ id: 'c1' }))
        await store.add(makeComment({ id: 'c2' }))
        await store.add(makeComment({ id: 'c3', status: 'resolved' }))
        const n = await store.resolveAllOpen()
        expect(n).toBe(2)
        const all = await store.getAll()
        expect(all.every((c) => c.status === 'resolved')).toBe(true)
      })

      it('returns 0 and is a no-op when everything is already resolved', async () => {
        await store.add(makeComment({ id: 'c1', status: 'resolved' }))
        const n = await store.resolveAllOpen()
        expect(n).toBe(0)
        const all = await store.getAll()
        expect(all[0].status).toBe('resolved')
      })

      it('returns 0 when there are no comments at all', async () => {
        const n = await store.resolveAllOpen()
        expect(n).toBe(0)
      })
    })

    describe('updateAnchors', () => {
      it('shifts line ranges, clears collapsed startLineNumber, and skips missing ids', async () => {
        await store.add(makeComment({ id: 'c1', startLineNumber: 10, lineNumber: 12 }))
        const res = await store.updateAnchors([
          { id: 'c1', side: 'additions', lineNumber: 15, startLineNumber: 13 },
          { id: 'missing', lineNumber: 2 },
        ])
        expect(res).toEqual({ updated: 1, skipped: 1 })
        let updated = (await store.getAll()).find((c) => c.id === 'c1')
        expect(updated?.startLineNumber).toBe(13)
        expect(updated?.lineNumber).toBe(15)

        await store.updateAnchors([{ id: 'c1', lineNumber: 15, startLineNumber: 15 }])
        updated = (await store.getAll()).find((c) => c.id === 'c1')
        expect(updated?.startLineNumber).toBeUndefined()
      })
    })
  })
}
