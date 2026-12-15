import { randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DocPath, DocVersion, KnowledgeBaseId, KnowledgeBaseRecord } from '../shared/types.ts'
import { isInsideAssetsDir } from '../shared/path.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, createExclusive, createTextDoc, ensureDirectory, moveEntry, readTextDoc, resolveKbPath, saveTextDoc, withFileLock } from './fs-store.ts'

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
  private writeQueue: Promise<unknown> = Promise.resolve()
  private readonly filePath: string
  private readonly blobsDir: string

  constructor(cacheDir: string) {
    this.filePath = join(cacheDir, 'undo-log.json')
    this.blobsDir = join(cacheDir, 'undo-blobs')
  }

  // Profiles can share the same DSH_HOME. Refresh under the journal lock before
  // every mutation so one host cannot replace another host's committed entries.
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const transaction = async () => {
      let started = false
      try {
        await ensureDirectory(dirname(this.filePath))
        return await withFileLock(this.filePath, async () => {
          this.entries = await this.readEntries()
          started = true
          return fn()
        })
      } catch (cause) {
        if (started) throw cause
        throw new KbError('edit/backup-failed', 'Cannot open the undo history. No document was changed.', {}, { cause })
      }
    }
    const next = this.writeQueue.then(transaction, transaction)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async readEntries(): Promise<Map<string, KbUndoEntry>> {
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return new Map()
      }
      throw error
    }
    const parsed = JSON.parse(raw) as { version?: number; entries?: KbUndoEntry[] }
    if (parsed.version !== 1 || !Array.isArray(parsed.entries)) {
      throw new KbError('edit/backup-failed', 'Unsupported or damaged undo history.')
    }
    return new Map(parsed.entries.map(entry => [entry.editId, entry]))
  }

  private async persist(): Promise<void> {
    const sorted = [...this.entries.values()].sort((a, b) => b.createdAt - a.createdAt)
    const kept = sorted.slice(0, MAX_UNDO_ENTRIES)
    const evicted = sorted.slice(MAX_UNDO_ENTRIES)
    await atomicWriteFile(this.filePath, JSON.stringify({ version: 1, entries: kept }, null, 2) + '\n')
    this.entries = new Map(kept.map(e => [e.editId, e]))
    for (const stale of evicted) {
      if (stale.beforeBlobFile !== undefined) {
        const validBlob = validateBlobFilename(stale.beforeBlobFile)
        if (validBlob !== null) {
          await rm(join(this.blobsDir, validBlob), { force: true }).catch(() => undefined)
        }
      }
    }
  }

  /** Keep the backup on disk and out of the published history until the file operation succeeds. */
  commit<T>(input: RecordUndoInput, mutate: () => Promise<T>): Promise<{ entry: KbUndoEntry; result: T }> {
    return this.enqueue(async () => {
      const editId = 'edit_' + randomBytes(6).toString('hex')
      const { beforeBytes, ...rest } = input
      const blob = beforeBytes === undefined ? undefined : editId + '.bin'
      const pending: KbUndoEntry = {
        ...rest, editId, beforeBlobFile: blob, createdAt: Date.now(), reverted: false,
      }
      const backup = join(dirname(this.filePath), 'undo-pending', editId + '.json')
      const removeBlob = async () => {
        if (blob !== undefined) await rm(join(this.blobsDir, blob), { force: true })
      }
      try {
        if (blob !== undefined && beforeBytes !== undefined) {
          await atomicWriteFile(join(this.blobsDir, blob), beforeBytes)
        }
        await atomicWriteFile(backup, JSON.stringify(pending))
      } catch (cause) {
        await removeBlob().catch(() => undefined)
        throw new KbError('edit/backup-failed', 'Cannot save the undo backup. No document was changed.', { editId }, { cause })
      }
      let result: T
      try {
        result = await mutate()
      } catch (error) {
        await rm(backup, { force: true }).then(removeBlob).catch(cleanup => {
          console.warn('[oh-my-knowledge] Could not discard the unused undo backup', cleanup)
        })
        throw error
      }
      const entry = result && typeof result === 'object' && 'version' in result && typeof result.version === 'string'
        ? { ...pending, afterVersion: result.version as DocVersion }
        : pending
      this.entries.set(editId, entry)
      try {
        await this.persist()
      } catch (cause) {
        this.entries.delete(editId)
        throw new KbError('edit/commit-failed', `The file changed but undo history could not be finalized. Backup retained in undo-pending/${editId}.json. Do not repeat the operation.`, { editId }, { cause })
      }
      await rm(backup, { force: true }).catch(error => {
        console.warn('[oh-my-knowledge] Could not remove the committed undo backup', error)
      })
      return { entry, result }
    })
  }

  async record(input: RecordUndoInput): Promise<KbUndoEntry> {
    return (await this.commit(input, async () => undefined)).entry
  }

  async get(editId: string): Promise<KbUndoEntry> {
    await this.writeQueue
    return this.lookup(await this.readEntries(), editId)
  }

  private lookup(entries: Map<string, KbUndoEntry>, editId: string): KbUndoEntry {
    const entry = entries.get(editId)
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
      const entry = this.lookup(this.entries, editId)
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
        try {
          await saveTextDoc(kb, entry.path, entry.beforeContent, options.force ? undefined : entry.afterVersion, { allowAnyText: true })
        } catch (error) {
          if (!(error instanceof KbError) || error.code !== 'doc/version-conflict') throw error
          throw new KbError('edit/revert-conflict', 'The document was modified after this edit.', { editId, path: entry.path })
        }
      } else if (entry.op === 'create') {
        const target = await resolveKbPath(kb, entry.path, { mustExist: true })
        await withFileLock(target.absPath, async () => {
          if (options.force !== true && entry.afterVersion !== undefined) {
            const current = await readTextDoc(kb, target.canonicalRelPath, { allowAnyText: true })
            if (current.version !== entry.afterVersion) {
              throw new KbError('edit/revert-conflict', 'The document was modified after creation.', { editId, path: entry.path })
            }
          }
          await rm(target.absPath)
        })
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
          let bytes: Uint8Array
          try {
            bytes = await readFile(join(this.blobsDir, validBlob))
          } catch (error: unknown) {
            throw new KbError('edit/revert-conflict', 'Deleted binary snapshot is no longer available in cache', {
              editId,
              path: entry.path,
            }, { cause: error })
          }
          if (options.force) {
            try {
              await ensureDirectory(dirname(target.absPath), target.realRoot)
              await withFileLock(target.absPath, () => atomicWriteFile(target.absPath, bytes, { existingBaseAbs: target.realRoot }))
            } catch (error: unknown) {
              if (error instanceof KbError && error.code === 'doc/already-exists') {
                throw new KbError('edit/revert-conflict', 'The deleted file path is now occupied.', { editId, path: entry.path }, { cause: error })
              }
              throw error
            }
          } else {
            try {
              await createExclusive(target.absPath, bytes, { existingBaseAbs: target.realRoot })
            } catch (error: unknown) {
              if (error instanceof KbError && error.code === 'doc/already-exists') {
                throw new KbError('edit/revert-conflict', 'The deleted file has been replaced.', { editId, path: entry.path }, { cause: error })
              }
              throw error
            }
          }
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
            const content = entry.beforeContent
            try {
              await ensureDirectory(dirname(target.absPath), target.realRoot)
              await withFileLock(target.absPath, () => atomicWriteFile(target.absPath, content, { existingBaseAbs: target.realRoot }))
            } catch (error: unknown) {
              if (error instanceof KbError && error.code === 'doc/already-exists') {
                throw new KbError('edit/revert-conflict', 'The deleted file path is now occupied.', { editId, path: entry.path }, { cause: error })
              }
              throw error
            }
          } else {
            await createTextDoc(kb, entry.path, entry.beforeContent, { allowAnyText: true })
          }
        }
      }

      const updated: KbUndoEntry = { ...entry, reverted: true }
      this.entries.set(editId, updated)
      try {
        await this.persist()
      } catch (cause) {
        throw new KbError('edit/commit-failed', 'The document was restored but the undo history could not be updated.', { editId }, { cause })
      }
      return { entry: updated, restoredPath: entry.fromPath ?? entry.path }
    })
  }
}
