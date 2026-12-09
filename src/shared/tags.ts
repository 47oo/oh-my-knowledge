/** Maximum number of tags stored per knowledge base. */
export const MAX_KB_TAGS = 20

/** Maximum character length of a single knowledge base tag. */
export const MAX_KB_TAG_LENGTH = 32

/**
 * Parse and normalize user-entered knowledge base tags from a delimited string or string array.
 * Accepts spaces, commas (ASCII/CJK), Chinese enumeration commas, semicolons, and newlines as delimiters,
 * strips optional leading `#`, deduplicates case-insensitively, and enforces count/length bounds.
 * @param input - raw tag string or array of tag strings.
 * @returns normalized deduplicated tag list preserving first-seen casing.
 */
export function parseKnowledgeBaseTags(input: string | readonly string[] | undefined): string[] {
  if (input === undefined) return []
  const rawTokens = typeof input === 'string'
    ? input.split(/[\s,;，；、]+/u)
    : input.flatMap(item => item.split(/[\s,;，；、]+/u))

  const seen = new Set<string>()
  const tags: string[] = []
  for (const raw of rawTokens) {
    const cleaned = raw.trim().replace(/^#+/, '').trim().slice(0, MAX_KB_TAG_LENGTH)
    if (cleaned === '') continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(cleaned)
    if (tags.length >= MAX_KB_TAGS) break
  }
  return tags
}

/**
 * Format a knowledge base tag list for editable input controls.
 * @param tags - normalized tag array.
 * @returns comma-separated tag string.
 */
export function formatKnowledgeBaseTags(tags: readonly string[]): string {
  return tags.join(', ')
}

const WINDOWS_RESERVED_FOLDER_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

/**
 * Sanitize and validate a user-entered folder name for a new managed knowledge base.
 * Preserves CJK characters and single spaces while stripping path separators and control characters.
 * Returns `null` when the input contains no valid directory characters so callers fail explicitly.
 * @param raw - user-provided folder name.
 * @returns sanitized non-empty folder name, or `null` when invalid.
 */
export function normalizeManagedFolderName(raw: string): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const cleaned = trimmed
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s-]+|[.\s-]+$/g, '')
    .slice(0, 80)
    .trim()
  if (cleaned === '') return null
  if (WINDOWS_RESERVED_FOLDER_RE.test(cleaned)) return `${cleaned}-kb`
  return cleaned
}
