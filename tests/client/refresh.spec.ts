import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('button', props, props.children),
  FileTypeIcon: (props: { kind?: string; path?: string }) => createElement('span', { 'data-icon': props.kind ?? props.path ?? '' }),
  Input: (props: Record<string, unknown>) => createElement('input', props),
  Modal: (props: { open?: boolean; title?: string; children?: ReactNode }) =>
    props.open ? createElement('dialog', { open: true, 'data-title': props.title }, props.children) : null,
  SegmentedControl: (props: Record<string, unknown>) => createElement('div', { 'data-segmented': String(props.value ?? '') }),
  ImageLightbox: () => null,
}))

import { KbClientError, KnowledgeClientApi } from '../../src/client/api.ts'
import { zh } from '../../src/client/locales.ts'
import { EditorPane } from '../../src/client/workspace/EditorPane.tsx'
import {
  resolveDiskReadErrorReconciliation,
  resolveDiskReadReconciliation,
  shouldRefreshSearchPanel,
} from '../../src/client/workspace/refresh-helpers.ts'
import { SourcePreviewPane } from '../../src/client/workspace/SourcePreviewPane.tsx'
import type { DocPath, DocVersion, KnowledgeBaseId } from '../../src/shared/types.ts'
import { bindZh } from './test-helpers.ts'

