import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('button', props, props.children),
  FileTypeIcon: (props: { kind?: string; path?: string }) => createElement('span', { 'data-icon': props.kind ?? props.path ?? '' }),
  Input: (props: Record<string, unknown>) => createElement('input', props),
  MenuSurface: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('div', props, props.children),
  Modal: (props: { open?: boolean; title?: string; children?: ReactNode }) =>
    props.open ? createElement('dialog', { open: true, 'data-title': props.title }, props.children) : null,
}))

import type { KnowledgeClientApi } from '../../src/client/api.ts'
import { zh } from '../../src/client/locales.ts'
import {
  resolveCreateFolderInput,
  resolveCreateNoteInput,
  SidebarTree,
} from '../../src/client/workspace/SidebarTree.tsx'
import {
  buildTreeContextMenuItems,
  clampContextMenuPosition,
  collectMoveFolderOptions,
  composeMovedPath,
  countFolderDescendants,
  executeGuardedEntryMove,
  filterMoveFolderOptions,
  parentDirectoryOf,
  parseTreeDragPayload,
  pruneExpandedFoldersOnDelete,
  resolveEffectiveMoveTarget,
  rewriteExpandedFoldersOnMove,
  serializeTreeDragPayload,
  siblingDirPrefix,
  validateMoveDestination,
} from '../../src/client/workspace/tree-actions.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, TreeNode } from '../../src/shared/types.ts'
import { bindZh } from './test-helpers.ts'

const KB_1: KnowledgeBaseSummary = {
  id: 'kb_1' as KnowledgeBaseId,
  name: 'docs',
  description: '产品文档库',
  tags: ['产品', '2026', '核心'],
  rootPath: '/work/product/docs',
  kind: 'mounted',
  assetsDir: 'assets',
  createdAt: 1,
  updatedAt: 2,
  available: true,
  markdownCount: 2,
  sourceCount: 0,
}

const KB_2: KnowledgeBaseSummary = {
  id: 'kb_2' as KnowledgeBaseId,
  name: 'docs',
  description: '研发规范库',
  tags: ['研发'],
  rootPath: '/work/eng/docs',
  kind: 'mounted',
  assetsDir: 'assets',
  createdAt: 1,
  updatedAt: 3,
  available: true,
  markdownCount: 1,
  sourceCount: 0,
}

