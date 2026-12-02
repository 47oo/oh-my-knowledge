import type { SourceFileKind } from '../shared/types.ts'
import type { ExtractedSection, ExtractedSourceDocument } from './types.ts'

const LOW_TEXT_THRESHOLD = 20

interface PdfTextItem {
  str?: string
  hasEOL?: boolean
}

/**
 * Extract page-by-page text from PDF bytes using `pdfjs-dist` legacy Node build,
 * flagging sparse/scanned pages in `lowTextPages`.
 * @param bytes - raw PDF bytes.
 * @param sha256 - file digest.
 * @param fileKind - logical source kind (`pdf`, or `word`/`ppt` when converted via office-kit).
 * @returns {@link ExtractedSourceDocument}.
 */
export async function extractPdfBytes(
  bytes: Uint8Array,
  sha256: string,
  fileKind: SourceFileKind = 'pdf',
): Promise<ExtractedSourceDocument> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: true,
    disableFontFace: true,
    verbosity: 0,
  })
  const doc = await loadingTask.promise
  try {
    const sections: ExtractedSection[] = []
    const lowTextPages: number[] = []

    for (let pageNum = 1; pageNum <= doc.numPages; pageNum += 1) {
      const page = await doc.getPage(pageNum)
      const content = await page.getTextContent()
      const parts: string[] = []
      for (const rawItem of content.items) {
        const item = rawItem as PdfTextItem
        if (typeof item.str === 'string') {
          parts.push(item.str)
          if (item.hasEOL === true) parts.push('\n')
          else parts.push(' ')
        }
      }
      const text = parts.join('').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
      const nonWsLen = text.replace(/\s+/g, '').length
      const lowText = nonWsLen < LOW_TEXT_THRESHOLD
      if (lowText) lowTextPages.push(pageNum)

      sections.push({
        locator: { kind: 'page', page: pageNum },
        title: `Page ${pageNum}`,
        text,
        ...(lowText ? { lowText: true } : {}),
      })
      page.cleanup()
    }

    return {
      version: 1,
      fileKind,
      sha256,
      size: bytes.byteLength,
      pageCount: doc.numPages,
      lowTextPages,
      sections,
      extractedAt: Date.now(),
    }
  } finally {
    await loadingTask.destroy()
  }
}
