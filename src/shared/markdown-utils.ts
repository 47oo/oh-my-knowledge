import yaml from 'js-yaml'
import { classifyAnyFileKind, normalizeRelativePath } from './path.ts'
import type { DocPath, KnowledgeFileKind } from './types.ts'

/** Parsed YAML frontmatter + Markdown body split. */
export interface ParsedFrontmatter {
  readonly frontmatter: Record<string, unknown> | null
  readonly rawFrontmatter: string | null
  /** Exact verbatim leading frontmatter block including closing delimiter + newline (`''` when absent). */
  readonly rawEnvelope: string
  readonly body: string
  readonly bodyStartLine: number
}

/** One heading entry extracted for TOC outline navigation. */
export interface MarkdownHeading {
  readonly level: number
  readonly text: string
  readonly line: number
  readonly slug: string
}

/** Resolved internal relative link inside the same knowledge base. */
export interface ResolvedInternalLink {
  readonly path: DocPath
  readonly fileKind: KnowledgeFileKind
  readonly line?: number
}

/** Word and physical source-line counts for a Markdown document. */
export interface MarkdownStats {
  /** Writing word count in the body (excluding YAML frontmatter, whitespace, and punctuation): CJK characters + non-CJK words. */
  readonly words: number
  /** Physical line count of the raw Markdown file (0 for an empty file), matching Mirror and AI tool line numbers. */
  readonly lines: number
}

const CJK_CHAR_PATTERN = '[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}]'
const NON_CJK_WORD_CHAR = `(?:(?!${CJK_CHAR_PATTERN})[\\p{L}\\p{N}])`
const MARKDOWN_WORD_TOKEN_RE = new RegExp(
  `${CJK_CHAR_PATTERN}|${NON_CJK_WORD_CHAR}+(?:['’]${NON_CJK_WORD_CHAR}+)*`,
  'gu',
)

/**
 * Count writing words and physical source lines for a Markdown document.
 * Words are counted on the Markdown body after stripping valid leading YAML frontmatter, counting each CJK
 * character as 1 word and each contiguous non-CJK alphanumeric run as 1 word while ignoring whitespace and punctuation.
 * Lines count raw source lines (0 when empty) so the total matches Mirror editor and AI tool line numbers.
 * @param source - raw Markdown file content.
 * @returns writing word count and raw source line count.
 */
export function countMarkdownStats(source: string): MarkdownStats {
  if (source === '') {
    return { words: 0, lines: 0 }
  }
  const normalized = source.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n').length
  const { body } = parseFrontmatter(normalized)
  let words = 0
  for (const _ of body.matchAll(MARKDOWN_WORD_TOKEN_RE)) {
    words += 1
  }
  return { words, lines }
}

/**
 * Count words and physical lines for a plain-text or source-code file without stripping leading `---` separators.
 * @param source - raw UTF-8 text content.
 * @returns word count and physical line count.
 */
export function countPlainTextStats(source: string): MarkdownStats {
  if (source === '') {
    return { words: 0, lines: 0 }
  }
  const normalized = source.replace(/\r\n/g, '\n')
  const lines = normalized.split('\n').length
  let words = 0
  for (const _ of normalized.matchAll(MARKDOWN_WORD_TOKEN_RE)) {
    words += 1
  }
  return { words, lines }
}

/**
 * Split leading YAML frontmatter (`--- ... ---`) from a Markdown document without mutating the body.
 * Invalid YAML leaves the original document intact as body text.
 * @param source - raw Markdown file content.
 * @returns parsed frontmatter fields (when valid mapping) and remaining body.
 */
export function parseFrontmatter(source: string): ParsedFrontmatter {
  const normalized = source.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: null, rawFrontmatter: null, rawEnvelope: '', body: source, bodyStartLine: 1 }
  }
  const lines = normalized.split('\n')
  let closeIndex = -1
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i]?.trim()
    if (trimmed === '---' || trimmed === '...') {
      closeIndex = i
      break
    }
  }
  if (closeIndex < 0) {
    return { frontmatter: null, rawFrontmatter: null, rawEnvelope: '', body: source, bodyStartLine: 1 }
  }
  const rawFrontmatter = lines.slice(1, closeIndex).join('\n')
  try {
    const loaded = yaml.load(rawFrontmatter)
    if (typeof loaded !== 'object' || loaded === null || Array.isArray(loaded)) {
      return { frontmatter: null, rawFrontmatter: null, rawEnvelope: '', body: source, bodyStartLine: 1 }
    }
    const rawEnvelope = `${lines.slice(0, closeIndex + 1).join('\n')}\n`
    const body = lines.slice(closeIndex + 1).join('\n')
    return {
      frontmatter: loaded as Record<string, unknown>,
      rawFrontmatter,
      rawEnvelope,
      body,
      bodyStartLine: closeIndex + 2,
    }
  } catch {
    return { frontmatter: null, rawFrontmatter: null, rawEnvelope: '', body: source, bodyStartLine: 1 }
  }
}

