import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition, ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'
import { knowledgeFileKindSchema } from '../shared/protocol.ts'
import { KB_PROJECTION_KEY, type KbEditorContext, type KbProjectionView } from '../shared/projection.ts'
import type { KnowledgeBaseId } from '../shared/types.ts'
import { loadRecordApi, type RecordApi } from './session-records.ts'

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
  fileKind: knowledgeFileKindSchema,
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
    // In kb-editor mode, always keep the primary editorKbId pinned first while allowing extra read-only KBs.
    const unique = state.mode === 'kb-editor' && state.editorKbId !== null
      ? [state.editorKbId, ...new Set(parsed.data.kbIds.filter(id => id !== state.editorKbId))]
      : [...new Set(parsed.data.kbIds)]
    if (sameStringArray(state.kbIds, unique)) return state
    return { ...state, kbIds: unique }
  }
  if (record.type === KB_RECORD_TYPES.editorSession) {
    const parsed = editorSessionRecordSchema.safeParse(record.data)
    if (!parsed.success) return state
    const nextKbIds = state.mode === 'kb-editor' && state.editorKbId === parsed.data.editorKbId
      ? [parsed.data.editorKbId, ...state.kbIds.filter(id => id !== parsed.data.editorKbId)]
      : [parsed.data.editorKbId]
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
export function createKbProjection({ pluginRecordOf }: RecordApi): ProjectionDefinition<typeof KB_PROJECTION_KEY, KbProjectionState> & {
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
  private readonly pendingBindings = new Map<string, KnowledgeBaseId[]>()

  constructor(
    readonly records: RecordApi,
    private readonly reader: Pick<ProjectionHandle<KbProjectionState>, 'stateOf'>,
  ) {}

  /** Only expose consumers after the host has registered the authoritative projection. */
  static async register(ctx: Context): Promise<KbSessionStateService> {
    const records = await loadRecordApi()
    const registration = ctx.sessionProjections.register(createKbProjection(records))
    let active = true
    ctx.effect(() => async () => {
      active = false
      const handle = await Promise.resolve(registration).catch(() => undefined)
      await handle?.dispose()
    }, 'oh-my-knowledge: session projection')
    const handle = await registration
    if (!active) throw new DOMException('Plugin unloaded during projection registration', 'AbortError')
    const service = new KbSessionStateService(records, handle)
    service.listen(ctx)
    return service
  }

  listen(ctx: Context): void {
    // Store-owned sessions are read-only during session/created. The agent
    // announcement runs after that boundary and before the first prompt.
    ctx.on('agent/created', ({ agent: { session } }) => {
      const pending = this.pendingBindings.get(session.id)
      if (pending !== undefined) {
        this.setBindings(session, pending)
      }
      return undefined
    })

    ctx.on('session/disposed', (session) => {
      this.pendingBindings.delete(session.id)
    })
  }

  /**
   * Queue KB bindings for a draft/unopened session ID until `agent/created` fires.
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

  stateOf(session: Session): KbProjectionState {
    return this.reader.stateOf(session)
  }

  /**
   * Append a durable bindings update to a Session so Model-visible state stays logged.
   * @param session - target Session.
   * @param kbIds - ordered attached KB identifiers.
   */
  setBindings(session: Session, kbIds: readonly KnowledgeBaseId[]): KbProjectionState {
    const rawUnique = [...new Set(kbIds.map(id => detachString(id)))]
    // A live update supersedes the draft even if it clears an already empty projection.
    this.pendingBindings.delete(session.id)
    const current = this.stateOf(session)
    const unique = current.mode === 'kb-editor' && current.editorKbId !== null
      ? [current.editorKbId, ...rawUnique.filter(id => id !== current.editorKbId)]
      : rawUnique
    if (sameStringArray(current.kbIds, unique)) return current
    this.records.appendPluginRecord(session, KB_RECORD_TYPES.bindings, { kbIds: unique })
    return this.stateOf(session)
  }

  /**
   * Mark a Session as an isolated Knowledge Base editor session bound to one KB.
   * @param session - newly created side Session.
   * @param editorKbId - knowledge base ID owned by this editor session.
   */
  markEditorSession(session: Session, editorKbId: KnowledgeBaseId): KbProjectionState {
    const cleanId = detachString(editorKbId)
    this.records.appendPluginRecord(session, KB_RECORD_TYPES.editorSession, { editorKbId: cleanId })
    return this.stateOf(session)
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
    this.records.appendPluginRecord(session, KB_RECORD_TYPES.editorContext, { context: cleanContext })
    return this.stateOf(session)
  }
}
