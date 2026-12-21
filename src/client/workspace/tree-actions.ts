import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, TreeNode } from '../../shared/types.ts'
import type { NS } from '../locales.ts'

/** Custom DataTransfer MIME type distinguishing internal tree drag-and-drop from external OS file/folder drops. */
export const OMK_TREE_DRAG_MIME = 'application/x-omk-tree-entry'

/** Source entry being moved via the Move modal or in-tree drag-and-drop. */
export interface TreeEntryDragPayload {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly isFolder: boolean
}

/** Validation failure reason when moving a file or folder to a destination directory. */
export type MoveInvalidReason = 'different-kb' | 'same-directory' | 'into-self'

/** Validation result for moving a tree entry into a target directory. */
export type MoveValidationResult =
  | { readonly valid: true; readonly destinationPath: DocPath }
  | { readonly valid: false; readonly reason: MoveInvalidReason }

/** One selectable (or disabled) destination directory entry in the "Move to..." modal. */
export interface MoveFolderOption {
  /** Target directory path relative to KB root (`""` represents KB root). */
  readonly dirPath: string
  /** Display name (`""` for KB root; rendered with localized root label). */
  readonly name: string
  /** Indentation level (`0` for KB root, `1+` for nested subfolders). */
  readonly depth: number
  /** Whether selecting this directory is disallowed for the current move source. */
  readonly disabled: boolean
  readonly disabledReason?: MoveInvalidReason
}

/** Visible descendant counts inside a folder node in the sidebar tree. */
export interface FolderDescendantStats {
  readonly files: number
  readonly folders: number
}

/** Context-menu target node discriminated by kind. */
export type TreeContextTarget =
  | { readonly kind: 'kb'; readonly kb: KnowledgeBaseSummary }
  | { readonly kind: 'folder'; readonly kbId: KnowledgeBaseId; readonly kbName: string; readonly path: DocPath }
  | { readonly kind: 'file'; readonly kbId: KnowledgeBaseId; readonly kbName: string; readonly path: DocPath }

/** Action identifier emitted when activating a context-menu row. */
export type TreeContextActionId =
  | 'new-note'
  | 'new-folder'
  | 'upload-source'
  | 'refresh-kb'
  | 'edit-kb'
  | 'remove-kb'
  | 'rename'
  | 'move'
  | 'delete'

/** One rendered entry in the tree right-click context menu. */
export type TreeContextMenuEntry =
  | {
    readonly type: 'item'
    readonly id: TreeContextActionId
    readonly label: string
    readonly disabled?: boolean
    readonly danger?: boolean
  }
  | {
    readonly type: 'separator'
    readonly id: string
  }

/**
 * Return the POSIX parent directory of a relative knowledge-base path (`""` for top-level entries).
 * @param path - normalized POSIX relative path.
 * @returns parent directory path without trailing slash, or `""` for KB root.
 */
export function parentDirectoryOf(path: DocPath): string {
  const clean = path.replace(/\/+$/u, '')
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? '' : clean.slice(0, idx)
}

/**
 * Return the prefilled directory prefix (`""` or `"dir/"`) for creating a sibling next to `path`.
 * @param path - normalized POSIX relative path of a file.
 * @returns prefix ready for create-note / create-folder modals.
 */
export function siblingDirPrefix(path: DocPath): string {
  const parent = parentDirectoryOf(path)
  return parent === '' ? '' : `${parent}/`
}

/**
 * Extract the leaf filename or folder name from a normalized relative path.
 * @param path - normalized POSIX relative path.
 * @returns leaf segment.
 */
export function entryBasename(path: DocPath): string {
  const clean = path.replace(/\/+$/u, '')
  const idx = clean.lastIndexOf('/')
  return idx < 0 ? clean : clean.slice(idx + 1)
}

/**
 * Compute the resulting relative path after moving `fromPath` into `targetDir`.
 * @param fromPath - source relative file or folder path.
 * @param targetDir - destination directory relative to KB root (`""` for root).
 * @returns destination relative path preserving the source leaf name.
 */
