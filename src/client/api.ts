import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ExtractedSourceDocument, TablePageData } from '../extract/types.ts'
import type { SearchHit, SearchQuery } from '../search/seam.ts'
import {
  KB_FETCH_ROUTES,
  KB_RPC_METHODS,
  pingResponseSchema,
  pluginUpdateCheckResponseSchema,
  pluginUpdateStatusResponseSchema,
  settingsResponseSchema,
  versionsCreateResponseSchema,
  versionsListResponseSchema,
  versionsReadResponseSchema,
  versionsRestoreResponseSchema,
  type FileVersionCreateResult,
  type FileVersionReadResult,
  type FileVersionRestoreResult,
  type FileVersionsListResult,
  type PingResponse,
  type PluginSettingsSnapshot,
  type PluginUpdateCheckResult,
  type PluginUpdateStatus,
} from '../shared/protocol.ts'
import type { KbEditorContext, KbProjectionView } from '../shared/projection.ts'
import type {
  DocPath,
  ImageUploadResult,
  KnowledgeBaseId,
  KnowledgeBaseRecord,
  KnowledgeBaseSummary,
  KnowledgeStreamEvent,
  MarkdownDocument,
  SourceUploadResult,
  TreeNode,
} from '../shared/types.ts'

/** Structured client-side RPC failure preserving Host error code and details. */
export class KbClientError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'KbClientError'
    this.code = code
    this.details = details
  }
}

interface RpcEnvelopeResponse {
  readonly ok?: unknown
  readonly value?: unknown
  readonly error?: {
    readonly code?: unknown
    readonly message?: unknown
    readonly details?: unknown
  }
}

/**
 * Resolve an absolute `/api/...` route against `document.baseURI` when running in a browser or Desktop
 * document so subpath deployments and `dsh-app://app/` origins share one resolution rule.
 */
function resolveFetchRoute(path: string): string {
  const relative = path.startsWith('/') ? path.slice(1) : path
  if (typeof document !== 'undefined' && typeof document.baseURI === 'string' && document.baseURI.length > 0) {
    try {
      return new URL(relative, document.baseURI).toString()
    } catch (_invalidBaseUri) {
      // Fall back to the leading-slash path in non-standard DOM shims with a blank or invalid baseURI.
    }
  }
  return path
}

/**
 * Type-safe client wrapper over authenticated `/api/oh-my-knowledge/*` Fetch routes.
 */
export class KnowledgeClientApi {
  constructor(_connection?: Pick<ConnectionHandle, 'rpc'>) {}

