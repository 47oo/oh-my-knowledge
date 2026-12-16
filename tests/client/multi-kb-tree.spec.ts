import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('button', props, props.children),
  FileTypeIcon: (props: { kind?: string; path?: string }) => createElement('span', { 'data-icon': props.kind ?? props.path ?? '' }),
  Input: (props: Record<string, unknown>) => createElement('input', props),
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
})
