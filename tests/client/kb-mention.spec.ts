import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  ReferenceChip: (props: { appearance: string; label: string; title: string; onActivate?: () => void }) =>
    createElement('span', {
      'data-ref-chip': props.appearance,
      'data-interactive': props.onActivate !== undefined ? 'true' : 'false',
      title: props.title,
    }, props.label),
}))

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  createKbMentionSource,
  KB_MENTION_SOURCE_NAME,
} from '../../src/client/chat/kb-mention-source.ts'
import { KbMentionChip, kbMentionUserTextRule } from '../../src/client/chat/KbMentionChip.tsx'
import { KnowledgeNavigationStore } from '../../src/client/store.ts'
import { formatKbMention, parseKbMention } from '../../src/shared/mention.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, TreeNode } from '../../src/shared/types.ts'
import { bindZh } from './test-helpers.ts'

const SESSION_ID = 'sess_1' as SessionId
const KB_1: KnowledgeBaseSummary = {
  id: 'kb_1' as KnowledgeBaseId,
  name: 'docs',
  description: '产品库',
  tags: ['产品'],
  rootPath: '/work/product/docs',
  kind: 'mounted',
  assetsDir: 'assets',
  createdAt: 1,
  updatedAt: 2,
  available: true,
  markdownCount: 3,
  sourceCount: 1,
}

const KB_2: KnowledgeBaseSummary = {
  id: 'kb_2' as KnowledgeBaseId,
  name: 'docs',
  description: '研发库',
  tags: ['研发'],
  rootPath: '/work/eng/docs',
  kind: 'mounted',
  assetsDir: 'assets',
  createdAt: 1,
  updatedAt: 3,
  available: true,
  markdownCount: 2,
  sourceCount: 0,
}

const KB_OFFLINE: KnowledgeBaseSummary = {
  id: 'kb_offline' as KnowledgeBaseId,
  name: 'offline',
  description: '',
  tags: [],
  rootPath: '/missing/offline',
  kind: 'mounted',
  assetsDir: 'assets',
  createdAt: 1,
  updatedAt: 4,
  available: false,
  markdownCount: 0,
  sourceCount: 0,
}

const TREE_1: readonly TreeNode[] = [
  {
    kind: 'folder',
    name: 'guides',
    path: 'guides' as DocPath,
    children: [
      {
        kind: 'folder',
        name: 'api',
        path: 'guides/api' as DocPath,
        children: [
          { kind: 'file', name: 'auth.md', path: 'guides/api/auth.md' as DocPath, fileKind: 'markdown', readOnly: false, mtimeMs: 1, size: 10 },
        ],
      },
      { kind: 'file', name: 'spec.pdf', path: 'guides/spec.pdf' as DocPath, fileKind: 'pdf', readOnly: true, mtimeMs: 1, size: 20 },
    ],
  },
  { kind: 'file', name: 'README.md', path: 'README.md' as DocPath, fileKind: 'markdown', readOnly: false, mtimeMs: 1, size: 10 },
]

const TREE_2: readonly TreeNode[] = [
  { kind: 'file', name: 'architecture.md', path: 'architecture.md' as DocPath, fileKind: 'markdown', readOnly: false, mtimeMs: 1, size: 10 },
  {
    kind: 'folder',
    name: 'rfc',
    path: 'rfc' as DocPath,
    children: [
      { kind: 'file', name: 'auth-v2.md', path: 'rfc/auth-v2.md' as DocPath, fileKind: 'markdown', readOnly: false, mtimeMs: 1, size: 10 },
    ],
  },
]

const DUMMY_SPAN = { start: 0, end: 1, draftRev: 1 }

