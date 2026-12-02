import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DocPath, DocVersion, KnowledgeBaseId, KnowledgeBaseRecord } from '../shared/types.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, createMarkdownDoc, moveEntry, readMarkdownDoc, resolveKbPath, saveMarkdownDoc } from './fs-store.ts'

export type KbEditOp = 'edit' | 'write' | 'create' | 'move' | 'delete'

/** Durable snapshot enabling one-click rollback of an AI Markdown edit. */
export interface KbUndoEntry {
  readonly editId: string
  readonly kbId: KnowledgeBaseId
  readonly op: KbEditOp
  readonly path: DocPath
  readonly fromPath?: DocPath
  readonly beforeContent: string | null
  readonly afterContent: string | null
  readonly afterVersion?: DocVersion
  readonly createdAt: number
  readonly reverted?: boolean
}

const MAX_UNDO_ENTRIES = 200

/**
 * Stores pre-edit snapshots of AI Markdown changes outside knowledge base folders
 * so users can revert any AI edit with one click even across reloads.
 */
export class KbUndoLog {
  private entries = new Map<string, KbUndoEntry>()
  private loaded = false
  private writeQueue: Promise<unknown> = Promise.resolve()
  private readonly filePath: string

  constructor(cacheDir: string) {
    this.filePath = join(cacheDir, 'undo-log.json')
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loaded = true
        return
      }
      throw error
    }
    const parsed = JSON.parse(raw) as { entries?: KbUndoEntry[] }
    if (Array.isArray(parsed.entries)) {
      for (const entry of parsed.entries) {
        this.entries.set(entry.editId, entry)
      }
    }
    this.loaded = true
  }

  private async persist(): Promise<void> {
    const ordered = [...this.entries.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_UNDO_ENTRIES)
    this.entries = new Map(ordered.map(e => [e.editId, e]))
    await mkdir(dirname(this.filePath), { recursive: true })
    await atomicWriteFile(this.filePath, JSON.stringify({ version: 1, entries: ordered }, null, 2) + '\n')
  }

  record(input: Omit<KbUndoEntry, 'editId' | 'createdAt' | 'reverted'>): Promise<KbUndoEntry> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const entry: KbUndoEntry = {
        ...input,
        editId: `edit_${randomBytes(6).toString('hex')}`,
        createdAt: Date.now(),
        reverted: false,
      }
      this.entries.set(entry.editId, entry)
      await this.persist()
      return entry
    })
  }

  async get(editId: string): Promise<KbUndoEntry> {
    await this.ensureLoaded()
    const entry = this.entries.get(editId)
    if (entry === undefined) {
      throw new KbError('edit/not-found', `Undo record not found: "${editId}"`, { editId })
    }
    return entry
  }

  /**
   * Roll back a recorded AI Markdown mutation with optimistic conflict detection.
   * @param editId - identifier returned by the AI edit tool.
   * @param kb - target knowledge base record.
   * @param options - pass `force: true` to overwrite subsequent manual edits.
   * @returns updated entry and affected path.
   */
  revert(
    editId: string,
    kb: KnowledgeBaseRecord,
    options: { readonly force?: boolean } = {},
  ): Promise<{ readonly entry: KbUndoEntry; readonly restoredPath: DocPath }> {
    return this.enqueue(async () => {
      const entry = await this.get(editId)
      if (entry.kbId !== kb.id) {
        throw new KbError('edit/not-found', `Undo record "${editId}" does not belong to knowledge base "${kb.id}"`)
      }
      if (entry.reverted === true) {
        return { entry, restoredPath: entry.fromPath ?? entry.path }
      }

      if (entry.op === 'edit' || entry.op === 'write') {
        if (entry.beforeContent === null) {
          throw new KbError('edit/revert-conflict', 'Snapshot is missing prior document content')
        }
        if (options.force !== true && entry.afterVersion !== undefined) {
          const current = await readMarkdownDoc(kb, entry.path)
          if (current.version !== entry.afterVersion) {
            throw new KbError('edit/revert-conflict', `Document "${entry.path}" has been modified since this AI edit`, {
              editId,
              path: entry.path,
            })
          }
        }
        await saveMarkdownDoc(kb, entry.path, entry.beforeContent)
      } else if (entry.op === 'create') {
        const target = await resolveKbPath(kb, entry.path, { mustExist: true })
        if (options.force !== true && entry.afterVersion !== undefined) {
          const current = await readMarkdownDoc(kb, entry.path)
          if (current.version !== entry.afterVersion) {
            throw new KbError('edit/revert-conflict', `Created document "${entry.path}" has been edited since creation`, {
              editId,
              path: entry.path,
            })
          }
        }
        await rm(target.absPath)
      } else if (entry.op === 'move') {
        if (entry.fromPath === undefined) {
          throw new KbError('edit/revert-conflict', 'Move record missing original path')
        }
        await moveEntry(kb, entry.path, entry.fromPath, { allowSource: false })
      } else if (entry.op === 'delete') {
        if (entry.beforeContent === null) {
          throw new KbError('edit/revert-conflict', 'Deleted file snapshot is missing content')
        }
        await createMarkdownDoc(kb, entry.path, entry.beforeContent)
      }

      const updated: KbUndoEntry = { ...entry, reverted: true }
      this.entries.set(editId, updated)
      await this.persist()
      return { entry: updated, restoredPath: entry.fromPath ?? entry.path }
    })
  }
}
