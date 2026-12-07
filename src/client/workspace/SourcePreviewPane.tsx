import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ExtractedSourceDocument } from '../../extract/types.ts'
import type { DocPath, KnowledgeBaseId, SourceFileKind } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import { TableViewer } from './TableViewer.tsx'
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
  readonly t: TranslateNS<typeof NS>
  readonly onGoBack: () => void
  readonly onGoForward: () => void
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
  t,
  onGoBack,
  onGoForward,
  onToggleAiPanel,
  onCreateNoteWithAi,
  onError,
}: SourcePreviewPaneProps) {
  const [extracted, setExtracted] = useState<ExtractedSourceDocument | null>(null)
  const [viewMode, setViewMode] = useState<'visual' | 'text'>('visual')
  const [pdfAvailable, setPdfAvailable] = useState<boolean>(fileKind === 'pdf')

  const isTabular = fileKind === 'excel' || fileKind === 'csv'
  const isPdfNative = fileKind === 'pdf'
  const isOfficeDoc = fileKind === 'word' || fileKind === 'ppt'

  useEffect(() => {
    const controller = new AbortController()
    setExtracted(null)
    setViewMode('visual')
    setPdfAvailable(isPdfNative)

    void api.getSourceExtracted(kbId, path, controller.signal).then(
      (doc) => { if (!controller.signal.aborted) setExtracted(doc) },
      (err: unknown) => { if (!controller.signal.aborted) onError(err instanceof Error ? err.message : String(err)) },
    )

    if (isOfficeDoc) {
      const pdfUrl = api.buildSourceUrl(kbId, path, { pdf: true })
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

    return () => controller.abort()
  }, [api, kbId, path, isPdfNative, isOfficeDoc, onError])

  const downloadUrl = api.buildSourceUrl(kbId, path, { download: true })
  const visualPdfUrl = `${api.buildSourceUrl(kbId, path, { pdf: isOfficeDoc })}${targetPage ? `#page=${targetPage}` : ''}`

  return (
    <div className={css.pane}>
      <div className={css.topbar}>
        <div className={css.navBtns}>
          <Button variant="ghost" disabled={!canGoBack} onClick={onGoBack} title={t('back')} aria-label={t('back')}>←</Button>
          <Button variant="ghost" disabled={!canGoForward} onClick={onGoForward} title={t('forward')} aria-label={t('forward')}>→</Button>
        </div>

        <div className={css.breadcrumb} title={`${kbName} / ${path}`}>
          {kbName} / {path}
        </div>

        <span className={css.badge}>{fileKind} · {t('readOnlyBadge')}</span>

        <div className={css.actions}>
          {!isTabular && pdfAvailable && (
            <Button variant="outline" onClick={() => setViewMode(m => (m === 'visual' ? 'text' : 'visual'))}>
              {viewMode === 'visual' ? t('sourceViewText') : t('sourceViewVisual')}
            </Button>
          )}
          <Button
            variant="outline"
            onClick={() => {
              const a = document.createElement('a')
              a.href = downloadUrl
              a.download = path.split('/').pop() ?? path
              a.click()
            }}
          >
            {t('sourceDownload')}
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

      {isOfficeDoc && !pdfAvailable && (
        <div className={css.noticeBanner}>{t('sourcePreviewFallback')}</div>
      )}

      {isTabular ? (
        <TableViewer
          api={api}
          kbId={kbId}
          path={path}
          initialSheet={targetSheet}
          highlightRow={targetRow}
          t={t}
          onError={onError}
        />
      ) : viewMode === 'visual' && pdfAvailable ? (
        <iframe className={css.pdfFrame} src={visualPdfUrl} title={path} />
      ) : (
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
      )}
    </div>
  )
}
