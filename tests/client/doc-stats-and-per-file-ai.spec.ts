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

import { KnowledgeClientApi } from '../../src/client/api.ts'
import { en, zh } from '../../src/client/locales.ts'
import { EditorPane } from '../../src/client/workspace/EditorPane.tsx'
import { KbAiSidebar } from '../../src/client/workspace/KbAiSidebar.tsx'
import { KB_RPC_METHODS } from '../../src/shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'
import { bindEn, bindZh } from './test-helpers.ts'

describe('Markdown stats bar & per-file AI session client wiring', () => {
  it('sends optional docPath on getOrCreateKbSession and createNewKbSession RPC payloads', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      value: { sessionId: 'session-1', history: ['session-1'] },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const prevFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      const api = new KnowledgeClientApi()
      await api.getOrCreateKbSession('kb_1' as KnowledgeBaseId, 'notes/a.md' as DocPath)
      await api.createNewKbSession('kb_1' as KnowledgeBaseId, 'docs/spec.pdf' as DocPath)
      await api.getOrCreateKbSession('kb_1' as KnowledgeBaseId)

      const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)))
      expect(bodies).toEqual([
        { method: KB_RPC_METHODS.kbSessionGetOrCreate, payload: { kbId: 'kb_1', docPath: 'notes/a.md' } },
        { method: KB_RPC_METHODS.kbSessionCreateNew, payload: { kbId: 'kb_1', docPath: 'docs/spec.pdf' } },
        { method: KB_RPC_METHODS.kbSessionGetOrCreate, payload: { kbId: 'kb_1' } },
      ])
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('renders the fixed bottom document stats bar container in EditorPane across all three modes without flashing zero while loading', () => {
    const stubApi = {} as KnowledgeClientApi

    for (const mode of ['wysiwyg', 'mirror', 'read'] as const) {
      const htmlZh = renderToStaticMarkup(
        createElement(EditorPane, {
          api: stubApi,
          kbId: 'kb_1' as KnowledgeBaseId,
          kbName: '产品库',
          docPath: 'guide.md' as DocPath,
          colorScheme: 'light',
          mode,
          showOutline: false,
          showAiPanel: false,
          canGoBack: false,
          canGoForward: false,
          refreshRequest: null,
          refreshing: false,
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
      expect(htmlZh).toContain('data-omk-doc-stats=""')
      expect(htmlZh).toContain(`aria-label="${zh.docStatsAriaLabel}"`)
      // Initial SSR render is in loading=true state, so placeholder 0-counts must stay hidden to avoid flashing.
      expect(htmlZh).not.toContain('data-omk-word-count=""')
      expect(htmlZh).not.toContain('data-omk-line-count=""')
    }

    const htmlEn = renderToStaticMarkup(
      createElement(EditorPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: 'Docs',
        docPath: 'guide.md' as DocPath,
        colorScheme: 'dark',
        mode: 'read',
        showOutline: false,
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        refreshRequest: null,
        refreshing: false,
        syncedNotice: false,
        t: bindEn as never,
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
    expect(htmlEn).toContain(`aria-label="${en.docStatsAriaLabel}"`)
  })

  it('renders KbAiSidebar loading state with active file context and disables New chat while loading', () => {
    const html = renderToStaticMarkup(
      createElement(KbAiSidebar, {
        kbId: 'kb_1' as KnowledgeBaseId,
        activeDocPath: 'notes/a.md' as DocPath,
        activeFileKind: 'markdown',
        selection: null,
        pendingAiPrompt: null,
        onClose: vi.fn(),
        onClearSelection: vi.fn(),
        api: {} as KnowledgeClientApi,
        retainSession: vi.fn(async () => undefined),
        consumePendingAiPrompt: vi.fn(() => null),
        SessionProvider: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
        renderSlot: () => null,
        t: bindZh as never,
      } as never),
    )

    expect(html).toContain('data-oh-my-knowledge-ai=""')
    expect(html).toContain('notes/a.md')
    expect(html).toContain(zh.kbAiLoading)
    expect(html).toContain('disabled=""')
  })
})
