/**
 * Browser-safe adapters for DSH Desktop (Electron `dsh-app://app/`) preload bridges
 * with graceful Web fallbacks.
 */

/** Subset of DSH Desktop's `window.dshDesktop.fileActions` consumed by this plugin. */
export interface DesktopFileActionsBridge {
  save(request: {
    readonly url: string
    readonly name?: string
    readonly mediaType?: string
    readonly mode: 'download' | 'saveAs'
  }): Promise<{ readonly status: 'saved'; readonly path: string } | { readonly status: 'cancelled' }>
}

/** Subset of DSH's `ctx.fileActions` service consumed by this plugin. */
export interface ClientFileActionsService {
  readonly canSaveAs?: boolean
  save(
    source: {
      readonly url: string
      readonly name?: string
      readonly mediaType?: string
      readonly read?: (signal: AbortSignal) => Promise<Blob>
    },
    mode: 'download' | 'saveAs',
  ): Promise<{ readonly status: 'saved'; readonly path: string } | { readonly status: 'cancelled' } | { readonly status: 'requested' }>
}

/** Subset of DSH Desktop preload globals on `window` consumed by this plugin. */
export interface DshDesktopWindowLike {
  readonly location?: { readonly protocol?: string; readonly href?: string }
  readonly __DSH_DIRECTORY_PICKER__?: {
    pick(): Promise<string | null>
  }
  readonly __DSH_HOST_PATHS__?: {
    pathFor(file: File): string
  }
  readonly dshDesktop?: {
    readonly protocolVersion?: number
    readonly fileActions?: DesktopFileActionsBridge
  }
}

/** Paths and ancestry come from the Host, whose OS may differ from the browser's. */
export interface HostDirectoryListing {
  readonly path: string
  readonly crumbs: readonly { readonly path: string }[]
  readonly entries: readonly { readonly path: string; readonly name: string; readonly hidden: boolean }[]
  readonly truncated: boolean
}

export type PickDirectory = (path?: string, signal?: AbortSignal) => Promise<HostDirectoryListing | string | null>

/** Subset of `ctx.get('uiWorkspace')` used for Web Host directory picking. */
export interface UiWorkspaceDirectoryPickerLike {
  pickDirectory?(): Promise<string | null>
  listDirectory?(path?: string, signal?: AbortSignal): Promise<HostDirectoryListing>
}

/** Subset of browser `DataTransfer` used for Desktop folder drag-and-drop detection. */
export interface FolderDropDataTransferLike {
  readonly items?: ArrayLike<{
    readonly kind?: string
    getAsFile?(): File | null
    webkitGetAsEntry?(): { readonly isDirectory?: boolean; readonly name?: string } | null
  }> | null
  readonly files?: ArrayLike<File> | null
}

/** Result of saving/downloading a reference file across Desktop and Web. */
export type SourceFileSaveResult =
  | { readonly status: 'saved'; readonly path: string }
  | { readonly status: 'cancelled' }
  | { readonly status: 'requested' }

function defaultWindow(): DshDesktopWindowLike | undefined {
  return typeof window === 'undefined' ? undefined : (window as DshDesktopWindowLike)
}

/**
 * Detect whether the client is served under DSH Desktop's custom `dsh-app:` scheme.
 * @param win - optional window override for tests.
 * @returns true when running on the `dsh-app:` protocol.
 */
export function isDesktopScheme(win: DshDesktopWindowLike | undefined = defaultWindow()): boolean {
  return win?.location?.protocol === 'dsh-app:'
}

/**
 * Detect whether the client is running inside the DSH Desktop Electron shell.
 * @param win - optional window override for tests.
 * @returns true when `dsh-app:` or the Desktop preload API is present.
 */
export function isDesktopApp(win: DshDesktopWindowLike | undefined = defaultWindow()): boolean {
  return isDesktopScheme(win) || win?.dshDesktop !== undefined
}

/**
 * Return the final folder/file name of a POSIX or Windows absolute path.
 * @param localPath - host OS directory path.
 * @returns display basename with whitespace preserved, or empty string for root paths.
 */
export function basenameOfLocalPath(localPath: string): string {
  const normalized = localPath.replaceAll('\\', '/').replace(/\/+$/, '')
  if (normalized === '' || /^[A-Za-z]:$/.test(normalized)) return ''
  const idx = normalized.lastIndexOf('/')
  return idx < 0 ? normalized : normalized.slice(idx + 1)
}

/** Quote names with invisible edges for display only. */
export function folderLabel(name: string): string {
  return name.trim() === name ? name : JSON.stringify(name)
}

/** DSH errors cross bundle boundaries, so use the wire code instead of class identity. */
export function directoryFailure(reason: unknown) {
  return (reason as { rpcError?: { code?: string; details?: { capability?: string } } } | null)?.rpcError
}

/**
 * Check whether an OS/Host directory picker is available in the current environment.
 * @param uiWorkspace - optional DSH `uiWorkspace` service for Web fallback.
 * @param win - optional window override for tests.
 * @returns true when a directory picker can be invoked.
 */
export function hasDirectoryPicker(
  uiWorkspace?: UiWorkspaceDirectoryPickerLike,
  win: DshDesktopWindowLike | undefined = defaultWindow(),
): boolean {
  return typeof win?.__DSH_DIRECTORY_PICKER__?.pick === 'function'
    || typeof uiWorkspace?.listDirectory === 'function'
    || typeof uiWorkspace?.pickDirectory === 'function'
}

/**
 * Desktop owns its dialog. On Web, uiWorkspace can expose both methods even
 * though the Host serves only one. Only listDirectory preserves structured
 * capability errors, so try it first and never retry access errors as picks.
 */
