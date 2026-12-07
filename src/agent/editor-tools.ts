import type { Agent } from '@deepseek-ai/dsh-agent'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { KbToolError, toKbToolError } from '../host/errors.ts'
import type { KnowledgeEventBus } from '../host/events-stream.ts'
import { createMarkdownDoc, deleteEntry, moveEntry, readMarkdownDoc, saveMarkdownDoc } from '../host/fs-store.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { KbUndoLog } from '../host/undo-log.ts'
import type { KnowledgeWatcher } from '../host/watcher.ts'
import { isMarkdownPath } from '../shared/path.ts'
import type { KbEditMeta } from '../shared/projection.ts'
import type { DocPath, KnowledgeBaseId } from '../shared/types.ts'
import { detachString } from './projection.ts'

export type { KbEditMeta } from '../shared/projection.ts'

/** Cap per-field diff text stored inside durable Session `presentationMeta` (full snapshot lives in `KbUndoLog`). */
const MAX_META_CONTENT_CHARS = 12_000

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
  readonly onDocumentChanged?: (kbId: KnowledgeBaseId, path?: DocPath) => void
  /**
   * Optional confirmation callback for `kb_delete` (wired to DSH `ctx.approval` when available).
   * Return `'approved'` to proceed, `'declined'` to reject, or `'unavailable'` to fall back to `confirmed=true`.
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

function assertMarkdownOnly(path: string): void {
  if (!isMarkdownPath(path)) {
    throw new KbToolError(
      'KB_SOURCE_READ_ONLY',
      `Only Markdown (.md) notes may be modified by AI tools. Reference files (PDF/Word/Excel/CSV/PPT) are strictly read-only: "${path}"`,
    )
  }
}

/**
 * Create the 5 Markdown-only write tools scoped to a single Knowledge Base editor session:
 * `kb_edit`, `kb_write`, `kb_create`, `kb_move`, and `kb_delete`.
 * Binary reference files are strictly read-only and rejected with `KbToolError('KB_SOURCE_READ_ONLY')`.
 * @param deps - scoped KB ID, Host services, undo log, and delete confirmation hook.
 * @returns array of DSH ToolDefinitions.
 */
