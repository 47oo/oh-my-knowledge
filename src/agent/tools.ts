import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { DefineToolOptions } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SourceExtractorService } from '../extract/service.ts'
import { KbError, KbToolError, toKbToolError } from '../host/errors.ts'
import { type AgentTreeNode, listAgentKnowledgeTree, readMarkdownDoc, readTextDoc, resolveKbPath } from '../host/fs-store.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { LocalKnowledgeIndex } from '../search/local-index.ts'
import {
  canAiEditTextPath,
  DEFAULT_VISIBLE_EXTENSIONS,
  isKnownBinaryExtension,
  matchesExtensionAllowlist,
  type KnowledgeAiPolicy,
} from '../shared/extension-policy.ts'
import { classifyAnyFileKind, classifyFileKind, isExcludedKbPath, isInsideAssetsDir } from '../shared/path.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord, KnowledgeFileKind } from '../shared/types.ts'
import type { KbSessionStateService } from './projection.ts'

const MAX_READ_CHARS = 18_000

type ToolContentBlock = ReturnType<DefineToolOptions<Record<string, never>, never>['output']['render']>[number]
export type ToolImageAttachmentRef = Extract<ToolContentBlock, { type: 'image' }>['attachment']

const textOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { content: { type: 'string', required: true } },
  } as const,
  render: (_args: unknown, value: { content: string }): ToolContentBlock[] => [{ type: 'text', text: value.content }],
}

type StoredPageImage = {
  readonly attachmentId: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

const renderPageOutput = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      summary: { type: 'string', required: true },
      attachments: { type: 'json', required: true },
    },
  } as const,
  render: (_args: unknown, value: { summary: string; attachments: unknown }): ToolContentBlock[] => {
    const blocks: ToolContentBlock[] = [{ type: 'text', text: value.summary }]
    if (Array.isArray(value.attachments)) {
      for (const item of value.attachments) {
        if (typeof item === 'object' && item !== null && 'attachmentId' in item) {
          blocks.push({
            type: 'image',
            attachment: item as ToolImageAttachmentRef,
          })
        }
      }
    }
    return blocks
  },
}

export interface ReadOnlyToolDeps {
  readonly registry: KnowledgeBaseRegistry
  readonly extractor: SourceExtractorService
  readonly searchIndex: LocalKnowledgeIndex
  readonly sessionState: KbSessionStateService
  /** Optional fixed KB scope (used by KB-page isolated editor sessions). */
  readonly fixedKbId?: KnowledgeBaseId
  /** Optional live reader for configured AI file-extension permissions (allows listing and reading custom-policy files). */
  readonly getAiPolicy?: () => KnowledgeAiPolicy | Promise<KnowledgeAiPolicy>
  /** Optional live reader for configured visible directory file extensions (controls `kb_list` and `kb_read` for plain text). */
  readonly getVisibleExtensions?: () => readonly string[] | Promise<readonly string[]>
  /** Optional attachment persistence callback (wired to `ctx.attachments.saveImage`). */
  readonly saveImage?: (input: { data: Uint8Array; mediaType: 'image/png'; name: string }) => Promise<ToolImageAttachmentRef | undefined>
}

function authorizedKbIdsFor(session: Session | undefined, deps: ReadOnlyToolDeps): KnowledgeBaseId[] {
  if (deps.fixedKbId !== undefined) return [deps.fixedKbId]
  if (session === undefined) return []
  const state = deps.sessionState.stateOf(session)
  if (state.mode === 'kb-editor' && state.editorKbId !== null) {
    return [state.editorKbId as KnowledgeBaseId]
  }
  return state.kbIds as KnowledgeBaseId[]
}

function tryDecodePercentPath(raw: string): string | undefined {
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return undefined
  try {
    const decoded = raw.split('/').map(segment => decodeURIComponent(segment)).join('/')
    return decoded === raw ? undefined : decoded
  } catch (_malformedEscape) {
    return undefined
  }
}

async function resolveToolFilePath(kb: KnowledgeBaseRecord, rawPath: string): Promise<string> {
  const decoded = tryDecodePercentPath(rawPath)
  if (decoded === undefined) return rawPath
  try {
    await resolveKbPath(kb, rawPath, { mustExist: true })
    return rawPath
  } catch (error: unknown) {
    if (error instanceof KbError && error.code === 'doc/not-found') {
      try {
        const fallback = await resolveKbPath(kb, decoded, { mustExist: true })
        return fallback.relPath
      } catch (_decodedMissing) {
        return rawPath
      }
    }
    return rawPath
  }
}

