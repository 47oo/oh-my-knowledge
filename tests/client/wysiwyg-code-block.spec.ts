import { describe, expect, it, vi } from 'vitest'
import { Schema, type Node as ProseNode } from '@milkdown/kit/prose/model'
import { EditorState, TextSelection } from '@milkdown/kit/prose/state'
import type { CodeHighlighter, HighlightSpan } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  buildCodeBlockDecorations,
  collectCodeBlockLanguages,
  createCodeHighlightPlugin,
  getSpecialFenceKind,
  indentCodeBlock,
  isDiffFence,
  normalizeCodeLanguage,
  OMK_CODE_HIGHLIGHT_KEY,
  outdentCodeBlock,
  selectAllInCodeBlock,
  type CodeBlockHighlightCacheEntry,
} from '../../src/client/workspace/wysiwyg-code-block.ts'

const testSchema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    code_block: {
      group: 'block',
      content: 'text*',
      code: true,
      marks: '',
      attrs: { language: { default: '' } },
    },
    text: { group: 'inline' },
  },
})

function makeDoc(...blocks: Array<{ type: 'paragraph'; text: string } | { type: 'code_block'; language?: string; text: string }>): ProseNode {
  const children = blocks.map((block) => {
    if (block.type === 'paragraph') {
      return testSchema.nodes.paragraph!.create(null, block.text === '' ? undefined : testSchema.text(block.text))
    }
    return testSchema.nodes.code_block!.create(
      { language: block.language ?? '' },
      block.text === '' ? undefined : testSchema.text(block.text),
    )
  })
  return testSchema.nodes.doc!.create(null, children)
}

function makeStateInCode(code: string, fromOffset: number, toOffset = fromOffset, language = 'ts'): EditorState {
  const doc = makeDoc(
    { type: 'paragraph', text: 'Intro' },
    { type: 'code_block', language, text: code },
  )
  // paragraph "Intro" occupies [0..7): nodeStart=0, content=1..6, nodeEnd=7; code_block starts at 7, content at 8.
  const codeContentStart = 8
  const base = EditorState.create({ doc })
  return base.apply(
    base.tr.setSelection(TextSelection.create(base.doc, codeContentStart + fromOffset, codeContentStart + toOffset)),
  )
}

function runCommand(state: EditorState, cmd: typeof indentCodeBlock): { handled: boolean; state: EditorState } {
  let nextState = state
  const handled = cmd(state, (tr) => {
    nextState = state.apply(tr)
  })
  return { handled, state: nextState }
}

