import { describe, expect, it } from 'vitest'
import {
  countMarkdownStats,
  extractHeadings,
  joinFrontmatterEnvelope,
  parseFrontmatter,
  resolveRelativeKbLink,
} from '../../src/shared/markdown-utils.ts'

describe('markdown-utils (M2)', () => {
  it('parses valid YAML frontmatter, preserves body line offset, and round-trips rawEnvelope byte-for-byte', () => {
    const md = [
      '---',
      'title: Architecture',
      'tags:',
      '  - dsh',
      '  - kb',
      '---',
      '# Heading 1',
      'Body text',
    ].join('\n')

    const parsed = parseFrontmatter(md)
    expect(parsed.frontmatter).toEqual({ title: 'Architecture', tags: ['dsh', 'kb'] })
    expect(parsed.bodyStartLine).toBe(7)
    expect(parsed.body).toBe('# Heading 1\nBody text')
    expect(joinFrontmatterEnvelope(parsed.rawEnvelope, '# Updated\n\nNew body\n')).toBe([
      '---',
      'title: Architecture',
      'tags:',
      '  - dsh',
      '  - kb',
      '---',
      '# Updated',
      '',
      'New body',
      '',
    ].join('\n'))
  })

  it('extracts ATX headings while skipping code fences', () => {
    const md = [
      '# Intro',
      '```markdown',
      '# Not a heading',
      '```',
      '## Details',
      '### Sub-section',
    ].join('\n')

    const headings = extractHeadings(md)
    expect(headings.map(h => [h.level, h.text, h.line])).toEqual([
      [1, 'Intro', 1],
      [2, 'Details', 5],
      [3, 'Sub-section', 6],
    ])
  })

  it('resolves internal relative .md and reference links while blocking escapes and external URLs', () => {
    expect(resolveRelativeKbLink('guides/setup/intro.md', '../arch.md#L42')).toEqual({
      path: 'guides/arch.md',
      fileKind: 'markdown',
      line: 42,
    })
    expect(resolveRelativeKbLink('guides/intro.md', './spec.pdf')).toEqual({
      path: 'guides/spec.pdf',
      fileKind: 'pdf',
    })
    expect(resolveRelativeKbLink('guides/intro.md', '../../outside.md')).toBeUndefined()
    expect(resolveRelativeKbLink('guides/intro.md', 'https://example.com/a.md')).toBeUndefined()
  })

  it('counts writing words (CJK chars + non-CJK words) without frontmatter and raw physical lines with frontmatter', () => {
    expect(countMarkdownStats('')).toEqual({ words: 0, lines: 0 })
    expect(countMarkdownStats('\n\n')).toEqual({ words: 0, lines: 3 })
    expect(countMarkdownStats('Hello, world!')).toEqual({ words: 2, lines: 1 })
    expect(countMarkdownStats("Don't stop — it’s 2026!")).toEqual({ words: 4, lines: 1 })

    // Mixed CJK (Chinese/Japanese/Korean) + English + Markdown punctuation
    const mixed = [
      '# 标题 Title',
      '',
      '- **中文测试**与 English words, 123。',
      '- 日本語かなカナ & 한국어',
      '---',
      '| col1 | col2 |',
    ].join('\n')
    // Line 1: 标 题 Title (3)
    // Line 3: 中 文 测 试 与 English words 123 (8)
    // Line 4: 日 本 語 か な カ ナ 한 국 어 (10)
    // Line 6: col1 col2 (2)
    // Total words = 3 + 8 + 10 + 2 = 23; lines = 6
    expect(countMarkdownStats(mixed)).toEqual({ words: 23, lines: 6 })

    // Valid YAML frontmatter is excluded from word count, while raw line count includes frontmatter and CRLF normalization
    const withFrontmatter = [
      '---',
      'title: Ignored Metadata',
      'tags: [alpha, beta]',
      '---',
      '正文 Hello',
      '',
    ].join('\r\n')
    // Body has 正 文 Hello (3 words); raw file has 6 physical lines (including trailing empty line after final \r\n)
    expect(countMarkdownStats(withFrontmatter)).toEqual({ words: 3, lines: 6 })

    // Unclosed frontmatter delimiter is treated as normal body content
    const unclosed = '---\ntitle: Not frontmatter\n'
    expect(countMarkdownStats(unclosed)).toEqual({ words: 3, lines: 3 })
  })
})
