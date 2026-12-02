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
import { KbUndoLog } from './host/undo-log.ts'
import { KnowledgeWatcher } from './host/watcher.ts'
import { LocalKnowledgeIndex } from './search/local-index.ts'
import type { DocPath } from './shared/types.ts'

export { Config, KbError, KbToolError }
export type { KnowledgePluginConfig, ResolvedKnowledgeConfig }

/** Stable Cordis plugin name. */
export const name = 'oh-my-knowledge'

/** Services required before activating Host plugin logic. */
export const inject: string[] = []

const PLUGIN_VERSION = '0.1.0'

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
export function apply(ctx: Context, input: Partial<KnowledgePluginConfig> = {}): void {
  const config = resolveKnowledgeConfig(input)
  const readyAt = Date.now()
  const dshHome = resolveDshHome()
  const storageDir = join(dshHome, 'storage', 'oh-my-knowledge')
  const registryPath = join(storageDir, 'registry.json')
  const cacheDir = join(dshHome, 'cache', 'oh-my-knowledge')
  const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(registryPath))
  const extractor = new SourceExtractorService(cacheDir, config, () => resolveOptionalOfficeKit(ctx))
  const searchIndex = new LocalKnowledgeIndex(registry, extractor)
  const undoLog = new KbUndoLog(cacheDir)
  const sessionState = new KbSessionStateService()
  sessionState.register(ctx)

  const events = new KnowledgeEventBus()

  const syncPath = (kbId: string, path?: string) => {
    void registry.get(kbId).then(
      kb => (path !== undefined ? searchIndex.syncFile(kb, path as DocPath, true) : searchIndex.syncKnowledgeBase(kb)),
      () => undefined,
    )
  }

  const watcher = new KnowledgeWatcher(events, config.watchDebounceMs, (kbId, path) => syncPath(kbId, path))
  const kbSessions = new KbEditorSessionService(ctx, storageDir, {
    registry,
    undoLog,
    events,
    watcher,
    sessionState,
    onDocumentChanged: (kbId, path) => syncPath(kbId, path),
  })

  installMainChatQaBinding(ctx, {
    registry,
    extractor,
    searchIndex,
    sessionState,
  })
  void registry.preload().catch(() => undefined)

  ctx.effect(() => () => {
    watcher.close()
    events.close()
  }, 'oh-my-knowledge: watcher and events')

  registerHostTransport(ctx, {
    pluginVersion: PLUGIN_VERSION,
    readyAt,
    config,
    registry,
    extractor,
    searchIndex,
    sessionState,
    kbSessions,
    undoLog,
    events,
    watcher,
    onDocumentChanged: syncPath,
  })
}
