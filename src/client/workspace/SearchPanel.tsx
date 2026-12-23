import { useEffect, useRef, useState, type ReactNode } from 'react'
import { FileTypeIcon, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SearchHit, SearchSnippet } from '../../search/seam.ts'
import type { KnowledgeBaseId, KnowledgeFileKind } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { KnowledgeNavTarget } from '../store.ts'
import { shouldRefreshSearchPanel, type SearchRefreshEvent } from './refresh-helpers.ts'
import css from './SearchPanel.module.css'

export interface SearchPanelProps {
  readonly api: KnowledgeClientApi
  readonly activeKbId: KnowledgeBaseId | null
  readonly refreshEvent?: SearchRefreshEvent | null
  readonly t: TranslateNS<typeof NS>
  readonly onSelectHit: (target: KnowledgeNavTarget) => void
}

type FilterOption = 'all' | 'markdown' | 'text' | 'pdf' | 'word' | 'table' | 'ppt'

function kindsForFilter(filter: FilterOption): KnowledgeFileKind[] | undefined {
  switch (filter) {
    case 'all': return undefined
    case 'markdown': return ['markdown']
    case 'text': return ['text']
    case 'pdf': return ['pdf']
    case 'word': return ['word']
    case 'table': return ['excel', 'csv']
    case 'ppt': return ['ppt']
  }
}

function labelForFilter(filter: FilterOption, t: TranslateNS<typeof NS>): string {
  switch (filter) {
    case 'all': return t('searchFilterAll')
    case 'markdown': return t('searchFilterMd')
    case 'text': return t('searchFilterText')
    case 'pdf': return t('searchFilterPdf')
    case 'word': return t('searchFilterWord')
    case 'table': return t('searchFilterTable')
    case 'ppt': return t('searchFilterPpt')
  }
}

function renderSnippet(snippet: SearchSnippet): ReactNode {
  if (snippet.highlights.length === 0) return snippet.text
  const nodes: ReactNode[] = []
  let cursor = 0
  for (let i = 0; i < snippet.highlights.length; i += 1) {
    const h = snippet.highlights[i]!
    const start = Math.max(cursor, h.start)
    const end = Math.min(snippet.text.length, h.end)
    if (start > cursor) nodes.push(snippet.text.slice(cursor, start))
    if (end > start) {
      nodes.push(<mark key={i} className={css.mark}>{snippet.text.slice(start, end)}</mark>)
      cursor = end
    }
  }
  if (cursor < snippet.text.length) nodes.push(snippet.text.slice(cursor))
  return nodes
}

/**
 * Full-text search box supporting single-KB and cross-all-KB search with file-type filter chips
 * and highlighted snippets that jump directly to the matched line, page, sheet, or row.
 */
export function SearchPanel({ api, activeKbId, refreshEvent = null, t, onSelectHit }: SearchPanelProps) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState<'current' | 'all'>('all')
  const [filter, setFilter] = useState<FilterOption>('all')
  const [hits, setHits] = useState<readonly SearchHit[]>([])
  const [searching, setSearching] = useState(false)
  const [appliedRefreshSeq, setAppliedRefreshSeq] = useState(0)
  const lastSeenRefreshSeqRef = useRef(refreshEvent?.seq ?? 0)

  useEffect(() => {
    if (refreshEvent === null || refreshEvent.seq <= lastSeenRefreshSeqRef.current) return
    lastSeenRefreshSeqRef.current = refreshEvent.seq
    if (shouldRefreshSearchPanel({ query, scope, activeKbId, event: refreshEvent })) {
      setAppliedRefreshSeq(refreshEvent.seq)
    }
  }, [refreshEvent, query, scope, activeKbId])

  useEffect(() => {
    const trimmed = query.trim()
    if (trimmed === '') {
      setHits([])
      setSearching(false)
      return
    }
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setSearching(true)
      const kbIds = scope === 'current' && activeKbId !== null ? [activeKbId] : undefined
      void api.search({
        query: trimmed,
        kbIds,
        fileKinds: kindsForFilter(filter),
        limit: 30,
      }, controller.signal).then(
        (res) => {
          if (!controller.signal.aborted) {
            setHits(res)
            setSearching(false)
          }
        },
        () => {
          if (!controller.signal.aborted) setSearching(false)
        },
      )
    }, 180)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [api, query, scope, filter, activeKbId, appliedRefreshSeq])

  const trimmed = query.trim()

  return (
    <div className={css.panel}>
      <Input
        value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder={t('searchPlaceholder')}
        aria-label={t('searchPlaceholder')}
      />
      {trimmed !== '' && (
        <>
          <div className={css.scopeRow}>
            <button
              type="button"
              className={`${css.chip} ${scope === 'all' ? css.chipActive : ''}`}
              onClick={() => setScope('all')}
            >
              {t('searchScopeAll')}
            </button>
            <button
              type="button"
              className={`${css.chip} ${scope === 'current' ? css.chipActive : ''}`}
              onClick={() => setScope('current')}
            >
              {t('searchScopeCurrent')}
            </button>
            {(['all', 'markdown', 'text', 'pdf', 'word', 'table', 'ppt'] as const).map(opt => (
              <button
                key={opt}
                type="button"
                className={`${css.chip} ${filter === opt ? css.chipActive : ''}`}
                onClick={() => setFilter(opt)}
              >
                {labelForFilter(opt, t)}
              </button>
            ))}
          </div>

          <div className={css.results}>
            {!searching && hits.length === 0 ? (
              <div className={css.empty}>{t('searchNoResults')}</div>
            ) : (
              hits.map((hit, idx) => {
                const locator = hit.line !== undefined ? `L${hit.line}`
                  : hit.page !== undefined ? `p.${hit.page}`
                    : hit.sheet !== undefined ? hit.sheet
                      : hit.row !== undefined ? t('searchRowLocator', { row: hit.row })
                        : ''
                return (
                  <button
                    key={`${hit.kbId}:${hit.path}:${idx}`}
                    type="button"
                    className={css.hit}
                    onClick={() => onSelectHit({
                      kbId: hit.kbId,
                      path: hit.path,
                      fileKind: hit.fileKind,
                      line: hit.line,
                      page: hit.page,
                      sheet: hit.sheet,
                      row: hit.row,
                    })}
                  >
                    <div className={css.hitHeader}>
                      <FileTypeIcon path={hit.path} size={14} />
                      <span className={css.hitTitle}>{hit.title}</span>
                      {locator !== '' && <span className={css.hitMeta}>{locator}</span>}
                    </div>
                    <div className={css.hitMeta}>
                      {scope === 'all' ? `${hit.kbName} · ` : ''}{hit.path}
                    </div>
                    {hit.snippets[0] !== undefined && (
                      <div className={css.snippet}>{renderSnippet(hit.snippets[0])}</div>
                    )}
                  </button>
                )
              })
            )}
          </div>
        </>
      )}
    </div>
  )
}
