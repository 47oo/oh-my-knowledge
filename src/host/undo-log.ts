import { randomBytes } from 'node:crypto'
import { lstat, mkdir, readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DocPath, DocVersion, KnowledgeBaseId, KnowledgeBaseRecord } from '../shared/types.ts'
import { isInsideAssetsDir } from '../shared/path.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, createTextDoc, moveEntry, readTextDoc, resolveKbPath, saveTextDoc } from './fs-store.ts'

export type KbEditOp = 'edit' | 'write' | 'create' | 'move' | 'delete'

/** Durable snapshot enabling one-click rollback of an AI edit, move, or delete (including binary deletes). */
export interface KbUndoEntry {
  readonly editId: string
  readonly kbId: KnowledgeBaseId
  readonly op: KbEditOp
  readonly path: DocPath
  readonly fromPath?: DocPath
  readonly beforeContent: string | null
  readonly afterContent: string | null
  readonly afterVersion?: DocVersion
  /** Optional relative blob filename inside `<cacheDir>/undo-blobs/` for lossless binary file delete recovery. */
  readonly beforeBlobFile?: string
  readonly createdAt: number
  readonly reverted?: boolean
}

export interface RecordUndoInput extends Omit<KbUndoEntry, 'editId' | 'createdAt' | 'reverted' | 'beforeBlobFile'> {
  /** Optional raw file bytes persisted to `<cacheDir>/undo-blobs/<editId>.bin` instead of inline JSON text. */
  readonly beforeBytes?: Uint8Array
}

const MAX_UNDO_ENTRIES = 200
const BLOB_FILENAME_RE = /^edit_[0-9a-f]{12}\.bin$/

function validateBlobFilename(name: string): string | null {
  return BLOB_FILENAME_RE.test(name) ? name : null
}

/**
 * Stores pre-edit snapshots of AI knowledge base changes outside knowledge base folders
 * so users can revert any AI edit, move, or delete (including binary files) with one click across reloads.
 */
export class KbUndoLog {
  private entries = new Map<string, KbUndoEntry>()
  private loaded = false
  private writeQueue: Promise<unknown> = Promise.resolve()
  private readonly filePath: string
  private readonly blobsDir: string

  constructor(cacheDir: string) {
    this.filePath = join(cacheDir, 'undo-log.json')
    this.blobsDir = join(cacheDir, 'undo-blobs')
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
    const sorted = [...this.entries.values()].sort((a, b) => b.createdAt - a.createdAt)
    const kept = sorted.slice(0, MAX_UNDO_ENTRIES)
    const evicted = sorted.slice(MAX_UNDO_ENTRIES)
    this.entries = new Map(kept.map(e => [e.editId, e]))
    await mkdir(dirname(this.filePath), { recursive: true })
    await atomicWriteFile(this.filePath, JSON.stringify({ version: 1, entries: kept }, null, 2) + '\n')
    for (const stale of evicted) {
      if (stale.beforeBlobFile !== undefined) {
        const validBlob = validateBlobFilename(stale.beforeBlobFile)
        if (validBlob !== null) {
          await rm(join(this.blobsDir, validBlob), { force: true }).catch(() => undefined)
        }
      }
    }
  }

  record(input: RecordUndoInput): Promise<KbUndoEntry> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const editId = `edit_${randomBytes(6).toString('hex')}`
      const { beforeBytes, ...rest } = input
      let beforeBlobFile: string | undefined
      if (beforeBytes !== undefined) {
        beforeBlobFile = `${editId}.bin`
        await mkdir(this.blobsDir, { recursive: true })
        await atomicWriteFile(join(this.blobsDir, beforeBlobFile), beforeBytes)
      }
      const entry: KbUndoEntry = {
        ...rest,
        editId,
        ...(beforeBlobFile !== undefined ? { beforeBlobFile } : {}),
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
   * Roll back a recorded AI mutation with optimistic conflict detection.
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
          const current = await readTextDoc(kb, entry.path, { allowAnyText: true })
          if (current.version !== entry.afterVersion) {
            throw new KbError('edit/revert-conflict', `Document "${entry.path}" has been modified since this AI edit`, {
              editId,
              path: entry.path,
            })
          }
        }
        await saveTextDoc(kb, entry.path, entry.beforeContent, undefined, { allowAnyText: true })
      } else if (entry.op === 'create') {
        const target = await resolveKbPath(kb, entry.path, { mustExist: true })
        if (options.force !== true && entry.afterVersion !== undefined) {
          const current = await readTextDoc(kb, entry.path, { allowAnyText: true })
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
        await moveEntry(kb, entry.path, entry.fromPath, { allowAnyExtension: true })
      } else if (entry.op === 'delete') {
        if (entry.beforeBlobFile !== undefined) {
          const validBlob = validateBlobFilename(entry.beforeBlobFile)
          if (validBlob === null) {
            throw new KbError('edit/revert-conflict', 'Undo record references an invalid binary snapshot filename', {
              editId,
              path: entry.path,
            })
          }
          const target = await resolveKbPath(kb, entry.path)
          if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) {
            throw new KbError('kb/path-outside-root', `Cannot restore files inside assets directory "${kb.assetsDir}"`, {
              editId,
              path: entry.path,
            })
          }
          if (options.force !== true) {
            try {
              await lstat(target.absPath)
              throw new KbError('edit/revert-conflict', `File "${entry.path}" already exists; use force revert to overwrite`, {
                editId,
                path: entry.path,
              })
            } catch (error: unknown) {
              if (error instanceof KbError) throw error
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
            }
          }
          let bytes: Uint8Array
          try {
            bytes = await readFile(join(this.blobsDir, validBlob))
          } catch (error: unknown) {
            throw new KbError('edit/revert-conflict', 'Deleted binary snapshot is no longer available in cache', {
              editId,
              path: entry.path,
            }, { cause: error })
          }
          await atomicWriteFile(target.absPath, bytes)
        } else {
          if (entry.beforeContent === null) {
            throw new KbError('edit/revert-conflict', 'Deleted file snapshot is missing content')
          }
          if (options.force === true) {
            const target = await resolveKbPath(kb, entry.path)
            if (isInsideAssetsDir(target.relPath, kb.assetsDir) || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)) {
              throw new KbError('kb/path-outside-root', `Cannot restore files inside assets directory "${kb.assetsDir}"`, {
                editId,
                path: entry.path,
              })
            }
            await atomicWriteFile(target.absPath, entry.beforeContent)
          } else {
            await createTextDoc(kb, entry.path, entry.beforeContent, { allowAnyText: true })
          }
        }
      }

      const updated: KbUndoEntry = { ...entry, reverted: true }
      this.entries.set(editId, updated)
      await this.persist()
      return { entry: updated, restoredPath: entry.fromPath ?? entry.path }
    })
  }
}
