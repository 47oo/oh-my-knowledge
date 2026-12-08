import type { Node as ProseNode } from '@milkdown/kit/prose/model'
import { keymap } from '@milkdown/kit/prose/keymap'
import { Plugin, PluginKey, TextSelection, type Command, type EditorState } from '@milkdown/kit/prose/state'
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view'
import type { CodeHighlighter, HighlightSpan } from '@deepseek-ai/dsh-client-ui-primitives/client'

/** Special fenced code block kinds rendered visually in WYSIWYG mode. */
export type SpecialFenceKind = 'mermaid' | 'math'

/** Curated common language options shown in the WYSIWYG code block language picker. */
export const COMMON_CODE_LANGUAGES: readonly string[] = [
  'typescript',
  'javascript',
  'tsx',
  'jsx',
  'python',
  'bash',
  'json',
  'yaml',
  'toml',
  'markdown',
  'html',
  'css',
  'scss',
  'sql',
  'go',
  'rust',
  'java',
  'c',
  'cpp',
  'csharp',
  'kotlin',
  'swift',
  'php',
  'ruby',
  'lua',
  'xml',
  'graphql',
  'proto',
  'ini',
  'diff',
  'mermaid',
  'math',
  'latex',
]

/** Metadata payload dispatched on a transaction to force code-highlight recomputation after a lazy grammar loads. */
export interface CodeHighlightRefreshMeta {
  readonly refresh: true
}

/** ProseMirror plugin key for WYSIWYG Shiki syntax-highlight decorations. */
export const OMK_CODE_HIGHLIGHT_KEY = new PluginKey<DecorationSet>('OMK_CODE_HIGHLIGHT')

/** CSS class names applied to diff fence lines inside WYSIWYG code blocks. */
export interface DiffDecorationClasses {
  readonly add: string
  readonly del: string
  readonly hunk: string
  readonly meta: string
}

/** Cached tokenization result for one immutable ProseMirror `code_block` node. */
export interface CodeBlockHighlightCacheEntry {
  readonly language: string
  readonly highlighter: CodeHighlighter
  readonly lines: readonly HighlightSpan[][] | undefined
}

/**
 * Normalize a code block language attribute for matching and grammar lookup.
 * @param language - raw `code_block` language attribute.
 * @returns trimmed lowercase language id, or empty string when unset.
 */
export function normalizeCodeLanguage(language: unknown): string {
  return typeof language === 'string' ? language.trim().toLowerCase() : ''
}

/**
 * Classify whether a code fence language uses a rich visual renderer in WYSIWYG mode.
 * @param language - raw or normalized fence language string.
 * @returns `'mermaid'`, `'math'`, or `null` for standard code blocks.
 */
export function getSpecialFenceKind(language: unknown): SpecialFenceKind | null {
  const normalized = normalizeCodeLanguage(language)
  if (normalized === 'mermaid') return 'mermaid'
  if (normalized === 'math' || normalized === 'latex' || normalized === 'tex') return 'math'
  return null
}

/**
 * Check whether a fence language denotes a unified diff block.
 * @param language - raw or normalized fence language string.
 * @returns `true` for `diff` or `patch` fences.
 */
export function isDiffFence(language: unknown): boolean {
  const normalized = normalizeCodeLanguage(language)
  return normalized === 'diff' || normalized === 'patch'
}

/**
 * Collect sorted unique non-empty normalized languages across all `code_block` nodes in `doc`.
 * @param doc - ProseMirror document node.
 * @returns sorted list of unique language identifiers.
 */
