import { useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { TablePageData } from '../../extract/types.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import css from './SourcePreviewPane.module.css'

export interface TableViewerProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly initialSheet?: string
  readonly highlightRow?: number
  readonly t: TranslateNS<typeof NS>
  readonly onError: (message: string) => void
}

const PAGE_SIZE = 200

/**
 * Shared read-only paginated table preview for Excel (`.xlsx`) and CSV/TSV files.
 * Supports sticky column headers, sheet tabs (Excel), encoding display, first-row-header toggle, and raw-text view (CSV/TSV).
 */
export function TableViewer({
  api,
  kbId,
  path,
  initialSheet,
  highlightRow,
  t,
  onError,
}: TableViewerProps) {
  const [sheet, setSheet] = useState<string | undefined>(initialSheet)
  const [rowOffset, setRowOffset] = useState(() => (highlightRow && highlightRow > PAGE_SIZE ? Math.floor((highlightRow - 1) / PAGE_SIZE) * PAGE_SIZE : 0))
  const [firstRowHeader, setFirstRowHeader] = useState(true)
  const [rawMode, setRawMode] = useState(false)
  const [data, setData] = useState<TablePageData | null>(null)

  useEffect(() => {
    setSheet(initialSheet)
  }, [initialSheet])

  useEffect(() => {
    const controller = new AbortController()
    void api.getSourceTablePage(kbId, path, { sheet, rowOffset, pageSize: PAGE_SIZE }, controller.signal).then(
      (res) => { if (!controller.signal.aborted) setData(res) },
      (err: unknown) => { if (!controller.signal.aborted) onError(err instanceof Error ? err.message : String(err)) },
    )
    return () => controller.abort()
  }, [api, kbId, path, sheet, rowOffset, onError])

  if (data === null) return null

  const headerRow = firstRowHeader && rowOffset === 0 && data.rows.length > 0 ? data.rows[0] : undefined
  const bodyRows = headerRow !== undefined ? data.rows.slice(1) : data.rows
  const colCount = Math.max(
    headerRow?.length ?? 0,
    ...bodyRows.map(r => r.length),
    1,
  )
  const totalPages = Math.max(1, Math.ceil(data.totalRows / PAGE_SIZE))
  const currentPage = Math.floor(rowOffset / PAGE_SIZE) + 1

  return (
    <div className={css.tableContainer}>
      <div className={css.tableControls}>
        <div className={css.sheetTabs}>
          {data.sheets?.map(name => (
            <Button
              key={name}
              variant={name === data.sheet ? 'primary' : 'ghost'}
              onClick={() => { setSheet(name); setRowOffset(0) }}
            >
              {name}
            </Button>
          ))}
          {data.encoding !== undefined && (
            <span className={css.badge}>{t('sourceEncoding')}: {data.encoding}</span>
          )}
          <span className={css.badge}>
            {t('sourceRowsSummary', { shown: data.rows.length, total: data.totalRows })}
          </span>
        </div>

        <div className={css.actions}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 4, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={firstRowHeader}
              onChange={e => setFirstRowHeader(e.target.checked)}
            />
            <span>{t('sourceHeaderRow')}</span>
          </label>
          {data.rawPreview !== undefined && (
            <Button variant="outline" onClick={() => setRawMode(v => !v)}>
              {rawMode ? t('sourceViewTable') : t('sourceViewRaw')}
            </Button>
          )}
          {totalPages > 1 && (
            <>
              <Button variant="ghost" disabled={currentPage <= 1} onClick={() => setRowOffset(Math.max(0, rowOffset - PAGE_SIZE))}>
                {t('sourcePrevPage')}
              </Button>
              <span>{t('sourcePageOf', { page: currentPage, total: totalPages })}</span>
              <Button variant="ghost" disabled={currentPage >= totalPages} onClick={() => setRowOffset(rowOffset + PAGE_SIZE)}>
                {t('sourceNextPage')}
              </Button>
            </>
          )}
        </div>
      </div>

      <div className={css.tableScroll}>
        {rawMode && data.rawPreview !== undefined ? (
          <pre className={css.rawPre}>{data.rawPreview}</pre>
        ) : (
          <table className={css.dataTable}>
            <thead>
              <tr>
                <th className={css.rowNum}>#</th>
                {Array.from({ length: colCount }, (_, colIdx) => (
                  <th key={colIdx}>{headerRow?.[colIdx] ?? t('tableColumnFallback', { index: colIdx + 1 })}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, idx) => {
                const lineNum = rowOffset + (headerRow !== undefined ? idx + 2 : idx + 1)
                return (
                  <tr key={lineNum} className={highlightRow === lineNum ? css.highlightRow : undefined}>
                    <td className={css.rowNum}>{lineNum}</td>
                    {Array.from({ length: colCount }, (_, colIdx) => (
                      <td key={colIdx}>{row[colIdx] ?? ''}</td>
                    ))}
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  )
}
