import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConversationViewsProps, WorkspaceSelectedHandler } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {
  InjectFace,
  PropsLocale,
  PropsRenderFactories,
  PropsRenderSlots,
  PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { DocPath, KnowledgeBaseId, KnowledgeFileKind } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import { isAbortError } from './refresh-helpers.ts'
import css from './KbAiSidebar.module.css'

declare module '@deepseek-ai/dsh-api-session-controller/client' {
  interface SessionReferenceSourceMap {
    /** Embedded Knowledge Base page AI editor panel. */
    ohMyKnowledge: unknown
  }
}

/** Data and callbacks passed from `KnowledgePage` into the `oh-my-knowledge.editor.sidebar` child slot. */
export interface KbAiSidebarOwnerProps {
  readonly kbId: KnowledgeBaseId
  readonly activeDocPath: DocPath | null
  readonly activeFileKind: KnowledgeFileKind | null
  readonly selection: ActiveEditorSelection | null
  readonly pendingAiPrompt: string | null
  readonly onClose: () => void
  readonly onClearSelection: () => void
}

export interface KbAiSidebarInjected {
  readonly api: KnowledgeClientApi
  readonly retainSession: (sessionId: SessionId) => Promise<SessionReference | undefined>
  readonly consumePendingAiPrompt: () => string | null
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    /** Right-hand AI editing sidebar inside the Knowledge Base workspace. */
    'oh-my-knowledge.editor.sidebar': { kind: 'single'; scope: 'root'; owner: KbAiSidebarOwnerProps }
    /** Embedded Knowledge Base AI editor conversation; receives the KB's isolated Session scope. */
    'oh-my-knowledge.editor.conversation': { kind: 'single'; scope: 'session' }
  }
}

function KbEditorChatView({ renderSlot }: ConversationViewsProps) {
  return <>{renderSlot('conversation.session', { view: 'chat' })}</>
}

const ignoreWorkspacePick: WorkspaceSelectedHandler = () => Promise.resolve()

/**
 * Embedded DSH Conversation component registered on `oh-my-knowledge.editor.conversation`.
 */
export function KbEditorConversation({
  useSession,
  renderFactorySlot,
}: PropsRuntime<'oh-my-knowledge.editor.conversation'> & PropsRenderFactories) {
  const phase = useSession(session => session.openState === 'loading' ? 'settling' : 'active')
  return renderFactorySlot(
    'conversation.content',
    { variant: 'embedded', phase, hero: false, onWorkspaceSelected: ignoreWorkspacePick },
    { slots: { views: KbEditorChatView } },
  )
}

type KbAiSidebarProps =
  PropsRuntime<'oh-my-knowledge.editor.sidebar'>
  & PropsRenderSlots<'oh-my-knowledge.editor.conversation'>
  & InjectFace<KbAiSidebarInjected>
  & PropsLocale<typeof NS>

interface MountedEditorSession {
  readonly scopeKey: string
  readonly sessionId: string
  readonly ref: SessionReference
}

function sessionScopeKey(kbId: KnowledgeBaseId, docPath: DocPath | null): string {
  return docPath === null ? `${kbId}\0` : `${kbId}\0${docPath}`
}

/**
 * Collapsible right-side AI editing sidebar inside the Knowledge Base workspace.
 * Registered on `oh-my-knowledge.editor.sidebar` so `SessionProvider` and `renderSlot` arrive via Slot injection.
 * Automatically resumes or creates an isolated session per `(kbId, activeDocPath)` and switches live when the open file changes.
 */
