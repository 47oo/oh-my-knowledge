import { normalizeRelativePath } from './path.ts'
import type { DocPath, KnowledgeBaseId } from './types.ts'

/** URI scheme used by canonical Knowledge Base `@` mentions. */
export const KB_MENTION_SCHEME = 'kb://'

const KB_MENTION_PATTERN_SOURCE = String.raw`@\[((?:\\.|[^\\\]])*)\]\((kb://[^\s)]+)\)`

/** Whether a Knowledge Base mention points to a file or a directory. */
export type KbMentionKind = 'file' | 'folder'

/** Input required to format one canonical Knowledge Base `@` mention. */
export interface KbMentionInput {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly kind: KbMentionKind
  readonly label?: string
}

/** Discriminated parsed Knowledge Base mention target. */
export type KbMentionTarget =
  | {
    readonly kind: 'file'
    readonly kbId: KnowledgeBaseId
    readonly path: DocPath
    readonly label: string
  }
  | {
    readonly kind: 'folder'
    readonly kbId: KnowledgeBaseId
    readonly path: DocPath
    readonly label: string
  }

/** One matched canonical Knowledge Base mention with UTF-16 source range. */
export type KbMentionMatch = KbMentionTarget & {
  readonly start: number
  readonly end: number
}

function escapeLabel(label: string): string {
  return label
    .replace(/[\r\n]+/gu, ' ')
    .replace(/[\\\]]/gu, match => `\\${match}`)
}

function unescapeLabel(label: string): string {
  return label.replace(/\\(.)/gu, '$1')
}

function encodeUriPart(value: string): string {
  return encodeURIComponent(value)
    .replace(/\(/gu, '%28')
    .replace(/\)/gu, '%29')
}

function safeDecode(value: string): string | undefined {
  try {
    return decodeURIComponent(value)
  } catch (_malformedEscape) {
    return undefined
  }
}

function defaultLabelForPath(path: DocPath, kind: KbMentionKind): string {
  const slash = path.lastIndexOf('/')
  const name = slash < 0 ? path : path.slice(slash + 1)
  if (kind === 'folder') return `${name}/`
  return name
}

/**
 * Format a Knowledge Base file or directory reference into its canonical `@[label](kb://...)` mention.
 * Directories carry a trailing `/` in both the URI and default label so the model and UI distinguish them from files.
 * @param input - target KB id, normalized relative path, entry kind, and optional display label.
 * @returns canonical mention string.
 */
export function formatKbMention(input: KbMentionInput): string {
  const normalized = normalizeRelativePath(input.path)
  const encodedKbId = encodeUriPart(input.kbId)
  const encodedPath = normalized.split('/').map(encodeUriPart).join('/')
  const trailing = input.kind === 'folder' ? '/' : ''
  let displayLabel: string
  if (input.label !== undefined && input.label.trim() !== '') {
    displayLabel = input.label
  } else {
    displayLabel = defaultLabelForPath(normalized, input.kind)
  }
  if (input.kind === 'folder' && !displayLabel.endsWith('/')) {
    displayLabel = `${displayLabel}/`
  }
  return `@[${escapeLabel(displayLabel)}](${KB_MENTION_SCHEME}${encodedKbId}/${encodedPath}${trailing})`
}

function parseKbMentionUri(uri: string, label: string): KbMentionTarget | undefined {
  if (!uri.startsWith(KB_MENTION_SCHEME)) return undefined
  const body = uri.slice(KB_MENTION_SCHEME.length)
  if (body === '' || body.includes('#') || body.includes('?')) return undefined
  const slash = body.indexOf('/')
  if (slash <= 0) return undefined

  const kbId = safeDecode(body.slice(0, slash))
  const rawRelWithSlash = body.slice(slash + 1)
  if (kbId === undefined || kbId === '' || rawRelWithSlash === '') return undefined

  const isFolder = rawRelWithSlash.endsWith('/')
  const rawRel = isFolder ? rawRelWithSlash.slice(0, -1) : rawRelWithSlash
  if (rawRel === '') return undefined

  const decodedSegments: string[] = []
  for (const segment of rawRel.split('/')) {
    const decoded = safeDecode(segment)
    if (decoded === undefined) return undefined
    decodedSegments.push(decoded)
  }

  let path: DocPath
  try {
    path = normalizeRelativePath(decodedSegments.join('/'))
  } catch (_invalidPath) {
    return undefined
  }

  const kind: KbMentionKind = isFolder ? 'folder' : 'file'
  const resolvedLabel = label !== '' ? label : defaultLabelForPath(path, kind)
  if (kind === 'folder') {
    return {
      kind: 'folder',
      kbId: kbId as KnowledgeBaseId,
      path,
      label: resolvedLabel,
    }
  }
  return {
    kind: 'file',
    kbId: kbId as KnowledgeBaseId,
    path,
    label: resolvedLabel,
  }
}

/**
 * Find the nearest canonical Knowledge Base mention at or after `from`.
 * Malformed URIs or traversal paths are skipped as ordinary text.
 * @param text - text that may contain canonical Knowledge Base mentions.
 * @param from - inclusive UTF-16 offset to begin searching from.
 * @returns matched mention and range, or `undefined` when none follows.
 */
export function nextKbMention(text: string, from = 0): KbMentionMatch | undefined {
  const pattern = new RegExp(KB_MENTION_PATTERN_SOURCE, 'gu')
  pattern.lastIndex = from
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    const rawLabel = match[1] ?? ''
    const uri = match[2] ?? ''
    const parsed = parseKbMentionUri(uri, unescapeLabel(rawLabel))
    if (parsed === undefined) continue
    return {
      ...parsed,
      start: match.index,
      end: match.index + match[0].length,
    }
  }
  return undefined
}

/**
 * Parse a string that must be exactly one canonical Knowledge Base mention.
 * @param mention - candidate mention string.
 * @returns parsed mention target, or `undefined` if the string is not a single valid mention.
 */
export function parseKbMention(mention: string): KbMentionTarget | undefined {
  const match = nextKbMention(mention, 0)
  if (match === undefined || match.start !== 0 || match.end !== mention.length) return undefined
  if (match.kind === 'folder') {
    return {
      kind: 'folder',
      kbId: match.kbId,
      path: match.path,
      label: match.label,
    }
  }
  return {
    kind: 'file',
    kbId: match.kbId,
    path: match.path,
    label: match.label,
  }
}
