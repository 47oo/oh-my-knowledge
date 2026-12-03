import { useCallback, useMemo, useState, type MouseEvent } from 'react'
import {
  FenceCodeBlock,
  FenceMathBlock,
  ImageLightbox,
  MarkdownDelegateProvider,
  MarkdownText,
  type MarkdownDelegateFenceInfo,
  type MarkdownLabels,
  type MarkdownPathImages,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { parseFrontmatter, resolveRelativeKbLink, type ResolvedInternalLink } from '../../shared/markdown-utils.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import { MermaidBlock } from './MermaidBlock.tsx'
import css from './MarkdownPreview.module.css'

export interface MarkdownPreviewProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly docPath: DocPath
  readonly content: string
  readonly cacheTag?: string
  readonly t: TranslateNS<typeof NS>
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
}

/**
 * Unified Markdown renderer shared by Mirror Preview and Read Mode.
 * Reuses DSH `MarkdownText` (GFM + Shiki + KaTeX), adds YAML Frontmatter card,
 * lazy Mermaid fences, local KB image URL rewriting, click-to-zoom `ImageLightbox`,
 * and internal relative `.md`/reference link navigation.
 */
export function MarkdownPreview({
  api,
  kbId,
  docPath,
  content,
  cacheTag,
  t,
  onOpenInternalLink,
}: MarkdownPreviewProps) {
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)
  const parsed = useMemo(() => parseFrontmatter(content), [content])

  const mdLabels = useMemo<MarkdownLabels>(() => ({
    code: {
      copyLabel: t('mdCopy'),
      copiedLabel: t('mdCopied'),
    },
    footnotes: t('mdFootnotes'),
  }), [t])

  const formatMermaidError = useCallback((message: string) => t('mermaidError', { message }), [t])

  const pathImages = useMemo<MarkdownPathImages>(() => ({
    resolve(rawSrc: string): string | undefined {
      if (
        rawSrc === ''
        || rawSrc.startsWith('http://')
        || rawSrc.startsWith('https://')
        || rawSrc.startsWith('data:')
        || rawSrc.startsWith('blob:')
        || rawSrc.startsWith('/api/oh-my-knowledge/')
      ) {
        return rawSrc
      }
      const relativeUrl = api.buildAssetUrl(kbId, docPath, rawSrc, cacheTag)
      try {
        return new URL(relativeUrl, window.location.href).href
      } catch (_invalidBaseHref) {
        return relativeUrl
      }
    },
  }), [api, kbId, docPath, cacheTag])

  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => {
    if (fence.lang === 'mermaid') {
      return <MermaidBlock code={fence.code} formatError={formatMermaidError} />
    }
    if (fence.lang === 'math' || fence.lang === 'latex' || fence.lang === 'tex') {
      return <FenceMathBlock code={fence.code} />
    }
    return <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={mdLabels.code} />
  }, [formatMermaidError, mdLabels])

  const openFile = useCallback((path: string, options?: { line?: number }) => {
    const resolved = resolveRelativeKbLink(docPath, path, options?.line)
    if (resolved !== undefined) {
      onOpenInternalLink(resolved)
    }
  }, [docPath, onOpenInternalLink])

  const handleClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    const target = event.target
    if (target instanceof HTMLImageElement && target.src) {
      setLightbox({ src: target.src, alt: target.alt || '' })
    }
  }, [])

  return (
    <div className={css.previewRoot} onClick={handleClick}>
      {parsed.frontmatter !== null && Object.keys(parsed.frontmatter).length > 0 && (
        <details className={css.frontmatterCard} open>
          <summary className={css.frontmatterSummary}>{t('mdFrontmatter')}</summary>
          <dl className={css.frontmatterGrid}>
            {Object.entries(parsed.frontmatter).map(([key, value]) => (
              <div key={key} style={{ display: 'contents' }}>
                <dt className={css.frontmatterKey}>{key}</dt>
                <dd className={css.frontmatterVal}>
                  {typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
                    ? String(value)
                    : JSON.stringify(value)}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}

      <div className={css.body}>
        <MarkdownDelegateProvider openFile={openFile} renderCode={renderCode}>
          <MarkdownText text={parsed.body} labels={mdLabels} pathImages={pathImages} />
        </MarkdownDelegateProvider>
      </div>

      {lightbox !== null && (
        <ImageLightbox
          src={lightbox.src}
          alt={lightbox.alt}
          labels={{ dialog: lightbox.alt || t('mdImagePreview'), close: t('mdClose') }}
          onClose={() => setLightbox(null)}
        />
      )}
    </div>
  )
}
