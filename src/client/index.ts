import type { Context as ClientContext } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ILayout, MainPanelId } from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type {} from '@deepseek-ai/dsh-client-ui-tool/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { parseKbCitationUrl } from '../shared/citation.ts'
import { classifyFileKind } from '../shared/path.ts'
import { KB_PANEL_ID } from '../shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../shared/types.ts'
import { KnowledgeClientApi } from './api.ts'
import { ComposerKbChips } from './chat/ComposerKbChips.tsx'
import { ComposerKbPicker, type ChatKbInjected } from './chat/ComposerKbPicker.tsx'
import { KbToolCard, type KbToolCardInjected } from './chat/KbToolCard.tsx'
import {
  canNativeSaveAs,
  hasDirectoryPicker,
  pickLocalDirectory,
  saveReferenceFile,
  type ClientFileActionsService,
  type UiWorkspaceDirectoryPickerLike,
} from './desktop.ts'
import { en, NS, zh, type KnowledgeLocaleKey } from './locales.ts'
import { KnowledgeNavigationStore } from './store.ts'
import { KbAiSidebar, KbEditorConversation, type KbAiSidebarInjected } from './workspace/KbAiSidebar.tsx'
import { KnowledgeIcon } from './workspace/KnowledgeIcon.tsx'
import {
  KnowledgePage,
  type KnowledgeDesktopState,
  type KnowledgeNavActions,
  type KnowledgePageInjected,
} from './workspace/KnowledgePage.tsx'

export type {} from '../shared/projection.ts'
export type {} from './workspace/KbAiSidebar.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface LocaleNamespaceMap {
    /** Knowledge Base plugin UI copy. */
    ohMyKnowledge: KnowledgeLocaleKey
  }
}

const PANEL_ID = KB_PANEL_ID as MainPanelId
const KB_WRITE_TOOL_NAMES = ['kb_edit', 'kb_write', 'kb_create', 'kb_move', 'kb_delete'] as const

/** Browser services required by oh-my-knowledge client plugin. */
export const inject = ['slots', 'locale', 'connection']