describe('Knowledge Base @ mention trigger source, userText chips, and folder reveal', () => {
  it('returns empty candidates with zero RPCs when no KBs are attached to the session', async () => {
    const listKnowledgeBases = vi.fn(async () => [KB_1])
    const getTree = vi.fn(async () => TREE_1)
    const source = createKbMentionSource({
      getSessionKbIds: () => [],
      listKnowledgeBases,
      getTree,
      openFile: vi.fn(),
      openFolder: vi.fn(),
      t: bindZh as never,
    })

    expect(source.order).toBe(-10)
    const items = await source.candidates(
      { sessionId: SESSION_ID },
      { query: '', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(items).toEqual([])
    expect(listKnowledgeBases).not.toHaveBeenCalled()
    expect(getTree).not.toHaveBeenCalled()
  })

  it('lists root folders before files grouped by disambiguated KB names and skips offline KBs', async () => {
    const trees = new Map<KnowledgeBaseId, readonly TreeNode[]>([
      [KB_1.id, TREE_1],
      [KB_2.id, TREE_2],
    ])
    const source = createKbMentionSource({
      getSessionKbIds: () => [KB_1.id, KB_OFFLINE.id, KB_2.id],
      listKnowledgeBases: async () => [KB_1, KB_OFFLINE, KB_2],
      getTree: async kbId => trees.get(kbId) ?? [],
      openFile: vi.fn(),
      openFolder: vi.fn(),
      t: bindZh as never,
    })

    const items = await source.candidates(
      { sessionId: SESSION_ID },
      { query: '', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(items.map(i => [i.section, i.name, i.icon, i.drill])).toEqual([
      ['知识库 · docs (product)', 'guides/', 'folder', true],
      ['知识库 · docs (product)', 'README.md', 'file', undefined],
      ['知识库 · docs (eng)', 'rfc/', 'folder', true],
      ['知识库 · docs (eng)', 'architecture.md', 'file', undefined],
    ])
  })

  it('supports multi-term recursive search across attached KBs grouped by KB', async () => {
    const trees = new Map<KnowledgeBaseId, readonly TreeNode[]>([
      [KB_1.id, TREE_1],
      [KB_2.id, TREE_2],
    ])
    const source = createKbMentionSource({
      getSessionKbIds: () => [KB_1.id, KB_2.id],
      listKnowledgeBases: async () => [KB_1, KB_2],
      getTree: async kbId => trees.get(kbId) ?? [],
      openFile: vi.fn(),
      openFolder: vi.fn(),
      t: bindZh as never,
    })

    const items = await source.candidates(
      { sessionId: SESSION_ID },
      { query: 'auth', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(items.map(i => [i.section, i.name, i.description])).toEqual([
      ['知识库 · docs (product)', 'auth.md', 'guides/api'],
      ['知识库 · docs (eng)', 'auth-v2.md', 'rfc'],
    ])

    // Multi-term query filters to matching path across terms
    const multiTerm = await source.candidates(
      { sessionId: SESSION_ID },
      { query: 'guides auth', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    expect(multiTerm.map(i => i.name)).toEqual(['auth.md'])
  })

  it('isolates KB folder drills from workspace folder drills, supports filtering inside drilled folders, and publishes clean crumbs', async () => {
    const openFile = vi.fn()
    const openFolder = vi.fn()
    const source = createKbMentionSource({
      getSessionKbIds: () => [KB_1.id],
      listKnowledgeBases: async () => [KB_1],
      getTree: async () => TREE_1,
      openFile,
      openFolder,
      t: bindZh as never,
    })

    // Drilling a workspace folder from root must yield empty KB candidates and no KB crumbs
    expect(await source.candidates(
      { sessionId: SESSION_ID },
      { query: 'src/', position: 'inline', drilled: true, signal: new AbortController().signal },
    )).toEqual([])
    expect(source.header?.({ sessionId: SESSION_ID }, { query: 'src/', drilled: true })).toBeUndefined()

    const rootItems = await source.candidates(
      { sessionId: SESSION_ID },
      { query: '', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    const guidesRow = rootItems.find(item => item.name === 'guides/')!

    // 1. Settling pick on folder inserts atomic folder reference chip
    const folderPick = source.onPick({
      candidate: guidesRow,
      session: { sessionId: SESSION_ID },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: DUMMY_SPAN,
    })
    expect(folderPick).toEqual({
      insert: {
        source: KB_MENTION_SOURCE_NAME,
        ref: '@[guides/](kb://kb_1/guides/)',
        label: 'guides/',
        appearance: 'folder',
        clipboardText: '@[guides/](kb://kb_1/guides/)',
      },
    })

    // 2. Drill action on folder emits a non-slash kb: token (so ui-reference does not render duplicate Workspace crumbs)
    const drillPick = source.onPick({
      candidate: guidesRow,
      session: { sessionId: SESSION_ID },
      position: 'inline',
      via: 'menu',
      action: 'drill',
      span: DUMMY_SPAN,
    })
    expect(drillPick).toEqual({ text: '@kb:guides›', continue: true })
    expect((drillPick as { text: string }).text).not.toContain('/')

    const crumbs = source.header?.({ sessionId: SESSION_ID }, { query: 'kb:guides›', drilled: true })
    expect(crumbs?.map(c => ({ label: c.label, current: c.current }))).toEqual([
      { label: 'docs', current: undefined },
      { label: 'guides', current: true },
    ])

    const drilledItems = await source.candidates(
      { sessionId: SESSION_ID },
      { query: 'kb:guides›', position: 'inline', drilled: true, signal: new AbortController().signal },
    )
    expect(drilledItems.map(i => [i.name, i.description])).toEqual([
      ['api/', undefined],
      ['spec.pdf', undefined],
    ])

    // Typing filter text after drill narrows within the drilled directory subtree
    const filteredInDrill = await source.candidates(
      { sessionId: SESSION_ID },
      { query: 'kb:guides›auth', position: 'inline', drilled: true, signal: new AbortController().signal },
    )
    expect(filteredInDrill.map(i => [i.name, i.description])).toEqual([
      ['auth.md', 'api'],
    ])

    // Switching to a workspace drill clears the active KB drill and yields neither candidates nor crumbs
    expect(await source.candidates(
      { sessionId: SESSION_ID },
      { query: 'packages/', position: 'inline', drilled: true, signal: new AbortController().signal },
    )).toEqual([])
    expect(source.header?.({ sessionId: SESSION_ID }, { query: 'packages/', drilled: true })).toBeUndefined()

    // 3. Settling pick on nested PDF file inserts canonical kb:// reference
    const pdfRow = drilledItems.find(item => item.name === 'spec.pdf')!
    const pdfPick = source.onPick({
      candidate: pdfRow,
      session: { sessionId: SESSION_ID },
      position: 'inline',
      via: 'menu',
      action: 'pick',
      span: DUMMY_SPAN,
    })
    const expectedPdfMention = formatKbMention({ kbId: KB_1.id, path: 'guides/spec.pdf' as DocPath, kind: 'file' })
    expect(pdfPick).toEqual({
      insert: {
        source: KB_MENTION_SOURCE_NAME,
        ref: expectedPdfMention,
        label: 'spec.pdf',
        appearance: 'file',
        clipboardText: expectedPdfMention,
      },
    })

    // 4. openReference routes file vs folder chips and rejects unrelated refs
    expect(source.openReference?.({ sessionId: SESSION_ID }, { ref: expectedPdfMention, appearance: 'file' })).toBe(true)
    expect(openFile).toHaveBeenCalledWith(KB_1.id, 'guides/spec.pdf')
    expect(source.openReference?.({ sessionId: SESSION_ID }, { ref: '@[guides/](kb://kb_1/guides/)', appearance: 'folder' })).toBe(true)
    expect(openFolder).toHaveBeenCalledWith(KB_1.id, 'guides')
    expect(source.openReference?.({ sessionId: SESSION_ID }, { ref: '@src/index.ts', appearance: 'file' })).toBe(false)

    // 5. codec preserves canonical mention
    expect(source.codec?.clipboardText(expectedPdfMention)).toBe(expectedPdfMention)
    expect(await source.codec?.serialize(expectedPdfMention, new AbortController().signal)).toBe(expectedPdfMention)
  })

  it('renders multi-KB drill breadcrumbs with root, KB root, and directory steps', async () => {
    const trees = new Map<KnowledgeBaseId, readonly TreeNode[]>([
      [KB_1.id, TREE_1],
      [KB_2.id, TREE_2],
    ])
    const source = createKbMentionSource({
      getSessionKbIds: () => [KB_1.id, KB_2.id],
      listKnowledgeBases: async () => [KB_1, KB_2],
      getTree: async kbId => trees.get(kbId) ?? [],
      openFile: vi.fn(),
      openFolder: vi.fn(),
      t: bindZh as never,
    })

    const rootItems = await source.candidates(
      { sessionId: SESSION_ID },
      { query: '', position: 'inline', drilled: false, signal: new AbortController().signal },
    )
    const guidesRow = rootItems.find(item => item.name === 'guides/')!
    const drill = source.onPick({
      candidate: guidesRow,
      session: { sessionId: SESSION_ID },
      position: 'inline',
      via: 'menu',
      action: 'drill',
      span: DUMMY_SPAN,
    }) as { text: string; continue: boolean }
    expect(drill).toEqual({ text: '@"kb:docs (product)›guides›', continue: true })

    const query = drill.text.slice(2)
    const crumbs = source.header?.({ sessionId: SESSION_ID }, { query, quoted: true, drilled: true })
    expect(crumbs?.map(c => ({ label: c.label, current: c.current }))).toEqual([
      { label: '知识库', current: undefined },
      { label: 'docs (product)', current: undefined },
      { label: 'guides', current: true },
    ])

    // Clicking the KB crumb jumps back to that KB's root directory
    const kbCrumbPick = source.onPick({
      candidate: { name: crumbs![1]!.label, value: crumbs![1]!.value },
      session: { sessionId: SESSION_ID },
      position: 'inline',
      via: 'menu',
      action: 'drill',
      span: DUMMY_SPAN,
    })
    expect(kbCrumbPick).toEqual({ text: '@"kb:docs (product)›', continue: true })
  })

  it('matches sent user text with kbMentionUserTextRule, renders KbMentionChip, and consumes/renames folder reveals in store', () => {
    const raw = formatKbMention({ kbId: KB_1.id, path: 'guides/api' as DocPath, kind: 'folder' })
    const match = kbMentionUserTextRule.match(`请检查 ${raw} 下的接口文档`, 0)
    expect(kbMentionUserTextRule.order).toBe(20)
    expect(match).toEqual({
      id: 'oh-my-knowledge',
      start: 4,
      end: 4 + raw.length,
      data: {
        kbId: KB_1.id,
        path: 'guides/api',
        kind: 'folder',
        label: 'api/',
      },
    })
    expect(parseKbMention(raw)?.kind).toBe('folder')

    const html = renderToStaticMarkup(
      createElement(KbMentionChip, {
        node: { id: 'oh-my-knowledge', data: match!.data },
        raw,
        interactive: true,
        sessionId: SESSION_ID,
        openFile: vi.fn(),
        openFolder: vi.fn(),
      } as never),
    )
    expect(html).toContain('data-ref-chip="folder"')
    expect(html).toContain('data-interactive="true"')
    expect(html).toContain('api/')

    const nav = new KnowledgeNavigationStore()
    nav.revealFolder(KB_1.id, 'guides/api' as DocPath)
    expect(nav.getSnapshot().activeKbId).toBe(KB_1.id)
    expect(nav.getSnapshot().pendingRevealFolder).toEqual({ kbId: KB_1.id, path: 'guides/api', seq: 1 })

    // Renaming an ancestor folder rewrites pendingRevealFolder
    nav.renamePath(KB_1.id, 'guides' as DocPath, 'docs-guides' as DocPath)
    expect(nav.getSnapshot().pendingRevealFolder).toEqual({ kbId: KB_1.id, path: 'docs-guides/api', seq: 1 })

    // Consuming clears pendingRevealFolder so panel switches do not re-expand it
    expect(nav.consumePendingRevealFolder()).toEqual({ kbId: KB_1.id, path: 'docs-guides/api', seq: 1 })
    expect(nav.getSnapshot().pendingRevealFolder).toBeNull()
    expect(nav.consumePendingRevealFolder()).toBeNull()

    // Deleting clears pendingRevealFolder
    nav.revealFolder(KB_1.id, 'guides/api' as DocPath)
    nav.clearDeletedPath(KB_1.id, 'guides' as DocPath)
    expect(nav.getSnapshot().pendingRevealFolder).toBeNull()
  })
})
