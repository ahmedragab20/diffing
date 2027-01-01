import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises'
import { getRepoRoot, getProjectStorageDir } from './git.js'

export interface UiStateStore {
  getAll(): Promise<Record<string, any>>
  setAll(state: Record<string, any>): Promise<void>
  merge(patch: Record<string, any>): Promise<Record<string, any>>
}

async function writeFileAtomically(filePath: string, content: string): Promise<void> {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`
  let renamed = false
  try {
    await writeFile(temporary, content, 'utf-8')
    await rename(temporary, filePath)
    renamed = true
  } finally {
    if (!renamed) await unlink(temporary).catch(() => {})
  }
}

export class FileUiStateStore implements UiStateStore {
  private dirPath: string
  private filePath: string
  private queue: Promise<unknown> = Promise.resolve()

  constructor(storageDir?: string) {
    this.dirPath = storageDir ?? getProjectStorageDir()
    this.filePath = join(this.dirPath, 'ui-state.json')
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work, work)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  async getAll(): Promise<Record<string, any>> {
    try {
      const data = await readFile(this.filePath, 'utf-8')
      const parsed = JSON.parse(data)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, any>
      }
      return {}
    } catch {
      return {}
    }
  }

  async setAll(state: Record<string, any>): Promise<void> {
    await this.enqueue(() => this.save(state))
  }

  async merge(patch: Record<string, any>): Promise<Record<string, any>> {
    return this.enqueue(async () => {
      const next = { ...(await this.getAll()) }
      for (const [key, value] of Object.entries(patch)) {
        if (value === null || value === undefined) delete next[key]
        else next[key] = value
      }
      await this.save(next)
      return next
    })
  }

  private async save(state: Record<string, any>): Promise<void> {
    try {
      await mkdir(this.dirPath, { recursive: true })
      try {
        const repoRoot = getRepoRoot()
        await writeFileAtomically(join(this.dirPath, 'repo_path.txt'), repoRoot)
      } catch {
        // Ignore if outside git repo or in mock sandboxes
      }
      await writeFileAtomically(this.filePath, JSON.stringify(state, null, 2))
    } catch (err) {
      console.error('Failed to save UI state to file:', err)
    }
  }
}
