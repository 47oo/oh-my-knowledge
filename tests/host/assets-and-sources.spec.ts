import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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
// Minimal valid JPEG SOI + APP0 header bytes
const JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
])
// Minimal valid WebP RIFF....WEBP header bytes
const WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x14, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20,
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
      tags: [],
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

  it('sniffs true image format when browser clipboards upload JPEG/WebP bytes named image.png or blob', async () => {
    const jpegClip = await saveMarkdownImage(kb, config, {
      docPath: 'README.md',
      filename: 'image.png',
      mimeType: 'image/png',
      bytes: JPEG_BYTES,
    })
    expect(jpegClip.mimeType).toBe('image/jpeg')
    expect(jpegClip.relativePath.endsWith('-image.jpg')).toBe(true)
    expect(jpegClip.markdown).toBe(`![](${jpegClip.relativePath})`)

    const servedJpeg = await serveMarkdownAsset(
      kb,
      'README.md',
      jpegClip.relativePath,
      new Request('http://localhost/api/oh-my-knowledge/asset'),
    )
    expect(servedJpeg.status).toBe(200)
    expect(servedJpeg.headers.get('content-type')).toBe('image/jpeg')

    const webpBlob = await saveMarkdownImage(kb, config, {
      docPath: 'notes/daily.md',
      filename: 'blob',
      bytes: WEBP_BYTES,
    })
    expect(webpBlob.mimeType).toBe('image/webp')
    expect(webpBlob.relativePath.startsWith('../assets/')).toBe(true)
    expect(webpBlob.relativePath.endsWith('-blob.webp')).toBe(true)
    expect(webpBlob.markdown).toBe(`![](${webpBlob.relativePath})`)

    const svgWithHeader = await saveMarkdownImage(kb, config, {
      docPath: 'README.md',
      filename: 'diagram.svg',
      bytes: new TextEncoder().encode('<!-- Figma export -->\n<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>'),
    })
    expect(svgWithHeader.mimeType).toBe('image/svg+xml')

    await expect(saveMarkdownImage(kb, config, {
      docPath: 'README.md',
      filename: 'spoof.svg',
      bytes: new TextEncoder().encode('<!-- x --><!DOCTYPE html><html><body><svg></svg></body></html>'),
    })).rejects.toMatchObject({ code: 'asset/unsupported-type' })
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

  it('keeps both files when two uploads choose the same name concurrently', async () => {
    const contents = ['header\none', 'header\ntwo']
    const uploads = await Promise.all(contents.map(text => saveSourceFile(kb, config, {
      filename: 'same.csv', bytes: Buffer.from(text),
    })))
    expect(uploads.map(item => item.path).sort()).toEqual(['same (1).csv', 'same.csv'])
    for (const [i, file] of uploads.entries()) {
      expect(await readFile(join(kb.rootPath, file.path), 'utf8')).toBe(contents[i])
    }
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
