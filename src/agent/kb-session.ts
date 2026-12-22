import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection, type Agent, type AgentHandle, type AgentOptions } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { KnowledgeEventBus } from '../host/events-stream.ts'
import { KbError } from '../host/errors.ts'
import { atomicWriteFile } from '../host/fs-store.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { KbUndoLog } from '../host/undo-log.ts'
import type { FileVersionStore } from '../host/version-store.ts'
import type { KnowledgeWatcher } from '../host/watcher.ts'
import type { KnowledgeAiPolicy } from '../shared/extension-policy.ts'
import { normalizeRelativePath } from '../shared/path.ts'
import type { DocPath, KnowledgeBaseId } from '../shared/types.ts'
import { createKbEditorWriteTools } from './editor-tools.ts'
import type { KbEditorContext, KbSessionStateService } from './projection.ts'

interface KbSessionMapFile {
  readonly version: 1
  readonly activeByKb: Record<string, string>
  readonly historyByKb: Record<string, string[]>
  readonly activeByKbFile?: Record<string, Record<string, string>>
  readonly historyByKbFile?: Record<string, Record<string, string[]>>
}

type KbSessionResult = {
  readonly sessionId: SessionId
  readonly history: readonly SessionId[]
}

const MAX_IDLE_EDITOR_HANDLES = 8

interface OwnedEditorHandle {
  readonly kbId: KnowledgeBaseId
  docPath?: DocPath
  detached?: boolean
  readonly handle: AgentHandle
}

function tryNormalizePersistedPath(rawPath: string): DocPath | null {
  try {
    return normalizeRelativePath(rawPath)
  } catch (_invalidPath) {
    // Malformed path in persisted kb-sessions.json: ignore entry so valid session bindings still load.
    return null
  }
}

