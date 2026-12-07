import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { KB_PROJECTION_KEY, type KbEditorContext, type KbProjectionView } from '../shared/projection.ts'
import type { KnowledgeBaseId } from '../shared/types.ts'

export { KB_PROJECTION_KEY, type KbEditorContext, type KbProjectionView } from '../shared/projection.ts'

/** Durable plugin record type tags written to the Session log (ignorable by older readers). */
export const KB_RECORD_TYPES = {
  bindings: 'plugin:oh-my-knowledge/bindings',
  editorSession: 'plugin:oh-my-knowledge/editor-session',
  editorContext: 'plugin:oh-my-knowledge/editor-context',
} as const

declare module '@deepseek-ai/dsh-session' {
  interface PluginRecordMap {
    'plugin:oh-my-knowledge/bindings': { readonly kbIds: string[] }
    'plugin:oh-my-knowledge/editor-session': { readonly editorKbId: string }
    'plugin:oh-my-knowledge/editor-context': { readonly context: KbEditorContext | null }
  }
}

export const editorContextSchema = z.object({
  path: z.string(),
  fileKind: z.enum(['markdown', 'pdf', 'word', 'excel', 'csv', 'ppt']),
  selection: z.object({
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
    text: z.string().max(8000),
  }).nullable().optional(),
})

export const kbProjectionViewSchema = z.object({
  mode: z.enum(['qa', 'kb-editor']),
  kbIds: z.array(z.string()),
  editorKbId: z.string().nullable(),
  editorContext: editorContextSchema.nullable(),
})

export const kbProjectionStateSchema = kbProjectionViewSchema
export type KbProjectionState = KbProjectionView

const bindingsRecordSchema = z.object({
  kbIds: z.array(z.string()),
})

const editorSessionRecordSchema = z.object({
  editorKbId: z.string(),
})

