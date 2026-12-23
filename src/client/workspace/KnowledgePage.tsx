import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-theme/client'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, KnowledgeFileKind, TreeNode } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { PickDirectory, SourceFileSaveResult } from '../desktop.ts'
import type { NS } from '../locales.ts'
import { PluginUpdateSidebarBar } from '../settings/PluginUpdateModal.tsx'
import type { ActiveEditorSelection, KnowledgeFolderReveal, KnowledgeNavigationState, KnowledgeNavTarget } from '../store.ts'
import { EditorPane } from './EditorPane.tsx'
import type {} from './KbAiSidebar.tsx'
import {
  isAbortError,
  isDocNotFoundError,
  useTransientNotice,
  type DocRefreshRequest,
  type DocumentRefreshOutcome,
  type SearchRefreshEvent,
  type SourceRefreshRequest,
} from './refresh-helpers.ts'
import { SearchPanel } from './SearchPanel.tsx'
import { SidebarTree } from './SidebarTree.tsx'
import { SourcePreviewPane } from './SourcePreviewPane.tsx'
import { TextEditorPane } from './TextEditorPane.tsx'
import { pruneExpandedFoldersOnDelete, rewriteExpandedFoldersOnMove } from './tree-actions.ts'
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
  readonly clearRemovedKb: (kbId: KnowledgeBaseId) => void
  readonly renamePath: (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => void
  readonly consumePendingRevealFolder: () => KnowledgeFolderReveal | null
}

/** Reactive Desktop/Host capability flags and connection generation tracked by the plugin apply scope. */
export interface KnowledgeDesktopState {
  readonly connectionGeneration: number
  readonly canPickDirectory: boolean
  readonly canSaveAs: boolean
}

