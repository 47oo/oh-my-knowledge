import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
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
import { extractHeadings, parseFrontmatter, resolveRelativeKbLink, type ResolvedInternalLink } from '../../shared/markdown-utils.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import { isDesktopScheme as detectDesktopScheme } from '../desktop.ts'
import type { NS } from '../locales.ts'
import { MermaidBlock } from './MermaidBlock.tsx'
import css from './MarkdownPreview.module.css'

export interface MarkdownPreviewProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly docPath: DocPath
  readonly content: string
  readonly colorScheme: 'light' | 'dark'
  readonly jumpTarget?: { readonly line: number; readonly seq: number }
  readonly cacheTag?: string
  readonly t: TranslateNS<typeof NS>
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
}

const MARKDOWN_IMAGE_RE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g

function isDirectExternalSrc(rawSrc: string): boolean {
  return (
    rawSrc === ''
    || rawSrc.startsWith('http://')
    || rawSrc.startsWith('https://')
    || rawSrc.startsWith('data:')
    || rawSrc.startsWith('blob:')
    || rawSrc.startsWith('/api/oh-my-knowledge/')
  )
}

/**
 * Unified Markdown renderer shared by Mirror Preview and Read Mode.
 * Reuses DSH `MarkdownText` (GFM + Shiki + KaTeX), adds YAML Frontmatter card,
 * lazy Mermaid fences, local KB image URL rewriting (with Desktop `dsh-app://` blob bridge),
 * click-to-zoom `ImageLightbox`, TOC/line scroll jump, and internal relative `.md`/reference link navigation.
 */
export function MarkdownPreview({
  api,
  kbId,
  docPath,
  content,
  colorScheme,
  jumpTarget,
  cacheTag,
  t,
  onOpenInternalLink,
}: MarkdownPreviewProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)
  const [desktopBlobUrls, setDesktopBlobUrls] = useState<Readonly<Record<string, string>>>({})
  const parsed = useMemo(() => parseFrontmatter(content), [content])

  const isDesktopScheme = detectDesktopScheme()

  // DSH Desktop serves the app under `dsh-app://app/`, where MarkdownText's `vocabularyImageUrl`
  // only admits `http(s):`, `blob:`, `data:`, and fixed core routes. Bridge local KB assets to `blob:` URLs there.
  useEffect(() => {
    if (!isDesktopScheme) return
    const relTargets = new Set<string>()
    MARKDOWN_IMAGE_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = MARKDOWN_IMAGE_RE.exec(parsed.body)) !== null) {
      const candidate = match[1]?.trim() ?? ''
      if (candidate !== '' && !isDirectExternalSrc(candidate)) {
        relTargets.add(candidate)
      }
    }
    if (relTargets.size === 0) {
      setDesktopBlobUrls({})
      return
    }
    const controller = new AbortController()
    const createdUrls: string[] = []
    void (async () => {
      const next: Record<string, string> = {}
      for (const rawSrc of relTargets) {
        if (controller.signal.aborted) break
        try {
          const res = await fetch(api.buildAssetUrl(kbId, docPath, rawSrc, cacheTag), {
            credentials: 'same-origin',
            signal: controller.signal,
          })
          if (!res.ok) continue
          const blob = await res.blob()
          if (controller.signal.aborted) break
          const objectUrl = URL.createObjectURL(blob)
          createdUrls.push(objectUrl)
          next[rawSrc] = objectUrl
        } catch (_assetFetchAborted) {
          // Aborted navigation or missing local image falls back to Markdown alt text.
        }
      }
      if (!controller.signal.aborted) {
        setDesktopBlobUrls(next)
      }
    })()
    return () => {
      controller.abort()
      for (const url of createdUrls) URL.revokeObjectURL(url)
    }
  }, [api, cacheTag, docPath, isDesktopScheme, kbId, parsed.body])

  // Scroll to requested 1-based source line (used by Read Mode TOC outline and citation jumps).
  useEffect(() => {
    const root = rootRef.current
    if (root === null || jumpTarget === undefined || jumpTarget.line < 1) return
    const headings = extractHeadings(content)
    const targetHeading = headings.find(h => h.line === jumpTarget.line)
    if (targetHeading !== undefined) {
      const headingEls = root.querySelectorAll('h1, h2, h3, h4, h5, h6')
      const matchEl = Array.from(headingEls).find(el => el.textContent?.trim() === targetHeading.text)
      if (matchEl !== undefined) {
        matchEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
    }
    const scroller = root.parentElement
    if (scroller !== null) {
      const totalLines = Math.max(1, content.split('\n').length)
      const ratio = Math.min(1, Math.max(0, (jumpTarget.line - 1) / totalLines))
      scroller.scrollTop = ratio * Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    }
  }, [content, jumpTarget])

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
      if (isDirectExternalSrc(rawSrc)) {
        return rawSrc
      }
      if (isDesktopScheme) {
        return desktopBlobUrls[rawSrc]
      }
      const relativeUrl = api.buildAssetUrl(kbId, docPath, rawSrc, cacheTag)
      try {
        return new URL(relativeUrl, window.location.href).href
      } catch (_invalidBaseHref) {
        return relativeUrl
      }
    },
  }), [api, kbId, docPath, cacheTag, isDesktopScheme, desktopBlobUrls])

  const renderCode = useCallback((fence: MarkdownDelegateFenceInfo) => {
    if (fence.lang === 'mermaid') {
      return <MermaidBlock code={fence.code} colorScheme={colorScheme} formatError={formatMermaidError} />
    }
    if (fence.lang === 'math' || fence.lang === 'latex' || fence.lang === 'tex') {
      return <FenceMathBlock code={fence.code} />
    }
    return <FenceCodeBlock lang={fence.lang} code={fence.code} streaming={fence.streaming} labels={mdLabels.code} />
  }, [colorScheme, formatMermaidError, mdLabels])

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
    <div ref={rootRef} className={css.previewRoot} onClick={handleClick}>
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
