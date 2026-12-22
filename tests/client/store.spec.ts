import { describe, expect, it } from 'vitest'
import { KnowledgeNavigationStore } from '../../src/client/store.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'

const KB_A = 'kb_alpha' as KnowledgeBaseId
const KB_B = 'kb_beta' as KnowledgeBaseId

describe('KnowledgeNavigationStore', () => {
  it('tracks back/forward navigation history and deduplicates consecutive identical targets', () => {
    const nav = new KnowledgeNavigationStore()
    expect(nav.canGoBack()).toBe(false)
    expect(nav.canGoForward()).toBe(false)

    nav.openTarget({ kbId: KB_A, path: 'guide.md' as DocPath, fileKind: 'markdown', line: 10 })
    nav.openTarget({ kbId: KB_A, path: 'guide.md' as DocPath, fileKind: 'markdown', line: 10 })
    expect(nav.getSnapshot().history).toHaveLength(1)

    nav.openTarget({ kbId: KB_A, path: 'report.pdf' as DocPath, fileKind: 'pdf', page: 3 })
    nav.openTarget({ kbId: KB_B, path: 'metrics.csv' as DocPath, fileKind: 'csv', row: 25 })
    expect(nav.getSnapshot().history).toHaveLength(3)
    expect(nav.getSnapshot().activeKbId).toBe(KB_B)
    expect(nav.canGoBack()).toBe(true)
    expect(nav.canGoForward()).toBe(false)

    nav.goBack()
    expect(nav.getSnapshot().activeTarget?.path).toBe('report.pdf')
    expect(nav.getSnapshot().activeKbId).toBe(KB_A)
    expect(nav.canGoForward()).toBe(true)

    nav.goBack()
    expect(nav.getSnapshot().activeTarget?.path).toBe('guide.md')
    expect(nav.canGoBack()).toBe(false)

    nav.goForward()
    expect(nav.getSnapshot().activeTarget?.path).toBe('report.pdf')

    // Opening a new target truncates forward history
    nav.openTarget({ kbId: KB_A, path: 'notes.md' as DocPath, fileKind: 'markdown' })
    expect(nav.canGoForward()).toBe(false)
    expect(nav.getSnapshot().history.map(item => item.path)).toEqual(['guide.md', 'report.pdf', 'notes.md'])
  })

  it('manages editor modes, selection, and one-shot AI prompt handoff', () => {
    const nav = new KnowledgeNavigationStore()
    expect(nav.getSnapshot().editorMode).toBe('wysiwyg')
    expect(nav.getSnapshot().showAiPanel).toBe(false)

    nav.setEditorMode('mirror')
    expect(nav.getSnapshot().editorMode).toBe('mirror')
    nav.toggleOutline()
    expect(nav.getSnapshot().showOutline).toBe(true)

    nav.toggleAiPanel()
    expect(nav.getSnapshot().showAiPanel).toBe(true)
    nav.toggleAiPanel(false)
    expect(nav.getSnapshot().showAiPanel).toBe(false)

    nav.setSelection({ startLine: 2, endLine: 4, text: 'hello world' })
    expect(nav.getSnapshot().selection?.text).toBe('hello world')

    // Requesting an AI prompt re-opens the AI panel and queues the prompt once
    nav.requestAiPrompt('Summarize report.pdf into a Markdown note.')
    expect(nav.getSnapshot().showAiPanel).toBe(true)
    expect(nav.consumePendingAiPrompt()).toBe('Summarize report.pdf into a Markdown note.')
    expect(nav.consumePendingAiPrompt()).toBeNull()
  })

  it('updates or clears active target and history when files or folders are renamed or deleted', () => {
    const nav = new KnowledgeNavigationStore()
    nav.openTarget({ kbId: KB_A, path: 'docs/a.md' as DocPath, fileKind: 'markdown' })
    nav.openTarget({ kbId: KB_A, path: 'docs/sub/b.md' as DocPath, fileKind: 'markdown' })

    nav.renamePath(KB_A, 'docs' as DocPath, 'guides' as DocPath)
    expect(nav.getSnapshot().activeTarget?.path).toBe('guides/sub/b.md')
    expect(nav.getSnapshot().history.map(item => item.path)).toEqual(['guides/a.md', 'guides/sub/b.md'])

    nav.clearDeletedPath(KB_A, 'guides/sub' as DocPath)
    expect(nav.getSnapshot().activeTarget).toBeNull()
    expect(nav.getSnapshot().history.map(item => item.path)).toEqual(['guides/a.md'])
  })

  it('keeps active document open when selecting another KB in the multi-KB tree and clears state on KB removal', () => {
    const nav = new KnowledgeNavigationStore()
    nav.openTarget({ kbId: KB_A, path: 'notes.md' as DocPath, fileKind: 'markdown' })
    nav.selectKb(KB_B)
    expect(nav.getSnapshot().activeKbId).toBe(KB_B)
    expect(nav.getSnapshot().activeTarget?.kbId).toBe(KB_A)
    expect(nav.getSnapshot().activeTarget?.path).toBe('notes.md')

    nav.clearRemovedKb(KB_A)
    expect(nav.getSnapshot().activeTarget).toBeNull()
    expect(nav.getSnapshot().history).toEqual([])
    expect(nav.getSnapshot().activeKbId).toBe(KB_B)
  })
})
