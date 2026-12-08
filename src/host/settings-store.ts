import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { parseExtensionList, type KnowledgeAiPolicy } from '../shared/extension-policy.ts'
import { KbError } from './errors.ts'
import { atomicWriteFile } from './fs-store.ts'

interface SettingsFile {
  readonly version: 1
  readonly aiOrganizeExtensions?: readonly string[]
  readonly aiEditExtensions?: readonly string[]
}

/**
 * Durable runtime settings store for oh-my-knowledge plugin preferences.
 * Persists user overrides in `<storageDir>/settings.json` on top of Cordis config defaults
 * so edits from the Plugins panel apply immediately without restarting the Host.
 */
export class KnowledgeSettingsStore {
  private readonly filePath: string
  private readonly defaults: KnowledgeAiPolicy
  private current: KnowledgeAiPolicy
  private loaded = false
  private loadPromise: Promise<KnowledgeAiPolicy> | null = null
  private writeQueue: Promise<unknown> = Promise.resolve()

  constructor(storageDir: string, defaults: KnowledgeAiPolicy) {
    this.filePath = join(storageDir, 'settings.json')
    this.defaults = {
      aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
      aiEditExtensions: [...defaults.aiEditExtensions],
    }
    this.current = {
      aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
      aiEditExtensions: [...defaults.aiEditExtensions],
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  /** Return the current in-memory policy snapshot synchronously (safe for tool execution and system prompt assembly). */
  getSnapshot(): KnowledgeAiPolicy {
    return this.current
  }

  /** Return the schema/cordis.yml default policy used for reset operations. */
  getDefaults(): KnowledgeAiPolicy {
    return this.defaults
  }

  /** Load persisted user overrides from disk once (missing file keeps defaults). Serialized with `update` and `reset`. */
  load(): Promise<KnowledgeAiPolicy> {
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

  private async loadFromDiskIfNeeded(): Promise<KnowledgeAiPolicy> {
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
      const aiOrganizeExtensions = Array.isArray(parsed.aiOrganizeExtensions)
        ? parseExtensionList(parsed.aiOrganizeExtensions.filter((x): x is string => typeof x === 'string'))
        : [...this.defaults.aiOrganizeExtensions]
      const aiEditExtensions = Array.isArray(parsed.aiEditExtensions)
        ? parseExtensionList(
          parsed.aiEditExtensions.filter((x): x is string => typeof x === 'string'),
          { rejectBinary: true },
        )
        : [...this.defaults.aiEditExtensions]
      this.current = { aiOrganizeExtensions, aiEditExtensions }
    } catch (_corruptSettings) {
      // Keep safe defaults if a hand-edited settings file contains invalid JSON or disallowed extensions.
      this.current = {
        aiOrganizeExtensions: [...this.defaults.aiOrganizeExtensions],
        aiEditExtensions: [...this.defaults.aiEditExtensions],
      }
    }
    this.loaded = true
    return this.current
  }

  /**
   * Validate, apply, and persist updated AI extension policies.
   * @param patch - partial extension lists as strings or string arrays.
   * @returns newly effective policy snapshot.
   */
  update(patch: {
    readonly aiOrganizeExtensions?: string | readonly string[]
    readonly aiEditExtensions?: string | readonly string[]
  }): Promise<KnowledgeAiPolicy> {
    return this.enqueue(async () => {
      await this.loadFromDiskIfNeeded()
      let aiOrganizeExtensions = this.current.aiOrganizeExtensions
      let aiEditExtensions = this.current.aiEditExtensions
      try {
        if (patch.aiOrganizeExtensions !== undefined) {
          aiOrganizeExtensions = parseExtensionList(patch.aiOrganizeExtensions)
        }
        if (patch.aiEditExtensions !== undefined) {
          aiEditExtensions = parseExtensionList(patch.aiEditExtensions, { rejectBinary: true })
        }
      } catch (error: unknown) {
        throw new KbError('kb/bad-request', error instanceof Error ? error.message : String(error))
      }

      const next: KnowledgeAiPolicy = {
        aiOrganizeExtensions,
        aiEditExtensions,
      }
      await this.persist(next)
      this.current = next
      return this.current
    })
  }

  /** Restore schema/cordis.yml defaults and persist them cleanly. */
  reset(): Promise<KnowledgeAiPolicy> {
    return this.enqueue(async () => {
      const next: KnowledgeAiPolicy = {
        aiOrganizeExtensions: [...this.defaults.aiOrganizeExtensions],
        aiEditExtensions: [...this.defaults.aiEditExtensions],
      }
      await this.persist(next)
      this.current = next
      this.loaded = true
      return this.current
    })
  }

  private async persist(policy: KnowledgeAiPolicy): Promise<void> {
    const payload: SettingsFile = {
      version: 1,
      aiOrganizeExtensions: [...policy.aiOrganizeExtensions],
      aiEditExtensions: [...policy.aiEditExtensions],
    }
    await mkdir(dirname(this.filePath), { recursive: true })
    await atomicWriteFile(this.filePath, JSON.stringify(payload, null, 2) + '\n')
  }
}