export function collectCodeBlockLanguages(doc: ProseNode): string[] {
  const seen = new Set<string>()
  doc.descendants((node) => {
    if (node.type.name !== 'code_block') return true
    const lang = normalizeCodeLanguage(node.attrs.language)
    if (lang !== '') seen.add(lang)
    return false
  })
  return [...seen].sort()
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function serializeSpanStyle(style: HighlightSpan['style']): string {
  const parts: string[] = []
  if (typeof style.color === 'string' && style.color !== '') {
    parts.push(`color:${style.color}`)
  }
  if (typeof style.fontStyle === 'string' && style.fontStyle !== '') {
    parts.push(`font-style:${style.fontStyle}`)
  }
  if (typeof style.fontWeight === 'string' || typeof style.fontWeight === 'number') {
    parts.push(`font-weight:${String(style.fontWeight)}`)
  }
  if (typeof style.textDecoration === 'string' && style.textDecoration !== '') {
    parts.push(`text-decoration:${style.textDecoration}`)
  }
  return parts.join(';')
}

/**
 * Build ProseMirror inline decorations for every `code_block` in `doc`.
 * Uses referential caching on immutable `ProseNode` instances so editing one block
 * does not re-tokenize untouched blocks in the same document.
 * @param doc - ProseMirror document node.
 * @param getHighlighter - resolves the current DSH Shiki line highlighter for a normalized language.
 * @param cache - WeakMap cache keyed by `code_block` node instance.
 * @param diffClasses - optional CSS classes for `diff`/`patch` line highlighting.
 * @returns a `DecorationSet` covering all highlighted code tokens and diff rows.
 */
export function buildCodeBlockDecorations(
  doc: ProseNode,
  getHighlighter: (language: string) => CodeHighlighter | undefined,
  cache: WeakMap<ProseNode, CodeBlockHighlightCacheEntry>,
  diffClasses?: DiffDecorationClasses,
): DecorationSet {
  const decorations: Decoration[] = []

  doc.descendants((node, pos) => {
    if (node.type.name !== 'code_block') return true
    const text = node.textContent
    if (text.length === 0) return false

    const lang = normalizeCodeLanguage(node.attrs.language)
    if (lang === '') return false

    const contentStart = pos + 1
    const lineStarts: number[] = [0]
    for (let i = 0; i < text.length; i += 1) {
      if (text.charCodeAt(i) === 10) lineStarts.push(i + 1)
    }

    if (diffClasses !== undefined && isDiffFence(lang)) {
      for (let lineIdx = 0; lineIdx < lineStarts.length; lineIdx += 1) {
        const start = lineStarts[lineIdx]!
        const end = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1]! - 1 : text.length
        if (end <= start) continue
        const lineText = text.slice(start, end)
        let cls: string | undefined
        if (lineText.startsWith('+++') || lineText.startsWith('---') || lineText.startsWith('diff ') || lineText.startsWith('index ')) {
          cls = diffClasses.meta
        } else if (lineText.startsWith('@@')) {
          cls = diffClasses.hunk
        } else if (lineText.startsWith('+')) {
          cls = diffClasses.add
        } else if (lineText.startsWith('-')) {
          cls = diffClasses.del
        }
        if (cls !== undefined) {
          decorations.push(Decoration.inline(contentStart + start, contentStart + end, { class: cls }))
        }
      }
    }

    const highlighter = getHighlighter(lang)
    if (highlighter === undefined) return false

    const cached = cache.get(node)
    let lines: readonly HighlightSpan[][] | undefined
    if (cached !== undefined && cached.language === lang && cached.highlighter === highlighter) {
      lines = cached.lines
    } else {
      lines = highlighter(text)
      cache.set(node, { language: lang, highlighter, lines })
    }
    if (lines === undefined) return false

    const lineCount = Math.min(lines.length, lineStarts.length)
    for (let lineIdx = 0; lineIdx < lineCount; lineIdx += 1) {
      let cursor = lineStarts[lineIdx]!
      const rawLineEnd = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1]! - 1 : text.length
      // Strip trailing CR if CRLF text ever entered the node.
      const lineEnd = rawLineEnd > cursor && text.charCodeAt(rawLineEnd - 1) === 13 ? rawLineEnd - 1 : rawLineEnd
      const spans = lines[lineIdx]!
      for (const span of spans) {
        const len = span.text.length
        if (len === 0) continue
        const from = contentStart + cursor
        const to = contentStart + Math.min(cursor + len, lineEnd)
        cursor += len
        if (to <= from) continue
        const styleText = serializeSpanStyle(span.style)
        if (styleText !== '') {
          decorations.push(Decoration.inline(from, to, { style: styleText }))
        }
      }
    }

    return false
  })

  return DecorationSet.create(doc, decorations)
}