export async function pickLocalDirectory(
  uiWorkspace?: UiWorkspaceDirectoryPickerLike,
  win: DshDesktopWindowLike | undefined = defaultWindow(),
  path?: string,
  signal?: AbortSignal,
): Promise<HostDirectoryListing | string | null> {
  signal?.throwIfAborted()
  if (typeof win?.__DSH_DIRECTORY_PICKER__?.pick === 'function') {
    return await win.__DSH_DIRECTORY_PICKER__.pick()
  }
  if (typeof uiWorkspace?.listDirectory === 'function') {
    try {
      return await uiWorkspace.listDirectory(path, signal)
    } catch (error) {
      signal?.throwIfAborted()
      const failure = directoryFailure(error)
      if (failure?.code !== 'directory-picker/unavailable' || failure.details?.capability !== 'native'
        || typeof uiWorkspace.pickDirectory !== 'function') throw error
    }
  }
  if (typeof uiWorkspace?.pickDirectory === 'function') {
    return await uiWorkspace.pickDirectory()
  }
  return null
}

/**
 * Inspect a drop `DataTransfer` in DSH Desktop to detect a dropped local folder
 * and resolve its host OS path via `window.__DSH_HOST_PATHS__.pathFor`.
 * @param dataTransfer - drop event `DataTransfer`.
 * @param win - optional window override for tests.
 * @returns resolved local directory path and suggested KB name, or null for regular file drops / Web.
 */
export function extractDroppedLocalFolder(
  dataTransfer: FolderDropDataTransferLike | null | undefined,
  win: DshDesktopWindowLike | undefined = defaultWindow(),
): { readonly rootPath: string; readonly name: string } | null {
  const pathFor = win?.__DSH_HOST_PATHS__?.pathFor
  if (typeof pathFor !== 'function' || dataTransfer == null) return null

  const items = dataTransfer.items
  if (items == null || items.length === 0) return null

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]
    if (item === undefined) continue
    const entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null
    if (entry?.isDirectory !== true) continue
    const file = (typeof item.getAsFile === 'function' ? item.getAsFile() : null)
      ?? (dataTransfer.files != null ? dataTransfer.files[i] ?? null : null)
    if (file === null) continue
    let hostPath = ''
    try {
      hostPath = pathFor(file)
    } catch (_unavailableHostPath) {
      // Non-native or virtual File instances have no local host path.
      continue
    }
    if (hostPath.trim() === '') continue
    const suggestedName = basenameOfLocalPath(hostPath) || entry.name || ''
    return { rootPath: hostPath, name: suggestedName }
  }

  return null
}

/**
 * Check whether native Desktop "Save As" is available for reference file downloads.
 * @param fileActions - optional DSH `ctx.fileActions` service.
 * @param win - optional window override for tests.
 * @returns true when Desktop Save As can be invoked.
 */
export function canNativeSaveAs(
  fileActions?: ClientFileActionsService,
  win: DshDesktopWindowLike | undefined = defaultWindow(),
): boolean {
  return fileActions?.canSaveAs === true || typeof win?.dshDesktop?.fileActions?.save === 'function'
}

/**
 * Save a reference file using DSH Desktop's native Save As dialog when available,
 * falling back to standard browser anchor download on Web.
 * Always fetches authenticated `dsh-app://` bytes into a `blob:` URL for Electron's `fileSave` IPC.
 * @param options - URL, suggested filename, optional mediaType/signal/service overrides.
 * @returns outcome of the save or browser download request.
 */
export async function saveReferenceFile(options: {
  readonly url: string
  readonly filename: string
  readonly mediaType?: string
  readonly signal?: AbortSignal
  readonly fileActions?: ClientFileActionsService
  readonly win?: DshDesktopWindowLike
  readonly fetchImpl?: typeof fetch
}): Promise<SourceFileSaveResult> {
  const win = options.win ?? defaultWindow()
  const fetchFn = options.fetchImpl ?? fetch

  const fetchBlob = async (signal?: AbortSignal): Promise<Blob> => {
    const response = await fetchFn(options.url, {
      credentials: 'same-origin',
      signal,
    })
    if (!response.ok) {
      throw new Error(`Failed to fetch file for saving (${response.status})`)
    }
    return await response.blob()
  }

  if (options.fileActions?.canSaveAs === true) {
    options.signal?.throwIfAborted()
    const resolvedUrl = win?.location?.href !== undefined
      ? new URL(options.url, win.location.href).href
      : options.url
    return await options.fileActions.save({
      url: resolvedUrl,
      name: options.filename,
      ...(options.mediaType !== undefined ? { mediaType: options.mediaType } : {}),
      read: (serviceSignal) => {
        const combined = options.signal !== undefined
          ? AbortSignal.any([serviceSignal, options.signal])
          : serviceSignal
        return fetchBlob(combined)
      },
    }, 'saveAs')
  }

  const desktopSave = win?.dshDesktop?.fileActions?.save
  if (typeof desktopSave === 'function') {
    options.signal?.throwIfAborted()
    const blob = await fetchBlob(options.signal)
    options.signal?.throwIfAborted()
    const objectUrl = URL.createObjectURL(blob)
    try {
      return await desktopSave({
        url: objectUrl,
        name: options.filename,
        ...(blob.type || options.mediaType ? { mediaType: blob.type || options.mediaType } : {}),
        mode: 'saveAs',
      })
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  }

  // Standard Web browser download fallback.
  const anchor = document.createElement('a')
  anchor.href = options.url
  anchor.download = options.filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  return { status: 'requested' }
}
