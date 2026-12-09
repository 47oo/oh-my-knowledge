import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { DocPath, KnowledgeBaseId, KnowledgeFileKind } from '../shared/types.ts'

/** Navigation target inside the Knowledge Base workspace page. */
export interface KnowledgeNavTarget {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly fileKind: KnowledgeFileKind
  readonly line?: number
  readonly page?: number
  readonly sheet?: string
  readonly row?: number
}

/** Active editor text selection exposed to the KB AI editing sidebar. */
export interface ActiveEditorSelection {
  readonly startLine: number
  readonly endLine: number
  readonly text: string
}

/** Shared client-side workspace navigation state (survives panel switches during page lifetime). */
export interface KnowledgeNavigationState {
  readonly activeKbId: KnowledgeBaseId | null
  readonly activeTarget: KnowledgeNavTarget | null
  readonly history: readonly KnowledgeNavTarget[]
  readonly historyIndex: number
  readonly editorMode: 'wysiwyg' | 'mirror' | 'read'
  readonly showOutline: boolean
  readonly showAiPanel: boolean
  readonly selection: ActiveEditorSelection | null
  /** Optional one-shot prompt seeded into the KB AI sidebar (e.g. "Create note from this PDF"). */
  readonly pendingAiPrompt: string | null
}

/** Controller wrapping {@link KnowledgeNavigationState} with back/forward history helpers. */
export class KnowledgeNavigationStore {
  readonly store: SnapshotStore<KnowledgeNavigationState>

  constructor() {
    this.store = createSnapshotStore<KnowledgeNavigationState>({
      activeKbId: null,
      activeTarget: null,
      history: [],
      historyIndex: -1,
      editorMode: 'wysiwyg',
      showOutline: false,
      showAiPanel: true,
      selection: null,
      pendingAiPrompt: null,
    })
  }

  getSnapshot(): KnowledgeNavigationState {
    return this.store.getSnapshot()
  }

  selectKb(kbId: KnowledgeBaseId | null): void {
    const prev = this.store.getSnapshot()
    if (prev.activeKbId === kbId) return
    this.store.set({
      ...prev,
      activeKbId: kbId,
      activeTarget: kbId === null ? null : prev.activeTarget,
      selection: kbId === null ? null : prev.selection,
    })
  }

  openTarget(target: KnowledgeNavTarget): void {
    const prev = this.store.getSnapshot()
    const current = prev.activeTarget
    const isSame = current !== null
      && current.kbId === target.kbId
      && current.path === target.path
      && current.line === target.line
      && current.page === target.page
      && current.sheet === target.sheet
      && current.row === target.row
    if (isSame) return

    const truncated = prev.history.slice(0, prev.historyIndex + 1)
    const nextHistory = [...truncated, target].slice(-50)
    this.store.set({
      ...prev,
      activeKbId: target.kbId,
      activeTarget: target,
      history: nextHistory,
      historyIndex: nextHistory.length - 1,
      selection: null,
    })
  }

  canGoBack(): boolean {
    return this.store.getSnapshot().historyIndex > 0
  }

  canGoForward(): boolean {
    const state = this.store.getSnapshot()
    return state.historyIndex >= 0 && state.historyIndex < state.history.length - 1
  }

  goBack(): void {
    const prev = this.store.getSnapshot()
    if (prev.historyIndex <= 0) return
    const nextIndex = prev.historyIndex - 1
    const target = prev.history[nextIndex]
    if (target === undefined) return
    this.store.set({
      ...prev,
      activeKbId: target.kbId,
      activeTarget: target,
      historyIndex: nextIndex,
      selection: null,
    })
  }

  goForward(): void {
    const prev = this.store.getSnapshot()
    if (prev.historyIndex < 0 || prev.historyIndex >= prev.history.length - 1) return
    const nextIndex = prev.historyIndex + 1
    const target = prev.history[nextIndex]
    if (target === undefined) return
    this.store.set({
      ...prev,
      activeKbId: target.kbId,
      activeTarget: target,
      historyIndex: nextIndex,
      selection: null,
    })
  }