/**
 * Create the ProseMirror plugin that applies Shiki syntax-highlight decorations to all `code_block` nodes
 * and notifies the React host whenever the set of active code languages changes.
 * @param options - highlighter lookup, language-change callback, and optional diff row classes.
 * @returns a ProseMirror `Plugin<DecorationSet>`.
 */
export function createCodeHighlightPlugin(options: {
  readonly getHighlighter: (language: string) => CodeHighlighter | undefined
  readonly onLanguagesChange: (languages: readonly string[]) => void
  readonly diffClasses?: DiffDecorationClasses
}): Plugin<DecorationSet> {
  const cache = new WeakMap<ProseNode, CodeBlockHighlightCacheEntry>()
  let lastLanguages: string[] = []

  const syncLanguages = (doc: ProseNode) => {
    const next = collectCodeBlockLanguages(doc)
    if (!areStringArraysEqual(next, lastLanguages)) {
      lastLanguages = next
      options.onLanguagesChange(next)
    }
  }

  return new Plugin<DecorationSet>({
    key: OMK_CODE_HIGHLIGHT_KEY,
    state: {
      init(_config, state) {
        syncLanguages(state.doc)
        return buildCodeBlockDecorations(state.doc, options.getHighlighter, cache, options.diffClasses)
      },
      apply(tr, prev, _oldState, newState) {
        const meta = tr.getMeta(OMK_CODE_HIGHLIGHT_KEY) as CodeHighlightRefreshMeta | undefined
        if (!tr.docChanged && meta?.refresh !== true) {
          return prev
        }
        if (tr.docChanged) {
          syncLanguages(newState.doc)
        }
        return buildCodeBlockDecorations(newState.doc, options.getHighlighter, cache, options.diffClasses)
      },
    },
    props: {
      decorations(state) {
        return OMK_CODE_HIGHLIGHT_KEY.getState(state) ?? DecorationSet.empty
      },
    },
  })
}

const INDENT_UNIT = '  '

function getCodeBlockSelectionContext(state: EditorState): {
  readonly blockStart: number
  readonly blockEnd: number
  readonly text: string
  readonly fromOffset: number
  readonly toOffset: number
} | null {
  const { $from, $to } = state.selection
  if ($from.parent.type.name !== 'code_block' || !$from.sameParent($to)) {
    return null
  }
  const blockStart = $from.start()
  const blockEnd = $from.end()
  return {
    blockStart,
    blockEnd,
    text: $from.parent.textContent,
    fromOffset: $from.pos - blockStart,
    toOffset: $to.pos - blockStart,
  }
}

/**
 * ProseMirror command: indent with two spaces inside a `code_block` (single cursor or multi-line selection).
 * Returns `false` outside a `code_block` so default list/table/browser handlers remain unaffected.
 */
export const indentCodeBlock: Command = (state, dispatch) => {
  const ctx = getCodeBlockSelectionContext(state)
  if (ctx === null) return false
  if (dispatch === undefined) return true

  const { blockStart, text, fromOffset, toOffset } = ctx
  if (fromOffset === toOffset) {
    const tr = state.tr.insertText(INDENT_UNIT, blockStart + fromOffset, blockStart + toOffset)
    dispatch(tr.scrollIntoView())
    return true
  }

  // Indent every line covered by the selection.
  const firstLineStart = fromOffset === 0 ? 0 : text.lastIndexOf('\n', fromOffset - 1) + 1
  const effectiveEnd = toOffset > fromOffset && text[toOffset - 1] === '\n' ? toOffset - 1 : toOffset
  const lineStarts: number[] = [firstLineStart]
  for (let i = firstLineStart; i < effectiveEnd; i += 1) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1)
  }

  let tr = state.tr
  // Insert from last line to first so earlier positions stay stable.
  for (let i = lineStarts.length - 1; i >= 0; i -= 1) {
    const insertPos = blockStart + lineStarts[i]!
    tr = tr.insertText(INDENT_UNIT, insertPos, insertPos)
  }
  const nextFrom = blockStart + fromOffset + INDENT_UNIT.length
  const nextTo = blockStart + toOffset + lineStarts.length * INDENT_UNIT.length
  tr = tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo))
  dispatch(tr.scrollIntoView())
  return true
}

