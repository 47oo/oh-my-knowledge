import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  DiffBlock,
  Modal,
  SegmentedControl,
  type DiffBlockLabels,
  type DiffHunk,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  FileVersionEntry,
  FileVersionReadResult,
  FileVersionSource,
} from '../../shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import { KbClientError, type KnowledgeClientApi } from '../api.ts'
import type { SourceFileSaveResult } from '../desktop.ts'
import type { NS } from '../locales.ts'
import { isAbortError } from './refresh-helpers.ts'
import css from './VersionHistoryModal.module.css'

export interface VersionHistoryModalProps {
  readonly open: boolean
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  /** Live editor content for Markdown/text diffing (undefined for binary source files). */
  readonly currentContent?: string
  /** Current optimistic concurrency document version for conflict-checked restores. */
  readonly currentVersion?: string
  /** Whether the editor has unsaved dirty changes when opening the modal. */
  readonly hasUnsavedChanges?: boolean
  /** Optional Desktop Save-As adapter for downloading binary snapshots. */
  readonly canSaveAs?: boolean
  readonly onSaveSourceFile?: (options: {
    readonly url: string
    readonly filename: string
    readonly mediaType?: string
    readonly signal?: AbortSignal
  }) => Promise<SourceFileSaveResult>
  /** Optional flush callback to save dirty edits before creating a snapshot or restoring; returns post-flush version. */
  readonly onFlushBeforeAction?: () => Promise<{ readonly ok: boolean; readonly version?: string }>
  readonly onRestored: (result: { readonly version: string }) => void
  readonly onClose: () => void
  readonly t: TranslateNS<typeof NS>
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatSnapshotTime(timestamp: number): string {
  const date = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function versionSourceLabel(source: FileVersionSource, t: TranslateNS<typeof NS>): string {
  switch (source) {
    case 'auto-save':
      return t('versionSourceAutoSave')
    case 'manual-save':
      return t('versionSourceManualSave')
    case 'snapshot':
      return t('versionSourceSnapshot')
    case 'ai-edit':
      return t('versionSourceAiEdit')
    case 'upload-overwrite':
      return t('versionSourceUploadOverwrite')
    case 'pre-restore':
      return t('versionSourcePreRestore')
  }
}

function formatStatWords(count: number, t: TranslateNS<typeof NS>): string {
  if (count === 1) return t('docStatsWordSingular')
  return t('docStatsWords', { count })
}

function formatStatLines(count: number, t: TranslateNS<typeof NS>): string {
  if (count === 1) return t('docStatsLineSingular')
  return t('docStatsLines', { count })
}

/**
 * Modal displaying up to N persisted historical versions for a file with DiffBlock comparison,
 * full text preview, binary snapshot download, manual snapshot creation, and safe rollback.
 */
export function VersionHistoryModal({
  open,
  api,
  kbId,
  path,
  currentContent,
  currentVersion,
  hasUnsavedChanges = false,
  canSaveAs = false,
  onSaveSourceFile,
  onFlushBeforeAction,
  onRestored,
  onClose,
  t,
}: VersionHistoryModalProps) {
  const [versions, setVersions] = useState<readonly FileVersionEntry[]>([])
  const [maxVersions, setMaxVersions] = useState(5)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedDetail, setSelectedDetail] = useState<FileVersionReadResult | null>(null)
  const [detailTab, setDetailTab] = useState<'diff' | 'preview'>('diff')
  const [loadingList, setLoadingList] = useState(false)
  const [loadingDetail, setLoadingDetail] = useState(false)
  const [creatingSnapshot, setCreatingSnapshot] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [needsForceRestore, setNeedsForceRestore] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [noticeText, setNoticeText] = useState<string | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const loadList = useCallback(async (signal?: AbortSignal, preferVersionId?: string | null) => {
    setLoadingList(true)
    setErrorText(null)
    try {
      const res = await api.listFileVersions(kbId, path, signal)
      if (!mountedRef.current || signal?.aborted) return
      setVersions(res.versions)
      setMaxVersions(res.maxVersions)
      setSelectedId((prev) => {
        const candidate = preferVersionId ?? prev
        if (candidate !== null && res.versions.some(item => item.versionId === candidate)) {
          return candidate
        }
        return res.versions[0]?.versionId ?? null
      })
    } catch (error: unknown) {
      if (!mountedRef.current || signal?.aborted || isAbortError(error)) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current && !signal?.aborted) {
        setLoadingList(false)
      }
    }
  }, [api, kbId, path])

  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setNoticeText(null)
    setNeedsForceRestore(false)
    setSelectedDetail(null)
    void loadList(controller.signal)
    return () => {
      controller.abort()
    }
  }, [open, loadList])

  useEffect(() => {
    if (!open || selectedId === null) {
      setSelectedDetail(null)
      return
    }
    const controller = new AbortController()
    setLoadingDetail(true)
    setNeedsForceRestore(false)
    void api.readFileVersion(kbId, path, selectedId, controller.signal).then(
      (detail) => {
        if (!mountedRef.current || controller.signal.aborted) return
        setSelectedDetail(detail)
        setLoadingDetail(false)
      },
      (error: unknown) => {
        if (!mountedRef.current || controller.signal.aborted || isAbortError(error)) return
        setSelectedDetail(null)
        setLoadingDetail(false)
        setErrorText(error instanceof Error ? error.message : String(error))
      },
    )
    return () => {
      controller.abort()
    }
  }, [open, api, kbId, path, selectedId])

  const diffLabels = useMemo<DiffBlockLabels>(() => ({
    codeLabel: t('kbEditCodeLabel'),
    wrapLabel: t('kbEditWrap'),
    unwrapLabel: t('kbEditUnwrap'),
    copy: t('kbEditCopy'),
    copied: t('kbEditCopied'),
    collapseAria: t('kbEditCollapse'),
    expandAria: (hidden: number) => t('kbEditExpand', { count: hidden }),
    collapse: t('kbEditCollapse'),
    expand: (hidden: number) => t('kbEditExpand', { count: hidden }),
  }), [t])

  const selectedEntry = useMemo(
    () => versions.find(item => item.versionId === selectedId) ?? null,
    [versions, selectedId],
  )

  const handleSaveSnapshot = async () => {
    if (creatingSnapshot || restoring) return
    setCreatingSnapshot(true)
    setErrorText(null)
    setNoticeText(null)
    try {
      if (hasUnsavedChanges && onFlushBeforeAction !== undefined) {
        const flushed = await onFlushBeforeAction()
        if (!flushed.ok) {
          if (mountedRef.current) setCreatingSnapshot(false)
          return
        }
      }
      const created = await api.createFileVersion(kbId, path)
      if (!mountedRef.current) return
      setNoticeText(created.created ? t('versionHistorySnapshotSaved') : t('versionHistorySnapshotUnchanged'))
      await loadList(undefined, created.entry.versionId)
    } catch (error: unknown) {
      if (!mountedRef.current) return
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      if (mountedRef.current) setCreatingSnapshot(false)
    }
  }

  const handleRestore = async (force: boolean) => {
    if (selectedId === null || restoring || creatingSnapshot) return
    setRestoring(true)
    setErrorText(null)
    setNoticeText(null)
    try {
      let expectedVersion = currentVersion
      if (hasUnsavedChanges && onFlushBeforeAction !== undefined) {
        const flushed = await onFlushBeforeAction()
        if (!flushed.ok) {
          if (mountedRef.current) setRestoring(false)
          return
        }
        if (flushed.version !== undefined) {
          expectedVersion = flushed.version
        }
      }
      const restored = await api.restoreFileVersion(kbId, path, selectedId, {
        expectedVersion: force ? undefined : expectedVersion,
        force,
      })
      if (!mountedRef.current) return
      setNeedsForceRestore(false)
      setNoticeText(t('versionHistoryRestoredNotice'))
      onRestored({ version: restored.version })
      await loadList(undefined, restored.backupEntry?.versionId ?? selectedId)
    } catch (error: unknown) {
      if (!mountedRef.current) return
      if (error instanceof KbClientError && error.code === 'doc/version-conflict') {
        setNeedsForceRestore(true)
        setErrorText(t('versionHistoryConflictNotice'))
      } else {
        setErrorText(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current) setRestoring(false)
    }
  }

  const handleDownloadSnapshot = async (entry: FileVersionEntry) => {
    const url = api.buildVersionDownloadUrl(kbId, path, entry.versionId)
    const leaf = path.split('/').pop() ?? 'snapshot'
    const dot = leaf.lastIndexOf('.')
    const stem = dot > 0 ? leaf.slice(0, dot) : leaf
    const ext = dot > 0 ? leaf.slice(dot) : ''
    const filename = `${stem}-${entry.versionId.slice(4, 10)}${ext}`

    if (canSaveAs && onSaveSourceFile !== undefined) {
      try {
        await onSaveSourceFile({ url, filename })
      } catch (error: unknown) {
        if (mountedRef.current) {
          setErrorText(error instanceof Error ? error.message : String(error))
        }
      }
      return
    }

    if (typeof document !== 'undefined') {
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.rel = 'noopener noreferrer'
      document.body.appendChild(link)
      link.click()
      link.remove()
    }
  }

  if (!open) return null

  const diffs: DiffHunk[] = selectedDetail !== null && selectedDetail.content !== null && currentContent !== undefined
    ? [{ path, oldText: currentContent, newText: selectedDetail.content }]
    : []
  const isIdenticalToCurrent = selectedDetail !== null
    && selectedDetail.content !== null
    && currentContent !== undefined
    && selectedDetail.content === currentContent

  const renderDetailPane = () => {
    if (loadingDetail && selectedDetail === null) {
      return (
        <div className={css.emptyState} role="status">
          <p className={css.emptyDesc}>{t('versionHistoryDetailLoading')}</p>
        </div>
      )
    }

    if (selectedDetail !== null && selectedDetail.content !== null) {
      let contentView
      if (detailTab === 'diff' && currentContent !== undefined) {
        contentView = isIdenticalToCurrent
          ? (
            <div className={css.emptyState}>
              <p className={css.emptyDesc}>{t('versionHistoryNoDiff')}</p>
            </div>
          )
          : <DiffBlock diffs={diffs} labels={diffLabels} />
      } else {
        contentView = <pre className={css.previewPre}>{selectedDetail.content}</pre>
      }

      return (
        <>
          <div className={css.detailToolbar}>
            {currentContent !== undefined && (
              <SegmentedControl
                id="omk-version-detail-tab"
                label={t('versionHistoryTitle')}
                value={detailTab}
                onChange={next => setDetailTab(next as 'diff' | 'preview')}
                options={[
                  { value: 'diff', label: t('versionHistoryDiffTab') },
                  { value: 'preview', label: t('versionHistoryPreviewTab') },
                ]}
              />
            )}
            <Button
              variant="ghost"
              onClick={() => void handleDownloadSnapshot(selectedDetail.entry)}
            >
              {t('versionHistoryDownloadBtn')}
            </Button>
          </div>
          <div className={css.detailScroll}>
            {contentView}
          </div>
        </>
      )
    }

    if (selectedEntry !== null) {
      return (
        <div className={css.binaryCard}>
          <p className={css.binaryHint}>{t('versionHistoryBinaryNotice')}</p>
          <div className={css.binaryGrid}>
            <div className={css.binaryField}>
              <span className={css.binaryLabel}>{t('versionHistorySourceLabel')}</span>
              <span className={css.binaryValue}>{versionSourceLabel(selectedEntry.source, t)}</span>
            </div>
            <div className={css.binaryField}>
              <span className={css.binaryLabel}>{t('versionHistoryTimeLabel')}</span>
              <span className={css.binaryValue}>{formatSnapshotTime(selectedEntry.createdAt)}</span>
            </div>
            <div className={css.binaryField}>
              <span className={css.binaryLabel}>{t('versionHistorySizeLabel')}</span>
              <span className={css.binaryValue}>{formatByteSize(selectedEntry.size)}</span>
            </div>
            <div className={css.binaryField}>
              <span className={css.binaryLabel}>{t('versionHistoryHashLabel')}</span>
              <span className={`${css.binaryValue} ${css.monoValue}`}>{selectedEntry.hash.slice(0, 12)}</span>
            </div>
          </div>
          <div>
            <Button
              variant="outline"
              onClick={() => void handleDownloadSnapshot(selectedEntry)}
            >
              {t('versionHistoryDownloadBtn')}
            </Button>
          </div>
        </div>
      )
    }

    return null
  }

  const renderMainBody = () => {
    if (loadingList && versions.length === 0) {
      return (
        <div className={css.emptyState} role="status">
          <p className={css.emptyTitle}>{t('versionHistoryLoading')}</p>
        </div>
      )
    }

    if (versions.length === 0) {
      return (
        <div className={css.emptyState}>
          <p className={css.emptyTitle}>{t('versionHistoryEmpty')}</p>
          <p className={css.emptyDesc}>{t('versionHistoryEmptyHint')}</p>
        </div>
      )
    }

    return (
      <div className={css.splitBody}>
        <div className={css.listCol} role="listbox" aria-label={t('versionHistoryTitle')}>
          {versions.map((entry) => {
            const isSelected = entry.versionId === selectedId
            return (
              <button
                key={entry.versionId}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={isSelected ? `${css.versionItem} ${css.versionItemSelected}` : css.versionItem}
                data-omk-version-item={entry.versionId}
                onClick={() => setSelectedId(entry.versionId)}
              >
                <div className={css.versionTopRow}>
                  <span className={css.sourceBadge}>{versionSourceLabel(entry.source, t)}</span>
                  <span className={css.versionTime}>{formatSnapshotTime(entry.createdAt)}</span>
                </div>
                <div className={css.versionMetaRow}>
                  <span>{formatByteSize(entry.size)}</span>
                  {entry.words !== undefined && entry.lines !== undefined && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>{formatStatWords(entry.words, t)}</span>
                      <span aria-hidden="true">·</span>
                      <span>{formatStatLines(entry.lines, t)}</span>
                    </>
                  )}
                </div>
              </button>
            )
          })}
        </div>

        <div className={css.detailCol}>
          {renderDetailPane()}
        </div>
      </div>
    )
  }

  return (
    <Modal
      open
      onClose={() => { if (!restoring) onClose() }}
      closeLabel={t('mdClose')}
      title={t('versionHistoryTitle')}
      className={css.modal}
    >
      <div className={css.root} data-omk-version-history="">
        <div className={css.headerMeta}>
          <div className={css.pathGroup}>
            <span className={css.pathLabel} title={path}>{path}</span>
            <span className={css.countPill} data-omk-version-count="">
              {t('versionHistoryCount', { count: versions.length, max: maxVersions })}
            </span>
          </div>
          <div className={css.headerActions}>
            <Button
              variant="outline"
              disabled={creatingSnapshot || restoring}
              onClick={() => void handleSaveSnapshot()}
            >
              {creatingSnapshot ? t('versionHistorySavingSnapshot') : t('versionHistorySaveSnapshot')}
            </Button>
          </div>
        </div>

        {hasUnsavedChanges && (
          <div className={`${css.noticeBanner} ${css.noticeWarn}`} role="status">
            <span>{t('versionHistoryDirtyHint')}</span>
          </div>
        )}

        {errorText !== null && (
          <div className={`${css.noticeBanner} ${css.noticeError}`} role="alert">
            <span>{errorText}</span>
            <button
              type="button"
              className={css.dismissBtn}
              aria-label={t('mdClose')}
              onClick={() => setErrorText(null)}
            >
              ×
            </button>
          </div>
        )}

        {noticeText !== null && (
          <div className={`${css.noticeBanner} ${css.noticeSuccess}`} role="status">
            <span>{noticeText}</span>
            <button
              type="button"
              className={css.dismissBtn}
              aria-label={t('mdClose')}
              onClick={() => setNoticeText(null)}
            >
              ×
            </button>
          </div>
        )}

        {renderMainBody()}

        <div className={css.footer}>
          <span className={css.footerHint}>{t('versionHistoryBackupHint')}</span>
          <div className={css.footerActions}>
            <Button variant="ghost" disabled={restoring} onClick={onClose}>
              {t('mdClose')}
            </Button>
            {needsForceRestore ? (
              <Button
                variant="primary"
                disabled={selectedId === null || restoring}
                onClick={() => void handleRestore(true)}
              >
                {restoring ? t('versionHistoryRestoring') : t('versionHistoryForceRestoreBtn')}
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={selectedId === null || restoring || isIdenticalToCurrent}
                onClick={() => void handleRestore(false)}
              >
                {restoring ? t('versionHistoryRestoring') : t('versionHistoryRestoreBtn')}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Modal>
  )
}
