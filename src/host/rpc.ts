import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-connection'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ZodError } from 'zod'
import {
  bindingsSetRequestSchema,
  docCreateRequestSchema,
  docDeleteRequestSchema,
  docMkdirRequestSchema,
  docMoveRequestSchema,
  docReadRequestSchema,
  docSaveRequestSchema,
  docTreeRequestSchema,
  editsRevertRequestSchema,
  editsStatusRequestSchema,
  KB_FETCH_ROUTES,
  KB_RPC_CHANNEL,
  KB_RPC_METHODS,
  kbCreateRequestSchema,
  kbMountRequestSchema,
  kbRemoveRequestSchema,
  kbSessionContextRequestSchema,
  kbSessionRequestSchema,
  kbUpdateRequestSchema,
  pluginUpdateCheckRequestSchema,
  pluginUpdateStartRequestSchema,
  searchQueryRequestSchema,
  searchReindexRequestSchema,
  settingsUpdateRequestSchema,
  sourceExtractedRequestSchema,
  sourceTablePageRequestSchema,
  versionsCreateRequestSchema,
  versionsListRequestSchema,
  versionsReadRequestSchema,
  versionsRestoreRequestSchema,
  type PingResponse,
  type PluginSettingsSnapshot,
} from '../shared/protocol.ts'
import type { KbEditorSessionService } from '../agent/kb-session.ts'
import type { KbSessionStateService } from '../agent/projection.ts'
import type { SourceExtractorService } from '../extract/service.ts'
import type { LocalKnowledgeIndex } from '../search/local-index.ts'
import { matchesExtensionAllowlist } from '../shared/extension-policy.ts'
import { classifyAnyFileKind, isExcludedKbPath, isInsideAssetsDir, isMarkdownPath } from '../shared/path.ts'
import type { DocPath, DocVersion, KnowledgeBaseId } from '../shared/types.ts'
import type { ResolvedKnowledgeConfig } from './config.ts'
import { httpStatusForKbError, KbError } from './errors.ts'
import { saveMarkdownImage, serveMarkdownAsset } from './assets.ts'
import type { KnowledgeEventBus } from './events-stream.ts'
import {
  createFolder,
  createMarkdownDoc,
  createTextDoc,
  deleteEntry,
  listKnowledgeTree,
  moveEntry,
  readMarkdownDoc,
  readTextDoc,
  resolveKbPath,
  saveMarkdownDoc,
  saveTextDoc,
} from './fs-store.ts'
import type { KnowledgeBaseRegistry } from './registry.ts'
import type { KnowledgeSettingsStore } from './settings-store.ts'
import { saveSourceFile, serveSourceFile } from './sources.ts'
import type { KbUndoLog } from './undo-log.ts'
import type { PluginUpdaterService } from './updater.ts'
import type { FileVersionStore } from './version-store.ts'
import type { KnowledgeWatcher } from './watcher.ts'

export interface HostTransportDeps {
  readonly pluginVersion: string
  readonly readyAt: number
  readonly config: ResolvedKnowledgeConfig
  readonly settings: KnowledgeSettingsStore
  readonly registry: KnowledgeBaseRegistry
  readonly extractor: SourceExtractorService
  readonly searchIndex: LocalKnowledgeIndex
  readonly sessionState: KbSessionStateService
  readonly kbSessions: KbEditorSessionService
  readonly undoLog: KbUndoLog
  readonly versions?: FileVersionStore
  readonly updater?: PluginUpdaterService
  readonly events: KnowledgeEventBus
  readonly watcher: KnowledgeWatcher
  readonly onRegistryChanged?: () => void
  readonly onDocumentChanged?: (kbId: string, path?: string) => void
}

async function readTargetBytesBeforeRevert(
  kb: Awaited<ReturnType<KnowledgeBaseRegistry['get']>>,
  relPath: DocPath,
): Promise<Uint8Array | null> {
  const target = await resolveKbPath(kb, relPath, { mustExist: true })
  return await readFile(target.absPath)
}

function errorToJsonResponse(error: unknown): Response {
  if (error instanceof KbError) {
    return Response.json(
      { ok: false, error: { code: error.code, message: error.message, details: error.details } },
      { status: httpStatusForKbError(error.code) },
    )
  }
  const message = error instanceof Error ? error.message : 'Unexpected server error'
  return Response.json(
    { ok: false, error: { code: 'kb/bad-request', message, details: {} } },
    { status: 500 },
  )
}

