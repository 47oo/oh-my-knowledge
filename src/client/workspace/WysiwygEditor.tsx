import { useEffect, useMemo, useRef, useState } from 'react'
import { defaultValueCtx, Editor, rootCtx } from '@milkdown/kit/core'
import { commonmark } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import { history } from '@milkdown/kit/plugin/history'
import { listener, listenerCtx } from '@milkdown/kit/plugin/listener'
import { trailing } from '@milkdown/kit/plugin/trailing'
import { replaceAll } from '@milkdown/kit/utils'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  joinFrontmatterEnvelope,
  parseFrontmatter,
  resolveRelativeKbLink,
  type ResolvedInternalLink,
} from '../../shared/markdown-utils.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import css from './WysiwygEditor.module.css'

export interface WysiwygEditorProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly docPath: DocPath
  readonly value: string
  /** Monotonic counter bumped only on external reload / document switch so typing doesn't reset cursor. */
  readonly externalRevision: number
  readonly t: TranslateNS<typeof NS>
  readonly onChange: (nextMarkdown: string) => void
  readonly onUploadImage: (file: File) => Promise<string | null>
  readonly onSelectionChange: (selection: ActiveEditorSelection | null) => void
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
}

/**
 * Milkdown (ProseMirror + Remark) WYSIWYG Markdown editor.
 * Preserves leading YAML frontmatter byte-for-byte outside CommonMark serialization,
 * and rewrites DOM `<img>` src to the authenticated Host asset route for live visual preview.
 */
export function WysiwygEditor({
  api,
  kbId,
  docPath,
  value,
  externalRevision,
  t,
  onChange,
  onUploadImage,
  onSelectionChange,
  onOpenInternalLink,
}: WysiwygEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const latestOnChange = useRef(onChange)
  const latestOnUpload = useRef(onUploadImage)

  const parsed = useMemo(() => parseFrontmatter(value), [value])
  const envelopeRef = useRef(parsed.rawEnvelope)
  const latestBodyRef = useRef(parsed.body)
  const [ready, setReady] = useState(false)

  latestOnChange.current = onChange
  latestOnUpload.current = onUploadImage
  envelopeRef.current = parsed.rawEnvelope
  latestBodyRef.current = parsed.body

  const rewriteDomImages = (root: HTMLElement | null) => {
    if (root === null) return
    const images = root.querySelectorAll('img')
    for (const img of images) {
      const raw = img.getAttribute('data-omk-raw-src') ?? img.getAttribute('src') ?? ''
      if (raw === '' || raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('data:') || raw.startsWith('/api/oh-my-knowledge/')) {
        continue
      }
      img.setAttribute('data-omk-raw-src', raw)
      img.src = api.buildAssetUrl(kbId, docPath, raw)
    }
  }

  useEffect(() => {
    const mountEl = hostRef.current
    if (mountEl === null) return
    let disposed = false
    let observer: MutationObserver | null = null
    setReady(false)

    const boot = async () => {
      const editor = await Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, mountEl)
          ctx.set(defaultValueCtx, latestBodyRef.current)
          ctx.get(listenerCtx).markdownUpdated((_ctx, markdown, prevMarkdown) => {
            if (!disposed && markdown !== prevMarkdown) {
              latestBodyRef.current = markdown
              latestOnChange.current(joinFrontmatterEnvelope(envelopeRef.current, markdown))
            }
          })
        })
        .use(commonmark)
        .use(gfm)
        .use(history)
        .use(clipboard)
        .use(trailing)
        .use(listener)
        .create()

      if (disposed) {
        await editor.destroy()
        return
      }
      editorRef.current = editor
      setReady(true)
      rewriteDomImages(mountEl)

      observer = new MutationObserver(() => rewriteDomImages(mountEl))
      observer.observe(mountEl, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] })
    }

    void boot()

    return () => {
      disposed = true
      observer?.disconnect()
      const current = editorRef.current
      editorRef.current = null
      if (current !== null) {
        void current.destroy()
      }
    }
  }, [kbId, docPath])

  // Apply external reloads (SSE hot-reload, conflict reload, AI edit) without recreating the editor.
  useEffect(() => {
    const editor = editorRef.current
    if (editor === null || !ready) return
    const freshParsed = parseFrontmatter(value)
    envelopeRef.current = freshParsed.rawEnvelope
    if (freshParsed.body === latestBodyRef.current) return
    latestBodyRef.current = freshParsed.body
    editor.action(replaceAll(freshParsed.body))
    rewriteDomImages(hostRef.current)
  }, [externalRevision, ready])

  const handlePasteOrDropFiles = async (files: readonly File[]) => {
    const imageFile = files.find(f => f.type.startsWith('image/'))
    if (imageFile === undefined) return
    const relativePath = await latestOnUpload.current(imageFile)
    if (relativePath === null) return
    const nextBody = `${latestBodyRef.current}${latestBodyRef.current.endsWith('\n') ? '' : '\n'}![](${relativePath})\n`
    latestBodyRef.current = nextBody
    latestOnChange.current(joinFrontmatterEnvelope(envelopeRef.current, nextBody))
    editorRef.current?.action(replaceAll(nextBody))
    rewriteDomImages(hostRef.current)
  }

  return (
    <div
      className={css.root}
      onPaste={(event) => {
        const files = Array.from(event.clipboardData?.files ?? [])
        if (files.some(f => f.type.startsWith('image/'))) {
          event.preventDefault()
          void handlePasteOrDropFiles(files)
        }
      }}
      onDrop={(event) => {
        const files = Array.from(event.dataTransfer?.files ?? [])
        if (files.some(f => f.type.startsWith('image/'))) {
          event.preventDefault()
          void handlePasteOrDropFiles(files)
        }
      }}
      onMouseUp={() => {
        const sel = window.getSelection()?.toString().trim() ?? ''
        if (sel === '') {
          onSelectionChange(null)
          return
        }
        onSelectionChange({ startLine: parsed.bodyStartLine, endLine: parsed.bodyStartLine, text: sel })
      }}
      onClick={(event) => {
        const anchor = (event.target as HTMLElement | null)?.closest('a')
        if (anchor instanceof HTMLAnchorElement && (event.metaKey || event.ctrlKey)) {
          const href = anchor.getAttribute('href') ?? ''
          const resolved = resolveRelativeKbLink(docPath, href)
          if (resolved !== undefined) {
            event.preventDefault()
            onOpenInternalLink(resolved)
          }
        }
      }}
    >
      {parsed.frontmatter !== null && Object.keys(parsed.frontmatter).length > 0 && (
        <details className={css.frontmatterCard} open>
          <summary className={css.frontmatterSummary}>{t('mdFrontmatter')}</summary>
          <dl className={css.frontmatterGrid}>
            {Object.entries(parsed.frontmatter).map(([key, val]) => (
              <div key={key} style={{ display: 'contents' }}>
                <dt className={css.frontmatterKey}>{key}</dt>
                <dd className={css.frontmatterVal}>
                  {typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean'
                    ? String(val)
                    : JSON.stringify(val)}
                </dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {!ready && <div className={css.loading}>{t('editorLoading')}</div>}
      <div ref={hostRef} className={css.surface} />
    </div>
  )
}
