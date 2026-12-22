import { useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ExtractedSourceDocument } from '../../extract/types.ts'
import { sourceMimeTypeForPath } from '../../shared/path.ts'
import type { DocPath, KnowledgeBaseId, SourceFileKind } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import { isDesktopScheme, saveReferenceFile, type SourceFileSaveResult } from '../desktop.ts'
import type { NS } from '../locales.ts'
import { DocumentRefreshButton } from './DocumentRefreshButton.tsx'
import {
  isDocNotFoundError,
  type DocumentRefreshOutcome,
  type SourceRefreshRequest,
} from './refresh-helpers.ts'
import { TableViewer } from './TableViewer.tsx'
import { VersionHistoryModal } from './VersionHistoryModal.tsx'
import css from './SourcePreviewPane.module.css'

export interface SourcePreviewPaneProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly path: DocPath
  readonly fileKind: SourceFileKind
  readonly targetPage?: number
  readonly targetSheet?: string
  readonly targetRow?: number
  readonly showAiPanel: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly refreshRequest?: SourceRefreshRequest | null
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
  readonly onGoBack: () => void
  readonly onGoForward: () => void
  readonly onRefreshDoc?: () => void
  readonly onRefreshSettled?: (seq: number, outcome: DocumentRefreshOutcome) => void
  readonly onFileDeleted?: (kbId: KnowledgeBaseId, path: DocPath) => void
  readonly onToggleAiPanel: () => void
  readonly onCreateNoteWithAi: (prompt: string) => void
  readonly onError: (message: string) => void
}

/**
 * Read-only reference document previewer for PDF, Word, Excel, CSV/TSV, and PowerPoint files.
 * Uses native PDF iframe for PDFs, `dsh-office-kit` PDF preview with automatic extracted-text fallback for Word/PPT,
 * and shared paginated `TableViewer` for Excel & CSV/TSV.
 */
