import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { defaultValueCtx, Editor, editorViewCtx, rootCtx, schemaCtx, serializerCtx } from '@milkdown/kit/core'
import { codeBlockSchema, commonmark, imageSchema } from '@milkdown/kit/preset/commonmark'
import { gfm } from '@milkdown/kit/preset/gfm'
import { clipboard } from '@milkdown/kit/plugin/clipboard'
import { history } from '@milkdown/kit/plugin/history'
import { listener, listenerCtx } from '@milkdown/kit/plugin/listener'
import { trailing } from '@milkdown/kit/plugin/trailing'
import { Fragment as ProseFragment, type Node as ProseNode } from '@milkdown/kit/prose/model'
import { Plugin, PluginKey, TextSelection } from '@milkdown/kit/prose/state'
import type { EditorView, NodeView } from '@milkdown/kit/prose/view'
import { $prose, $view, replaceAll } from '@milkdown/kit/utils'
import { ImageLightbox, type CodeHighlighter } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  extractHeadings,
  joinFrontmatterEnvelope,
  parseFrontmatter,
  resolveRelativeKbLink,
  type ResolvedInternalLink,
} from '../../shared/markdown-utils.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import { extractClipboardImages } from '../clipboard-images.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import {
  CodeLanguageHighlighter,
  WysiwygCodeBlockPortals,
  type CodeBlockPortalRecord,
} from './WysiwygCodeBlock.tsx'
import {
  createCodeBlockKeymapPlugin,
  createCodeHighlightPlugin,
  getSpecialFenceKind,
  OMK_CODE_HIGHLIGHT_KEY,
} from './wysiwyg-code-block.ts'
import css from './WysiwygEditor.module.css'

export interface WysiwygEditorProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly docPath: DocPath
  readonly value: string
  /** Monotonic counter bumped only on external reload / document switch so typing doesn't reset cursor. */
  readonly externalRevision: number
  readonly jumpTarget?: { readonly line: number; readonly seq: number }
  readonly colorScheme: 'light' | 'dark'
  readonly cacheTag?: string
  readonly t: TranslateNS<typeof NS>
  readonly onChange: (nextMarkdown: string) => void
  readonly onUploadImage: (file: File) => Promise<string | null>
  readonly onSelectionChange: (selection: ActiveEditorSelection | null) => void
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
}

function estimateSelectionLines(body: string, bodyStartLine: number, selectedText: string): { startLine: number; endLine: number } {
  const firstLineSnippet = selectedText.split('\n', 1)[0]?.trim() ?? ''
  const normalizedBody = body.replace(/\r\n/g, '\n')
  const matchIdx = firstLineSnippet !== '' ? normalizedBody.indexOf(firstLineSnippet) : -1
  const startOffset = matchIdx >= 0 ? normalizedBody.slice(0, matchIdx).split('\n').length - 1 : 0
  const lineSpan = Math.max(0, selectedText.split('\n').length - 1)
  const startLine = bodyStartLine + startOffset
  return { startLine, endLine: startLine + lineSpan }
}

function isDirectExternalImageSrc(src: string): boolean {
  return (
    src === ''
    || src.startsWith('http://')
    || src.startsWith('https://')
    || src.startsWith('data:')
    || src.startsWith('blob:')
    || src.startsWith('/api/oh-my-knowledge/')
  )
}

/**
 * Milkdown (ProseMirror + Remark) WYSIWYG Markdown editor.
 * - Uses a dedicated ProseMirror `NodeView` for `image` so `node.attrs.src` stays a pure portable relative path
 *   (`./assets/...`) while the rendered `<img>` loads from `/api/oh-my-knowledge/asset` without DOMObserver corruption.
 * - Uses a DSH-styled `code_block` `NodeView` with live Shiki syntax highlighting (via DSH `useCodeHighlighter`),
 *   editable language selector, copy button, `Tab`/`Shift+Tab`/`Mod+A` ergonomics, and visual preview toggle
 *   for `mermaid` and `math`/`latex`/`tex` fences.
 * - Registers a high-priority ProseMirror paste/drop plugin ahead of `@milkdown/plugin-clipboard` so copied images
 *   (including browser/chat clipboards that include `text/html` alongside image bytes) upload to `<kb>/assets/` and
 *   insert right at the cursor.
 */
