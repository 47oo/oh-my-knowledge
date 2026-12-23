import { access, constants, mkdir, readFile, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path'
import {
  DEFAULT_VISIBLE_EXTENSIONS,
  parseExtensionList,
  type KnowledgeAiPolicy,
} from '../shared/extension-policy.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile } from './fs-store.ts'

/** Runtime-editable plugin preferences persisted in `<storageDir>/settings.json`. */
export interface KnowledgeRuntimeSettings extends KnowledgeAiPolicy {
  /** Normalized lowercase extensions (or `*`) displayed in knowledge base directories and `kb_list`. */
  readonly visibleExtensions: readonly string[]
  /** Directory storing durable per-file version snapshots. */
  readonly versionsDir: string
  /** Maximum number of historical version snapshots retained per file. */
  readonly maxFileVersions: number
}

interface SettingsFile {
  readonly version: 1
  readonly visibleExtensions?: readonly string[]
  readonly aiOrganizeExtensions?: readonly string[]
  readonly aiEditExtensions?: readonly string[]
  readonly versionsDir?: string
  readonly maxFileVersions?: number
}

const DEFAULT_MAX_FILE_VERSIONS = 5
const MIN_FILE_VERSIONS = 1
const MAX_FILE_VERSIONS = 100

function normalizeCustomVersionsDir(raw: string, fallbackDir: string, baseResolveDir: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return fallbackDir
  if (trimmed.includes('\0')) {
    throw new KbError('kb/bad-request', 'Invalid version storage directory path')
  }
  return isAbsolute(trimmed) ? normalize(trimmed) : resolve(baseResolveDir, trimmed)
}

function parseMaxFileVersions(raw: number): number {
  if (!Number.isInteger(raw) || raw < MIN_FILE_VERSIONS || raw > MAX_FILE_VERSIONS) {
    throw new KbError(
      'kb/bad-request',
      `maxFileVersions must be an integer between ${MIN_FILE_VERSIONS} and ${MAX_FILE_VERSIONS}`,
    )
  }
  return raw
}

async function verifyWritableDirectory(dirPath: string): Promise<void> {
  try {
    await mkdir(dirPath, { recursive: true })
    const info = await stat(dirPath)
    if (!info.isDirectory()) {
      throw new KbError('kb/bad-request', `Version storage path is not a directory: "${dirPath}"`)
    }
    await access(dirPath, constants.R_OK | constants.W_OK)
  } catch (error: unknown) {
    if (error instanceof KbError) throw error
    throw new KbError(
      'kb/bad-request',
      `Version storage directory is not accessible or writable: "${dirPath}"`,
      { path: dirPath },
      { cause: error },
    )
  }
}

/**
 * Durable runtime settings store for oh-my-knowledge plugin preferences.
 * Persists user overrides in `<storageDir>/settings.json` on top of Cordis config defaults
 * so edits from the Plugins panel apply immediately without restarting the Host.
 */
export class KnowledgeSettingsStore {
  private readonly filePath: string
  private readonly baseResolveDir: string
  private readonly defaults: KnowledgeRuntimeSettings
  private current: KnowledgeRuntimeSettings
  private loaded = false
  private loadPromise: Promise<KnowledgeRuntimeSettings> | null = null
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(
    storageDir: string,
    defaults: KnowledgeAiPolicy & {
      readonly visibleExtensions?: readonly string[]
      readonly versionsDir?: string
      readonly maxFileVersions?: number
      /** Base directory used to resolve relative `versionsDir` values (defaults to `storageDir`). */
      readonly baseDir?: string
    },
  ) {
    this.filePath = join(storageDir, 'settings.json')
    this.baseResolveDir = defaults.baseDir ?? storageDir
    const resolvedVisibleExtensions = defaults.visibleExtensions !== undefined
      ? [...defaults.visibleExtensions]
      : [...DEFAULT_VISIBLE_EXTENSIONS]
    const resolvedVersionsDir = defaults.versionsDir ?? join(storageDir, 'versions')
    const resolvedMaxFileVersions = defaults.maxFileVersions ?? DEFAULT_MAX_FILE_VERSIONS
    this.defaults = {
      visibleExtensions: resolvedVisibleExtensions,
      aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
      aiEditExtensions: [...defaults.aiEditExtensions],
      versionsDir: resolvedVersionsDir,
      maxFileVersions: resolvedMaxFileVersions,
    }
    this.current = {
      visibleExtensions: [...resolvedVisibleExtensions],
      aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
      aiEditExtensions: [...defaults.aiEditExtensions],
      versionsDir: resolvedVersionsDir,
      maxFileVersions: resolvedMaxFileVersions,
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Return the current in-memory settings snapshot synchronously (safe for tool execution and system prompt assembly). */
  getSnapshot(): KnowledgeRuntimeSettings {
    return this.current
  }

  /** Return the schema/cordis.yml default settings used for reset operations. */
  getDefaults(): KnowledgeRuntimeSettings {
    return this.defaults
  }

  /** Load persisted user overrides from disk once (missing file keeps defaults). Serialized with `update` and `reset`. */
  load(): Promise<KnowledgeRuntimeSettings> {
    if (this.loaded) return Promise.resolve(this.current)
    if (this.loadPromise !== null) return this.loadPromise
    const pending = this.enqueue(() => this.loadFromDiskIfNeeded()).finally(() => {
      if (this.loadPromise === pending) {
        this.loadPromise = null
      }
    })
    this.loadPromise = pending
    return pending
  }

  private async loadFromDiskIfNeeded(): Promise<KnowledgeRuntimeSettings> {
    if (this.loaded) return this.current
    let raw: string
    try {
      raw = await readFile(this.filePath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loaded = true
        return this.current
      }
      throw error
    }

    try {
      const parsed = JSON.parse(raw) as Partial<SettingsFile>
      const visibleExtensions = Array.isArray(parsed.visibleExtensions)
        ? parseExtensionList(parsed.visibleExtensions.filter((x): x is string => typeof x === 'string'))
        : [...this.defaults.visibleExtensions]
      const aiOrganizeExtensions = Array.isArray(parsed.aiOrganizeExtensions)
        ? parseExtensionList(parsed.aiOrganizeExtensions.filter((x): x is string => typeof x === 'string'))
        : [...this.defaults.aiOrganizeExtensions]
      const aiEditExtensions = Array.isArray(parsed.aiEditExtensions)
        ? parseExtensionList(
          parsed.aiEditExtensions.filter((x): x is string => typeof x === 'string'),
          { rejectBinary: true },
        )
        : [...this.defaults.aiEditExtensions]
      const versionsDir = typeof parsed.versionsDir === 'string'
        ? normalizeCustomVersionsDir(parsed.versionsDir, this.defaults.versionsDir, this.baseResolveDir)
        : this.defaults.versionsDir
      const maxFileVersions = typeof parsed.maxFileVersions === 'number'
        ? parseMaxFileVersions(parsed.maxFileVersions)
        : this.defaults.maxFileVersions
      this.current = { visibleExtensions, aiOrganizeExtensions, aiEditExtensions, versionsDir, maxFileVersions }
    } catch (_corruptSettings) {
      // Keep safe defaults if a hand-edited settings file contains invalid JSON or disallowed values.
      this.current = {
        visibleExtensions: [...this.defaults.visibleExtensions],
        aiOrganizeExtensions: [...this.defaults.aiOrganizeExtensions],
        aiEditExtensions: [...this.defaults.aiEditExtensions],
        versionsDir: this.defaults.versionsDir,
        maxFileVersions: this.defaults.maxFileVersions,
      }
    }
    this.loaded = true
    return this.current
  }

  /**
   * Validate, apply, and persist updated plugin settings (visible directory types, AI extension policies, and version history options).
   * @param patch - partial settings patch; empty `versionsDir` resets to the configured default path.
   * @returns newly effective settings snapshot.
   */
  update(patch: {
    readonly visibleExtensions?: string | readonly string[]
    readonly aiOrganizeExtensions?: string | readonly string[]
    readonly aiEditExtensions?: string | readonly string[]
    readonly versionsDir?: string
    readonly maxFileVersions?: number
  }): Promise<KnowledgeRuntimeSettings> {
    return this.enqueue(async () => {
      await this.loadFromDiskIfNeeded()
      let visibleExtensions = this.current.visibleExtensions
      let aiOrganizeExtensions = this.current.aiOrganizeExtensions
      let aiEditExtensions = this.current.aiEditExtensions
      let versionsDir = this.current.versionsDir
      let maxFileVersions = this.current.maxFileVersions
      try {
        if (patch.visibleExtensions !== undefined) {
          visibleExtensions = parseExtensionList(patch.visibleExtensions)
        }
        if (patch.aiOrganizeExtensions !== undefined) {
          aiOrganizeExtensions = parseExtensionList(patch.aiOrganizeExtensions)
        }
        if (patch.aiEditExtensions !== undefined) {
          aiEditExtensions = parseExtensionList(patch.aiEditExtensions, { rejectBinary: true })
        }
        if (patch.versionsDir !== undefined) {
          versionsDir = normalizeCustomVersionsDir(patch.versionsDir, this.defaults.versionsDir, this.baseResolveDir)
        }
        if (patch.maxFileVersions !== undefined) {
          maxFileVersions = parseMaxFileVersions(patch.maxFileVersions)
        }
      } catch (error: unknown) {
        if (error instanceof KbError) throw error
        throw new KbError('kb/bad-request', error instanceof Error ? error.message : String(error))
      }

      if (patch.versionsDir !== undefined) {
        await verifyWritableDirectory(versionsDir)
      }

      const next: KnowledgeRuntimeSettings = {
        visibleExtensions,
        aiOrganizeExtensions,
        aiEditExtensions,
        versionsDir,
        maxFileVersions,
      }
      await this.persist(next)
      this.current = next
      return this.current
    })
  }

  /** Restore schema/cordis.yml defaults and persist them cleanly. */
  reset(): Promise<KnowledgeRuntimeSettings> {
    return this.enqueue(async () => {
      const next: KnowledgeRuntimeSettings = {
        visibleExtensions: [...this.defaults.visibleExtensions],
        aiOrganizeExtensions: [...this.defaults.aiOrganizeExtensions],
        aiEditExtensions: [...this.defaults.aiEditExtensions],
        versionsDir: this.defaults.versionsDir,
        maxFileVersions: this.defaults.maxFileVersions,
      }
      await this.persist(next)
      this.current = next
      this.loaded = true
      return this.current
    })
  }

  private async persist(settings: KnowledgeRuntimeSettings): Promise<void> {
    const payload: SettingsFile = {
      version: 1,
      visibleExtensions: [...settings.visibleExtensions],
      aiOrganizeExtensions: [...settings.aiOrganizeExtensions],
      aiEditExtensions: [...settings.aiEditExtensions],
      versionsDir: settings.versionsDir,
      maxFileVersions: settings.maxFileVersions,
    }
    await mkdir(dirname(this.filePath), { recursive: true })
    await atomicWriteFile(this.filePath, JSON.stringify(payload, null, 2) + '\n')
  }
}
