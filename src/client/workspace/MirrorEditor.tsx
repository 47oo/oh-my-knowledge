import { useEffect, useRef, useState } from 'react'
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { markdown } from '@codemirror/lang-markdown'
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language'
import { searchKeymap } from '@codemirror/search'
import { EditorState } from '@codemirror/state'
import { EditorView, keymap, lineNumbers } from '@codemirror/view'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ResolvedInternalLink } from '../../shared/markdown-utils.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection } from '../store.ts'
import { MarkdownPreview } from './MarkdownPreview.tsx'
import css from './MirrorEditor.module.css'

export interface MirrorEditorProps {
  readonly api: KnowledgeClientApi
  readonly kbId: KnowledgeBaseId
  readonly docPath: DocPath
  readonly value: string
  readonly externalRevision: number
  readonly targetLine?: number
  readonly cacheTag?: string
  readonly t: TranslateNS<typeof NS>
  readonly onChange: (nextMarkdown: string) => void
  readonly onUploadImage: (file: File) => Promise<string | null>
  readonly onSelectionChange: (selection: ActiveEditorSelection | null) => void
  readonly onOpenInternalLink: (target: ResolvedInternalLink) => void
}

/**
 * Split Mirror Markdown editor: CodeMirror 6 raw Markdown source on the left,
 * debounced live `MarkdownPreview` on the right, with bidirectional scroll sync.
 */
export function MirrorEditor({
  api,
  kbId,
  docPath,
  value,
  externalRevision,
  targetLine,
  cacheTag,
  t,
  onChange,
  onUploadImage,
  onSelectionChange,
  onOpenInternalLink,
}: MirrorEditorProps) {
  const editorMountRef = useRef<HTMLDivElement | null>(null)
  const previewScrollRef = useRef<HTMLDivElement | null>(null)
  const viewRef = useRef<EditorView | null>(null)
  const syncingRef = useRef<'editor' | 'preview' | null>(null)
  const latestOnChange = useRef(onChange)
  const latestOnSelection = useRef(onSelectionChange)
  const latestOnUpload = useRef(onUploadImage)
  const [previewText, setPreviewText] = useState(value)

  latestOnChange.current = onChange
  latestOnSelection.current = onSelectionChange
  latestOnUpload.current = onUploadImage

  // Debounce right-pane preview updates slightly during rapid typing.
  useEffect(() => {
    const timer = setTimeout(() => setPreviewText(value), 120)
    return () => clearTimeout(timer)
  }, [value])

  useEffect(() => {
    const mount = editorMountRef.current
    if (mount === null) return

    const insertImage = async (view: EditorView, file: File) => {
      const relPath = await latestOnUpload.current(file)
      if (relPath === null) return
      const snippet = `![](${relPath})`
      const { from, to } = view.state.selection.main
      view.dispatch({
        changes: { from, to, insert: snippet },
        selection: { anchor: from + snippet.length },
      })
    }

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        history(),
        markdown(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        EditorView.lineWrapping,
        keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            latestOnChange.current(update.state.doc.toString())
          }
          if (update.selectionSet) {
            const sel = update.state.selection.main
            if (sel.empty) {
              latestOnSelection.current(null)
            } else {
              const startLine = update.state.doc.lineAt(sel.from).number
              const endLine = update.state.doc.lineAt(sel.to).number
              const text = update.state.sliceDoc(sel.from, sel.to)
              latestOnSelection.current({ startLine, endLine, text })
            }
          }
        }),
        EditorView.domEventHandlers({
          paste(event, view) {
            const files = Array.from(event.clipboardData?.files ?? [])
            const image = files.find(f => f.type.startsWith('image/'))
            if (image !== undefined) {
              event.preventDefault()
              void insertImage(view, image)
              return true
            }
            return false
          },
          drop(event, view) {
            const files = Array.from(event.dataTransfer?.files ?? [])
            const image = files.find(f => f.type.startsWith('image/'))
            if (image !== undefined) {
              event.preventDefault()
              void insertImage(view, image)
              return true
            }
            return false
          },
        }),
      ],
    })

    const view = new EditorView({ state, parent: mount })
    viewRef.current = view

    const scroller = view.scrollDOM
    const handleEditorScroll = () => {
      if (syncingRef.current === 'preview') return
      const previewEl = previewScrollRef.current
      if (previewEl === null) return
      const maxEditor = scroller.scrollHeight - scroller.clientHeight
      const maxPreview = previewEl.scrollHeight - previewEl.clientHeight
      if (maxEditor <= 0 || maxPreview <= 0) return
      syncingRef.current = 'editor'
      previewEl.scrollTop = (scroller.scrollTop / maxEditor) * maxPreview
      requestAnimationFrame(() => {
        if (syncingRef.current === 'editor') syncingRef.current = null
      })
    }
    scroller.addEventListener('scroll', handleEditorScroll, { passive: true })

    return () => {
      scroller.removeEventListener('scroll', handleEditorScroll)
      view.destroy()
      viewRef.current = null
    }
  }, [kbId, docPath])

  // Apply external document refreshes (SSE / AI edit / conflict reload)
  useEffect(() => {
    const view = viewRef.current
    if (view === null) return
    const current = view.state.doc.toString()
    if (current === value) return
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    })
  }, [externalRevision])

  // Jump to requested 1-based source line (e.g. from search hit, TOC, or Chat citation)
  useEffect(() => {
    const view = viewRef.current
    if (view === null || targetLine === undefined || targetLine < 1) return
    const clamped = Math.min(targetLine, view.state.doc.lines)
    const lineInfo = view.state.doc.line(clamped)
    view.dispatch({
      selection: { anchor: lineInfo.from },
      effects: EditorView.scrollIntoView(lineInfo.from, { y: 'center' }),
    })
  }, [targetLine])

  const handlePreviewScroll = () => {
    if (syncingRef.current === 'editor') return
    const view = viewRef.current
    const previewEl = previewScrollRef.current
    if (view === null || previewEl === null) return
    const scroller = view.scrollDOM
    const maxEditor = scroller.scrollHeight - scroller.clientHeight
    const maxPreview = previewEl.scrollHeight - previewEl.clientHeight
    if (maxEditor <= 0 || maxPreview <= 0) return
    syncingRef.current = 'preview'
    scroller.scrollTop = (previewEl.scrollTop / maxPreview) * maxEditor
    requestAnimationFrame(() => {
      if (syncingRef.current === 'preview') syncingRef.current = null
    })
  }

  return (
    <div className={css.mirrorRoot}>
      <div className={css.editorCol}>
        <div ref={editorMountRef} className={css.editorMount} />
      </div>
      <div className={css.divider} />
      <div ref={previewScrollRef} className={css.previewCol} onScroll={handlePreviewScroll}>
        <MarkdownPreview
          api={api}
          kbId={kbId}
          docPath={docPath}
          content={previewText}
          cacheTag={cacheTag}
          t={t}
          onOpenInternalLink={onOpenInternalLink}
        />
      </div>
    </div>
  )
}