export function SourcePreviewPane({
  api,
  kbId,
  kbName,
  path,
  fileKind,
  targetPage,
  targetSheet,
  targetRow,
  showAiPanel,
  canGoBack,
  canGoForward,
  refreshRequest = null,
  refreshing = false,
  syncedNotice = false,
  canSaveAs = false,
  onSaveSourceFile,
  t,
  onGoBack,
  onGoForward,
  onRefreshDoc,
  onRefreshSettled,
  onFileDeleted,
  onToggleAiPanel,
  onCreateNoteWithAi,
  onError,
}: SourcePreviewPaneProps) {
  const isTabular = fileKind === 'excel' || fileKind === 'csv'
  const isPdfNative = fileKind === 'pdf'
  const isOfficeDoc = fileKind === 'word' || fileKind === 'ppt'
  const desktopScheme = isDesktopScheme()

  const [extracted, setExtracted] = useState<ExtractedSourceDocument | null>(null)
  const [viewMode, setViewMode] = useState<'visual' | 'text'>('visual')
  const [pdfAvailable, setPdfAvailable] = useState<boolean>(fileKind === 'pdf')
  const [desktopPdfBlobUrl, setDesktopPdfBlobUrl] = useState<string | null>(null)
  const [pdfLoading, setPdfLoading] = useState<boolean>(() => desktopScheme && (isPdfNative || isOfficeDoc))
  const [saving, setSaving] = useState<boolean>(false)
  const [showHistory, setShowHistory] = useState<boolean>(false)
  const [restoreSeq, setRestoreSeq] = useState<number>(0)
  const saveAbortRef = useRef<AbortController | null>(null)
  const onFileDeletedRef = useRef(onFileDeleted)
  onFileDeletedRef.current = onFileDeleted
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const onRefreshSettledRef = useRef(onRefreshSettled)
  onRefreshSettledRef.current = onRefreshSettled

  // Cancel any in-flight file fetch/save when switching files or unmounting.
  useEffect(() => {
    return () => {
      saveAbortRef.current?.abort()
      saveAbortRef.current = null
    }
  }, [kbId, path])

  const matchedRefreshSeq = refreshRequest !== null && refreshRequest.kbId === kbId && refreshRequest.path === path
    ? refreshRequest.seq
    : 0
  const effectiveRefreshSeq = matchedRefreshSeq + restoreSeq
  const cacheTag = effectiveRefreshSeq > 0 ? String(effectiveRefreshSeq) : undefined

  useEffect(() => {
    const controller = new AbortController()
    let createdBlobUrl: string | undefined
    let settled = false
    const reportSettled = (outcome: DocumentRefreshOutcome) => {
      if (matchedRefreshSeq <= 0 || settled) return
      settled = true
      onRefreshSettledRef.current?.(matchedRefreshSeq, outcome)
    }
    setExtracted(null)
    setViewMode('visual')
    setPdfAvailable(isPdfNative)
    setDesktopPdfBlobUrl(null)
    setPdfLoading(false)

    void api.getSourceExtracted(kbId, path, controller.signal).then(
      (doc) => {
        if (controller.signal.aborted) return
        setExtracted(doc)
        reportSettled('synced')
      },
      (err: unknown) => {
        if (controller.signal.aborted) return
        if (isDocNotFoundError(err)) {
          onFileDeletedRef.current?.(kbId, path)
          reportSettled('deleted')
          return
        }
        onErrorRef.current(err instanceof Error ? err.message : String(err))
        reportSettled('error')
      },
    )

    if ((isPdfNative || isOfficeDoc) && desktopScheme) {
      // Electron's Chromium PDF plugin does not reliably render inline iframes on custom schemes (`dsh-app://`).
      // Fetch authenticated bytes and render via a lifecycle-managed `blob:` URL, falling back to extracted text on failure.
      const pdfUrl = api.buildSourceUrl(kbId, path, { pdf: isOfficeDoc, cacheTag })
      setPdfLoading(true)
      void fetch(pdfUrl, { credentials: 'same-origin', signal: controller.signal })
        .then(async (res) => {
          if (!res.ok) throw new Error(`PDF preview unavailable (${res.status})`)
          const bytes = await res.arrayBuffer()
          if (controller.signal.aborted) return
          const blob = new Blob([bytes], { type: 'application/pdf' })
          createdBlobUrl = URL.createObjectURL(blob)
          setDesktopPdfBlobUrl(createdBlobUrl)
          setPdfAvailable(true)
          setPdfLoading(false)
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setDesktopPdfBlobUrl(null)
            setPdfAvailable(false)
            setPdfLoading(false)
            setViewMode('text')
          }
        })
    } else if (isOfficeDoc) {
      const pdfUrl = api.buildSourceUrl(kbId, path, { pdf: true, cacheTag })
      void fetch(pdfUrl, { method: 'HEAD', credentials: 'same-origin', signal: controller.signal })
        .then((res) => {
          if (!controller.signal.aborted) {
            setPdfAvailable(res.ok)
            if (!res.ok) setViewMode('text')
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setPdfAvailable(false)
            setViewMode('text')
          }
        })
    }

    return () => {
      controller.abort()
      reportSettled('error')
      if (createdBlobUrl !== undefined) {
        URL.revokeObjectURL(createdBlobUrl)
      }
    }
  }, [api, kbId, path, isPdfNative, isOfficeDoc, desktopScheme, matchedRefreshSeq, cacheTag])

  const downloadUrl = api.buildSourceUrl(kbId, path, { download: true, cacheTag })
  const filename = path.split('/').pop() ?? path
  const visualPdfBase = desktopScheme
    ? desktopPdfBlobUrl
    : api.buildSourceUrl(kbId, path, { pdf: isOfficeDoc, cacheTag })
  const visualPdfUrl = visualPdfBase !== null
    ? `${visualPdfBase}${targetPage ? `#page=${targetPage}` : ''}`
    : null

  const handleSaveFile = async () => {
    if (saving) return
    const controller = new AbortController()
    saveAbortRef.current = controller
    setSaving(true)
    try {
      const saveFn = onSaveSourceFile ?? saveReferenceFile
      await saveFn({
        url: downloadUrl,
        filename,
        mediaType: sourceMimeTypeForPath(path),
        signal: controller.signal,
      })
    } catch (error: unknown) {
      if (!controller.signal.aborted) {
        onError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (saveAbortRef.current === controller) {
        saveAbortRef.current = null
      }
      if (!controller.signal.aborted) {
        setSaving(false)
      }
    }
  }

  let statusText: string | null = null
  if (refreshing) {
    statusText = t('refreshing')
  } else if (syncedNotice) {
    statusText = t('refreshed')
  }

  let saveButtonLabel: string
  if (saving) {
    saveButtonLabel = t('sourceSaving')
  } else if (canSaveAs) {
    saveButtonLabel = t('sourceSaveAs')
  } else {
    saveButtonLabel = t('sourceDownload')
  }

  const renderPreviewBody = () => {
    if (isTabular) {
      return (
        <TableViewer
          api={api}
          kbId={kbId}
          path={path}
          initialSheet={targetSheet}
          highlightRow={targetRow}
          refreshSignal={effectiveRefreshSeq}
          t={t}
          onFileDeleted={onFileDeleted}
          onError={onError}
        />
      )
    }
    if (viewMode === 'visual' && pdfLoading) {
      return <div className={css.pdfLoading} role="status">{t('sourcePdfLoading')}</div>
    }
    if (viewMode === 'visual' && pdfAvailable && visualPdfUrl !== null) {
      return <iframe key={visualPdfUrl} className={css.pdfFrame} src={visualPdfUrl} title={path} />
    }
    return (
      <div className={css.textScroll}>
        {extracted?.sections.map((section, idx) => (
          <section key={idx} className={css.sectionCard}>
            <div className={css.sectionHeader}>
              {section.title ?? (
                section.locator.kind === 'page'
                  ? t('sourceSectionPage', { page: section.locator.page })
                  : t('sourceSectionFallback', { index: idx + 1 })
              )}
            </div>
            <pre className={css.sectionBody}>{section.text || '—'}</pre>
          </section>
        ))}
      </div>
    )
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

        <div className={css.breadcrumb} title={`${kbName} / ${path}`}>
          {kbName} / {path}
        </div>

        {statusText !== null && (
          <span className={css.statusText} role="status">{statusText}</span>
        )}

        <span className={css.badge}>{fileKind} · {t('readOnlyBadge')}</span>

        <div className={css.actions}>
          {!isTabular && pdfAvailable && (
            <Button variant="outline" onClick={() => setViewMode(m => (m === 'visual' ? 'text' : 'visual'))}>
              {viewMode === 'visual' ? t('sourceViewText') : t('sourceViewVisual')}
            </Button>
          )}
          <Button
            variant="outline"
            disabled={saving}
            onClick={() => void handleSaveFile()}
          >
            {saveButtonLabel}
          </Button>
          <Button
            variant={showHistory ? 'outline' : 'ghost'}
            data-omk-history-btn=""
            onClick={() => setShowHistory(true)}
          >
            {t('versionHistory')}
          </Button>
          <Button
            variant="primary"
            onClick={() => onCreateNoteWithAi(t('sourceCreateNotePrompt', { path }))}
          >
            {t('sourceToNote')}
          </Button>
          <Button variant={showAiPanel ? 'outline' : 'ghost'} onClick={onToggleAiPanel}>
            {t('aiAssistant')}
          </Button>
        </div>
      </div>

      {extracted !== null && extracted.lowTextPages.length > 0 && (
        <div className={css.noticeBanner}>{t('sourceLowTextWarning')}</div>
      )}

      {!isTabular && !pdfAvailable && !pdfLoading && (
        <div className={css.noticeBanner}>{t('sourcePreviewFallback')}</div>
      )}

      {renderPreviewBody()}

      <VersionHistoryModal
        open={showHistory}
        api={api}
        kbId={kbId}
        path={path}
        canSaveAs={canSaveAs}
        onSaveSourceFile={onSaveSourceFile}
        onRestored={() => {
          setRestoreSeq(n => n + 1)
          onRefreshDoc?.()
        }}
        onClose={() => setShowHistory(false)}
        t={t}
      />
    </div>
  )
}
