import { randomUUID } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-session'
import type { KnowledgeEventBus } from '../host/events-stream.ts'
import { KbError } from '../host/errors.ts'
import { atomicWriteFile } from '../host/fs-store.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { KbUndoLog } from '../host/undo-log.ts'
import type { KnowledgeWatcher } from '../host/watcher.ts'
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

/**
 * Manages isolated DSH Sessions (`origin: 'side'`, `agentPreset: 'minimal'`) for the Knowledge Base page's
 * right-side AI editing panel, scoping Markdown-only write tools onto each editor agent's `agent.ctx`.
 */
export class KbEditorSessionService {
  private activeByKb = new Map<KnowledgeBaseId, SessionId>()
  private historyByKb = new Map<KnowledgeBaseId, SessionId[]>()
  private readonly ownedHandles = new Map<SessionId, AgentHandle>()
  private readonly inflightByKb = new Map<KnowledgeBaseId, Promise<KbSessionResult>>()
  private readonly attachedContexts = new WeakSet<Context>()
  private loaded = false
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

    this.ctx.effect(() => async () => {
      const handles = [...this.ownedHandles.values()]
      this.ownedHandles.clear()
      await Promise.allSettled(handles.map(handle => handle.dispose()))
    }, 'oh-my-knowledge: kb editor agent handles')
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
      onDocumentChanged: this.deps.onDocumentChanged,
      confirmDelete: async ({ path, preview, signal }) => {
        const approvalSvc = this.ctx.get('approvals' as never) as {
          request?: (req: {
            sessionId: SessionId
            title: string
            description: string
            risk?: string
          }, signal?: AbortSignal) => Promise<{ decision?: string; approved?: boolean }>
        } | undefined
        if (approvalSvc?.request !== undefined) {
          const decision = await approvalSvc.request({
            sessionId,
            title: `Delete Markdown note: ${path}`,
            description: `The Knowledge Base AI assistant wants to delete "${path}".\n\nPreview:\n${preview}`,
            risk: 'high',
          }, signal)
          return decision.approved === true || decision.decision === 'allow' || decision.decision === 'approve'
        }
        return false
      },
    })
    agentCtx.inject(['tools'], (scope) => {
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
    const existingInflight = this.inflightByKb.get(kbId)
    if (existingInflight !== undefined) return existingInflight

    const task = (async (): Promise<KbSessionResult> => {
      await this.deps.sessionState.ready()
      await this.ensureLoaded()
      await this.deps.registry.get(kbId)

      const existingId = this.activeByKb.get(kbId)
      if (existingId !== undefined) {
        const agents = this.ctx.get('agents')
        if (agents?.get(existingId) !== undefined) {
          return { sessionId: existingId, history: this.historyByKb.get(kbId) ?? [existingId] }
        }
        if (agents !== undefined) {
          try {
            const resumed = await agents.resume({
              resumeSessionId: existingId,
              setup: (agentCtx, agent) => {
                this.attachEditorTools(agentCtx, agent.session.id, kbId)
              },
            })
            this.ownedHandles.set(resumed.agent.session.id, resumed)
            return { sessionId: existingId, history: this.historyByKb.get(kbId) ?? [existingId] }
          } catch (_missingPersistedSession) {
            // Persisted session was deleted or pruned; fall through to create a fresh side session.
          }
        }
      }
      return await this.createNewInternal(kbId)
    })().finally(() => {
      this.inflightByKb.delete(kbId)
    })

    this.inflightByKb.set(kbId, task)
    return task
  }

  /**
   * Create a brand new isolated side Session (`origin: 'side'`, `agentPreset: 'minimal'`) for editing a KB.
   * @param kbId - target knowledge base ID.
   * @returns newly created session ID and updated KB session history.
   */
  async createNew(kbId: KnowledgeBaseId): Promise<KbSessionResult> {
    await this.deps.sessionState.ready()
    await this.ensureLoaded()
    return await this.createNewInternal(kbId)
  }

  private createNewInternal(kbId: KnowledgeBaseId): Promise<KbSessionResult> {
    return this.enqueue(async () => {
      const kb = await this.deps.registry.get(kbId)
      const agents = this.ctx.get('agents')
      if (agents === undefined) {
        throw new KbError('kb/path-unavailable', 'DSH agents service is not available in this Host composition')
      }

      const sessionId = `session-${randomUUID()}` as SessionId
      const handle = await agents.create({
        sessionId,
        meta: {
          origin: 'side',
          agentPreset: 'minimal',
          cwd: kb.rootPath,
        },
        setup: (agentCtx, agent) => {
          this.deps.sessionState.markEditorSession(agent.session, kbId)
          this.attachEditorTools(agentCtx, agent.session.id, kbId)
        },
      })
      this.ownedHandles.set(handle.agent.session.id, handle)

      this.activeByKb.set(kbId, sessionId)
      const prevHistory = this.historyByKb.get(kbId) ?? []
      const nextHistory = [sessionId, ...prevHistory.filter(id => id !== sessionId)].slice(0, 20)
      this.historyByKb.set(kbId, nextHistory)
      await this.persist()

      return { sessionId, history: nextHistory }
    })
  }

  /**
   * Update the active file & text selection context for a live KB editor Session.
   * @param sessionId - KB editor Session ID.
   * @param context - active open file + optional text selection, or null.
   */
  setEditorContext(sessionId: SessionId, context: KbEditorContext | null): void {
    const agent: Agent | undefined = this.ctx.get('agents')?.get(sessionId)
    if (agent === undefined) return
    this.deps.sessionState.setEditorContext(agent.session, context)
  }
}
