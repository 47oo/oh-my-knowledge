import { readFile, stat } from 'node:fs/promises'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { KbToolError, toKbToolError } from '../host/errors.ts'
import type { KnowledgeEventBus } from '../host/events-stream.ts'
import {
  computeDocVersion,
  createTextDoc,
  deleteEntry,
  moveEntry,
  readTextDoc,
  resolveKbPath,
  saveTextDoc,
} from '../host/fs-store.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { KbUndoLog } from '../host/undo-log.ts'
import type { KnowledgeWatcher } from '../host/watcher.ts'
import {
  canAiEditTextPath,
  canAiOrganizePath,
  DEFAULT_AI_EDIT_EXTENSIONS,
  DEFAULT_AI_ORGANIZE_EXTENSIONS,
  formatExtensionList,
  isKnownBinaryExtension,
  type KnowledgeAiPolicy,
} from '../shared/extension-policy.ts'
import { isInsideAssetsDir, lowerExtension } from '../shared/path.ts'
import type { KbEditMeta } from '../shared/projection.ts'
import type { DocPath, KnowledgeBaseId } from '../shared/types.ts'
import { detachString } from './projection.ts'

export type { KbEditMeta } from '../shared/projection.ts'

/** Cap per-field diff text stored inside durable Session `presentationMeta` (full snapshot lives in `KbUndoLog`). */
const MAX_META_CONTENT_CHARS = 12_000
/** Maximum byte size for treating a deleted file as inline UTF-8 text in undo-log.json (larger files use blob backup). */
const MAX_INLINE_TEXT_UNDO_BYTES = 2 * 1024 * 1024
/** Default cap for binary undo blob backups when not supplied by plugin config. */
const DEFAULT_MAX_DELETE_BACKUP_BYTES = 50 * 1024 * 1024

const DEFAULT_POLICY: KnowledgeAiPolicy = {
  aiOrganizeExtensions: DEFAULT_AI_ORGANIZE_EXTENSIONS,
  aiEditExtensions: DEFAULT_AI_EDIT_EXTENSIONS,
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function hasBinaryNulByte(bytes: Uint8Array): boolean {
  const probe = Math.min(bytes.byteLength, 8192)
  for (let i = 0; i < probe; i += 1) {
    if (bytes[i] === 0) return true
  }
  return false
}

function buildBoundedEditMeta(input: {
  readonly editId: string
  readonly kbId: KnowledgeBaseId
  readonly op: KbEditMeta['op']
  readonly path: DocPath
  readonly fromPath?: DocPath
  readonly beforeContent: string
  readonly afterContent: string
}): KbEditMeta {
  const beforeTruncated = input.beforeContent.length > MAX_META_CONTENT_CHARS
  const afterTruncated = input.afterContent.length > MAX_META_CONTENT_CHARS
  const beforeSlice = beforeTruncated
    ? `${input.beforeContent.slice(0, MAX_META_CONTENT_CHARS)}\n…[truncated]`
    : input.beforeContent
  const afterSlice = afterTruncated
    ? `${input.afterContent.slice(0, MAX_META_CONTENT_CHARS)}\n…[truncated]`
    : input.afterContent

  return {
    editId: detachString(input.editId),
    kbId: input.kbId,
    op: input.op,
    path: detachString(input.path) as DocPath,
    ...(input.fromPath !== undefined ? { fromPath: detachString(input.fromPath) as DocPath } : {}),
    beforeContent: detachString(beforeSlice),
    afterContent: detachString(afterSlice),
    ...(beforeTruncated || afterTruncated ? { truncated: true } : {}),
  }
}

const editOutputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    content: { type: 'string', required: true },
    meta: { type: 'json', required: true },
  },
} as const

const editOutput = {
  schema: editOutputSchema,
  render: (_args: unknown, value: InferValue<typeof editOutputSchema>) => [
    { type: 'text' as const, text: value.content },
  ],
  presentationMeta: (_args: unknown, value: InferValue<typeof editOutputSchema>) => ({
    kbEdit: value.meta,
  }),
}

