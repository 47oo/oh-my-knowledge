import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react'
import { Button, SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { extractHeadings, type ResolvedInternalLink } from '../../shared/markdown-utils.ts'
import type { DocPath, DocVersion, KnowledgeBaseId } from '../../shared/types.ts'
import { KbClientError, type KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import { MarkdownPreview } from './MarkdownPreview.tsx'
import { MirrorEditor } from './MirrorEditor.tsx'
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
  /** Incremented by parent when Host SSE reports an external/AI change on this document. */
  readonly externalSignal: number
  readonly t: TranslateNS<typeof NS>
  readonly onModeChange: (mode: 'wysiwyg' | 'mirror' | 'read') => void
  readonly onToggleOutline: () => void
  readonly onToggleAiPanel: () => void
  readonly onGoBack: () => void
  readonly onGoForward: () => void
  readonly onSelectionChange: (selection: ActiveEditorSelection | null) => void
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
  readonly onError: (message: string) => void
}

type SaveState = 'saved' | 'dirty' | 'saving' | 'conflict'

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
  externalSignal,
  t,
  onModeChange,
  onToggleOutline,
  onToggleAiPanel,
  onGoBack,
  onGoForward,
  onSelectionChange,
  onOpenInternalLink,
  onError,
}: EditorPaneProps) {
  const [content, setContent] = useState('')
  const [version, setVersion] = useState<DocVersion | undefined>(undefined)
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [externalRevision, setExternalRevision] = useState(0)
  const [jumpTarget, setJumpTarget] = useState<{ readonly line: number; readonly seq: number } | undefined>(() =>
    targetLine !== undefined ? { line: targetLine, seq: 1 } : undefined,
  )
  const [conflictDisk, setConflictDisk] = useState<{ content: string; version: DocVersion } | null>(null)
  const [loading, setLoading] = useState(true)

  const mountedRef = useRef(true)
  const dirtyRef = useRef(false)
  const inFlightSaveRef = useRef(false)
  const versionRef = useRef<DocVersion | undefined>(undefined)
  const contentRef = useRef('')
  const imageInputRef = useRef<HTMLInputElement | null>(null)

  versionRef.current = version
  contentRef.current = content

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
      setSaveState('saved')
      setConflictDisk(null)
      setExternalRevision(r => r + 1)
    } catch (error: unknown) {
      if (!signal?.aborted) {
        onError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [api, kbId, docPath, onError])

  useEffect(() => {
    const controller = new AbortController()
    void loadFromDisk(controller.signal)
    return () => controller.abort()
  }, [loadFromDisk])

  // Respond to external/AI SSE changes: silent hot-reload if clean, conflict banner if dirty.
  useEffect(() => {
    if (externalSignal === 0) return
    const controller = new AbortController()
    void api.readMarkdown(kbId, docPath, controller.signal).then((fresh) => {
      if (controller.signal.aborted) return
      if (fresh.version === versionRef.current) return
      if (!dirtyRef.current) {
        setContent(fresh.content)
        setVersion(fresh.version)
        setExternalRevision(r => r + 1)
      } else {
        setConflictDisk({ content: fresh.content, version: fresh.version })
        setSaveState('conflict')
      }
    }).catch(() => undefined)
    return () => controller.abort()
  }, [externalSignal, api, kbId, docPath])

  const performSave = useCallback(async (forceOverwrite = false) => {
    if ((!dirtyRef.current && !forceOverwrite) || inFlightSaveRef.current) return
    const submittedContent = contentRef.current
    inFlightSaveRef.current = true
    setSaveState('saving')
    try {
      const saved = await api.saveMarkdown(
        kbId,
        docPath,
        submittedContent,
        forceOverwrite ? undefined : versionRef.current,
      )
      versionRef.current = saved.version
      if (!mountedRef.current) {
        // If user edited further while this save was in flight before unmounting, persist the latest text once.
        if (contentRef.current !== submittedContent) {
          void api.saveMarkdown(kbId, docPath, contentRef.current, saved.version).catch(() => undefined)
        }
        return
      }
      setVersion(saved.version)
      setConflictDisk(null)
      if (contentRef.current === submittedContent) {
        dirtyRef.current = false
        setSaveState('saved')
      } else {
        // Newer keystrokes arrived while this save was in flight; keep dirty so the next auto-save flushes them.
        dirtyRef.current = true
        setSaveState('dirty')
      }
    } catch (error: unknown) {
      if (!mountedRef.current) return
      if (error instanceof KbClientError && error.code === 'doc/version-conflict') {
        const currentContent = typeof error.details.currentContent === 'string' ? error.details.currentContent : ''
        const currentVersion = typeof error.details.currentVersion === 'string'
          ? (error.details.currentVersion as DocVersion)
          : undefined
        if (currentVersion !== undefined) {
          setConflictDisk({ content: currentContent, version: currentVersion })
        }
        setSaveState('conflict')
        return
      }
      setSaveState('dirty')
      onError(error instanceof Error ? error.message : String(error))
    } finally {
      inFlightSaveRef.current = false
    }
  }, [api, kbId, docPath, onError])

  // Debounced auto-save (800ms after last edit)
  useEffect(() => {
    if (saveState !== 'dirty') return
    const timer = setTimeout(() => {
      void performSave(false)
    }, 800)
    return () => clearTimeout(timer)
  }, [content, saveState, performSave])

  // Cmd/Ctrl+S immediate save
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault()
        void performSave(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [performSave])

  const handleEdit = useCallback((nextText: string) => {
    setContent(nextText)
    dirtyRef.current = true
    setSaveState(prev => (prev === 'conflict' ? 'conflict' : 'dirty'))
  }, [])

  const handleUploadImage = useCallback(async (file: File): Promise<string | null> => {
    try {
      const uploaded = await api.uploadMarkdownImage(kbId, docPath, file)
      return uploaded.relativePath
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
      return null
    }
  }, [api, kbId, docPath, onError])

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

  const statusLabel = saveState === 'saving'
    ? t('saving')
    : saveState === 'dirty'
      ? t('unsaved')
      : saveState === 'conflict'
        ? t('conflictNotice')
        : t('saved')

  return (
    <div className={css.pane}>
      <div className={css.topbar}>
        <div className={css.navBtns}>
          <Button variant="ghost" disabled={!canGoBack} onClick={onGoBack} title={t('back')} aria-label={t('back')}>←</Button>
          <Button variant="ghost" disabled={!canGoForward} onClick={onGoForward} title={t('forward')} aria-label={t('forward')}>→</Button>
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
          <Button variant={showAiPanel ? 'outline' : 'ghost'} onClick={onToggleAiPanel}>
            {t('aiAssistant')}
          </Button>
        </div>
      </div>

      {saveState === 'conflict' && (
        <div className={css.conflictBar} role="alert">
          <span>{t('conflictNotice')}</span>
          <div className={css.conflictActions}>
            <Button
              variant="outline"
              onClick={() => {
                if (conflictDisk !== null) {
                  setContent(conflictDisk.content)
                  setVersion(conflictDisk.version)
                  dirtyRef.current = false
                  setConflictDisk(null)
                  setSaveState('saved')
                  setExternalRevision(r => r + 1)
                } else {
                  void loadFromDisk()
                }
              }}
            >
              {t('conflictReload')}
            </Button>
            <Button variant="primary" onClick={() => void performSave(true)}>
              {t('conflictOverwrite')}
            </Button>
          </div>
        </div>
      )}

      <div className={css.bodyRow}>
        <div className={css.editorMain}>
          {loading ? null : mode === 'wysiwyg' ? (
            <WysiwygEditor
              api={api}
              kbId={kbId}
              docPath={docPath}
              value={content}
              externalRevision={externalRevision}
              jumpTarget={jumpTarget}
              colorScheme={colorScheme}
              t={t}
              onChange={handleEdit}
              onUploadImage={handleUploadImage}
              onSelectionChange={onSelectionChange}
              onOpenInternalLink={onOpenInternalLink}
            />
          ) : mode === 'mirror' ? (
            <MirrorEditor
              api={api}
              kbId={kbId}
              docPath={docPath}
              value={content}
              externalRevision={externalRevision}
              jumpTarget={jumpTarget}
              colorScheme={colorScheme}
              cacheTag={version}
              t={t}
              onChange={handleEdit}
              onUploadImage={handleUploadImage}
              onSelectionChange={onSelectionChange}
              onOpenInternalLink={onOpenInternalLink}
            />
          ) : (
            <div className={css.readScroll}>
              <MarkdownPreview
                api={api}
                kbId={kbId}
                docPath={docPath}
                content={content}
                jumpTarget={jumpTarget}
                colorScheme={colorScheme}
                cacheTag={version}
                t={t}
                onOpenInternalLink={onOpenInternalLink}
              />
            </div>
          )}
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
    </div>
  )
}
