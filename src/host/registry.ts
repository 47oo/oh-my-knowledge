import { randomBytes } from 'node:crypto'
import { lstat, readFile, realpath, rm, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { normalizeManagedFolderName, parseKnowledgeBaseTags } from '../shared/tags.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord, KnowledgeBaseSummary } from '../shared/types.ts'
import type { ResolvedKnowledgeConfig } from './config.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile, countTreeFiles, createMarkdownDoc, ensureDirectory, isWithinRoot, listKnowledgeTree } from './fs-store.ts'

const recordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  tags: z.array(z.string()).optional().default([]),
  rootPath: z.string().min(1),
  kind: z.enum(['managed', 'mounted']),
  assetsDir: z.string().min(1),
  createdAt: z.number(),
  updatedAt: z.number(),
})

const registryFileSchema = z.object({
  version: z.literal(1),
  records: z.array(recordSchema),
})

/** Optional storage adapter abstraction allowing DSH `storageDomain` or atomic JSON file persistence. */
export interface RegistryStoreAdapter {
  load(): Promise<KnowledgeBaseRecord[]>
  save(records: readonly KnowledgeBaseRecord[]): Promise<void>
}

/**
 * Create an atomic JSON file store located outside any knowledge base folder.
 * @param filePath - absolute path to the registry JSON file.
 * @returns {@link RegistryStoreAdapter} instance.
 */
export function createFileRegistryStore(filePath: string): RegistryStoreAdapter {
  return {
    async load(): Promise<KnowledgeBaseRecord[]> {
      try {
        const raw = await readFile(filePath, 'utf8')
        const parsed = registryFileSchema.parse(JSON.parse(raw))
        return parsed.records.map(r => ({
          ...r,
          id: r.id as KnowledgeBaseId,
          tags: parseKnowledgeBaseTags(r.tags),
        }))
      } catch (error: unknown) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
        if (code === 'ENOENT') return []
        throw error
      }
    },
    async save(records: readonly KnowledgeBaseRecord[]): Promise<void> {
      await ensureDirectory(dirname(filePath))
      const payload = JSON.stringify({ version: 1, records }, null, 2) + '\n'
      await atomicWriteFile(filePath, payload)
    },
  }
}

function normalizeAssetsDir(raw: string | undefined, fallback: string): string {
  const value = (raw ?? fallback).trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (value === '' || value === '.' || value.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) {
    throw new KbError('kb/bad-request', `Invalid assetsDir: "${String(raw)}"`, { assetsDir: raw })
  }
  return value
}

/**
 * Manages registered knowledge bases (managed and mounted) without writing plugin metadata inside KB directories.
 */