describe('Knowledge workspace active refresh client API, reconciliation, & panes', () => {
  it('passes incremental force/path options on api.reindex and cacheTag on buildSourceUrl', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true, value: { ok: true } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const prevFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      const api = new KnowledgeClientApi()
      await api.reindex('kb_1' as KnowledgeBaseId, undefined, { path: 'notes/a.md' as DocPath, force: false })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [, init] = fetchMock.mock.calls[0]! as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toEqual({
        method: 'search.reindex',
        payload: { kbId: 'kb_1', path: 'notes/a.md', force: false },
      })

      const pdfUrl = api.buildSourceUrl('kb_1' as KnowledgeBaseId, 'docs/spec.pdf' as DocPath, { pdf: true, cacheTag: '3' })
      expect(pdfUrl).toContain('kbId=kb_1')
      expect(pdfUrl).toContain('path=docs%2Fspec.pdf')
      expect(pdfUrl).toContain('v=3')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('enforces zero-data-loss reconciliation rules for clean/dirty and external/manual refreshes', () => {
    const v1 = 'v1' as DocVersion
    const v2 = 'v2' as DocVersion

    expect(resolveDiskReadReconciliation({
      dirty: false,
      currentVersion: v1,
      fresh: { content: 'same', version: v1 },
      mode: 'external',
    })).toEqual({ kind: 'assets-only' })

    expect(resolveDiskReadReconciliation({
      dirty: false,
      currentVersion: v1,
      fresh: { content: 'same', version: v1 },
      mode: 'manual',
    })).toEqual({ kind: 'reload', content: 'same', version: v1 })

    expect(resolveDiskReadReconciliation({
      dirty: false,
      currentVersion: v1,
      fresh: { content: 'updated', version: v2 },
      mode: 'external',
    })).toEqual({ kind: 'reload', content: 'updated', version: v2 })

    // Dirty + unchanged disk on sidebar/external refresh preserves draft silently
    expect(resolveDiskReadReconciliation({
      dirty: true,
      currentVersion: v1,
      fresh: { content: 'same', version: v1 },
      mode: 'external',
    })).toEqual({ kind: 'keep-dirty' })

    // Dirty + unchanged disk on manual doc refresh requires explicit confirmation
    expect(resolveDiskReadReconciliation({
      dirty: true,
      currentVersion: v1,
      fresh: { content: 'same', version: v1 },
      mode: 'manual',
    })).toEqual({
      kind: 'conflict',
      conflict: { reason: 'unsaved-refresh', disk: { content: 'same', version: v1 } },
    })

    // Dirty + modified disk shows modified conflict bar in both modes
    expect(resolveDiskReadReconciliation({
      dirty: true,
      currentVersion: v1,
      fresh: { content: 'updated', version: v2 },
      mode: 'external',
    })).toEqual({
      kind: 'conflict',
      conflict: { reason: 'modified', disk: { content: 'updated', version: v2 } },
    })
  })

  it('handles external deletion and unavailable KB errors safely during refresh', () => {
    const notFound = new KbClientError('doc/not-found', 'File not found')
    const unavailable = new KbClientError('kb/path-unavailable', 'Folder unavailable')
    const transient = new Error('Transient read error')

    expect(resolveDiskReadErrorReconciliation({ dirty: false, mode: 'external', error: notFound })).toEqual({
      kind: 'file-deleted',
    })
    expect(resolveDiskReadErrorReconciliation({ dirty: true, mode: 'external', error: notFound })).toEqual({
      kind: 'conflict-deleted',
    })
    expect(resolveDiskReadErrorReconciliation({ dirty: true, mode: 'manual', error: notFound })).toEqual({
      kind: 'conflict-deleted',
    })
    // Path-unavailable errors must surface even on external/sidebar refresh
    expect(resolveDiskReadErrorReconciliation({ dirty: false, mode: 'external', error: unavailable })).toEqual({
      kind: 'error',
      message: 'Folder unavailable',
    })
    expect(resolveDiskReadErrorReconciliation({ dirty: false, mode: 'manual', error: transient })).toEqual({
      kind: 'error',
      message: 'Transient read error',
    })
    expect(resolveDiskReadErrorReconciliation({ dirty: false, mode: 'external', error: transient })).toEqual({
      kind: 'ignore',
    })
  })

  it('scopes SearchPanel re-queries to matching KB or global refresh events', () => {
    const kb1 = 'kb_1' as KnowledgeBaseId
    const kb2 = 'kb_2' as KnowledgeBaseId

    expect(shouldRefreshSearchPanel({ query: '   ', scope: 'all', activeKbId: kb1, event: { seq: 1 } })).toBe(false)
    expect(shouldRefreshSearchPanel({ query: 'guide', scope: 'all', activeKbId: kb1, event: { seq: 1 } })).toBe(true)
    expect(shouldRefreshSearchPanel({ query: 'guide', scope: 'current', activeKbId: kb1, event: { seq: 1, kbId: kb2 } })).toBe(false)
    expect(shouldRefreshSearchPanel({ query: 'guide', scope: 'current', activeKbId: kb1, event: { seq: 1, kbId: kb1 } })).toBe(true)
    expect(shouldRefreshSearchPanel({ query: 'guide', scope: 'all', activeKbId: kb1, event: { seq: 1, kbId: kb2 } })).toBe(true)
  })

  it('renders topbar refresh control, spinning disabled state, and synced status in EditorPane', () => {
    const stubApi = {} as KnowledgeClientApi

    const idleHtml = renderToStaticMarkup(
      createElement(EditorPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '产品库',
        docPath: 'guide.md' as DocPath,
        colorScheme: 'light',
        mode: 'read',
        showOutline: false,
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        refreshRequest: null,
        refreshing: false,
        syncedNotice: true,
        t: bindZh as never,
        onModeChange: vi.fn(),
        onToggleOutline: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onRefreshDoc: vi.fn(),
        onSelectionChange: vi.fn(),
        onOpenInternalLink: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(idleHtml).toContain('data-omk-refresh-doc=""')
    expect(idleHtml).toContain(`aria-label="${zh.refreshDoc}"`)
    expect(idleHtml).toContain(zh.refreshed)

    const busyHtml = renderToStaticMarkup(
      createElement(EditorPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '产品库',
        docPath: 'guide.md' as DocPath,
        colorScheme: 'light',
        mode: 'read',
        showOutline: false,
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        refreshRequest: null,
        refreshing: true,
        syncedNotice: false,
        t: bindZh as never,
        onModeChange: vi.fn(),
        onToggleOutline: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onRefreshDoc: vi.fn(),
        onSelectionChange: vi.fn(),
        onOpenInternalLink: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(busyHtml).toContain(`aria-label="${zh.refreshing}"`)
    expect(busyHtml).toContain('disabled=""')
  })

  it('renders refresh control and applies target-scoped cache-busted PDF iframe URL in SourcePreviewPane', () => {
    const api = new KnowledgeClientApi()
    const matchingHtml = renderToStaticMarkup(
      createElement(SourcePreviewPane, {
        api,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '产品库',
        path: 'manual.pdf' as DocPath,
        fileKind: 'pdf',
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        refreshRequest: { seq: 2, kbId: 'kb_1' as KnowledgeBaseId, path: 'manual.pdf' as DocPath },
        refreshing: false,
        syncedNotice: true,
        t: bindZh as never,
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onRefreshDoc: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onCreateNoteWithAi: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(matchingHtml).toContain('data-omk-refresh-doc=""')
    expect(matchingHtml).toContain(zh.refreshed)
    expect(matchingHtml).toContain('v=2')

    const unrelatedHtml = renderToStaticMarkup(
      createElement(SourcePreviewPane, {
        api,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '产品库',
        path: 'manual.pdf' as DocPath,
        fileKind: 'pdf',
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        refreshRequest: { seq: 5, kbId: 'kb_1' as KnowledgeBaseId, path: 'other.pdf' as DocPath },
        refreshing: false,
        syncedNotice: false,
        t: bindZh as never,
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onRefreshDoc: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onCreateNoteWithAi: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(unrelatedHtml).not.toContain('v=5')
  })
})
