import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { searchKeymap } from '@codemirror/search'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers } from '@codemirror/view'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { countPlainTextStats } from '../../shared/markdown-utils.ts'
import { lowerExtension } from '../../shared/path.ts'
import type { DocPath, DocVersion, KnowledgeBaseId } from '../../shared/types.ts'
import { KbClientError, type KnowledgeClientApi } from '../api.ts'
import { saveReferenceFile, type SourceFileSaveResult } from '../desktop.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import { DocumentRefreshButton } from './DocumentRefreshButton.tsx'
import {
  isDocNotFoundError,
  resolveDiskReadErrorReconciliation,
  resolveDiskReadReconciliation,
  type DocRefreshRequest,
  type DocumentRefreshOutcome,
  type EditorConflictState,
  type EditorSaveState,
} from './refresh-helpers.ts'
import { VersionHistoryModal } from './VersionHistoryModal.tsx'
import css from './TextEditorPane.module.css'

export interface TextEditorPaneProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly docPath: DocPath
  readonly targetLine?: number
  readonly showAiPanel: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly refreshRequest?: DocRefreshRequest | null
  readonly refreshing?: boolean
  readonly syncedNotice?: boolean
  readonly canSaveAs?: boolean
  readonly onSaveSourceFile?: (options: {
    readonly url: string
    readonly filename: string
    readonly mediaType?: string
    readonly signal?: AbortSignal
  }) => Promise<SourceFileSaveResult>
  readonly t: TranslateNS<typeof NS>
  readonly onToggleAiPanel: () => void
  readonly onGoBack: () => void
  readonly onGoForward: () => void
  readonly onRefreshDoc?: () => void
  readonly onRefreshSettled?: (seq: number, outcome: DocumentRefreshOutcome) => void
  readonly onFileDeleted?: (kbId: KnowledgeBaseId, path: DocPath) => void
  /** Register an async pre-move flush callback returning `true` only when no unsaved edits or conflict remain. */
  readonly onRegisterFlushSave?: (flush: () => Promise<boolean>) => () => void
  readonly onSelectionChange: (selection: ActiveEditorSelection | null) => void
  readonly onError: (message: string) => void
}

const PLAIN_TEXT_CM_THEME = EditorView.theme({
  '&': {
    color: 'var(--dsw-alias-label-primary)',
    backgroundColor: 'transparent',
  },
  '.cm-content': {
    caretColor: 'var(--dsw-alias-label-primary)',
  },
  '.cm-cursor, .cm-dropCursor': {
    borderLeftColor: 'var(--dsw-alias-label-primary)',
  },
  '.cm-gutters': {
    backgroundColor: 'transparent',
    color: 'var(--dsw-alias-label-tertiary)',
    borderRight: '0.5px solid var(--dsw-alias-border-l2)',
  },
  '.cm-activeLineGutter': {
    backgroundColor: 'transparent',
  },
})

function getConflictBannerText(conflict: EditorConflictState, t: TranslateNS<typeof NS>): string {
  switch (conflict.reason) {
    case 'deleted':
      return t('conflictDeletedNotice')
    case 'unsaved-refresh':
      return t('conflictUnsavedRefresh')
    case 'modified':
      return t('conflictNotice')
  }
}

function formatStatCount(
  count: number,
  singularKey: 'docStatsWordSingular' | 'docStatsLineSingular',
  pluralKey: 'docStatsWords' | 'docStatsLines',
  t: TranslateNS<typeof NS>,
): string {
  if (count === 1) return t(singularKey)
  return t(pluralKey, { count })
}

function getStatusLabel(
  saveState: EditorSaveState,
  refreshing: boolean,
  syncedNotice: boolean,
  t: TranslateNS<typeof NS>,
): string {
  switch (saveState.status) {
    case 'saving':
      return t('saving')
    case 'dirty':
      return t('unsaved')
    case 'conflict':
      return getConflictBannerText(saveState.conflict, t)
    case 'saved':
      if (refreshing) return t('refreshing')
      if (syncedNotice) return t('refreshed')
      return t('saved')
  }
}

