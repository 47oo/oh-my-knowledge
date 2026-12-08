import { lowerExtension } from './path.ts'

/** Default extensions allowed for AI file-organization tools (`kb_move`, `kb_delete`). */
export const DEFAULT_AI_ORGANIZE_EXTENSIONS: readonly string[] = ['.md']

/** Default extensions allowed for AI UTF-8 text-editing tools (`kb_create`, `kb_write`, `kb_edit`). */
export const DEFAULT_AI_EDIT_EXTENSIONS: readonly string[] = ['.md']

/** Common quick-select extension chips offered in the plugin settings UI for organize tools. */
export const COMMON_ORGANIZE_EXTENSION_PRESETS: readonly string[] = [
  '.md',
  '.pdf',
  '.docx',
  '.xlsx',
  '.pptx',
  '.csv',
  '.txt',
  '.json',
  '.yaml',
  '*',
]

/** Common quick-select extension chips offered in the plugin settings UI for text-edit tools. */
export const COMMON_EDIT_EXTENSION_PRESETS: readonly string[] = [
  '.md',
  '.txt',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.csv',
  '.mdx',
  '.xml',
  '.html',
]

/** Known binary formats blocked from UTF-8 text-editing tools even when `*` is configured. */
export const BINARY_TEXT_EDIT_BLOCKLIST: ReadonlySet<string> = new Set([
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.bmp',
  '.tif',
  '.tiff',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.7z',
  '.rar',
  '.mp3',
  '.mp4',
  '.wav',
  '.flac',
  '.ogg',
  '.mov',
  '.avi',
  '.mkv',
  '.webm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
  '.bin',
  '.class',
  '.pyc',
  '.sqlite',
  '.db',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.eot',
])

/** Live AI file-extension permission policy applied across all knowledge bases. */
export interface KnowledgeAiPolicy {
  /** Normalized lowercase extensions (e.g. `.md`, `.pdf`) or `*` allowed for `kb_move` and `kb_delete`. */
  readonly aiOrganizeExtensions: readonly string[]
  /** Normalized lowercase extensions (e.g. `.md`, `.txt`) or `*` allowed for `kb_create`, `kb_write`, and `kb_edit`. */
  readonly aiEditExtensions: readonly string[]
}

const VALID_EXTENSION_RE = /^\.[a-z0-9][a-z0-9._+-]{0,31}$/

/** Structured validation failure categories for user-provided extension tokens. */
export type ExtensionValidationErrorKind = 'invalid-token' | 'binary-not-editable'

/** Structured error thrown when a user-provided extension token is malformed or disallowed for UTF-8 editing. */
export class ExtensionValidationError extends Error {
  readonly kind: ExtensionValidationErrorKind
  readonly token: string

  constructor(kind: ExtensionValidationErrorKind, token: string, message: string) {
    super(message)
    this.name = 'ExtensionValidationError'
    this.kind = kind
    this.token = token
  }
}

/**
 * Normalize a single user-supplied suffix token such as `pdf`, `.PDF`, `*.docx`, or `*`.
 * @param raw - raw extension string.
 * @returns canonical lowercase extension starting with `.`, or `*`.
 * @throws ExtensionValidationError when the token contains invalid characters or path traversal segments.
 */
export function normalizeExtensionToken(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '*' || trimmed === '.*' || trimmed === '*.*') return '*'
  const stripped = trimmed.startsWith('*.') ? trimmed.slice(1) : trimmed
  const withDot = stripped.startsWith('.') ? stripped : `.${stripped}`
  if (withDot.includes('..') || !VALID_EXTENSION_RE.test(withDot)) {
    throw new ExtensionValidationError(
      'invalid-token',
      raw.trim(),
      `Invalid file extension "${raw.trim()}". Use suffixes like "md", ".pdf", "docx", or "*".`,
    )
  }
  return withDot
}

/**
 * Parse and validate a user-provided extension list from either a delimited string or string array.
 * Accepts commas, spaces, semicolons, and newlines as separators; deduplicates in order.
 * @param input - raw string or array of extension tokens.
 * @param options - when `rejectBinary` is true, rejects explicit binary formats unsuitable for UTF-8 editing.
 * @returns normalized deduplicated list of extensions.
 */
export function parseExtensionList(
  input: string | readonly string[],
  options: { readonly rejectBinary?: boolean } = {},
): string[] {
  const rawTokens = typeof input === 'string'
    ? input.split(/[\s,;，；]+/u)
    : input.flatMap(item => item.split(/[\s,;，；]+/u))

  const seen = new Set<string>()
  const result: string[] = []
  for (const token of rawTokens) {
    if (token.trim() === '') continue
    const normalized = normalizeExtensionToken(token)
    if (options.rejectBinary === true && normalized !== '*' && BINARY_TEXT_EDIT_BLOCKLIST.has(normalized)) {
      throw new ExtensionValidationError(
        'binary-not-editable',
        normalized,
        `Binary extension "${normalized}" cannot be enabled for UTF-8 text editing (add it to move/delete extensions instead).`,
      )
    }
    if (!seen.has(normalized)) {
      seen.add(normalized)
      result.push(normalized)
    }
  }
  return result
}

/**
 * Check whether an extension or file path belongs to the known binary blocklist.
 * @param extOrPath - extension (`.pdf`) or file path (`docs/report.pdf`).
 * @returns `true` if the extension is a known binary format.
 */
export function isKnownBinaryExtension(extOrPath: string): boolean {
  const trimmed = extOrPath.trim().toLowerCase()
  if (trimmed === '') return false
  const ext = trimmed.startsWith('.') && !trimmed.includes('/') && !trimmed.includes('\\')
    ? trimmed
    : lowerExtension(trimmed)
  return ext !== '' && BINARY_TEXT_EDIT_BLOCKLIST.has(ext)
}

/**
 * Test whether a relative file path matches an allowlist of normalized extensions (or `*`).
 * @param filePath - relative path inside a knowledge base.
 * @param allowlist - normalized extension list.
 * @returns `true` if allowed.
 */
export function matchesExtensionAllowlist(filePath: string, allowlist: readonly string[]): boolean {
  if (allowlist.length === 0) return false
  if (allowlist.includes('*')) return filePath.trim() !== ''
  const ext = lowerExtension(filePath)
  return ext !== '' && allowlist.includes(ext)
}

/**
 * Check whether AI organize tools (`kb_move`, `kb_delete`) may operate on `filePath`.
 * @param filePath - relative file path.
 * @param policy - active AI policy.
 * @returns `true` when permitted by `aiOrganizeExtensions`.
 */
export function canAiOrganizePath(filePath: string, policy: KnowledgeAiPolicy): boolean {
  return matchesExtensionAllowlist(filePath, policy.aiOrganizeExtensions)
}

/**
 * Check whether AI UTF-8 text-editing tools (`kb_create`, `kb_write`, `kb_edit`) may operate on `filePath`.
 * Always rejects known binary extensions even when `*` is configured.
 * @param filePath - relative file path.
 * @param policy - active AI policy.
 * @returns `true` when permitted by `aiEditExtensions` and not a known binary format.
 */
export function canAiEditTextPath(filePath: string, policy: KnowledgeAiPolicy): boolean {
  if (isKnownBinaryExtension(filePath)) return false
  return matchesExtensionAllowlist(filePath, policy.aiEditExtensions)
}

/**
 * Format an extension allowlist for human-readable diagnostics and system prompt summaries.
 * @param extensions - normalized extensions.
 * @returns comma-separated list or `none`.
 */
export function formatExtensionList(extensions: readonly string[]): string {
  return extensions.length === 0 ? 'none' : extensions.join(', ')
}
