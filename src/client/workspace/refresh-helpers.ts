import { useCallback, useEffect, useRef, useState } from 'react'
import type { DocPath, DocVersion, KnowledgeBaseId } from '../../shared/types.ts'
import { KbClientError } from '../api.ts'

/** Target-scoped refresh request delivered from KnowledgePage to EditorPane. */
export interface DocRefreshRequest {
  readonly seq: number
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly mode: 'external' | 'manual'
}

/** Target-scoped refresh request delivered from KnowledgePage to SourcePreviewPane. */
export interface SourceRefreshRequest {
  readonly seq: number
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
}

/** Search panel re-query trigger optionally scoped to a single knowledge base. */
export interface SearchRefreshEvent {
  readonly seq: number
  readonly kbId?: KnowledgeBaseId
}

/** Settlement outcome reported by document/preview panes after handling a refresh request. */
export type DocumentRefreshOutcome = 'synced' | 'conflict' | 'deleted' | 'error'

/** Disk snapshot captured when an external modification conflicts with unsaved edits. */
export interface DiskDocSnapshot {
  readonly content: string
  readonly version: DocVersion
}

/** Discriminated conflict state for the Markdown editor. */
export type EditorConflictState =
  | { readonly reason: 'modified'; readonly disk: DiskDocSnapshot | null }
  | { readonly reason: 'unsaved-refresh'; readonly disk: DiskDocSnapshot }
  | { readonly reason: 'deleted' }

/** Discriminated save/sync state for the Markdown editor. */
export type EditorSaveState =
  | { readonly status: 'saved' }
  | { readonly status: 'dirty' }
  | { readonly status: 'saving' }
  | { readonly status: 'conflict'; readonly conflict: EditorConflictState }

/** Pure decision returned when reconciling a fresh disk read against current editor state. */
export type DiskReadReconciliation =
  | { readonly kind: 'reload'; readonly content: string; readonly version: DocVersion }
  | { readonly kind: 'assets-only' }
  | { readonly kind: 'keep-dirty' }
  | { readonly kind: 'conflict'; readonly conflict: EditorConflictState }

/** Pure decision returned when a disk read during refresh fails. */
export type DiskReadErrorReconciliation =
  | { readonly kind: 'file-deleted' }
  | { readonly kind: 'conflict-deleted' }
  | { readonly kind: 'error'; readonly message: string }
  | { readonly kind: 'ignore' }

/**
 * Check whether an error represents an aborted fetch/operation.
 * @param error - caught error value.
 * @returns true when the error is an AbortError.
 */
export function isAbortError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'name' in error && error.name === 'AbortError'
}

/**
 * Check whether an error is a typed `doc/not-found` client error.
 * @param error - caught error value.
 * @returns true when the host reported the document no longer exists.
 */
export function isDocNotFoundError(error: unknown): boolean {
  return error instanceof KbClientError && error.code === 'doc/not-found'
}

/**
 * Decide how the Markdown editor should reconcile a freshly read disk document without losing edits.
 * @param params - current dirty flag, loaded version, fresh disk snapshot, and refresh trigger mode.
 * @returns deterministic reconciliation action.
 */
export function resolveDiskReadReconciliation(params: {
  readonly dirty: boolean
  readonly currentVersion: DocVersion | undefined
  readonly fresh: DiskDocSnapshot
  readonly mode: 'external' | 'manual'
}): DiskReadReconciliation {
  const diskChanged = params.fresh.version !== params.currentVersion
  if (!params.dirty) {
    if (diskChanged || params.mode === 'manual') {
      return { kind: 'reload', content: params.fresh.content, version: params.fresh.version }
    }
    return { kind: 'assets-only' }
  }
  if (diskChanged) {
    return { kind: 'conflict', conflict: { reason: 'modified', disk: params.fresh } }
  }
  if (params.mode === 'manual') {
    return { kind: 'conflict', conflict: { reason: 'unsaved-refresh', disk: params.fresh } }
  }
  return { kind: 'keep-dirty' }
}

/**
 * Decide how the Markdown editor should handle a failed disk read during external or manual refresh.
 * Surfaces `kb/path-unavailable` and `kb/not-found` errors even during external/sidebar refreshes.
 * @param params - current dirty flag, refresh trigger mode, and caught error.
 * @returns deterministic error-handling action.
 */
export function resolveDiskReadErrorReconciliation(params: {
  readonly dirty: boolean
  readonly mode: 'external' | 'manual'
  readonly error: unknown
}): DiskReadErrorReconciliation {
  if (isDocNotFoundError(params.error)) {
    return params.dirty ? { kind: 'conflict-deleted' } : { kind: 'file-deleted' }
  }
  const isFatalKbError = params.error instanceof KbClientError
    && (params.error.code === 'kb/path-unavailable' || params.error.code === 'kb/not-found')
  if (params.mode === 'manual' || isFatalKbError) {
    const message = params.error instanceof Error ? params.error.message : String(params.error)
    return { kind: 'error', message }
  }
  return { kind: 'ignore' }
}

/**
 * Determine whether a search refresh event should trigger a new query in SearchPanel.
 * @param params - current query, search scope, selected KB, and incoming refresh event.
 * @returns true when the current search results could be affected by the event.
 */
export function shouldRefreshSearchPanel(params: {
  readonly query: string
  readonly scope: 'current' | 'all'
  readonly activeKbId: KnowledgeBaseId | null
  readonly event: SearchRefreshEvent | null | undefined
}): boolean {
  if (params.event === null || params.event === undefined || params.event.seq <= 0) return false
  if (params.query.trim() === '') return false
  if (params.event.kbId === undefined) return true
  if (params.scope === 'all') return true
  return params.activeKbId === params.event.kbId
}

/**
 * Manage a self-clearing transient notice boolean with automatic unmount timer cleanup.
 * @param durationMs - visibility duration in milliseconds (default 2000ms).
 * @returns current notice flag and trigger/clear callbacks.
 */
export function useTransientNotice(durationMs = 2000): {
  readonly visible: boolean
  readonly trigger: () => void
  readonly clear: () => void
} {
  const [visible, setVisible] = useState(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const clear = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    setVisible(false)
  }, [])

  const trigger = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    setVisible(true)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setVisible(false)
    }, durationMs)
  }, [durationMs])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [])

  return { visible, trigger, clear }
}