describe('wysiwyg-code-block helpers', () => {
  it('classifies special fences, diff fences, and normalizes languages', () => {
    expect(normalizeCodeLanguage('  TypeScript ')).toBe('typescript')
    expect(normalizeCodeLanguage(undefined)).toBe('')

    expect(getSpecialFenceKind('mermaid')).toBe('mermaid')
    expect(getSpecialFenceKind('  MERMAID  ')).toBe('mermaid')
    expect(getSpecialFenceKind('math')).toBe('math')
    expect(getSpecialFenceKind('latex')).toBe('math')
    expect(getSpecialFenceKind('TeX')).toBe('math')
    expect(getSpecialFenceKind('typescript')).toBeNull()
    expect(getSpecialFenceKind('')).toBeNull()

    expect(isDiffFence('diff')).toBe(true)
    expect(isDiffFence('PATCH')).toBe(true)
    expect(isDiffFence('ts')).toBe(false)
  })

  it('collects sorted unique non-empty languages across code blocks', () => {
    const doc = makeDoc(
      { type: 'code_block', language: 'Python', text: 'x = 1' },
      { type: 'paragraph', text: 'between' },
      { type: 'code_block', language: '', text: 'plain' },
      { type: 'code_block', language: 'bash', text: 'echo hi' },
      { type: 'code_block', language: 'python', text: 'y = 2' },
    )
    expect(collectCodeBlockLanguages(doc)).toEqual(['bash', 'python'])
  })

  it('maps Shiki HighlightSpan lines to exact ProseMirror inline decoration ranges and caches by node', () => {
    const doc = makeDoc({
      type: 'code_block',
      language: 'ts',
      text: 'const x = 1\n\nreturn x\n',
    })
    const calls: string[] = []
    const tsHighlighter: CodeHighlighter = (code) => {
      calls.push(code)
      // Simulate DSH highlightLines dropping trailing empty line after final '\n'
      const lines: HighlightSpan[][] = [
        [
          { text: 'const', style: { color: 'var(--shiki-token-keyword)' } },
          { text: ' x = ', style: { color: 'var(--shiki-foreground)' } },
          { text: '1', style: { color: 'var(--shiki-token-constant)' } },
        ],
        [],
        [
          { text: 'return', style: { color: 'var(--shiki-token-keyword)', fontStyle: 'italic' } },
          { text: ' x', style: { color: 'var(--shiki-foreground)' } },
        ],
      ]
      return lines
    }

    const cache = new WeakMap<ProseNode, CodeBlockHighlightCacheEntry>()
    const decos1 = buildCodeBlockDecorations(doc, lang => (lang === 'ts' ? tsHighlighter : undefined), cache)
    const found = decos1.find()
    expect(found).toHaveLength(5)
    // code_block starts at pos 0, content starts at pos 1:
    // "const" => [1, 6), " x = " => [6, 11), "1" => [11, 12), "\n" at 12, "\n" at 13, "return" => [14, 20), " x" => [20, 22)
    expect(found.map(d => [d.from, d.to])).toEqual([
      [1, 6],
      [6, 11],
      [11, 12],
      [14, 20],
      [20, 22],
    ])
    expect(calls).toHaveLength(1)

    // Second build with identical doc & highlighter hits WeakMap cache without re-tokenizing
    buildCodeBlockDecorations(doc, lang => (lang === 'ts' ? tsHighlighter : undefined), cache)
    expect(calls).toHaveLength(1)

    // Replacing highlighter reference (as happens when a lazy Shiki grammar loads) invalidates cache
    const reloadedHighlighter: CodeHighlighter = code => tsHighlighter(code)
    buildCodeBlockDecorations(doc, lang => (lang === 'ts' ? reloadedHighlighter : undefined), cache)
    expect(calls).toHaveLength(2)
  })

  it('adds diff row decorations for diff/patch fences even when no Shiki grammar is ready', () => {
    const doc = makeDoc({
      type: 'code_block',
      language: 'diff',
      text: '--- a.ts\n+++ b.ts\n@@ -1 +1 @@\n-old\n+new\n context',
    })
    const cache = new WeakMap<ProseNode, CodeBlockHighlightCacheEntry>()
    const decos = buildCodeBlockDecorations(doc, () => undefined, cache, {
      add: 'diff-add',
      del: 'diff-del',
      hunk: 'diff-hunk',
      meta: 'diff-meta',
    })
    // 5 styled lines (---, +++, @@, -old, +new); plain context line has no extra decoration
    expect(decos.find()).toHaveLength(5)
  })

  it('plugin notifies language changes and refreshes decorations on OMK_CODE_HIGHLIGHT_KEY meta', () => {
    let activeHighlighter: CodeHighlighter | undefined
    const observedLanguages: Array<readonly string[]> = []

    const plugin = createCodeHighlightPlugin({
      getHighlighter: lang => (lang === 'python' ? activeHighlighter : undefined),
      onLanguagesChange: langs => observedLanguages.push(langs),
    })

    const doc = makeDoc({ type: 'code_block', language: 'python', text: 'def f(): pass' })
    let state = EditorState.create({ doc, plugins: [plugin] })

    expect(observedLanguages).toEqual([['python']])
    expect(OMK_CODE_HIGHLIGHT_KEY.getState(state)?.find()).toHaveLength(0)

    // Lazy grammar finishes loading -> dispatch refresh meta
    activeHighlighter = () => [[{ text: 'def', style: { color: 'var(--shiki-token-keyword)' } }]]
    state = state.apply(state.tr.setMeta(OMK_CODE_HIGHLIGHT_KEY, { refresh: true }))
    const decos = OMK_CODE_HIGHLIGHT_KEY.getState(state)?.find() ?? []
    expect(decos).toHaveLength(1)
    expect([decos[0]!.from, decos[0]!.to]).toEqual([1, 4])
  })

  it('indents single cursor and multi-line selections on Tab inside code_block', () => {
    const single = makeStateInCode('hello', 0)
    const afterSingle = runCommand(single, indentCodeBlock)
    expect(afterSingle.handled).toBe(true)
    expect(afterSingle.state.doc.child(1).textContent).toBe('  hello')

    const multi = makeStateInCode('line1\nline2\nline3', 2, 11)
    const afterMulti = runCommand(multi, indentCodeBlock)
    expect(afterMulti.handled).toBe(true)
    expect(afterMulti.state.doc.child(1).textContent).toBe('  line1\n  line2\nline3')

    // Leading newline at offset 0 edge case
    const leadingNewline = makeStateInCode('\nabc', 0, 4)
    const afterLeading = runCommand(leadingNewline, indentCodeBlock)
    expect(afterLeading.handled).toBe(true)
    expect(afterLeading.state.doc.child(1).textContent).toBe('  \n  abc')
  })

  it('outdents spaces and tabs on Shift-Tab inside code_block', () => {
    const indented = makeStateInCode('  line1\n\tline2\n line3', 2, 20)
    const afterOutdent = runCommand(indented, outdentCodeBlock)
    expect(afterOutdent.handled).toBe(true)
    expect(afterOutdent.state.doc.child(1).textContent).toBe('line1\nline2\nline3')
  })

  it('selects only current code_block on first Mod-a, then delegates on second Mod-a', () => {
    const initial = makeStateInCode('alpha\nbeta', 3)
    const first = runCommand(initial, selectAllInCodeBlock)
    expect(first.handled).toBe(true)
    expect(first.state.selection.from).toBe(8)
    expect(first.state.selection.to).toBe(18)

    const second = runCommand(first.state, selectAllInCodeBlock)
    expect(second.handled).toBe(false)
  })

  it('leaves Tab, Shift-Tab, and Mod-a untouched outside code_block', () => {
    const doc = makeDoc({ type: 'paragraph', text: 'Outside paragraph' })
    const state = EditorState.create({ doc })
    const dispatch = vi.fn()
    expect(indentCodeBlock(state, dispatch)).toBe(false)
    expect(outdentCodeBlock(state, dispatch)).toBe(false)
    expect(selectAllInCodeBlock(state, dispatch)).toBe(false)
    expect(dispatch).not.toHaveBeenCalled()
  })
})
