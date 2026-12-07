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

/**
 * Collapsible right-side AI editing sidebar inside the Knowledge Base workspace.
 * Registered on `oh-my-knowledge.editor.sidebar` so `SessionProvider` and `renderSlot` arrive via Slot injection.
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
  const [sessionRef, setSessionRef] = useState<SessionReference | null>(null)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [creatingNew, setCreatingNew] = useState(false)
  const activeRef = useRef<SessionReference | null>(null)
  const mountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  const mountSession = useCallback(async (id: string, seq: number) => {
    const next = await retainSession(id as SessionId)
    if (!mountedRef.current || requestSeqRef.current !== seq) {
      next?.release()
      return
    }
    if (next === undefined) {
      setErrorText(t('kbAiUnavailable'))
      setLoading(false)
      return
    }
    const previous = activeRef.current
    activeRef.current = next
    setSessionRef(next)
    setSessionId(id)
    setErrorText(null)
    setLoading(false)
    previous?.release()
  }, [retainSession, t])

  useEffect(() => {
    const seq = ++requestSeqRef.current
    setLoading(true)
    setErrorText(null)

    void (async () => {
      try {
        const res = await api.getOrCreateKbSession(kbId)
        if (!mountedRef.current || requestSeqRef.current !== seq) return
        await mountSession(res.sessionId, seq)
      } catch (error: unknown) {
        if (!mountedRef.current || requestSeqRef.current !== seq) return
        setLoading(false)
        setErrorText(error instanceof Error ? error.message : String(error))
      }
    })()
  }, [api, kbId, mountSession])

  // Release retained SessionReference cleanly on unmount.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      requestSeqRef.current += 1
      activeRef.current?.release()
      activeRef.current = null
    }
  }, [])

  // Debounce syncing active open document/reference & editor selection to the Host session log
  // so mouse-drag selection updates never spam RPCs or bloat durable session records.
  useEffect(() => {
    if (sessionId === null) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      const context = activeDocPath !== null && activeFileKind !== null
        ? { path: activeDocPath, fileKind: activeFileKind, selection }
        : null
      void api.setKbEditorContext(sessionId, context, controller.signal).catch(() => undefined)
    }, 400)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, sessionId, activeDocPath, activeFileKind, selection])

  // Dispatch any one-shot prompt queued by SourcePreviewPane ("Create note with AI").
  useEffect(() => {
    if (pendingAiPrompt === null || sessionRef === null) return
    const prompt = consumePendingAiPrompt()
    if (prompt === null) return
    void sessionRef.ready.then(
      binding => binding.session.prompt([{ type: 'text', text: prompt }], 'queue'),
      () => undefined,
    )
  }, [consumePendingAiPrompt, pendingAiPrompt, sessionRef])

  const handleNewSession = async () => {
    if (creatingNew) return
    const seq = ++requestSeqRef.current
    setCreatingNew(true)
    setErrorText(null)
    try {
      const res = await api.createNewKbSession(kbId)
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      await mountSession(res.sessionId, seq)
    } catch (error: unknown) {
      if (!mountedRef.current || requestSeqRef.current !== seq) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current) setCreatingNew(false)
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
            disabled={creatingNew}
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

      {(activeDocPath !== null || selection !== null) && (
        <div className={css.contextBar}>
          {activeDocPath !== null && activeFileKind !== null && (
            <span className={css.contextPill} title={activeDocPath}>
              {activeFileKind === 'markdown'
                ? t('kbAiContextDoc', { path: activeDocPath })
                : t('kbAiContextSource', { path: activeDocPath })}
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
        {loading && sessionRef === null && (
          <p className={css.notice} role="status">{t('kbAiLoading')}</p>
        )}
        {errorText !== null && sessionRef === null && (
          <p className={css.notice} role="alert">{errorText}</p>
        )}
        {sessionRef !== null && (
          <SessionProvider session={sessionRef}>
            {renderSlot('oh-my-knowledge.editor.conversation', {})}
          </SessionProvider>
        )}
      </div>
    </div>
  )
}
