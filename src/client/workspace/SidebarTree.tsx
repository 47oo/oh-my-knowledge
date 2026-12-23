import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import { Button, FileTypeIcon, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { lowerExtension } from '../../shared/path.ts'
import { formatKnowledgeBaseTags, normalizeManagedFolderName, parseKnowledgeBaseTags } from '../../shared/tags.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, KnowledgeFileKind, TreeNode } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import { basenameOfLocalPath, extractDroppedLocalFolder, folderLabel, type PickDirectory } from '../desktop.ts'
import type { NS } from '../locales.ts'
import { FolderPicker } from './FolderPicker.tsx'
import { KnowledgeGlyph, RefreshGlyph } from './KnowledgeIcon.tsx'
import {
  buildTreeContextMenuItems,
  collectMoveFolderOptions,
  composeMovedPath,
  countFolderDescendants,
  entryBasename,
  executeGuardedEntryMove,
  filterMoveFolderOptions,
  OMK_TREE_DRAG_MIME,
  parseTreeDragPayload,
  resolveEffectiveMoveTarget,
  siblingDirPrefix,
  validateMoveDestination,
  writeTreeDragData,
  type FolderDescendantStats,
  type TreeContextActionId,
  type TreeContextTarget,
  type TreeEntryDragPayload,
} from './tree-actions.ts'
import { TreeContextMenu } from './TreeContextMenu.tsx'
import css from './SidebarTree.module.css'

export interface SidebarTreeProps {
  readonly api: KnowledgeClientApi
  readonly kbs: readonly KnowledgeBaseSummary[]
  readonly activeKbId: KnowledgeBaseId | null
  readonly activeTargetKbId: KnowledgeBaseId | null
  readonly activePath: DocPath | null
  readonly treesByKb: Readonly<Record<string, readonly TreeNode[]>>
  readonly treeErrorsByKb: Readonly<Record<string, string>>
  readonly loadingKbIds: ReadonlySet<KnowledgeBaseId>
  readonly refreshingAll?: boolean
  readonly refreshingKbIds?: ReadonlySet<KnowledgeBaseId>
  readonly syncedNotice?: boolean
  readonly expandedKbs: ReadonlySet<KnowledgeBaseId>
  readonly expandedFolders: ReadonlySet<string>
  readonly t: TranslateNS<typeof NS>
  readonly canPickDirectory?: boolean
  readonly onPickDirectory?: PickDirectory
  readonly onToggleKb: (kbId: KnowledgeBaseId) => void
  readonly onToggleFolder: (kbId: KnowledgeBaseId, folderPath: DocPath) => void
  readonly onExpandKbPath: (kbId: KnowledgeBaseId, targetPath?: string, includeLeaf?: boolean) => void
  readonly onOpenFile: (kbId: KnowledgeBaseId, path: DocPath, fileKind: KnowledgeFileKind) => void
  readonly onRefreshKbs: (selectKbId?: KnowledgeBaseId) => Promise<void>
  readonly onRefreshKbTree: (kbId: KnowledgeBaseId) => Promise<void>
  readonly onRefreshAll?: () => Promise<void>
  readonly onRefreshKb?: (kbId: KnowledgeBaseId) => Promise<void>
  readonly onKbRemoved?: (kbId: KnowledgeBaseId) => void
  /** Pre-move hook returning `false` to abort the move (for example when saving an open editor fails or conflicts). */
  readonly onBeforeEntryMove?: (kbId: KnowledgeBaseId, path: DocPath) => Promise<boolean>
  readonly onEntryDeleted?: (kbId: KnowledgeBaseId, path: DocPath) => void
  readonly onEntryRenamed?: (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => void
  readonly onError: (message: string) => void
}

type ModalMode =
  | null
  | { readonly kind: 'create-kb' }
  | { readonly kind: 'mount-kb' }
  | { readonly kind: 'edit-kb'; readonly kb: KnowledgeBaseSummary }
  | { readonly kind: 'remove-kb'; readonly kb: KnowledgeBaseSummary }
  | { readonly kind: 'create-note'; readonly kbId: KnowledgeBaseId; readonly dirPrefix: string }
  | { readonly kind: 'create-folder'; readonly kbId: KnowledgeBaseId; readonly dirPrefix: string }
  | { readonly kind: 'rename'; readonly kbId: KnowledgeBaseId; readonly fromPath: DocPath }
  | { readonly kind: 'move'; readonly kbId: KnowledgeBaseId; readonly kbName: string; readonly fromPath: DocPath; readonly isFolder: boolean }
  | { readonly kind: 'delete'; readonly kbId: KnowledgeBaseId; readonly path: DocPath; readonly isFolder: boolean }

interface ContextMenuState {
  readonly target: TreeContextTarget
  readonly openMode: 'pointer' | 'keyboard'
  readonly point: { readonly x: number; readonly y: number }
  readonly returnFocusTo: HTMLElement | null
}

interface TreeDropHighlight {
  readonly kbId: KnowledgeBaseId
  readonly dirPath: string
  readonly valid: boolean
}

const SOURCE_ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.csv,.tsv,.ppt,.pptx'
const MAX_INLINE_KB_TAGS = 2
const HOVER_EXPAND_DELAY_MS = 500

function resolveDropHighlightClass(
  highlight: TreeDropHighlight | null,
  kbId: KnowledgeBaseId,
  dirPath: string,
): string | undefined {
  if (highlight === null || highlight.kbId !== kbId || highlight.dirPath !== dirPath) return undefined
  return highlight.valid ? css.rowDropValid : css.rowDropInvalid
}

function resolveModalTitle(modal: Exclude<ModalMode, null>, t: TranslateNS<typeof NS>): string {
  switch (modal.kind) {
    case 'create-kb': return t('createKb')
    case 'mount-kb': return t('mountKb')
    case 'edit-kb': return t('editKb')
    case 'remove-kb': return t('kbRemove')
    case 'create-note': return t('newNote')
    case 'create-folder': return t('newFolder')
    case 'rename': return t('rename')
    case 'move': return t('moveToTitle', { name: entryBasename(modal.fromPath) })
    case 'delete': return t('delete')
  }
}

function resolvePathInputPlaceholder(
  kind: 'create-note' | 'create-folder' | 'rename',
  t: TranslateNS<typeof NS>,
): string {
  switch (kind) {
    case 'create-note': return t('notePathPlaceholder')
    case 'create-folder': return t('folderPathPlaceholder')
    case 'rename': return t('renamePlaceholder')
  }
}

function resolveDeleteFolderStatsText(
  stats: FolderDescendantStats | null,
  t: TranslateNS<typeof NS>,
): string | null {
  if (stats === null) return null
  if (stats.files > 0 || stats.folders > 0) {
    return t('confirmDeleteFolderStats', {
      files: String(stats.files),
      folders: String(stats.folders),
    })
  }
  return t('confirmDeleteFolderEmpty')
}

/**
 * Normalize and validate user input from the "New note" modal, supporting both `/` and Windows `\` separators.
 * Rejects blank paths, trailing directory separators, and dot-prefixed segments hidden from the sidebar tree.
 * @param rawInput - raw text entered in the note path input.
 * @returns normalized `.md` relative target path and heading stem, or `null` when missing a visible filename.
 */
export function resolveCreateNoteInput(rawInput: string): { readonly targetPath: string; readonly titleStem: string } | null {
  const raw = rawInput.trim().replaceAll('\\', '/')
  if (raw === '' || raw.endsWith('/')) return null
  const targetPath = raw.toLowerCase().endsWith('.md') ? raw : `${raw}.md`
  const segments = targetPath.split('/').map(seg => seg.trim())
  if (segments.some(seg => seg === '' || seg.startsWith('.'))) return null
  const leaf = segments[segments.length - 1]?.replace(/\.md$/i, '').trim() ?? ''
  if (leaf === '') return null
  return { targetPath: segments.join('/'), titleStem: leaf }
}

/**
 * Normalize and validate user input from the "New folder" modal, supporting both `/` and Windows `\` separators.
 * Rejects blank paths, unchanged prefilled parent prefixes (`dirPrefix`), and dot-prefixed hidden segments.
 * @param rawInput - raw text entered in the folder path input.
 * @param dirPrefix - prefilled parent directory prefix (e.g. `""` at KB root or `"vol1/"` on a subfolder).
 * @returns normalized POSIX relative folder path, or `null` when no new visible folder segment was supplied.
 */
export function resolveCreateFolderInput(rawInput: string, dirPrefix: string): string | null {
  const normalizedPrefix = dirPrefix.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  const folderPath = rawInput.trim().replaceAll('\\', '/').replace(/^\/+|\/+$/g, '')
  if (folderPath === '' || folderPath === normalizedPrefix) return null
  const segments = folderPath.split('/').map(seg => seg.trim())
  if (segments.some(seg => seg === '' || seg.startsWith('.'))) return null
  return segments.join('/')
}

function buildKbTooltip(kb: KnowledgeBaseSummary): string {
  const lines = [kb.name]
  if (kb.tags.length > 0) lines.push(kb.tags.map(tag => `#${tag}`).join(' '))
  if (kb.description !== '') lines.push(kb.description)
  lines.push(kb.rootPath)
  return lines.join('\n')
}

function handleExpandableRowKeyDown(
  event: KeyboardEvent<HTMLDivElement>,
  isOpen: boolean,
  onToggle: () => void,
): void {
  if (event.target !== event.currentTarget) return
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    onToggle()
  } else if (event.key === 'ArrowRight' && !isOpen) {
    event.preventDefault()
    onToggle()
  } else if (event.key === 'ArrowLeft' && isOpen) {
    event.preventDefault()
    onToggle()
  }
}

/**
 * Left pane displaying all registered knowledge bases as top-level collapsible folders with inline tags,
 * per-KB actions, keyboard/ARIA tree navigation, on-demand tree expansion, and folder/file drag-and-drop.
 */
export function SidebarTree({
  api,
  kbs,
  activeKbId,
  activeTargetKbId,
  activePath,
  treesByKb,
  treeErrorsByKb,
  loadingKbIds,
  refreshingAll = false,
  refreshingKbIds,
  syncedNotice = false,
  expandedKbs,
  expandedFolders,
  t,
  canPickDirectory = false,
  onPickDirectory,
  onToggleKb,
  onToggleFolder,
  onExpandKbPath,
  onOpenFile,
  onRefreshKbs,
  onRefreshKbTree,
  onRefreshAll,
  onRefreshKb,
  onKbRemoved,
  onBeforeEntryMove,
  onEntryDeleted,
  onEntryRenamed,
  onError,
}: SidebarTreeProps) {
  const [modal, setModal] = useState<ModalMode>(null)
  const [nameInput, setNameInput] = useState('')
  const [tagsInput, setTagsInput] = useState('')
  const [descInput, setDescInput] = useState('')
  const [pathInput, setPathInput] = useState('')
  const [moveFilter, setMoveFilter] = useState('')
  const [moveTargetDir, setMoveTargetDir] = useState<string | null>(null)
  const [deleteDiskFiles, setDeleteDiskFiles] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [dragOverSidebar, setDragOverSidebar] = useState(false)
  const [dragOverKbId, setDragOverKbId] = useState<KnowledgeBaseId | null>(null)
  const [draggingEntry, setDraggingEntry] = useState<TreeEntryDragPayload | null>(null)
  const [treeDropHighlight, setTreeDropHighlight] = useState<TreeDropHighlight | null>(null)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)
  const uploadTargetRef = useRef<{ readonly kbId: KnowledgeBaseId; readonly dirPath: string } | null>(null)
  const draggingEntryRef = useRef<TreeEntryDragPayload | null>(null)
  const hoverExpandTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const hoverExpandKeyRef = useRef<string | null>(null)
  const inFlightMoveRef = useRef(false)

  const parsedTagsPreview = useMemo(() => parseKnowledgeBaseTags(tagsInput), [tagsInput])
  const derivedMountName = useMemo(() => basenameOfLocalPath(pathInput), [pathInput])

  const clearHoverExpandTimer = useCallback(() => {
    if (hoverExpandTimerRef.current !== null) {
      clearTimeout(hoverExpandTimerRef.current)
      hoverExpandTimerRef.current = null
    }
    hoverExpandKeyRef.current = null
  }, [])

  useEffect(() => clearHoverExpandTimer, [clearHoverExpandTimer])

  const resetInternalDragState = useCallback(() => {
    clearHoverExpandTimer()
    draggingEntryRef.current = null
    setDraggingEntry(null)
    setTreeDropHighlight(null)
  }, [clearHoverExpandTimer])

  const isInternalTreeDrag = useCallback((dataTransfer: DataTransfer): boolean => {
    if (draggingEntryRef.current !== null) return true
    return Array.from(dataTransfer.types ?? []).includes(OMK_TREE_DRAG_MIME)
  }, [])

  const moveFolderOptions = useMemo(() => {
    if (modal?.kind !== 'move') return []
    return collectMoveFolderOptions(treesByKb[modal.kbId] ?? [], {
      kbId: modal.kbId,
      path: modal.fromPath,
      isFolder: modal.isFolder,
    })
  }, [modal, treesByKb])

  const moveRootLabel = modal?.kind === 'move'
    ? t('moveRootFolder', { name: folderLabel(modal.kbName) })
    : ''

  const filteredMoveFolderOptions = useMemo(() => {
    if (modal?.kind !== 'move') return []
    return filterMoveFolderOptions(moveFolderOptions, moveFilter, moveRootLabel)
  }, [modal, moveFolderOptions, moveFilter, moveRootLabel])

  const effectiveMoveTargetDir = useMemo(() => {
    if (modal?.kind !== 'move') return null
    return resolveEffectiveMoveTarget(filteredMoveFolderOptions, moveTargetDir)
  }, [modal, filteredMoveFolderOptions, moveTargetDir])

  const deleteFolderStats = useMemo(() => {
    if (modal?.kind !== 'delete' || !modal.isFolder) return null
    return countFolderDescendants(treesByKb[modal.kbId] ?? [], modal.path)
  }, [modal, treesByKb])
  const deleteFolderStatsText = resolveDeleteFolderStatsText(deleteFolderStats, t)

  const openModal = (
    next: ModalMode,
    prefill?: { readonly name?: string; readonly path?: string; readonly tags?: string; readonly desc?: string },
  ) => {
    setContextMenu(null)
    setNameInput(prefill?.name ?? '')
    setTagsInput(
      prefill?.tags
        ?? (next?.kind === 'edit-kb' ? formatKnowledgeBaseTags(next.kb.tags) : ''),
    )
    setDescInput(
      prefill?.desc
        ?? (next?.kind === 'edit-kb' ? next.kb.description : ''),
    )
    setPathInput(
      prefill?.path
        ?? (
          next?.kind === 'rename'
            ? next.fromPath
            : next?.kind === 'create-note' || next?.kind === 'create-folder'
              ? next.dirPrefix
              : ''
        ),
    )
    if (next?.kind === 'move') {
      const options = collectMoveFolderOptions(treesByKb[next.kbId] ?? [], {
        kbId: next.kbId,
        path: next.fromPath,
        isFolder: next.isFolder,
      })
      const firstValid = options.find(opt => !opt.disabled)
      setMoveFilter('')
      setMoveTargetDir(firstValid !== undefined ? firstValid.dirPath : null)
    } else {
      setMoveFilter('')
      setMoveTargetDir(null)
    }
    setDeleteDiskFiles(false)
    setModalError(null)
    setModal(next)
  }

  const performEntryMove = async (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: string): Promise<'moved' | 'aborted' | 'busy'> => {
    if (inFlightMoveRef.current) return 'busy'
    inFlightMoveRef.current = true
    try {
      const result = await executeGuardedEntryMove({
        kbId,
        fromPath,
        toPath,
        beforeMove: onBeforeEntryMove,
        moveEntry: (targetKbId, src, dest) => api.moveEntry(targetKbId, src, dest),
        onRenamed: onEntryRenamed,
        refreshTree: onRefreshKbTree,
      })
      return result.status
    } finally {
      inFlightMoveRef.current = false
    }
  }

  const handleUploadFiles = async (kbId: KnowledgeBaseId, files: FileList | readonly File[], dirPath = '') => {
    const list = Array.from(files)
    if (list.length === 0) return
    try {
      let lastUploaded: { path: DocPath; fileKind: KnowledgeFileKind } | undefined
      for (const file of list) {
        const res = await api.uploadSourceFile(kbId, dirPath, file)
        lastUploaded = { path: res.path, fileKind: res.fileKind }
      }
      onExpandKbPath(kbId, lastUploaded?.path, false)
      await onRefreshKbTree(kbId)
      if (lastUploaded !== undefined) {
        onOpenFile(kbId, lastUploaded.path, lastUploaded.fileKind)
      }
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }

  const triggerUpload = (kbId: KnowledgeBaseId, dirPath = '') => {
    uploadTargetRef.current = { kbId, dirPath }
    uploadInputRef.current?.click()
  }

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    let target = uploadTargetRef.current
    if (target === null && activeKbId !== null) {
      target = { kbId: activeKbId, dirPath: '' }
    }
    if (event.target.files && target !== null) {
      void handleUploadFiles(target.kbId, event.target.files, target.dirPath)
    }
    event.target.value = ''
  }

  const handleSidebarDrop = (event: DragEvent<HTMLDivElement>) => {
    if (isInternalTreeDrag(event.dataTransfer)) {
      resetInternalDragState()
      return
    }
    event.preventDefault()
    setDragOverSidebar(false)
    setDragOverKbId(null)
    const droppedFolder = extractDroppedLocalFolder(event.dataTransfer)
    if (droppedFolder !== null) {
      openModal({ kind: 'mount-kb' }, { path: droppedFolder.rootPath })
      return
    }
    if (event.dataTransfer.files.length > 0 && activeKbId !== null) {
      void handleUploadFiles(activeKbId, event.dataTransfer.files)
    }
  }

  const handleKbSectionDrop = (kb: KnowledgeBaseSummary, event: DragEvent<HTMLDivElement>) => {
    if (isInternalTreeDrag(event.dataTransfer)) {
      resetInternalDragState()
      return
    }
    event.preventDefault()
    event.stopPropagation()
    setDragOverSidebar(false)
    setDragOverKbId(null)
    const droppedFolder = extractDroppedLocalFolder(event.dataTransfer)
    if (droppedFolder !== null) {
      openModal({ kind: 'mount-kb' }, { path: droppedFolder.rootPath })
      return
    }
    if (kb.available && event.dataTransfer.files.length > 0) {
      void handleUploadFiles(kb.id, event.dataTransfer.files)
    }
  }

  const scheduleHoverExpand = (kbId: KnowledgeBaseId, dirPath: string, isCurrentlyExpanded: boolean) => {
    if (isCurrentlyExpanded) {
      clearHoverExpandTimer()
      return
    }
    const key = `${kbId}:${dirPath}`
    if (hoverExpandKeyRef.current === key) return
    clearHoverExpandTimer()
    hoverExpandKeyRef.current = key
    hoverExpandTimerRef.current = setTimeout(() => {
      hoverExpandTimerRef.current = null
      hoverExpandKeyRef.current = null
      onExpandKbPath(kbId, dirPath === '' ? undefined : dirPath, true)
    }, HOVER_EXPAND_DELAY_MS)
  }

  const handleTreeEntryDragStart = (
    event: DragEvent<HTMLDivElement>,
    payload: TreeEntryDragPayload,
  ) => {
    event.stopPropagation()
    setContextMenu(null)
    draggingEntryRef.current = payload
    setDraggingEntry(payload)
    setTreeDropHighlight(null)
    writeTreeDragData(event.dataTransfer, payload)
  }

  const handleTreeTargetDragOver = (
    event: DragEvent<HTMLDivElement>,
    targetKbId: KnowledgeBaseId,
    targetDirPath: string,
    isCurrentlyExpanded: boolean,
  ) => {
    if (!isInternalTreeDrag(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    const source = draggingEntryRef.current
    if (source === null) {
      event.dataTransfer.dropEffect = 'none'
      return
    }
    const validation = validateMoveDestination(source, { kbId: targetKbId, dirPath: targetDirPath })
    event.dataTransfer.dropEffect = validation.valid ? 'move' : 'none'
    setTreeDropHighlight((prev) => {
      if (prev !== null && prev.kbId === targetKbId && prev.dirPath === targetDirPath && prev.valid === validation.valid) {
        return prev
      }
      return { kbId: targetKbId, dirPath: targetDirPath, valid: validation.valid }
    })
    if (validation.valid) {
      scheduleHoverExpand(targetKbId, targetDirPath, isCurrentlyExpanded)
    } else {
      clearHoverExpandTimer()
    }
  }

  const handleTreeTargetDragLeave = (
    event: DragEvent<HTMLDivElement>,
    targetKbId: KnowledgeBaseId,
    targetDirPath: string,
  ) => {
    if (!isInternalTreeDrag(event.dataTransfer)) return
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setTreeDropHighlight(prev =>
      prev !== null && prev.kbId === targetKbId && prev.dirPath === targetDirPath ? null : prev,
    )
    if (hoverExpandKeyRef.current === `${targetKbId}:${targetDirPath}`) {
      clearHoverExpandTimer()
    }
  }

  const handleTreeTargetDrop = (
    event: DragEvent<HTMLDivElement>,
    targetKbId: KnowledgeBaseId,
    targetDirPath: string,
  ) => {
    if (!isInternalTreeDrag(event.dataTransfer)) return
    event.preventDefault()
    event.stopPropagation()
    const rawTransfer = (() => {
      try {
        return event.dataTransfer.getData(OMK_TREE_DRAG_MIME)
      } catch (_readErr) {
        return ''
      }
    })()
    const source = draggingEntryRef.current ?? parseTreeDragPayload(rawTransfer)
    resetInternalDragState()
    if (source === null) return
    const validation = validateMoveDestination(source, { kbId: targetKbId, dirPath: targetDirPath })
    if (!validation.valid) return
    void performEntryMove(source.kbId, source.path, validation.destinationPath).catch((error: unknown) => {
      onError(error instanceof Error ? error.message : String(error))
    })
  }

  const openContextMenuAt = (
    event: ReactMouseEvent<HTMLDivElement>,
    target: TreeContextTarget,
  ) => {
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({
      target,
      openMode: 'pointer',
      point: { x: event.clientX, y: event.clientY },
      returnFocusTo: event.currentTarget,
    })
  }

  const openContextMenuFromKeyboard = (
    event: KeyboardEvent<HTMLDivElement>,
    target: TreeContextTarget,
  ): boolean => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) {
      return false
    }
    event.preventDefault()
    event.stopPropagation()
    const rect = event.currentTarget.getBoundingClientRect()
    setContextMenu({
      target,
      openMode: 'keyboard',
      point: { x: rect.left + Math.min(rect.width * 0.5, 120), y: rect.bottom },
      returnFocusTo: event.currentTarget,
    })
    return true
  }

  const closeContextMenu = useCallback(() => {
    setContextMenu(null)
  }, [])

  const contextMenuItems = useMemo(() => {
    if (contextMenu === null) return []
    return buildTreeContextMenuItems(contextMenu.target, t)
  }, [contextMenu, t])

  const handleContextAction = (target: TreeContextTarget, actionId: TreeContextActionId) => {

    if (target.kind === 'kb') {
      switch (actionId) {
        case 'new-note':
          openModal({ kind: 'create-note', kbId: target.kb.id, dirPrefix: '' })
          return
        case 'new-folder':
          openModal({ kind: 'create-folder', kbId: target.kb.id, dirPrefix: '' })
          return
        case 'upload-source':
          triggerUpload(target.kb.id, '')
          return
        case 'refresh-kb':
          void (onRefreshKb ? onRefreshKb(target.kb.id) : onRefreshKbTree(target.kb.id))
          return
        case 'edit-kb':
          openModal({ kind: 'edit-kb', kb: target.kb })
          return
        case 'remove-kb':
          openModal({ kind: 'remove-kb', kb: target.kb })
          return
        default:
          return
      }
    }

    if (target.kind === 'folder') {
      switch (actionId) {
        case 'new-note':
          openModal({ kind: 'create-note', kbId: target.kbId, dirPrefix: `${target.path}/` })
          return
        case 'new-folder':
          openModal({ kind: 'create-folder', kbId: target.kbId, dirPrefix: `${target.path}/` })
          return
        case 'upload-source':
          triggerUpload(target.kbId, target.path)
          return
        case 'rename':
          openModal({ kind: 'rename', kbId: target.kbId, fromPath: target.path })
          return
        case 'move':
          openModal({
            kind: 'move',
            kbId: target.kbId,
            kbName: target.kbName,
            fromPath: target.path,
            isFolder: true,
          })
          return
        case 'delete':
          openModal({ kind: 'delete', kbId: target.kbId, path: target.path, isFolder: true })
          return
        default:
          return
      }
    }

    const prefix = siblingDirPrefix(target.path)
    switch (actionId) {
      case 'new-note':
        openModal({ kind: 'create-note', kbId: target.kbId, dirPrefix: prefix })
        return
      case 'new-folder':
        openModal({ kind: 'create-folder', kbId: target.kbId, dirPrefix: prefix })
        return
      case 'rename':
        openModal({ kind: 'rename', kbId: target.kbId, fromPath: target.path })
        return
      case 'move':
        openModal({
          kind: 'move',
          kbId: target.kbId,
          kbName: target.kbName,
          fromPath: target.path,
          isFolder: false,
        })
        return
      case 'delete':
        openModal({ kind: 'delete', kbId: target.kbId, path: target.path, isFolder: false })
        return
      default:
        return
    }
  }

  const submitMoveTo = async (
    moveModal: Extract<ModalMode, { readonly kind: 'move' }>,
    targetDir: string | null,
  ) => {
    if (submitting) return
    setModalError(null)
    if (targetDir === null) {
      setModalError(t('moveErrorSameDir'))
      return
    }
    const validation = validateMoveDestination(
      { kbId: moveModal.kbId, path: moveModal.fromPath, isFolder: moveModal.isFolder },
      { kbId: moveModal.kbId, dirPath: targetDir },
    )
    if (!validation.valid) {
      setModalError(validation.reason === 'into-self' ? t('moveErrorIntoSelf') : t('moveErrorSameDir'))
      return
    }
    setSubmitting(true)
    try {
      const outcome = await performEntryMove(moveModal.kbId, moveModal.fromPath, validation.destinationPath)
      if (outcome !== 'busy') {
        setModal(null)
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      setModalError(msg)
      onError(msg)
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitModal = async () => {
    if (modal === null || submitting) return
    if (modal.kind === 'move') {
      await submitMoveTo(modal, effectiveMoveTargetDir)
      return
    }
    setModalError(null)

    if (modal.kind === 'create-kb') {
      if (normalizeManagedFolderName(nameInput) === null) {
        setModalError(t('kbErrorNameRequired'))
        return
      }
    } else if (modal.kind === 'mount-kb') {
      if (pathInput.trim() === '') {
        setModalError(t('kbErrorPathRequired'))
        return
      }
    }

    setSubmitting(true)
    try {
      if (modal.kind === 'create-kb') {
        const created = await api.createKnowledgeBase({
          name: nameInput.trim(),
          tags: tagsInput,
          description: descInput.trim(),
        })
        setModal(null)
        await onRefreshKbs(created.id)
      } else if (modal.kind === 'mount-kb') {
        const mounted = await api.mountKnowledgeBase({
          rootPath: pathInput,
          tags: tagsInput,
          description: descInput.trim(),
        })
        setModal(null)
        await onRefreshKbs(mounted.id)
      } else if (modal.kind === 'edit-kb') {
        await api.updateKnowledgeBase({
          kbId: modal.kb.id,
          tags: tagsInput,
          description: descInput.trim(),
        })
        setModal(null)
        await onRefreshKbs(modal.kb.id)
      } else if (modal.kind === 'remove-kb') {
        await api.removeKnowledgeBase(modal.kb.id, modal.kb.kind === 'managed' && deleteDiskFiles)
        onKbRemoved?.(modal.kb.id)
        setModal(null)
        await onRefreshKbs()
      } else if (modal.kind === 'create-note') {
        const resolved = resolveCreateNoteInput(pathInput)
        if (resolved === null) {
          setModalError(t('notePathPlaceholder'))
          return
        }
        const created = await api.createMarkdown(modal.kbId, resolved.targetPath, `# ${resolved.titleStem}\n\n`)
        onExpandKbPath(modal.kbId, created.path, false)
        setModal(null)
        await onRefreshKbTree(modal.kbId)
        onOpenFile(modal.kbId, created.path, 'markdown')
      } else if (modal.kind === 'create-folder') {
        const folderInput = resolveCreateFolderInput(pathInput, modal.dirPrefix)
        if (folderInput === null) {
          setModalError(t('folderPathPlaceholder'))
          return
        }
        const created = await api.createFolder(modal.kbId, folderInput)
        onExpandKbPath(modal.kbId, created.path, true)
        setModal(null)
        await onRefreshKbTree(modal.kbId)
      } else if (modal.kind === 'rename') {
        const outcome = await performEntryMove(modal.kbId, modal.fromPath, pathInput.trim())
        if (outcome !== 'busy') {
          setModal(null)
        }
      } else if (modal.kind === 'delete') {
        const deleted = await api.deleteEntry(modal.kbId, modal.path, modal.isFolder)
        onEntryDeleted?.(modal.kbId, deleted.path)
        setModal(null)
        await onRefreshKbTree(modal.kbId)
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      setModalError(msg)
      onError(msg)
    } finally {
      setSubmitting(false)
    }
  }

  const renderKbMetadataFields = (autofocusTags: boolean) => (
    <>
      <label className={css.field}>
        <span>{t('kbTagsLabel')}</span>
        <Input
          {...(autofocusTags ? { 'data-modal-autofocus': '' } : {})}
          value={tagsInput}
          onChange={e => setTagsInput(e.target.value)}
          placeholder={t('kbTagsPlaceholder')}
        />
        <span className={css.fieldHint}>{t('kbTagsHint')}</span>
        {parsedTagsPreview.length > 0 && (
          <div className={css.tagPreviewRow}>
            {parsedTagsPreview.map(tag => (
              <span key={tag} className={css.kbTag}>{tag}</span>
            ))}
          </div>
        )}
      </label>
      <label className={css.field}>
        <span>{t('kbDescLabel')}</span>
        <Input
          value={descInput}
          onChange={e => setDescInput(e.target.value)}
          placeholder={t('kbDescPlaceholder')}
        />
      </label>
    </>
  )

  const renderNodes = (kb: KnowledgeBaseSummary, nodes: readonly TreeNode[], depth: number) =>
    nodes.map((node) => {
      const kbId = kb.id
      if (node.kind === 'folder') {
        const isOpen = expandedFolders.has(`${kbId}:${node.path}`)
        const isContextTarget = contextMenu?.target.kind === 'folder'
          && contextMenu.target.kbId === kbId
          && contextMenu.target.path === node.path
        const isDraggingThis = draggingEntry !== null
          && draggingEntry.kbId === kbId
          && draggingEntry.path === node.path
        const dropHighlightClass = resolveDropHighlightClass(treeDropHighlight, kbId, node.path)
        const folderTarget: TreeContextTarget = { kind: 'folder', kbId, kbName: kb.name, path: node.path }
        return (
          <div key={node.path}>
            <div
              className={[
                css.row,
                isContextTarget ? css.rowContextOpen : '',
                isDraggingThis ? css.rowDragging : '',
                dropHighlightClass,
              ].filter(Boolean).join(' ')}
              role="treeitem"
              tabIndex={0}
              aria-expanded={isOpen}
              draggable
              data-omk-folder-row={`${kbId}:${node.path}`}
              style={{ '--omk-depth-indent': `${8 + depth * 14}px` } as CSSProperties}
              onClick={() => onToggleFolder(kbId, node.path)}
              onContextMenu={e => openContextMenuAt(e, folderTarget)}
              onDragStart={e => handleTreeEntryDragStart(e, { kbId, path: node.path, isFolder: true })}
              onDragEnd={resetInternalDragState}
              onDragOver={e => handleTreeTargetDragOver(e, kbId, node.path, isOpen)}
              onDragLeave={e => handleTreeTargetDragLeave(e, kbId, node.path)}
              onDrop={e => handleTreeTargetDrop(e, kbId, node.path)}
              onKeyDown={(e) => {
                if (openContextMenuFromKeyboard(e, folderTarget)) return
                handleExpandableRowKeyDown(e, isOpen, () => onToggleFolder(kbId, node.path))
              }}
            >
              <span className={css.chevron}>{isOpen ? '▾' : '▸'}</span>
              <FileTypeIcon kind="folder" size={16} />
              <span className={css.rowLabel} title={node.path}>{node.name}</span>
              <span className={css.rowActions} onClick={e => e.stopPropagation()}>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('newNote')}
                  aria-label={t('newNote')}
                  onClick={() => openModal({ kind: 'create-note', kbId, dirPrefix: `${node.path}/` })}
                >
                  +
                </button>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('newFolder')}
                  aria-label={t('newFolder')}
                  onClick={() => openModal({ kind: 'create-folder', kbId, dirPrefix: `${node.path}/` })}
                >
                  /
                </button>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('rename')}
                  aria-label={t('rename')}
                  onClick={() => openModal({ kind: 'rename', kbId, fromPath: node.path })}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('delete')}
                  aria-label={t('delete')}
                  onClick={() => openModal({ kind: 'delete', kbId, path: node.path, isFolder: true })}
                >
                  ×
                </button>
              </span>
            </div>
            {isOpen && (
              <div role="group">
                {renderNodes(kb, node.children, depth + 1)}
              </div>
            )}
          </div>
        )
      }

      const isActive = activeTargetKbId === kbId && activePath === node.path
      const isContextTarget = contextMenu?.target.kind === 'file'
        && contextMenu.target.kbId === kbId
        && contextMenu.target.path === node.path
      const isDraggingThis = draggingEntry !== null
        && draggingEntry.kbId === kbId
        && draggingEntry.path === node.path
      const fileTarget: TreeContextTarget = { kind: 'file', kbId, kbName: kb.name, path: node.path }
      let fileKindBadge: string = node.fileKind
      if (node.fileKind === 'file' || node.fileKind === 'image') {
        const extLabel = lowerExtension(node.name).slice(1)
        if (extLabel !== '') fileKindBadge = extLabel
      }
      return (
        <div
          key={node.path}
          className={[
            css.row,
            isActive ? css.rowActive : '',
            isContextTarget ? css.rowContextOpen : '',
            isDraggingThis ? css.rowDragging : '',
          ].filter(Boolean).join(' ')}
          role="treeitem"
          tabIndex={0}
          aria-selected={isActive}
          draggable
          style={{ '--omk-depth-indent': `${20 + depth * 14}px` } as CSSProperties}
          onClick={() => onOpenFile(kbId, node.path, node.fileKind)}
          onContextMenu={e => openContextMenuAt(e, fileTarget)}
          onDragStart={e => handleTreeEntryDragStart(e, { kbId, path: node.path, isFolder: false })}
          onDragEnd={resetInternalDragState}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return
            if (openContextMenuFromKeyboard(e, fileTarget)) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              onOpenFile(kbId, node.path, node.fileKind)
            }
          }}
        >
          <FileTypeIcon path={node.name} size={16} />
          <span className={css.rowLabel} title={node.path}>{node.name}</span>
          {node.readOnly && <span className={css.kindTag}>{fileKindBadge}</span>}
          <span className={css.rowActions} onClick={e => e.stopPropagation()}>
            <button
              type="button"
              className={css.miniBtn}
              title={t('rename')}
              aria-label={t('rename')}
              onClick={() => openModal({ kind: 'rename', kbId, fromPath: node.path })}
            >
              ✎
            </button>
            <button
              type="button"
              className={css.miniBtn}
              title={t('delete')}
              aria-label={t('delete')}
              onClick={() => openModal({ kind: 'delete', kbId, path: node.path, isFolder: false })}
            >
              ×
            </button>
          </span>
        </div>
      )
    })

  return (
    <aside
      className={`${css.sidebar} ${dragOverSidebar && dragOverKbId === null ? css.dropActive : ''}`}
      onDragOver={(e) => {
        if (isInternalTreeDrag(e.dataTransfer)) return
        e.preventDefault()
        setDragOverSidebar(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOverSidebar(false)
          setDragOverKbId(null)
        }
      }}
      onDrop={handleSidebarDrop}
    >
      <div className={css.kbHeader}>
        <div className={css.headerTitleGroup}>
          <span className={css.headerTitle}>{t('pageHeading')}</span>
          {kbs.length > 0 && <span className={css.headerCount}>{kbs.length}</span>}
          {syncedNotice && !refreshingAll && (
            <span className={css.syncedStatus} role="status">{t('refreshed')}</span>
          )}
        </div>
        <div className={css.headerActions}>
          <Button
            variant="ghost"
            disabled={refreshingAll}
            onClick={() => void (onRefreshAll ? onRefreshAll() : onRefreshKbs())}
            title={refreshingAll ? t('refreshing') : t('refreshAll')}
            aria-label={refreshingAll ? t('refreshing') : t('refreshAll')}
            data-omk-refresh-all=""
          >
            <RefreshGlyph size={14} spinning={refreshingAll} />
          </Button>
          <Button variant="ghost" onClick={() => openModal({ kind: 'create-kb' })} title={t('createKb')} aria-label={t('createKb')}>+</Button>
          <Button variant="ghost" onClick={() => openModal({ kind: 'mount-kb' })} title={t('mountKb')} aria-label={t('mountKb')}>
            <FileTypeIcon kind="folder" size={14} />
          </Button>
        </div>
      </div>

      <input
        ref={uploadInputRef}
        className={css.hiddenInput}
        type="file"
        multiple
        accept={SOURCE_ACCEPT}
        onChange={handleFileInputChange}
      />

      <div className={css.treeScroll} role="tree" aria-label={t('pageHeading')}>
        {kbs.length === 0 ? (
          <div className={css.empty}>{t('noKbDesc')}</div>
        ) : (
          kbs.map((kb) => {
            const isOpen = expandedKbs.has(kb.id)
            const isActiveKb = activeKbId === kb.id
            const kbTree = treesByKb[kb.id]
            const kbTreeError = treeErrorsByKb[kb.id]
            const isLoading = loadingKbIds.has(kb.id)
            const isRefreshingKb = refreshingAll || (refreshingKbIds?.has(kb.id) ?? false)
            const visibleTags = kb.tags.slice(0, MAX_INLINE_KB_TAGS)
            const extraTagCount = kb.tags.length - visibleTags.length
            const isKbContextTarget = contextMenu?.target.kind === 'kb' && contextMenu.target.kb.id === kb.id
            const kbDropHighlightClass = resolveDropHighlightClass(treeDropHighlight, kb.id, '')
            const kbTarget: TreeContextTarget = { kind: 'kb', kb }
            return (
              <div
                key={kb.id}
                className={`${css.kbSection} ${dragOverKbId === kb.id ? css.kbDropTarget : ''}`}
                onDragOver={(e) => {
                  if (isInternalTreeDrag(e.dataTransfer)) return
                  e.preventDefault()
                  e.stopPropagation()
                  setDragOverSidebar(true)
                  setDragOverKbId(kb.id)
                }}
                onDragLeave={(e) => {
                  if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setDragOverKbId(prev => (prev === kb.id ? null : prev))
                  }
                }}
                onDrop={e => handleKbSectionDrop(kb, e)}
              >
                <div
                  className={[
                    css.row,
                    css.kbRow,
                    isActiveKb ? css.kbRowActive : '',
                    !kb.available ? css.kbRowUnavailable : '',
                    isKbContextTarget ? css.rowContextOpen : '',
                    kbDropHighlightClass,
                  ].filter(Boolean).join(' ')}
                  role="treeitem"
                  tabIndex={0}
                  aria-expanded={isOpen}
                  aria-selected={isActiveKb}
                  style={{ '--omk-depth-indent': '6px' } as CSSProperties}
                  title={buildKbTooltip(kb)}
                  onClick={() => onToggleKb(kb.id)}
                  onContextMenu={e => openContextMenuAt(e, kbTarget)}
                  onDragOver={e => handleTreeTargetDragOver(e, kb.id, '', isOpen)}
                  onDragLeave={e => handleTreeTargetDragLeave(e, kb.id, '')}
                  onDrop={e => handleTreeTargetDrop(e, kb.id, '')}
                  onKeyDown={(e) => {
                    if (openContextMenuFromKeyboard(e, kbTarget)) return
                    handleExpandableRowKeyDown(e, isOpen, () => onToggleKb(kb.id))
                  }}
                >
                  <span className={css.chevron}>{isOpen ? '▾' : '▸'}</span>
                  <KnowledgeGlyph size={15} />
                  <span className={css.kbName}>{folderLabel(kb.name)}</span>
                  {visibleTags.length > 0 && (
                    <span className={css.kbTags}>
                      {visibleTags.map(tag => (
                        <span key={tag} className={css.kbTag}>{tag}</span>
                      ))}
                      {extraTagCount > 0 && (
                        <span className={css.kbTagMore}>+{extraTagCount}</span>
                      )}
                    </span>
                  )}
                  {!kb.available && <span className={css.unavailableBadge}>!</span>}
                  <span
                    className={isRefreshingKb ? `${css.rowActions} ${css.rowActionsVisible}` : css.rowActions}
                    onClick={e => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className={css.miniBtn}
                      disabled={isRefreshingKb}
                      title={isRefreshingKb ? t('refreshing') : t('refreshKb')}
                      aria-label={isRefreshingKb ? t('refreshing') : t('refreshKb')}
                      data-omk-refresh-kb={kb.id}
                      onClick={() => void (onRefreshKb ? onRefreshKb(kb.id) : onRefreshKbTree(kb.id))}
                    >
                      <RefreshGlyph size={12} spinning={isRefreshingKb} />
                    </button>
                    {kb.available && (
                      <>
                        <button
                          type="button"
                          className={css.miniBtn}
                          title={t('newNote')}
                          aria-label={t('newNote')}
                          onClick={() => openModal({ kind: 'create-note', kbId: kb.id, dirPrefix: '' })}
                        >
                          +
                        </button>
                        <button
                          type="button"
                          className={css.miniBtn}
                          title={t('newFolder')}
                          aria-label={t('newFolder')}
                          onClick={() => openModal({ kind: 'create-folder', kbId: kb.id, dirPrefix: '' })}
                        >
                          /
                        </button>
                        <button
                          type="button"
                          className={css.miniBtn}
                          title={t('uploadSource')}
                          aria-label={t('uploadSource')}
                          onClick={() => triggerUpload(kb.id, '')}
                        >
                          ↑
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={css.miniBtn}
                      title={t('editKb')}
                      aria-label={t('editKb')}
                      onClick={() => openModal({ kind: 'edit-kb', kb })}
                    >
                      ✎
                    </button>
                    <button
                      type="button"
                      className={css.miniBtn}
                      title={t('kbRemove')}
                      aria-label={t('kbRemove')}
                      onClick={() => openModal({ kind: 'remove-kb', kb })}
                    >
                      ×
                    </button>
                  </span>
                </div>

                {isOpen && (
                  <div className={css.kbChildren} role="group">
                    {!kb.available ? (
                      <div className={css.kbNotice}>{t('kbUnavailable')}: {kb.rootPath}</div>
                    ) : isLoading && kbTree === undefined ? (
                      <div className={css.kbNotice}>{t('treeLoading')}</div>
                    ) : kbTree === undefined && kbTreeError !== undefined ? (
                      <div className={css.kbErrorRow} role="alert">
                        <span className={css.kbErrorText}>{t('treeLoadError', { message: kbTreeError })}</span>
                        <button
                          type="button"
                          className={css.retryBtn}
                          onClick={() => void onRefreshKbTree(kb.id)}
                        >
                          {t('retry')}
                        </button>
                      </div>
                    ) : (kbTree ?? []).length === 0 ? (
                      <div className={css.kbNotice}>{t('emptyTree')}</div>
                    ) : (
                      renderNodes(kb, kbTree!, 1)
                    )}
                  </div>
                )}
              </div>
            )
          })
        )}
      </div>

      <TreeContextMenu
        open={contextMenu !== null}
        openMode={contextMenu?.openMode ?? 'pointer'}
        point={contextMenu?.point ?? null}
        items={contextMenuItems}
        ariaLabel={t('contextMenuLabel')}
        returnFocusTo={contextMenu?.returnFocusTo ?? null}
        onSelect={(actionId) => {
          if (contextMenu !== null) {
            handleContextAction(contextMenu.target, actionId)
          }
        }}
        onClose={closeContextMenu}
      />

      {modal !== null && (
        <Modal
          open
          onClose={() => setModal(null)}
          closeLabel={t('cancel')}
          title={resolveModalTitle(modal, t)}
        >
          <form
            className={css.modalBody}
            onSubmit={(e) => {
              e.preventDefault()
              void handleSubmitModal()
            }}
          >
            {modal.kind === 'create-kb' && (
              <>
                <label className={css.field}>
                  <span>{t('kbNameLabel')}</span>
                  <Input
                    data-modal-autofocus=""
                    value={nameInput}
                    onChange={(e) => {
                      setNameInput(e.target.value)
                      setModalError(null)
                    }}
                    placeholder={t('kbNamePlaceholder')}
                  />
                </label>
                {renderKbMetadataFields(false)}
              </>
            )}

            {modal.kind === 'mount-kb' && (
              <>
                <div className={css.field}>
                  <span>{t('kbPathLabel')}</span>
                  <div className={css.pathRow}>
                    <Input
                      aria-label={t('kbPathLabel')}
                      data-modal-autofocus=""
                      value={pathInput}
                      onChange={(e) => {
                        setPathInput(e.target.value)
                        setModalError(null)
                      }}
                      placeholder={t('kbPathPlaceholder')}
                    />
                    {canPickDirectory && onPickDirectory !== undefined && (
                      <FolderPicker
                        t={t}
                        pickDirectory={onPickDirectory}
                        disabled={submitting}
                        onPicked={path => {
                          setPathInput(path)
                          setModalError(null)
                        }}
                      />
                    )}
                  </div>
                  {derivedMountName !== '' && (
                    <span className={css.derivedNameHint}>
                      {t('kbDerivedNameHint', { name: folderLabel(derivedMountName) })}
                    </span>
                  )}
                </div>
                {renderKbMetadataFields(false)}
              </>
            )}

            {modal.kind === 'edit-kb' && (
              <>
                <div className={css.editKbMeta}>
                  <span className={css.editKbName}>{modal.kb.name}</span>
                  <span className={css.editKbPath}>{modal.kb.rootPath}</span>
                </div>
                {renderKbMetadataFields(true)}
              </>
            )}

            {(modal.kind === 'create-note' || modal.kind === 'create-folder' || modal.kind === 'rename') && (
              <label className={css.field}>
                <Input
                  data-modal-autofocus=""
                  value={pathInput}
                  onChange={(e) => {
                    setPathInput(e.target.value)
                    setModalError(null)
                  }}
                  placeholder={resolvePathInputPlaceholder(modal.kind, t)}
                />
              </label>
            )}

            {modal.kind === 'remove-kb' && (
              <>
                <p>
                  {modal.kb.kind === 'managed'
                    ? t('kbRemoveConfirmManaged', { name: modal.kb.name })
                    : t('kbRemoveConfirmMounted', { name: modal.kb.name })}
                </p>
                {modal.kb.kind === 'managed' && (
                  <label className={css.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={deleteDiskFiles}
                      onChange={e => setDeleteDiskFiles(e.target.checked)}
                    />
                    <span>{t('kbAlsoDeleteDisk')}</span>
                  </label>
                )}
              </>
            )}

            {modal.kind === 'move' && (
              <>
                <Input
                  data-modal-autofocus=""
                  value={moveFilter}
                  onChange={(e) => {
                    setMoveFilter(e.target.value)
                    setModalError(null)
                  }}
                  placeholder={t('moveSearchPlaceholder')}
                  aria-label={t('moveSearchPlaceholder')}
                />
                <div className={css.moveFolderList} role="listbox" aria-label={t('moveTo')}>
                  {filteredMoveFolderOptions.length === 0 ? (
                    <div className={css.moveEmpty}>{t('moveNoMatchingFolders')}</div>
                  ) : (
                    filteredMoveFolderOptions.map((opt) => {
                      const isSelected = !opt.disabled && effectiveMoveTargetDir === opt.dirPath
                      const label = opt.dirPath === '' ? moveRootLabel : opt.name
                      return (
                        <button
                          key={opt.dirPath || '__root__'}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          disabled={opt.disabled}
                          className={`${css.moveFolderOption} ${isSelected ? css.moveFolderOptionSelected : ''}`}
                          style={{ '--omk-depth-indent': `${8 + opt.depth * 14}px` } as CSSProperties}
                          title={opt.dirPath || moveRootLabel}
                          onClick={() => {
                            if (opt.disabled) return
                            setMoveTargetDir(opt.dirPath)
                            setModalError(null)
                          }}
                          onDoubleClick={() => {
                            if (opt.disabled || submitting) return
                            setMoveTargetDir(opt.dirPath)
                            void submitMoveTo(modal, opt.dirPath)
                          }}
                        >
                          {opt.dirPath === '' ? <KnowledgeGlyph size={14} /> : <FileTypeIcon kind="folder" size={14} />}
                          <span className={css.moveFolderName}>{label}</span>
                          {moveFilter.trim() !== '' && opt.dirPath !== '' && opt.dirPath !== opt.name && (
                            <span className={css.moveFolderPathHint}>{opt.dirPath}</span>
                          )}
                          {opt.disabledReason === 'same-directory' && (
                            <span className={css.moveFolderBadge}>{t('moveCurrentLocationBadge')}</span>
                          )}
                        </button>
                      )
                    })
                  )}
                </div>
                {effectiveMoveTargetDir !== null && (
                  <div className={css.movePreview}>
                    {t('moveTargetPreview', { path: composeMovedPath(modal.fromPath, effectiveMoveTargetDir) })}
                  </div>
                )}
              </>
            )}

            {modal.kind === 'delete' && modal.isFolder && (
              <div className={css.deleteFolderConfirm}>
                <p className={css.deleteWarningText}>
                  {t('confirmDeleteFolder', { path: modal.path })}
                </p>
                {deleteFolderStatsText !== null && (
                  <p className={css.deleteStatsNote}>{deleteFolderStatsText}</p>
                )}
              </div>
            )}

            {modal.kind === 'delete' && !modal.isFolder && (
              <p>{t('confirmDeleteFile', { path: modal.path })}</p>
            )}

            {modalError !== null && (
              <div className={css.modalError} role="alert">{modalError}</div>
            )}

            <div className={css.modalFooter}>
              <Button variant="ghost" onClick={() => setModal(null)}>{t('cancel')}</Button>
              <Button
                variant="primary"
                type="submit"
                className={modal.kind === 'delete' ? css.dangerSubmitBtn : undefined}
                disabled={submitting || (modal.kind === 'move' && effectiveMoveTargetDir === null)}
              >
                {modal.kind === 'delete' ? t('delete') : t('confirm')}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </aside>
  )
}
