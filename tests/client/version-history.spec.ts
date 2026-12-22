import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('button', props, props.children),
  DiffBlock: () => createElement('div', { 'data-diff-block': '' }),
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
import { SourcePreviewPane } from '../../src/client/workspace/SourcePreviewPane.tsx'
import { VersionHistoryModal } from '../../src/client/workspace/VersionHistoryModal.tsx'
import { KB_FETCH_ROUTES, KB_RPC_METHODS } from '../../src/shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'
import { bindEn, bindZh } from './test-helpers.ts'

describe('File version history client API & UI components', () => {
  it('sends version RPC payloads, saveOrigin on saveMarkdown, and builds version download URLs', async () => {
    const responses = [
      { ok: true, value: { kbId: 'kb_1', path: 'a.md', content: 'hi', version: 'v2', size: 2, mtimeMs: 1 } },
      { ok: true, value: { versions: [], maxVersions: 5, versionsDir: '/tmp/versions' } },
      {
        ok: true,
        value: {
          entry: {
            versionId: 'ver_0123456789ab',
            hash: 'a'.repeat(64),
            size: 2,
            encoding: 'utf8',
            createdAt: 1000,
            source: 'snapshot',
          },
          created: true,
        },
      },
      {
        ok: true,
        value: {
          restoredPath: 'a.md',
          version: 'v3',
          size: 2,
          mtimeMs: 2,
          backupEntry: null,
        },
      },
    ]
    let callIdx = 0
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(responses[callIdx++]), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const prevFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      const api = new KnowledgeClientApi()
      await api.saveMarkdown('kb_1' as KnowledgeBaseId, 'a.md' as DocPath, 'hi', 'v1', undefined, { saveOrigin: 'manual' })
      await api.listFileVersions('kb_1' as KnowledgeBaseId, 'a.md' as DocPath)
      await api.createFileVersion('kb_1' as KnowledgeBaseId, 'a.md' as DocPath, 'before refactor')
      await api.restoreFileVersion('kb_1' as KnowledgeBaseId, 'a.md' as DocPath, 'ver_0123456789ab', {
        expectedVersion: 'v2',
        force: false,
      })

      const bodies = fetchMock.mock.calls.map(([, init]) => JSON.parse(String((init as RequestInit).body)))
      expect(bodies).toEqual([
        { method: KB_RPC_METHODS.docSave, payload: { kbId: 'kb_1', path: 'a.md', content: 'hi', expectedVersion: 'v1', saveOrigin: 'manual' } },
        { method: KB_RPC_METHODS.versionsList, payload: { kbId: 'kb_1', path: 'a.md' } },
        { method: KB_RPC_METHODS.versionsCreate, payload: { kbId: 'kb_1', path: 'a.md', label: 'before refactor' } },
        { method: KB_RPC_METHODS.versionsRestore, payload: { kbId: 'kb_1', path: 'a.md', versionId: 'ver_0123456789ab', expectedVersion: 'v2', force: false } },
      ])

      const downloadUrl = api.buildVersionDownloadUrl('kb_1' as KnowledgeBaseId, 'refs/spec.pdf' as DocPath, 'ver_0123456789ab')
      expect(downloadUrl).toContain(KB_FETCH_ROUTES.versionBlob)
      expect(downloadUrl).toContain('kbId=kb_1')
      expect(downloadUrl).toContain('path=refs%2Fspec.pdf')
      expect(downloadUrl).toContain('versionId=ver_0123456789ab')
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('renders History button in EditorPane and SourcePreviewPane and renders VersionHistoryModal in zh and en', () => {
    const stubApi = new KnowledgeClientApi()

    const editorHtml = renderToStaticMarkup(
      createElement(EditorPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '产品库',
        docPath: 'guide.md' as DocPath,
        colorScheme: 'light',
        mode: 'wysiwyg',
        showOutline: false,
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        t: bindZh as never,
        onModeChange: vi.fn(),
        onToggleOutline: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onSelectionChange: vi.fn(),
        onOpenInternalLink: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(editorHtml).toContain('data-omk-history-btn=""')
    expect(editorHtml).toContain(zh.versionHistory)

    const sourceHtml = renderToStaticMarkup(
      createElement(SourcePreviewPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: 'Docs',
        path: 'manual.pdf' as DocPath,
        fileKind: 'pdf',
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        t: bindEn as never,
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onCreateNoteWithAi: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(sourceHtml).toContain('data-omk-history-btn=""')
    expect(sourceHtml).toContain(en.versionHistory)

    const closedModal = renderToStaticMarkup(
      createElement(VersionHistoryModal, {
        open: false,
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        path: 'guide.md' as DocPath,
        onRestored: vi.fn(),
        onClose: vi.fn(),
        t: bindZh as never,
      }),
    )
    expect(closedModal).toBe('')

    const openModal = renderToStaticMarkup(
      createElement(VersionHistoryModal, {
        open: true,
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        path: 'guide.md' as DocPath,
        currentContent: '# Current',
        hasUnsavedChanges: true,
        onRestored: vi.fn(),
        onClose: vi.fn(),
        t: bindZh as never,
      }),
    )
    expect(openModal).toContain('data-omk-version-history=""')
    expect(openModal).toContain(zh.versionHistorySaveSnapshot)
    expect(openModal).toContain(zh.versionHistoryDirtyHint)
    expect(openModal).toContain(zh.versionHistoryBackupHint)
  })
})
