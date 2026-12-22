import { createHash, randomBytes } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { isKnownBinaryExtension } from '../shared/extension-policy.ts'
import { countMarkdownStats } from '../shared/markdown-utils.ts'
import { isInsideAssetsDir, isMarkdownPath, normalizeRelativePath, sourceMimeTypeForPath } from '../shared/path.ts'
import type {
  FileVersionCreateResult,
  FileVersionEncoding,
  FileVersionEntry,
  FileVersionReadResult,
  FileVersionRestoreResult,
  FileVersionSource,
  FileVersionsListResult,
} from '../shared/protocol.ts'
import type { DocPath, DocVersion, KnowledgeBaseId, KnowledgeBaseRecord } from '../shared/types.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, computeDocVersion, ensureDirectory, resolveKbPath, withFileLock } from './fs-store.ts'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

interface StoredVersionEntry extends FileVersionEntry {
  readonly blobFile: string
}

interface VersionIndexFile {
  readonly version: 1
  readonly byKb: Record<string, Record<string, StoredVersionEntry[]>>
}

const VERSION_ID_RE = /^ver_[0-9a-f]{12}$/
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const BLOB_FILE_RE = /^[0-9a-f]{64}\.(gz|bin)$/
const VALID_VERSION_SOURCES = new Set<FileVersionSource>([
  'auto-save',
  'manual-save',
  'snapshot',
  'ai-edit',
  'upload-overwrite',
  'pre-restore',
])

function isValidBlobFilename(name: string): boolean {
  return BLOB_FILE_RE.test(name)
}

function toPublicEntry(stored: StoredVersionEntry): FileVersionEntry {
  return {
    versionId: stored.versionId,
    hash: stored.hash,
    size: stored.size,
    encoding: stored.encoding,
    createdAt: stored.createdAt,
    source: stored.source,
    ...(stored.words !== undefined ? { words: stored.words } : {}),
    ...(stored.lines !== undefined ? { lines: stored.lines } : {}),
    ...(stored.label !== undefined ? { label: stored.label } : {}),
  }
}

function normalizeDocPathOrThrow(raw: string): DocPath {
  try {
    return normalizeRelativePath(raw)
  } catch (error: unknown) {
    throw new KbError(
      'kb/path-outside-root',
      error instanceof Error ? error.message : String(error),
      { path: raw },
      { cause: error },
    )
  }
}

function matchesPathOrDescendant(candidate: string, prefix: string): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

function rewritePathPrefix(candidate: string, fromPrefix: string, toPrefix: string): string {
  if (candidate === fromPrefix) return toPrefix
  if (candidate.startsWith(`${fromPrefix}/`)) {
    return `${toPrefix}${candidate.slice(fromPrefix.length)}`
  }
  return candidate
}