async function readUploadPayload(request: Request, fallbackName: string): Promise<{
  readonly filename: string
  readonly mimeType: string | undefined
  readonly bytes: Uint8Array
}> {
  const contentType = request.headers.get('content-type') ?? ''
  if (contentType.toLowerCase().includes('multipart/form-data')) {
    const form = await request.formData()
    const file = form.get('file')
    if (file === null || typeof file === 'string') {
      throw new KbError('kb/bad-request', 'Missing multipart "file" field')
    }
    const bytes = new Uint8Array(await file.arrayBuffer())
    return {
      filename: file.name || fallbackName,
      mimeType: file.type || undefined,
      bytes,
    }
  }
  const url = new URL(request.url)
  const filename = url.searchParams.get('filename') ?? request.headers.get('x-filename') ?? fallbackName
  const bytes = new Uint8Array(await request.arrayBuffer())
  return {
    filename,
    mimeType: contentType || undefined,
    bytes,
  }
}

/**
 * Register the authenticated Fetch routes (including `/api/oh-my-knowledge/rpc`) on `ctx.connection`.
 * Falls back to `connection.rpc.handle('/oh-my-knowledge')` only when a minimal harness omits `connection.fetch`.
 * @param ctx - Cordis Host context.
 * @param deps - core Host services.
 */
