import { classifyAnyFileKind, normalizeRelativePath } from './path.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeFileKind } from './types.ts'

/** Parsed `kb://<kbId>/<encodedPath>#...` citation target. */
export interface ParsedKbCitation {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly fileKind: KnowledgeFileKind
  readonly line?: number
  readonly page?: number
  readonly sheet?: string
  readonly row?: number
}

function safeDecode(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

/**
 * Parse an internal `kb://` citation link produced by AI responses into a Knowledge Base navigation target.
 * Supports `#L<line>`, `#page=<N>`, `#sheet=<name>`, and `#row=<N>` fragments.
 * @param href - raw link destination.
 * @returns parsed citation target, or `undefined` when `href` is not a valid `kb://` link.
 */
export function parseKbCitationUrl(href: string): ParsedKbCitation | undefined {
  const trimmed = href.trim()
  if (!trimmed.toLowerCase().startsWith('kb://')) return undefined
  const body = trimmed.slice('kb://'.length)
  const [pathPart, hashPart] = body.split('#', 2)
  if (pathPart === undefined || pathPart === '') return undefined

  const slashIdx = pathPart.indexOf('/')
  if (slashIdx <= 0) return undefined
  const rawKbId = safeDecode(pathPart.slice(0, slashIdx))
  const rawRel = safeDecode(pathPart.slice(slashIdx + 1))
  if (rawKbId === undefined || rawRel === undefined || rawKbId === '' || rawRel === '') return undefined

  if (rawRel.endsWith('/')) return undefined

  let path: DocPath
  try {
    path = normalizeRelativePath(rawRel)
  } catch {
    return undefined
  }
  const fileKind = classifyAnyFileKind(path)

  let line: number | undefined
  let page: number | undefined
  let sheet: string | undefined
  let row: number | undefined

  if (hashPart !== undefined && hashPart !== '') {
    const decodedHash = safeDecode(hashPart)
    if (decodedHash !== undefined) {
      const lineMatch = /^L(\d+)/i.exec(decodedHash)
      const pageMatch = /^page=(\d+)/i.exec(decodedHash)
      const sheetMatch = /^sheet=(.+)$/i.exec(decodedHash)
      const rowMatch = /^row=(\d+)/i.exec(decodedHash)
      if (lineMatch !== null) line = Number(lineMatch[1])
      else if (pageMatch !== null) page = Number(pageMatch[1])
      else if (sheetMatch !== null) sheet = sheetMatch[1]
      else if (rowMatch !== null) row = Number(rowMatch[1])
    }
  }

  return {
    kbId: rawKbId as KnowledgeBaseId,
    path,
    fileKind,
    ...(line !== undefined ? { line } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(sheet !== undefined ? { sheet } : {}),
    ...(row !== undefined ? { row } : {}),
  }
}
