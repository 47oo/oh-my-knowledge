import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { LocalKnowledgeIndex } from '../../src/search/local-index.ts'
import type { DocPath } from '../../src/shared/types.ts'

describe('LocalKnowledgeIndex (M4)', () => {
  let baseDir: string
  let registry: KnowledgeBaseRegistry
  let extractor: SourceExtractorService
  let index: LocalKnowledgeIndex

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'omk-search-'))
    const config = resolveKnowledgeConfig({ defaultRoot: join(baseDir, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(baseDir, 'reg.json')))
    extractor = new SourceExtractorService(join(baseDir, 'cache'), config)
    index = new LocalKnowledgeIndex(registry, extractor)
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  it('searches Chinese & English across Markdown notes and CSV/PPTX reference files with accurate locators', async () => {
    const kb1 = await registry.createManaged({ name: '研发知识库', initReadme: false })
    const kb2 = await registry.createManaged({ name: '财务资料', initReadme: false })

    await writeFile(
      join(kb1.rootPath, 'architecture.md'),
      '# 系统架构设计\n\n介绍插件化的知识库检索引擎。\n支持增量全文索引。\n',
    )
    await writeFile(
      join(kb2.rootPath, 'budget.csv'),
      '项目,季度,预算\n知识库插件,Q4,50000\n',
    )
    const slide1 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Architecture Review Presentation</a:t></a:p></p:sld>`
    await writeFile(
      join(kb1.rootPath, 'deck.pptx'),
      zipSync({ 'ppt/slides/slide1.xml': strToU8(slide1) }),
    )

    // Cross-KB Chinese search hits both .md (kb1) and .csv (kb2)
    const zhHits = await index.search({ query: '知识库' })
    expect(zhHits.map(h => h.path).sort()).toEqual(['architecture.md', 'budget.csv'])

    const mdHit = zhHits.find(h => h.path === 'architecture.md')!
    expect(mdHit.fileKind).toBe('markdown')
    expect(mdHit.line).toBe(3)
    expect(mdHit.snippets[0]!.highlights.length).toBeGreaterThan(0)

    const csvHit = zhHits.find(h => h.path === 'budget.csv')!
    expect(csvHit.fileKind).toBe('csv')
    expect(csvHit.row).toBe(1)

    // Single-KB + fileKind filter
    const pptHits = await index.search({
      query: '"Architecture Review"',
      kbIds: [kb1.id],
      fileKinds: ['ppt'],
    })
    expect(pptHits).toHaveLength(1)
    expect(pptHits[0]!.path).toBe('deck.pptx')
    expect(pptHits[0]!.page).toBe(1)

    // Incremental update & deletion
    await writeFile(join(kb1.rootPath, 'architecture.md'), '# 已更新\n\n完全不同的内容。\n')
    await index.syncFile(kb1, 'architecture.md' as DocPath)
    const afterUpdate = await index.search({ query: '增量全文索引', kbIds: [kb1.id] })
    expect(afterUpdate).toHaveLength(0)

    const newTerm = await index.search({ query: '完全不同', kbIds: [kb1.id] })
    expect(newTerm).toHaveLength(1)
  })

  it('ignores hash comments inside fenced code blocks when tracking section headings', async () => {
    const kb = await registry.createManaged({ name: 'CodeDocs', initReadme: false })
    await writeFile(
      join(kb.rootPath, 'script.md'),
      '# Real Heading\n\n```bash\n# Fake Comment Heading\necho "unique_needle_xyz"\n```\n',
    )
    const hits = await index.search({ query: 'unique_needle_xyz', kbIds: [kb.id] })
    expect(hits).toHaveLength(1)
    expect(hits[0]!.matchedHeading).toBe('Real Heading')
  })

  it('ignores an old scan completing after a mount moves, including files now under assetsDir', async () => {
    const a = await mkdtemp(join(baseDir, 'old-'))
    const b = await mkdtemp(join(baseDir, 'new-'))
    await writeFile(join(a, 'old.csv'), 'oldterm')
    await mkdir(join(b, 'assets-next'))
    await writeFile(join(b, 'assets-next', 'current.md'), 'newterm')
    const kb = await registry.mountLocal({ rootPath: a })
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const extract = extractor.extract.bind(extractor)
    extractor.extract = async (...args) => {
      started.resolve()
      await resume.promise
      return extract(...args)
    }
    const oldScan = index.syncKnowledgeBase(kb)
    await started.promise
    try {
      await registry.update(kb.id, { rootPath: b })
      expect(await index.search({ query: 'newterm' })).toHaveLength(1)
    } finally {
      resume.resolve()
      await oldScan
    }
    expect(await index.search({ query: 'oldterm' })).toHaveLength(0)
    expect(await index.search({ query: 'newterm' })).toHaveLength(1)
    await registry.update(kb.id, { assetsDir: 'assets-next' })
    expect(await index.search({ query: 'newterm' })).toHaveLength(0)
  })
})