export function composeMovedPath(fromPath: DocPath, targetDir: string): DocPath {
  const cleanDir = targetDir.replace(/^\/+|\/+$/gu, '')
  const leaf = entryBasename(fromPath)
  return (cleanDir === '' ? leaf : `${cleanDir}/${leaf}`) as DocPath
}

/**
 * Validate whether `source` may be moved into `target` within the same knowledge base.
 * Rejects cross-KB moves, moves into the entry's current parent directory, and moves of a folder into itself or a descendant.
 * @param source - file or folder being moved.
 * @param target - destination KB and relative directory (`""` for KB root).
 * @returns validation outcome with computed destination path when valid.
 */
export function validateMoveDestination(
  source: TreeEntryDragPayload,
  target: { readonly kbId: KnowledgeBaseId; readonly dirPath: string },
): MoveValidationResult {
  if (source.kbId !== target.kbId) {
    return { valid: false, reason: 'different-kb' }
  }
  const cleanDir = target.dirPath.replace(/^\/+|\/+$/gu, '')
  if (source.isFolder && (cleanDir === source.path || cleanDir.startsWith(`${source.path}/`))) {
    return { valid: false, reason: 'into-self' }
  }
  if (parentDirectoryOf(source.path) === cleanDir) {
    return { valid: false, reason: 'same-directory' }
  }
  return { valid: true, destinationPath: composeMovedPath(source.path, cleanDir) }
}

/**
 * Flatten all directories of a knowledge base (starting with its root) into Move-modal options,
 * marking invalid destinations (current parent, self, or descendant folders) as disabled.
 * @param nodes - tree nodes of the owning knowledge base.
 * @param source - entry being moved.
 * @returns ordered folder options with indentation depth and disabled metadata.
 */
export function collectMoveFolderOptions(
  nodes: readonly TreeNode[],
  source: TreeEntryDragPayload,
): MoveFolderOption[] {
  const options: MoveFolderOption[] = []
  const rootCheck = validateMoveDestination(source, { kbId: source.kbId, dirPath: '' })
  options.push({
    dirPath: '',
    name: '',
    depth: 0,
    disabled: !rootCheck.valid,
    disabledReason: rootCheck.valid ? undefined : rootCheck.reason,
  })

  const walk = (list: readonly TreeNode[], depth: number): void => {
    for (const node of list) {
      if (node.kind !== 'folder') continue
      const check = validateMoveDestination(source, { kbId: source.kbId, dirPath: node.path })
      options.push({
        dirPath: node.path,
        name: node.name,
        depth,
        disabled: !check.valid,
        disabledReason: check.valid ? undefined : check.reason,
      })
      walk(node.children, depth + 1)
    }
  }
  walk(nodes, 1)
  return options
}

/**
 * Filter Move-modal folder options by a case-insensitive substring query against folder paths and the localized root label.
 * @param options - full folder option list.
 * @param rawQuery - user-typed search query.
 * @param rootLabel - localized display label for the KB root entry.
 * @returns filtered folder options preserving tree order.
 */
export function filterMoveFolderOptions(
  options: readonly MoveFolderOption[],
  rawQuery: string,
  rootLabel: string,
): MoveFolderOption[] {
  const query = rawQuery.trim().toLowerCase()
  if (query === '') return [...options]
  return options.filter((opt) => {
    const haystack = opt.dirPath === '' ? rootLabel.toLowerCase() : `${opt.dirPath.toLowerCase()} ${opt.name.toLowerCase()}`
    return haystack.includes(query)
  })
}

/**
 * Resolve the effective move destination directory from the currently filtered folder options.
 * Preserves `preferredDir` when it remains present and enabled in `filteredOptions`; otherwise falls back
 * to the first enabled option, or `null` when no valid destination matches the current filter.
 * @param filteredOptions - currently visible folder options after applying the search filter.
 * @param preferredDir - user's last selected destination directory, if any.
 * @returns effective destination directory path, or `null` when no valid destination is visible.
 */