export interface EditorWriteToolDeps {
  readonly kbId: KnowledgeBaseId
  readonly registry: KnowledgeBaseRegistry
  readonly undoLog: KbUndoLog
  readonly events: KnowledgeEventBus
  readonly watcher: KnowledgeWatcher
  /** Live reader for configured AI file-extension permissions (defaults to `.md` only). */
  readonly getAiPolicy?: () => KnowledgeAiPolicy | Promise<KnowledgeAiPolicy>
  /** Maximum file size backed up into `<cacheDir>/undo-blobs/` before `kb_delete`. */
  readonly maxDeleteBackupBytes?: number
  readonly onDocumentChanged?: (kbId: KnowledgeBaseId, path?: DocPath) => void
  /** Optional post-commit hook invoked after `kb_edit` or `kb_write` saves updated text, passing the pre-edit text. */
  readonly onContentUpdated?: (kbId: KnowledgeBaseId, path: DocPath, beforeContent: string) => Promise<void>
  readonly onPathMoved?: (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => Promise<void> | void
  readonly onPathDeleted?: (kbId: KnowledgeBaseId, path: DocPath) => Promise<void> | void
  /**
   * Optional confirmation callback for `kb_delete` (wired to DSH `ctx.approval` when available).
   * Only an explicit one-shot approval permits deletion.
   */
  readonly confirmDelete?: (input: {
    kbId: KnowledgeBaseId
    path: DocPath
    preview: string
    signal: AbortSignal
    agent?: Agent
    callId?: string
  }) => Promise<'approved' | 'declined' | 'unavailable'>
}

function assertCanEditText(path: string, policy: KnowledgeAiPolicy): void {
  if (!canAiEditTextPath(path, policy)) {
    if (isKnownBinaryExtension(path) && policy.aiEditExtensions.includes('*')) {
      throw new KbToolError(
        'KB_BINARY_NOT_EDITABLE',
        `Binary file "${path}" cannot be modified by UTF-8 text-editing tools. Use kb_move or kb_delete if its extension is enabled in plugin settings.`,
      )
    }
    throw new KbToolError(
      'KB_SOURCE_READ_ONLY',
      `Text-editing tools are currently restricted to [${formatExtensionList(policy.aiEditExtensions)}]. Configure allowed suffixes in plugin settings: "${path}"`,
    )
  }
}

function assertCanOrganize(path: string, policy: KnowledgeAiPolicy): void {
  if (!canAiOrganizePath(path, policy)) {
    throw new KbToolError(
      'KB_SOURCE_READ_ONLY',
      `Move/delete tools are currently restricted to [${formatExtensionList(policy.aiOrganizeExtensions)}]. Configure allowed suffixes in plugin settings: "${path}"`,
    )
  }
}

/**
 * Create the 5 write tools scoped to a single Knowledge Base editor session:
 * `kb_edit`, `kb_write`, `kb_create`, `kb_move`, and `kb_delete`.
 * Each tool enforces the live user-configured suffix allowlists (`aiEditExtensions` / `aiOrganizeExtensions`),
 * always blocks known binary formats from UTF-8 text editing, and preserves file extensions on `kb_move`.
 * @param deps - scoped KB ID, Host services, policy reader, undo log, and delete confirmation hook.
 * @returns array of DSH ToolDefinitions.
 */
export function createKbEditorWriteTools(deps: EditorWriteToolDeps) {
  const { kbId, registry, undoLog, events, watcher } = deps
  const readPolicy = async (): Promise<KnowledgeAiPolicy> => (await deps.getAiPolicy?.()) ?? DEFAULT_POLICY
  const maxDeleteBackupBytes = deps.maxDeleteBackupBytes ?? DEFAULT_MAX_DELETE_BACKUP_BYTES

  const kbEdit = defineTool({
    name: 'kb_edit',
    description: 'Apply an exact search-and-replace edit to an existing allowed text document (default .md; configurable in plugin settings) in the current knowledge base. Saves immediately and records an undo snapshot.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path to the allowed text file (default .md).' },
      oldText: { type: 'string', required: true, description: 'Exact existing text block to replace (must match uniquely unless replaceAll is true).' },
      newText: { type: 'string', required: true, description: 'Replacement text.' },
      replaceAll: { type: 'boolean', description: 'Replace every occurrence of oldText (default false).' },
    },
    output: editOutput,
    async execute(args, exec) {
      if (args.oldText === '') {
        throw new ToolArgsError(['oldText must not be empty; use kb_write to overwrite an entire document'])
      }
      try {
        const policy = await readPolicy()
        assertCanEditText(args.path, policy)
        const kb = await registry.get(kbId)
        const resolved = await resolveKbPath(kb, args.path, { mustExist: true })
        if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
          throw new KbToolError('KB_PATH_OUTSIDE_ROOT', `Cannot edit files inside reserved assets directory "${kb.assetsDir}".`)
        }
        assertCanEditText(resolved.canonicalRelPath, policy)
        const current = await readTextDoc(kb, resolved.relPath, { allowAnyText: true })
        const occurrences = current.content.split(args.oldText).length - 1
        if (occurrences === 0) {
          throw new KbToolError(
            'KB_EDIT_MATCH_FAILED',
            `oldText was not found in "${current.path}". Read the document first with kb_read to verify exact text.`,
          )
        }
        if (occurrences > 1 && args.replaceAll !== true) {
          throw new KbToolError(
            'KB_EDIT_MATCH_FAILED',
            `oldText matched ${occurrences} locations in "${current.path}". Provide more surrounding context or set replaceAll=true.`,
          )
        }

        const nextContent = args.replaceAll === true
          ? current.content.replaceAll(args.oldText, () => args.newText)
          : current.content.replace(args.oldText, () => args.newText)

        const { entry, result: saved } = await undoLog.commit({
          kbId: kb.id,
          op: 'edit',
          path: current.path,
          beforeContent: current.content,
          afterContent: nextContent,
        }, () => {
          exec.signal.throwIfAborted()
          watcher.markInternalWrite(kb.id, current.path)
          return saveTextDoc(kb, current.path, nextContent, current.version, { allowAnyText: true })
        })

        await deps.onContentUpdated?.(kb.id, saved.path, current.content)
        events.emit({ type: 'doc/changed', kbId: kb.id, path: saved.path, origin: 'ai', version: saved.version })
        deps.onDocumentChanged?.(kb.id, saved.path)

        const meta = buildBoundedEditMeta({
          editId: entry.editId,
          kbId: kb.id,
          op: 'edit',
          path: saved.path,
          beforeContent: current.content,
          afterContent: saved.content,
        })
        return {
          content: `Edited "${saved.path}" successfully (editId: ${entry.editId}).`,
          meta,
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Edit ${args.path}`,
      kind: 'edit',
      rawInput: args.path,
    }),
  })

  const kbWrite = defineTool({
    name: 'kb_write',
    description: 'Overwrite an entire existing allowed text document (default .md; configurable in plugin settings) in the current knowledge base. Saves immediately and records an undo snapshot.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path to the existing allowed text file.' },
      content: { type: 'string', required: true, description: 'Full new text content.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        const policy = await readPolicy()
        assertCanEditText(args.path, policy)
        const kb = await registry.get(kbId)
        const resolved = await resolveKbPath(kb, args.path, { mustExist: true })
        if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
          throw new KbToolError('KB_PATH_OUTSIDE_ROOT', `Cannot edit files inside reserved assets directory "${kb.assetsDir}".`)
        }
        assertCanEditText(resolved.canonicalRelPath, policy)
        const current = await readTextDoc(kb, resolved.relPath, { allowAnyText: true })
        const { entry, result: saved } = await undoLog.commit({
          kbId: kb.id,
          op: 'write',
          path: current.path,
          beforeContent: current.content,
          afterContent: args.content,
        }, () => {
          exec.signal.throwIfAborted()
          watcher.markInternalWrite(kb.id, current.path)
          return saveTextDoc(kb, current.path, args.content, current.version, { allowAnyText: true })
        })

        await deps.onContentUpdated?.(kb.id, saved.path, current.content)
        events.emit({ type: 'doc/changed', kbId: kb.id, path: saved.path, origin: 'ai', version: saved.version })
        deps.onDocumentChanged?.(kb.id, saved.path)

        const meta = buildBoundedEditMeta({
          editId: entry.editId,
          kbId: kb.id,
          op: 'write',
          path: saved.path,
          beforeContent: current.content,
          afterContent: saved.content,
        })
        return {
          content: `Saved "${saved.path}" (${saved.size} bytes, editId: ${entry.editId}).`,
          meta,
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Write ${args.path}`,
      kind: 'edit',
      rawInput: args.path,
    }),
  })

  const kbCreate = defineTool({
    name: 'kb_create',
    description: 'Create a new allowed text document (default .md; configurable in plugin settings) in the current knowledge base (refuses to overwrite existing files).',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path for the new file (e.g. notes/summary.md).' },
      content: { type: 'string', required: true, description: 'Initial file content.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        const policy = await readPolicy()
        assertCanEditText(args.path, policy)
        const kb = await registry.get(kbId)
        const resolved = await resolveKbPath(kb, args.path)
        if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
          throw new KbToolError('KB_PATH_OUTSIDE_ROOT', `Cannot create files inside reserved assets directory "${kb.assetsDir}".`)
        }
        assertCanEditText(resolved.canonicalRelPath, policy)
        const { entry, result: created } = await undoLog.commit({
          kbId: kb.id,
          op: 'create',
          path: resolved.relPath,
          beforeContent: null,
          afterContent: args.content,
        }, () => {
          exec.signal.throwIfAborted()
          watcher.markInternalWrite(kb.id, resolved.relPath)
          return createTextDoc(kb, resolved.relPath, args.content, { allowAnyText: true })
        })

        events.emit({ type: 'tree/changed', kbId: kb.id, path: created.path })
        deps.onDocumentChanged?.(kb.id, created.path)

        const meta = buildBoundedEditMeta({
          editId: entry.editId,
          kbId: kb.id,
          op: 'create',
          path: created.path,
          beforeContent: '',
          afterContent: created.content,
        })
        return {
          content: `Created "${created.path}" (editId: ${entry.editId}).`,
          meta,
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Create ${args.path}`,
      kind: 'edit',
      rawInput: args.path,
    }),
  })

  const kbMove = defineTool({
    name: 'kb_move',
    description: 'Rename or move a file with an allowed extension (default .md; configurable in plugin settings) within the current knowledge base while preserving its file extension.',
    parameters: {
      fromPath: { type: 'string', required: true, description: 'Current relative path of the file.' },
      toPath: { type: 'string', required: true, description: 'Destination relative path with the same file extension.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        const policy = await readPolicy()
        assertCanOrganize(args.fromPath, policy)
        assertCanOrganize(args.toPath, policy)
        const fromExt = lowerExtension(args.fromPath)
        const toExt = lowerExtension(args.toPath)
        if (fromExt !== toExt) {
          throw new KbToolError(
            'KB_INVALID_EXTENSION',
            `kb_move must preserve file extension (${fromExt || 'none'}): "${args.fromPath}" → "${args.toPath}"`,
          )
        }
        const kb = await registry.get(kbId)
        const from = await resolveKbPath(kb, args.fromPath, { mustExist: true })
        const to = await resolveKbPath(kb, args.toPath)
        const { entry, result: moved } = await undoLog.commit({
          kbId: kb.id,
          op: 'move',
          path: to.relPath,
          fromPath: from.relPath,
          beforeContent: null,
          afterContent: null,
        }, () => {
          exec.signal.throwIfAborted()
          watcher.markInternalWrite(kb.id, args.fromPath)
          watcher.markInternalWrite(kb.id, args.toPath)
          return moveEntry(kb, from.relPath, to.relPath, { allowedExtensions: policy.aiOrganizeExtensions })
        })

        await deps.onPathMoved?.(kb.id, moved.fromPath, moved.toPath)
        events.emit({ type: 'tree/changed', kbId: kb.id, path: moved.toPath })
        deps.onDocumentChanged?.(kb.id)

        const meta = buildBoundedEditMeta({
          editId: entry.editId,
          kbId: kb.id,
          op: 'move',
          path: moved.toPath,
          fromPath: moved.fromPath,
          beforeContent: moved.fromPath,
          afterContent: moved.toPath,
        })
        return {
          content: `Moved "${moved.fromPath}" to "${moved.toPath}" (editId: ${entry.editId}).`,
          meta,
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Move ${args.fromPath}`,
      kind: 'edit',
      rawInput: `${args.fromPath} → ${args.toPath}`,
    }),
  })

  const kbDelete = defineTool({
    name: 'kb_delete',
    description: 'Delete a file with an allowed extension (default .md; configurable in plugin settings) in the current knowledge base. Always requires explicit user confirmation and records a recoverable undo snapshot.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path of the file to delete.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        const policy = await readPolicy()
        assertCanOrganize(args.path, policy)
        const kb = await registry.get(kbId)
        const resolved = await resolveKbPath(kb, args.path, { mustExist: true })
        if (isInsideAssetsDir(resolved.relPath, kb.assetsDir) || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)) {
          throw new KbToolError('KB_PATH_OUTSIDE_ROOT', `Cannot delete files inside reserved assets directory "${kb.assetsDir}".`)
        }
        assertCanOrganize(resolved.canonicalRelPath, policy)
        const info = await stat(resolved.absPath)
        if (!info.isFile()) {
          throw new KbToolError('KB_SOURCE_READ_ONLY', `AI tools may only delete regular files, not directories: "${resolved.relPath}"`)
        }

        if (info.size > maxDeleteBackupBytes) {
          throw new KbToolError('KB_BACKUP_TOO_LARGE', 'File exceeds the undo backup limit of ' + formatByteSize(maxDeleteBackupBytes) + '. Deletion refused.')
        }
        const rawBytes = await readFile(resolved.absPath, { signal: exec.signal })
        if (rawBytes.length !== info.size) {
          throw new KbToolError('KB_DOC_CONFLICT', 'File changed while reading the deletion preview.')
        }
        const version = computeDocVersion(info.mtimeMs, info.size, rawBytes)
        const treatAsText = !isKnownBinaryExtension(resolved.relPath)
          && !isKnownBinaryExtension(resolved.canonicalRelPath)
          && info.size <= MAX_INLINE_TEXT_UNDO_BYTES
          && !hasBinaryNulByte(rawBytes)
        const decoded = treatAsText ? rawBytes.toString('utf8') : null
        const textContent = decoded !== null && rawBytes.equals(Buffer.from(decoded)) ? decoded : null
        const binarySummary = `[Binary file: ${resolved.relPath} (${formatByteSize(info.size)})]`
        const outcome = await deps.confirmDelete?.({
          kbId: kb.id,
          path: resolved.relPath,
          preview: textContent?.slice(0, 300) ?? binarySummary,
          signal: exec.signal,
          agent: exec.agent,
          callId: exec.callId,
        })
        exec.signal.throwIfAborted()
        if (outcome !== 'approved') {
          throw new KbToolError('KB_DELETE_UNCONFIRMED', `Deletion of "${resolved.relPath}" requires one-time approval from the host.`)
        }

        const { entry } = await undoLog.commit({
          kbId: kb.id,
          op: 'delete',
          path: resolved.relPath,
          beforeContent: textContent,
          ...(textContent === null ? { beforeBytes: rawBytes } : {}),
          afterContent: null,
        }, async () => {
          const liveKb = await registry.get(kbId)
          const currentPolicy = await readPolicy()
          assertCanOrganize(resolved.relPath, currentPolicy)
          assertCanOrganize(resolved.canonicalRelPath, currentPolicy)
          exec.signal.throwIfAborted()
          watcher.markInternalWrite(kb.id, resolved.relPath)
          return deleteEntry(liveKb, resolved.relPath, {
            allowedExtensions: currentPolicy.aiOrganizeExtensions,
            approved: { absPath: resolved.absPath, version, size: info.size, signal: exec.signal },
          })
        })

        await deps.onPathDeleted?.(kb.id, resolved.relPath)
        events.emit({ type: 'tree/changed', kbId: kb.id, path: resolved.relPath })
        deps.onDocumentChanged?.(kb.id, resolved.relPath)

        const meta = buildBoundedEditMeta({
          editId: entry.editId,
          kbId: kb.id,
          op: 'delete',
          path: resolved.relPath,
          beforeContent: textContent ?? binarySummary,
          afterContent: '',
        })
        return {
          content: `Deleted "${resolved.relPath}" (recoverable via editId: ${entry.editId}).`,
          meta,
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: `Delete ${args.path}`,
      kind: 'edit',
      rawInput: args.path,
    }),
  })

  return [kbEdit, kbWrite, kbCreate, kbMove, kbDelete] as const
}
