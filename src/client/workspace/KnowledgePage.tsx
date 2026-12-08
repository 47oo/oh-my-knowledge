import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, KnowledgeFileKind, TreeNode } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { SourceFileSaveResult } from '../desktop.ts'
import type { NS } from '../locales.ts'
import type { ActiveEditorSelection, KnowledgeNavigationState, KnowledgeNavTarget } from '../store.ts'
import { EditorPane } from './EditorPane.tsx'
import type {} from './KbAiSidebar.tsx'
import { SearchPanel } from './SearchPanel.tsx'
import { SidebarTree } from './SidebarTree.tsx'
import { SourcePreviewPane } from './SourcePreviewPane.tsx'
import css from './KnowledgePage.module.css'

/** Narrow navigation action callbacks passed into {@link KnowledgePage}. */
export interface KnowledgeNavActions {
  readonly selectKb: (kbId: KnowledgeBaseId | null) => void
  readonly openTarget: (target: KnowledgeNavTarget) => void
  readonly goBack: () => void
  readonly goForward: () => void
  readonly setEditorMode: (mode: 'wysiwyg' | 'mirror' | 'read') => void
  readonly toggleOutline: () => void
  readonly toggleAiPanel: (force?: boolean) => void
  readonly setSelection: (selection: ActiveEditorSelection | null) => void
  readonly requestAiPrompt: (prompt: string) => void
  readonly clearDeletedPath: (kbId: KnowledgeBaseId, path: DocPath) => void
  readonly renamePath: (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => void
}

/** Reactive Desktop/Host capability flags and connection generation tracked by the plugin apply scope. */
export interface KnowledgeDesktopState {
  readonly connectionGeneration: number
  readonly canPickDirectory: boolean
  readonly canSaveAs: boolean
}

/** Desktop/Host platform actions injected into {@link KnowledgePage}. */
export interface KnowledgeDesktopActions {
  readonly pickDirectory: () => Promise<string | null>
  readonly saveSourceFile: (options: {
    readonly url: string
    readonly filename: string
    readonly mediaType?: string
    readonly signal?: AbortSignal
  }) => Promise<SourceFileSaveResult>
}

/** Host API, observable hook seats, and narrow actions injected into {@link KnowledgePage}. */
export interface KnowledgePageInjected {
  readonly api: KnowledgeClientApi
  readonly navActions: KnowledgeNavActions
  readonly hooks: {
    readonly nav: ObservableSnapshot<KnowledgeNavigationState>
    readonly desktopState: ObservableSnapshot<KnowledgeDesktopState>
    readonly colorScheme: ObservableSnapshot<'light' | 'dark'>
  }
  readonly desktop?: KnowledgeDesktopActions
}

/**
 * Knowledge Base workspace main panel (left KB/tree, center 3-mode Markdown editor / source preview, right AI slot).
 */
export function KnowledgePage({
  api,
  navActions,
  desktop,
  useNav,
  useDesktopState,
  useColorScheme,
  renderSlot,
  t,
}: PropsRuntime<'main'>
  & PropsRenderSlots<'oh-my-knowledge.editor.sidebar'>
  & InjectFace<KnowledgePageInjected>
  & PropsLocale<typeof NS>) {
  const navState = useNav(state => state)
  const desktopState = useDesktopState(state => state)
  const colorScheme = useColorScheme(state => state)
  const latestNavRef = useRef(navState)
  latestNavRef.current = navState

  const [kbs, setKbs] = useState<readonly KnowledgeBaseSummary[]>([])
  const [tree, setTree] = useState<readonly TreeNode[]>([])
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [docExternalSignal, setDocExternalSignal] = useState(0)

  const refreshKbs = useCallback(async (selectId?: KnowledgeBaseId) => {
    try {
      const list = await api.listKnowledgeBases()
      setKbs(list)
      const currentId = selectId ?? latestNavRef.current.activeKbId
      const valid = list.find(item => item.id === currentId)
      if (valid !== undefined) {
        navActions.selectKb(valid.id)
      } else if (list[0] !== undefined) {
        navActions.selectKb(list[0].id)
      } else {
        navActions.selectKb(null)
      }
    } catch (error: unknown) {
      setErrorMessage(error instanceof Error ? error.message : String(error))
    }
  }, [api, navActions])

  const refreshTree = useCallback(async () => {
    const kbId = latestNavRef.current.activeKbId
    if (kbId === null) {
      setTree([])
      return
    }
    try {
      const next = await api.getTree(kbId)
      setTree(next)
    } catch (error: unknown) {
      setTree([])
      setErrorMessage(error instanceof Error ? error.message : String(error))
    }
  }, [api])

  useEffect(() => {
    void refreshKbs()
  }, [refreshKbs])

  useEffect(() => {
    void refreshTree()
  }, [navState.activeKbId, refreshTree])

  // Re-sync KB list and active tree when DSH establishes a new Host connection generation
  // (e.g. Desktop wake from sleep or Host restart).
  useEffect(() => {
    if (desktopState.connectionGeneration === 0) return
    void refreshKbs()
    void refreshTree()
  }, [desktopState.connectionGeneration, refreshKbs, refreshTree])

  useEffect(() => {
    return api.subscribeEvents((event) => {
      const snap = latestNavRef.current
      if (event.type === 'kb/changed') {
        void refreshKbs()
      } else if (event.type === 'tree/changed' && event.kbId === snap.activeKbId) {
        void refreshTree()
      } else if (
        event.type === 'doc/changed'
        && event.origin !== 'self'
        && snap.activeTarget !== null
        && event.kbId === snap.activeTarget.kbId
        && event.path === snap.activeTarget.path
      ) {
        setDocExternalSignal(n => n + 1)
      }
    })
  }, [api, refreshKbs, refreshTree, desktopState.connectionGeneration])

  const handleOpenFile = useCallback((path: DocPath, fileKind: KnowledgeFileKind) => {
    const kbId = latestNavRef.current.activeKbId
    if (kbId === null) return
    navActions.openTarget({ kbId, path, fileKind })
  }, [navActions])

  const activeKb = kbs.find(item => item.id === navState.activeKbId) ?? null
  const activeTarget = navState.activeTarget
  const canGoBack = navState.historyIndex > 0
  const canGoForward = navState.historyIndex >= 0 && navState.historyIndex < navState.history.length - 1

  return (
    <div className={css.page} data-oh-my-knowledge-page="">
      {errorMessage !== null && (
        <div className={css.errorBanner} role="alert">
          <span>{errorMessage}</span>
          <Button variant="ghost" onClick={() => setErrorMessage(null)}>×</Button>
        </div>
      )}
      <div className={navState.showAiPanel && activeKb !== null ? `${css.workspace} ${css.workspaceWithAi}` : css.workspace}>
        <div className={css.leftColumn}>
          <SearchPanel
            api={api}
            activeKbId={navState.activeKbId}
            t={t}
            onSelectHit={target => navActions.openTarget(target)}
          />
          <SidebarTree
            api={api}
            kbs={kbs}
            activeKbId={navState.activeKbId}
            activePath={activeTarget?.path ?? null}
            tree={tree}
            t={t}
            canPickDirectory={desktopState.canPickDirectory}
            onPickDirectory={desktop?.pickDirectory}
            onSelectKb={id => navActions.selectKb(id)}
            onOpenFile={handleOpenFile}
            onRefreshKbs={refreshKbs}
            onRefreshTree={refreshTree}
            onEntryDeleted={(kbId, path) => navActions.clearDeletedPath(kbId, path)}
            onEntryRenamed={(kbId, fromPath, toPath) => navActions.renamePath(kbId, fromPath, toPath)}
            onError={setErrorMessage}
          />
        </div>
        <main className={css.centerColumn}>
          {activeTarget === null || activeKb === null ? (
            <div className={css.emptyCenter}>
              <p>{t('selectDocPrompt')}</p>
            </div>
          ) : activeTarget.fileKind === 'markdown' ? (
            <EditorPane
              key={`${activeTarget.kbId}:${activeTarget.path}`}
              api={api}
              kbId={activeTarget.kbId}
              kbName={activeKb.name}
              docPath={activeTarget.path}
              targetLine={activeTarget.line}
              colorScheme={colorScheme}
              mode={navState.editorMode}
              showOutline={navState.showOutline}
              showAiPanel={navState.showAiPanel}
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              externalSignal={docExternalSignal}
              t={t}
              onModeChange={mode => navActions.setEditorMode(mode)}
              onToggleOutline={() => navActions.toggleOutline()}
              onToggleAiPanel={() => navActions.toggleAiPanel()}
              onGoBack={() => navActions.goBack()}
              onGoForward={() => navActions.goForward()}
              onSelectionChange={sel => navActions.setSelection(sel)}
              onOpenInternalLink={target => navActions.openTarget({
                kbId: activeTarget.kbId,
                path: target.path,
                fileKind: target.fileKind,
                line: target.line,
              })}
              onError={setErrorMessage}
            />
          ) : (
            <SourcePreviewPane
              key={`${activeTarget.kbId}:${activeTarget.path}`}
              api={api}
              kbId={activeTarget.kbId}
              kbName={activeKb.name}
              path={activeTarget.path}
              fileKind={activeTarget.fileKind}
              targetPage={activeTarget.page}
              targetSheet={activeTarget.sheet}
              targetRow={activeTarget.row}
              showAiPanel={navState.showAiPanel}
              canGoBack={canGoBack}
              canGoForward={canGoForward}
              canSaveAs={desktopState.canSaveAs}
              onSaveSourceFile={desktop?.saveSourceFile}
              t={t}
              onGoBack={() => navActions.goBack()}
              onGoForward={() => navActions.goForward()}
              onToggleAiPanel={() => navActions.toggleAiPanel()}
              onCreateNoteWithAi={prompt => navActions.requestAiPrompt(prompt)}
              onError={setErrorMessage}
            />
          )}
        </main>
        {navState.showAiPanel && activeKb !== null && (
          <aside className={css.rightColumn}>
            {renderSlot('oh-my-knowledge.editor.sidebar', {
              kbId: activeKb.id,
              activeDocPath: activeTarget?.kbId === activeKb.id ? activeTarget.path : null,
              activeFileKind: activeTarget?.kbId === activeKb.id ? activeTarget.fileKind : null,
              selection: navState.selection,
              pendingAiPrompt: navState.pendingAiPrompt,
              onClose: () => navActions.toggleAiPanel(false),
              onClearSelection: () => navActions.setSelection(null),
            })}
          </aside>
        )}
      </div>
    </div>
  )
}