export function WysiwygEditor({
  api,
  kbId,
  docPath,
  value,
  externalRevision,
  jumpTarget,
  colorScheme,
  cacheTag,
  t,
  onChange,
  onUploadImage,
  onSelectionChange,
  onOpenInternalLink,
}: WysiwygEditorProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const hostRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<Editor | null>(null)
  const latestOnChange = useRef(onChange)
  const latestOnUpload = useRef(onUploadImage)
  const latestOnSelection = useRef(onSelectionChange)
  const hadSelectionRef = useRef(false)
  const highlightersRef = useRef(new Map<string, CodeHighlighter>())
  const nextPortalIdRef = useRef(0)
  const cacheTagRef = useRef(cacheTag)
  cacheTagRef.current = cacheTag
  const imageSyncCallbacksRef = useRef(new Set<() => void>())

  useEffect(() => {
    for (const syncImage of imageSyncCallbacksRef.current) {
      syncImage()
    }
  }, [cacheTag])

  const parsed = useMemo(() => parseFrontmatter(value), [value])
  const envelopeRef = useRef(parsed.rawEnvelope)
  const latestPropBodyRef = useRef(parsed.body)
  const editorBodyRef = useRef(parsed.body)
  const [ready, setReady] = useState(false)
  const [lightbox, setLightbox] = useState<{ src: string; alt: string } | null>(null)
  const [codeLanguages, setCodeLanguages] = useState<readonly string[]>([])
  const [portalRecords, setPortalRecords] = useState<readonly CodeBlockPortalRecord[]>([])

  latestOnChange.current = onChange
  latestOnUpload.current = onUploadImage
  latestOnSelection.current = onSelectionChange
  envelopeRef.current = parsed.rawEnvelope
  latestPropBodyRef.current = parsed.body

  const refreshCodeHighlights = useCallback(() => {
    const editor = editorRef.current
    if (editor === null) return
    try {
      editor.action((ctx) => {
        const view = ctx.get(editorViewCtx)
        if (!view.isDestroyed) {
          view.dispatch(view.state.tr.setMeta(OMK_CODE_HIGHLIGHT_KEY, { refresh: true }))
        }
      })
    } catch (_editorNotReady) {
      // Milkdown editor may still be booting or tearing down; ready-effect will refresh once mounted.
    }
  }, [])

  const handleHighlighterUpdate = useCallback((language: string, highlighter: CodeHighlighter) => {
    highlightersRef.current.set(language, highlighter)
    refreshCodeHighlights()
  }, [refreshCodeHighlights])

  useEffect(() => {
    if (ready && codeLanguages.length > 0) {
      refreshCodeHighlights()
    }
  }, [ready, codeLanguages, refreshCodeHighlights])

  useEffect(() => {
    const mountEl = hostRef.current
    if (mountEl === null) return
    let disposed = false
    setReady(false)
    setCodeLanguages([])
    setPortalRecords([])

    const upsertPortal = (record: CodeBlockPortalRecord) => {
      if (disposed) return
      setPortalRecords((prev) => {
        const idx = prev.findIndex(item => item.id === record.id)
        if (idx < 0) return [...prev, record]
        const next = prev.slice()
        next[idx] = record
        return next
      })
    }

    const removePortal = (id: number) => {
      if (disposed) return
      setPortalRecords(prev => prev.filter(item => item.id !== id))
    }

    const resolveDisplaySrc = (rawSrc: string): string => {
      if (isDirectExternalImageSrc(rawSrc)) return rawSrc
      const relativeRoute = api.buildAssetUrl(kbId, docPath, rawSrc, cacheTagRef.current)
      try {
        return new URL(relativeRoute, window.location.href).href
      } catch (_invalidBaseHref) {
        return relativeRoute
      }
    }

    const kbImageNodeView = $view(imageSchema.node, () => (initialNode): NodeView => {
      let currentNode = initialNode
      const dom = document.createElement('img')
      const syncDom = (node: ProseNode) => {
        const rawSrc = typeof node.attrs.src === 'string' ? node.attrs.src : ''
        const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : ''
        const title = typeof node.attrs.title === 'string' ? node.attrs.title : ''
        dom.src = resolveDisplaySrc(rawSrc)
        dom.alt = alt
        if (title !== '') dom.title = title
        else dom.removeAttribute('title')
      }
      const resyncCurrent = () => syncDom(currentNode)
      imageSyncCallbacksRef.current.add(resyncCurrent)
      syncDom(currentNode)
      return {
        dom,
        update(nextNode) {
          if (nextNode.type !== currentNode.type) return false
          currentNode = nextNode
          syncDom(nextNode)
          return true
        },
        destroy() {
          imageSyncCallbacksRef.current.delete(resyncCurrent)
        },
        ignoreMutation: () => true,
      }
    })

    const kbCodeBlockNodeView = $view(codeBlockSchema.node, () => (initialNode, view, getPos): NodeView => {
      const id = ++nextPortalIdRef.current
      let currentNode = initialNode
      let currentLang = typeof initialNode.attrs.language === 'string' ? initialNode.attrs.language : ''
      let currentMode: 'edit' | 'preview' = getSpecialFenceKind(currentLang) !== null && initialNode.textContent.trim() !== ''
        ? 'preview'
        : 'edit'

      const dom = document.createElement('div')
      dom.className = css.codeCard ?? ''

      const bannerHost = document.createElement('div')
      bannerHost.className = css.codeBannerHost ?? ''
      bannerHost.contentEditable = 'false'

      const previewHost = document.createElement('div')
      previewHost.className = css.codePreviewHost ?? ''
      previewHost.contentEditable = 'false'

      const pre = document.createElement('pre')
      pre.className = css.codePre ?? ''

      const codeEl = document.createElement('code')
      codeEl.className = css.codeContent ?? ''
      pre.appendChild(codeEl)

      dom.appendChild(bannerHost)
      dom.appendChild(previewHost)
      dom.appendChild(pre)

      const syncDomState = () => {
        const special = getSpecialFenceKind(currentLang)
        if (special === null) currentMode = 'edit'
        dom.dataset.language = currentLang
        dom.dataset.special = special ?? ''
        dom.dataset.preview = currentMode === 'preview' ? 'true' : 'false'
        pre.hidden = currentMode === 'preview'
        previewHost.hidden = currentMode !== 'preview'
      }

      const onChangeLanguage = (nextLanguage: string) => {
        const pos = typeof getPos === 'function' ? getPos() : undefined
        if (typeof pos !== 'number') return
        const liveNode = view.state.doc.nodeAt(pos)
        if (liveNode === null || liveNode.type !== currentNode.type) return
        const normalized = nextLanguage.trim()
        const prevSpecial = getSpecialFenceKind(liveNode.attrs.language)
        const nextSpecial = getSpecialFenceKind(normalized)
        if (nextSpecial === null) {
          currentMode = 'edit'
        } else if (prevSpecial === null && liveNode.textContent.trim() !== '') {
          currentMode = 'preview'
        }
        if ((liveNode.attrs.language ?? '') !== normalized) {
          const tr = view.state.tr.setNodeMarkup(pos, undefined, {
            ...liveNode.attrs,
            language: normalized,
          })
          view.dispatch(tr)
        } else {
          syncDomState()
          publishPortal()
        }
      }

      const onToggleMode = (nextMode: 'edit' | 'preview') => {
        if (getSpecialFenceKind(currentLang) === null) return
        currentMode = nextMode
        syncDomState()
        publishPortal()
        if (nextMode === 'edit') {
          const pos = typeof getPos === 'function' ? getPos() : undefined
          if (typeof pos === 'number' && !view.isDestroyed) {
            const liveNode = view.state.doc.nodeAt(pos)
            const caretPos = liveNode !== null ? pos + 1 + liveNode.textContent.length : pos + 1
            const clamped = Math.min(Math.max(1, caretPos), view.state.doc.content.size)
            view.focus()
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, clamped)))
          }
        }
      }

      const publishPortal = () => {
        upsertPortal({
          id,
          bannerHost,
          previewHost,
          language: currentLang,
          code: currentNode.textContent,
          mode: currentMode,
          onChangeLanguage,
          onToggleMode,
        })
      }

      syncDomState()
      publishPortal()

      return {
        dom,
        contentDOM: codeEl,
        update(nextNode) {
          if (nextNode.type !== currentNode.type) return false
          const prevLang = currentLang
          const nextLang = typeof nextNode.attrs.language === 'string' ? nextNode.attrs.language : ''
          currentNode = nextNode
          currentLang = nextLang
          if (getSpecialFenceKind(nextLang) === null) {
            currentMode = 'edit'
          } else if (getSpecialFenceKind(prevLang) === null && nextNode.textContent.trim() !== '') {
            currentMode = 'preview'
          }
          syncDomState()
          publishPortal()
          return true
        },
        stopEvent(event) {
          const target = event.target
          if (target instanceof Node && (bannerHost.contains(target) || previewHost.contains(target))) {
            return true
          }
          return false
        },
        ignoreMutation(mutation) {
          if (mutation.type === 'selection') return false
          const target = mutation.target
          if (target === dom || bannerHost.contains(target) || previewHost.contains(target)) {
            return true
          }
          if (target === pre && mutation.type === 'attributes') {
            return true
          }
          return false
        },
        destroy() {
          removePortal(id)
        },
      }
    })

    const kbCodeHighlightPlugin = $prose(() =>
      createCodeHighlightPlugin({
        getHighlighter: lang => highlightersRef.current.get(lang),
        onLanguagesChange: (langs) => {
          if (!disposed) setCodeLanguages(langs)
        },
        diffClasses: {
          add: css.diffAdd ?? '',
          del: css.diffDel ?? '',
          hunk: css.diffHunk ?? '',
          meta: css.diffMeta ?? '',
        },
      }),
    )

    const kbCodeKeymapPlugin = $prose(() => createCodeBlockKeymapPlugin())

    const uploadAndInsertImages = async (
      view: EditorView,
      serializeDoc: (doc: ProseNode) => string,
      files: readonly File[],
      dropPos?: number,
    ) => {
      const uploadedPaths: Array<{ relPath: string; alt: string }> = []
      for (const file of files) {
        const relPath = await latestOnUpload.current(file)
        if (disposed || relPath === null) continue
        const alt = file.name.replace(/\.[^.]+$/, '')
        uploadedPaths.push({
          relPath,
          alt: alt === 'image' || alt === 'blob' || alt.startsWith('pasted-image') ? '' : alt,
        })
      }
      if (disposed || uploadedPaths.length === 0) return

      const imageType = view.state.schema.nodes.image
      const paragraphType = view.state.schema.nodes.paragraph
      if (imageType === undefined) return

      const nodes: ProseNode[] = uploadedPaths.map(({ relPath, alt }) =>
        imageType.create({ src: relPath, alt, title: '' }),
      )
      // Wrap in paragraphs when inserting at top-level doc boundaries that disallow bare inline nodes.
      let tr = view.state.tr
      const targetPos = dropPos !== undefined
        ? Math.min(Math.max(0, dropPos), tr.doc.content.size)
        : tr.selection.from
      const $pos = tr.doc.resolve(targetPos)
      const canInsertInline = $pos.parent.inlineContent

      if (canInsertInline) {
        const frag = ProseFragment.fromArray(nodes)
        tr = dropPos !== undefined
          ? tr.insert(targetPos, frag)
          : tr.replaceSelectionWith(nodes[0]!, false)
        if (dropPos === undefined && nodes.length > 1) {
          let insertAt = tr.selection.to
          for (let i = 1; i < nodes.length; i += 1) {
            tr = tr.insert(insertAt, nodes[i]!)
            insertAt += nodes[i]!.nodeSize
          }
        }
      } else if (paragraphType !== undefined) {
        const blocks = nodes.map(imgNode => paragraphType.create(null, imgNode))
        tr = tr.insert(targetPos, ProseFragment.fromArray(blocks))
      }

      view.dispatch(tr.scrollIntoView())
      const nextMarkdown = serializeDoc(view.state.doc)
      if (nextMarkdown !== editorBodyRef.current) {
        editorBodyRef.current = nextMarkdown
        latestOnChange.current(joinFrontmatterEnvelope(envelopeRef.current, nextMarkdown))
      }
    }

    const kbImagePasteDropPlugin = $prose((ctx) => {
      // Ensure schema is initialized before attaching plugin.
      ctx.get(schemaCtx)
      const serializeDoc = (doc: ProseNode) => ctx.get(serializerCtx)(doc)
      return new Plugin({
        key: new PluginKey('OMK_IMAGE_PASTE_DROP'),
        props: {
          handlePaste(view, event) {
            const images = extractClipboardImages(event.clipboardData)
            if (images.length === 0) return false
            event.preventDefault()
            void uploadAndInsertImages(view, serializeDoc, images)
            return true
          },
          handleDrop(view, event, _slice, moved) {
            if (moved) return false
            const images = extractClipboardImages(event.dataTransfer)
            if (images.length === 0) return false
            event.preventDefault()
            const coords = view.posAtCoords({ left: event.clientX, top: event.clientY })
            void uploadAndInsertImages(view, serializeDoc, images, coords?.pos)
            return true
          },
        },
      })
    })

    const boot = async () => {
      const initialBody = latestPropBodyRef.current
      editorBodyRef.current = initialBody
      const editor = await Editor.make()
        .config((ctx) => {
          ctx.set(rootCtx, mountEl)
          ctx.set(defaultValueCtx, initialBody)
          ctx.get(listenerCtx).markdownUpdated((_ctx, markdown, prevMarkdown) => {
            if (!disposed && markdown !== prevMarkdown && markdown !== editorBodyRef.current) {
              editorBodyRef.current = markdown
              latestOnChange.current(joinFrontmatterEnvelope(envelopeRef.current, markdown))
            }
          })
        })
        .use(commonmark)
        .use(gfm)
        .use(kbImageNodeView)
        .use(kbCodeBlockNodeView)
        .use(kbCodeHighlightPlugin)
        .use(kbCodeKeymapPlugin)
        .use(kbImagePasteDropPlugin)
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
    }

    void boot()

    return () => {
      disposed = true
      setCodeLanguages([])
      setPortalRecords([])
      const current = editorRef.current
      editorRef.current = null
      if (current !== null) {
        void current.destroy()
      }
    }
  }, [api, kbId, docPath])

  // Apply external reloads (SSE hot-reload, conflict reload, AI edit, toolbar image button) without echoing dirty state.
  useEffect(() => {
    const editor = editorRef.current
    if (editor === null || !ready) return
    const freshBody = latestPropBodyRef.current
    if (freshBody === editorBodyRef.current) return
    editorBodyRef.current = freshBody
    editor.action(replaceAll(freshBody, true))
  }, [externalRevision, ready])

  // Track both mouse and keyboard selections inside the WYSIWYG surface with real line numbers.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onSelChange = () => {
      const mount = hostRef.current
      if (mount === null) return
      const selection = window.getSelection()
      if (selection === null || selection.isCollapsed || selection.rangeCount === 0) {
        if (hadSelectionRef.current) {
          hadSelectionRef.current = false
          latestOnSelection.current(null)
        }
        return
      }
      const anchorNode = selection.anchorNode
      if (anchorNode === null || !mount.contains(anchorNode)) return
      const text = selection.toString().trim()
      if (text === '') {
        if (hadSelectionRef.current) {
          hadSelectionRef.current = false
          latestOnSelection.current(null)
        }
        return
      }
      hadSelectionRef.current = true
      const { startLine, endLine } = estimateSelectionLines(latestPropBodyRef.current, parsed.bodyStartLine, text)
      latestOnSelection.current({ startLine, endLine, text })
    }
    document.addEventListener('selectionchange', onSelChange)
    return () => document.removeEventListener('selectionchange', onSelChange)
  }, [parsed.bodyStartLine])

  // Jump to requested 1-based source line (e.g. from TOC outline, search hit, or kb:// citation).
  useEffect(() => {
    const mount = hostRef.current
    if (!ready || mount === null || jumpTarget === undefined || jumpTarget.line < 1) return
    const headings = extractHeadings(value)
    const targetHeading = headings.find(h => h.line === jumpTarget.line)
    if (targetHeading !== undefined) {
      const headingEls = mount.querySelectorAll('h1, h2, h3, h4, h5, h6')
      const matchEl = Array.from(headingEls).find(el => el.textContent?.trim() === targetHeading.text)
      if (matchEl !== undefined) {
        matchEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
    }
    const scroller = rootRef.current
    if (scroller !== null) {
      const totalLines = Math.max(1, value.split('\n').length)
      const ratio = Math.min(1, Math.max(0, (jumpTarget.line - 1) / totalLines))
      scroller.scrollTop = ratio * Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    }
  }, [jumpTarget, ready, value])

  return (
    <div
      ref={rootRef}
      className={css.root}
      onDoubleClick={(event) => {
        const target = event.target
        if (target instanceof HTMLImageElement && target.src) {
          setLightbox({ src: target.src, alt: target.alt || '' })
        }
      }}
      onClick={(event) => {
        const anchor = event.target instanceof Element ? event.target.closest('a') : null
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
      {codeLanguages.map(language => (
        <CodeLanguageHighlighter
          key={language}
          language={language}
          onUpdate={handleHighlighterUpdate}
        />
      ))}
      <WysiwygCodeBlockPortals
        records={portalRecords}
        colorScheme={colorScheme}
        t={t}
      />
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