function isBinaryDetectedError(error: unknown): boolean {
  return error instanceof KbClientError
    && error.code === 'doc/invalid-extension'
    && error.details.binaryDetected === true
}

/**
 * Plain-text and source-code editor pane for custom visible UTF-8 files (e.g. `.txt`, `.json`, `.yaml`, `.ts`, `.py`).
 * Reuses CodeMirror 6 with debounced auto-save, Cmd/Ctrl+S manual checkpoints, CAS conflict detection,
 * live word/line counts, per-file version history, and binary-content fallback protection.
 */
export function TextEditorPane({
  api,
  kbId,
  kbName,
  docPath,
  targetLine,
  showAiPanel,
  canGoBack,
  canGoForward,
  refreshRequest = null,
  refreshing = false,
  syncedNotice = false,
  canSaveAs = false,
  onSaveSourceFile,
  t,
  onToggleAiPanel,
  onGoBack,
  onGoForward,
  onRefreshDoc,
  onRefreshSettled,
  onFileDeleted,
  onRegisterFlushSave,
  onSelectionChange,
  onError,
}: TextEditorPaneProps) {
  const [content, setContent] = useState('')
  const [version, setVersion] = useState<DocVersion | undefined>(undefined)
  const [saveState, setSaveState] = useState<EditorSaveState>({ status: 'saved' })
  const [externalRevision, setExternalRevision] = useState(0)
  const [jumpTarget, setJumpTarget] = useState<{ readonly line: number; readonly seq: number } | undefined>(() =>
    targetLine !== undefined ? { line: targetLine, seq: 1 } : undefined,
  )
  const [loading, setLoading] = useState(true)
  const [binaryDetected, setBinaryDetected] = useState(false)
  const [savingDownload, setSavingDownload] = useState(false)
  const [showHistory, setShowHistory] = useState(false)

  const editorMountRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const applyingExternalRef = useRef(false)
  const mountedRef = useRef(true)
  const dirtyRef = useRef(false)
  const binaryDetectedRef = useRef(false)
  const inFlightSaveRef = useRef(false)
  const inFlightSavePromiseRef = useRef<Promise<boolean> | null>(null)
  const versionRef = useRef<DocVersion | undefined>(undefined)
  const contentRef = useRef('')
  const saveStateRef = useRef<EditorSaveState>(saveState)
  const handledRefreshSeqRef = useRef(refreshRequest?.seq ?? 0)
  const downloadAbortRef = useRef<AbortController | null>(null)
  const onFileDeletedRef = useRef(onFileDeleted)
  const onErrorRef = useRef(onError)
  const onRefreshSettledRef = useRef(onRefreshSettled)
  const onSelectionChangeRef = useRef(onSelectionChange)

  versionRef.current = version
  contentRef.current = content
  saveStateRef.current = saveState
  binaryDetectedRef.current = binaryDetected
  onFileDeletedRef.current = onFileDeleted
  onErrorRef.current = onError
  onRefreshSettledRef.current = onRefreshSettled
  onSelectionChangeRef.current = onSelectionChange

  // Flush any unsaved edit when unmounting or switching documents.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      downloadAbortRef.current?.abort()
      downloadAbortRef.current = null
      if (dirtyRef.current && !inFlightSaveRef.current && !binaryDetectedRef.current) {
        dirtyRef.current = false
        void api.saveMarkdown(kbId, docPath, contentRef.current, versionRef.current).catch(() => undefined)
      }
    }
  }, [api, kbId, docPath])

  useEffect(() => {
    if (targetLine === undefined) return
    setJumpTarget(prev => ({ line: targetLine, seq: (prev?.seq ?? 0) + 1 }))
  }, [targetLine])

  const loadFromDisk = useCallback(async (signal?: AbortSignal) => {
    setLoading(true)
    setBinaryDetected(false)
    try {
      const doc = await api.readMarkdown(kbId, docPath, signal)
      if (signal?.aborted) return
      setContent(doc.content)
      setVersion(doc.version)
      dirtyRef.current = false
      setSaveState({ status: 'saved' })
      setExternalRevision(r => r + 1)
    } catch (error: unknown) {
      if (!signal?.aborted) {
        if (isDocNotFoundError(error)) {
          onFileDeletedRef.current?.(kbId, docPath)
          return
        }
        if (isBinaryDetectedError(error)) {
          setBinaryDetected(true)
          dirtyRef.current = false
          setSaveState({ status: 'saved' })
          return
        }
        onErrorRef.current(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [api, kbId, docPath])

  useEffect(() => {
    const controller = new AbortController()
    void loadFromDisk(controller.signal)
    return () => controller.abort()
  }, [loadFromDisk])

  const handleEdit = useCallback((nextText: string) => {
    setContent(nextText)
    dirtyRef.current = true
    setSaveState(prev => (prev.status === 'conflict' ? prev : { status: 'dirty' }))
  }, [])

  const latestHandleEdit = useRef(handleEdit)
  latestHandleEdit.current = handleEdit

  // Mount CodeMirror 6 once content finishes loading (when not binary).
  useEffect(() => {
    if (loading || binaryDetected) return
    const mount = editorMountRef.current
    if (mount === null) return

    const state = EditorState.create({
      doc: contentRef.current,
      extensions: [
        lineNumbers(),
        history(),
        PLAIN_TEXT_CM_THEME,
        EditorView.lineWrapping,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applyingExternalRef.current) {
            latestHandleEdit.current(update.state.doc.toString())
          }
          if (update.selectionSet) {
            const sel = update.state.selection.main
            if (sel.empty) {
              onSelectionChangeRef.current(null)
            } else {
              const startLine = update.state.doc.lineAt(sel.from).number
              const endLine = update.state.doc.lineAt(sel.to).number
              const text = update.state.sliceDoc(sel.from, sel.to)
              onSelectionChangeRef.current({ startLine, endLine, text })
            }
          }
        }),
      ],
    })

    const view = new EditorView({ state, parent: mount })
    viewRef.current = view

    return () => {
      view.destroy()
      viewRef.current = null
    }
  }, [kbId, docPath, loading, binaryDetected])

  // Apply external refreshes (SSE / AI edit / version restore / conflict reload) without interfering with active typing.
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    const nextContent = contentRef.current
    const current = view.state.doc.toString()
    if (current === nextContent) return
    applyingExternalRef.current = true
    try {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: nextContent },
      })
    } finally {
      applyingExternalRef.current = false
    }
  }, [externalRevision])

  // Scroll to requested 1-based line (e.g. search hit or kb:// citation).
  useEffect(() => {
    const view = viewRef.current
    if (view === null || jumpTarget === undefined || jumpTarget.line < 1) return
    const clamped = Math.min(jumpTarget.line, view.state.doc.lines)
    const lineInfo = view.state.doc.line(clamped)
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    })
  }, [jumpTarget, loading])

  const reconcileWithDisk = useCallback((
    mode: 'external' | 'manual',
    signal: AbortSignal,
    onSettled: (outcome: DocumentRefreshOutcome) => void,
  ) => {
    void api.readMarkdown(kbId, docPath, signal).then(
      (fresh) => {
        if (signal.aborted) return
        setBinaryDetected(false)
        const action = resolveDiskReadReconciliation({
          dirty: dirtyRef.current,
          currentVersion: versionRef.current,
          fresh: { content: fresh.content, version: fresh.version },
          mode,
        })
        switch (action.kind) {
          case 'reload':
            setContent(action.content)
            setVersion(action.version)
            setSaveState({ status: 'saved' })
            setExternalRevision(r => r + 1)
            onSettled('synced')
            return
          case 'assets-only':
            onSettled('synced')
            return
          case 'keep-dirty':
            onSettled('synced')
            return
          case 'conflict':
            setSaveState({ status: 'conflict', conflict: action.conflict })
            onSettled('conflict')
            return
        }
      },
      (error: unknown) => {
        if (signal.aborted) return
        if (isBinaryDetectedError(error)) {
          setBinaryDetected(true)
          dirtyRef.current = false
          setSaveState({ status: 'saved' })
          onSettled('synced')
          return
        }
        const action = resolveDiskReadErrorReconciliation({
          dirty: dirtyRef.current,
          mode,
          error,
        })
        switch (action.kind) {
          case 'file-deleted':
            onFileDeletedRef.current?.(kbId, docPath)
            onSettled('deleted')
            return
          case 'conflict-deleted':
            setSaveState({ status: 'conflict', conflict: { reason: 'deleted' } })
            onSettled('conflict')
            return
          case 'error':
            onErrorRef.current(action.message)
            onSettled('error')
            return
          case 'ignore':
            onSettled('error')
            return
        }
      },
    )
  }, [api, kbId, docPath])

  useEffect(() => {
    if (refreshRequest === null) return
    if (refreshRequest.seq <= handledRefreshSeqRef.current) return
    if (refreshRequest.kbId !== kbId || refreshRequest.path !== docPath) return
    const seq = refreshRequest.seq
    handledRefreshSeqRef.current = seq
    const controller = new AbortController()
    let settled = false
    const reportSettled = (outcome: DocumentRefreshOutcome) => {
      if (settled) return
      settled = true
      onRefreshSettledRef.current?.(seq, outcome)
    }
    reconcileWithDisk(refreshRequest.mode, controller.signal, reportSettled)
    return () => {
      controller.abort()
      reportSettled('error')
    }
  }, [refreshRequest, kbId, docPath, reconcileWithDisk])

  const performSave = useCallback(async (
    forceOverwrite = false,
    saveOrigin: 'auto' | 'manual' = 'auto',
  ): Promise<boolean> => {
    if (binaryDetectedRef.current) return true
    const manualCheckpointOnClean = saveOrigin === 'manual' && saveStateRef.current.status !== 'conflict'
    if ((!dirtyRef.current && !forceOverwrite && !manualCheckpointOnClean) || inFlightSaveRef.current) {
      return !dirtyRef.current && saveStateRef.current.status !== 'conflict'
    }
    const submittedContent = contentRef.current
    const currentState = saveStateRef.current
    const recreateDeleted = forceOverwrite
      && currentState.status === 'conflict'
      && currentState.conflict.reason === 'deleted'
    inFlightSaveRef.current = true
    const savingState: EditorSaveState = { status: 'saving' }
    saveStateRef.current = savingState
    setSaveState(savingState)
    const runSave = async (): Promise<boolean> => {
      try {
        let saved
        if (recreateDeleted) {
          saved = await api.createMarkdown(kbId, docPath, submittedContent)
        } else {
          saved = await api.saveMarkdown(
            kbId,
            docPath,
            submittedContent,
            forceOverwrite ? undefined : versionRef.current,
            undefined,
            { saveOrigin },
          )
        }
        versionRef.current = saved.version
        if (!mountedRef.current) {
          if (contentRef.current !== submittedContent) {
            void api.saveMarkdown(kbId, docPath, contentRef.current, saved.version, undefined, { saveOrigin: 'auto' }).catch(() => undefined)
          }
          return true
        }
        setVersion(saved.version)
        if (contentRef.current === submittedContent) {
          dirtyRef.current = false
          const savedState: EditorSaveState = { status: 'saved' }
          saveStateRef.current = savedState
          setSaveState(savedState)
          return true
        }
        dirtyRef.current = true
        const dirtyState: EditorSaveState = { status: 'dirty' }
        saveStateRef.current = dirtyState
        setSaveState(dirtyState)
        return false
      } catch (error: unknown) {
        if (!mountedRef.current) return false
        if (isDocNotFoundError(error)) {
          const deletedConflict: EditorSaveState = { status: 'conflict', conflict: { reason: 'deleted' } }
          saveStateRef.current = deletedConflict
          setSaveState(deletedConflict)
          return false
        }
        if (error instanceof KbClientError && error.code === 'doc/version-conflict') {
          const currentContent = typeof error.details.currentContent === 'string' ? error.details.currentContent : ''
          const currentVersion = typeof error.details.currentVersion === 'string'
            ? (error.details.currentVersion as DocVersion)
            : undefined
          const disk = currentVersion !== undefined ? { content: currentContent, version: currentVersion } : null
          const modifiedConflict: EditorSaveState = { status: 'conflict', conflict: { reason: 'modified', disk } }
          saveStateRef.current = modifiedConflict
          setSaveState(modifiedConflict)
          return false
        }
        const retryDirty: EditorSaveState = { status: 'dirty' }
        saveStateRef.current = retryDirty
        setSaveState(retryDirty)
        onErrorRef.current(error instanceof Error ? error.message : String(error))
        return false
      } finally {
        inFlightSaveRef.current = false
        inFlightSavePromiseRef.current = null
      }
    }
    const promise = runSave()
    inFlightSavePromiseRef.current = promise
    return await promise
  }, [api, kbId, docPath])

  const flushPendingSave = useCallback(async (): Promise<boolean> => {
    if (binaryDetectedRef.current) return true
    const isCleanlySaved = (): boolean => !dirtyRef.current && saveStateRef.current.status !== 'conflict'
    if (inFlightSavePromiseRef.current !== null) {
      const prevOk = await inFlightSavePromiseRef.current
      if (!prevOk && !dirtyRef.current) return false
    }
    if (saveStateRef.current.status === 'conflict') {
      return false
    }
    if (dirtyRef.current) {
      const savedOk = await performSave(false, 'auto')
      if (!savedOk) return false
    }
    return isCleanlySaved()
  }, [performSave])

  const flushBeforeVersionAction = useCallback(async (): Promise<{ readonly ok: boolean; readonly version?: string }> => {
    const ok = await flushPendingSave()
    return { ok, version: versionRef.current }
  }, [flushPendingSave])

  useEffect(() => {
    if (onRegisterFlushSave === undefined) return
    return onRegisterFlushSave(flushPendingSave)
  }, [onRegisterFlushSave, flushPendingSave])

  // Debounced auto-save (800ms after last edit)
  useEffect(() => {
    if (binaryDetected || saveState.status !== 'dirty') return
    const timer = setTimeout(() => {
      void performSave(false, 'auto')
    }, 800)
    return () => clearTimeout(timer)
  }, [content, saveState.status, binaryDetected, performSave])

  // Cmd/Ctrl+S immediate manual save & version checkpoint
  useEffect(() => {
    if (binaryDetected) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void performSave(false, 'manual')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [binaryDetected, performSave])

  const handleDownloadBinary = async () => {
    if (savingDownload) return
    const controller = new AbortController()
    downloadAbortRef.current = controller
    setSavingDownload(true)
    try {
      const saveFn = onSaveSourceFile ?? saveReferenceFile
      const filename = docPath.split('/').pop() ?? docPath
      await saveFn({
        url: api.buildSourceUrl(kbId, docPath, { download: true }),
        filename,
        mediaType: 'application/octet-stream',
        signal: controller.signal,
      })
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        onError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (downloadAbortRef.current === controller) downloadAbortRef.current = null
      if (!controller.signal.aborted) setSavingDownload(false)
    }
  }

  const ext = lowerExtension(docPath)
  const badgeText = ext !== '' ? ext.slice(1) : t('textEditorBadge')
  const docStats = useMemo(() => countPlainTextStats(content), [content])
  const wordsLabel = formatStatCount(docStats.words, 'docStatsWordSingular', 'docStatsWords', t)
  const linesLabel = formatStatCount(docStats.lines, 'docStatsLineSingular', 'docStatsLines', t)
  const statusLabel = binaryDetected ? '' : getStatusLabel(saveState, refreshing, syncedNotice, t)

  let downloadLabel: string
  if (savingDownload) {
    downloadLabel = t('sourceSaving')
  } else if (canSaveAs) {
    downloadLabel = t('sourceSaveAs')
  } else {
    downloadLabel = t('sourceDownload')
  }

  return (
    <div className={css.pane} data-omk-text-editor="">
      <div className={css.topbar}>
        <div className={css.navBtns}>
          <Button variant="ghost" disabled={!canGoBack} onClick={onGoBack} title={t('back')} aria-label={t('back')}>←</Button>
          <Button variant="ghost" disabled={!canGoForward} onClick={onGoForward} title={t('forward')} aria-label={t('forward')}>→</Button>
          {onRefreshDoc !== undefined && (
            <DocumentRefreshButton refreshing={refreshing} t={t} onClick={onRefreshDoc} />
          )}
        </div>

        <div className={css.breadcrumb} title={`${kbName} / ${docPath}`}>
          {kbName} / {docPath}
        </div>

        <span className={css.badge}>{badgeText}</span>

        {statusLabel !== '' && <span className={css.statusText}>{statusLabel}</span>}

        <div className={css.controls}>
          <Button
            variant={showHistory ? 'outline' : 'ghost'}
            data-omk-history-btn=""
            onClick={() => setShowHistory(true)}
          >
            {t('versionHistory')}
          </Button>
          <Button variant={showAiPanel ? 'outline' : 'ghost'} onClick={onToggleAiPanel}>
            {t('aiAssistant')}
          </Button>
        </div>
      </div>

      {saveState.status === 'conflict' && !binaryDetected && (
        <div className={css.conflictBar} role="alert">
          <span>{getConflictBannerText(saveState.conflict, t)}</span>
          <div className={css.conflictActions}>
            {saveState.conflict.reason !== 'deleted' && (
              <Button
                variant="outline"
                onClick={() => {
                  const disk = saveState.conflict.reason === 'deleted' ? null : saveState.conflict.disk
                  if (disk !== null) {
                    setContent(disk.content)
                    setVersion(disk.version)
                    dirtyRef.current = false
                    setSaveState({ status: 'saved' })
                    setExternalRevision(r => r + 1)
                  } else {
                    void loadFromDisk()
                  }
                }}
              >
                {t('conflictReload')}
              </Button>
            )}
            <Button variant="primary" onClick={() => void performSave(true, 'manual')}>
              {saveState.conflict.reason === 'deleted' ? t('conflictKeepAndSave') : t('conflictOverwrite')}
            </Button>
          </div>
        </div>
      )}

      {binaryDetected ? (
        <div className={css.binaryFallback} data-omk-binary-fallback="">
          <div className={css.binaryCard}>
            <h4 className={css.binaryTitle}>{t('sourceBinaryTitle')}</h4>
            <p className={css.binaryDesc}>{t('textEditorBinaryFallback')}</p>
            <Button variant="primary" disabled={savingDownload} onClick={() => void handleDownloadBinary()}>
              {downloadLabel}
            </Button>
          </div>
        </div>
      ) : (
        <div className={css.editorBody}>
          {!loading && <div ref={editorMountRef} className={css.editorMount} />}
        </div>
      )}

      <footer className={css.statusBar} data-omk-doc-stats="" aria-label={t('docStatsAriaLabel')}>
        {!loading && !binaryDetected && (
          <>
            <span className={css.statusMetric} data-omk-word-count="">{wordsLabel}</span>
            <span className={css.statusSeparator} aria-hidden="true">·</span>
            <span className={css.statusMetric} data-omk-line-count="">{linesLabel}</span>
          </>
        )}
      </footer>

      <VersionHistoryModal
        open={showHistory}
        api={api}
        kbId={kbId}
        path={docPath}
        currentContent={binaryDetected ? undefined : content}
        currentVersion={binaryDetected ? undefined : version}
        hasUnsavedChanges={!binaryDetected && (saveState.status === 'dirty' || saveState.status === 'saving')}
        onFlushBeforeAction={binaryDetected ? undefined : flushBeforeVersionAction}
        canSaveAs={canSaveAs}
        onSaveSourceFile={onSaveSourceFile}
        onRestored={() => {
          void loadFromDisk()
        }}
        onClose={() => setShowHistory(false)}
        t={t}
      />
    </div>
  )
}