function hasBinaryNulByte(bytes: Uint8Array): boolean {
  const probe = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < probe; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

function detectEncoding(docPath: DocPath, bytes: Uint8Array): { readonly encoding: FileVersionEncoding; readonly text: string | null } {
  if (isMarkdownPath(docPath)) {
    return { encoding: 'utf8', text: Buffer.from(bytes).toString('utf8') }
  }
  if (!isKnownBinaryExtension(docPath) && !hasBinaryNulByte(bytes)) {
    const decoded = Buffer.from(bytes).toString('utf8')
    if (Buffer.from(decoded, 'utf8').equals(bytes)) {
      return { encoding: 'utf8', text: decoded }
    }
  }
  return { encoding: 'binary', text: null }
}

function resolveDownloadMimeType(relPath: DocPath, encoding: FileVersionEncoding): string {
  if (isMarkdownPath(relPath)) return 'text/markdown; charset=utf-8'
  const sourceMime = sourceMimeTypeForPath(relPath)
  if (sourceMime !== undefined) return sourceMime
  if (encoding === 'utf8') return 'text/plain; charset=utf-8'
  return 'application/octet-stream'
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function collectReferencedBlobs(index: VersionIndexFile): Set<string> {
  const referenced = new Set<string>()
  for (const files of Object.values(index.byKb)) {
    for (const entries of Object.values(files)) {
      for (const entry of entries) {
        if (isValidBlobFilename(entry.blobFile)) {
          referenced.add(entry.blobFile)
        }
      }
    }
  }
  return referenced
}

function normalizePersistedEntry(raw: unknown): StoredVersionEntry | null {
  if (typeof raw !== 'object' || raw === null) return null
  const rec = raw as Record<string, unknown>
  if (
    typeof rec.versionId !== 'string' || !VERSION_ID_RE.test(rec.versionId)
    || typeof rec.hash !== 'string' || !SHA256_HEX_RE.test(rec.hash)
    || typeof rec.size !== 'number' || !Number.isInteger(rec.size) || rec.size < 0
    || (rec.encoding !== 'utf8' && rec.encoding !== 'binary')
    || typeof rec.createdAt !== 'number' || !Number.isFinite(rec.createdAt)
    || typeof rec.source !== 'string' || !VALID_VERSION_SOURCES.has(rec.source as FileVersionSource)
    || typeof rec.blobFile !== 'string' || !isValidBlobFilename(rec.blobFile)
  ) {
    return null
  }
  const source = rec.source as FileVersionSource
  return {
    versionId: rec.versionId,
    hash: rec.hash,
    size: rec.size,
    encoding: rec.encoding,
    createdAt: Math.trunc(rec.createdAt),
    source,
    blobFile: rec.blobFile,
    ...(typeof rec.words === 'number' && Number.isInteger(rec.words) && rec.words >= 0 ? { words: rec.words } : {}),
    ...(typeof rec.lines === 'number' && Number.isInteger(rec.lines) && rec.lines >= 0 ? { lines: rec.lines } : {}),
    ...(typeof rec.label === 'string' && rec.label.length > 0 ? { label: rec.label.slice(0, 120) } : {}),
  }
}

export interface FileVersionStoreOptions {
  /** Dynamic reader returning the currently active snapshot storage directory. */
  readonly getVersionsDir: () => string | Promise<string>
  /** Dynamic reader returning the maximum historical versions retained per file. */
  readonly getMaxVersions: () => number | Promise<number>
  /** Coalescing window in milliseconds for background auto-save snapshots. */
  readonly autoCoalesceMs: number
  /** Maximum file byte size eligible for snapshotting. */
  readonly maxFileBytes: number
  /** Optional clock provider for deterministic tests. */
  readonly now?: () => number
}

export interface CaptureVersionInput {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath | string
  readonly bytes: Uint8Array
  readonly source: FileVersionSource
  readonly label?: string
  /** When true, throw `version/too-large` instead of silently skipping oversized files. */
  readonly strictSizeLimit?: boolean
}

export interface CaptureVersionOutcome {
  readonly entry: FileVersionEntry
  readonly created: boolean
}

/**
 * Pure-Node content-addressed per-file version history store.
 * Persists version manifests and deduplicated blobs outside user knowledge base directories
 * (default `$DSH_HOME/storage/oh-my-knowledge/versions/` or a user-configured path) with cross-process file locking,
 * configurable per-file retention (default 5), auto-save coalescing, and automatic orphan blob garbage collection.
 */
export class FileVersionStore {
  private writeQueue: Promise<unknown> = Promise.resolve()
  private disposed = false
  private readonly nowFn: () => number

  constructor(private readonly options: FileVersionStoreOptions) {
    this.nowFn = options.now ?? (() => Date.now())
  }

  /** Stop admitting new mutations and wait for any in-flight version store operations to settle. */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.writeQueue
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async resolveRuntimeLimits(): Promise<{ readonly versionsDir: string; readonly maxVersions: number }> {
    const [versionsDir, rawMax] = await Promise.all([
      this.options.getVersionsDir(),
      this.options.getMaxVersions(),
    ])
    const maxVersions = Math.max(1, Math.min(100, Math.trunc(rawMax)))
    return { versionsDir, maxVersions }
  }

  private async readIndex(indexPath: string): Promise<VersionIndexFile> {
    let raw: string
    try {
      raw = await readFile(indexPath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { version: 1, byKb: {} }
      }
      throw error
    }
    let parsed: Partial<VersionIndexFile>
    try {
      parsed = JSON.parse(raw) as Partial<VersionIndexFile>
    } catch (error: unknown) {
      throw new KbError('kb/bad-request', 'Unsupported or damaged file version index', {}, { cause: error })
    }
    if (parsed.version !== 1 || typeof parsed.byKb !== 'object' || parsed.byKb === null) {
      throw new KbError('kb/bad-request', 'Unsupported or damaged file version index')
    }
    const byKb: Record<string, Record<string, StoredVersionEntry[]>> = {}
    for (const [kbKey, files] of Object.entries(parsed.byKb)) {
      if (typeof files !== 'object' || files === null) continue
      const normalizedFiles: Record<string, StoredVersionEntry[]> = {}
      for (const [rawPath, entries] of Object.entries(files)) {
        if (!Array.isArray(entries)) continue
        let docPath: DocPath
        try {
          docPath = normalizeRelativePath(rawPath)
        } catch (_malformedPath) {
          // Ignore malformed persisted path keys so valid file histories remain accessible.
          continue
        }
        const valid = entries
          .map(normalizePersistedEntry)
          .filter((item): item is StoredVersionEntry => item !== null)
        if (valid.length > 0) {
          normalizedFiles[docPath] = valid
        }
      }
      if (Object.keys(normalizedFiles).length > 0) {
        byKb[kbKey] = normalizedFiles
      }
    }
    return { version: 1, byKb }
  }

  private async writeIndex(indexPath: string, index: VersionIndexFile): Promise<void> {
    await atomicWriteFile(indexPath, JSON.stringify(index, null, 2) + '\n')
  }

  private async withLockedIndex<T>(
    versionsDir: string,
    fn: (ctx: { readonly indexPath: string; readonly blobsDir: string; readonly index: VersionIndexFile }) => Promise<T>,
  ): Promise<T> {
    const indexPath = join(versionsDir, 'index.json')
    const blobsDir = join(versionsDir, 'blobs')
    await ensureDirectory(versionsDir)
    return await withFileLock(indexPath, async () => {
      const index = await this.readIndex(indexPath)
      return await fn({ indexPath, blobsDir, index })
    })
  }

  private async gcOrphanBlobs(blobsDir: string, candidates: Iterable<string>, index: VersionIndexFile): Promise<void> {
    const referenced = collectReferencedBlobs(index)
    for (const blobFile of candidates) {
      if (!isValidBlobFilename(blobFile) || referenced.has(blobFile)) continue
      try {
        await rm(join(blobsDir, blobFile), { force: true })
      } catch (_blobCleanupFailed) {
        // An orphan blob file is unreferenced by index.json and cannot corrupt live version reads.
      }
    }
  }

  private async writeBlobIfAbsent(
    blobsDir: string,
    blobFile: string,
    encoding: FileVersionEncoding,
    rawBytes: Uint8Array,
  ): Promise<boolean> {
    const blobPath = join(blobsDir, blobFile)
    try {
      await stat(blobPath)
      return false
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    await ensureDirectory(blobsDir)
    const diskBytes = encoding === 'utf8' ? await gzipAsync(rawBytes) : rawBytes
    await atomicWriteFile(blobPath, diskBytes)
    return true
  }

  private async readBlobBytes(blobsDir: string, entry: StoredVersionEntry): Promise<Uint8Array> {
    if (!isValidBlobFilename(entry.blobFile)) {
      throw new KbError('version/not-found', `Invalid snapshot blob reference for version "${entry.versionId}"`)
    }
    const blobPath = join(blobsDir, entry.blobFile)
    let diskBytes: Buffer
    try {
      diskBytes = await readFile(blobPath)
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new KbError('version/not-found', `Snapshot content is missing for version "${entry.versionId}"`, {
          versionId: entry.versionId,
        })
      }
      throw error
    }
    if (entry.encoding === 'utf8') {
      return await gunzipAsync(diskBytes)
    }
    return diskBytes
  }

  /**
   * Capture a historical version snapshot for a file, enforcing SHA-256 deduplication,
   * auto-save coalescing, max per-file version retention, and orphan blob garbage collection.
   * Returns `null` when disposed, skipped by auto-save coalescing, or skipped due to non-strict size limit.
   * @param input - target KB, relative path, file bytes, capture source, and optional label.
   * @returns created or deduplicated version entry, or `null` when skipped.
   */
  captureSnapshot(input: CaptureVersionInput): Promise<CaptureVersionOutcome | null> {
    if (this.disposed) return Promise.resolve(null)
    let docPath: DocPath
    try {
      docPath = normalizeDocPathOrThrow(input.path)
    } catch (error: unknown) {
      return Promise.reject(error)
    }

    if (input.bytes.byteLength > this.options.maxFileBytes) {
      if (input.strictSizeLimit) {
        return Promise.reject(new KbError(
          'version/too-large',
          `File exceeds version snapshot limit of ${this.options.maxFileBytes} bytes`,
          { size: input.bytes.byteLength, maxBytes: this.options.maxFileBytes },
        ))
      }
      return Promise.resolve(null)
    }

    return this.enqueue(async () => {
      if (this.disposed) return null
      const { versionsDir, maxVersions } = await this.resolveRuntimeLimits()
      if (this.disposed) return null

      const hash = sha256Hex(input.bytes)
      const { encoding, text } = detectEncoding(docPath, input.bytes)
      const ext = encoding === 'utf8' ? 'gz' : 'bin'
      const blobFile = `${hash}.${ext}`
      const now = this.nowFn()
      const mdStats = text !== null && isMarkdownPath(docPath) ? countMarkdownStats(text) : undefined

      return await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
        const kbFiles = index.byKb[input.kbId] ?? {}
        const existing = kbFiles[docPath] ?? []
        const latest = existing[0]

        // Deduplicate identical consecutive snapshots (same content hash).
        if (latest !== undefined && latest.hash === hash) {
          return { entry: toPublicEntry(latest), created: false }
        }

        // Coalesce background auto-save snapshots within the configured window so editing bursts
        // preserve the initial pre-edit baseline instead of burning all retention slots.
        if (
          input.source === 'auto-save'
          && latest !== undefined
          && latest.source === 'auto-save'
          && this.options.autoCoalesceMs > 0
          && now - latest.createdAt < this.options.autoCoalesceMs
        ) {
          return null
        }

        const createdNewBlob = await this.writeBlobIfAbsent(blobsDir, blobFile, encoding, input.bytes)
        const trimmedLabel = input.label?.trim()
        const entry: StoredVersionEntry = {
          versionId: `ver_${randomBytes(6).toString('hex')}`,
          hash,
          size: input.bytes.byteLength,
          encoding,
          createdAt: now,
          source: input.source,
          blobFile,
          ...(mdStats !== undefined ? { words: mdStats.words, lines: mdStats.lines } : {}),
          ...(trimmedLabel && trimmedLabel.length > 0 ? { label: trimmedLabel.slice(0, 120) } : {}),
        }

        const nextList = [entry, ...existing]
        const kept = nextList.slice(0, maxVersions)
        const evicted = nextList.slice(maxVersions)

        const nextByKb = {
          ...index.byKb,
          [input.kbId]: {
            ...kbFiles,
            [docPath]: kept,
          },
        }
        const nextIndex: VersionIndexFile = { version: 1, byKb: nextByKb }

        try {
          await this.writeIndex(indexPath, nextIndex)
        } catch (error) {
          if (createdNewBlob) {
            await this.gcOrphanBlobs(blobsDir, [blobFile], index)
          }
          throw error
        }

        if (evicted.length > 0) {
          await this.gcOrphanBlobs(blobsDir, evicted.map(item => item.blobFile), nextIndex)
        }

        return { entry: toPublicEntry(entry), created: true }
      })
    })
  }

  /**
   * Capture a manual snapshot of a file currently stored on disk inside a knowledge base.
   * @param kb - target knowledge base record.
   * @param rawPath - POSIX relative path inside the knowledge base.
   * @param label - optional user label for this snapshot.
   * @returns created or deduplicated snapshot entry.
   */
  async captureFileFromDisk(
    kb: KnowledgeBaseRecord,
    rawPath: string,
    source: FileVersionSource,
    options?: { readonly label?: string; readonly strictSizeLimit?: boolean },
  ): Promise<CaptureVersionOutcome | null> {
    const resolved = await resolveKbPath(kb, rawPath, { mustExist: true })
    if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
      throw new KbError('kb/path-outside-root', `Cannot snapshot files inside reserved assets directory "${kb.assetsDir}"`)
    }
    const info = await stat(resolved.absPath)
    if (!info.isFile()) {
      throw new KbError('doc/not-found', `File not found: "${resolved.relPath}"`)
    }
    if (info.size > this.options.maxFileBytes) {
      if (options?.strictSizeLimit) {
        throw new KbError(
          'version/too-large',
          `File exceeds version snapshot limit of ${this.options.maxFileBytes} bytes`,
          { size: info.size, maxBytes: this.options.maxFileBytes },
        )
      }
      return null
    }
    const bytes = await readFile(resolved.absPath)
    return await this.captureSnapshot({
      kbId: kb.id,
      path: resolved.relPath,
      bytes,
      source,
      label: options?.label,
      strictSizeLimit: options?.strictSizeLimit,
    })
  }

  /**
   * List historical version snapshots for a file, ordered newest first.
   * @param kbId - owning knowledge base ID.
   * @param rawPath - POSIX relative path inside the knowledge base.
   * @returns ordered snapshots, configured max retention count, and active storage directory.
   */
  listVersions(kbId: KnowledgeBaseId, rawPath: string): Promise<FileVersionsListResult> {
    let docPath: DocPath
    try {
      docPath = normalizeDocPathOrThrow(rawPath)
    } catch (error: unknown) {
      return Promise.reject(error)
    }

    return this.enqueue(async () => {
      const { versionsDir, maxVersions } = await this.resolveRuntimeLimits()
      return await this.withLockedIndex(versionsDir, async ({ index }) => {
        const entries = index.byKb[kbId]?.[docPath] ?? []
        return {
          versions: entries.map(toPublicEntry),
          maxVersions,
          versionsDir,
        }
      })
    })
  }

  /**
   * Read metadata and (for UTF-8 text files) decoded text content for one historical snapshot.
   * @param kbId - owning knowledge base ID.
   * @param rawPath - POSIX relative path inside the knowledge base.
   * @param versionId - snapshot identifier.
   * @returns snapshot entry and text content (`null` for binary snapshots).
   */
  readVersion(kbId: KnowledgeBaseId, rawPath: string, versionId: string): Promise<FileVersionReadResult> {
    let docPath: DocPath
    try {
      docPath = normalizeDocPathOrThrow(rawPath)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    if (!VERSION_ID_RE.test(versionId)) {
      return Promise.reject(new KbError('version/not-found', `Unknown version "${versionId}"`, { versionId }))
    }

    return this.enqueue(async () => {
      const { versionsDir } = await this.resolveRuntimeLimits()
      return await this.withLockedIndex(versionsDir, async ({ blobsDir, index }) => {
        const entries = index.byKb[kbId]?.[docPath] ?? []
        const match = entries.find(item => item.versionId === versionId)
        if (match === undefined) {
          throw new KbError('version/not-found', `Version "${versionId}" was not found for "${docPath}"`, {
            kbId,
            path: docPath,
            versionId,
          })
        }
        if (match.encoding === 'binary') {
          return { entry: toPublicEntry(match), content: null }
        }
        const bytes = await this.readBlobBytes(blobsDir, match)
        return {
          entry: toPublicEntry(match),
          content: Buffer.from(bytes).toString('utf8'),
        }
      })
    })
  }

  /**
   * Read raw bytes and metadata for one historical snapshot so the Host can serve it as a download.
   * @param kb - owning knowledge base record.
   * @param rawPath - POSIX relative path inside the knowledge base.
   * @param versionId - snapshot identifier.
   * @returns HTTP Response carrying the un-gzipped historical file bytes as an attachment.
   */
  async serveVersionBlob(kb: KnowledgeBaseRecord, rawPath: string, versionId: string, request: Request): Promise<Response> {
    const resolved = await resolveKbPath(kb, rawPath)
    if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
      throw new KbError('kb/path-outside-root', `Cannot read versions inside reserved assets directory "${kb.assetsDir}"`)
    }
    if (!VERSION_ID_RE.test(versionId)) {
      throw new KbError('version/not-found', `Unknown version "${versionId}"`, { versionId })
    }

    const { entry, bytes } = await this.enqueue(async () => {
      const { versionsDir } = await this.resolveRuntimeLimits()
      return await this.withLockedIndex(versionsDir, async ({ blobsDir, index }) => {
        const entries = index.byKb[kb.id]?.[resolved.relPath] ?? []
        const match = entries.find(item => item.versionId === versionId)
        if (match === undefined) {
          throw new KbError('version/not-found', `Version "${versionId}" was not found for "${resolved.relPath}"`, {
            kbId: kb.id,
            path: resolved.relPath,
            versionId,
          })
        }
        const rawBytes = await this.readBlobBytes(blobsDir, match)
        return { entry: match, bytes: rawBytes }
      })
    })

    const baseName = posix.basename(resolved.relPath)
    const dot = baseName.lastIndexOf('.')
    const stem = dot > 0 ? baseName.slice(0, dot) : baseName
    const ext = dot > 0 ? baseName.slice(dot) : ''
    const downloadName = `${stem}-${entry.versionId.slice(4, 10)}${ext}`
    const mimeType = resolveDownloadMimeType(resolved.relPath, entry.encoding)

    const headers = new Headers({
      'Content-Type': mimeType,
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
      'Cache-Control': 'private, no-cache',
      'X-Content-Type-Options': 'nosniff',
    })
    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers })
    }
    return new Response(new Uint8Array(bytes), { status: 200, headers })
  }

  /**
   * Restore a file on disk to a specific historical version snapshot.
   * Captures a `'pre-restore'` backup snapshot of the current file content before overwriting so the rollback itself
   * can be undone, without nesting the version-index lock and document file lock.
   * @param kb - target knowledge base record.
   * @param rawPath - POSIX relative path inside the knowledge base.
   * @param versionId - target snapshot identifier.
   * @param options - optional optimistic concurrency `expectedVersion` and `force` flag.
   * @returns restored file metadata and optional pre-restore backup entry.
   */
  async restoreVersion(
    kb: KnowledgeBaseRecord,
    rawPath: string,
    versionId: string,
    options?: {
      readonly expectedVersion?: DocVersion
      readonly force?: boolean
      readonly beforeWrite?: (relPath: DocPath) => void
    },
  ): Promise<FileVersionRestoreResult> {
    if (this.disposed) {
      throw new KbError('kb/path-unavailable', 'File version service is disposed')
    }
    if (!VERSION_ID_RE.test(versionId)) {
      throw new KbError('version/not-found', `Unknown version "${versionId}"`, { versionId })
    }

    const resolved = await resolveKbPath(kb, rawPath, { mustExist: true })
    if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
      throw new KbError('kb/path-outside-root', `Cannot restore files inside reserved assets directory "${kb.assetsDir}"`)
    }

    // 1. Load target snapshot bytes from version store (releases index lock immediately after reading).
    const targetBytes = await this.enqueue(async () => {
      const { versionsDir } = await this.resolveRuntimeLimits()
      return await this.withLockedIndex(versionsDir, async ({ blobsDir, index }) => {
        const entries = index.byKb[kb.id]?.[resolved.relPath] ?? []
        const match = entries.find(item => item.versionId === versionId)
        if (match === undefined) {
          throw new KbError('version/not-found', `Version "${versionId}" was not found for "${resolved.relPath}"`, {
            kbId: kb.id,
            path: resolved.relPath,
            versionId,
          })
        }
        return await this.readBlobBytes(blobsDir, match)
      })
    })

    // 2. Read current disk bytes & verify optimistic concurrency before saving a pre-restore backup.
    const currentInfo = await stat(resolved.absPath)
    if (!currentInfo.isFile()) {
      throw new KbError('doc/not-found', `File not found: "${resolved.relPath}"`)
    }
    const currentBytes = await readFile(resolved.absPath)
    const preCheckVersion = computeDocVersion(currentInfo.mtimeMs, currentInfo.size, currentBytes)
    if (
      options?.expectedVersion !== undefined
      && options.force !== true
      && preCheckVersion !== options.expectedVersion
    ) {
      throw new KbError('doc/version-conflict', `Document "${resolved.relPath}" was modified outside the editor`, {
        currentVersion: preCheckVersion,
        ...(isMarkdownPath(resolved.relPath) ? { currentContent: currentBytes.toString('utf8') } : {}),
      })
    }

    // 3. Back up current disk bytes as a pre-restore snapshot so the rollback itself can be undone.
    let backupEntry: FileVersionEntry | null = null
    if (!currentBytes.equals(targetBytes)) {
      const backup = await this.captureSnapshot({
        kbId: kb.id,
        path: resolved.relPath,
        bytes: currentBytes,
        source: 'pre-restore',
      })
      if (backup !== null) {
        backupEntry = backup.entry
      }
    }

    // 4. Write target snapshot bytes atomically under the document file lock, re-verifying version consistency.
    if (this.disposed) {
      throw new KbError('kb/path-unavailable', 'File version service is disposed')
    }
    const written = await withFileLock(resolved.absPath, async () => {
      const liveInfo = await stat(resolved.absPath)
      const liveBytes = await readFile(resolved.absPath)
      const liveVersion = computeDocVersion(liveInfo.mtimeMs, liveInfo.size, liveBytes)
      if (options?.force !== true && liveVersion !== preCheckVersion) {
        throw new KbError('doc/version-conflict', `Document "${resolved.relPath}" changed while restoring version`, {
          currentVersion: liveVersion,
          ...(isMarkdownPath(resolved.relPath) ? { currentContent: liveBytes.toString('utf8') } : {}),
        })
      }
      options?.beforeWrite?.(resolved.relPath)
      const savedInfo = await atomicWriteFile(resolved.absPath, targetBytes, { existingBaseAbs: resolved.realRoot })
      return {
        version: computeDocVersion(savedInfo.mtimeMs, savedInfo.size, targetBytes),
        size: savedInfo.size,
        mtimeMs: savedInfo.mtimeMs,
      }
    })

    return {
      restoredPath: resolved.relPath,
      version: written.version,
      size: written.size,
      mtimeMs: written.mtimeMs,
      backupEntry,
    }
  }

  /**
   * Migrate version history entries when a file or directory is renamed or moved inside a knowledge base.
   * Rewrites exact matches and all descendant paths under a moved folder and cleans up any displaced orphan blobs.
   * @param kbId - owning knowledge base ID.
   * @param fromPath - previous POSIX relative path.
   * @param toPath - new POSIX relative path.
   */
  renamePath(kbId: KnowledgeBaseId, fromPath: DocPath | string, toPath: DocPath | string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    let from: DocPath
    let to: DocPath
    try {
      from = normalizeDocPathOrThrow(fromPath)
      to = normalizeDocPathOrThrow(toPath)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    if (from === to) return Promise.resolve()

    return this.enqueue(async () => {
      if (this.disposed) return
      const { versionsDir } = await this.resolveRuntimeLimits()
      if (this.disposed) return

      await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
        const kbFiles = index.byKb[kbId]
        if (kbFiles === undefined) return

        const movedEntries: Array<[string, string, StoredVersionEntry[]]> = []
        for (const [entryPath, list] of Object.entries(kbFiles)) {
          if (matchesPathOrDescendant(entryPath, from)) {
            movedEntries.push([entryPath, rewritePathPrefix(entryPath, from, to), list])
          }
        }
        if (movedEntries.length === 0) return

        const nextKbFiles = { ...kbFiles }
        const displacedBlobs: string[] = []
        for (const [oldPath] of movedEntries) {
          delete nextKbFiles[oldPath]
        }
        for (const [, nextPath, list] of movedEntries) {
          const displaced = nextKbFiles[nextPath]
          if (displaced !== undefined) {
            for (const item of displaced) displacedBlobs.push(item.blobFile)
          }
          nextKbFiles[nextPath] = list
        }

        const nextIndex: VersionIndexFile = {
          version: 1,
          byKb: { ...index.byKb, [kbId]: nextKbFiles },
        }
        await this.writeIndex(indexPath, nextIndex)
        if (displacedBlobs.length > 0) {
          await this.gcOrphanBlobs(blobsDir, displacedBlobs, nextIndex)
        }
      })
    })
  }

  /**
   * Remove version history entries for a deleted file or folder and GC unreferenced blobs.
   * @param kbId - owning knowledge base ID.
   * @param path - deleted POSIX relative file or directory path.
   */
  deletePath(kbId: KnowledgeBaseId, path: DocPath | string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    let target: DocPath
    try {
      target = normalizeDocPathOrThrow(path)
    } catch (error: unknown) {
      return Promise.reject(error)
    }

    return this.enqueue(async () => {
      if (this.disposed) return
      const { versionsDir } = await this.resolveRuntimeLimits()
      if (this.disposed) return

      await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
        const kbFiles = index.byKb[kbId]
        if (kbFiles === undefined) return

        const nextKbFiles: Record<string, StoredVersionEntry[]> = {}
        const removedBlobs: string[] = []
        let changed = false
        for (const [entryPath, list] of Object.entries(kbFiles)) {
          if (matchesPathOrDescendant(entryPath, target)) {
            changed = true
            for (const item of list) removedBlobs.push(item.blobFile)
          } else {
            nextKbFiles[entryPath] = list
          }
        }
        if (!changed) return

        const nextByKb = { ...index.byKb }
        if (Object.keys(nextKbFiles).length === 0) {
          delete nextByKb[kbId]
        } else {
          nextByKb[kbId] = nextKbFiles
        }
        const nextIndex: VersionIndexFile = { version: 1, byKb: nextByKb }
        await this.writeIndex(indexPath, nextIndex)
        await this.gcOrphanBlobs(blobsDir, removedBlobs, nextIndex)
      })
    })
  }

  /**
   * Remove all version history entries belonging to a removed knowledge base and GC unreferenced blobs.
   * @param kbId - removed knowledge base ID.
   */
  removeKnowledgeBase(kbId: KnowledgeBaseId): Promise<void> {
    if (this.disposed) return Promise.resolve()
    return this.enqueue(async () => {
      if (this.disposed) return
      const { versionsDir } = await this.resolveRuntimeLimits()
      if (this.disposed) return

      await this.withLockedIndex(versionsDir, async ({ indexPath, blobsDir, index }) => {
        const kbFiles = index.byKb[kbId]
        if (kbFiles === undefined) return
        const removedBlobs: string[] = []
        for (const list of Object.values(kbFiles)) {
          for (const item of list) removedBlobs.push(item.blobFile)
        }
        const nextByKb = { ...index.byKb }
        delete nextByKb[kbId]
        const nextIndex: VersionIndexFile = { version: 1, byKb: nextByKb }
        await this.writeIndex(indexPath, nextIndex)
        await this.gcOrphanBlobs(blobsDir, removedBlobs, nextIndex)
      })
    })
  }

  /**
   * Create a manual snapshot for an existing file on disk; throws `version/too-large` if oversized.
   * @param kb - owning knowledge base record.
   * @param rawPath - POSIX relative path inside the knowledge base.
   * @param label - optional user-provided label.
   * @returns created or deduplicated snapshot entry.
   */
  async createManualSnapshot(
    kb: KnowledgeBaseRecord,
    rawPath: string,
    label?: string,
  ): Promise<FileVersionCreateResult> {
    if (this.disposed) {
      throw new KbError('kb/path-unavailable', 'File version service is disposed')
    }
    const outcome = await this.captureFileFromDisk(kb, rawPath, 'snapshot', {
      label,
      strictSizeLimit: true,
    })
    if (outcome === null) {
      throw new KbError('kb/path-unavailable', 'Could not capture file version snapshot')
    }
    return outcome
  }
}
