import { statSync, watch, type FSWatcher } from 'node:fs'
import { DEFAULT_VISIBLE_EXTENSIONS, matchesExtensionAllowlist } from '../shared/extension-policy.ts'
import { classifyAnyFileKind, isExcludedKbPath, isInsideAssetsDir } from '../shared/path.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseRecord } from '../shared/types.ts'
import type { KnowledgeEventBus } from './events-stream.ts'

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

function suppressionKey(kbId: KnowledgeBaseId, relPath: string): string {
  const normalized = relPath.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  return `${kbId}:${CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized}`
}

interface WatchedEntry {
  readonly watcher: FSWatcher
  readonly rootPath: string
  readonly assetsDir: string
  readonly dev: bigint
  readonly ino: bigint
}

/** Knowledge base record optionally carrying an availability probe result. */
export type WatchableKnowledgeBase = KnowledgeBaseRecord & {
  readonly available?: boolean
}

/**
 * Watches registered knowledge base directories and emits debounced external change events.
 * Suppresses brief self-write echoes recorded via {@link markInternalWrite}.
 */
export class KnowledgeWatcher {
  private readonly watchers = new Map<KnowledgeBaseId, WatchedEntry>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly suppressed = new Map<string, number>()
  private disposed = false

  constructor(
    private readonly events: KnowledgeEventBus,
    private readonly debounceMs: number,
    private readonly onExternalFileChange?: (kbId: KnowledgeBaseId, path?: DocPath) => void,
    private readonly getVisibleExtensions?: () => readonly string[],
  ) {}

  /**
   * Suppress watcher echoes for an internal write to a specific KB file for a short window.
   * @param kbId - knowledge base ID.
   * @param relPath - normalized POSIX relative path.
   */
  markInternalWrite(kbId: KnowledgeBaseId, relPath: string): void {
    const key = suppressionKey(kbId, relPath)
    this.suppressed.set(key, Date.now() + Math.max(this.debounceMs * 2, 1000))
  }

  /**
   * Reconcile active directory watchers against the current list of knowledge base records.
   * Closes watchers for removed, unavailable, or inode-replaced directories and opens fresh watchers
   * when previously unavailable folders return.
   * @param records - currently registered knowledge bases (optionally carrying `available`).
   */
  sync(records: readonly WatchableKnowledgeBase[]): void {
    if (this.disposed) return
    const nextIds = new Set(records.map(r => r.id))

    for (const [id, entry] of this.watchers) {
      if (!nextIds.has(id)) {
        entry.watcher.close()
        this.watchers.delete(id)
      }
    }

    for (const record of records) {
      const existingEntry = this.watchers.get(record.id)
      if (record.available === false) {
        if (existingEntry !== undefined) {
          existingEntry.watcher.close()
          this.watchers.delete(record.id)
        }
        continue
      }
      let dirDev: bigint
      let dirIno: bigint
      try {
        const info = statSync(record.rootPath, { bigint: true })
        if (!info.isDirectory()) {
          if (existingEntry !== undefined) {
            existingEntry.watcher.close()
            this.watchers.delete(record.id)
          }
          continue
        }
        dirDev = info.dev
        dirIno = info.ino
      } catch (_unstatableDir) {
        // Directory is missing or unreadable; close any stale watcher attached to an old inode.
        if (existingEntry !== undefined) {
          existingEntry.watcher.close()
          this.watchers.delete(record.id)
        }
        continue
      }
      if (existingEntry !== undefined) {
        if (
          existingEntry.rootPath === record.rootPath
          && existingEntry.assetsDir === record.assetsDir
          && existingEntry.dev === dirDev
          && existingEntry.ino === dirIno
        ) {
          continue
        }
        existingEntry.watcher.close()
        this.watchers.delete(record.id)
      }
      let fsWatcher: FSWatcher
      try {
        fsWatcher = watch(record.rootPath, { recursive: true }, (_eventType, filename) => {
          if (this.disposed) return
          const rel = typeof filename === 'string'
            ? filename.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
            : ''
          if (rel === '' || isExcludedKbPath(rel)) return
          if (isInsideAssetsDir(rel, record.assetsDir)) return

          const suppressKey = suppressionKey(record.id, rel)
          const suppressedUntil = this.suppressed.get(suppressKey)
          if (suppressedUntil !== undefined && Date.now() <= suppressedUntil) {
            return
          }
          if (suppressedUntil !== undefined) {
            this.suppressed.delete(suppressKey)
          }

          const timerKey = `${record.id}:${rel}`
          const existing = this.timers.get(timerKey)
          if (existing !== undefined) clearTimeout(existing)

          const timer = setTimeout(() => {
            this.timers.delete(timerKey)
            if (this.disposed) return
            const visibleExtensions = this.getVisibleExtensions?.() ?? DEFAULT_VISIBLE_EXTENSIONS
            if (!matchesExtensionAllowlist(rel, visibleExtensions)) {
              this.events.emit({ type: 'tree/changed', kbId: record.id })
              this.onExternalFileChange?.(record.id)
              return
            }
            const kind = classifyAnyFileKind(rel)
            const docPath = rel as DocPath
            if (kind === 'markdown' || kind === 'text') {
              this.events.emit({ type: 'doc/changed', kbId: record.id, path: docPath, origin: 'external' })
            }
            this.events.emit({ type: 'tree/changed', kbId: record.id, path: docPath })
            this.onExternalFileChange?.(record.id, docPath)
          }, this.debounceMs)

          this.timers.set(timerKey, timer)
        })
      } catch (_unwatchableDir) {
        // Unreadable or non-existent mounted directory; registry already surfaces availability.
        continue
      }

      fsWatcher.on('error', () => {
        fsWatcher.close()
        this.watchers.delete(record.id)
      })

      this.watchers.set(record.id, {
        watcher: fsWatcher,
        rootPath: record.rootPath,
        assetsDir: record.assetsDir,
        dev: dirDev,
        ino: dirIno,
      })
    }
  }

  /** Close all filesystem watchers and cancel pending debounce timers. */
  close(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    for (const entry of this.watchers.values()) entry.watcher.close()
    this.watchers.clear()
    this.suppressed.clear()
  }
}