export function createKbEditorWriteTools(deps: EditorWriteToolDeps) {
  const { kbId, registry, undoLog, events, watcher } = deps

  const kbEdit = defineTool({
    name: 'kb_edit',
    description: 'Apply an exact search-and-replace edit to an existing Markdown (.md) note in the current knowledge base. Saves immediately and records an undo snapshot.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path to the .md note.' },
      oldText: { type: 'string', required: true, description: 'Exact existing text block to replace (must match uniquely unless replaceAll is true).' },
      newText: { type: 'string', required: true, description: 'Replacement Markdown text.' },
      replaceAll: { type: 'boolean', description: 'Replace every occurrence of oldText (default false).' },
    },
    output: editOutput,
    async execute(args, exec) {
      if (args.oldText === '') {
        throw new ToolArgsError(['oldText must not be empty; use kb_write to overwrite an entire document'])
      }
      try {
        assertMarkdownOnly(args.path)
        const kb = await registry.get(kbId)
        const current = await readMarkdownDoc(kb, args.path)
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
          ? current.content.replaceAll(args.oldText, args.newText)
          : current.content.replace(args.oldText, args.newText)

        watcher.markInternalWrite(kb.id, current.path)
        const saved = await saveMarkdownDoc(kb, current.path, nextContent, current.version)
        const entry = await undoLog.record({
          kbId: kb.id,
          op: 'edit',
          path: saved.path,
          beforeContent: current.content,
          afterContent: saved.content,
          afterVersion: saved.version,
        })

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
    description: 'Overwrite an entire existing Markdown (.md) note in the current knowledge base. Saves immediately and records an undo snapshot.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path to the existing .md note.' },
      content: { type: 'string', required: true, description: 'Full new Markdown content.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        assertMarkdownOnly(args.path)
        const kb = await registry.get(kbId)
        const current = await readMarkdownDoc(kb, args.path)
        watcher.markInternalWrite(kb.id, current.path)
        const saved = await saveMarkdownDoc(kb, current.path, args.content, current.version)
        const entry = await undoLog.record({
          kbId: kb.id,
          op: 'write',
          path: saved.path,
          beforeContent: current.content,
          afterContent: saved.content,
          afterVersion: saved.version,
        })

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
    description: 'Create a new Markdown (.md) note in the current knowledge base (refuses to overwrite existing notes).',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path for the new .md note (e.g. notes/summary.md).' },
      content: { type: 'string', required: true, description: 'Initial Markdown content.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        assertMarkdownOnly(args.path)
        const kb = await registry.get(kbId)
        watcher.markInternalWrite(kb.id, args.path)
        const created = await createMarkdownDoc(kb, args.path, args.content)
        const entry = await undoLog.record({
          kbId: kb.id,
          op: 'create',
          path: created.path,
          beforeContent: null,
          afterContent: created.content,
          afterVersion: created.version,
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
    description: 'Rename or move a Markdown (.md) note within the current knowledge base.',
    parameters: {
      fromPath: { type: 'string', required: true, description: 'Current relative path of the .md note.' },
      toPath: { type: 'string', required: true, description: 'Destination relative path ending in .md.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        assertMarkdownOnly(args.fromPath)
        assertMarkdownOnly(args.toPath)
        const kb = await registry.get(kbId)
        watcher.markInternalWrite(kb.id, args.fromPath)
        watcher.markInternalWrite(kb.id, args.toPath)
        const moved = await moveEntry(kb, args.fromPath, args.toPath, { allowSource: false })
        const entry = await undoLog.record({
          kbId: kb.id,
          op: 'move',
          path: moved.toPath,
          fromPath: moved.fromPath,
          beforeContent: null,
          afterContent: null,
        })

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
    description: 'Delete a Markdown (.md) note in the current knowledge base. Requires explicit user confirmation; never deletes PDF/Office/CSV reference files.',
    parameters: {
      path: { type: 'string', required: true, description: 'Relative path of the .md note to delete.' },
      confirmed: { type: 'boolean', description: 'Set to true only after explicit user confirmation when interactive approval is unavailable.' },
    },
    output: editOutput,
    async execute(args, exec) {
      try {
        assertMarkdownOnly(args.path)
        const kb = await registry.get(kbId)
        const current = await readMarkdownDoc(kb, args.path)
        const preview = current.content.slice(0, 300)

        if (deps.confirmDelete !== undefined) {
          const outcome = await deps.confirmDelete({
            kbId: kb.id,
            path: current.path,
            preview,
            signal: exec.signal,
            agent: exec.agent,
            callId: exec.callId,
          })
          if (outcome === 'declined') {
            throw new KbToolError('KB_DELETE_UNCONFIRMED', `Deletion of "${current.path}" was declined by the user.`)
          }
          if (outcome === 'unavailable' && args.confirmed !== true) {
            throw new KbToolError(
              'KB_DELETE_UNCONFIRMED',
              `Deleting "${current.path}" requires explicit user confirmation. Ask the user to confirm before retrying with confirmed=true.`,
            )
          }
        } else if (args.confirmed !== true) {
          throw new KbToolError(
            'KB_DELETE_UNCONFIRMED',
            `Deleting "${current.path}" requires explicit user confirmation. Ask the user to confirm before retrying with confirmed=true.`,
          )
        }

        watcher.markInternalWrite(kb.id, current.path)
        await deleteEntry(kb, current.path, { allowSource: false })
        const entry = await undoLog.record({
          kbId: kb.id,
          op: 'delete',
          path: current.path,
          beforeContent: current.content,
          afterContent: null,
        })

        events.emit({ type: 'tree/changed', kbId: kb.id, path: current.path })
        deps.onDocumentChanged?.(kb.id, current.path)

        const meta = buildBoundedEditMeta({
          editId: entry.editId,
          kbId: kb.id,
          op: 'delete',
          path: current.path,
          beforeContent: current.content,
          afterContent: '',
        })
        return {
          content: `Deleted "${current.path}" (recoverable via editId: ${entry.editId}).`,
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