/** Desktop/Host platform actions injected into {@link KnowledgePage}. */
export interface KnowledgeDesktopActions {
  readonly pickDirectory: PickDirectory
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

function folderExpansionKey(kbId: KnowledgeBaseId, folderPath: string): string {
  return `${kbId}:${folderPath}`
}

function kbIdOfExpansionKey(key: string): KnowledgeBaseId {
  const colon = key.indexOf(':')
  return (colon < 0 ? key : key.slice(0, colon)) as KnowledgeBaseId
}

type TreeRefreshScope =
  | 'expanded'
  | 'expanded-and-cached'
  | { readonly onlyKbId: KnowledgeBaseId }

/**
 * Knowledge Base workspace main panel (left multi-KB tree, center 3-mode Markdown editor / source preview, right AI slot).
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
  const [treesByKb, setTreesByKb] = useState<Readonly<Record<string, readonly TreeNode[]>>>({})
  const [treeErrorsByKb, setTreeErrorsByKb] = useState<Readonly<Record<string, string>>>({})
  const [loadingKbIds, setLoadingKbIds] = useState<ReadonlySet<KnowledgeBaseId>>(() => new Set())
  const [expandedKbs, setExpandedKbs] = useState<ReadonlySet<KnowledgeBaseId>>(() => new Set())
  const [expandedFolders, setExpandedFolders] = useState<ReadonlySet<string>>(() => new Set())
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [docRefreshRequest, setDocRefreshRequest] = useState<DocRefreshRequest | null>(null)
  const [sourceRefreshRequest, setSourceRefreshRequest] = useState<SourceRefreshRequest | null>(null)
  const [searchRefreshEvent, setSearchRefreshEvent] = useState<SearchRefreshEvent | null>(null)
  const [refreshingAll, setRefreshingAll] = useState(false)
  const [refreshingKbIds, setRefreshingKbIds] = useState<ReadonlySet<KnowledgeBaseId>>(() => new Set())
  const [refreshingDoc, setRefreshingDoc] = useState(false)
  const sidebarNotice = useTransientNotice(2000)
  const docNotice = useTransientNotice(2000)

  const kbsRef = useRef(kbs)
  kbsRef.current = kbs
  const treesByKbRef = useRef(treesByKb)
  treesByKbRef.current = treesByKb
  const expandedKbsRef = useRef(expandedKbs)
  expandedKbsRef.current = expandedKbs
  const refreshingAllRef = useRef(false)
  const refreshingKbIdsRef = useRef<Set<KnowledgeBaseId>>(new Set())
  const refreshingDocRef = useRef(false)
  const refreshSeqRef = useRef(0)
  const pendingDocRefreshRef = useRef<{
    readonly seq: number
    readonly resolve: (outcome: DocumentRefreshOutcome) => void
  } | null>(null)
  const treeReqSeqRef = useRef<Map<KnowledgeBaseId, number>>(new Map())
  const kbListReqSeqRef = useRef(0)
  const lifecycleAbortRef = useRef<AbortController | null>(null)
  const activeEditorFlushRef = useRef<(() => Promise<boolean>) | null>(null)

  const settlePendingDocRefresh = useCallback((seq: number, outcome: DocumentRefreshOutcome) => {
    const pending = pendingDocRefreshRef.current
    if (pending !== null && pending.seq === seq) {
      pendingDocRefreshRef.current = null
      pending.resolve(outcome)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    lifecycleAbortRef.current = controller
    return () => {
      controller.abort()
      if (lifecycleAbortRef.current === controller) {
        lifecycleAbortRef.current = null
      }
      if (pendingDocRefreshRef.current !== null) {
        const pending = pendingDocRefreshRef.current
        pendingDocRefreshRef.current = null
        pending.resolve('error')
      }
    }
  }, [])

  // Cancel any in-flight manual doc refresh waiter when switching documents.
  useEffect(() => {
    docNotice.clear()
    if (pendingDocRefreshRef.current !== null) {
      const pending = pendingDocRefreshRef.current
      pendingDocRefreshRef.current = null
      pending.resolve('error')
    }
  }, [navState.activeTarget?.kbId, navState.activeTarget?.path, docNotice.clear])

  const emitSearchRefresh = useCallback((kbId?: KnowledgeBaseId) => {
    refreshSeqRef.current += 1
    setSearchRefreshEvent({ seq: refreshSeqRef.current, kbId })
  }, [])

  const emitTargetRefresh = useCallback((target: KnowledgeNavTarget, mode: 'external' | 'manual'): number => {
    refreshSeqRef.current += 1
    const seq = refreshSeqRef.current
    if (target.fileKind === 'markdown' || target.fileKind === 'text') {
      setDocRefreshRequest({ seq, kbId: target.kbId, path: target.path, mode })
    } else {
      setSourceRefreshRequest({ seq, kbId: target.kbId, path: target.path })
    }
    return seq
  }, [])

  const loadKbTree = useCallback(async (kbId: KnowledgeBaseId): Promise<boolean> => {
    const signal = lifecycleAbortRef.current?.signal
    if (signal?.aborted) return false
    const seq = (treeReqSeqRef.current.get(kbId) ?? 0) + 1
    treeReqSeqRef.current.set(kbId, seq)
    setLoadingKbIds((prev) => {
      if (prev.has(kbId)) return prev
      const next = new Set(prev)
      next.add(kbId)
      return next
    })
    setTreeErrorsByKb((prev) => {
      if (!(kbId in prev)) return prev
      const next = { ...prev }
      delete next[kbId]
      return next
    })
    try {
      const nextTree = await api.getTree(kbId, signal)
      if (signal?.aborted || treeReqSeqRef.current.get(kbId) !== seq) return false
      setTreesByKb(prev => ({ ...prev, [kbId]: nextTree }))
      return true
    } catch (error: unknown) {
      if (signal?.aborted || isAbortError(error) || treeReqSeqRef.current.get(kbId) !== seq) return false
      const msg = error instanceof Error ? error.message : String(error)
      // Retain any previously loaded tree rather than collapsing failure into an empty-folder state.
      setTreeErrorsByKb(prev => ({ ...prev, [kbId]: msg }))
      if (treesByKbRef.current[kbId] !== undefined) {
        setErrorMessage(msg)
      }
      return false
    } finally {
      if (!signal?.aborted && treeReqSeqRef.current.get(kbId) === seq) {
        setLoadingKbIds((prev) => {
          if (!prev.has(kbId)) return prev
          const next = new Set(prev)
          next.delete(kbId)
          return next
        })
      }
    }
  }, [api])

  const expandKbPath = useCallback((kbId: KnowledgeBaseId, targetPath?: string, includeLeaf = false) => {
    setExpandedKbs((prev) => {
      if (prev.has(kbId)) return prev
      const next = new Set(prev)
      next.add(kbId)
      return next
    })
    if (targetPath !== undefined && targetPath !== '') {
      const parts = targetPath.split('/').filter(Boolean)
      const limit = includeLeaf ? parts.length : Math.max(0, parts.length - 1)
      if (limit > 0) {
        setExpandedFolders((prev) => {
          const next = new Set(prev)
          let current = ''
          for (let i = 0; i < limit; i += 1) {
            current = current === '' ? parts[i]! : `${current}/${parts[i]!}`
            next.add(folderExpansionKey(kbId, current))
          }
          return next
        })
      }
    }
    if (treesByKbRef.current[kbId] === undefined) {
      void loadKbTree(kbId)
    }
  }, [loadKbTree])

  const toggleKbExpanded = useCallback((kbId: KnowledgeBaseId) => {
    navActions.selectKb(kbId)
    const willExpand = !expandedKbsRef.current.has(kbId)
    setExpandedKbs((prev) => {
      const next = new Set(prev)
      if (next.has(kbId)) next.delete(kbId)
      else next.add(kbId)
      return next
    })
    if (willExpand && treesByKbRef.current[kbId] === undefined) {
      void loadKbTree(kbId)
    }
  }, [loadKbTree, navActions])

  const toggleFolderExpanded = useCallback((kbId: KnowledgeBaseId, folderPath: DocPath) => {
    navActions.selectKb(kbId)
    const key = folderExpansionKey(kbId, folderPath)
    setExpandedFolders((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [navActions])

  const refreshKbs = useCallback(async (
    selectId?: KnowledgeBaseId,
    options?: { readonly treeScope?: TreeRefreshScope },
  ): Promise<{ readonly list: readonly KnowledgeBaseSummary[]; readonly allTreesOk: boolean } | undefined> => {
    const signal = lifecycleAbortRef.current?.signal
    if (signal?.aborted) return undefined
    if (selectId !== undefined) {
      // Apply requested KB selection immediately so concurrent SSE refreshes preserve it.
      navActions.selectKb(selectId)
    }
    const seq = kbListReqSeqRef.current + 1
    kbListReqSeqRef.current = seq
    try {
      const list = await api.listKnowledgeBases(signal)
      if (signal?.aborted) return undefined
      const isLatestList = kbListReqSeqRef.current === seq
      if (isLatestList) {
        setKbs(list)
        const validIds = new Set(list.map(item => item.id))
        const availableIds = new Set(list.filter(item => item.available).map(item => item.id))

        for (const existingId of treeReqSeqRef.current.keys()) {
          if (!validIds.has(existingId)) {
            treeReqSeqRef.current.delete(existingId)
          }
        }

        const snap = latestNavRef.current
        const staleNavKbIds = new Set<KnowledgeBaseId>()
        if (snap.activeTarget !== null && !validIds.has(snap.activeTarget.kbId)) {
          staleNavKbIds.add(snap.activeTarget.kbId)
        }
        for (const item of snap.history) {
          if (!validIds.has(item.kbId)) {
            staleNavKbIds.add(item.kbId)
          }
        }
        for (const staleId of staleNavKbIds) {
          navActions.clearRemovedKb(staleId)
        }

        setExpandedKbs((prev) => {
          let changed = false
          const next = new Set<KnowledgeBaseId>()
          for (const id of prev) {
            if (validIds.has(id)) next.add(id)
            else changed = true
          }
          return changed ? next : prev
        })

        setExpandedFolders((prev) => {
          let changed = false
          const next = new Set<string>()
          for (const key of prev) {
            if (validIds.has(kbIdOfExpansionKey(key))) next.add(key)
            else changed = true
          }
          return changed ? next : prev
        })

        setTreesByKb((prev) => {
          let changed = false
          const next: Record<string, readonly TreeNode[]> = {}
          for (const [id, nodes] of Object.entries(prev)) {
            const kbId = id as KnowledgeBaseId
            if (validIds.has(kbId) && availableIds.has(kbId)) next[id] = nodes
            else changed = true
          }
          return changed ? next : prev
        })

        setTreeErrorsByKb((prev) => {
          let changed = false
          const next: Record<string, string> = {}
          for (const [id, err] of Object.entries(prev)) {
            if (validIds.has(id as KnowledgeBaseId)) next[id] = err
            else changed = true
          }
          return changed ? next : prev
        })

        const currentId = selectId ?? latestNavRef.current.activeKbId
        const valid = list.find(item => item.id === currentId)
        if (valid !== undefined) {
          navActions.selectKb(valid.id)
        } else if (list[0] !== undefined) {
          navActions.selectKb(list[0].id)
        } else {
          navActions.selectKb(null)
        }
      }

      const treeScope = options?.treeScope ?? 'expanded'
      const treeLoads: Promise<boolean>[] = []
      for (const item of list) {
        if (!item.available) continue
        let shouldLoad = false
        if (typeof treeScope === 'object') {
          shouldLoad = item.id === treeScope.onlyKbId
        } else if (treeScope === 'expanded-and-cached') {
          shouldLoad = expandedKbsRef.current.has(item.id) || treesByKbRef.current[item.id] !== undefined
        } else {
          shouldLoad = expandedKbsRef.current.has(item.id)
        }
        if (shouldLoad) {
          treeLoads.push(loadKbTree(item.id))
        }
      }
      const treeResults = await Promise.all(treeLoads)
      const allTreesOk = treeResults.every(Boolean)
      return { list, allTreesOk }
    } catch (error: unknown) {
      if (signal?.aborted || isAbortError(error) || kbListReqSeqRef.current !== seq) return undefined
      setErrorMessage(error instanceof Error ? error.message : String(error))
      return undefined
    }
  }, [api, loadKbTree, navActions])

  const handleRefreshAll = useCallback(async () => {
    const signal = lifecycleAbortRef.current?.signal
    if (signal?.aborted || refreshingAllRef.current) return
    refreshingAllRef.current = true
    setRefreshingAll(true)
    setErrorMessage(null)
    try {
      const result = await refreshKbs(undefined, { treeScope: 'expanded-and-cached' })
      if (signal?.aborted || result === undefined) return
      await api.reindex(undefined, signal, { force: false })
      if (signal?.aborted) return
      emitSearchRefresh()
      const target = latestNavRef.current.activeTarget
      if (target !== null) {
        emitTargetRefresh(target, 'external')
      }
      if (result.allTreesOk) {
        sidebarNotice.trigger()
      }
    } catch (error: unknown) {
      if (!signal?.aborted && !isAbortError(error)) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      refreshingAllRef.current = false
      if (!signal?.aborted) setRefreshingAll(false)
    }
  }, [api, emitSearchRefresh, emitTargetRefresh, refreshKbs, sidebarNotice.trigger])

  const handleRefreshKb = useCallback(async (kbId: KnowledgeBaseId) => {
    const signal = lifecycleAbortRef.current?.signal
    if (signal?.aborted || refreshingAllRef.current || refreshingKbIdsRef.current.has(kbId)) return
    refreshingKbIdsRef.current.add(kbId)
    setRefreshingKbIds(new Set(refreshingKbIdsRef.current))
    setErrorMessage(null)
    try {
      const result = await refreshKbs(undefined, { treeScope: { onlyKbId: kbId } })
      if (signal?.aborted || result === undefined) return
      const refreshedKb = result.list.find(item => item.id === kbId)
      if (refreshedKb !== undefined) {
        // Sync available KB or prune stale search entries when the folder is unavailable.
        await api.reindex(kbId, signal, { force: false })
        if (signal?.aborted) return
      }
      emitSearchRefresh(kbId)
      const target = latestNavRef.current.activeTarget
      if (target !== null && target.kbId === kbId) {
        emitTargetRefresh(target, 'external')
      }
      if (result.allTreesOk) {
        sidebarNotice.trigger()
      }
    } catch (error: unknown) {
      if (!signal?.aborted && !isAbortError(error)) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      refreshingKbIdsRef.current.delete(kbId)
      if (!signal?.aborted) setRefreshingKbIds(new Set(refreshingKbIdsRef.current))
    }
  }, [api, emitSearchRefresh, emitTargetRefresh, refreshKbs, sidebarNotice.trigger])

  const handleRefreshActiveDoc = useCallback(async () => {
    const signal = lifecycleAbortRef.current?.signal
    const target = latestNavRef.current.activeTarget
    if (signal?.aborted || target === null || refreshingDocRef.current) return
    refreshingDocRef.current = true
    setRefreshingDoc(true)
    docNotice.clear()
    setErrorMessage(null)
    try {
      try {
        await api.reindex(target.kbId, signal, { path: target.path, force: false })
      } catch (err: unknown) {
        if (signal?.aborted || isAbortError(err)) return
        // Only defer doc/not-found to the active editor/previewer so dirty-buffer protection runs cleanly.
        if (!isDocNotFoundError(err)) throw err
      }
      if (signal?.aborted) return
      const currentTarget = latestNavRef.current.activeTarget
      if (
        currentTarget === null
        || currentTarget.kbId !== target.kbId
        || currentTarget.path !== target.path
        || !kbsRef.current.some(item => item.id === target.kbId)
      ) {
        return
      }
      emitSearchRefresh(target.kbId)
      const outcome = await new Promise<DocumentRefreshOutcome>((resolve) => {
        const seq = emitTargetRefresh(target, 'manual')
        pendingDocRefreshRef.current = { seq, resolve }
      })
      if (signal?.aborted) return
      const afterTarget = latestNavRef.current.activeTarget
      if (
        outcome === 'synced'
        && afterTarget !== null
        && afterTarget.kbId === target.kbId
        && afterTarget.path === target.path
      ) {
        docNotice.trigger()
      }
    } catch (error: unknown) {
      if (!signal?.aborted && !isAbortError(error)) {
        setErrorMessage(error instanceof Error ? error.message : String(error))
      }
    } finally {
      refreshingDocRef.current = false
      if (!signal?.aborted) setRefreshingDoc(false)
    }
  }, [api, docNotice.clear, docNotice.trigger, emitSearchRefresh, emitTargetRefresh])

  useEffect(() => {
    void refreshKbs()
  }, [refreshKbs])

  // Auto-expand the containing KB and parent folders whenever a file is opened (including via search or kb:// links).
  useEffect(() => {
    const target = navState.activeTarget
    if (target === null) return
    expandKbPath(target.kbId, target.path, false)
  }, [navState.activeTarget, expandKbPath])

  const [pendingScrollFolderKey, setPendingScrollFolderKey] = useState<string | null>(null)

  // Consume and expand any folder reveal request from chat `@folder/` chips, then scroll it into view once loaded.
  useEffect(() => {
    if (navState.pendingRevealFolder === null) return
    const reveal = navActions.consumePendingRevealFolder()
    if (reveal === null) return
    expandKbPath(reveal.kbId, reveal.path, true)
    setPendingScrollFolderKey(folderExpansionKey(reveal.kbId, reveal.path))
  }, [navState.pendingRevealFolder, expandKbPath, navActions])

  useEffect(() => {
    if (pendingScrollFolderKey === null || typeof document === 'undefined') return
    const selector = `[data-omk-folder-row=${JSON.stringify(pendingScrollFolderKey)}]`
    const el = document.querySelector(selector)
    if (el === null) return
    el.scrollIntoView?.({ block: 'nearest' })
    setPendingScrollFolderKey(null)
  }, [pendingScrollFolderKey, treesByKb, expandedKbs, expandedFolders])

  // Re-sync KB list and expanded trees when DSH establishes a new Host connection generation
  // (e.g. Desktop wake from sleep or Host restart).
  useEffect(() => {
    if (desktopState.connectionGeneration === 0) return
    void refreshKbs()
  }, [desktopState.connectionGeneration, refreshKbs])

  useEffect(() => {
    return api.subscribeEvents((event) => {
      const snap = latestNavRef.current
      if (event.type === 'kb/changed') {
        if (event.reason === 'removed') {
          navActions.clearRemovedKb(event.kbId)
        }
        void refreshKbs()
      } else if (event.type === 'tree/changed') {
        if (expandedKbsRef.current.has(event.kbId) || treesByKbRef.current[event.kbId] !== undefined) {
          void loadKbTree(event.kbId)
        }
      } else if (
        event.type === 'doc/changed'
        && event.origin !== 'self'
        && snap.activeTarget !== null
        && event.kbId === snap.activeTarget.kbId
        && event.path === snap.activeTarget.path
      ) {
        emitTargetRefresh(snap.activeTarget, 'external')
      }
    })
  }, [api, emitTargetRefresh, loadKbTree, navActions, refreshKbs, desktopState.connectionGeneration])

  const handleOpenFile = useCallback((kbId: KnowledgeBaseId, path: DocPath, fileKind: KnowledgeFileKind) => {
    navActions.openTarget({ kbId, path, fileKind })
  }, [navActions])

  const handleTargetFileDeleted = useCallback((kbId: KnowledgeBaseId, path: DocPath) => {
    navActions.clearDeletedPath(kbId, path)
    void loadKbTree(kbId)
  }, [loadKbTree, navActions])

  const handleRegisterEditorFlush = useCallback((flush: () => Promise<boolean>): (() => void) => {
    activeEditorFlushRef.current = flush
    return () => {
      if (activeEditorFlushRef.current === flush) {
        activeEditorFlushRef.current = null
      }
    }
  }, [])

  const handleBeforeEntryMove = useCallback(async (kbId: KnowledgeBaseId, path: DocPath): Promise<boolean> => {
    const target = latestNavRef.current.activeTarget
    if (
      target === null
      || (target.fileKind !== 'markdown' && target.fileKind !== 'text')
      || target.kbId !== kbId
      || (target.path !== path && !target.path.startsWith(`${path}/`))
    ) {
      return true
    }
    if (activeEditorFlushRef.current === null) return true
    return await activeEditorFlushRef.current()
  }, [])

  const handleEntryDeleted = useCallback((kbId: KnowledgeBaseId, path: DocPath) => {
    navActions.clearDeletedPath(kbId, path)
    setExpandedFolders(prev => pruneExpandedFoldersOnDelete(prev, kbId, path))
  }, [navActions])

  const handleEntryRenamed = useCallback((kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => {
    navActions.renamePath(kbId, fromPath, toPath)
    setExpandedFolders(prev => rewriteExpandedFoldersOnMove(prev, kbId, fromPath, toPath))
  }, [navActions])

  const handleRefreshKbTree = useCallback(async (kbId: KnowledgeBaseId) => {
    await loadKbTree(kbId)
  }, [loadKbTree])

  const activeKb = kbs.find(item => item.id === navState.activeKbId) ?? null
  const activeTarget = navState.activeTarget
  const targetKb = activeTarget !== null ? (kbs.find(item => item.id === activeTarget.kbId) ?? null) : null
  const aiKb = targetKb ?? activeKb
  const canGoBack = navState.historyIndex > 0
  const canGoForward = navState.historyIndex >= 0 && navState.historyIndex < navState.history.length - 1

  const renderCenterPane = () => {
    if (activeTarget === null || targetKb === null) {
      return (
        <div className={css.emptyCenter}>
          <p>{t('selectDocPrompt')}</p>
        </div>
      )
    }
    const isRefreshingTarget = refreshingDoc || refreshingAll || refreshingKbIds.has(activeTarget.kbId)
    if (activeTarget.fileKind === 'markdown') {
      return (
        <EditorPane
          key={`${activeTarget.kbId}:${activeTarget.path}`}
          api={api}
          kbId={activeTarget.kbId}
          kbName={targetKb.name}
          docPath={activeTarget.path}
          targetLine={activeTarget.line}
          colorScheme={colorScheme}
          mode={navState.editorMode}
          showOutline={navState.showOutline}
          showAiPanel={navState.showAiPanel}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          refreshRequest={docRefreshRequest}
          refreshing={isRefreshingTarget}
          syncedNotice={docNotice.visible}
          t={t}
          onModeChange={mode => navActions.setEditorMode(mode)}
          onToggleOutline={() => navActions.toggleOutline()}
          onToggleAiPanel={() => navActions.toggleAiPanel()}
          onGoBack={() => navActions.goBack()}
          onGoForward={() => navActions.goForward()}
          onRefreshDoc={() => void handleRefreshActiveDoc()}
          onRefreshSettled={settlePendingDocRefresh}
          onFileDeleted={handleTargetFileDeleted}
          onRegisterFlushSave={handleRegisterEditorFlush}
          onSelectionChange={sel => navActions.setSelection(sel)}
          onOpenInternalLink={target => navActions.openTarget({
            kbId: activeTarget.kbId,
            path: target.path,
            fileKind: target.fileKind,
            line: target.line,
          })}
          onError={setErrorMessage}
        />
      )
    }
    if (activeTarget.fileKind === 'text') {
      return (
        <TextEditorPane
          key={`${activeTarget.kbId}:${activeTarget.path}`}
          api={api}
          kbId={activeTarget.kbId}
          kbName={targetKb.name}
          docPath={activeTarget.path}
          targetLine={activeTarget.line}
          showAiPanel={navState.showAiPanel}
          canGoBack={canGoBack}
          canGoForward={canGoForward}
          refreshRequest={docRefreshRequest}
          refreshing={isRefreshingTarget}
          syncedNotice={docNotice.visible}
          canSaveAs={desktopState.canSaveAs}
          onSaveSourceFile={desktop?.saveSourceFile}
          t={t}
          onToggleAiPanel={() => navActions.toggleAiPanel()}
          onGoBack={() => navActions.goBack()}
          onGoForward={() => navActions.goForward()}
          onRefreshDoc={() => void handleRefreshActiveDoc()}
          onRefreshSettled={settlePendingDocRefresh}
          onFileDeleted={handleTargetFileDeleted}
          onRegisterFlushSave={handleRegisterEditorFlush}
          onSelectionChange={sel => navActions.setSelection(sel)}
          onError={setErrorMessage}
        />
      )
    }
    return (
      <SourcePreviewPane
        key={`${activeTarget.kbId}:${activeTarget.path}`}
        api={api}
        kbId={activeTarget.kbId}
        kbName={targetKb.name}
        path={activeTarget.path}
        fileKind={activeTarget.fileKind}
        targetPage={activeTarget.page}
        targetSheet={activeTarget.sheet}
        targetRow={activeTarget.row}
        showAiPanel={navState.showAiPanel}
        canGoBack={canGoBack}
        canGoForward={canGoForward}
        refreshRequest={sourceRefreshRequest}
        refreshing={isRefreshingTarget}
        syncedNotice={docNotice.visible}
        canSaveAs={desktopState.canSaveAs}
        onSaveSourceFile={desktop?.saveSourceFile}
        t={t}
        onGoBack={() => navActions.goBack()}
        onGoForward={() => navActions.goForward()}
        onRefreshDoc={() => void handleRefreshActiveDoc()}
        onRefreshSettled={settlePendingDocRefresh}
        onFileDeleted={handleTargetFileDeleted}
        onToggleAiPanel={() => navActions.toggleAiPanel()}
        onCreateNoteWithAi={prompt => navActions.requestAiPrompt(prompt)}
        onError={setErrorMessage}
      />
    )
  }

  return (
    <div className={css.page} data-oh-my-knowledge-page="">
      {errorMessage !== null && (
        <div className={css.errorBanner} role="alert">
          <span>{errorMessage}</span>
          <Button variant="ghost" onClick={() => setErrorMessage(null)}>×</Button>
        </div>
      )}
      <div className={navState.showAiPanel && aiKb !== null ? `${css.workspace} ${css.workspaceWithAi}` : css.workspace}>
        <div className={css.leftColumn}>
          <SearchPanel
            api={api}
            activeKbId={navState.activeKbId}
            refreshEvent={searchRefreshEvent}
            t={t}
            onSelectHit={target => navActions.openTarget(target)}
          />
          <SidebarTree
            api={api}
            kbs={kbs}
            activeKbId={navState.activeKbId}
            activeTargetKbId={activeTarget?.kbId ?? null}
            activePath={activeTarget?.path ?? null}
            treesByKb={treesByKb}
            treeErrorsByKb={treeErrorsByKb}
            loadingKbIds={loadingKbIds}
            refreshingAll={refreshingAll}
            refreshingKbIds={refreshingKbIds}
            syncedNotice={sidebarNotice.visible}
            expandedKbs={expandedKbs}
            expandedFolders={expandedFolders}
            t={t}
            canPickDirectory={desktopState.canPickDirectory}
            onPickDirectory={desktop?.pickDirectory}
            onToggleKb={toggleKbExpanded}
            onToggleFolder={toggleFolderExpanded}
            onExpandKbPath={expandKbPath}
            onOpenFile={handleOpenFile}
            onRefreshKbs={async (selectId) => { await refreshKbs(selectId) }}
            onRefreshKbTree={handleRefreshKbTree}
            onRefreshAll={handleRefreshAll}
            onRefreshKb={handleRefreshKb}
            onKbRemoved={kbId => navActions.clearRemovedKb(kbId)}
            onBeforeEntryMove={handleBeforeEntryMove}
            onEntryDeleted={handleEntryDeleted}
            onEntryRenamed={handleEntryRenamed}
            onError={setErrorMessage}
          />
          <PluginUpdateSidebarBar api={api} t={t} />
        </div>
        <main className={css.centerColumn}>
          {renderCenterPane()}
        </main>
        {navState.showAiPanel && aiKb !== null && (
          <aside className={css.rightColumn}>
            {renderSlot('oh-my-knowledge.editor.sidebar', {
              kbId: aiKb.id,
              activeDocPath: activeTarget !== null && activeTarget.kbId === aiKb.id ? activeTarget.path : null,
              activeFileKind: activeTarget !== null && activeTarget.kbId === aiKb.id ? activeTarget.fileKind : null,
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
