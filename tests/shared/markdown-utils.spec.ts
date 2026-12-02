import { describe, expect, it } from 'vitest'
import { extractHeadings, joinFrontmatterEnvelope, parseFrontmatter, resolveRelativeKbLink } from '../../src/shared/markdown-utils.ts'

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
})
