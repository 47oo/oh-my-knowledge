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
import type { KnowledgeWatcher } from '../host/watcher.ts'
import type { KnowledgeAiPolicy } from '../shared/extension-policy.ts'
import type { DocPath, KnowledgeBaseId } from '../shared/types.ts'
import { createKbEditorWriteTools } from './editor-tools.ts'
import type { KbEditorContext, KbSessionStateService } from './projection.ts'

interface KbSessionMapFile {
  readonly version: 1
  readonly activeByKb: Record<string, string>
  readonly historyByKb: Record<string, string[]>
}

type KbSessionResult = {
  readonly sessionId: SessionId
  readonly history: readonly SessionId[]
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
  private readonly ownedHandles = new Map<SessionId, { kbId: KnowledgeBaseId; handle: AgentHandle }>()
  private readonly inflightByKb = new Map<KnowledgeBaseId, Promise<KbSessionResult>>()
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

  private async releaseHandles(matches: (id: SessionId, kbId: KnowledgeBaseId) => boolean): Promise<void> {
    const disposals: Promise<void>[] = []
    for (const [id, { kbId, handle }] of this.ownedHandles) {
      if (!matches(id, kbId)) continue
      this.ownedHandles.delete(id)
      disposals.push(handle.dispose())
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
      await this.releaseHandles((_id, owner) => owner === kbId)
      await this.persist()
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
    this.loaded = true
  }

  private async persist(): Promise<void> {
    const payload: KbSessionMapFile = {
      version: 1,
      activeByKb: Object.fromEntries(this.activeByKb.entries()),
      historyByKb: Object.fromEntries(this.historyByKb.entries()),
    }
    await mkdir(dirname(this.storePath), { recursive: true })
    await atomicWriteFile(this.storePath, JSON.stringify(payload, null, 2) + '\n')
  }

  /**
   * Return the active isolated AI editing session for a knowledge base, deduplicating concurrent callers.
   * @param kbId - target knowledge base ID.
   * @returns session ID and history list for this KB.
   */
  getOrCreate(kbId: KnowledgeBaseId): Promise<KbSessionResult> {
    if (this.disposed) {
      return Promise.reject(new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed'))
    }
    const existingInflight = this.inflightByKb.get(kbId)
    if (existingInflight !== undefined) return existingInflight

    const task = this.enqueue(async (): Promise<KbSessionResult> => {
      await this.deps.getAiPolicy?.()
      await this.ensureLoaded()
      await this.deps.registry.get(kbId)
      if (this.disposed) {
        throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
      }

      const existingId = this.activeByKb.get(kbId)
      if (existingId !== undefined) {
        const agents = this.ctx.get('agents')
        if (agents?.get(existingId) !== undefined) {
          return { sessionId: existingId, history: this.historyByKb.get(kbId) ?? [existingId] }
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
            this.ownedHandles.set(resumed.agent.session.id, { kbId, handle: resumed })
            return { sessionId: existingId, history: this.historyByKb.get(kbId) ?? [existingId] }
          } catch (error: unknown) {
            if (error instanceof KbError) throw error
            // Persisted session was deleted or pruned; fall through to create a fresh side session.
          }
        }
      }
      return await this.createNewInternal(kbId)
    }).finally(() => {
      this.inflightByKb.delete(kbId)
    })

    this.inflightByKb.set(kbId, task)
    return task
  }

  /**
   * Create a brand new side Session (`origin: 'side'`, default Agent preset) for editing a KB.
   * @param kbId - target knowledge base ID.
   * @returns newly created session ID and updated KB session history.
   */
  async createNew(kbId: KnowledgeBaseId): Promise<KbSessionResult> {
    if (this.disposed) {
      throw new KbError('kb/path-unavailable', 'Knowledge Base editor session service is disposed')
    }
    return this.enqueue(async () => {
      await this.deps.getAiPolicy?.()
      await this.ensureLoaded()
      return this.createNewInternal(kbId)
    })
  }

  private async createNewInternal(kbId: KnowledgeBaseId): Promise<KbSessionResult> {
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
    const previous = this.activeByKb.get(kbId)
    const prevHistory = this.historyByKb.get(kbId) ?? []
    const nextHistory = [sessionId, ...prevHistory.filter(id => id !== sessionId)].slice(0, 20)
    this.activeByKb.set(kbId, sessionId)
    this.historyByKb.set(kbId, nextHistory)
    try {
      await this.persist()
    } catch (error) {
      if (previous === undefined) this.activeByKb.delete(kbId)
      else this.activeByKb.set(kbId, previous)
      this.historyByKb.set(kbId, prevHistory)
      await handle.dispose()
      throw error
    }
    this.ownedHandles.set(handle.agent.session.id, { kbId, handle })
    await this.releaseHandles((id, owner) => owner === kbId && !nextHistory.includes(id))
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