function normalizeOptionalDocPath(raw: string | undefined): DocPath | undefined {
  if (raw === undefined) return undefined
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

function scopeKeyOf(kbId: KnowledgeBaseId, docPath?: DocPath): string {
  return docPath === undefined ? `${kbId}\0` : `${kbId}\0${docPath}`
}

function matchesPathOrDescendant(candidate: DocPath, prefix: DocPath): boolean {
  return candidate === prefix || candidate.startsWith(`${prefix}/`)
}

function rewritePathPrefix(candidate: DocPath, fromPrefix: DocPath, toPrefix: DocPath): DocPath {
  if (candidate === fromPrefix) return toPrefix
  if (candidate.startsWith(`${fromPrefix}/`)) {
    return `${toPrefix}${candidate.slice(fromPrefix.length)}` as DocPath
  }
  return candidate
}

function isUnsupportedSideOriginError(error: unknown): boolean {
  return error instanceof Error && /session header origin must be "subagent"/i.test(error.message)
}

interface AgentDefaultModelLike {
  currentSelection(): {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: AgentOptions['reasoningEffort']
  }
}

interface AgentPresetsLike {
  resolve(id?: string): Promise<{ readonly id: string }>
  mount(ctx: Context, id?: string): Promise<{ readonly id: string }>
}

interface EditorPresetComposition {
  readonly agentPreset?: string
  readonly mount: (agentCtx: Context) => Promise<void>
}

/**
 * Manages Knowledge Base AI editing Sessions (`origin: 'side'` on DSH >=0.2.3, omitted on DSH <=0.2.2)
 * using DSH's default Agent preset so external plugins, skills, MCP, and standard tools work just like
 * a regular new conversation, with KB write tools overlaid onto `agent.ctx`.
 */
export class KbEditorSessionService {
  private activeByKb = new Map<KnowledgeBaseId, SessionId>()
  private historyByKb = new Map<KnowledgeBaseId, SessionId[]>()
  private activeByKbFile = new Map<KnowledgeBaseId, Map<DocPath, SessionId>>()
  private historyByKbFile = new Map<KnowledgeBaseId, Map<DocPath, SessionId[]>>()
  private readonly ownedHandles = new Map<SessionId, OwnedEditorHandle>()
  private readonly inflightByScope = new Map<string, Promise<KbSessionResult>>()
  private readonly attachedContexts = new WeakSet<Context>()
  private supportsSideOrigin = true
  private loaded = false
  private disposed = false
  private writeQueue: Promise<unknown> = Promise.resolve()
  private readonly storePath: string

  constructor(
    private readonly ctx: Context,
    storageDir: string,
    private readonly deps: {
      readonly registry: KnowledgeBaseRegistry
      readonly undoLog: KbUndoLog
      readonly versions?: FileVersionStore
      readonly events: KnowledgeEventBus
      readonly watcher: KnowledgeWatcher
      readonly sessionState: KbSessionStateService
      readonly getAiPolicy?: () => KnowledgeAiPolicy | Promise<KnowledgeAiPolicy>
      readonly maxDeleteBackupBytes?: number
      readonly onDocumentChanged?: (kbId: KnowledgeBaseId, path?: DocPath) => void
    },
  ) {
    this.storePath = join(storageDir, 'kb-sessions.json')
    this.installLifecycleHooks()
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn)
    this.writeQueue = next.then(() => undefined, () => undefined)
    return next
  }

  private installLifecycleHooks(): void {
    this.ctx.on('agent/created', ({ agent }) => {
      const state = this.deps.sessionState.stateOf(agent.session)
      if (state.mode === 'kb-editor' && state.editorKbId !== null) {
        this.attachEditorTools(agent.ctx, agent.session.id, state.editorKbId as KnowledgeBaseId)
      }
      return undefined
    })

    this.ctx.on('agent/disposed', ({ agent }) => {
      this.ownedHandles.delete(agent.session.id)
    })
  }

  /** Stop admitting new editor sessions and await disposal of every owned AgentHandle. */
  async disposeAll(): Promise<void> {
    this.disposed = true
    await this.writeQueue
    await this.releaseHandles(() => true)
  }

  private async releaseHandles(matches: (id: SessionId, entry: OwnedEditorHandle) => boolean): Promise<void> {
    const disposals: Promise<void>[] = []
    for (const [id, entry] of this.ownedHandles) {
      if (!matches(id, entry)) continue
      this.ownedHandles.delete(id)
      disposals.push(entry.handle.dispose())
    }
    const results = await Promise.allSettled(disposals)
    for (const result of results) {
      if (result.status === 'rejected') this.ctx.logger.warn('Could not dispose knowledge base agent', result.reason)
    }
  }

  /** Removal is serialized with create/resume so an in-flight agent cannot outlive its KB. */
  disposeForKnowledgeBase(kbId: KnowledgeBaseId): Promise<void> {
    return this.enqueue(async () => {
      await this.ensureLoaded()
      this.activeByKb.delete(kbId)
      this.historyByKb.delete(kbId)
      this.activeByKbFile.delete(kbId)
      this.historyByKbFile.delete(kbId)
      await this.releaseHandles((_id, entry) => entry.kbId === kbId)
      await this.persist()
    })
  }

  private touchOwnedHandle(sessionId: SessionId): void {
    const existing = this.ownedHandles.get(sessionId)
    if (existing === undefined) return
    this.ownedHandles.delete(sessionId)
    this.ownedHandles.set(sessionId, existing)
  }

  private async evictExcessIdleHandles(protectedSessionId?: SessionId): Promise<void> {
    const idleCandidates: SessionId[] = []
    for (const [id, entry] of this.ownedHandles) {
      if (entry.detached) continue
      if (entry.handle.agent.status === 'running') continue
      idleCandidates.push(id)
    }
    const excess = idleCandidates.length - MAX_IDLE_EDITOR_HANDLES
    if (excess <= 0) return

    const toEvict = new Set<SessionId>()
    for (const id of idleCandidates) {
      if (toEvict.size >= excess) break
      if (id === protectedSessionId) continue
      toEvict.add(id)
    }
    if (toEvict.size === 0) return
    await this.releaseHandles(id => toEvict.has(id))
  }

  /**
   * Migrate per-file session bindings when a file or folder is renamed or moved inside a knowledge base.
   * Rewrites both exact path matches and all descendant paths under a moved directory.
   * Rolls back in-memory maps if persisting `kb-sessions.json` fails.
   * @param kbId - owning knowledge base ID.
   * @param fromPath - previous POSIX relative path.
   * @param toPath - new POSIX relative path.
   */
  renamePath(kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath): Promise<void> {
    if (this.disposed) return Promise.resolve()
    let from: DocPath | undefined
    let to: DocPath | undefined
    try {
      from = normalizeOptionalDocPath(fromPath)
      to = normalizeOptionalDocPath(toPath)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    if (from === undefined || to === undefined || from === to) return Promise.resolve()

    return this.enqueue(async () => {
      if (this.disposed) return
      await this.ensureLoaded()
      if (this.disposed) return

      const activeMap = this.activeByKbFile.get(kbId)
      const historyMap = this.historyByKbFile.get(kbId)
      const prevActiveSnapshot = activeMap !== undefined ? new Map(activeMap) : undefined
      const prevHistorySnapshot = historyMap !== undefined
        ? new Map([...historyMap.entries()].map(([k, ids]) => [k, [...ids]]))
        : undefined

      let changed = false
      const overwrittenSessionIds = new Set<SessionId>()

      if (activeMap !== undefined) {
        const moved: Array<[DocPath, DocPath, SessionId]> = []
        for (const [path, sessionId] of activeMap) {
          if (matchesPathOrDescendant(path, from)) {
            moved.push([path, rewritePathPrefix(path, from, to), sessionId])
          }
        }
        if (moved.length > 0) {
          changed = true
          const movedIds = new Set(moved.map(([, , id]) => id))
          for (const [oldPath] of moved) {
            activeMap.delete(oldPath)
          }
          for (const [, nextPath, sessionId] of moved) {
            const displaced = activeMap.get(nextPath)
            if (displaced !== undefined && !movedIds.has(displaced)) {
              overwrittenSessionIds.add(displaced)
            }
            activeMap.set(nextPath, sessionId)
          }
        }
      }

      if (historyMap !== undefined) {
        const moved: Array<[DocPath, DocPath, SessionId[]]> = []
        for (const [path, ids] of historyMap) {
          if (matchesPathOrDescendant(path, from)) {
            moved.push([path, rewritePathPrefix(path, from, to), ids])
          }
        }
        if (moved.length > 0) {
          changed = true
          const movedIds = new Set(moved.flatMap(([, , ids]) => ids))
          for (const [oldPath] of moved) {
            historyMap.delete(oldPath)
          }
          for (const [, nextPath, ids] of moved) {
            const displaced = historyMap.get(nextPath)
            if (displaced !== undefined) {
              for (const id of displaced) {
                if (!movedIds.has(id)) overwrittenSessionIds.add(id)
              }
            }
            historyMap.set(nextPath, ids)
          }
        }
      }

      if (changed) {
        try {
          await this.persist()
        } catch (error) {
          if (prevActiveSnapshot === undefined) this.activeByKbFile.delete(kbId)
          else this.activeByKbFile.set(kbId, prevActiveSnapshot)
          if (prevHistorySnapshot === undefined) this.historyByKbFile.delete(kbId)
          else this.historyByKbFile.set(kbId, prevHistorySnapshot)
          throw error
        }
      }

      for (const entry of this.ownedHandles.values()) {
        if (entry.kbId === kbId && entry.docPath !== undefined && matchesPathOrDescendant(entry.docPath, from)) {
          entry.docPath = rewritePathPrefix(entry.docPath, from, to)
        }
      }

      if (overwrittenSessionIds.size > 0) {
        await this.releaseHandles((id, entry) => entry.kbId === kbId && overwrittenSessionIds.has(id))
      }
    })
  }

  /**
   * Remove per-file session bindings and release their owned AgentHandles when a file or folder is deleted.
   * When `options.keepSessionId` is supplied (for an AI tool deleting its own file mid-turn), that handle stays
   * alive until plugin teardown instead of self-disposing during its active tool execution.
   * Rolls back in-memory maps if persisting `kb-sessions.json` fails.
   * @param kbId - owning knowledge base ID.
   * @param path - deleted POSIX relative file or directory path.
   * @param options - optional handle exemption for the currently executing session.
   */
  deletePath(
    kbId: KnowledgeBaseId,
    path: DocPath,
    options?: { readonly keepSessionId?: SessionId },
  ): Promise<void> {
    if (this.disposed) return Promise.resolve()
    let target: DocPath | undefined
    try {
      target = normalizeOptionalDocPath(path)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    if (target === undefined) return Promise.resolve()

    return this.enqueue(async () => {
      if (this.disposed) return
      await this.ensureLoaded()
      if (this.disposed) return

      const activeMap = this.activeByKbFile.get(kbId)
      const historyMap = this.historyByKbFile.get(kbId)
      const prevActiveSnapshot = activeMap !== undefined ? new Map(activeMap) : undefined
      const prevHistorySnapshot = historyMap !== undefined
        ? new Map([...historyMap.entries()].map(([k, ids]) => [k, [...ids]]))
        : undefined

      let changed = false
      const removedIds = new Set<SessionId>()

      if (activeMap !== undefined) {
        for (const [entryPath, sessionId] of [...activeMap.entries()]) {
          if (matchesPathOrDescendant(entryPath, target)) {
            activeMap.delete(entryPath)
            removedIds.add(sessionId)
            changed = true
          }
        }
        if (activeMap.size === 0) {
          this.activeByKbFile.delete(kbId)
        }
      }

      if (historyMap !== undefined) {
        for (const [entryPath, ids] of [...historyMap.entries()]) {
          if (matchesPathOrDescendant(entryPath, target)) {
            historyMap.delete(entryPath)
            for (const id of ids) removedIds.add(id)
            changed = true
          }
        }
        if (historyMap.size === 0) {
          this.historyByKbFile.delete(kbId)
        }
      }

      if (changed) {
        try {
          await this.persist()
        } catch (error) {
          if (prevActiveSnapshot === undefined) this.activeByKbFile.delete(kbId)
          else this.activeByKbFile.set(kbId, prevActiveSnapshot)
          if (prevHistorySnapshot === undefined) this.historyByKbFile.delete(kbId)
          else this.historyByKbFile.set(kbId, prevHistorySnapshot)
          throw error
        }
      }

      const keepSessionId = options?.keepSessionId
      if (keepSessionId !== undefined) {
        const kept = this.ownedHandles.get(keepSessionId)
        if (kept !== undefined && kept.kbId === kbId && kept.docPath !== undefined && matchesPathOrDescendant(kept.docPath, target)) {
          kept.docPath = undefined
          kept.detached = true
        }
      }

      await this.releaseHandles((id, entry) => {
        if (entry.kbId !== kbId) return false
        if (keepSessionId !== undefined && id === keepSessionId) return false
        if (removedIds.has(id)) return true
        return entry.docPath !== undefined && matchesPathOrDescendant(entry.docPath, target)
      })
    })
  }

  private resolveDefaultAgentOptions(): AgentOptions | undefined {
    const readSelection = () => {
      const defaults = this.ctx.get('agentDefaultModel' as never) as AgentDefaultModelLike | undefined
      if (defaults === undefined || typeof defaults.currentSelection !== 'function') return undefined
      return defaults.currentSelection()
    }
    if (readSelection() === undefined) return undefined
    // Mirror SessionController: a Session without a recorded model/selection follows live default-model changes.
    return {
      get provider() { return readSelection()?.provider },
      get model() { return readSelection()?.model },
      get reasoningEffort() { return readSelection()?.reasoningEffort },
    }
  }

  private installEditorModelSelection(agentCtx: Context): void {
    if (typeof agentCtx.on === 'function') {
      installModelSelection(agentCtx)
    }
  }

  /**
   * Mirror `ApiSessionAgentController.composeAgent(undefined)` so KB editor sessions mount
   * the same default Agent preset (skills, MCP, external plugins, standard tools) as ordinary
   * new conversations, falling back cleanly when a deployment composes no preset roster.
   */
  private async composeEditorPreset(): Promise<EditorPresetComposition> {
    const presets = this.ctx.get('agentPresets' as never) as AgentPresetsLike | undefined
    if (presets === undefined || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
      return { mount: async () => {} }
    }
    try {
      const resolved = await presets.resolve(undefined)
      return {
        agentPreset: resolved.id,
        mount: async (agentCtx: Context) => {
          await presets.mount(agentCtx, resolved.id)
        },
      }
    } catch (error: unknown) {
      this.ctx.logger?.warn?.('Could not resolve default agent preset for KB editor session; continuing with root composition', error)
      return { mount: async () => {} }
    }
  }

  private attachEditorTools(agentCtx: Context, sessionId: SessionId, kbId: KnowledgeBaseId): void {
    if (this.attachedContexts.has(agentCtx)) return
    this.attachedContexts.add(agentCtx)

    const tools = createKbEditorWriteTools({
      kbId,
      registry: this.deps.registry,
      undoLog: this.deps.undoLog,
      events: this.deps.events,
      watcher: this.deps.watcher,
      getAiPolicy: this.deps.getAiPolicy,
      maxDeleteBackupBytes: this.deps.maxDeleteBackupBytes,
      onDocumentChanged: this.deps.onDocumentChanged,
      onContentUpdated: async (targetKbId, updatedPath, beforeContent) => {
        if (this.deps.versions === undefined) return
        try {
          await this.deps.versions.captureSnapshot({
            kbId: targetKbId,
            path: updatedPath,
            bytes: Buffer.from(beforeContent, 'utf8'),
            source: 'ai-edit',
          })
        } catch (error: unknown) {
          this.ctx.logger?.warn?.('Could not capture file version snapshot after AI edit', {
            kbId: targetKbId,
            path: updatedPath,
            error,
          })
        }
      },
      onPathMoved: async (targetKbId, fromPath, toPath) => {
        try {
          await this.renamePath(targetKbId, fromPath, toPath)
        } catch (error: unknown) {
          this.ctx.logger?.warn?.('Could not migrate per-file AI session bindings after kb_move', {
            kbId: targetKbId,
            fromPath,
            toPath,
            error,
          })
        }
        if (this.deps.versions !== undefined) {
          try {
            await this.deps.versions.renamePath(targetKbId, fromPath, toPath)
          } catch (error: unknown) {
            this.ctx.logger?.warn?.('Could not migrate file version history after kb_move', {
              kbId: targetKbId,
              fromPath,
              toPath,
              error,
            })
          }
        }
      },
      onPathDeleted: async (targetKbId, deletedPath) => {
        try {
          await this.deletePath(targetKbId, deletedPath, { keepSessionId: sessionId })
        } catch (error: unknown) {
          this.ctx.logger?.warn?.('Could not clean up per-file AI session bindings after kb_delete', {
            kbId: targetKbId,
            path: deletedPath,
            error,
          })
        }
        if (this.deps.versions !== undefined) {
          try {
            await this.deps.versions.deletePath(targetKbId, deletedPath)
          } catch (error: unknown) {
            this.ctx.logger?.warn?.('Could not clean up file version history after kb_delete', {
              kbId: targetKbId,
              path: deletedPath,
              error,
            })
          }
        }
      },
      confirmDelete: async ({ path, preview, signal, agent, callId }) => {
        const approvalSvc = this.ctx.get('approval')
        const targetAgent = agent ?? this.ctx.get('agents')?.get(sessionId)
        if (approvalSvc === undefined || targetAgent === undefined) {
          return 'unavailable'
        }
        const outcome = await approvalSvc.request({
          agent: targetAgent,
          toolName: 'kb_delete',
          ...(callId !== undefined ? { callId: callId as never } : {}),
          reason: `Delete "${path}".\n\nPreview:\n${preview}`,
          signal,
        })
        if (outcome === 'allowed-once') return 'approved'
        if (outcome === 'unavailable') return 'unavailable'
        return 'declined'
      },
    })
    agentCtx.inject(['tools'], (scope) => {
      // Overlay KB write tools without restricting inherited preset/plugin/skill/MCP tools
      // so the KB AI editor has the full capabilities of a regular conversation.
      for (const tool of tools) {
        scope.effect(() => scope.tools.register(tool), `oh-my-knowledge: editor tool ${tool.name}`)
      }
    })
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    let raw: string
    try {
      raw = await readFile(this.storePath, 'utf8')
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.loaded = true
        return
      }
      throw error
    }
    const parsed = JSON.parse(raw) as Partial<KbSessionMapFile>
    if (parsed.activeByKb) {
      for (const [k, v] of Object.entries(parsed.activeByKb)) {
        this.activeByKb.set(k as KnowledgeBaseId, v as SessionId)
      }
    }
    if (parsed.historyByKb) {
      for (const [k, v] of Object.entries(parsed.historyByKb)) {
        this.historyByKb.set(k as KnowledgeBaseId, v as SessionId[])
      }
    }
    if (parsed.activeByKbFile) {
      for (const [kbKey, files] of Object.entries(parsed.activeByKbFile)) {
        if (typeof files !== 'object' || files === null) continue
        const map = new Map<DocPath, SessionId>()
        for (const [rawPath, sessionId] of Object.entries(files)) {
          if (typeof sessionId !== 'string' || sessionId === '') continue
          const normalized = tryNormalizePersistedPath(rawPath)
          if (normalized !== null) {
            map.set(normalized, sessionId as SessionId)
          }
        }
        if (map.size > 0) {
          this.activeByKbFile.set(kbKey as KnowledgeBaseId, map)
        }
      }
    }
    if (parsed.historyByKbFile) {
      for (const [kbKey, files] of Object.entries(parsed.historyByKbFile)) {
        if (typeof files !== 'object' || files === null) continue
        const map = new Map<DocPath, SessionId[]>()
        for (const [rawPath, ids] of Object.entries(files)) {
          if (!Array.isArray(ids)) continue
          const validIds = ids.filter((id): id is SessionId => typeof id === 'string' && id !== '')
          if (validIds.length === 0) continue
          const normalized = tryNormalizePersistedPath(rawPath)
          if (normalized !== null) {
            map.set(normalized, validIds)
          }
        }
        if (map.size > 0) {
          this.historyByKbFile.set(kbKey as KnowledgeBaseId, map)
        }
      }
    }
    this.loaded = true
  }

  private async persist(): Promise<void> {
    const activeByKbFile: Record<string, Record<string, string>> = {}
    for (const [kbId, files] of this.activeByKbFile) {
      if (files.size > 0) {
        activeByKbFile[kbId] = Object.fromEntries(files.entries())
      }
    }
    const historyByKbFile: Record<string, Record<string, string[]>> = {}
    for (const [kbId, files] of this.historyByKbFile) {
      if (files.size > 0) {
        historyByKbFile[kbId] = Object.fromEntries(files.entries())
      }
    }
    const payload: KbSessionMapFile = {
      version: 1,
      activeByKb: Object.fromEntries(this.activeByKb.entries()),
      historyByKb: Object.fromEntries(this.historyByKb.entries()),
      ...(Object.keys(activeByKbFile).length > 0 ? { activeByKbFile } : {}),
      ...(Object.keys(historyByKbFile).length > 0 ? { historyByKbFile } : {}),
    }
    await mkdir(dirname(this.storePath), { recursive: true })
    await atomicWriteFile(this.storePath, JSON.stringify(payload, null, 2) + '\n')
  }

  private readActiveSessionId(kbId: KnowledgeBaseId, docPath?: DocPath): SessionId | undefined {
    if (docPath === undefined) return this.activeByKb.get(kbId)
    return this.activeByKbFile.get(kbId)?.get(docPath)
  }

  private readHistory(kbId: KnowledgeBaseId, docPath?: DocPath): SessionId[] {
    if (docPath === undefined) return this.historyByKb.get(kbId) ?? []
    return this.historyByKbFile.get(kbId)?.get(docPath) ?? []
  }

  private writeScopeSession(kbId: KnowledgeBaseId, docPath: DocPath | undefined, sessionId: SessionId | undefined, history: SessionId[]): void {
    if (docPath === undefined) {
      if (sessionId === undefined) this.activeByKb.delete(kbId)
      else this.activeByKb.set(kbId, sessionId)
      if (history.length === 0) this.historyByKb.delete(kbId)
      else this.historyByKb.set(kbId, history)
      return
    }
    let activeMap = this.activeByKbFile.get(kbId)
    if (sessionId === undefined) {
      activeMap?.delete(docPath)
      if (activeMap !== undefined && activeMap.size === 0) this.activeByKbFile.delete(kbId)
    } else {
      if (activeMap === undefined) {
        activeMap = new Map()
        this.activeByKbFile.set(kbId, activeMap)
      }
      activeMap.set(docPath, sessionId)
    }
    let historyMap = this.historyByKbFile.get(kbId)
    if (history.length === 0) {
      historyMap?.delete(docPath)
      if (historyMap !== undefined && historyMap.size === 0) this.historyByKbFile.delete(kbId)
    } else {
      if (historyMap === undefined) {
        historyMap = new Map()
        this.historyByKbFile.set(kbId, historyMap)
      }
      historyMap.set(docPath, history)
    }
  }

  /**
   * Return the active isolated AI editing session for a knowledge base or a specific file within it,
   * deduplicating concurrent callers for the same `(kbId, docPath)` scope.
   * When `docPath` is provided, resumes that file's most recent conversation or creates a new one if absent.
   * When `docPath` is omitted, uses the knowledge-base-level fallback session.
   * @param kbId - target knowledge base ID.
   * @param docPath - optional POSIX relative path of the file inside the knowledge base.
   * @returns session ID and history list for this scope.
   */
  getOrCreate(kbId: KnowledgeBaseId, docPath?: DocPath): Promise<KbSessionResult> {
    if (this.disposed) {
      return Promise.reject(new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed'))
    }
    let normalizedPath: DocPath | undefined
    try {
      normalizedPath = normalizeOptionalDocPath(docPath)
    } catch (error: unknown) {
      return Promise.reject(error)
    }
    const scopeKey = scopeKeyOf(kbId, normalizedPath)
    const existingInflight = this.inflightByScope.get(scopeKey)
    if (existingInflight !== undefined) return existingInflight

    const task = this.enqueue(async (): Promise<KbSessionResult> => {
      await this.deps.getAiPolicy?.()
      await this.ensureLoaded()
      await this.deps.registry.get(kbId)
      if (this.disposed) {
        throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
      }

      const existingId = this.readActiveSessionId(kbId, normalizedPath)
      if (existingId !== undefined) {
        const agents = this.ctx.get('agents')
        const existingHistory = this.readHistory(kbId, normalizedPath)
        const history = existingHistory.length > 0 ? existingHistory : [existingId]
        if (agents?.get(existingId) !== undefined) {
          this.touchOwnedHandle(existingId)
          return { sessionId: existingId, history }
        }
        if (agents !== undefined) {
          try {
            const agentOptions = this.resolveDefaultAgentOptions()
            const preset = await this.composeEditorPreset()
            const resumed = await agents.resume({
              resumeSessionId: existingId,
              ...(agentOptions !== undefined ? { agentOptions } : {}),
              setup: async (agentCtx, agent) => {
                this.installEditorModelSelection(agentCtx)
                // Always mount the current default preset on resume so legacy `minimal`
                // KB editor sessions immediately gain external plugins, skills, and MCP tools.
                await preset.mount(agentCtx)
                this.attachEditorTools(agentCtx, agent.session.id, kbId)
              },
            })
            if (this.disposed) {
              await resumed.dispose()
              throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
            }
            this.ownedHandles.delete(resumed.agent.session.id)
            this.ownedHandles.set(resumed.agent.session.id, {
              kbId,
              ...(normalizedPath !== undefined ? { docPath: normalizedPath } : {}),
              handle: resumed,
            })
            await this.evictExcessIdleHandles(resumed.agent.session.id)
            return { sessionId: existingId, history }
          } catch (error: unknown) {
            if (error instanceof KbError) throw error
            // Persisted session was deleted or pruned; fall through to create a fresh side session.
          }
        }
      }
      return await this.createNewInternal(kbId, normalizedPath)
    }).finally(() => {
      this.inflightByScope.delete(scopeKey)
    })

    this.inflightByScope.set(scopeKey, task)
    return task
  }

  /**
   * Create a brand new side Session (`origin: 'side'`, default Agent preset) for editing a KB or a specific file.
   * Updates the active session pointer for `(kbId, docPath)` while leaving other files' live sessions untouched.
   * @param kbId - target knowledge base ID.
   * @param docPath - optional POSIX relative path of the file inside the knowledge base.
   * @returns newly created session ID and updated session history for this scope.
   */
  async createNew(kbId: KnowledgeBaseId, docPath?: DocPath): Promise<KbSessionResult> {
    if (this.disposed) {
      throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
    }
    const normalizedPath = normalizeOptionalDocPath(docPath)
    return this.enqueue(async () => {
      await this.deps.getAiPolicy?.()
      await this.ensureLoaded()
      return this.createNewInternal(kbId, normalizedPath)
    })
  }

  private async createNewInternal(kbId: KnowledgeBaseId, docPath?: DocPath): Promise<KbSessionResult> {
    if (this.disposed) {
      throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
    }
    const kb = await this.deps.registry.get(kbId)
    const agents = this.ctx.get('agents')
    if (agents === undefined) {
      throw new KbError('kb/path-unavailable', 'DSH agents service is not available in this Host composition')
    }

    const sessionId = `session-${randomUUID()}` as SessionId
    const agentOptions = this.resolveDefaultAgentOptions()
    const preset = await this.composeEditorPreset()
    const createWithOrigin = (useSideOrigin: boolean) => agents.create({
      sessionId,
      ...(agentOptions !== undefined ? { agentOptions } : {}),
      meta: {
        // DSH >=0.2.3 accepts 'side' to hide KB editor sessions from the main sidebar;
        // cast bridges older prebuilt @deepseek-ai/dsh-agent declarations that narrowed origin to 'subagent'.
        ...(useSideOrigin ? { origin: 'side' as never } : {}),
        ...(preset.agentPreset !== undefined ? { agentPreset: preset.agentPreset } : {}),
        cwd: kb.rootPath,
      },
      setup: async (agentCtx, agent) => {
        this.installEditorModelSelection(agentCtx)
        await preset.mount(agentCtx)
        this.deps.sessionState.markEditorSession(agent.session, kbId)
        this.attachEditorTools(agentCtx, agent.session.id, kbId)
      },
    })

    let handle: AgentHandle
    if (this.supportsSideOrigin) {
      try {
        handle = await createWithOrigin(true)
      } catch (error: unknown) {
        if (!isUnsupportedSideOriginError(error)) throw error
        // DSH <=0.2.2 only accepts undefined or 'subagent' as session header origin, and 'subagent'
        // is fenced from interactive user prompts by session-controller; omit origin on those hosts.
        this.supportsSideOrigin = false
        handle = await createWithOrigin(false)
      }
    } else {
      handle = await createWithOrigin(false)
    }
    if (this.disposed) {
      await handle.dispose()
      throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
    }
    const previous = this.readActiveSessionId(kbId, docPath)
    const prevHistory = this.readHistory(kbId, docPath)
    const nextHistory = [sessionId, ...prevHistory.filter(id => id !== sessionId)].slice(0, 20)
    this.writeScopeSession(kbId, docPath, sessionId, nextHistory)
    try {
      await this.persist()
    } catch (error) {
      this.writeScopeSession(kbId, docPath, previous, prevHistory)
      await handle.dispose()
      throw error
    }
    this.ownedHandles.delete(handle.agent.session.id)
    this.ownedHandles.set(handle.agent.session.id, {
      kbId,
      ...(docPath !== undefined ? { docPath } : {}),
      handle,
    })
    await this.releaseHandles((id, entry) => !entry.detached && entry.kbId === kbId && entry.docPath === docPath && !nextHistory.includes(id))
    await this.evictExcessIdleHandles(handle.agent.session.id)
    return { sessionId, history: nextHistory }
  }

  /**
   * Update the active file & text selection context for a live KB editor Session.
   * Rejects non-editor sessions so editor selection updates cannot pollute Main Chat logs.
   * @param sessionId - KB editor Session ID.
   * @param context - active open file + optional text selection, or null.
   */
  setEditorContext(sessionId: SessionId, context: KbEditorContext | null): void {
    const agent: Agent | undefined = this.ctx.get('agents')?.get(sessionId)
    if (agent === undefined) return
    const state = this.deps.sessionState.stateOf(agent.session)
    if (state.mode !== 'kb-editor') return
    this.deps.sessionState.setEditorContext(agent.session, context)
  }
}
