import { useEffect, useRef, useState } from 'react'
import { Button, ImageLightbox } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ExtractedSourceDocument } from '../../extract/types.ts'
import { imageMimeTypeForPath, lowerExtension, sourceMimeTypeForPath } from '../../shared/path.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeFileKind } from '../../shared/types.ts'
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

/** Non-text file categories rendered by {@link SourcePreviewPane}. */
export type PreviewableFileKind = Exclude<KnowledgeFileKind, 'markdown' | 'text'>

export interface SourcePreviewPaneProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly path: DocPath
  readonly fileKind: PreviewableFileKind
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

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Read-only previewer for reference documents (PDF, Word, Excel, CSV/TSV, PowerPoint),
 * custom visible images, and non-text binary files.
 * Uses native PDF iframe for PDFs, `dsh-office-kit` PDF preview with automatic extracted-text fallback for Word/PPT,
 * paginated `TableViewer` for Excel & CSV/TSV, centered zoomable image preview for images, and metadata/download card for binary files.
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
  const isImage = fileKind === 'image'
  const isGenericBinary = fileKind === 'file'
  const isRichReference = !isImage && !isGenericBinary
  const desktopScheme = isDesktopScheme()

  const [extracted, setExtracted] = useState<ExtractedSourceDocument | null>(null)
  const [viewMode, setViewMode] = useState<'visual' | 'text'>('visual')
  const [pdfAvailable, setPdfAvailable] = useState<boolean>(fileKind === 'pdf')
  const [desktopPdfBlobUrl, setDesktopPdfBlobUrl] = useState<string | null>(null)
  const [pdfLoading, setPdfLoading] = useState<boolean>(() => desktopScheme && (isPdfNative || isOfficeDoc))
  const [desktopImageBlobUrl, setDesktopImageBlobUrl] = useState<string | null>(null)
  const [imageLoading, setImageLoading] = useState<boolean>(() => desktopScheme && isImage)
  const [imageError, setImageError] = useState<boolean>(false)
  const [lightboxOpen, setLightboxOpen] = useState<boolean>(false)
  const [binaryFileSize, setBinaryFileSize] = useState<number | null>(null)
  const [saving, setSaving] = useState<boolean>(false)
  const [showHistory, setShowHistory] = useState<boolean>(false)
  const [restoreSeq, setRestoreSeq] = useState<number>(0)
  const saveAbortRef = useRef<AbortController | null>(null)
  const webImageProbeAbortRef = useRef<AbortController | null>(null)
  const webImageSettledSeqRef = useRef<number>(0)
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
    setDesktopImageBlobUrl(null)
    setImageLoading(false)
    setImageError(false)
    setLightboxOpen(false)
    setBinaryFileSize(null)

    if (isImage) {
      const imageUrl = api.buildSourceUrl(kbId, path, { cacheTag })
      if (desktopScheme) {
        setImageLoading(true)
        void fetch(imageUrl, { credentials: 'same-origin', signal: controller.signal })
          .then(async (res) => {
            if (res.status === 404) {
              if (!controller.signal.aborted) {
                onFileDeletedRef.current?.(kbId, path)
                reportSettled('deleted')
              }
              return
            }
            if (!res.ok) throw new Error(`Image preview unavailable (${res.status})`)
            const blob = await res.blob()
            if (controller.signal.aborted) return
            createdBlobUrl = URL.createObjectURL(blob)
            setDesktopImageBlobUrl(createdBlobUrl)
            setImageLoading(false)
            reportSettled('synced')
          })
          .catch(() => {
            if (!controller.signal.aborted) {
              setImageLoading(false)
              setImageError(true)
              reportSettled('error')
            }
          })
        return () => {
          controller.abort()
          reportSettled('error')
          if (createdBlobUrl !== undefined) {
            URL.revokeObjectURL(createdBlobUrl)
          }
        }
      }
      // On Web, the <img> element itself performs the GET; onLoad/onError settle refreshes and probe 404 on failure.
      return () => {
        webImageProbeAbortRef.current?.abort()
        webImageProbeAbortRef.current = null
        if (matchedRefreshSeq > 0 && webImageSettledSeqRef.current !== matchedRefreshSeq) {
          webImageSettledSeqRef.current = matchedRefreshSeq
          onRefreshSettledRef.current?.(matchedRefreshSeq, 'error')
        }
      }
    }

    if (isGenericBinary) {
      const probeUrl = api.buildSourceUrl(kbId, path, { cacheTag })
      void fetch(probeUrl, { method: 'HEAD', credentials: 'same-origin', signal: controller.signal })
        .then((res) => {
          if (controller.signal.aborted) return
          if (res.status === 404) {
            onFileDeletedRef.current?.(kbId, path)
            reportSettled('deleted')
            return
          }
          const len = res.headers.get('content-length')
          if (len !== null && /^\d+$/.test(len)) {
            setBinaryFileSize(Number(len))
          }
          reportSettled('synced')
        })
        .catch(() => {
          if (!controller.signal.aborted) reportSettled('error')
        })
      return () => {
        controller.abort()
        reportSettled('error')
      }
    }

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
  }, [api, kbId, path, isImage, isGenericBinary, isPdfNative, isOfficeDoc, desktopScheme, matchedRefreshSeq, cacheTag])

  const downloadUrl = api.buildSourceUrl(kbId, path, { download: true, cacheTag })
  const filename = path.split('/').pop() ?? path
  const ext = lowerExtension(path)
  const imageSrc = desktopScheme
    ? desktopImageBlobUrl
    : api.buildSourceUrl(kbId, path, { cacheTag })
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
        mediaType: sourceMimeTypeForPath(path) ?? imageMimeTypeForPath(path) ?? 'application/octet-stream',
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

  let badgeKindLabel: string
  if (isImage) {
    badgeKindLabel = ext !== '' ? ext.slice(1) : t('sourceKindImage')
  } else if (isGenericBinary) {
    badgeKindLabel = ext !== '' ? ext.slice(1) : t('sourceKindFile')
  } else {
    badgeKindLabel = fileKind
  }

  const settleWebImageRefresh = (outcome: DocumentRefreshOutcome) => {
    if (desktopScheme || matchedRefreshSeq <= 0 || webImageSettledSeqRef.current === matchedRefreshSeq) return
    webImageSettledSeqRef.current = matchedRefreshSeq
    onRefreshSettledRef.current?.(matchedRefreshSeq, outcome)
  }

  const handleWebImageError = () => {
    if (desktopScheme || imageSrc === null) {
      setImageError(true)
      return
    }
    webImageProbeAbortRef.current?.abort()
    const probeController = new AbortController()
    webImageProbeAbortRef.current = probeController
    void fetch(imageSrc, { method: 'HEAD', credentials: 'same-origin', signal: probeController.signal })
      .then((res) => {
        if (probeController.signal.aborted) return
        if (res.status === 404) {
          onFileDeletedRef.current?.(kbId, path)
          settleWebImageRefresh('deleted')
          return
        }
        setImageError(true)
        settleWebImageRefresh('error')
      })
      .catch(() => {
        if (!probeController.signal.aborted) {
          setImageError(true)
          settleWebImageRefresh('error')
        }
      })
  }

  const renderPreviewBody = () => {
    if (isImage) {
      if (imageLoading) {
        return <div className={css.pdfLoading} role="status">{t('sourceImageLoading')}</div>
      }
      if (imageError || imageSrc === null) {
        return <div className={css.pdfLoading} role="alert">{t('sourceImageLoadError')}</div>
      }
      return (
        <div className={css.imageStage} data-omk-image-preview="">
          <button
            type="button"
            className={css.imagePreviewBtn}
            onClick={() => setLightboxOpen(true)}
            aria-label={t('mdImagePreview')}
          >
            <img
              className={css.imagePreview}
              src={imageSrc}
              alt={filename}
              onLoad={() => settleWebImageRefresh('synced')}
              onError={handleWebImageError}
            />
          </button>
          <span className={css.imageHint}>{t('sourceImageZoomHint')}</span>
          {lightboxOpen && (
            <ImageLightbox
              src={imageSrc}
              alt={filename}
              labels={{ dialog: filename || t('mdImagePreview'), close: t('mdClose') }}
              onClose={() => setLightboxOpen(false)}
            />
          )}
        </div>
      )
    }
    if (isGenericBinary) {
      return (
        <div className={css.binaryStage} data-omk-binary-preview="">
          <div className={css.binaryCard}>
            <div className={css.binaryFileName}>{filename}</div>
            {binaryFileSize !== null && (
              <div className={css.binaryMeta}>{formatByteSize(binaryFileSize)}</div>
            )}
            <h4 className={css.binaryTitle}>{t('sourceBinaryTitle')}</h4>
            <p className={css.binaryDesc}>
              {ext !== '' ? t('sourceBinaryDesc', { ext }) : t('sourceBinaryDescNoExt')}
            </p>
            <Button variant="primary" disabled={saving} onClick={() => void handleSaveFile()}>
              {saveButtonLabel}
            </Button>
          </div>
        </div>
      )
    }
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

        <span className={css.badge}>{badgeKindLabel} · {t('readOnlyBadge')}</span>

        <div className={css.actions}>
          {isRichReference && !isTabular && pdfAvailable && (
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
          {isRichReference && (
            <Button
              variant="primary"
              onClick={() => onCreateNoteWithAi(t('sourceCreateNotePrompt', { path }))}
            >
              {t('sourceToNote')}
            </Button>
          )}
          <Button variant={showAiPanel ? 'outline' : 'ghost'} onClick={onToggleAiPanel}>
            {t('aiAssistant')}
          </Button>
        </div>
      </div>

      {isRichReference && extracted !== null && extracted.lowTextPages.length > 0 && (
        <div className={css.noticeBanner}>{t('sourceLowTextWarning')}</div>
      )}

      {isRichReference && !isTabular && !pdfAvailable && !pdfLoading && (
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
