import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
import type { ExtractedSourceDocument, TablePageData } from '../extract/types.ts'
import type { SearchHit, SearchQuery } from '../search/seam.ts'
import {
  KB_FETCH_ROUTES,
  KB_RPC_CHANNEL,
  KB_RPC_METHODS,
  pingResponseSchema,
  type PingResponse,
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

/**
 * Type-safe client wrapper over `/oh-my-knowledge` RPC channel and Fetch routes.
 */
export class KnowledgeClientApi {
  constructor(private readonly connection: Pick<ConnectionHandle, 'rpc'>) {}

  async call<T>(method: string, payload: unknown = {}, signal?: AbortSignal): Promise<T> {
    const result = await this.connection.rpc.call(KB_RPC_CHANNEL, method, payload, signal)
    if (!result.ok) {
      throw new KbClientError(
        result.error.code,
        result.error.message,
        (result.error.details ?? {}) as Record<string, unknown>,
      )
    }
    return result.value as T
  }

  async ping(signal?: AbortSignal): Promise<PingResponse> {
    return pingResponseSchema.parse(await this.call(KB_RPC_METHODS.ping, {}, signal))
  }

  listKnowledgeBases(signal?: AbortSignal): Promise<KnowledgeBaseSummary[]> {
    return this.call(KB_RPC_METHODS.kbList, {}, signal)
  }

  createKnowledgeBase(
    input: { name: string; description?: string; assetsDir?: string; initReadme?: boolean },
    signal?: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    return this.call(KB_RPC_METHODS.kbCreate, input, signal)
  }

  mountKnowledgeBase(
    input: { name: string; rootPath: string; description?: string; assetsDir?: string },
    signal?: AbortSignal,
  ): Promise<KnowledgeBaseRecord> {
    return this.call(KB_RPC_METHODS.kbMount, input, signal)
  }

  updateKnowledgeBase(
    input: { kbId: KnowledgeBaseId; name?: string; description?: string; rootPath?: string; assetsDir?: string },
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
  ): Promise<MarkdownDocument> {
    return this.call(KB_RPC_METHODS.docSave, { kbId, path, content, expectedVersion }, signal)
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

  reindex(kbId?: KnowledgeBaseId, signal?: AbortSignal): Promise<{ ok: true }> {
    return this.call(KB_RPC_METHODS.searchReindex, kbId !== undefined ? { kbId } : {}, signal)
  }

  setSessionBindings(
    sessionId: string,
    kbIds: readonly KnowledgeBaseId[],
    signal?: AbortSignal,
  ): Promise<KbProjectionView> {
    return this.call(KB_RPC_METHODS.bindingsSet, { sessionId, kbIds }, signal)
  }

  getOrCreateKbSession(kbId: KnowledgeBaseId, signal?: AbortSignal): Promise<{ sessionId: string; history: readonly string[] }> {
    return this.call(KB_RPC_METHODS.kbSessionGetOrCreate, { kbId }, signal)
  }

  createNewKbSession(kbId: KnowledgeBaseId, signal?: AbortSignal): Promise<{ sessionId: string; history: readonly string[] }> {
    return this.call(KB_RPC_METHODS.kbSessionCreateNew, { kbId }, signal)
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

  async uploadMarkdownImage(
    kbId: KnowledgeBaseId,
    docPath: DocPath,
    file: File,
    signal?: AbortSignal,
  ): Promise<ImageUploadResult> {
    const params = new URLSearchParams({ kbId, docPath })
    const form = new FormData()
    form.append('file', file, file.name || 'image.png')
    const response = await fetch(`${KB_FETCH_ROUTES.uploadImage}?${params.toString()}`, {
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
    const response = await fetch(`${KB_FETCH_ROUTES.uploadSource}?${params.toString()}`, {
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
    return `${KB_FETCH_ROUTES.asset}?${params.toString()}`
  }

  buildSourceUrl(kbId: KnowledgeBaseId, path: DocPath, options: { download?: boolean; pdf?: boolean } = {}): string {
    const params = new URLSearchParams({ kbId, path })
    if (options.download === true) params.set('download', '1')
    const base = options.pdf === true ? KB_FETCH_ROUTES.sourcePdf : KB_FETCH_ROUTES.source
    return `${base}?${params.toString()}`
  }

  /**
   * Subscribe to Host SSE change events; returns a disposer closing the EventSource.
   * @param onEvent - callback invoked for each parsed event.
   * @returns disposer function.
   */
  subscribeEvents(onEvent: (event: KnowledgeStreamEvent) => void): () => void {
    if (typeof EventSource === 'undefined') return () => {}
    const source = new EventSource(KB_FETCH_ROUTES.events, { withCredentials: true })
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
