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
import { PluginConfigPanel } from '../../src/client/settings/PluginConfigPanel.tsx'
import { SourcePreviewPane } from '../../src/client/workspace/SourcePreviewPane.tsx'
import { TextEditorPane } from '../../src/client/workspace/TextEditorPane.tsx'
import { parseKbCitationUrl } from '../../src/shared/citation.ts'
import { DEFAULT_VISIBLE_EXTENSIONS } from '../../src/shared/extension-policy.ts'
import { countPlainTextStats, resolveRelativeKbLink } from '../../src/shared/markdown-utils.ts'
import { KB_RPC_METHODS } from '../../src/shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'
import { bindEn, bindZh } from './test-helpers.ts'

describe('Customizable visible file types client UI, API, and link helpers', () => {
  it('parses custom file citations and relative links while rejecting folder paths', () => {
    expect(parseKbCitationUrl('kb://kb_1/src/main.py#L14')).toEqual({
      kbId: 'kb_1',
      path: 'src/main.py',
      fileKind: 'text',
      line: 14,
    })
    expect(parseKbCitationUrl('kb://kb_1/diagrams/arch.png')).toEqual({
      kbId: 'kb_1',
      path: 'diagrams/arch.png',
      fileKind: 'image',
    })
    expect(parseKbCitationUrl('kb://kb_1/archives/data.zip')).toEqual({
      kbId: 'kb_1',
      path: 'archives/data.zip',
      fileKind: 'file',
    })
    expect(parseKbCitationUrl('kb://kb_1/guides/')).toBeUndefined()

    expect(resolveRelativeKbLink('docs/index.md', './config.yaml#L3')).toEqual({
      path: 'docs/config.yaml',
      fileKind: 'text',
      line: 3,
    })
    expect(resolveRelativeKbLink('docs/index.md', '../images/cover.webp')).toEqual({
      path: 'images/cover.webp',
      fileKind: 'image',
    })
    expect(resolveRelativeKbLink('docs/index.md', './subfolder/')).toBeUndefined()

    // Plain-text stats count all lines without stripping leading YAML-style `---` separators.
    expect(countPlainTextStats('---\nkey: value\n---\n你好 world')).toEqual({
      words: 5,
      lines: 4,
    })
  })

  it('sends visibleExtensions in KnowledgeClientApi.updateSettings and parses full snapshot', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      value: {
        visibleExtensions: ['.md', '.txt', '.png'],
        aiOrganizeExtensions: ['.md'],
        aiEditExtensions: ['.md'],
        versionsDir: '/tmp/versions',
        maxFileVersions: 5,
        defaults: {
          visibleExtensions: [...DEFAULT_VISIBLE_EXTENSIONS],
          aiOrganizeExtensions: ['.md'],
          aiEditExtensions: ['.md'],
          versionsDir: '/tmp/versions',
          maxFileVersions: 5,
        },
      },
    }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const prevFetch = globalThis.fetch
    globalThis.fetch = fetchMock as typeof fetch
    try {
      const api = new KnowledgeClientApi()
      const updated = await api.updateSettings({ visibleExtensions: 'md, txt, png' })
      expect(updated.visibleExtensions).toEqual(['.md', '.txt', '.png'])
      expect(updated.defaults.visibleExtensions).toEqual([...DEFAULT_VISIBLE_EXTENSIONS])

      const [, init] = fetchMock.mock.calls[0]!
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({
        method: KB_RPC_METHODS.settingsUpdate,
        payload: { visibleExtensions: 'md, txt, png' },
      })
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('renders TextEditorPane, SourcePreviewPane (image/file), and PluginConfigPanel visible settings in zh and en', () => {
    const stubApi = new KnowledgeClientApi()

    const textEditorHtml = renderToStaticMarkup(
      createElement(TextEditorPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '研发库',
        docPath: 'scripts/deploy.py' as DocPath,
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        t: bindZh as never,
        onToggleAiPanel: vi.fn(),
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onSelectionChange: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(textEditorHtml).toContain('data-omk-text-editor=""')
    expect(textEditorHtml).toContain('scripts/deploy.py')
    expect(textEditorHtml).toContain('>py<')
    expect(textEditorHtml).toContain('data-omk-history-btn=""')
    expect(textEditorHtml).toContain('data-omk-doc-stats=""')

    const imageHtml = renderToStaticMarkup(
      createElement(SourcePreviewPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: 'Docs',
        path: 'diagrams/arch.png' as DocPath,
        fileKind: 'image',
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
    expect(imageHtml).toContain('data-omk-image-preview=""')
    expect(imageHtml).toContain('<img ')
    expect(imageHtml).toContain(en.sourceImageZoomHint)
    expect(imageHtml).toContain(en.versionHistory)
    expect(imageHtml).not.toContain(en.sourceToNote)

    const binaryHtml = renderToStaticMarkup(
      createElement(SourcePreviewPane, {
        api: stubApi,
        kbId: 'kb_1' as KnowledgeBaseId,
        kbName: '资料库',
        path: 'releases/archive.zip' as DocPath,
        fileKind: 'file',
        showAiPanel: false,
        canGoBack: false,
        canGoForward: false,
        t: bindZh as never,
        onGoBack: vi.fn(),
        onGoForward: vi.fn(),
        onToggleAiPanel: vi.fn(),
        onCreateNoteWithAi: vi.fn(),
        onError: vi.fn(),
      }),
    )
    expect(binaryHtml).toContain('data-omk-binary-preview=""')
    expect(binaryHtml).toContain('archive.zip')
    expect(binaryHtml).toContain(zh.sourceBinaryTitle)
    expect(binaryHtml).toContain(zh.sourceDownload)
    expect(binaryHtml).not.toContain(zh.sourceToNote)

    const configHtml = renderToStaticMarkup(
      createElement(PluginConfigPanel, {
        api: stubApi,
        t: bindZh as never,
        view: 'page',
      } as never),
    )
    expect(configHtml).toContain('data-omk-plugin-config=""')
    expect(configHtml).toContain(zh.settingsVisibleTitle)
  })
})