export function resolveEffectiveMoveTarget(
  filteredOptions: readonly MoveFolderOption[],
  preferredDir: string | null,
): string | null {
  if (preferredDir !== null) {
    const kept = filteredOptions.find(opt => !opt.disabled && opt.dirPath === preferredDir)
    if (kept !== undefined) return kept.dirPath
  }
  const firstEnabled = filteredOptions.find(opt => !opt.disabled)
  return firstEnabled !== undefined ? firstEnabled.dirPath : null
}

/**
 * Count visible descendant files and subfolders under `folderPath` in a loaded knowledge-base tree.
 * Returns `null` when `folderPath` is not present in `nodes` so callers distinguish unknown from known-empty folders.
 * @param nodes - top-level tree nodes for the knowledge base.
 * @param folderPath - relative path of the folder being deleted.
 * @returns descendant counts, or `null` when the folder node is absent.
 */
export function countFolderDescendants(nodes: readonly TreeNode[], folderPath: DocPath): FolderDescendantStats | null {
  const findFolder = (list: readonly TreeNode[]): readonly TreeNode[] | undefined => {
    for (const node of list) {
      if (node.kind !== 'folder') continue
      if (node.path === folderPath) return node.children
      if (folderPath.startsWith(`${node.path}/`)) {
        return findFolder(node.children)
      }
    }
    return undefined
  }

  const children = findFolder(nodes)
  if (children === undefined) return null

  let files = 0
  let folders = 0
  const count = (list: readonly TreeNode[]): void => {
    for (const node of list) {
      if (node.kind === 'folder') {
        folders += 1
        count(node.children)
      } else {
        files += 1
      }
    }
  }
  count(children)
  return { files, folders }
}

/**
 * Build the right-click context menu entries for a KB root, folder, or file row.
 * @param target - right-clicked tree node.
 * @param t - localized message lookup.
 * @returns ordered menu items and separators.
 */
export function buildTreeContextMenuItems(
  target: TreeContextTarget,
  t: TranslateNS<typeof NS>,
): TreeContextMenuEntry[] {
  if (target.kind === 'kb') {
    const items: TreeContextMenuEntry[] = []
    if (target.kb.available) {
      items.push(
        { type: 'item', id: 'new-note', label: t('newNote') },
        { type: 'item', id: 'new-folder', label: t('newFolder') },
        { type: 'item', id: 'upload-source', label: t('uploadSource') },
        { type: 'separator', id: 'sep-kb-manage' },
      )
    }
    items.push(
      { type: 'item', id: 'refresh-kb', label: t('refreshKb') },
      { type: 'item', id: 'edit-kb', label: t('editKb') },
      { type: 'separator', id: 'sep-kb-danger' },
      { type: 'item', id: 'remove-kb', label: t('kbRemove'), danger: true },
    )
    return items
  }

  if (target.kind === 'folder') {
    return [
      { type: 'item', id: 'new-note', label: t('newNote') },
      { type: 'item', id: 'new-folder', label: t('newFolder') },
      { type: 'item', id: 'upload-source', label: t('uploadSourceHere') },
      { type: 'separator', id: 'sep-folder-edit' },
      { type: 'item', id: 'rename', label: t('rename') },
      { type: 'item', id: 'move', label: t('moveTo') },
      { type: 'separator', id: 'sep-folder-danger' },
      { type: 'item', id: 'delete', label: t('delete'), danger: true },
    ]
  }

  return [
    { type: 'item', id: 'new-note', label: t('newNote') },
    { type: 'item', id: 'new-folder', label: t('newFolder') },
    { type: 'separator', id: 'sep-file-edit' },
    { type: 'item', id: 'rename', label: t('rename') },
    { type: 'item', id: 'move', label: t('moveTo') },
    { type: 'separator', id: 'sep-file-danger' },
    { type: 'item', id: 'delete', label: t('delete'), danger: true },
  ]
}

