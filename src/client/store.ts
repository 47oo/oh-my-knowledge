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

/** Folder reveal request used when navigating to a KB directory from a chat mention chip. */
export interface KnowledgeFolderReveal {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly seq: number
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
  /** Latest directory reveal target requested from outside the sidebar tree (e.g. chat `@folder/` chip). */
  readonly pendingRevealFolder: KnowledgeFolderReveal | null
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
      showAiPanel: false,
      selection: null,
      pendingAiPrompt: null,
      pendingRevealFolder: null,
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
      pendingRevealFolder: null,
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

  /**
   * Select a KB and request expanding a specific directory inside its sidebar tree.
   * @param kbId - target knowledge base identifier.
   * @param path - normalized relative directory path inside the knowledge base.
   */
  revealFolder(kbId: KnowledgeBaseId, path: DocPath): void {
    const prev = this.store.getSnapshot()
    const nextSeq = (prev.pendingRevealFolder?.seq ?? 0) + 1
    this.store.set({
      ...prev,
      activeKbId: kbId,
      pendingRevealFolder: { kbId, path, seq: nextSeq },
    })
  }

  /**
   * Consume the latest pending directory reveal request so switching panels will not re-expand it.
   * @returns consumed folder reveal request, or `null` when none is pending.
   */
  consumePendingRevealFolder(): KnowledgeFolderReveal | null {
    const prev = this.store.getSnapshot()
    if (prev.pendingRevealFolder === null) return null
    this.store.set({ ...prev, pendingRevealFolder: null })
    return prev.pendingRevealFolder
  }

  /** Clear active target and prune history entries belonging to a removed knowledge base. */
  clearRemovedKb(kbId: KnowledgeBaseId): void {
    const prev = this.store.getSnapshot()
    const nextHistory = prev.history.filter(item => item.kbId !== kbId)
    const activeRemoved = prev.activeTarget !== null && prev.activeTarget.kbId === kbId
    const nextActiveKbId = prev.activeKbId === kbId ? null : prev.activeKbId
    const nextReveal = prev.pendingRevealFolder?.kbId === kbId ? null : prev.pendingRevealFolder
    if (
      !activeRemoved
      && nextActiveKbId === prev.activeKbId
      && nextHistory.length === prev.history.length
      && nextReveal === prev.pendingRevealFolder
    ) {
      return
    }
    const nextActive = activeRemoved ? null : prev.activeTarget
    const nextIndex = nextActive !== null ? nextHistory.lastIndexOf(nextActive) : nextHistory.length - 1
    this.store.set({
      ...prev,
      activeKbId: nextActiveKbId,
      activeTarget: nextActive,
      history: nextHistory,
      historyIndex: nextIndex,
      selection: activeRemoved ? null : prev.selection,
      pendingRevealFolder: nextReveal,
    })
  }

  /** Clear active target (and prune history) when a file or folder is deleted. */
  clearDeletedPath(kbId: KnowledgeBaseId, deletedPath: DocPath): void {
    const prev = this.store.getSnapshot()
    const matchesPath = (targetKbId: KnowledgeBaseId, targetPath: DocPath): boolean =>
      targetKbId === kbId && (targetPath === deletedPath || targetPath.startsWith(`${deletedPath}/`))
    const matches = (target: KnowledgeNavTarget): boolean => matchesPath(target.kbId, target.path)
    const nextHistory = prev.history.filter(item => !matches(item))
    const activeRemoved = prev.activeTarget !== null && matches(prev.activeTarget)
    let nextReveal = prev.pendingRevealFolder
    if (nextReveal !== null && matchesPath(nextReveal.kbId, nextReveal.path)) {
      nextReveal = null
    }
    if (!activeRemoved && nextHistory.length === prev.history.length && nextReveal === prev.pendingRevealFolder) return
    const nextActive = activeRemoved ? null : prev.activeTarget
    const nextIndex = nextActive !== null ? nextHistory.lastIndexOf(nextActive) : nextHistory.length - 1
    this.store.set({
      ...prev,
      activeTarget: nextActive,
      history: nextHistory,
      historyIndex: nextIndex,
      selection: activeRemoved ? null : prev.selection,
      pendingRevealFolder: nextReveal,
    })
  }

  /** Update active target and navigation history when a file or folder is renamed/moved. */
  renamePath(kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath): void {
    const prev = this.store.getSnapshot()
    const rewritePath = (targetKbId: KnowledgeBaseId, targetPath: DocPath): DocPath => {
      if (targetKbId !== kbId) return targetPath
      if (targetPath === fromPath) return toPath
      if (targetPath.startsWith(`${fromPath}/`)) {
        return `${toPath}${targetPath.slice(fromPath.length)}` as DocPath
      }
      return targetPath
    }
    const rewrite = (target: KnowledgeNavTarget): KnowledgeNavTarget => {
      const nextPath = rewritePath(target.kbId, target.path)
      return nextPath === target.path ? target : { ...target, path: nextPath }
    }
    const nextActive = prev.activeTarget !== null ? rewrite(prev.activeTarget) : null
    const nextHistory = prev.history.map(rewrite)
    let nextReveal = prev.pendingRevealFolder
    if (nextReveal !== null) {
      const rewritten = rewritePath(nextReveal.kbId, nextReveal.path)
      if (rewritten !== nextReveal.path) {
        nextReveal = { ...nextReveal, path: rewritten }
      }
    }
    this.store.set({
      ...prev,
      activeTarget: nextActive,
      history: nextHistory,
      pendingRevealFolder: nextReveal,
    })
  }
}