export function registerHostTransport(ctx: Context, deps: HostTransportDeps): void {
  const { config, registry, events, watcher } = deps

  const syncWatchers = async () => {
    const list = await registry.list()
    watcher.sync(list)
    deps.onRegistryChanged?.()
  }

  const syncSecondaryState = async (
    operation: string,
    details: Record<string, unknown>,
    task: () => Promise<void>,
  ): Promise<void> => {
    try {
      await task()
    } catch (error: unknown) {
      ctx.logger?.warn?.(`Could not sync secondary plugin state after ${operation}`, { ...details, error })
    }
  }

  const buildSettingsSnapshot = (
    current: Awaited<ReturnType<KnowledgeSettingsStore['load']>>,
  ): PluginSettingsSnapshot => {
    const defaults = deps.settings.getDefaults()
    return {
      visibleExtensions: [...current.visibleExtensions],
      aiOrganizeExtensions: [...current.aiOrganizeExtensions],
      aiEditExtensions: [...current.aiEditExtensions],
      versionsDir: current.versionsDir,
      maxFileVersions: current.maxFileVersions,
      defaults: {
        visibleExtensions: [...defaults.visibleExtensions],
        aiOrganizeExtensions: [...defaults.aiOrganizeExtensions],
        aiEditExtensions: [...defaults.aiEditExtensions],
        versionsDir: defaults.versionsDir,
        maxFileVersions: defaults.maxFileVersions,
      },
    }
  }

  const refreshAfterVisibleExtensionsChange = async (): Promise<void> => {
    deps.searchIndex.invalidateAll()
    const summaries = await registry.list()
    for (const summary of summaries) {
      events.emit({ type: 'kb/changed', reason: 'updated', kbId: summary.id })
      events.emit({ type: 'tree/changed', kbId: summary.id })
    }
  }

  const verifyEditableCustomTextPath = async (
    kb: Awaited<ReturnType<KnowledgeBaseRegistry['get']>>,
    rawPath: string,
    options: { readonly mustExist?: boolean } = { mustExist: true },
  ): Promise<void> => {
    const { visibleExtensions } = await deps.settings.load()
    const resolved = await resolveKbPath(kb, rawPath, { mustExist: options.mustExist })
    if (
      isInsideAssetsDir(resolved.relPath, kb.assetsDir)
      || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)
      || isExcludedKbPath(resolved.relPath)
      || isExcludedKbPath(resolved.canonicalRelPath)
    ) {
      throw new KbError('kb/path-outside-root', `Cannot access hidden, ignored, or assets path: "${resolved.relPath}"`, {
        path: resolved.relPath,
      })
    }
    const allowed = matchesExtensionAllowlist(resolved.relPath, visibleExtensions)
      && matchesExtensionAllowlist(resolved.canonicalRelPath, visibleExtensions)
      && classifyAnyFileKind(resolved.canonicalRelPath) === 'text'
    if (!allowed) {
      throw new KbError('doc/invalid-extension', `Only .md and visible plain-text files can be opened in the text editor: "${resolved.relPath}"`, {
        path: resolved.relPath,
      })
    }
  }

  const dispatchRpc = async (
    method: string,
    payload: unknown,
    signal: AbortSignal,
    peer: { readonly principal: { readonly kind: string } },
  ): Promise<
    | { readonly ok: true; readonly value: unknown }
    | { readonly ok: false; readonly error: { readonly code: string; readonly message: string; readonly details: Record<string, unknown> } }
  > => {
    if (peer.principal.kind !== 'owner') {
      return {
        ok: false,
        error: {
          code: 'kb/forbidden',
          message: 'Knowledge Base requests require owner access.',
          details: {},
        },
      }
    }
    signal.throwIfAborted()
    try {
      switch (method) {
        case KB_RPC_METHODS.ping: {
          const value: PingResponse = {
            plugin: 'oh-my-knowledge',
            version: deps.pluginVersion,
            defaultRoot: config.defaultRoot,
            defaultAssetsDir: config.defaultAssetsDir,
            maxImageBytes: config.maxImageBytes,
            maxSourceFileBytes: config.maxSourceFileBytes,
            maxIndexedTableRows: config.maxIndexedTableRows,
            readyAt: deps.readyAt,
          }
          return { ok: true, value }
        }
        case KB_RPC_METHODS.kbList: {
          const items = await registry.list()
          watcher.sync(items)
          return { ok: true, value: items }
        }
        case KB_RPC_METHODS.kbCreate: {
          const req = kbCreateRequestSchema.parse(payload)
          const created = await registry.createManaged(req)
          await syncWatchers()
          events.emit({ type: 'kb/changed', reason: 'created', kbId: created.id })
          return { ok: true, value: created }
        }
        case KB_RPC_METHODS.kbMount: {
          const req = kbMountRequestSchema.parse(payload)
          const mounted = await registry.mountLocal(req)
          await syncWatchers()
          events.emit({ type: 'kb/changed', reason: 'mounted', kbId: mounted.id })
          return { ok: true, value: mounted }
        }
        case KB_RPC_METHODS.kbUpdate: {
          const req = kbUpdateRequestSchema.parse(payload)
          const previous = await registry.get(req.kbId)
          const updated = await registry.update(req.kbId, req)
          if (!registry.matchesIndexScope(previous)) await deps.searchIndex.removeKnowledgeBase(updated.id)
          await syncWatchers()
          events.emit({ type: 'kb/changed', reason: 'updated', kbId: updated.id })
          return { ok: true, value: updated }
        }
        case KB_RPC_METHODS.kbRemove: {
          const req = kbRemoveRequestSchema.parse(payload)
          const removed = await registry.remove(req.kbId, { deleteFiles: req.deleteFiles })
          await deps.searchIndex.removeKnowledgeBase(removed.record.id)
          await deps.kbSessions.disposeForKnowledgeBase(removed.record.id)
          if (deps.versions !== undefined) {
            await syncSecondaryState(
              'kb.remove (versions)',
              { kbId: removed.record.id },
              () => deps.versions!.removeKnowledgeBase(removed.record.id),
            )
          }
          await syncWatchers()
          events.emit({ type: 'kb/changed', reason: 'removed', kbId: removed.record.id })
          return { ok: true, value: removed }
        }
        case KB_RPC_METHODS.docTree: {
          const req = docTreeRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const { visibleExtensions } = await deps.settings.load()
          const tree = await listKnowledgeTree(kb, visibleExtensions)
          return { ok: true, value: tree }
        }
        case KB_RPC_METHODS.docRead: {
          const req = docReadRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          if (isMarkdownPath(req.path)) {
            const doc = await readMarkdownDoc(kb, req.path)
            return { ok: true, value: doc }
          }
          await verifyEditableCustomTextPath(kb, req.path)
          const doc = await readTextDoc(kb, req.path, { allowAnyText: true })
          return { ok: true, value: doc }
        }
        case KB_RPC_METHODS.docSave: {
          const req = docSaveRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const isMarkdown = isMarkdownPath(req.path)
          if (!isMarkdown) {
            await verifyEditableCustomTextPath(kb, req.path)
          }
          let previousContent: string | null = null
          if (deps.versions !== undefined) {
            try {
              previousContent = isMarkdown
                ? (await readMarkdownDoc(kb, req.path)).content
                : (await readTextDoc(kb, req.path, { allowAnyText: true })).content
            } catch (_unreadablePriorDoc) {
              // Missing or unreadable prior file; save enforces existence/conflict rules next.
            }
          }
          watcher.markInternalWrite(kb.id, req.path)
          const saved = isMarkdown
            ? await saveMarkdownDoc(kb, req.path, req.content, req.expectedVersion)
            : await saveTextDoc(kb, req.path, req.content, req.expectedVersion, { allowAnyText: true })
          if (deps.versions !== undefined) {
            const versionsStore = deps.versions
            const saveOrigin = req.saveOrigin ?? 'manual'
            await syncSecondaryState(
              'doc.save (versions)',
              { kbId: kb.id, path: saved.path, saveOrigin },
              async () => {
                if (previousContent !== null && previousContent !== saved.content) {
                  await versionsStore.captureSnapshot({
                    kbId: kb.id,
                    path: saved.path,
                    bytes: Buffer.from(previousContent, 'utf8'),
                    source: 'auto-save',
                  })
                }
                if (saveOrigin === 'manual') {
                  await versionsStore.captureSnapshot({
                    kbId: kb.id,
                    path: saved.path,
                    bytes: Buffer.from(saved.content, 'utf8'),
                    source: 'manual-save',
                  })
                }
              },
            )
          }
          events.emit({ type: 'doc/changed', kbId: kb.id, path: saved.path, origin: 'self', version: saved.version })
          deps.onDocumentChanged?.(kb.id, saved.path)
          return { ok: true, value: saved }
        }
        case KB_RPC_METHODS.docCreate: {
          const req = docCreateRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const isMarkdown = isMarkdownPath(req.path)
          if (!isMarkdown) {
            await verifyEditableCustomTextPath(kb, req.path, { mustExist: false })
          }
          watcher.markInternalWrite(kb.id, req.path)
          const created = isMarkdown
            ? await createMarkdownDoc(kb, req.path, req.content ?? '')
            : await createTextDoc(kb, req.path, req.content ?? '', { allowAnyText: true })
          events.emit({ type: 'tree/changed', kbId: kb.id, path: created.path })
          deps.onDocumentChanged?.(kb.id, created.path)
          return { ok: true, value: created }
        }
        case KB_RPC_METHODS.docMkdir: {
          const req = docMkdirRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const folderPath = await createFolder(kb, req.path)
          events.emit({ type: 'tree/changed', kbId: kb.id, path: folderPath })
          return { ok: true, value: { path: folderPath } }
        }
        case KB_RPC_METHODS.docMove: {
          const req = docMoveRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const { visibleExtensions } = await deps.settings.load()
          watcher.markInternalWrite(kb.id, req.fromPath)
          watcher.markInternalWrite(kb.id, req.toPath)
          const moved = await moveEntry(kb, req.fromPath, req.toPath, {
            allowSource: true,
            allowedExtensions: visibleExtensions,
          })
          await syncSecondaryState(
            'doc.move (sessions)',
            { kbId: kb.id, fromPath: moved.fromPath, toPath: moved.toPath },
            () => deps.kbSessions.renamePath(kb.id, moved.fromPath, moved.toPath),
          )
          if (deps.versions !== undefined) {
            await syncSecondaryState(
              'doc.move (versions)',
              { kbId: kb.id, fromPath: moved.fromPath, toPath: moved.toPath },
              () => deps.versions!.renamePath(kb.id, moved.fromPath, moved.toPath),
            )
          }
          events.emit({ type: 'tree/changed', kbId: kb.id, path: moved.toPath })
          deps.onDocumentChanged?.(kb.id)
          return { ok: true, value: moved }
        }
        case KB_RPC_METHODS.docDelete: {
          const req = docDeleteRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const { visibleExtensions } = await deps.settings.load()
          watcher.markInternalWrite(kb.id, req.path)
          const deleted = await deleteEntry(kb, req.path, {
            allowSource: true,
            recursive: req.recursive,
            allowedExtensions: visibleExtensions,
          })
          await syncSecondaryState(
            'doc.delete (sessions)',
            { kbId: kb.id, path: deleted.path },
            () => deps.kbSessions.deletePath(kb.id, deleted.path),
          )
          if (deps.versions !== undefined) {
            await syncSecondaryState(
              'doc.delete (versions)',
              { kbId: kb.id, path: deleted.path },
              () => deps.versions!.deletePath(kb.id, deleted.path),
            )
          }
          events.emit({ type: 'tree/changed', kbId: kb.id, path: deleted.path })
          deps.onDocumentChanged?.(kb.id)
          return { ok: true, value: deleted }
        }
        case KB_RPC_METHODS.sourceExtracted: {
          const req = sourceExtractedRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const extracted = await deps.extractor.extract(kb, req.path, signal)
          return { ok: true, value: extracted }
        }
        case KB_RPC_METHODS.sourceTablePage: {
          const req = sourceTablePageRequestSchema.parse(payload)
          const kb = await registry.get(req.kbId)
          const page = await deps.extractor.readTablePage(kb, req.path, {
            sheet: req.sheet,
            rowOffset: req.rowOffset,
            pageSize: req.pageSize,
          })
          return { ok: true, value: page }
        }
        case KB_RPC_METHODS.searchQuery: {
          const req = searchQueryRequestSchema.parse(payload)
          const hits = await deps.searchIndex.search({
            query: req.query,
            kbIds: req.kbIds as KnowledgeBaseId[] | undefined,
            fileKinds: req.fileKinds,
            limit: req.limit,
          }, signal)
          return { ok: true, value: hits }
        }
        case KB_RPC_METHODS.searchReindex: {
          const req = searchReindexRequestSchema.parse(payload)
          if (req.kbId !== undefined && req.path !== undefined) {
            const kb = await registry.get(req.kbId)
            await deps.searchIndex.syncFile(kb, req.path as DocPath, req.force ?? false)
          } else if (req.kbId !== undefined) {
            const all = await registry.list()
            watcher.sync(all)
            const summary = all.find(item => item.id === req.kbId)
            if (summary === undefined) {
              // Delegates to registry.get to throw the standard kb/not-found KbError.
              await registry.get(req.kbId)
              return { ok: true, value: { ok: true } }
            }
            if (summary.available) {
              await deps.searchIndex.syncKnowledgeBase(summary, req.force ?? true)
            } else {
              await deps.searchIndex.removeKnowledgeBase(summary.id)
            }
          } else {
            const all = await registry.list()
            watcher.sync(all)
            const force = req.force ?? true
            for (const kb of all) {
              if (kb.available) {
                await deps.searchIndex.syncKnowledgeBase(kb, force)
              } else {
                await deps.searchIndex.removeKnowledgeBase(kb.id)
              }
            }
          }
          return { ok: true, value: { ok: true } }
        }
        case KB_RPC_METHODS.bindingsSet: {
          const req = bindingsSetRequestSchema.parse(payload)
          const sessionId = req.sessionId as SessionId
          // Validate every requested KB exists before persisting to the Session log.
          const validIds: KnowledgeBaseId[] = []
          for (const id of req.kbIds) {
            const kb = await registry.get(id)
            validIds.push(kb.id)
          }
          const sessionsSvc = ctx.get('sessions')
          const agentsSvc = ctx.get('agents')
          const session = agentsSvc?.get(sessionId)?.session ?? sessionsSvc?.get(sessionId)
          if (session === undefined) {
            const queuedState = deps.sessionState.setPendingBindings(sessionId, validIds)
            return { ok: true, value: queuedState }
          }
          const nextState = deps.sessionState.setBindings(session, validIds)
          const persistence = ctx.get('sessionPersistence' as never) as { flush?(s: Session): Promise<unknown> } | undefined
          await persistence?.flush?.(session)
          return { ok: true, value: nextState }
        }
        case KB_RPC_METHODS.kbSessionGetOrCreate: {
          const req = kbSessionRequestSchema.parse(payload)
          const result = await deps.kbSessions.getOrCreate(req.kbId as KnowledgeBaseId, req.docPath as DocPath | undefined)
          return { ok: true, value: result }
        }
        case KB_RPC_METHODS.kbSessionCreateNew: {
          const req = kbSessionRequestSchema.parse(payload)
          const result = await deps.kbSessions.createNew(req.kbId as KnowledgeBaseId, req.docPath as DocPath | undefined)
          return { ok: true, value: result }
        }
        case KB_RPC_METHODS.kbSessionSetEditorContext: {
          const req = kbSessionContextRequestSchema.parse(payload)
          deps.kbSessions.setEditorContext(req.sessionId as SessionId, req.context)
          return { ok: true, value: { ok: true } }
        }
        case KB_RPC_METHODS.editsRevert: {
          const req = editsRevertRequestSchema.parse(payload)
          const entry = await deps.undoLog.get(req.editId)
          const kb = await registry.get(entry.kbId)
          let beforeRevertBytes: Uint8Array | null = null
          if (deps.versions !== undefined && (entry.op === 'edit' || entry.op === 'write')) {
            try {
              beforeRevertBytes = await readTargetBytesBeforeRevert(kb, entry.path)
            } catch (_unreadableRevertTarget) {
              // Missing or unreadable target; undoLog.revert enforces conflict checks next.
            }
          }
          watcher.markInternalWrite(kb.id, entry.path)
          if (entry.fromPath !== undefined) watcher.markInternalWrite(kb.id, entry.fromPath)
          const reverted = await deps.undoLog.revert(req.editId, kb, { force: req.force })
          if (entry.op === 'move' && entry.fromPath !== undefined) {
            await syncSecondaryState(
              'edits.revert (sessions)',
              { kbId: kb.id, fromPath: entry.path, toPath: reverted.restoredPath },
              () => deps.kbSessions.renamePath(kb.id, entry.path, reverted.restoredPath),
            )
            if (deps.versions !== undefined) {
              await syncSecondaryState(
                'edits.revert (versions)',
                { kbId: kb.id, fromPath: entry.path, toPath: reverted.restoredPath },
                () => deps.versions!.renamePath(kb.id, entry.path, reverted.restoredPath),
              )
            }
          } else if (deps.versions !== undefined && beforeRevertBytes !== null) {
            const bytesToSave = beforeRevertBytes
            await syncSecondaryState(
              'edits.revert (versions backup)',
              { kbId: kb.id, path: reverted.restoredPath },
              async () => {
                await deps.versions!.captureSnapshot({
                  kbId: kb.id,
                  path: reverted.restoredPath,
                  bytes: bytesToSave,
                  source: 'pre-restore',
                })
              },
            )
          }
          events.emit({ type: 'doc/changed', kbId: kb.id, path: reverted.restoredPath, origin: 'ai' })
          events.emit({ type: 'tree/changed', kbId: kb.id, path: reverted.restoredPath })
          deps.onDocumentChanged?.(kb.id, reverted.restoredPath)
          return { ok: true, value: reverted }
        }
        case KB_RPC_METHODS.editsStatus: {
          const req = editsStatusRequestSchema.parse(payload)
          try {
            const entry = await deps.undoLog.get(req.editId)
            return { ok: true, value: { exists: true, reverted: entry.reverted === true } }
          } catch (error: unknown) {
            if (error instanceof KbError && error.code === 'edit/not-found') {
              return { ok: true, value: { exists: false, reverted: false } }
            }
            throw error
          }
        }
        case KB_RPC_METHODS.versionsList: {
          const req = versionsListRequestSchema.parse(payload)
          if (deps.versions === undefined) {
            throw new KbError('kb/path-unavailable', 'File version store is not initialized')
          }
          const kb = await registry.get(req.kbId)
          const value = await deps.versions.listVersions(kb.id, req.path)
          return { ok: true, value }
        }
        case KB_RPC_METHODS.versionsRead: {
          const req = versionsReadRequestSchema.parse(payload)
          if (deps.versions === undefined) {
            throw new KbError('kb/path-unavailable', 'File version store is not initialized')
          }
          const kb = await registry.get(req.kbId)
          const value = await deps.versions.readVersion(kb.id, req.path, req.versionId)
          return { ok: true, value }
        }
        case KB_RPC_METHODS.versionsCreate: {
          const req = versionsCreateRequestSchema.parse(payload)
          if (deps.versions === undefined) {
            throw new KbError('kb/path-unavailable', 'File version store is not initialized')
          }
          const kb = await registry.get(req.kbId)
          const value = await deps.versions.createManualSnapshot(kb, req.path, req.label)
          return { ok: true, value }
        }
        case KB_RPC_METHODS.versionsRestore: {
          const req = versionsRestoreRequestSchema.parse(payload)
          if (deps.versions === undefined) {
            throw new KbError('kb/path-unavailable', 'File version store is not initialized')
          }
          const kb = await registry.get(req.kbId)
          const restored = await deps.versions.restoreVersion(kb, req.path, req.versionId, {
            expectedVersion: req.expectedVersion as DocVersion | undefined,
            force: req.force,
            beforeWrite: relPath => watcher.markInternalWrite(kb.id, relPath),
          })
          events.emit({
            type: 'doc/changed',
            kbId: kb.id,
            path: restored.restoredPath as DocPath,
            origin: 'self',
            version: restored.version as DocVersion,
          })
          events.emit({ type: 'tree/changed', kbId: kb.id, path: restored.restoredPath as DocPath })
          deps.onDocumentChanged?.(kb.id, restored.restoredPath)
          return { ok: true, value: restored }
        }
        case KB_RPC_METHODS.settingsGet: {
          const current = await deps.settings.load()
          return { ok: true, value: buildSettingsSnapshot(current) }
        }
        case KB_RPC_METHODS.settingsUpdate: {
          const req = settingsUpdateRequestSchema.parse(payload)
          const updated = await deps.settings.update(req)
          if (req.visibleExtensions !== undefined) {
            await syncSecondaryState(
              'settings.update (visibleExtensions refresh)',
              {},
              () => refreshAfterVisibleExtensionsChange(),
            )
          }
          return { ok: true, value: buildSettingsSnapshot(updated) }
        }
        case KB_RPC_METHODS.settingsReset: {
          const reset = await deps.settings.reset()
          await syncSecondaryState(
            'settings.reset (visibleExtensions refresh)',
            {},
            () => refreshAfterVisibleExtensionsChange(),
          )
          return { ok: true, value: buildSettingsSnapshot(reset) }
        }
        case KB_RPC_METHODS.pluginUpdateCheck: {
          const req = pluginUpdateCheckRequestSchema.parse(payload)
          if (deps.updater === undefined) {
            throw new KbError('kb/path-unavailable', 'Plugin updater service is not initialized')
          }
          const result = await deps.updater.checkUpdate({ force: req.force, signal })
          return { ok: true, value: result }
        }
        case KB_RPC_METHODS.pluginUpdateStart: {
          pluginUpdateStartRequestSchema.parse(payload)
          if (deps.updater === undefined) {
            throw new KbError('kb/path-unavailable', 'Plugin updater service is not initialized')
          }
          const status = await deps.updater.startUpdate()
          return { ok: true, value: status }
        }
        case KB_RPC_METHODS.pluginUpdateStatus: {
          if (deps.updater === undefined) {
            throw new KbError('kb/path-unavailable', 'Plugin updater service is not initialized')
          }
          return { ok: true, value: await deps.updater.getStatus() }
        }
        default:
          return {
            ok: false,
            error: {
              code: 'kb/unknown-method',
              message: `Unknown Knowledge Base RPC method "${method}".`,
              details: { method },
            },
          }
      }
    } catch (error: unknown) {
      if (signal.aborted) throw error
      if (error instanceof KbError) {
        return { ok: false, error: { code: error.code, message: error.message, details: error.details } }
      }
      if (error instanceof ZodError) {
        return {
          ok: false,
          error: { code: 'kb/bad-request', message: error.issues[0]?.message ?? 'Invalid request payload', details: { issues: error.issues } },
        }
      }
      return {
        ok: false,
        error: {
          code: 'kb/bad-request',
          message: error instanceof Error ? error.message : 'Knowledge Base request failed',
          details: {},
        },
      }
    }
  }

  // Fallback for minimal rpc-only test harnesses without `connection.fetch`.
  // Real DSH hosts always provide `connection.fetch`, which serves `/api/oh-my-knowledge/rpc`
  // under `/api` without hitting DSH <=0.2.2's `owner.webServer` shadow-inject bug in `rpc.handle`.
  ctx.inject(['connection', 'webServer'], (scope) => {
    if (scope.connection.fetch !== undefined || scope.connection.rpc === undefined) return
    scope.effect(() => scope.connection.rpc.handle(KB_RPC_CHANNEL, dispatchRpc), 'oh-my-knowledge: rpc channel')
  })

  // Authenticated Fetch routes under /api/oh-my-knowledge/* (owned by connection.fetch;
  // dsh-client-connection enforces Host/Origin trust, authentication, and owner principal).
  ctx.inject(['connection'], (scope) => {
    // Guard against minimal test stubs that provide `connection.rpc` without `connection.fetch`.
    if (scope.connection.fetch === undefined) return

    // 1. Authenticated unary RPC Fetch route
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.rpc,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const mediaType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
        if (mediaType !== 'application/json') {
          return Response.json(
            { ok: false, error: { code: 'kb/bad-request', message: 'Content-Type must be application/json', details: {} } },
            { status: 415 },
          )
        }
        let body: unknown
        try {
          body = await request.json()
        } catch (_invalidJson) {
          return Response.json(
            { ok: false, error: { code: 'kb/bad-request', message: 'Request body must be valid JSON', details: {} } },
            { status: 400 },
          )
        }
        if (
          typeof body !== 'object'
          || body === null
          || typeof (body as { method?: unknown }).method !== 'string'
          || (body as { method: string }).method.length === 0
        ) {
          return Response.json(
            { ok: false, error: { code: 'kb/bad-request', message: 'Request body must include a non-empty string "method"', details: {} } },
            { status: 400 },
          )
        }
        const { method, payload } = body as { method: string; payload?: unknown }
        try {
          const result = await dispatchRpc(method, payload ?? {}, request.signal, { principal: { kind: 'owner' } })
          return Response.json(result, { status: 200 })
        } catch (error: unknown) {
          if (request.signal.aborted) return new Response('aborted', { status: 499 })
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: rpc fetch route')

    // 2. Authenticated Markdown image asset route
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.asset,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const kbId = url.searchParams.get('kbId') ?? ''
          const docPath = url.searchParams.get('docPath') ?? ''
          const src = url.searchParams.get('src') ?? ''
          const kb = await registry.get(kbId)
          return await serveMarkdownAsset(kb, docPath, src, request)
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: asset fetch route')

    // 3. Authenticated Markdown image upload route
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.uploadImage,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const kbId = url.searchParams.get('kbId') ?? ''
          const docPath = url.searchParams.get('docPath') ?? ''
          const kb = await registry.get(kbId)
          const payload = await readUploadPayload(request, 'image.png')
          const saved = await saveMarkdownImage(kb, config, {
            docPath,
            filename: payload.filename,
            mimeType: payload.mimeType,
            bytes: payload.bytes,
          })
          return Response.json({ ok: true, value: saved }, { status: 200 })
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: image upload route')

    // 4. Authenticated reference file (PDF/Word/Excel/CSV/PPT) upload route
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.uploadSource,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const kbId = url.searchParams.get('kbId') ?? ''
          const dirPath = url.searchParams.get('dirPath') ?? ''
          const overwrite = url.searchParams.get('overwrite') === '1'
          const kb = await registry.get(kbId)
          const payload = await readUploadPayload(request, 'document.pdf')
          const saved = await saveSourceFile(kb, config, {
            dirPath,
            filename: payload.filename,
            bytes: payload.bytes,
            overwrite,
            beforeOverwrite: deps.versions === undefined
              ? undefined
              : async (existingPath, existingBytes) => {
                  await syncSecondaryState(
                    'source.upload (versions)',
                    { kbId: kb.id, path: existingPath },
                    async () => {
                      await deps.versions!.captureSnapshot({
                        kbId: kb.id,
                        path: existingPath,
                        bytes: existingBytes,
                        source: 'upload-overwrite',
                      })
                    },
                  )
                },
          })
          watcher.markInternalWrite(kb.id, saved.path)
          events.emit({ type: 'tree/changed', kbId: kb.id, path: saved.path })
          deps.onDocumentChanged?.(kb.id, saved.path)
          return Response.json({ ok: true, value: saved }, { status: 200 })
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: source upload route')

    // 5. Authenticated reference file read / download route
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.source,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const kbId = url.searchParams.get('kbId') ?? ''
          const path = url.searchParams.get('path') ?? ''
          const download = url.searchParams.get('download') === '1'
          const kb = await registry.get(kbId)
          const { visibleExtensions } = await deps.settings.load()
          return await serveSourceFile(kb, path, request, { download, allowedExtensions: visibleExtensions })
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: source download route')

    // 5b. Authenticated Office-to-PDF preview route (uses optional DSH office-kit)
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.sourcePdf,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const url = new URL(request.url)
          const kbId = url.searchParams.get('kbId') ?? ''
          const path = url.searchParams.get('path') ?? ''
          const kb = await registry.get(kbId)
          const pdfBytes = await deps.extractor.convertToPreviewPdf(kb, path, request.signal)
          const headers = new Headers({
            'Content-Type': 'application/pdf',
            'Content-Length': String(pdfBytes.byteLength),
            'Cache-Control': 'private, no-cache',
            'X-Content-Type-Options': 'nosniff',
          })
          if (request.method === 'HEAD') return new Response(null, { status: 200, headers })
          return new Response(new Uint8Array(pdfBytes), { status: 200, headers })
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: source pdf preview route')

    // 5c. Authenticated historical version snapshot download route
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.versionBlob,
      methods: ['GET', 'HEAD'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          if (deps.versions === undefined) {
            throw new KbError('kb/path-unavailable', 'File version store is not initialized')
          }
          const url = new URL(request.url)
          const kbId = url.searchParams.get('kbId') ?? ''
          const path = url.searchParams.get('path') ?? ''
          const versionId = url.searchParams.get('versionId') ?? ''
          const kb = await registry.get(kbId)
          return await deps.versions.serveVersionBlob(kb, path, versionId, request)
        } catch (error: unknown) {
          return errorToJsonResponse(error)
        }
      },
    }), 'oh-my-knowledge: version blob download route')

    // 6. Authenticated SSE live change stream
    scope.effect(() => scope.connection.fetch.register({
      path: KB_FETCH_ROUTES.events,
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async (request) => events.createSseResponse(request),
    }), 'oh-my-knowledge: sse events route')
  })
}