/** Copy a string so V8 sliced substrings cannot retain a large parent document in Session memory. */
export function detachString(value: string): string {
  return value.length === 0 ? '' : Buffer.from(value, 'utf16le').toString('utf16le')
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameEditorContext(a: KbEditorContext | null, b: KbEditorContext | null): boolean {
  if (a === b) return true
  if (a === null || b === null) return false
  if (a.path !== b.path || a.fileKind !== b.fileKind) return false
  const sa = a.selection ?? null
  const sb = b.selection ?? null
  if (sa === sb) return true
  if (sa === null || sb === null) return false
  return sa.startLine === sb.startLine && sa.endLine === sb.endLine && sa.text === sb.text
}

function detachEditorContext(ctx: KbEditorContext | null): KbEditorContext | null {
  if (ctx === null) return null
  return {
    path: detachString(ctx.path),
    fileKind: ctx.fileKind,
    selection: ctx.selection != null
      ? {
        startLine: ctx.selection.startLine,
        endLine: ctx.selection.endLine,
        text: detachString(ctx.selection.text.slice(0, 8000)),
      }
      : null,
  }
}

const INITIAL_PROJECTION_STATE: KbProjectionState = Object.freeze({
  mode: 'qa',
  kbIds: [],
  editorKbId: null,
  editorContext: null,
})

/**
 * Pure fold function mapping one durable plugin record onto the Session's KB projection state.
 * Preserves exact `state` reference (`Object.is`) whenever projected values do not change.
 * @param state - previous projection state.
 * @param record - decoded plugin record `{ type, data }`.
 * @returns next projection state (or `state` when unchanged).
 */
export function foldKbRecord(
  state: KbProjectionState,
  record: { readonly type: string; readonly data: unknown },
): KbProjectionState {
  if (record.type === KB_RECORD_TYPES.bindings) {
    const parsed = bindingsRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const unique = [...new Set(parsed.data.kbIds)]
    if (sameStringArray(state.kbIds, unique)) return state
    return { ...state, kbIds: unique }
  }
  if (record.type === KB_RECORD_TYPES.editorSession) {
    const parsed = editorSessionRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const nextKbIds = [parsed.data.editorKbId]
    if (
      state.mode === 'kb-editor'
      && state.editorKbId === parsed.data.editorKbId
      && sameStringArray(state.kbIds, nextKbIds)
    ) {
      return state
    }
    return {
      ...state,
      mode: 'kb-editor',
      editorKbId: parsed.data.editorKbId,
      kbIds: nextKbIds,
    }
  }
  if (record.type === KB_RECORD_TYPES.editorContext) {
    const rawContext = record.data !== null && typeof record.data === 'object' && 'context' in record.data
      ? (record.data as { context: unknown }).context
      : record.data
    if (rawContext === null) {
      return state.editorContext === null ? state : { ...state, editorContext: null }
    }
    const parsed = editorContextSchema.safeParse(rawContext)
    if (!parsed.success) return state
    const nextCtx = detachEditorContext(parsed.data)
    if (sameEditorContext(state.editorContext, nextCtx)) return state
    return { ...state, editorContext: nextCtx }
  }
  return state
}

/**
 * Create the DSH `ProjectionDefinition` for `ohMyKnowledge`.
 * @returns projection definition ready for `ctx.sessionProjections.register`.
 */
export function createKbProjection(): ProjectionDefinition<typeof KB_PROJECTION_KEY, KbProjectionState> & {
  wire: NonNullable<ProjectionDefinition<typeof KB_PROJECTION_KEY, KbProjectionState>['wire']>
} {
  return {
    key: KB_PROJECTION_KEY,
    stateVersion: 1,
    stateSchema: kbProjectionStateSchema,
    wire: {
      viewSchema: kbProjectionViewSchema,
      view: state => state,
      summary: false,
    },
    init: () => INITIAL_PROJECTION_STATE,
    apply: (state, event) => {
      const record = pluginRecordOf(event)
      if (record === undefined) return state
      if (!record.type.startsWith('plugin:oh-my-knowledge/')) return state
      return foldKbRecord(state, record)
    },
  }
}

/** Reader/writer facade over `ctx.sessionProjections` with bounded pending-session queue for draft conversations. */
export class KbSessionStateService {
  private reader: { stateOf(session: Session): KbProjectionState } | null = null
  private registrationPromise: Promise<void> = Promise.resolve()
  private readonly fallback = new Map<string, KbProjectionState>()
  private readonly pendingBindings = new Map<string, KnowledgeBaseId[]>()

  register(ctx: Context): void {
    ctx.on('session/created', (session) => {
      const pending = this.pendingBindings.get(session.id)
      if (pending !== undefined) {
        this.pendingBindings.delete(session.id)
        this.setBindings(session, pending)
      }
    })

    ctx.on('session/disposed', (session) => {
      this.fallback.delete(session.id)
      this.pendingBindings.delete(session.id)
    })

    ctx.inject(['sessionProjections'], (scope) => {
      let active = true
      let handle: ProjectionHandle<KbProjectionState> | null = null
      this.registrationPromise = scope.sessionProjections.register(createKbProjection()).then(
        (registered) => {
          if (active) {
            handle = registered
            this.reader = registered
          } else {
            void registered.dispose()
          }
        },
        (error: unknown) => {
          // Surface projection registration failure in logs so host/wire drift is observable.
          console.error('[oh-my-knowledge] Failed to register session projection:', error)
        },
      )
      scope.effect(() => async () => {
        active = false
        this.reader = null
        this.fallback.clear()
        this.pendingBindings.clear()
        const current = handle
        handle = null
        if (current !== null) {
          await current.dispose()
        }
      }, 'oh-my-knowledge: session projection')
    })
  }

  /**
   * Queue KB bindings for a draft/unopened session ID until `session/created` fires.
   * Bounded to 100 entries to prevent unbounded memory growth from abandoned drafts.
   * @param sessionId - target Session ID not yet materialized in `SessionStore`.
   * @param kbIds - validated attached KB IDs.
   * @returns projected view matching the queued bindings.
   */
  setPendingBindings(sessionId: string, kbIds: readonly KnowledgeBaseId[]): KbProjectionState {
    const unique = [...new Set(kbIds.map(id => detachString(id) as KnowledgeBaseId))]
    if (unique.length === 0) {
      this.pendingBindings.delete(sessionId)
    } else {
      if (this.pendingBindings.size >= 100 && !this.pendingBindings.has(sessionId)) {
        const oldestKey = this.pendingBindings.keys().next().value
        if (oldestKey !== undefined) this.pendingBindings.delete(oldestKey)
      }
      this.pendingBindings.set(sessionId, unique)
    }
    return {
      mode: 'qa',
      kbIds: unique,
      editorKbId: null,
      editorContext: null,
    }
  }

  /** Wait for projection registration to settle when `sessionProjections` is mounted. */
  ready(): Promise<void> {
    return this.registrationPromise
  }

  stateOf(session: Session): KbProjectionState {
    if (this.reader !== null) {
      try {
        const projected = this.reader.stateOf(session)
        this.fallback.delete(session.id)
        return projected
      } catch (_untrackedSession) {
        // Detached Session instances in unit tests are not registered in SessionStore.
      }
    }
    return this.fallback.get(session.id) ?? INITIAL_PROJECTION_STATE
  }

  /**
   * Append a durable bindings update to a Session so Model-visible state stays logged.
   * @param session - target Session.
   * @param kbIds - ordered attached KB identifiers.
   */
  setBindings(session: Session, kbIds: readonly KnowledgeBaseId[]): KbProjectionState {
    const unique = [...new Set(kbIds.map(id => detachString(id)))]
    const current = this.stateOf(session)
    if (sameStringArray(current.kbIds, unique)) return current
    appendPluginRecord(session, KB_RECORD_TYPES.bindings, { kbIds: unique })
    const next = foldKbRecord(current, { type: KB_RECORD_TYPES.bindings, data: { kbIds: unique } })
    if (this.reader === null) this.fallback.set(session.id, next)
    return next
  }

  /**
   * Mark a Session as an isolated Knowledge Base editor session bound to one KB.
   * @param session - newly created side Session.
   * @param editorKbId - knowledge base ID owned by this editor session.
   */
  markEditorSession(session: Session, editorKbId: KnowledgeBaseId): KbProjectionState {
    const cleanId = detachString(editorKbId)
    appendPluginRecord(session, KB_RECORD_TYPES.editorSession, { editorKbId: cleanId })
    const next = foldKbRecord(this.stateOf(session), { type: KB_RECORD_TYPES.editorSession, data: { editorKbId: cleanId } })
    if (this.reader === null) this.fallback.set(session.id, next)
    return next
  }

  /**
   * Record the active document/reference and optional text selection for a KB editor session.
   * @param session - KB editor Session.
   * @param context - active file/selection context or null.
   */
  setEditorContext(session: Session, context: KbEditorContext | null): KbProjectionState {
    const cleanContext = detachEditorContext(context)
    const current = this.stateOf(session)
    if (sameEditorContext(current.editorContext, cleanContext)) return current
    appendPluginRecord(session, KB_RECORD_TYPES.editorContext, { context: cleanContext })
    const next = foldKbRecord(current, { type: KB_RECORD_TYPES.editorContext, data: { context: cleanContext } })
    if (this.reader === null) this.fallback.set(session.id, next)
    return next
  }
}
