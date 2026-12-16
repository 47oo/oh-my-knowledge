import { describe, expect, it } from 'vitest'
import { formatKbMention, nextKbMention, parseKbMention } from '../../src/shared/mention.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'

describe('Knowledge Base canonical @ mention grammar', () => {
  it('formats and round-trips file and directory mentions including CJK, spaces, parentheses, and brackets', () => {
    const kbId = 'kb_prod_1' as KnowledgeBaseId

    const fileMention = formatKbMention({
      kbId,
      path: '产品设计/接口文档 (v2) [终版].pdf' as DocPath,
      kind: 'file',
    })
    expect(fileMention).toBe(
      `@[接口文档 (v2) [终版\\].pdf](kb://kb_prod_1/${encodeURIComponent('产品设计')}/${encodeURIComponent('接口文档 (v2) [终版].pdf').replaceAll('(', '%28').replaceAll(')', '%29')})`,
    )
    expect(parseKbMention(fileMention)).toEqual({
      kbId,
      path: '产品设计/接口文档 (v2) [终版].pdf',
      kind: 'file',
      label: '接口文档 (v2) [终版].pdf',
    })

    const folderMention = formatKbMention({
      kbId,
      path: 'guides/api specs' as DocPath,
      kind: 'folder',
    })
    expect(folderMention).toBe('@[api specs/](kb://kb_prod_1/guides/api%20specs/)')
    expect(parseKbMention(folderMention)).toEqual({
      kbId,
      path: 'guides/api specs',
      kind: 'folder',
      label: 'api specs/',
    })
  })

  it('scans multiple mentions in user text and ignores traversal or malformed URIs', () => {
    const valid1 = formatKbMention({ kbId: 'kb_1' as KnowledgeBaseId, path: 'notes/a.md' as DocPath, kind: 'file' })
    const valid2 = formatKbMention({ kbId: 'kb_2' as KnowledgeBaseId, path: 'specs' as DocPath, kind: 'folder' })
    const text = `请结合 ${valid1}、@[bad](kb://kb_1/../secret.md) 和 ${valid2} 总结差异。`

    const first = nextKbMention(text, 0)
    expect(first).toBeDefined()
    expect(first!.kbId).toBe('kb_1')
    expect(first!.path).toBe('notes/a.md')
    expect(first!.kind).toBe('file')

    const second = nextKbMention(text, first!.end)
    expect(second).toBeDefined()
    expect(second!.kbId).toBe('kb_2')
    expect(second!.path).toBe('specs')
    expect(second!.kind).toBe('folder')

    expect(nextKbMention(text, second!.end)).toBeUndefined()
    expect(parseKbMention('@[bad](kb://kb_1/%E0%A4%A/a.md)')).toBeUndefined()
  })
})