export function KbAiSidebar({
  kbId,
  activeDocPath,
  activeFileKind,
  selection,
  pendingAiPrompt,
  onClose,
  onClearSelection,
  api,
  retainSession,
  consumePendingAiPrompt,
  SessionProvider,
  renderSlot,
  t,
}: KbAiSidebarProps) {
  const [mountedSession, setMountedSession] = useState<MountedEditorSession | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const activeRef = useRef<SessionReference | null>(null)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)
  const newSessionAbortRef = useRef<AbortController | null>(null)

  const targetScopeKey = sessionScopeKey(kbId, activeDocPath)
  const activeSession = mountedSession !== null && mountedSession.scopeKey === targetScopeKey
    ? mountedSession
    : null

  const releaseActiveSession = useCallback(() => {
    const previous = activeRef.current
    activeRef.current = null
    setMountedSession(null)
    previous?.release()
  }, [])

  const mountSession = useCallback(async (scopeKey: string, id: string, seq: number) => {
    const next = await retainSession(id as SessionId)
    if (!mountedRef.current || requestSeqRef.current !== seq) {
      next?.release()
      return
    }
    if (next === undefined) {
      releaseActiveSession()
      setErrorText(t('kbAiUnavailable'))
      setLoading(false)
      return
    }
    const previous = activeRef.current
    activeRef.current = next
    setMountedSession({ scopeKey, sessionId: id, ref: next })
    setErrorText(null)
    setLoading(false)
    previous?.release()
  }, [releaseActiveSession, retainSession, t])

  // Release retained SessionReference and abort pending requests cleanly on unmount.
  // Declared before the session loader effect so React StrictMode re-mounts restore mountedRef before loading.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
      newSessionAbortRef.current?.abort()
      newSessionAbortRef.current = null
      activeRef.current?.release()
      activeRef.current = null
    }
  }, [])

  useEffect(() => {
    newSessionAbortRef.current?.abort()
    newSessionAbortRef.current = null
    let cancelled = false
    const seq = ++requestSeqRef.current
    const controller = new AbortController()
    const scopeKey = sessionScopeKey(kbId, activeDocPath)
    setLoading(true)
    setCreatingNew(false)
    setErrorText(null)

    void (async () => {
      try {
        const res = await api.getOrCreateKbSession(kbId, activeDocPath ?? undefined, controller.signal)
        if (cancelled || !mountedRef.current || requestSeqRef.current !== seq) return
        await mountSession(scopeKey, res.sessionId, seq)
      } catch (error: unknown) {
        if (cancelled || !mountedRef.current || requestSeqRef.current !== seq || isAbortError(error)) return
        releaseActiveSession()
        setLoading(false)
        setErrorText(error instanceof Error ? error.message : String(error))
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
    }
  }, [api, kbId, activeDocPath, mountSession, releaseActiveSession])

  // Debounce syncing active open document/reference & editor selection to the Host session log
  // so mouse-drag selection updates never spam RPCs or bloat durable session records.
  // Guard on `activeSession` so a previous file's session never receives the next file's context mid-switch.
  useEffect(() => {
    if (activeSession === null) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const context = activeDocPath !== null && activeFileKind !== null
        ? { path: activeDocPath, fileKind: activeFileKind, selection }
        : null
      void api.setKbEditorContext(activeSession.sessionId, context, controller.signal).catch(() => undefined)
    }, 400)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, activeSession, activeDocPath, activeFileKind, selection])

  // Dispatch any one-shot prompt queued by SourcePreviewPane ("Create note with AI")
  // only once the active file's own session is mounted.
  useEffect(() => {
    if (pendingAiPrompt === null || activeSession === null) return
    const prompt = consumePendingAiPrompt()
    if (prompt === null) return
    void activeSession.ref.ready.then(
      binding => binding.session.prompt([{ type: 'text', text: prompt }], 'queue'),
      () => undefined,
    )
  }, [consumePendingAiPrompt, pendingAiPrompt, activeSession])

  const handleNewSession = async () => {
    if (creatingNew || loading) return
    newSessionAbortRef.current?.abort()
    const controller = new AbortController()
    newSessionAbortRef.current = controller
    const seq = ++requestSeqRef.current
    const scopeKey = sessionScopeKey(kbId, activeDocPath)
    setCreatingNew(true)
    setErrorText(null)
    try {
      const res = await api.createNewKbSession(kbId, activeDocPath ?? undefined, controller.signal)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      await mountSession(scopeKey, res.sessionId, seq)
    } catch (error: unknown) {
      if (!mountedRef.current || requestSeqRef.current !== seq || isAbortError(error)) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (newSessionAbortRef.current === controller) {
        newSessionAbortRef.current = null
      }
      if (mountedRef.current && requestSeqRef.current === seq) {
        setCreatingNew(false)
      }
    }
  }

  let activeContextLabel: string | null = null
  if (activeDocPath !== null && activeFileKind !== null) {
    if (activeFileKind === 'markdown') {
      activeContextLabel = t('kbAiContextDoc', { path: activeDocPath })
    } else if (activeFileKind === 'text') {
      activeContextLabel = t('kbAiContextText', { path: activeDocPath })
    } else {
      activeContextLabel = t('kbAiContextSource', { path: activeDocPath })
    }
  }

  return (
    <div className={css.root} data-oh-my-knowledge-ai="">
      <header className={css.header}>
        <span className={css.title}>{t('kbAiTitle')}</span>
        <div className={css.headerActions}>
          <button
            type="button"
            className={css.iconBtn}
            disabled={creatingNew || loading}
            onClick={() => void handleNewSession()}
          >
            {t('kbAiNewSession')}
          </button>
          <button
            type="button"
            className={css.iconBtn}
            aria-label={t('kbAiClose')}
            title={t('kbAiClose')}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </header>

      {(activeContextLabel !== null || selection !== null) && (
        <div className={css.contextBar}>
          {activeContextLabel !== null && (
            <span className={css.contextPill} title={activeDocPath ?? undefined}>
              {activeContextLabel}
            </span>
          )}
          {selection !== null && (
            <span className={css.selectionPill}>
              <span>{t('kbAiContextSelection', { start: selection.startLine, end: selection.endLine })}</span>
              <button
                type="button"
                className={css.clearBtn}
                aria-label={t('kbAiClearSelection')}
                title={t('kbAiClearSelection')}
                onClick={onClearSelection}
              >
                ×
              </button>
            </span>
          )}
        </div>
      )}

      <div className={css.body} data-sidebar-chat="">
        {errorText !== null && activeSession !== null && (
          <div className={css.inlineError} role="alert" data-omk-ai-inline-error="">
            <span className={css.inlineErrorText}>{errorText}</span>
            <button
              type="button"
              className={css.clearBtn}
              aria-label={t('mdClose')}
              title={t('mdClose')}
              onClick={() => setErrorText(null)}
            >
              ×
            </button>
          </div>
        )}
        {loading && activeSession === null && (
          <p className={css.notice} role="status">{t('kbAiLoading')}</p>
        )}
        {errorText !== null && activeSession === null && (
          <p className={css.notice} role="alert">{errorText}</p>
        )}
        {activeSession !== null && (
          <SessionProvider session={activeSession.ref}>
            {renderSlot('oh-my-knowledge.editor.conversation', {})}
          </SessionProvider>
        )}
      </div>
    </div>
  )
}