export class KnowledgeBaseRegistry {
  private records = new Map<KnowledgeBaseId, KnowledgeBaseRecord>()
  private cachedSummaries = new Map<KnowledgeBaseId, KnowledgeBaseSummary>()
  private loaded = false
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly config: ResolvedKnowledgeConfig,
    private readonly store: RegistryStoreAdapter,
    private readonly getVisibleExtensions?: () => readonly string[] | Promise<readonly string[]>,
  ) {}

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    const items = await this.store.load()
    if (this.loaded) return
    this.records = new Map(items.map(item => [item.id, item]))
    this.loaded = true
  }

  /** Preload persisted records and refresh summary cache (used at plugin startup). */
  async preload(): Promise<void> {
    await this.list()
  }

  /**
   * Synchronous snapshot of known knowledge base summaries for prompt assembly.
   * Returns the latest cached counts or basic record metadata when not yet scanned.
   */
  listSync(): KnowledgeBaseSummary[] {
    return [...this.records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map(record => this.cachedSummaries.get(record.id) ?? {
        ...record,
        available: true,
        markdownCount: 0,
        sourceCount: 0,
      })
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private async persist(): Promise<void> {
    await this.store.save([...this.records.values()])
  }

  /**
   * List all registered knowledge bases along with live directory availability and document counts.
   * @returns ordered list of knowledge base summaries.
   */
  async list(): Promise<KnowledgeBaseSummary[]> {
    await this.ensureLoaded()
    const visibleExtensions = this.getVisibleExtensions !== undefined
      ? await this.getVisibleExtensions()
      : undefined
    const items = [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    const summaries: KnowledgeBaseSummary[] = []
    for (const record of items) {
      try {
        const info = await stat(record.rootPath)
        if (!info.isDirectory()) {
          summaries.push({ ...record, available: false, markdownCount: 0, sourceCount: 0 })
          continue
        }
        const tree = await listKnowledgeTree(record, visibleExtensions)
        const counts = countTreeFiles(tree)
        summaries.push({ ...record, available: true, ...counts })
      } catch (_unavailableDir) {
        // Missing or unreadable directory is surfaced as `available: false` in the KB list.
        summaries.push({ ...record, available: false, markdownCount: 0, sourceCount: 0 })
      }
    }
    this.cachedSummaries = new Map(summaries.map(item => [item.id, item]))
    return summaries
  }

  /** Check the scope before publishing a scan that may have outlived a mount or settings change. */
  matchesIndexScope(kb: KnowledgeBaseRecord): boolean {
    const current = this.records.get(kb.id)
    return current !== undefined && current.rootPath === kb.rootPath
      && current.assetsDir === kb.assetsDir && current.name === kb.name
  }

  /**
   * Look up a single registered knowledge base by ID.
   * @param kbId - knowledge base identifier.
   * @returns matching record.
   */
  async get(kbId: string): Promise<KnowledgeBaseRecord> {
    await this.ensureLoaded()
    const record = this.records.get(kbId as KnowledgeBaseId)
    if (record === undefined) {
      throw new KbError('kb/not-found', `Knowledge base not found: "${kbId}"`, { kbId })
    }
    return record
  }

  /**
   * Create a new managed knowledge base directory under `config.defaultRoot`.
   * Preserves valid directory names (including spaces and CJK) and binds `record.name` to the created folder name.
   * @param input - folder name, optional description, tags, assets directory, and welcome note flag.
   * @returns newly registered knowledge base record.
   */
  async createManaged(input: {
    readonly name: string
    readonly description?: string
    readonly tags?: string | readonly string[]
    readonly assetsDir?: string
    readonly initReadme?: boolean
  }): Promise<KnowledgeBaseRecord> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const baseFolder = normalizeManagedFolderName(input.name)
      if (baseFolder === null) {
        throw new KbError('kb/bad-request', `Invalid knowledge base folder name: "${input.name}"`, { name: input.name })
      }
      const assetsDir = normalizeAssetsDir(input.assetsDir, this.config.defaultAssetsDir)
      await ensureDirectory(this.config.defaultRoot)
      let targetDir = join(this.config.defaultRoot, baseFolder)
      let suffix = 1
      while (true) {
        try {
          await stat(targetDir)
          targetDir = join(this.config.defaultRoot, `${baseFolder}-${suffix}`)
          suffix += 1
        } catch {
          break
        }
      }
      await ensureDirectory(targetDir, this.config.defaultRoot)
      const realRoot = await realpath(targetDir)
      const folderName = basename(realRoot) || baseFolder
      const now = Date.now()
      const id = `kb_${randomBytes(6).toString('hex')}` as KnowledgeBaseId
      const record: KnowledgeBaseRecord = {
        id,
        name: folderName,
        description: (input.description ?? '').trim(),
        tags: parseKnowledgeBaseTags(input.tags),
        rootPath: realRoot,
        kind: 'managed',
        assetsDir,
        createdAt: now,
        updatedAt: now,
      }
      if (input.initReadme !== false) {
        await createMarkdownDoc(
          record,
          'README.md',
          `# ${record.name}\n\n${record.description || ''}\n`,
        )
      }
      this.records.set(id, record)
      await this.persist()
      return record
    })
  }

  /**
   * Mount an existing local directory as a portable knowledge base without writing metadata files into it.
   * Defaults `record.name` to the directory basename when `name` is omitted.
   * @param input - existing absolute directory path, optional name override, tags, and metadata.
   * @returns newly registered knowledge base record.
   */
  async mountLocal(input: {
    readonly name?: string
    readonly rootPath: string
    readonly description?: string
    readonly tags?: string | readonly string[]
    readonly assetsDir?: string
  }): Promise<KnowledgeBaseRecord> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      if (!isAbsolute(input.rootPath)) {
        throw new KbError('kb/bad-request', `Mounted path must be absolute: "${input.rootPath}"`, { rootPath: input.rootPath })
      }
      let realRoot: string
      try {
        realRoot = await realpath(resolve(input.rootPath))
        const info = await stat(realRoot)
        if (!info.isDirectory()) {
          throw new KbError('kb/path-unavailable', `Path is not a directory: "${input.rootPath}"`, { rootPath: input.rootPath })
        }
      } catch (error: unknown) {
        if (error instanceof KbError) throw error
        throw new KbError('kb/path-unavailable', `Directory does not exist or is unreadable: "${input.rootPath}"`, { rootPath: input.rootPath }, { cause: error })
      }
      const sameRoot = (a: string, b: string): boolean =>
        process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
      const duplicate = [...this.records.values()].find(item => sameRoot(item.rootPath, realRoot))
      if (duplicate !== undefined) {
        throw new KbError('kb/bad-request', `Directory is already registered as "${duplicate.name}"`, {
          kbId: duplicate.id,
          rootPath: realRoot,
        })
      }
      const assetsDir = normalizeAssetsDir(input.assetsDir, this.config.defaultAssetsDir)
      const folderName = basename(realRoot) || realRoot
      const resolvedName = input.name !== undefined && input.name.trim() !== '' ? input.name.trim() : folderName
      const now = Date.now()
      const id = `kb_${randomBytes(6).toString('hex')}` as KnowledgeBaseId
      const record: KnowledgeBaseRecord = {
        id,
        name: resolvedName,
        description: (input.description ?? '').trim(),
        tags: parseKnowledgeBaseTags(input.tags),
        rootPath: realRoot,
        kind: 'mounted',
        assetsDir,
        createdAt: now,
        updatedAt: now,
      }
      this.records.set(id, record)
      await this.persist()
      return record
    })
  }

  /**
   * Update mutable metadata (name, description, tags, assetsDir, or relocated mounted rootPath).
   * @param kbId - target knowledge base ID.
   * @param patch - fields to update.
   * @returns updated record.
   */
  async update(
    kbId: string,
    patch: {
      readonly name?: string
      readonly description?: string
      readonly tags?: string | readonly string[]
      readonly rootPath?: string
      readonly assetsDir?: string
    },
  ): Promise<KnowledgeBaseRecord> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const current = this.records.get(kbId as KnowledgeBaseId)
      if (current === undefined) {
        throw new KbError('kb/not-found', `Knowledge base not found: "${kbId}"`, { kbId })
      }
      let nextRoot = current.rootPath
      if (patch.rootPath !== undefined) {
        if (current.kind === 'managed') {
          throw new KbError('kb/bad-request', 'Cannot relocate rootPath of a managed knowledge base', { kbId })
        }
        if (!isAbsolute(patch.rootPath)) {
          throw new KbError('kb/bad-request', `rootPath must be absolute: "${patch.rootPath}"`, { rootPath: patch.rootPath })
        }
        try {
          nextRoot = await realpath(resolve(patch.rootPath))
          const info = await stat(nextRoot)
          if (!info.isDirectory()) {
            throw new KbError('kb/path-unavailable', `Path is not a directory: "${patch.rootPath}"`, { rootPath: patch.rootPath })
          }
        } catch (error: unknown) {
          if (error instanceof KbError) throw error
          throw new KbError('kb/path-unavailable', `Directory is unavailable: "${patch.rootPath}"`, { rootPath: patch.rootPath }, { cause: error })
        }
      }
      const nextName = patch.name !== undefined
        ? patch.name.trim()
        : patch.rootPath !== undefined && current.name === (basename(current.rootPath) || current.rootPath)
          ? (basename(nextRoot) || nextRoot)
          : current.name
      const updated: KnowledgeBaseRecord = {
        ...current,
        name: nextName,
        description: patch.description !== undefined ? patch.description.trim() : current.description,
        tags: patch.tags !== undefined ? parseKnowledgeBaseTags(patch.tags) : current.tags,
        rootPath: nextRoot,
        assetsDir: patch.assetsDir !== undefined ? normalizeAssetsDir(patch.assetsDir, current.assetsDir) : current.assetsDir,
        updatedAt: Date.now(),
      }
      const next = new Map(this.records).set(updated.id, updated)
      await this.store.save([...next.values()])
      this.records = next
      this.cachedSummaries.delete(updated.id)
      return updated
    })
  }

  /**
   * Unregister a knowledge base. Mounted folders are NEVER deleted from disk;
   * managed folders are deleted only when `deleteFiles: true` is explicitly passed.
   * @param kbId - knowledge base ID.
   * @param options - explicit deletion flag for managed knowledge bases.
   * @returns removed record and whether disk files were removed.
   */
  async remove(
    kbId: string,
    options: { readonly deleteFiles?: boolean } = {},
  ): Promise<{ readonly record: KnowledgeBaseRecord; readonly deletedFiles: boolean }> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      const record = this.records.get(kbId as KnowledgeBaseId)
      if (record === undefined) {
        throw new KbError('kb/not-found', `Knowledge base not found: "${kbId}"`, { kbId })
      }
      this.records.delete(record.id)
      await this.persist()

      let deletedFiles = false
      if (record.kind === 'managed' && options.deleteFiles === true) {
        try {
          const linkInfo = await lstat(record.rootPath)
          if (linkInfo.isSymbolicLink()) {
            throw new KbError('kb/path-outside-root', 'Refusing to recursively delete a symlinked managed directory', { kbId })
          }
          const realManagedRoot = await realpath(this.config.defaultRoot)
          const realTarget = await realpath(record.rootPath)
          if (realTarget === realManagedRoot || !isWithinRoot(realManagedRoot, realTarget)) {
            throw new KbError('kb/path-outside-root', 'Refusing to delete a directory outside defaultRoot', { kbId })
          }
          await rm(realTarget, { recursive: true, force: true })
          deletedFiles = true
        } catch (error: unknown) {
          const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
          if (code !== 'ENOENT') throw error
        }
      }
      return { record, deletedFiles }
    })
  }
}