/**
 * ProseMirror command: remove up to two leading spaces (or one leading tab) on each selected line inside a `code_block`.
 * Returns `false` outside a `code_block`.
 */
export const outdentCodeBlock: Command = (state, dispatch) => {
  const ctx = getCodeBlockSelectionContext(state)
  if (ctx === null) return false
  if (dispatch === undefined) return true

  const { blockStart, text, fromOffset, toOffset } = ctx
  const firstLineStart = fromOffset === 0 ? 0 : text.lastIndexOf('\n', fromOffset - 1) + 1
  const effectiveEnd = toOffset > fromOffset && text[toOffset - 1] === '\n' ? toOffset - 1 : toOffset
  const lineStarts: number[] = [firstLineStart]
  for (let i = firstLineStart; i < effectiveEnd; i += 1) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1)
  }

  const removals: Array<{ start: number; count: number }> = []
  for (const start of lineStarts) {
    if (text[start] === '\t') {
      removals.push({ start, count: 1 })
    } else if (text.startsWith(INDENT_UNIT, start)) {
      removals.push({ start, count: 2 })
    } else if (text[start] === ' ') {
      removals.push({ start, count: 1 })
    }
  }
  if (removals.length === 0) return true

  let tr = state.tr
  let removedBeforeFrom = 0
  let removedBeforeTo = 0
  for (const r of removals) {
    if (r.start < fromOffset) {
      removedBeforeFrom += Math.min(r.count, fromOffset - r.start)
    }
    if (r.start < toOffset) {
      removedBeforeTo += Math.min(r.count, toOffset - r.start)
    }
  }
  for (let i = removals.length - 1; i >= 0; i -= 1) {
    const r = removals[i]!
    tr = tr.delete(blockStart + r.start, blockStart + r.start + r.count)
  }
  const nextFrom = Math.max(blockStart, blockStart + fromOffset - removedBeforeFrom)
  const nextTo = Math.max(nextFrom, blockStart + toOffset - removedBeforeTo)
  tr = tr.setSelection(TextSelection.create(tr.doc, nextFrom, nextTo))
  dispatch(tr.scrollIntoView())
  return true
}

/**
 * ProseMirror command: on `Mod-a` inside a `code_block`, select the current code block's content first.
 * Pressing `Mod-a` a second time (when the whole code block is already selected) returns `false`
 * so the default editor command selects the full document.
 */
export const selectAllInCodeBlock: Command = (state, dispatch) => {
  const ctx = getCodeBlockSelectionContext(state)
  if (ctx === null) return false
  const { blockStart, blockEnd } = ctx
  if (state.selection.from === blockStart && state.selection.to === blockEnd) {
    return false
  }
  if (dispatch !== undefined) {
    dispatch(state.tr.setSelection(TextSelection.create(state.doc, blockStart, blockEnd)))
  }
  return true
}

/**
 * Build the ProseMirror keymap plugin for WYSIWYG code-block editing ergonomics (`Tab`, `Shift-Tab`, `Mod-a`).
 * @returns a ProseMirror keymap `Plugin`.
 */
export function createCodeBlockKeymapPlugin(): Plugin {
  return keymap({
    Tab: indentCodeBlock,
    'Shift-Tab': outdentCodeBlock,
    'Mod-a': selectAllInCodeBlock,
  })
}
