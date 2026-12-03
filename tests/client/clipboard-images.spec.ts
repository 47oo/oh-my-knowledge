import { describe, expect, it } from 'vitest'
import { extractClipboardImages, type ClipboardDataLike } from '../../src/client/clipboard-images.ts'

const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='

function makeMockDataTransfer(options: {
  items?: Array<{ kind: 'file' | 'string'; type: string; file?: File | null }>
  files?: File[]
  plainText?: string
  html?: string
}): ClipboardDataLike {
  const itemList = (options.items ?? []).map(entry => ({
    kind: entry.kind,
    type: entry.type,
    getAsFile: () => entry.file ?? null,
  }))
  const fileList = options.files ?? []
  return {
    items: itemList,
    files: fileList,
    getData(format: string) {
      if (format === 'text/plain') return options.plainText ?? ''
      if (format === 'text/html') return options.html ?? ''
      return ''
    },
  }
}

describe('extractClipboardImages', () => {
  it('extracts clipboard image items and deduplicates identical entries across items and files', () => {
    const file = new File([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])], 'image.png', {
      type: 'image/png',
      lastModified: 1700000000000,
    })
    const dt = makeMockDataTransfer({
      items: [
        { kind: 'string', type: 'text/html' },
        { kind: 'file', type: 'image/png', file },
      ],
      files: [file],
      html: '<img src="https://example.com/pic.jpg">',
    })

    const extracted = extractClipboardImages(dt)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]).toBe(file)
  })

  it('accepts dropped image files with empty MIME type by extension and ignores non-image files', () => {
    const webp = new File([new Uint8Array([1, 2, 3, 4])], 'diagram.webp', { type: '' })
    const pdf = new File([new Uint8Array([1, 2, 3, 4])], 'spec.pdf', { type: 'application/pdf' })
    const dt = makeMockDataTransfer({
      items: [
        { kind: 'file', type: '', file: webp },
        { kind: 'file', type: 'application/pdf', file: pdf },
      ],
      files: [webp, pdf],
    })

    const extracted = extractClipboardImages(dt)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]?.name).toBe('diagram.webp')
  })

  it('decodes standalone data:image/*;base64 payloads from text/html when no File items exist', () => {
    const dt = makeMockDataTransfer({
      plainText: '',
      html: `<div><img alt="chart" src="data:image/png;base64,${PNG_BASE64}" /></div>`,
    })

    const extracted = extractClipboardImages(dt)
    expect(extracted).toHaveLength(1)
    expect(extracted[0]?.name).toBe('pasted-image-1.png')
    expect(extracted[0]?.type).toBe('image/png')
    expect(extracted[0]?.size).toBeGreaterThan(8)
  })

  it('does not hijack mixed rich-text pastes that contain both plain text and inline base64 icons', () => {
    const dt = makeMockDataTransfer({
      plainText: 'Copied paragraph text from email',
      html: `<p>Copied paragraph text from email <img src="data:image/png;base64,${PNG_BASE64}"></p>`,
    })

    expect(extractClipboardImages(dt)).toEqual([])
  })
})