/**
 * Recombine a preserved verbatim YAML frontmatter envelope with an edited Markdown body.
 * @param rawEnvelope - verbatim leading frontmatter block (`''` when none).
 * @param body - edited Markdown body text.
 * @returns complete Markdown document preserving frontmatter byte-for-byte.
 */
export function joinFrontmatterEnvelope(rawEnvelope: string, body: string): string {
  if (rawEnvelope === '') return body
  return `${rawEnvelope}${body}`
}

/**
 * Extract ATX headings (`#` through `######`) from Markdown while ignoring fenced code blocks and YAML frontmatter.
 * @param source - raw Markdown text.
 * @returns ordered list of headings with 1-based source line numbers.
 */
export function extractHeadings(source: string): MarkdownHeading[] {
  const { body, bodyStartLine } = parseFrontmatter(source)
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  const headings: MarkdownHeading[] = []
  let inFence = false
  let fenceChar = ''

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line)
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]![0]!
      if (!inFence) {
        inFence = true
        fenceChar = marker
      } else if (marker === fenceChar) {
        inFence = false
        fenceChar = ''
      }
      continue
    }
    if (inFence) continue

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (headingMatch !== null) {
      const level = headingMatch[1]!.length
      const text = headingMatch[2]!.trim()
      const slug = text
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, '')
        .trim()
        .replace(/\s+/g, '-')
      headings.push({
        level,
        text,
        line: bodyStartLine + i,
        slug: slug || `heading-${bodyStartLine + i}`,
      })
    }
  }
  return headings
}

/**
 * Resolve a relative link authored inside a Markdown file into an internal KB navigation target.
 * Returns `undefined` for external URLs, unsupported extensions, or paths escaping the KB root.
 * @param currentDocPath - POSIX relative path of the current `.md` file.
 * @param rawHref - destination string from Markdown link.
 * @param explicitLine - optional line number already parsed by a delegate.
 * @returns resolved KB path and file kind, or undefined.
 */
export function resolveRelativeKbLink(
  currentDocPath: string,
  rawHref: string,
  explicitLine?: number,
): ResolvedInternalLink | undefined {
  const trimmed = rawHref.trim()
  if (trimmed === '' || /^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith('#') || trimmed.startsWith('/')) {
    return undefined
  }
  const [withoutHash, hash] = trimmed.split('#', 2)
  let cleanRel: string
  try {
    cleanRel = decodeURIComponent((withoutHash ?? '').split('?', 1)[0] ?? '').replaceAll('\\', '/')
  } catch {
    return undefined
  }
  if (cleanRel === '' || cleanRel.endsWith('/')) return undefined

  const docClean = currentDocPath.replaceAll('\\', '/')
  const lastSlash = docClean.lastIndexOf('/')
  const baseSegments = lastSlash < 0 ? [] : docClean.slice(0, lastSlash).split('/').filter(Boolean)
  const relSegments = cleanRel.split('/')
  const stack = [...baseSegments]
  for (const seg of relSegments) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      if (stack.length === 0) return undefined
      stack.pop()
    } else {
      stack.push(seg)
    }
  }
  if (stack.length === 0) return undefined
  let normalized: DocPath
  try {
    normalized = normalizeRelativePath(stack.join('/'))
  } catch {
    return undefined
  }
  const fileKind = classifyAnyFileKind(normalized)

  let line = explicitLine
  if (line === undefined && hash !== undefined) {
    const m = /^L(\d+)/i.exec(hash)
    if (m !== null) line = Number(m[1])
  }
  return { path: normalized, fileKind, ...(line !== undefined ? { line } : {}) }
}