/**
 * Clamp a floating context menu's `(left, top)` coordinates so the menu stays within the viewport.
 * Flips horizontally or vertically around the cursor point when space on the default side is insufficient.
 * @param point - client pointer coordinates where the menu was invoked.
 * @param menuSize - measured (or estimated) menu width and height in pixels.
 * @param viewport - current viewport width and height in pixels.
 * @param margin - minimum clearance from viewport edges in pixels (default 8).
 * @returns viewport-clamped `{ left, top }` position.
 */
export function clampContextMenuPosition(
  point: { readonly x: number; readonly y: number },
  menuSize: { readonly width: number; readonly height: number },
  viewport: { readonly width: number; readonly height: number },
  margin = 8,
): { readonly left: number; readonly top: number } {
  const maxLeft = Math.max(margin, viewport.width - menuSize.width - margin)
  const maxTop = Math.max(margin, viewport.height - menuSize.height - margin)
  let left = point.x
  if (left + menuSize.width + margin > viewport.width) {
    left = point.x - menuSize.width
  }
  let top = point.y
  if (top + menuSize.height + margin > viewport.height) {
    top = point.y - menuSize.height
  }
  return {
    left: Math.min(Math.max(margin, left), maxLeft),
    top: Math.min(Math.max(margin, top), maxTop),
  }
}

/**
 * Populate drag metadata on a browser `DataTransfer` for an internal tree entry drag.
 * Each write is isolated so a synthetic or restricted `DataTransfer` never aborts later fields;
 * the caller's ref-backed drag state remains authoritative.
 * @param dataTransfer - drag event `DataTransfer` object.
 * @param payload - dragged file or folder metadata.
 */
export function writeTreeDragData(dataTransfer: DataTransfer, payload: TreeEntryDragPayload): void {
  const serialized = serializeTreeDragPayload(payload)
  try {
    dataTransfer.setData(OMK_TREE_DRAG_MIME, serialized)
  } catch (_mimeWriteUnsupported) {
    // Restricted or synthetic DataTransfer may reject custom MIME writes; ref-backed drag state still tracks the move.
  }
  try {
    dataTransfer.setData('text/plain', payload.path)
  } catch (_plainWriteUnsupported) {
    // Restricted or synthetic DataTransfer may reject text/plain writes; ref-backed drag state still tracks the move.
  }
  try {
    dataTransfer.effectAllowed = 'move'
  } catch (_effectReadOnly) {
    // Some browser/test DataTransfer stubs expose effectAllowed as read-only; dropEffect still governs drop feedback.
  }
}

/**
 * Execute a guarded file/folder move: flush/check preconditions via `beforeMove`, invoke `moveEntry`,
 * propagate `onRenamed`, and refresh the KB tree. Aborts without calling `moveEntry` when `beforeMove` returns `false`.
 * @param params - move coordinates and lifecycle hooks.
 * @returns move outcome (`aborted` when preconditions failed, or `moved` with canonical paths).
 */