  async call<T>(method: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
    const response = await fetch(resolveFetchRoute(KB_FETCH_ROUTES.rpc), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ method, payload }),
      ...signal === undefined ? {} : { signal },
    })

    let body: RpcEnvelopeResponse | undefined
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType === 'application/json') {
      try {
        body = await response.json() as RpcEnvelopeResponse
      } catch (_invalidJsonBody) {
        // Handled below via HTTP status or invalid-response check.
      }
    }

    signal?.throwIfAborted()

    if (body !== undefined && body.ok === false && typeof body.error?.code === 'string' && typeof body.error.message === 'string') {
      throw new KbClientError(
        body.error.code,
        body.error.message,
        (typeof body.error.details === 'object' && body.error.details !== null ? body.error.details : {}) as Record<string, unknown>,
      )
    }

    if (!response.ok) {
      throw new Error(`transport failure for ${KB_FETCH_ROUTES.rpc}/${method}: HTTP ${response.status}`)
    }

    if (body === undefined || body.ok !== true) {
      throw new Error(`invalid RPC response for ${method}`)
    }

    return body.value as T
  }

  async ping(signal?: AbortSignal): Promise<PingResponse> {
    return pingResponseSchema.parse(await this.call(KB_RPC_METHODS.ping, {}, signal))
  }

  listKnowledgeBases(signal?: AbortSignal): Promise<KnowledgeBaseSummary[]> {
    return this.call(KB_RPC_METHODS.kbList, {}, signal)
  }

  createKnowledgeBase(
    input: { name: string; description?: string; tags?: string | readonly string[]; assetsDir?: string; initReadme?: boolean },
    signal?: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    return this.call(KB_RPC_METHODS.kbCreate, input, signal)
  }

  mountKnowledgeBase(
    input: { name?: string; rootPath: string; description?: string; tags?: string | readonly string[]; assetsDir?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    return this.call(KB_RPC_METHODS.kbMount, input, signal)
  }

  updateKnowledgeBase(
    input: { kbId: KnowledgeBaseId; name?: string; description?: string; tags?: string | readonly string[]; rootPath?: string; assetsDir?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    return this.call(KB_RPC_METHODS.kbUpdate, input, signal)
  }

  removeKnowledgeBase(
    kbId: KnowledgeBaseId,
    deleteFiles = false,
    signal?: AbortSignal,
  ): Promise<{ record: KnowledgeBaseRecord; deletedFiles: boolean }> {
    return this.call(KB_RPC_METHODS.kbRemove, { kbId, deleteFiles }, signal)
  }

  getTree(kbId: KnowledgeBaseId, signal?: AbortSignal): Promise<TreeNode[]> {
    return this.call(KB_RPC_METHODS.docTree, { kbId }, signal)
  }

  readMarkdown(kbId: KnowledgeBaseId, path: DocPath, signal?: AbortSignal): Promise<MarkdownDocument> {
    return this.call(KB_RPC_METHODS.docRead, { kbId, path }, signal)
  }

  saveMarkdown(
    kbId: KnowledgeBaseId,
    path: DocPath,
    content: string,
    expectedVersion?: string,
    signal?: AbortSignal,
    options?: { readonly saveOrigin?: 'auto' | 'manual' },
  ): Promise<MarkdownDocument> {
    const payload: Record<string, unknown> = { kbId, path, content, expectedVersion }
    if (options?.saveOrigin !== undefined) {
      payload.saveOrigin = options.saveOrigin
    }
    return this.call(KB_RPC_METHODS.docSave, payload, signal)
  }

  createMarkdown(
    kbId: KnowledgeBaseId,
    path: string,
    content = '',
    signal?: AbortSignal,
  ): Promise<MarkdownDocument> {
    return this.call(KB_RPC_METHODS.docCreate, { kbId, path, content }, signal)
  }

  createFolder(kbId: KnowledgeBaseId, path: string, signal?: AbortSignal): Promise<{ path: DocPath }> {
    return this.call(KB_RPC_METHODS.docMkdir, { kbId, path }, signal)
  }

  moveEntry(
    kbId: KnowledgeBaseId,
    fromPath: string,
    toPath: string,
    signal?: AbortSignal,
  ): Promise<{ fromPath: DocPath; toPath: DocPath }> {
    return this.call(KB_RPC_METHODS.docMove, { kbId, fromPath, toPath }, signal)
  }

  deleteEntry(
    kbId: KnowledgeBaseId,
    path: string,
    recursive = false,
    signal?: AbortSignal,
  ): Promise<{ path: DocPath; isDirectory: boolean }> {
    return this.call(KB_RPC_METHODS.docDelete, { kbId, path, recursive }, signal)
  }

  getSourceExtracted(kbId: KnowledgeBaseId, path: DocPath, signal?: AbortSignal): Promise<ExtractedSourceDocument> {
    return this.call(KB_RPC_METHODS.sourceExtracted, { kbId, path }, signal)
  }

  getSourceTablePage(
    kbId: KnowledgeBaseId,
    path: DocPath,
    options: { sheet?: string; rowOffset?: number; pageSize?: number } = {},
    signal?: AbortSignal,
  ): Promise<TablePageData> {
    return this.call(KB_RPC_METHODS.sourceTablePage, { kbId, path, ...options }, signal)
  }

  search(query: SearchQuery, signal?: AbortSignal): Promise<SearchHit[]> {
    return this.call(KB_RPC_METHODS.searchQuery, query, signal)
  }

  reindex(
    kbId?: KnowledgeBaseId,
    signal?: AbortSignal,
    options?: { readonly path?: DocPath; readonly force?: boolean },
  ): Promise<{ ok: true }> {
    const payload: Record<string, unknown> = {}
    if (kbId !== undefined) payload.kbId = kbId
    if (options?.path !== undefined) payload.path = options.path
    if (options?.force !== undefined) payload.force = options.force
    return this.call(KB_RPC_METHODS.searchReindex, payload, signal)
  }

  setSessionBindings(
    sessionId: string,
    kbIds: readonly KnowledgeBaseId[],
    signal?: AbortSignal,
  ): Promise<KbProjectionView> {
    return this.call(KB_RPC_METHODS.bindingsSet, { sessionId, kbIds }, signal)
  }

  /**
   * Return the active AI editor session for a knowledge base or a specific file within it.
   * When `docPath` is omitted, resolves the knowledge-base-level fallback session.
   * @param kbId - target knowledge base ID.
   * @param docPath - optional POSIX relative path of the active file.
   * @param signal - optional request cancellation signal.
   * @returns active session ID and session history list for the scope.
   */
  getOrCreateKbSession(
    kbId: KnowledgeBaseId,
    docPath?: DocPath,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; history: readonly string[] }> {
    return this.call(
      KB_RPC_METHODS.kbSessionGetOrCreate,
      docPath !== undefined ? { kbId, docPath } : { kbId },
      signal,
    )
  }

  /**
   * Create a brand new AI editor session for a knowledge base or a specific file within it.
   * When `docPath` is omitted, creates a knowledge-base-level fallback session.
   * @param kbId - target knowledge base ID.
   * @param docPath - optional POSIX relative path of the active file.
   * @param signal - optional request cancellation signal.
   * @returns newly created session ID and updated session history list for the scope.
   */
  createNewKbSession(
    kbId: KnowledgeBaseId,
    docPath?: DocPath,
    signal?: AbortSignal,
  ): Promise<{ sessionId: string; history: readonly string[] }> {
    return this.call(
      KB_RPC_METHODS.kbSessionCreateNew,
      docPath !== undefined ? { kbId, docPath } : { kbId },
      signal,
    )
  }

  setKbEditorContext(
    sessionId: string,
    context: KbEditorContext | null,
    signal?: AbortSignal,
  ): Promise<{ ok: true }> {
    return this.call(KB_RPC_METHODS.kbSessionSetEditorContext, { sessionId, context }, signal)
  }

  revertEdit(
    editId: string,
    force = false,
    signal?: AbortSignal,
  ): Promise<{
    entry: {
      editId: string
      kbId: KnowledgeBaseId
      op: string
      path: DocPath
      reverted?: boolean
    }
    restoredPath: DocPath
  }> {
    return this.call(KB_RPC_METHODS.editsRevert, { editId, force }, signal)
  }

  getEditStatus(
    editId: string,
    signal?: AbortSignal,
  ): Promise<{ exists: boolean; reverted: boolean }> {
    return this.call(KB_RPC_METHODS.editsStatus, { editId }, signal)
  }

  /**
   * List persisted historical version snapshots for a file, newest first.
   * @param kbId - owning knowledge base ID.
   * @param path - POSIX relative path inside the knowledge base.
   * @param signal - optional cancellation signal.
   * @returns ordered snapshots, configured max versions, and active storage directory.
   */
  async listFileVersions(
    kbId: KnowledgeBaseId,
    path: DocPath,
    signal?: AbortSignal,
  ): Promise<FileVersionsListResult> {
    return versionsListResponseSchema.parse(
      await this.call(KB_RPC_METHODS.versionsList, { kbId, path }, signal),
    )
  }

  /**
   * Read metadata and UTF-8 content (or `null` for binary files) of one historical snapshot.
   * @param kbId - owning knowledge base ID.
   * @param path - POSIX relative path inside the knowledge base.
   * @param versionId - snapshot identifier.
   * @param signal - optional cancellation signal.
   * @returns snapshot metadata and optional UTF-8 text content.
   */
  async readFileVersion(
    kbId: KnowledgeBaseId,
    path: DocPath,
    versionId: string,
    signal?: AbortSignal,
  ): Promise<FileVersionReadResult> {
    return versionsReadResponseSchema.parse(
      await this.call(KB_RPC_METHODS.versionsRead, { kbId, path, versionId }, signal),
    )
  }

  /**
   * Capture a manual historical snapshot of a file's current disk content.
   * @param kbId - owning knowledge base ID.
   * @param path - POSIX relative path inside the knowledge base.
   * @param label - optional short note describing this snapshot.
   * @param signal - optional cancellation signal.
   * @returns created or deduplicated snapshot entry.
   */
  async createFileVersion(
    kbId: KnowledgeBaseId,
    path: DocPath,
    label?: string,
    signal?: AbortSignal,
  ): Promise<FileVersionCreateResult> {
    const payload = label !== undefined && label.trim() !== ''
      ? { kbId, path, label: label.trim() }
      : { kbId, path }
    return versionsCreateResponseSchema.parse(
      await this.call(KB_RPC_METHODS.versionsCreate, payload, signal),
    )
  }

  /**
   * Restore a file on disk to a specific historical version snapshot.
   * @param kbId - owning knowledge base ID.
   * @param path - POSIX relative path inside the knowledge base.
   * @param versionId - target snapshot identifier.
   * @param options - optional optimistic concurrency `expectedVersion` and `force` flag.
   * @param signal - optional cancellation signal.
   * @returns restored file metadata and optional pre-restore backup entry.
   */
  async restoreFileVersion(
    kbId: KnowledgeBaseId,
    path: DocPath,
    versionId: string,
    options: { readonly expectedVersion?: string; readonly force?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<FileVersionRestoreResult> {
    const payload: Record<string, unknown> = { kbId, path, versionId }
    if (options.expectedVersion !== undefined) payload.expectedVersion = options.expectedVersion
    if (options.force !== undefined) payload.force = options.force
    return versionsRestoreResponseSchema.parse(
      await this.call(KB_RPC_METHODS.versionsRestore, payload, signal),
    )
  }

  /**
   * Build the authenticated Fetch URL to download a historical snapshot file.
   * @param kbId - owning knowledge base ID.
   * @param path - POSIX relative path inside the knowledge base.
   * @param versionId - snapshot identifier.
   * @returns resolved Fetch URL for downloading the snapshot bytes.
   */
  buildVersionDownloadUrl(kbId: KnowledgeBaseId, path: DocPath, versionId: string): string {
    const params = new URLSearchParams({ kbId, path, versionId })
    return `${resolveFetchRoute(KB_FETCH_ROUTES.versionBlob)}?${params.toString()}`
  }

  async getSettings(signal?: AbortSignal): Promise<PluginSettingsSnapshot> {
    return settingsResponseSchema.parse(await this.call(KB_RPC_METHODS.settingsGet, {}, signal))
  }

  async updateSettings(
    patch: {
      readonly visibleExtensions?: string | readonly string[]
      readonly aiOrganizeExtensions?: string | readonly string[]
      readonly aiEditExtensions?: string | readonly string[]
      readonly versionsDir?: string
      readonly maxFileVersions?: number
    },
    signal?: AbortSignal,
  ): Promise<PluginSettingsSnapshot> {
    return settingsResponseSchema.parse(await this.call(KB_RPC_METHODS.settingsUpdate, patch, signal))
  }

  async resetSettings(signal?: AbortSignal): Promise<PluginSettingsSnapshot> {
    return settingsResponseSchema.parse(await this.call(KB_RPC_METHODS.settingsReset, {}, signal))
  }

  async checkPluginUpdate(force = false, signal?: AbortSignal): Promise<PluginUpdateCheckResult> {
    return pluginUpdateCheckResponseSchema.parse(
      await this.call(KB_RPC_METHODS.pluginUpdateCheck, { force }, signal),
    )
  }

  async startPluginUpdate(signal?: AbortSignal): Promise<PluginUpdateStatus> {
    return pluginUpdateStatusResponseSchema.parse(
      await this.call(KB_RPC_METHODS.pluginUpdateStart, {}, signal),
    )
  }

  async getPluginUpdateStatus(signal?: AbortSignal): Promise<PluginUpdateStatus> {
    return pluginUpdateStatusResponseSchema.parse(
      await this.call(KB_RPC_METHODS.pluginUpdateStatus, {}, signal),
    )
  }

  async uploadMarkdownImage(
    kbId: KnowledgeBaseId,
    docPath: DocPath,
    file: File,
    signal?: AbortSignal,
  ): Promise<ImageUploadResult> {
    const params = new URLSearchParams({ kbId, docPath })
    const form = new FormData()
    form.append('file', file, file.name || 'image.png')
    const response = await fetch(`${resolveFetchRoute(KB_FETCH_ROUTES.uploadImage)}?${params.toString()}`, {
      method: 'POST',
      body: form,
      credentials: 'same-origin',
      signal,
    })
    const body = await response.json() as {
      ok: boolean
      value?: ImageUploadResult
      error?: { code: string; message: string; details?: Record<string, unknown> }
    }
    if (!response.ok || !body.ok || body.value === undefined) {
      throw new KbClientError(
        body.error?.code ?? 'asset/unsupported-type',
        body.error?.message ?? `Image upload failed (${response.status})`,
        body.error?.details,
      )
    }
    return body.value
  }

  async uploadSourceFile(
    kbId: KnowledgeBaseId,
    dirPath: string,
    file: File,
    signal?: AbortSignal,
  ): Promise<SourceUploadResult> {
    const params = new URLSearchParams({ kbId, dirPath })
    const form = new FormData()
    form.append('file', file, file.name)
    const response = await fetch(`${resolveFetchRoute(KB_FETCH_ROUTES.uploadSource)}?${params.toString()}`, {
      method: 'POST',
      body: form,
      credentials: 'same-origin',
      signal,
    })
    const body = await response.json() as {
      ok: boolean
      value?: SourceUploadResult
      error?: { code: string; message: string; details?: Record<string, unknown> }
    }
    if (!response.ok || !body.ok || body.value === undefined) {
      throw new KbClientError(
        body.error?.code ?? 'source/unsupported-type',
        body.error?.message ?? `File upload failed (${response.status})`,
        body.error?.details,
      )
    }
    return body.value
  }

  buildAssetUrl(kbId: KnowledgeBaseId, docPath: DocPath, src: string, cacheTag?: string): string {
    const params = new URLSearchParams({ kbId, docPath, src })
    if (cacheTag !== undefined) params.set('v', cacheTag)
    return `${resolveFetchRoute(KB_FETCH_ROUTES.asset)}?${params.toString()}`
  }

  buildSourceUrl(
    kbId: KnowledgeBaseId,
    path: DocPath,
    options: { download?: boolean; pdf?: boolean; cacheTag?: string } = {},
  ): string {
    const params = new URLSearchParams({ kbId, path })
    if (options.download === true) params.set('download', '1')
    if (options.cacheTag !== undefined) params.set('v', options.cacheTag)
    const base = options.pdf === true ? KB_FETCH_ROUTES.sourcePdf : KB_FETCH_ROUTES.source
    return `${resolveFetchRoute(base)}?${params.toString()}`
  }

  /**
   * Subscribe to Host SSE change events; returns a disposer closing the EventSource.
   * @param onEvent - callback invoked for each parsed event.
   * @returns disposer function.
   */
  subscribeEvents(onEvent: (event: KnowledgeStreamEvent) => void): () => void {
    if (typeof EventSource === 'undefined') return () => {}
    const source = new EventSource(resolveFetchRoute(KB_FETCH_ROUTES.events), { withCredentials: true })
    source.onmessage = (msg) => {
      let parsed: KnowledgeStreamEvent
      try {
        parsed = JSON.parse(msg.data) as KnowledgeStreamEvent
      } catch (_malformedSseFrame) {
        // Ignore malformed SSE frame payloads without interrupting the EventSource stream.
        return
      }
      onEvent(parsed)
    }
    return () => {
      source.close()
    }
  }
}