describe('SidebarTree multi-KB top-level tree & review regressions', () => {
  const stubApi = {} as KnowledgeClientApi

  it('renders all KBs collapsed at top level with inline tags, overflow count, and keyboard/ARIA treeitem attributes', () => {
    const html = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1, KB_2],
        activeKbId: KB_1.id,
        activeTargetKbId: null,
        activePath: null,
        treesByKb: {},
        treeErrorsByKb: {},
        loadingKbIds: new Set(),
        expandedKbs: new Set(),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )

    expect(html).not.toContain('<select')
    expect(html).toContain('role="tree"')
    expect(html).toContain('role="treeitem"')
    expect(html).toContain('tabindex="0"')
    expect(html).toContain('aria-expanded="false"')
    expect(html).toContain('产品')
    expect(html).toContain('2026')
    expect(html).toContain('+1')
    expect(html).toContain('研发')
    expect(html).toContain('data-omk-refresh-all=""')
    expect(html).toContain(`data-omk-refresh-kb="${KB_1.id}"`)
    expect(html).toContain(`data-omk-refresh-kb="${KB_2.id}"`)
  })

  it('shows refresh buttons for unavailable KBs, disables controls while refreshing, and displays synced notice', () => {
    const unavailableKb: KnowledgeBaseSummary = { ...KB_2, available: false }
    const refreshingHtml = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1, unavailableKb],
        activeKbId: KB_1.id,
        activeTargetKbId: null,
        activePath: null,
        treesByKb: {},
        treeErrorsByKb: {},
        loadingKbIds: new Set(),
        refreshingAll: true,
        refreshingKbIds: new Set([unavailableKb.id]),
        syncedNotice: false,
        expandedKbs: new Set(),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onRefreshAll: vi.fn(async () => {}),
        onRefreshKb: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )
    expect(refreshingHtml).toContain(`data-omk-refresh-kb="${unavailableKb.id}"`)
    expect(refreshingHtml).toContain(`aria-label="${zh.refreshing}"`)

    const syncedHtml = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1],
        activeKbId: KB_1.id,
        activeTargetKbId: null,
        activePath: null,
        treesByKb: {},
        treeErrorsByKb: {},
        loadingKbIds: new Set(),
        refreshingAll: false,
        syncedNotice: true,
        expandedKbs: new Set(),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onRefreshAll: vi.fn(async () => {}),
        onRefreshKb: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )
    expect(syncedHtml).toContain(zh.refreshed)
  })

  it('distinguishes a failed tree load (in-place alert + retry) from a genuinely empty knowledge base', () => {
    const errorHtml = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1],
        activeKbId: KB_1.id,
        activeTargetKbId: null,
        activePath: null,
        treesByKb: {},
        treeErrorsByKb: { [KB_1.id]: 'RPC timeout' },
        loadingKbIds: new Set(),
        expandedKbs: new Set([KB_1.id]),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )
    expect(errorHtml).toContain('加载目录失败：RPC timeout')
    expect(errorHtml).toContain(zh.retry)
    expect(errorHtml).not.toContain(zh.emptyTree)

    const emptyHtml = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1],
        activeKbId: KB_1.id,
        activeTargetKbId: null,
        activePath: null,
        treesByKb: { [KB_1.id]: [] },
        treeErrorsByKb: {},
        loadingKbIds: new Set(),
        expandedKbs: new Set([KB_1.id]),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )
    expect(emptyHtml).toContain(zh.emptyTree)
    expect(emptyHtml).not.toContain('加载目录失败')
  })

  it('supports simultaneously expanded KBs and scopes active file selection to the owning KB', () => {
    const readmeNode: TreeNode = {
      kind: 'file',
      name: 'README.md',
      path: 'README.md' as DocPath,
      fileKind: 'markdown',
      readOnly: false,
      size: 12,
      mtimeMs: 1,
    }
    const html = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1, KB_2],
        activeKbId: KB_1.id,
        activeTargetKbId: KB_2.id,
        activePath: 'README.md' as DocPath,
        treesByKb: {
          [KB_1.id]: [readmeNode],
          [KB_2.id]: [readmeNode],
        },
        treeErrorsByKb: {},
        loadingKbIds: new Set(),
        expandedKbs: new Set([KB_1.id, KB_2.id]),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )

    // Both KB roots + only KB_2's README.md have aria-selected="true" (KB_1 root + KB_2 file = 2)
    const selectedMatches = html.match(/aria-selected="true"/g) ?? []
    expect(selectedMatches).toHaveLength(2)
  })

  it('normalizes Windows backslashes and rejects empty, hidden, or unchanged dirPrefix in create-note / create-folder inputs', () => {
    expect(resolveCreateNoteInput('')).toBeNull()
    expect(resolveCreateNoteInput('第一阶段 架构设计/')).toBeNull()
    expect(resolveCreateNoteInput('第一阶段 架构设计\\')).toBeNull()
    expect(resolveCreateNoteInput('第一阶段 架构设计/.md')).toBeNull()
    expect(resolveCreateNoteInput('第一阶段 架构设计/.hidden.md')).toBeNull()
    expect(resolveCreateNoteInput('.hidden/概述')).toBeNull()
    expect(resolveCreateNoteInput('第一阶段 架构设计\\第一章 概述')).toEqual({
      targetPath: '第一阶段 架构设计/第一章 概述.md',
      titleStem: '第一章 概述',
    })

    expect(resolveCreateFolderInput('', '')).toBeNull()
    expect(resolveCreateFolderInput('   /  ', '')).toBeNull()
    expect(resolveCreateFolderInput('.drafts', '')).toBeNull()
    expect(resolveCreateFolderInput('第一阶段 架构设计/.drafts', '第一阶段 架构设计/')).toBeNull()
    expect(resolveCreateFolderInput('第一阶段 架构设计/', '第一阶段 架构设计/')).toBeNull()
    expect(resolveCreateFolderInput('第一阶段 架构设计\\', '第一阶段 架构设计/')).toBeNull()
    expect(resolveCreateFolderInput('第一阶段 架构设计/', '')).toBe('第一阶段 架构设计')
    expect(resolveCreateFolderInput('第一阶段 架构设计\\子目录\\', '第一阶段 架构设计/')).toBe('第一阶段 架构设计/子目录')
  })

  it('builds complete context menus for KB roots, folders, and files', () => {
    const kbItems = buildTreeContextMenuItems({ kind: 'kb', kb: KB_1 }, bindZh as never)
    expect(kbItems.filter(i => i.type === 'item').map(i => i.id)).toEqual([
      'new-note',
      'new-folder',
      'upload-source',
      'refresh-kb',
      'edit-kb',
      'remove-kb',
    ])

    const unavailableKbItems = buildTreeContextMenuItems(
      { kind: 'kb', kb: { ...KB_1, available: false } },
      bindZh as never,
    )
    expect(unavailableKbItems.filter(i => i.type === 'item').map(i => i.id)).toEqual([
      'refresh-kb',
      'edit-kb',
      'remove-kb',
    ])

    const folderItems = buildTreeContextMenuItems(
      { kind: 'folder', kbId: KB_1.id, kbName: KB_1.name, path: 'guides' as DocPath },
      bindZh as never,
    )
    expect(folderItems.filter(i => i.type === 'item').map(i => i.id)).toEqual([
      'new-note',
      'new-folder',
      'upload-source',
      'rename',
      'move',
      'delete',
    ])

    const fileItems = buildTreeContextMenuItems(
      { kind: 'file', kbId: KB_1.id, kbName: KB_1.name, path: 'guides/intro.md' as DocPath },
      bindZh as never,
    )
    expect(fileItems.filter(i => i.type === 'item').map(i => i.id)).toEqual([
      'new-note',
      'new-folder',
      'rename',
      'move',
      'delete',
    ])
  })

  it('validates same-KB move destinations, collects/filters folder options, and guards against cycles', () => {
    expect(parentDirectoryOf('intro.md' as DocPath)).toBe('')
    expect(parentDirectoryOf('a/b/intro.md' as DocPath)).toBe('a/b')
    expect(siblingDirPrefix('intro.md' as DocPath)).toBe('')
    expect(siblingDirPrefix('a/b/intro.md' as DocPath)).toBe('a/b/')
    expect(composeMovedPath('a/b/intro.md' as DocPath, '')).toBe('intro.md')
    expect(composeMovedPath('a/b/intro.md' as DocPath, 'archive')).toBe('archive/intro.md')

    const folderSource = { kbId: KB_1.id, path: 'guides' as DocPath, isFolder: true }
    expect(validateMoveDestination(folderSource, { kbId: KB_2.id, dirPath: '' })).toEqual({
      valid: false,
      reason: 'different-kb',
    })
    expect(validateMoveDestination(folderSource, { kbId: KB_1.id, dirPath: '' })).toEqual({
      valid: false,
      reason: 'same-directory',
    })
    expect(validateMoveDestination(folderSource, { kbId: KB_1.id, dirPath: 'guides' })).toEqual({
      valid: false,
      reason: 'into-self',
    })
    expect(validateMoveDestination(folderSource, { kbId: KB_1.id, dirPath: 'guides/deep' })).toEqual({
      valid: false,
      reason: 'into-self',
    })
    expect(validateMoveDestination(folderSource, { kbId: KB_1.id, dirPath: 'guides-2' })).toEqual({
      valid: true,
      destinationPath: 'guides-2/guides',
    })

    const tree: TreeNode[] = [
      {
        kind: 'folder',
        name: 'guides',
        path: 'guides' as DocPath,
        children: [
          {
            kind: 'folder',
            name: 'deep',
            path: 'guides/deep' as DocPath,
            children: [
              { kind: 'file', name: 'a.md', path: 'guides/deep/a.md' as DocPath, fileKind: 'markdown', readOnly: false, size: 1, mtimeMs: 1 },
            ],
          },
          { kind: 'file', name: 'b.pdf', path: 'guides/b.pdf' as DocPath, fileKind: 'pdf', readOnly: true, size: 2, mtimeMs: 1 },
        ],
      },
      {
        kind: 'folder',
        name: 'archive',
        path: 'archive' as DocPath,
        children: [],
      },
    ]

    const options = collectMoveFolderOptions(tree, folderSource)
    expect(options).toEqual([
      { dirPath: '', name: '', depth: 0, disabled: true, disabledReason: 'same-directory' },
      { dirPath: 'guides', name: 'guides', depth: 1, disabled: true, disabledReason: 'into-self' },
      { dirPath: 'guides/deep', name: 'deep', depth: 2, disabled: true, disabledReason: 'into-self' },
      { dirPath: 'archive', name: 'archive', depth: 1, disabled: false, disabledReason: undefined },
    ])

    expect(filterMoveFolderOptions(options, 'arch', '根目录（docs）').map(o => o.dirPath)).toEqual(['archive'])
    expect(filterMoveFolderOptions(options, '根目录', '根目录（docs）').map(o => o.dirPath)).toEqual([''])

    // Filtering out the previously selected destination falls back to the first enabled match, or null when none match.
    const fileOptions = collectMoveFolderOptions(tree, { kbId: KB_1.id, path: 'guides/b.pdf' as DocPath, isFolder: false })
    expect(resolveEffectiveMoveTarget(fileOptions, '')).toBe('')
    expect(resolveEffectiveMoveTarget(filterMoveFolderOptions(fileOptions, 'arch', '根目录（docs）'), '')).toBe('archive')
    expect(resolveEffectiveMoveTarget(filterMoveFolderOptions(fileOptions, 'deep', '根目录（docs）'), '')).toBe('guides/deep')
    expect(resolveEffectiveMoveTarget(filterMoveFolderOptions(fileOptions, 'zzz-no-match', '根目录（docs）'), '')).toBeNull()

    expect(countFolderDescendants(tree, 'guides' as DocPath)).toEqual({ files: 2, folders: 1 })
    expect(countFolderDescendants(tree, 'archive' as DocPath)).toEqual({ files: 0, folders: 0 })
    expect(countFolderDescendants(tree, 'missing' as DocPath)).toBeNull()
  })

  it('aborts guarded moves when pre-move flush returns false and executes cleanly when it succeeds', async () => {
    const moveEntry = vi.fn(async (_kbId: KnowledgeBaseId, fromPath: string, toPath: string) => ({
      fromPath: fromPath as DocPath,
      toPath: toPath as DocPath,
    }))
    const onRenamed = vi.fn()
    const refreshTree = vi.fn(async () => {})

    const aborted = await executeGuardedEntryMove({
      kbId: KB_1.id,
      fromPath: 'guides/intro.md' as DocPath,
      toPath: 'archive/intro.md',
      beforeMove: async () => false,
      moveEntry,
      onRenamed,
      refreshTree,
    })
    expect(aborted).toEqual({ status: 'aborted' })
    expect(moveEntry).not.toHaveBeenCalled()
    expect(onRenamed).not.toHaveBeenCalled()
    expect(refreshTree).not.toHaveBeenCalled()

    const order: string[] = []
    const moved = await executeGuardedEntryMove({
      kbId: KB_1.id,
      fromPath: 'guides/intro.md' as DocPath,
      toPath: 'archive/intro.md',
      beforeMove: async () => {
        order.push('beforeMove')
        return true
      },
      moveEntry: async (kbId, fromPath, toPath) => {
        order.push('moveEntry')
        return moveEntry(kbId, fromPath, toPath)
      },
      onRenamed: (kbId, fromPath, toPath) => {
        order.push('onRenamed')
        onRenamed(kbId, fromPath, toPath)
      },
      refreshTree: async () => {
        order.push('refreshTree')
        await refreshTree()
      },
    })
    expect(moved).toEqual({
      status: 'moved',
      fromPath: 'guides/intro.md',
      toPath: 'archive/intro.md',
    })
    expect(order).toEqual(['beforeMove', 'moveEntry', 'onRenamed', 'refreshTree'])
  })

  it('clamps context menu coordinates, serializes drag payloads, and updates expanded folders on move/delete', () => {
    expect(clampContextMenuPosition({ x: 100, y: 120 }, { width: 180, height: 200 }, { width: 1280, height: 800 })).toEqual({
      left: 100,
      top: 120,
    })
    expect(clampContextMenuPosition({ x: 1250, y: 780 }, { width: 180, height: 200 }, { width: 1280, height: 800 })).toEqual({
      left: 1070,
      top: 580,
    })

    const dragPayload = { kbId: KB_1.id, path: 'guides/intro.md' as DocPath, isFolder: false }
    expect(parseTreeDragPayload(serializeTreeDragPayload(dragPayload))).toEqual(dragPayload)
    expect(parseTreeDragPayload('')).toBeNull()
    expect(parseTreeDragPayload('{bad')).toBeNull()
    expect(parseTreeDragPayload('{"kbId":"kb_1"}')).toBeNull()

    const expanded = new Set([
      `${KB_1.id}:guides`,
      `${KB_1.id}:guides/sub`,
      `${KB_1.id}:guides-2`,
      `${KB_2.id}:guides`,
    ])
    const moved = rewriteExpandedFoldersOnMove(expanded, KB_1.id, 'guides' as DocPath, 'archive/2026/guides' as DocPath)
    expect([...moved].sort()).toEqual([
      `${KB_1.id}:archive`,
      `${KB_1.id}:archive/2026`,
      `${KB_1.id}:archive/2026/guides`,
      `${KB_1.id}:archive/2026/guides/sub`,
      `${KB_1.id}:guides-2`,
      `${KB_2.id}:guides`,
    ].sort())

    const pruned = pruneExpandedFoldersOnDelete(expanded, KB_1.id, 'guides' as DocPath)
    expect([...pruned].sort()).toEqual([
      `${KB_1.id}:guides-2`,
      `${KB_2.id}:guides`,
    ].sort())
  })

  it('marks file and folder rows draggable for in-tree move while leaving KB root rows non-draggable', () => {
    const html = renderToStaticMarkup(
      createElement(SidebarTree, {
        api: stubApi,
        kbs: [KB_1],
        activeKbId: KB_1.id,
        activeTargetKbId: null,
        activePath: null,
        treesByKb: {
          [KB_1.id]: [
            {
              kind: 'folder',
              name: 'guides',
              path: 'guides' as DocPath,
              children: [],
            },
            {
              kind: 'file',
              name: 'README.md',
              path: 'README.md' as DocPath,
              fileKind: 'markdown',
              readOnly: false,
              size: 12,
              mtimeMs: 1,
            },
          ],
        },
        treeErrorsByKb: {},
        loadingKbIds: new Set(),
        expandedKbs: new Set([KB_1.id]),
        expandedFolders: new Set(),
        t: bindZh as never,
        onToggleKb: vi.fn(),
        onToggleFolder: vi.fn(),
        onExpandKbPath: vi.fn(),
        onOpenFile: vi.fn(),
        onRefreshKbs: vi.fn(async () => {}),
        onRefreshKbTree: vi.fn(async () => {}),
        onError: vi.fn(),
      }),
    )
    const draggableMatches = html.match(/draggable="true"/g) ?? []
    expect(draggableMatches).toHaveLength(2)
  })
})
