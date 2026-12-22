import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react'
import { Button, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { countMarkdownStats, extractHeadings, type ResolvedInternalLink } from '../../shared/markdown-utils.ts'
import type { DocPath, DocVersion, KnowledgeBaseId } from '../../shared/types.ts'
import { KbClientError, type KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import { DocumentRefreshButton } from './DocumentRefreshButton.tsx'
import { MarkdownPreview } from './MarkdownPreview.tsx'
import { MirrorEditor } from './MirrorEditor.tsx'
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
import { WysiwygEditor } from './WysiwygEditor.tsx'
import css from './EditorPane.module.css'

export interface EditorPaneProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly docPath: DocPath
  readonly targetLine?: number
  readonly colorScheme: 'light' | 'dark'
  readonly mode: 'wysiwyg' | 'mirror' | 'read'
  readonly showOutline: boolean
  readonly showAiPanel: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  /** Target-scoped refresh request triggered by Host SSE, sidebar refresh, or topbar refresh button. */
  readonly refreshRequest?: DocRefreshRequest | null
  readonly refreshing?: boolean
  readonly syncedNotice?: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onModeChange: (mode: 'wysiwyg' | 'mirror' | 'read') => void
  readonly onToggleOutline: () => void
  readonly onToggleAiPanel: () => void
  readonly onGoBack: () => void
  readonly onGoForward: () => void
  readonly onRefreshDoc?: () => void
  readonly onRefreshSettled?: (seq: number, outcome: DocumentRefreshOutcome) => void
  readonly onFileDeleted?: (kbId: KnowledgeBaseId, path: DocPath) => void
  /** Register an async pre-move flush callback returning `true` only when no unsaved edits or conflict remain. */
  readonly onRegisterFlushSave?: (flush: () => Promise<boolean>) => () => void
  readonly onSelectionChange: (selection: ActiveEditorSelection | null) => void
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
  readonly onError: (message: string) => void
}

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

function formatDocStatCount(
  count: number,
  singularKey: 'docStatsWordSingular' | 'docStatsLineSingular',
  pluralKey: 'docStatsWords' | 'docStatsLines',
  t: TranslateNS<typeof NS>,
): string {
  if (count === 1) return t(singularKey)
  return t(pluralKey, { count })
}

function getEditorStatusLabel(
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

/**
 * Center Markdown editing workspace supporting WYSIWYG (Milkdown), Split Mirror (CodeMirror 6 + live preview),
 * and Read mode with TOC outline, debounced auto-save, Ctrl/Cmd+S, image upload, and CAS conflict protection.
 */
export function EditorPane({
  api,
  kbId,
  kbName,
  docPath,
  targetLine,
  colorScheme,
  mode,
  showOutline,
  showAiPanel,
  canGoBack,
  canGoForward,
  refreshRequest = null,
  refreshing = false,
  syncedNotice = false,
  t,
  onModeChange,
  onToggleOutline,
  onToggleAiPanel,
  onGoBack,
  onGoForward,
  onRefreshDoc,
  onRefreshSettled,
  onFileDeleted,
  onRegisterFlushSave,
  onSelectionChange,
  onOpenInternalLink,
  onError,
}: EditorPaneProps) {
  const [content, setContent] = useState('')
  const [version, setVersion] = useState<DocVersion | undefined>(undefined)
  const [saveState, setSaveState] = useState<EditorSaveState>({ status: 'saved' })
  const [externalRevision, setExternalRevision] = useState(0)
  const [jumpTarget, setJumpTarget] = useState<{ readonly line: number; readonly seq: number } | undefined>(() =>
    targetLine !== undefined ? { line: targetLine, seq: 1 } : undefined,
  )
  const [assetRefreshSeq, setAssetRefreshSeq] = useState(0)
  const [showHistory, setShowHistory] = useState(false)
  const [loading, setLoading] = useState(true)

  const mountedRef = useRef(true)
  const dirtyRef = useRef(false)
  const inFlightSaveRef = useRef(false)
  const inFlightSavePromiseRef = useRef<Promise<boolean> | null>(null)
  const versionRef = useRef<DocVersion | undefined>(undefined)
  const contentRef = useRef('')
  const saveStateRef = useRef<EditorSaveState>(saveState)
  const handledRefreshSeqRef = useRef(refreshRequest?.seq ?? 0)
  const onFileDeletedRef = useRef(onFileDeleted)
  const onErrorRef = useRef(onError)
  const onRefreshSettledRef = useRef(onRefreshSettled)
  const imageInputRef = useRef<HTMLInputElement | null>(null)

  versionRef.current = version
  contentRef.current = content
  saveStateRef.current = saveState
  onFileDeletedRef.current = onFileDeleted
  onErrorRef.current = onError
  onRefreshSettledRef.current = onRefreshSettled

  // Flush any unsaved edit for THIS exact (kbId, docPath) when the document unmounts/switches.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (dirtyRef.current && !inFlightSaveRef.current) {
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

  const reconcileWithDisk = useCallback((
    mode: 'external' | 'manual',
    signal: AbortSignal,
    onSettled: (outcome: DocumentRefreshOutcome) => void,
  ) => {
    void api.readMarkdown(kbId, docPath, signal).then(
      (fresh) => {
        if (signal.aborted) return
        const action = resolveDiskReadReconciliation({
          dirty: dirtyRef.current,
          currentVersion: versionRef.current,
          fresh: { content: fresh.content, version: fresh.version },
          mode,
        })
        switch (action.kind) {
          case 'reload':
            setAssetRefreshSeq(n => n + 1)
            setContent(action.content)
            setVersion(action.version)
            setSaveState({ status: 'saved' })
            setExternalRevision(r => r + 1)
            onSettled('synced')
            return
          case 'assets-only':
            setAssetRefreshSeq(n => n + 1)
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

  // Respond to target-scoped SSE, sidebar refresh, and manual topbar refresh requests without losing edits.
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
          // If user edited further while this save was in flight before unmounting, persist the latest text once.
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
        // Newer keystrokes arrived while this save was in flight; keep dirty so the next auto-save flushes them.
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
    if (saveState.status !== 'dirty') return
    const timer = setTimeout(() => {
      void performSave(false, 'auto')
    }, 800)
    return () => clearTimeout(timer)
  }, [content, saveState.status, performSave])

  // Cmd/Ctrl+S immediate manual save & version checkpoint
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void performSave(false, 'manual')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [performSave])

  const handleEdit = useCallback((nextText: string) => {
    setContent(nextText)
    dirtyRef.current = true
    setSaveState(prev => (prev.status === 'conflict' ? prev : { status: 'dirty' }))
  }, [])

  const handleUploadImage = useCallback(async (file: File): Promise<string | null> => {
    try {
      const uploaded = await api.uploadMarkdownImage(kbId, docPath, file)
      return uploaded.relativePath
    } catch (error: unknown) {
      onErrorRef.current(error instanceof Error ? error.message : String(error))
      return null
    }
  }, [api, kbId, docPath])

  const handleToolbarImageChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files !== null ? Array.from(event.target.files) : []
    event.target.value = ''
    if (selected.length === 0) return
    const snippets: string[] = []
    for (const file of selected) {
      const rel = await handleUploadImage(file)
      if (rel !== null) snippets.push(`![](${rel})`)
    }
    if (snippets.length === 0) return
    const prefix = contentRef.current === '' || contentRef.current.endsWith('\n') ? '' : '\n'
    const next = `${contentRef.current}${prefix}${snippets.join('\n')}\n`
    handleEdit(next)
    setExternalRevision(r => r + 1)
  }

  const headings = useMemo(() => extractHeadings(content), [content])
  const docStats = useMemo(() => countMarkdownStats(content), [content])
  const wordsLabel = formatDocStatCount(docStats.words, 'docStatsWordSingular', 'docStatsWords', t)
  const linesLabel = formatDocStatCount(docStats.lines, 'docStatsLineSingular', 'docStatsLines', t)

  const assetCacheTag = assetRefreshSeq > 0
    ? `${version ?? ''}:${assetRefreshSeq}`
    : version

  const statusLabel = getEditorStatusLabel(saveState, refreshing, syncedNotice, t)

  const renderEditorBody = () => {
    if (loading) return null
    switch (mode) {
      case 'wysiwyg':
        return (
          <WysiwygEditor
            api={api}
            kbId={kbId}
            docPath={docPath}
            value={content}
            externalRevision={externalRevision}
            jumpTarget={jumpTarget}
            colorScheme={colorScheme}
            cacheTag={assetCacheTag}
            t={t}
            onChange={handleEdit}
            onUploadImage={handleUploadImage}
            onSelectionChange={onSelectionChange}
            onOpenInternalLink={onOpenInternalLink}
          />
        )
      case 'mirror':
        return (
          <MirrorEditor
            api={api}
            kbId={kbId}
            docPath={docPath}
            value={content}
            externalRevision={externalRevision}
            jumpTarget={jumpTarget}
            colorScheme={colorScheme}
            cacheTag={assetCacheTag}
            t={t}
            onChange={handleEdit}
            onUploadImage={handleUploadImage}
            onSelectionChange={onSelectionChange}
            onOpenInternalLink={onOpenInternalLink}
          />
        )
      case 'read':
        return (
          <div className={css.readScroll}>
            <MarkdownPreview
              api={api}
              kbId={kbId}
              docPath={docPath}
              content={content}
              jumpTarget={jumpTarget}
              colorScheme={colorScheme}
              cacheTag={assetCacheTag}
              t={t}
              onOpenInternalLink={onOpenInternalLink}
            />
          </div>
        )
    }
  }

  return (
    <div className={css.pane}>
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

        <span className={css.statusText}>{statusLabel}</span>

        <div className={css.controls}>
          {mode !== 'read' && (
            <>
              <Button variant="ghost" onClick={() => imageInputRef.current?.click()} title={t('uploadImage')} aria-label={t('uploadImage')}>
                {t('uploadImage')}
              </Button>
              <input
                ref={imageInputRef}
                className={css.hiddenInput}
                type="file"
                multiple
                accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/svg+xml"
                onChange={e => void handleToolbarImageChange(e)}
              />
            </>
          )}

          <SegmentedControl
            id="omk-editor-mode"
            label={t('editorModeLabel')}
            value={mode}
            onChange={next => onModeChange(next as 'wysiwyg' | 'mirror' | 'read')}
            options={[
              { value: 'wysiwyg', label: t('modeWysiwyg') },
              { value: 'mirror', label: t('modeMirror') },
              { value: 'read', label: t('modeRead') },
            ]}
          />

          <Button variant={showOutline ? 'outline' : 'ghost'} onClick={onToggleOutline}>
            {t('outline')}
          </Button>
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

      {saveState.status === 'conflict' && (
        <div className={css.conflictBar} role="alert">
          <span>{getConflictBannerText(saveState.conflict, t)}</span>
          <div className={css.conflictActions}>
            {saveState.conflict.reason !== 'deleted' && (
              <Button
                variant="outline"
                onClick={() => {
                  const disk = saveState.conflict.reason === 'deleted' ? null : saveState.conflict.disk
                  setAssetRefreshSeq(n => n + 1)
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

      <div className={css.bodyRow}>
        <div className={css.editorMain}>
          {renderEditorBody()}
        </div>

        {showOutline && (
          <aside className={css.outline}>
            <div className={css.outlineTitle}>{t('outline')}</div>
            {headings.length === 0 ? (
              <span className={css.outlineEmpty}>{t('noHeadings')}</span>
            ) : (
              headings.map(heading => (
                <button
                  key={`${heading.line}-${heading.slug}`}
                  type="button"
                  className={css.outlineItem}
                  style={{ '--omk-indent': `${6 + (heading.level - 1) * 10}px` } as CSSProperties}
                  title={heading.text}
                  onClick={() => setJumpTarget(prev => ({ line: heading.line, seq: (prev?.seq ?? 0) + 1 }))}
                >
                  {heading.text}
                </button>
              ))
            )}
          </aside>
        )}
      </div>

      <footer className={css.statusBar} data-omk-doc-stats="" aria-label={t('docStatsAriaLabel')}>
        {!loading && (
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
        currentContent={content}
        currentVersion={version}
        hasUnsavedChanges={saveState.status === 'dirty' || saveState.status === 'saving'}
        onFlushBeforeAction={flushBeforeVersionAction}
        onRestored={() => {
          void loadFromDisk()
        }}
        onClose={() => setShowHistory(false)}
        t={t}
      />
    </div>
  )
}
