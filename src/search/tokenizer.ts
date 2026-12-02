const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
const ASCII_TOKEN_RE = /[a-z0-9_.-]+/g

const zhSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null

/** Parsed query terms plus optional exact quoted phrases. */
export interface ParsedSearchQuery {
  readonly raw: string
  readonly terms: readonly string[]
  readonly phrases: readonly string[]
}

/**
 * Tokenize mixed Chinese/CJK and English text into normalized search tokens
 * using `Intl.Segmenter` plus CJK bigrams for reliable substring recall.
 * @param text - source text to tokenize.
 * @returns deduplicated lowercase token set.
 */
export function tokenizeText(text: string): string[] {
  const lower = text.toLowerCase()
  const tokens = new Set<string>()

  // 1. ASCII / code identifier tokens
  let asciiMatch: RegExpExecArray | null
  ASCII_TOKEN_RE.lastIndex = 0
  while ((asciiMatch = ASCII_TOKEN_RE.exec(lower)) !== null) {
    const word = asciiMatch[0]
    if (word.length > 0) {
      tokens.add(word)
      // Also split dotted/hyphenated code identifiers (e.g. ctx.slots -> ctx, slots)
      if (word.includes('.') || word.includes('-') || word.includes('_')) {
        for (const part of word.split(/[._-]+/)) {
          if (part.length > 0) tokens.add(part)
        }
      }
    }
  }

  // 2. CJK word segmentation + bigrams
  if (CJK_CHAR_RE.test(lower)) {
    if (zhSegmenter !== null) {
      for (const seg of zhSegmenter.segment(lower)) {
        if (!seg.isWordLike) continue
        const word = seg.segment.trim()
        if (word.length > 0) tokens.add(word)
        if (CJK_CHAR_RE.test(word) && word.length > 1) {
          const chars = Array.from(word)
          for (let i = 0; i < chars.length - 1; i += 1) {
            tokens.add(`${chars[i]!}${chars[i + 1]!}`)
          }
        }
      }
    } else {
      const cjkRuns = lower.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []
      for (const run of cjkRuns) {
        const chars = Array.from(run)
        for (let i = 0; i < chars.length; i += 1) {
          tokens.add(chars[i]!)
          if (i < chars.length - 1) tokens.add(`${chars[i]!}${chars[i + 1]!}`)
        }
      }
    }
  }

  return [...tokens]
}

/**
 * Parse a user search string into exact `"quoted phrases"` and normalized terms.
 * @param rawQuery - raw user input.
 * @returns structured {@link ParsedSearchQuery}.
 */
export function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  const phrases: string[] = []
  const stripped = rawQuery.replace(/"([^"]+)"/g, (_m, inner: string) => {
    const trimmed = inner.trim().toLowerCase()
    if (trimmed !== '') phrases.push(trimmed)
    return ' '
  })
  const terms = tokenizeText(stripped)
  return {
    raw: rawQuery.trim().toLowerCase(),
    terms,
    phrases,
  }
}
