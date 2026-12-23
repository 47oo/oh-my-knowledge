import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import { KbEditorSessionService } from './agent/kb-session.ts'
import { KbSessionStateService } from './agent/projection.ts'
import { installMainChatQaBinding } from './agent/qa-binding.ts'
import { resolveOptionalOfficeKit, SourceExtractorService } from './extract/service.ts'
import { Config, resolveKnowledgeConfig, type KnowledgePluginConfig, type ResolvedKnowledgeConfig } from './host/config.ts'
import { KbError, KbToolError } from './host/errors.ts'
import { KnowledgeEventBus } from './host/events-stream.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from './host/registry.ts'
import { registerHostTransport } from './host/rpc.ts'
import { KnowledgeSettingsStore } from './host/settings-store.ts'
import { KbUndoLog } from './host/undo-log.ts'
import { PluginUpdaterService } from './host/updater.ts'
import { FileVersionStore } from './host/version-store.ts'
import { KnowledgeWatcher } from './host/watcher.ts'
import { LocalKnowledgeIndex } from './search/local-index.ts'
import type { DocPath } from './shared/types.ts'

export { Config, KbError, KbToolError }
export type { KnowledgePluginConfig, ResolvedKnowledgeConfig }

/** Stable Cordis plugin name. */
export const name = 'oh-my-knowledge'

/** Services required before activating Host plugin logic. */
export const inject = ['sessionProjections']

/**
 * Read the plugin version from this package's own `package.json` so Host diagnostics and update checks
 * stay synchronized with release bumps across both source (`src/index.ts`) and bundled (`lib/index.js`) runs.
 * @returns Package semver string, or `'0.0.0'` if the manifest cannot be read.
 */
export function readPluginPackageVersion(): string {
  let raw: string
  try {
    raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  } catch (_readError) {
    return '0.0.0'
  }
  let parsed: { version?: unknown }
  try {
    parsed = JSON.parse(raw) as { version?: unknown }
  } catch (_parseError) {
    return '0.0.0'
  }
  if (typeof parsed.version === 'string' && parsed.version.trim() !== '') {
    return parsed.version.trim()
  }
  return '0.0.0'
}

const PLUGIN_VERSION = readPluginPackageVersion()

function resolveDshHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.DSH_HOME && env.DSH_HOME.trim() !== ''
    ? resolve(env.DSH_HOME.trim())
    : join(homedir(), '.dsh')
}

/**
 * Mount the oh-my-knowledge Host plugin.
 * Initializes the portable KB registry, extractor cache, incremental search index, session projection,
 * main-Chat Q&A read-only tools, isolated KB editor sessions, undo log, watcher, RPC channel, and Fetch routes.
 * @param ctx - Cordis plugin context.
 * @param input - Validated plugin configuration.
 */
export async function apply(ctx: Context, input: Partial<KnowledgePluginConfig> = {}): Promise<void> {
  const config = resolveKnowledgeConfig(input)
  const readyAt = Date.now()
  const dshHome = resolveDshHome()
  const storageDir = join(dshHome, 'storage', 'oh-my-knowledge')
  const registryPath = join(storageDir, 'registry.json')
  const cacheDir = join(dshHome, 'cache', 'oh-my-knowledge')
  const settings = new KnowledgeSettingsStore(storageDir, {
    visibleExtensions: config.visibleExtensions,
    aiOrganizeExtensions: config.aiOrganizeExtensions,
    aiEditExtensions: config.aiEditExtensions,
    versionsDir: config.versionsDir,
    maxFileVersions: config.maxFileVersions,
    baseDir: dshHome,
  })
  const loadVisibleExtensions = async () => (await settings.load()).visibleExtensions
  const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(registryPath), loadVisibleExtensions)
  const extractor = new SourceExtractorService(cacheDir, config, () => resolveOptionalOfficeKit(ctx))
  const searchIndex = new LocalKnowledgeIndex(registry, extractor, loadVisibleExtensions)
  const undoLog = new KbUndoLog(cacheDir)
  const versions = new FileVersionStore({
    getVersionsDir: async () => (await settings.load()).versionsDir,
    getMaxVersions: async () => (await settings.load()).maxFileVersions,
    autoCoalesceMs: config.versionAutoCoalesceMs,
    maxFileBytes: config.maxSourceFileBytes,
  })
  const updater = new PluginUpdaterService(ctx, { pluginVersion: PLUGIN_VERSION, storageDir, cacheDir })
  const sessionState = await KbSessionStateService.register(ctx)

  const events = new KnowledgeEventBus()
  let disposed = false
  const backgroundTasks = new Set<Promise<unknown>>()

  const trackTask = (task: Promise<unknown>): void => {
    backgroundTasks.add(task)
    void task.finally(() => {
      backgroundTasks.delete(task)
    })
  }

  const syncPath = (kbId: string, path?: string) => {
    if (disposed) return
    const task = registry.get(kbId).then(
      kb => (disposed ? undefined : path !== undefined ? searchIndex.syncFile(kb, path as DocPath, true) : searchIndex.syncKnowledgeBase(kb)),
      () => undefined,
    )
    trackTask(task)
  }

  const watcher = new KnowledgeWatcher(
    events,
    config.watchDebounceMs,
    (kbId, path) => syncPath(kbId, path),
    () => settings.getSnapshot().visibleExtensions,
  )
  const kbSessions = new KbEditorSessionService(ctx, storageDir, {
    registry,
    undoLog,
    versions,
    events,
    watcher,
    sessionState,
    getAiPolicy: () => settings.load(),
    maxDeleteBackupBytes: config.maxSourceFileBytes,
    onDocumentChanged: (kbId, path) => syncPath(kbId, path),
  })

  installMainChatQaBinding(ctx, {
    registry,
    extractor,
    searchIndex,
    sessionState,
    getAiPolicy: () => settings.getSnapshot(),
    loadAiPolicy: () => settings.load(),
    getVisibleExtensions: () => settings.getSnapshot().visibleExtensions,
    loadVisibleExtensions,
  })
  trackTask(settings.load().catch(() => undefined))
  trackTask(registry.preload().catch(() => undefined))

  // Ordered teardown: stop admission, drain owned editor sessions and tracked background tasks,
  // then close watcher and event bus so in-flight tool writes settle while dependencies stay usable.
  ctx.effect(() => async () => {
    disposed = true
    await updater.dispose()
    await kbSessions.disposeAll()
    await Promise.allSettled([...backgroundTasks])
    await versions.dispose()
    watcher.close()
    events.close()
  }, 'oh-my-knowledge: ordered host shutdown')

  registerHostTransport(ctx, {
    pluginVersion: PLUGIN_VERSION,
    readyAt,
    config,
    settings,
    registry,
    extractor,
    searchIndex,
    sessionState,
    kbSessions,
    undoLog,
    versions,
    updater,
    events,
    watcher,
    onDocumentChanged: syncPath,
  })
}