export async function executeGuardedEntryMove(params: {
  readonly kbId: KnowledgeBaseId
  readonly fromPath: DocPath
  readonly toPath: string
  readonly beforeMove?: (kbId: KnowledgeBaseId, path: DocPath) => Promise<boolean>
  readonly moveEntry: (
    kbId: KnowledgeBaseId,
    fromPath: string,
    toPath: string,
  ) => Promise<{ readonly fromPath: DocPath; readonly toPath: DocPath }>
  readonly onRenamed?: (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => void
  readonly refreshTree: (kbId: KnowledgeBaseId) => Promise<void>
}): Promise<
  | { readonly status: 'aborted' }
  | { readonly status: 'moved'; readonly fromPath: DocPath; readonly toPath: DocPath }
> {
  if (params.beforeMove !== undefined) {
    const canProceed = await params.beforeMove(params.kbId, params.fromPath)
    if (!canProceed) {
      return { status: 'aborted' }
    }
  }
  const moved = await params.moveEntry(params.kbId, params.fromPath, params.toPath)
  params.onRenamed?.(params.kbId, moved.fromPath, moved.toPath)
  await params.refreshTree(params.kbId)
  return { status: 'moved', fromPath: moved.fromPath, toPath: moved.toPath }
}

/**
 * Serialize a tree entry drag payload into a JSON string for `DataTransfer.setData`.
 * @param payload - entry being dragged.
 * @returns JSON string.
 */
export function serializeTreeDragPayload(payload: TreeEntryDragPayload): string {
  return JSON.stringify(payload)
}

/**
 * Parse a serialized tree entry drag payload from `DataTransfer.getData`.
 * @param raw - raw string read from `DataTransfer`.
 * @returns validated payload or `null` when malformed.
 */
export function parseTreeDragPayload(raw: string): TreeEntryDragPayload | null {
  if (raw.trim() === '') return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const candidate = parsed as { kbId?: unknown; path?: unknown; isFolder?: unknown }
    if (
      typeof candidate.kbId !== 'string'
      || candidate.kbId.length === 0
      || typeof candidate.path !== 'string'
      || candidate.path.length === 0
      || typeof candidate.isFolder !== 'boolean'
    ) {
      return null
    }
    return {
      kbId: candidate.kbId as KnowledgeBaseId,
      path: candidate.path as DocPath,
      isFolder: candidate.isFolder,
    }
  } catch (_invalidJson) {
    return null
  }
}

/**
 * Rewrite expanded folder keys after moving or renaming an entry and expand all ancestor directories of `toPath`.
 * @param expanded - existing set of `"<kbId>:<folderPath>"` keys.
 * @param kbId - owning knowledge base identifier.
 * @param fromPath - prior relative path.
 * @param toPath - new relative path.
 * @returns updated expansion set.
 */
export function rewriteExpandedFoldersOnMove(
  expanded: ReadonlySet<string>,
  kbId: KnowledgeBaseId,
  fromPath: DocPath,
  toPath: DocPath,
): ReadonlySet<string> {
  const prefix = `${kbId}:`
  const exactFrom = `${prefix}${fromPath}`
  const nestedFromPrefix = `${exactFrom}/`
  const next = new Set<string>()
  let changed = false

  for (const key of expanded) {
    if (key === exactFrom) {
      next.add(`${prefix}${toPath}`)
      changed = true
    } else if (key.startsWith(nestedFromPrefix)) {
      next.add(`${prefix}${toPath}${key.slice(exactFrom.length)}`)
      changed = true
    } else {
      next.add(key)
    }
  }

  // Ensure every ancestor folder of the destination is expanded so the moved entry remains visible.
  const destParent = parentDirectoryOf(toPath)
  if (destParent !== '') {
    const parts = destParent.split('/').filter(Boolean)
    let current = ''
    for (const part of parts) {
      current = current === '' ? part : `${current}/${part}`
      const ancestorKey = `${prefix}${current}`
      if (!next.has(ancestorKey)) {
        next.add(ancestorKey)
        changed = true
      }
    }
  }

  return changed ? next : expanded
}

/**
 * Remove expanded folder keys belonging to a deleted file or folder subtree.
 * @param expanded - existing set of `"<kbId>:<folderPath>"` keys.
 * @param kbId - owning knowledge base identifier.
 * @param deletedPath - deleted relative path.
 * @returns pruned expansion set.
 */
export function pruneExpandedFoldersOnDelete(
  expanded: ReadonlySet<string>,
  kbId: KnowledgeBaseId,
  deletedPath: DocPath,
): ReadonlySet<string> {
  const exact = `${kbId}:${deletedPath}`
  const nestedPrefix = `${exact}/`
  let changed = false
  const next = new Set<string>()
  for (const key of expanded) {
    if (key === exact || key.startsWith(nestedPrefix)) {
      changed = true
      continue
    }
    next.add(key)
  }
  return changed ? next : expanded
}