  setEditorMode(mode: 'wysiwyg' | 'mirror' | 'read'): void {
    const prev = this.store.getSnapshot()
    if (prev.editorMode === mode) return
    this.store.set({ ...prev, editorMode: mode })
  }

  toggleOutline(): void {
    const prev = this.store.getSnapshot()
    this.store.set({ ...prev, showOutline: !prev.showOutline })
  }

  toggleAiPanel(force?: boolean): void {
    const prev = this.store.getSnapshot()
    const next = force ?? !prev.showAiPanel
    if (prev.showAiPanel === next) return
    this.store.set({ ...prev, showAiPanel: next })
  }

  setSelection(selection: ActiveEditorSelection | null): void {
    const prev = this.store.getSnapshot()
    this.store.set({ ...prev, selection })
  }

  requestAiPrompt(prompt: string): void {
    const prev = this.store.getSnapshot()
    this.store.set({ ...prev, showAiPanel: true, pendingAiPrompt: prompt })
  }

  consumePendingAiPrompt(): string | null {
    const prev = this.store.getSnapshot()
    if (prev.pendingAiPrompt === null) return null
    this.store.set({ ...prev, pendingAiPrompt: null })
    return prev.pendingAiPrompt
  }

  /** Clear active target and prune history entries belonging to a removed knowledge base. */
  clearRemovedKb(kbId: KnowledgeBaseId): void {
    const prev = this.store.getSnapshot()
    const nextHistory = prev.history.filter(item => item.kbId !== kbId)
    const activeRemoved = prev.activeTarget !== null && prev.activeTarget.kbId === kbId
    const nextActiveKbId = prev.activeKbId === kbId ? null : prev.activeKbId
    if (!activeRemoved && nextActiveKbId === prev.activeKbId && nextHistory.length === prev.history.length) return
    const nextActive = activeRemoved ? null : prev.activeTarget
    const nextIndex = nextActive !== null ? nextHistory.lastIndexOf(nextActive) : nextHistory.length - 1
    this.store.set({
      ...prev,
      activeKbId: nextActiveKbId,
      activeTarget: nextActive,
      history: nextHistory,
      historyIndex: nextIndex,
      selection: activeRemoved ? null : prev.selection,
    })
  }

  /** Clear active target (and prune history) when a file or folder is deleted. */
  clearDeletedPath(kbId: KnowledgeBaseId, deletedPath: DocPath): void {
    const prev = this.store.getSnapshot()
    const matches = (target: KnowledgeNavTarget): boolean =>
      target.kbId === kbId && (target.path === deletedPath || target.path.startsWith(`${deletedPath}/`))
    const nextHistory = prev.history.filter(item => !matches(item))
    const activeRemoved = prev.activeTarget !== null && matches(prev.activeTarget)
    if (!activeRemoved && nextHistory.length === prev.history.length) return
    const nextActive = activeRemoved ? null : prev.activeTarget
    const nextIndex = nextActive !== null ? nextHistory.lastIndexOf(nextActive) : nextHistory.length - 1
    this.store.set({
      ...prev,
      activeTarget: nextActive,
      history: nextHistory,
      historyIndex: nextIndex,
      selection: activeRemoved ? null : prev.selection,
    })
  }

  /** Update active target and navigation history when a file or folder is renamed/moved. */
  renamePath(kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath): void {
    const prev = this.store.getSnapshot()
    const rewrite = (target: KnowledgeNavTarget): KnowledgeNavTarget => {
      if (target.kbId !== kbId) return target
      if (target.path === fromPath) return { ...target, path: toPath }
      if (target.path.startsWith(`${fromPath}/`)) {
        return { ...target, path: `${toPath}${target.path.slice(fromPath.length)}` as DocPath }
      }
      return target
    }
    const nextActive = prev.activeTarget !== null ? rewrite(prev.activeTarget) : null
    const nextHistory = prev.history.map(rewrite)
    this.store.set({
      ...prev,
      activeTarget: nextActive,
      history: nextHistory,
    })
  }
}