/**
 * Register the Knowledge Base locale dictionary, sidebar navigation entry, main panel,
 * Main Chat multi-KB composer controls, embedded KB AI conversation slot, diff/revert tool cards,
 * and clickable `kb://` citation navigation.
 * @param ctx - Browser Cordis plugin context.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { en, zh }), 'oh-my-knowledge: locales')
  const t = ctx.locale.bind(NS)
  const connection = ctx.get('connection') as ConnectionHandle
  const api = new KnowledgeClientApi(connection)
  const nav = new KnowledgeNavigationStore()

  const getLayout = (): ILayout | undefined => ctx.get('layout') as ILayout | undefined
  const getSessions = (): ISessions | undefined => ctx.get('sessions') as ISessions | undefined
  const getUiWorkspace = (): UiWorkspaceDirectoryPickerLike | undefined =>
    ctx.get('uiWorkspace' as never) as UiWorkspaceDirectoryPickerLike | undefined
  const getFileActions = (): ClientFileActionsService | undefined =>
    ctx.get('fileActions' as never) as ClientFileActionsService | undefined

  const desktopStateStore = createSnapshotStore<KnowledgeDesktopState>({
    connectionGeneration: 0,
    canPickDirectory: hasDirectoryPicker(getUiWorkspace()),
    canSaveAs: canNativeSaveAs(getFileActions()),
  })

  const syncDesktopCapabilities = () => {
    const prev = desktopStateStore.getSnapshot()
    const canPickDirectory = hasDirectoryPicker(getUiWorkspace())
    const canSaveAs = canNativeSaveAs(getFileActions())
    if (prev.canPickDirectory !== canPickDirectory || prev.canSaveAs !== canSaveAs) {
      desktopStateStore.set({ ...prev, canPickDirectory, canSaveAs })
    }
  }

  if (typeof ctx.on === 'function') {
    ctx.on('connection/reset', () => {
      const prev = desktopStateStore.getSnapshot()
      desktopStateStore.set({
        ...prev,
        connectionGeneration: prev.connectionGeneration + 1,
      })
    })
  }

  // Track optional DSH services that may activate after this plugin mounts so UI buttons update reactively.
  if (typeof ctx.inject === 'function') {
    for (const serviceName of ['uiWorkspace', 'fileActions'] as const) {
      ctx.inject([serviceName as never], (scope) => {
        scope.effect(() => {
          syncDesktopCapabilities()
          return () => {
            syncDesktopCapabilities()
          }
        }, `oh-my-knowledge: observe optional ${serviceName}`)
      })
    }
  }

  const navActions: KnowledgeNavActions = {
    selectKb: kbId => nav.selectKb(kbId),
    openTarget: target => nav.openTarget(target),
    goBack: () => nav.goBack(),
    goForward: () => nav.goForward(),
    setEditorMode: mode => nav.setEditorMode(mode),
    toggleOutline: () => nav.toggleOutline(),
    toggleAiPanel: force => nav.toggleAiPanel(force),
    setSelection: sel => nav.setSelection(sel),
    requestAiPrompt: prompt => nav.requestAiPrompt(prompt),
    clearDeletedPath: (kbId, path) => nav.clearDeletedPath(kbId, path),
    renamePath: (kbId, fromPath, toPath) => nav.renamePath(kbId, fromPath, toPath),
  }

  const openKnowledgePanel = (kbId?: KnowledgeBaseId) => {
    if (kbId !== undefined) nav.selectKb(kbId)
    const layout = getLayout()
    if (layout === undefined) return
    try {
      layout.selectPanel(PANEL_ID)
    } catch (_panelUnmounted) {
      // Layout throws only when the main panel slot has not yet registered in minimal test harnesses.
    }
  }

  const openKbTarget = (kbId: KnowledgeBaseId, path: DocPath) => {
    const fileKind = classifyFileKind(path) ?? 'markdown'
    nav.openTarget({ kbId, path, fileKind })
    openKnowledgePanel(kbId)
  }

  const retainSession = async (sessionId: SessionId) => {
    const sessions = getSessions()
    if (sessions === undefined) return undefined
    const retain = () => sessions.retain(sessionId, {
      source: 'ohMyKnowledge',
      facets: { conversation: true },
    })
    if (sessions.list.getSnapshot().byId[sessionId] !== undefined) {
      return retain()
    }
    await sessions.refresh()
    return retain()
  }

  const pageInjected: KnowledgePageInjected = {
    api,
    navActions,
    hooks: {
      nav: nav.store,
      desktopState: desktopStateStore,
    },
    desktop: {
      pickDirectory: () => pickLocalDirectory(getUiWorkspace()),
      saveSourceFile: options => saveReferenceFile({ ...options, fileActions: getFileActions() }),
    },
  }
  const sidebarInjected: KbAiSidebarInjected = {
    api,
    retainSession,
    consumePendingAiPrompt: () => nav.consumePendingAiPrompt(),
  }
  const refreshSessionProjections = (sessionId: SessionId): Promise<void> =>
    getSessions()?.refreshProjections(sessionId) ?? Promise.resolve()

  const chatKbInjected: ChatKbInjected = { api, openKnowledgePanel, refreshSessionProjections }
  const toolCardInjected: KbToolCardInjected = { api, openKbTarget }

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    locale: NS,
    children: { 'oh-my-knowledge.editor.sidebar': { kind: 'single', scope: 'root' } },
    inject: (): KnowledgePageInjected => pageInjected,
  }, KnowledgePage)), 'oh-my-knowledge: main panel')

  ctx.effect(() => ctx.slots.inject('oh-my-knowledge.editor.sidebar', () => ctx.slots.register({
    name: 'oh-my-knowledge.editor.sidebar',
    locale: NS,
    children: { 'oh-my-knowledge.editor.conversation': { kind: 'single', scope: 'session' } },
    inject: (): KbAiSidebarInjected => sidebarInjected,
  }, KbAiSidebar)), 'oh-my-knowledge: editor ai sidebar')

  ctx.effect(() => ctx.slots.inject('oh-my-knowledge.editor.conversation', () => ctx.slots.register({
    name: 'oh-my-knowledge.editor.conversation',
  }, KbEditorConversation)), 'oh-my-knowledge: embedded editor conversation')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 20,
    locale: NS,
    label: () => t('panelTitle'),
  }, KnowledgeIcon)), 'oh-my-knowledge: sidebar entry')

  ctx.effect(() => ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
    name: 'conversation.input.left',
    id: 'oh-my-knowledge.composer.picker',
    order: 25,
    locale: NS,
    inject: (): ChatKbInjected => chatKbInjected,
  }, ComposerKbPicker)), 'oh-my-knowledge: composer kb picker')

  ctx.effect(() => ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'oh-my-knowledge.composer.chips',
    order: 25,
    locale: NS,
    inject: (): ChatKbInjected => chatKbInjected,
  }, ComposerKbChips)), 'oh-my-knowledge: composer kb chips')

  for (const toolName of KB_WRITE_TOOL_NAMES) {
    ctx.effect(() => ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
      name: 'tool.call.toolview',
      key: toolName,
      locale: NS,
      inject: (): KbToolCardInjected => toolCardInjected,
    }, KbToolCard)), `oh-my-knowledge: tool card ${toolName}`)
  }

  // Intercept clicks on `kb://<kbId>/<path>#L12|#page=3|#sheet=X|#row=5` links rendered by Chat Markdown.
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    ctx.effect(() => {
      const onClick = (event: MouseEvent) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return
        }
        const target = event.target as HTMLElement | null
        const anchor = target?.closest?.('a[href^="kb://"]') as HTMLAnchorElement | null
        if (anchor === null) return
        const href = anchor.getAttribute('href')
        if (href === null) return
        const parsed = parseKbCitationUrl(href)
        if (parsed === undefined) return
        event.preventDefault()
        event.stopPropagation()
        const fileKind = classifyFileKind(parsed.path) ?? 'markdown'
        nav.openTarget({
          kbId: parsed.kbId,
          path: parsed.path,
          fileKind,
          line: parsed.line,
          page: parsed.page,
          sheet: parsed.sheet,
          row: parsed.row,
        })
        openKnowledgePanel(parsed.kbId)
      }
      document.addEventListener('click', onClick, true)
      return () => {
        document.removeEventListener('click', onClick, true)
      }
    }, 'oh-my-knowledge: kb citation navigation')
  }
}
