// @vitest-environment node
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { writeJsonAtomically } from '../json-atomic.js'
import { FileUiStateStore } from '../state.js'

describe('FileUiStateStore', () => {
  it('serializes concurrent merge patches and deletes null/undefined keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'diffing-ui-state-'))
    try {
      const store = new FileUiStateStore(dir)
      await store.setAll({ keep: true, removeNull: 'a', removeUndefined: 'b' })
      await Promise.all([
        store.merge({ first: 1 }),
        store.merge({ second: 2, removeNull: null }),
        store.merge({ third: 3, removeUndefined: undefined }),
      ])
      expect(await store.getAll()).toEqual({
        keep: true,
        first: 1,
        second: 2,
        third: 3,
      })
      const files = await readdir(dir)
      expect(files.some((name) => name.endsWith('.tmp'))).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('cleans up temp files when writeJsonAtomically fails on rename', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'diffing-json-atomic-'))
    try {
      // Renaming a file over an existing directory throws EISDIR/EPERM.
      const target = join(dir, 'existing-dir')
      await import('node:fs/promises').then(({ mkdir }) => mkdir(target))
      expect(() => writeJsonAtomically(target, { ok: true })).toThrow()
      expect(await readdir(dir)).toEqual(['existing-dir'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
