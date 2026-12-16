import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestSession, createTestSessionState } from '../session.ts'
import { foldKbRecord, KB_RECORD_TYPES, KbSessionStateService } from '../../src/agent/projection.ts'
import { createReadOnlyKbTools } from '../../src/agent/tools.ts'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { LocalKnowledgeIndex } from '../../src/search/local-index.ts'
import { parseKbCitationUrl } from '../../src/shared/citation.ts'

describe('M5 multi-KB Q&A projection, citations & read-only tools', () => {
  let baseDir: string
  let registry: KnowledgeBaseRegistry
  let extractor: SourceExtractorService
  let searchIndex: LocalKnowledgeIndex
  let sessionState: KbSessionStateService

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'omk-qa-'))
    const config = resolveKnowledgeConfig({ defaultRoot: join(baseDir, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(baseDir, 'reg.json')))
    extractor = new SourceExtractorService(join(baseDir, 'cache'), config)
    searchIndex = new LocalKnowledgeIndex(registry, extractor)
    sessionState = createTestSessionState()
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  it('parses kb:// citation URLs across Markdown lines, PDF pages, Excel sheets, and CSV rows', () => {
    expect(parseKbCitationUrl('kb://kb_1/guides/intro.md#L25')).toEqual({
      kbId: 'kb_1',
      path: 'guides/intro.md',
      fileKind: 'markdown',
      line: 25,
    })
    expect(parseKbCitationUrl('kb://kb_1/refs/spec.pdf#page=4')).toEqual({
      kbId: 'kb_1',
      path: 'refs/spec.pdf',
      fileKind: 'pdf',
      page: 4,
    })
    expect(parseKbCitationUrl('kb://kb_1/data/q4.xlsx#sheet=Summary')).toEqual({
      kbId: 'kb_1',
      path: 'data/q4.xlsx',
      fileKind: 'excel',
      sheet: 'Summary',
    })
    expect(parseKbCitationUrl('kb://kb_1/data/orders.csv#row=12')).toEqual({
      kbId: 'kb_1',
      path: 'data/orders.csv',
      fileKind: 'csv',
      row: 12,
    })
    expect(parseKbCitationUrl('https://example.com/a.md')).toBeUndefined()
  })

  it('folds durable plugin records cleanly and preserves state reference when unchanged', () => {
    const initial = { mode: 'qa' as const, kbIds: [], editorKbId: null, editorContext: null }
    const bound = foldKbRecord(initial, { type: KB_RECORD_TYPES.bindings, data: { kbIds: ['kb_a', 'kb_b', 'kb_a'] } })
    expect(bound.kbIds).toEqual(['kb_a', 'kb_b'])
    expect(foldKbRecord(bound, { type: KB_RECORD_TYPES.bindings, data: { kbIds: ['kb_a', 'kb_b'] } })).toBe(bound)
    expect(foldKbRecord(bound, { type: KB_RECORD_TYPES.editorContext, data: null })).toBe(bound)

    const editor = foldKbRecord(bound, { type: KB_RECORD_TYPES.editorSession, data: { editorKbId: 'kb_a' } })
    expect(editor.mode).toBe('kb-editor')
    expect(editor.editorKbId).toBe('kb_a')
    expect(editor.kbIds).toEqual(['kb_a'])
    expect(foldKbRecord(editor, { type: KB_RECORD_TYPES.editorSession, data: { editorKbId: 'kb_a' } })).toBe(editor)
  })

  it('restricts kb_list, kb_search, and kb_read strictly to attached KBs', async () => {
    const allowedKb = await registry.createManaged({ name: 'Public KB', tags: ['product', 'faq'], initReadme: false })
    const secretKb = await registry.createManaged({ name: 'Secret KB', initReadme: false })
    await writeFile(join(allowedKb.rootPath, 'faq.md'), '# FAQ\n\nAnswer is 42.\n')
    await writeFile(join(allowedKb.rootPath, 'metrics.csv'), 'k,v\nlatency,12ms\n')
    await writeFile(join(secretKb.rootPath, 'secret.md'), '# Secret\n\nAnswer is 999.\n')

    const session = await createTestSession('sess_1' as SessionId)
    sessionState.setBindings(session, [allowedKb.id])

    const [kbList, kbSearch, kbRead] = createReadOnlyKbTools({
      registry,
      extractor,
      searchIndex,
      sessionState,
    })

    const execCtx = { agent: { session }, signal: new AbortController().signal, callId: 'c1' } as never

    // Listing attached KBs returns only allowedKb along with its tags
    const listRes = await kbList.execute({}, execCtx)
    expect(listRes.content).toContain(allowedKb.id)
    expect(listRes.content).toContain('"product"')
    expect(listRes.content).not.toContain(secretKb.id)

    // Search cannot leak secretKb
    const searchRes = await kbSearch.execute({ query: 'Answer' }, execCtx)
    expect(searchRes.content).toContain('faq.md')
    expect(searchRes.content).not.toContain('secret.md')

    // Direct read of unattached KB is refused with structured HarnessError code
    await expect(kbRead.execute({ kbId: secretKb.id, path: 'secret.md' }, execCtx)).rejects.toMatchObject({
      name: 'KbToolError',
      code: 'KB_NOT_ATTACHED',
    })
    await expect(kbSearch.execute({ query: '   ' }, execCtx)).rejects.toMatchObject({
      name: 'ToolArgsError',
      code: 'INVALID_ARGS',
    })

    // Reading attached CSV returns numbered rows
    const csvRes = await kbRead.execute({ kbId: allowedKb.id, path: 'metrics.csv', rowStart: 1, rowEnd: 5 }, execCtx)
    expect(csvRes.content).toContain('latency | 12ms')

    // Percent-encoded CJK & space paths copied from `@[name](kb://...)` mentions resolve cleanly in kb_list and kb_read
    await mkdir(join(allowedKb.rootPath, '产品 文档'), { recursive: true })
    await writeFile(join(allowedKb.rootPath, '产品 文档', '接口 (v2).md'), '# 接口\n\nDecoded OK\n')
    const encodedDir = encodeURIComponent('产品 文档')
    const encodedFile = `${encodedDir}/${encodeURIComponent('接口 (v2).md').replaceAll('(', '%28').replaceAll(')', '%29')}`

    const encodedListRes = await kbList.execute({ kbId: allowedKb.id, dirPath: encodedDir }, execCtx)
    expect(encodedListRes.content).toContain('接口 (v2).md')

    const encodedReadRes = await kbRead.execute({ kbId: allowedKb.id, path: encodedFile }, execCtx)
    expect(encodedReadRes.content).toContain('Decoded OK')
  })
})