function findDirSubtree(nodes: readonly AgentTreeNode[], dirPath: string): readonly AgentTreeNode[] | undefined {
  if (dirPath === '') return nodes
  for (const node of nodes) {
    if (node.kind === 'folder') {
      if (node.path === dirPath) return node.children
      if (dirPath.startsWith(`${node.path}/`)) {
        return findDirSubtree(node.children, dirPath)
      }
    }
  }
  return undefined
}

/**
 * Create the 4 read-only Knowledge Base tools (`kb_list`, `kb_search`, `kb_read`, `kb_render_page`).
 * Every tool enforces strict session-level authorization and throws structured `HarnessError` instances on failure.
 * @param deps - Host services and optional fixed KB scope.
 * @returns array of DSH ToolDefinitions.
 */
export function createReadOnlyKbTools(deps: ReadOnlyToolDeps) {
  const resolvePolicy = async (): Promise<KnowledgeAiPolicy | undefined> => (
    deps.getAiPolicy !== undefined ? await deps.getAiPolicy() : undefined
  )
  const resolveVisibleExtensions = async (): Promise<readonly string[]> => (
    deps.getVisibleExtensions !== undefined ? await deps.getVisibleExtensions() : DEFAULT_VISIBLE_EXTENSIONS
  )

  const kbList = defineTool({
    name: 'kb_list',
    description: 'List attached knowledge bases, or list files matching the configured visible directory file types and AI extension settings inside an attached knowledge base directory.',
    parameters: {
      kbId: { type: 'string', description: 'Optional attached knowledge base ID. Omit to list attached knowledge bases.' },
      dirPath: { type: 'string', description: 'Optional relative folder path inside the knowledge base.' },
    },
    output: textOutput,
    async execute(args, exec) {
      try {
        const allowed = authorizedKbIdsFor(exec.agent?.session, deps)
        if (allowed.length === 0) {
          return { content: JSON.stringify({ attachedKnowledgeBases: [], notice: 'No knowledge bases are attached to this conversation.' }) }
        }
        if (args.kbId === undefined || args.kbId.trim() === '') {
          const all = await deps.registry.list()
          const filtered = all
            .filter(kb => allowed.includes(kb.id))
            .map(kb => ({
              id: kb.id,
              name: kb.name,
              tags: kb.tags,
              description: kb.description,
              available: kb.available,
              markdownCount: kb.markdownCount,
              sourceCount: kb.sourceCount,
            }))
          return { content: JSON.stringify({ attachedKnowledgeBases: filtered }, null, 2) }
        }
        const targetId = args.kbId.trim() as KnowledgeBaseId
        if (!allowed.includes(targetId)) {
          throw new KbToolError('KB_NOT_ATTACHED', `Knowledge base "${targetId}" is not attached to this conversation.`)
        }
        const kb = await deps.registry.get(targetId)
        const [policy, visibleExtensions] = await Promise.all([resolvePolicy(), resolveVisibleExtensions()])
        const tree = await listAgentKnowledgeTree(kb, policy, visibleExtensions)
        let dir = (args.dirPath ?? '').trim().replace(/^\/+|\/+$/g, '')
        let entries = findDirSubtree(tree, dir)
        if (entries === undefined) {
          const decoded = tryDecodePercentPath(dir)
          if (decoded !== undefined) {
            const fallbackEntries = findDirSubtree(tree, decoded)
            if (fallbackEntries !== undefined) {
              dir = decoded
              entries = fallbackEntries
            }
          }
        }
        if (entries === undefined) {
          throw new KbToolError('KB_DOC_NOT_FOUND', `Directory "${dir}" does not exist in knowledge base "${kb.name}".`)
        }
        const summary = entries.map(node => (
          node.kind === 'folder'
            ? { kind: 'folder', name: node.name, path: node.path, childCount: node.children.length }
            : { kind: 'file', name: node.name, path: node.path, fileKind: node.fileKind, readOnly: node.readOnly, size: node.size }
        ))
        return { content: JSON.stringify({ kbId: kb.id, kbName: kb.name, dirPath: dir, entries: summary }, null, 2) }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'List knowledge base',
      kind: 'read',
      rawInput: args.kbId ? `${args.kbId}${args.dirPath ? `/${args.dirPath}` : ''}` : 'attached knowledge bases',
    }),
  })

  const kbSearch = defineTool({
    name: 'kb_search',
    description: 'Full-text search across Markdown notes, visible plain-text/code files, and extracted PDF/Word/Excel/CSV/PPT reference files in the attached knowledge bases.',
    parameters: {
      query: { type: 'string', required: true, description: 'Keywords or "exact phrase" to search for.' },
      kbIds: { type: 'array', items: { type: 'string' }, description: 'Optional subset of attached knowledge base IDs.' },
      fileKinds: {
        type: 'array',
        items: { type: 'string', enum: ['markdown', 'text', 'pdf', 'word', 'excel', 'csv', 'ppt'] },
        description: 'Optional file type filter.',
      },
      limit: { type: 'number', description: 'Maximum hits to return (1–30, default 10).' },
    },
    output: textOutput,
    async execute(args, exec) {
      if (args.query.trim() === '') {
        throw new ToolArgsError(['query must be a non-empty string'])
      }
      try {
        const allowed = authorizedKbIdsFor(exec.agent?.session, deps)
        if (allowed.length === 0) {
          return { content: JSON.stringify({ hits: [], notice: 'No knowledge bases are attached to this conversation.' }) }
        }
        const requestedIds = Array.isArray(args.kbIds) && args.kbIds.length > 0
          ? (args.kbIds as KnowledgeBaseId[])
          : allowed
        for (const id of requestedIds) {
          if (!allowed.includes(id)) {
            throw new KbToolError('KB_NOT_ATTACHED', `Knowledge base "${id}" is not attached to this conversation.`)
          }
        }
        const hits = await deps.searchIndex.search({
          query: args.query,
          kbIds: requestedIds,
          fileKinds: args.fileKinds as KnowledgeFileKind[] | undefined,
          limit: Math.min(30, Math.max(1, Math.trunc(args.limit ?? 10))),
        }, exec.signal)
        return {
          content: JSON.stringify({
            hits: hits.map(h => ({
              kbId: h.kbId,
              kbName: h.kbName,
              path: h.path,
              fileKind: h.fileKind,
              title: h.title,
              ...(h.line !== undefined ? { line: h.line } : {}),
              ...(h.page !== undefined ? { page: h.page } : {}),
              ...(h.sheet !== undefined ? { sheet: h.sheet } : {}),
              ...(h.row !== undefined ? { row: h.row } : {}),
              citation: h.line !== undefined
                ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#L${h.line}`
                : h.page !== undefined
                  ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#page=${h.page}`
                  : h.sheet !== undefined
                    ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#sheet=${encodeURIComponent(h.sheet)}`
                    : h.row !== undefined
                      ? `kb://${h.kbId}/${encodeURIComponent(h.path)}#row=${h.row}`
                      : `kb://${h.kbId}/${encodeURIComponent(h.path)}`,
              snippet: h.snippets[0]?.text ?? '',
            })),
          }, null, 2),
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Search knowledge base',
      kind: 'search',
      rawInput: args.query,
    }),
  })

  const kbRead = defineTool({
    name: 'kb_read',
    description: 'Read a Markdown note or visible plain-text/code file (by line range), or a reference file (PDF/Word/PPT by page range, Excel by sheet, CSV/TSV by row range) from an attached knowledge base.',
    parameters: {
      kbId: { type: 'string', required: true, description: 'Attached knowledge base ID.' },
      path: { type: 'string', required: true, description: 'Relative file path inside the knowledge base.' },
      startLine: { type: 'number', description: '1-based start line for Markdown or plain-text files.' },
      endLine: { type: 'number', description: '1-based inclusive end line for Markdown or plain-text files.' },
      pageStart: { type: 'number', description: '1-based start page for PDF/Word/PPT files.' },
      pageEnd: { type: 'number', description: '1-based inclusive end page for PDF/Word/PPT files.' },
      sheet: { type: 'string', description: 'Worksheet name for Excel files.' },
      rowStart: { type: 'number', description: '1-based start row for Excel or CSV/TSV files.' },
      rowEnd: { type: 'number', description: '1-based inclusive end row for Excel or CSV/TSV files.' },
    },
    output: textOutput,
    async execute(args, exec) {
      if (args.kbId.trim() === '' || args.path.trim() === '') {
        throw new ToolArgsError(['kbId and path must be non-empty strings'])
      }
      try {
        const allowed = authorizedKbIdsFor(exec.agent?.session, deps)
        const kbId = args.kbId.trim() as KnowledgeBaseId
        if (!allowed.includes(kbId)) {
          throw new KbToolError('KB_NOT_ATTACHED', `Knowledge base "${kbId}" is not attached to this conversation.`)
        }
        const kb = await deps.registry.get(kbId)
        const targetPath = await resolveToolFilePath(kb, args.path)
        const fileKind = classifyFileKind(targetPath)
        if (fileKind === undefined) {
          const [policy, visibleExtensions] = await Promise.all([resolvePolicy(), resolveVisibleExtensions()])
          if (isExcludedKbPath(targetPath)) {
            throw new KbToolError('KB_PATH_OUTSIDE_ROOT', `Cannot read hidden or excluded file: "${targetPath}".`)
          }
          const canReadCustomText = (candidate: string): boolean => {
            if (isKnownBinaryExtension(candidate)) return false
            if (policy !== undefined && canAiEditTextPath(candidate, policy)) return true
            return classifyAnyFileKind(candidate) === 'text' && matchesExtensionAllowlist(candidate, visibleExtensions)
          }
          if (!canReadCustomText(targetPath)) {
            throw new KbToolError('KB_INVALID_EXTENSION', `Unsupported file type: "${targetPath}"`)
          }
          const resolved = await resolveKbPath(kb, targetPath, { mustExist: true })
          if (
            isInsideAssetsDir(resolved.relPath, kb.assetsDir)
            || isInsideAssetsDir(resolved.canonicalRelPath, kb.assetsDir)
            || isExcludedKbPath(resolved.relPath)
            || isExcludedKbPath(resolved.canonicalRelPath)
          ) {
            throw new KbToolError('KB_PATH_OUTSIDE_ROOT', `Cannot read hidden, ignored, or assets file: "${resolved.relPath}".`)
          }
          if (!canReadCustomText(resolved.canonicalRelPath)) {
            throw new KbToolError('KB_INVALID_EXTENSION', `Unsupported file type: "${targetPath}"`)
          }
          const doc = await readTextDoc(kb, resolved.relPath, { allowAnyText: true })
          const lines = doc.content.replace(/\r\n/g, '\n').split('\n')
          const start = Math.max(1, Math.trunc(args.startLine ?? 1))
          const end = Math.min(lines.length, Math.trunc(args.endLine ?? Math.min(lines.length, start + 250)))
          const numbered = lines.slice(start - 1, end).map((text, idx) => `${start + idx}: ${text}`).join('\n')
          const truncated = numbered.length > MAX_READ_CHARS
          const body = truncated ? `${numbered.slice(0, MAX_READ_CHARS)}\n...[truncated]` : numbered
          return {
            content: JSON.stringify({
              kbId: kb.id,
              path: doc.path,
              fileKind: 'text',
              totalLines: lines.length,
              startLine: start,
              endLine: end,
              truncated,
              text: body,
            }, null, 2),
          }
        }

        if (fileKind === 'markdown') {
          const doc = await readMarkdownDoc(kb, targetPath)
          const lines = doc.content.replace(/\r\n/g, '\n').split('\n')
          const start = Math.max(1, Math.trunc(args.startLine ?? 1))
          const end = Math.min(lines.length, Math.trunc(args.endLine ?? Math.min(lines.length, start + 250)))
          const numbered = lines.slice(start - 1, end).map((text, idx) => `${start + idx}: ${text}`).join('\n')
          const truncated = numbered.length > MAX_READ_CHARS
          const body = truncated ? `${numbered.slice(0, MAX_READ_CHARS)}\n...[truncated]` : numbered
          return {
            content: JSON.stringify({
              kbId: kb.id,
              path: doc.path,
              fileKind: 'markdown',
              totalLines: lines.length,
              startLine: start,
              endLine: end,
              truncated,
              text: body,
            }, null, 2),
          }
        }

        if (fileKind === 'csv' || (fileKind === 'excel' && (args.sheet !== undefined || args.rowStart !== undefined))) {
          const rowStart = Math.max(1, Math.trunc(args.rowStart ?? 1))
          const pageSize = Math.min(200, Math.max(1, Math.trunc((args.rowEnd ?? rowStart + 99) - rowStart + 1)))
          const table = await deps.extractor.readTablePage(kb, targetPath, {
            sheet: args.sheet,
            rowOffset: rowStart - 1,
            pageSize,
          })
          const formatted = table.rows.map((r, i) => `${rowStart + i}: ${r.join(' | ')}`).join('\n')
          return {
            content: JSON.stringify({
              kbId: kb.id,
              path: targetPath,
              fileKind,
              sheet: table.sheet,
              sheets: table.sheets,
              encoding: table.encoding,
              totalRows: table.totalRows,
              rowStart,
              rowEnd: rowStart + table.rows.length - 1,
              text: formatted.slice(0, MAX_READ_CHARS),
            }, null, 2),
          }
        }

        const extracted = await deps.extractor.extract(kb, targetPath, exec.signal)
        const pStart = Math.max(1, Math.trunc(args.pageStart ?? 1))
        const pEnd = Math.trunc(args.pageEnd ?? pStart + 5)
        const selected = extracted.sections.filter((sec) => {
          if (sec.locator.kind === 'page') return sec.locator.page >= pStart && sec.locator.page <= pEnd
          return true
        })

        const chunks: string[] = []
        let used = 0
        for (const sec of selected) {
          const header = sec.locator.kind === 'page'
            ? `[Page ${sec.locator.page}]${sec.title ? ` ${sec.title}` : ''}`
            : sec.locator.kind === 'sheet'
              ? `[Sheet: ${sec.locator.sheet}]`
              : `[Rows ${sec.locator.rowStart}-${sec.locator.rowEnd}]`
          const block = `${header}\n${sec.text}`
          if (used + block.length > MAX_READ_CHARS) {
            chunks.push(`${block.slice(0, Math.max(0, MAX_READ_CHARS - used))}\n...[truncated]`)
            break
          }
          chunks.push(block)
          used += block.length + 2
        }
        return {
          content: JSON.stringify({
            kbId: kb.id,
            path: targetPath,
            fileKind,
            pageCount: extracted.pageCount,
            lowTextPages: extracted.lowTextPages,
            sheets: extracted.sheets?.map(s => s.name),
            text: chunks.join('\n\n'),
          }, null, 2),
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Read knowledge base file',
      kind: 'read',
      rawInput: `${args.path}${args.pageStart ? ` p.${args.pageStart}` : args.sheet ? ` [${args.sheet}]` : ''}`,
    }),
  })

  const kbRenderPage = defineTool({
    name: 'kb_render_page',
    description: 'Render selected pages (1–4) of a PDF, Word, or PowerPoint file in an attached knowledge base into PNG images for visual inspection when `kb_read` reports scanned `lowTextPages` or chart slides.',
    parameters: {
      kbId: { type: 'string', required: true, description: 'Attached knowledge base ID.' },
      path: { type: 'string', required: true, description: 'Relative path to the PDF/Word/PPT file.' },
      pages: { type: 'array', required: true, items: { type: 'number' }, description: '1-based page numbers to render (1 to 4 pages).' },
    },
    output: renderPageOutput,
    async execute(args, exec) {
      if (args.pages.length === 0) {
        throw new ToolArgsError(['pages must contain at least one 1-based page number'])
      }
      try {
        const allowed = authorizedKbIdsFor(exec.agent?.session, deps)
        const kbId = args.kbId.trim() as KnowledgeBaseId
        if (!allowed.includes(kbId)) {
          throw new KbToolError('KB_NOT_ATTACHED', `Knowledge base "${kbId}" is not attached to this conversation.`)
        }
        const kb = await deps.registry.get(kbId)
        const targetPath = await resolveToolFilePath(kb, args.path)
        const images = await deps.extractor.renderPageImages(kb, targetPath, args.pages, exec.signal)
        const attachments: StoredPageImage[] = []
        if (deps.saveImage !== undefined) {
          for (const img of images) {
            const ref = await deps.saveImage({
              data: Buffer.from(img.base64, 'base64'),
              mediaType: 'image/png',
              name: `${targetPath.replaceAll('/', '_')}_p${img.page}.png`,
            })
            if (ref !== undefined) {
              attachments.push({
                attachmentId: ref.attachmentId,
                mediaType: ref.mediaType,
                bytes: ref.bytes,
                width: ref.width,
                height: ref.height,
                ...ref.name === undefined ? {} : { name: ref.name },
              })
            }
          }
        }
        return {
          summary: `Rendered ${images.length} page(s) of "${targetPath}" (${images.map(i => `p.${i.page}`).join(', ')}).${attachments.length === 0 ? ' Attachment store unavailable; images were not persisted.' : ''}`,
          attachments,
        }
      } catch (error: unknown) {
        throw toKbToolError(error, exec.signal)
      }
    },
    presentCall: args => ({
      card: 'generic',
      title: 'Render document page',
      kind: 'read',
      rawInput: `${args.path} (${args.pages.join(', ')})`,
    }),
  })

  return [kbList, kbSearch, kbRead, kbRenderPage] as const
}
