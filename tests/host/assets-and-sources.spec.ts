import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { saveMarkdownImage, serveMarkdownAsset } from '../../src/host/assets.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { saveSourceFile, serveSourceFile } from '../../src/host/sources.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord } from '../../src/shared/types.ts'

// Minimal valid 1x1 PNG bytes
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])
const PDF_BYTES = new TextEncoder().encode('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n')
const CSV_BYTES = new TextEncoder().encode('name,score\nAlice,98\n')

describe('assets and reference sources (M1)', () => {
  let rootDir: string
  let outsideDir: string
  let kb: KnowledgeBaseRecord
  const config = resolveKnowledgeConfig({ maxImageBytes: 4096, maxSourceFileBytes: 4096 })

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), 'omk-assets-'))
    outsideDir = await mkdtemp(join(tmpdir(), 'omk-outside-'))
    kb = {
      id: 'kb_assets' as KnowledgeBaseId,
      name: 'Assets KB',
      description: '',
      rootPath: rootDir,
      kind: 'managed',
      assetsDir: 'assets',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  })

  afterEach(async () => {
    await rm(rootDir, { recursive: true, force: true })
    await rm(outsideDir, { recursive: true, force: true })
  })

  it('saves valid images into <kb>/assets with nested relative path and serves with ETag + CSP sandbox', async () => {
    const uploaded = await saveMarkdownImage(kb, config, {
      docPath: 'guides/setup/intro.md',
      filename: 'arch diagram.png',
      mimeType: 'image/png',
      bytes: PNG_BYTES,
    })

    expect(uploaded.relativePath.startsWith('../../assets/')).toBe(true)
    expect(uploaded.markdown).toContain(uploaded.relativePath)

    const req = new Request('http://localhost/api/oh-my-knowledge/asset')
    const res = await serveMarkdownAsset(kb, 'guides/setup/intro.md', uploaded.relativePath, req)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/png')
    expect(res.headers.get('content-security-policy')).toBe('sandbox')
    const etag = res.headers.get('etag')
    expect(etag).toBeTruthy()

    const cachedRes = await serveMarkdownAsset(
      kb,
      'guides/setup/intro.md',
      uploaded.relativePath,
      new Request('http://localhost/api/oh-my-knowledge/asset', { headers: { 'if-none-match': etag! } }),
    )
    expect(cachedRes.status).toBe(304)
  })

  it('rejects spoofed image bytes, oversized images, and symlink asset escapes', async () => {
    await expect(saveMarkdownImage(kb, config, {
      docPath: 'README.md',
      filename: 'fake.png',
      bytes: new TextEncoder().encode('not a png'),
    })).rejects.toMatchObject({ code: 'asset/unsupported-type' })

    await expect(saveMarkdownImage(kb, config, {
      docPath: 'README.md',
      filename: 'huge.png',
      bytes: new Uint8Array(5000).fill(0x89),
    })).rejects.toMatchObject({ code: 'asset/too-large' })

    const outsideImg = join(outsideDir, 'leak.png')
    await writeFile(outsideImg, PNG_BYTES)
    await mkdir(join(rootDir, 'assets'), { recursive: true })
    await symlink(outsideImg, join(rootDir, 'assets', 'leak.png'))

    await expect(
      serveMarkdownAsset(kb, 'README.md', './assets/leak.png', new Request('http://localhost/a')),
    ).rejects.toMatchObject({ code: 'kb/path-outside-root' })
  })

  it('uploads PDF and CSV reference files cleanly, deduplicates collisions, and rejects spoofed PDFs', async () => {
    const first = await saveSourceFile(kb, config, {
      dirPath: 'refs',
      filename: 'Architecture Spec.pdf',
      bytes: PDF_BYTES,
    })
    expect(first.fileKind).toBe('pdf')
    expect(first.path).toBe('refs/Architecture-Spec.pdf')

    const second = await saveSourceFile(kb, config, {
      dirPath: 'refs',
      filename: 'Architecture Spec.pdf',
      bytes: PDF_BYTES,
    })
    expect(second.path).toBe('refs/Architecture-Spec (1).pdf')

    const csv = await saveSourceFile(kb, config, {
      dirPath: 'refs',
      filename: 'metrics.csv',
      bytes: CSV_BYTES,
    })
    expect(csv.fileKind).toBe('csv')

    const download = await serveSourceFile(kb, first.path, new Request('http://localhost/s'), { download: true })
    expect(download.status).toBe(200)
    expect(download.headers.get('content-disposition')).toContain('attachment')

    await expect(saveSourceFile(kb, config, {
      filename: 'spoof.pdf',
      bytes: new TextEncoder().encode('plain text not pdf'),
    })).rejects.toMatchObject({ code: 'source/unsupported-type' })
  })
})
