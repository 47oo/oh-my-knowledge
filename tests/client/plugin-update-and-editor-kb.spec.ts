import { createElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives/client', () => ({
  Button: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('button', props, props.children),
  Input: (props: Record<string, unknown>) => createElement('input', props),
  MenuSurface: (props: Record<string, unknown> & { children?: ReactNode }) => createElement('div', props, props.children),
  Modal: (props: { open?: boolean; title?: string; children?: ReactNode }) =>
    props.open ? createElement('dialog', { open: true, 'data-title': props.title }, props.children) : null,
}))

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { KnowledgeClientApi } from '../../src/client/api.ts'
import { ComposerKbChips } from '../../src/client/chat/ComposerKbChips.tsx'
import { ComposerKbPicker } from '../../src/client/chat/ComposerKbPicker.tsx'
import {
  formatSourceDisplay,
  formatVersionRef,
  PluginUpdateCard,
  PluginUpdateModal,
  PluginUpdateSidebarBar,
} from '../../src/client/settings/PluginUpdateModal.tsx'
import type { PluginUpdateCheckResult } from '../../src/shared/protocol.ts'
import { bindZh } from './test-helpers.ts'

describe('Plugin update UI & KB editor multi-KB composer', () => {
  const stubApi = {
    checkPluginUpdate: async () => ({
      packageName: 'oh-my-knowledge',
      currentVersion: '0.1.2',
      currentCommit: '1111111111111111111111111111111111111111',
      sourceKind: 'git',
      sourceLabel: 'github:47oo/oh-my-knowledge',
      sourceSpec: 'github:47oo/oh-my-knowledge',
      updateAvailable: true,
      canUpdate: true,
      latestVersion: '0.1.3',
      latestCommit: '2222222222222222222222222222222222222222',
      targetSpec: 'github:47oo/oh-my-knowledge#2222222222222222222222222222222222222222',
      checkedAt: Date.now(),
      fromCache: false,
      error: null,
    }),
    getPluginUpdateStatus: async () => ({
      running: false,
      step: 'idle',
      sourceKind: 'git',
      fromVersion: '0.1.2',
      fromCommit: null,
      toVersion: null,
      toCommit: null,
      logs: [],
      restartRequired: false,
      restoredPrevious: false,
      error: null,
      startedAt: null,
      finishedAt: null,
    }),
  } as Partial<KnowledgeClientApi> as KnowledgeClientApi

  it('formats version + short commit SHA references cleanly', () => {
    expect(formatVersionRef('0.1.2', 'abcdef1234567890')).toBe('v0.1.2 (abcdef1)')
    expect(formatVersionRef('v0.1.2', null)).toBe('v0.1.2')
    expect(formatVersionRef(null, 'abcdef1234567890')).toBe('abcdef1')
    expect(formatVersionRef(null, null)).toBe('—')
  })

  it('renders PluginUpdateModal with current -> target version comparison and start button', () => {
    const check: PluginUpdateCheckResult = {
      packageName: 'oh-my-knowledge',
      currentVersion: '0.1.2',
      currentCommit: '1111111111111111111111111111111111111111',
      sourceKind: 'git',
      sourceLabel: 'github:47oo/oh-my-knowledge',
      sourceSpec: 'github:47oo/oh-my-knowledge',
      updateAvailable: true,
      canUpdate: true,
      latestVersion: '0.1.3',
      latestCommit: '2222222222222222222222222222222222222222',
      targetSpec: 'github:47oo/oh-my-knowledge#2222222222222222222222222222222222222222',
      checkedAt: Date.now(),
      fromCache: false,
      error: null,
    }
    const html = renderToStaticMarkup(
      createElement(PluginUpdateModal, {
        open: true,
        api: stubApi,
        check,
        t: bindZh,
        onClose: () => {},
      }),
    )
    expect(html).toContain('v0.1.2 (1111111)')
    expect(html).toContain('v0.1.3 (2222222)')
    expect(html).toContain('github:47oo/oh-my-knowledge')
    expect(html).toContain('开始更新')
  })

  it('renders a loading status instead of an empty body when PluginUpdateModal opens before check completes and avoids duplicated source labels', () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(PluginUpdateModal, {
        open: true,
        api: stubApi,
        check: null,
        t: bindZh,
        onClose: () => {},
      }),
    )
    expect(loadingHtml).toContain('检查中…')

    const unmanagedCheck: PluginUpdateCheckResult = {
      packageName: 'oh-my-knowledge',
      currentVersion: '0.1.2',
      currentCommit: null,
      sourceKind: 'unavailable',
      sourceLabel: '',
      sourceSpec: null,
      updateAvailable: false,
      canUpdate: false,
      latestVersion: null,
      latestCommit: null,
      targetSpec: null,
      checkedAt: Date.now(),
      fromCache: false,
      error: null,
    }
    expect(formatSourceDisplay(unmanagedCheck, bindZh)).toBe('非托管环境')
  })

  it('renders PluginUpdateCard and PluginUpdateSidebarBar without throwing', () => {
    const cardHtml = renderToStaticMarkup(createElement(PluginUpdateCard, { api: stubApi, t: bindZh }))
    expect(cardHtml).toContain('data-omk-plugin-update')
    expect(cardHtml).toContain('检查更新')

    const barHtml = renderToStaticMarkup(createElement(PluginUpdateSidebarBar, { api: stubApi, t: bindZh }))
    expect(barHtml).toContain('data-omk-sidebar-update')
  })

  it('renders ComposerKbPicker in kb-editor mode and shows only extra reference KBs in ComposerKbChips', () => {
    const projection = {
      mode: 'kb-editor' as const,
      editorKbId: 'kb_primary',
      kbIds: ['kb_primary', 'kb_ref'],
      editorContext: null,
    }
    const useProjection = (() => projection) as never

    const pickerHtml = renderToStaticMarkup(
      createElement(ComposerKbPicker, {
        sessionId: 'sess-editor' as SessionId,
        useProjection,
        t: bindZh,
        api: stubApi,
        openKnowledgePanel: () => {},
      } as never),
    )
    // Picker is now visible in kb-editor mode and reflects total attached KBs (primary + ref = 2)
    expect(pickerHtml).toContain('知识库 (2)')
    expect(pickerHtml).toContain('挂载其他知识库作为只读参考')

    const chipsHtml = renderToStaticMarkup(
      createElement(ComposerKbChips, {
        sessionId: 'sess-editor' as SessionId,
        useProjection,
        t: bindZh,
        api: stubApi,
        openKnowledgePanel: () => {},
      } as never),
    )
    // Only the additional read-only reference KB renders as a removable chip, keeping the primary editor KB clean
    expect(chipsHtml).toContain('kb_ref')
    expect(chipsHtml).not.toContain('kb_primary')
  })
})
