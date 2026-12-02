import { strFromU8, unzipSync } from 'fflate'
import type { ExtractedSection, ExtractedSourceDocument } from './types.ts'

const LOW_TEXT_THRESHOLD = 20

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
}

function extractDrawingText(xml: string): string {
  const lines: string[] = []
  const paraRe = /<a:p(?:\s[^>]*)?>([\s\S]*?)<\/a:p>/g
  let pMatch: RegExpExecArray | null
  while ((pMatch = paraRe.exec(xml)) !== null) {
    const runs: string[] = []
    const tRe = /<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g
    let tMatch: RegExpExecArray | null
    while ((tMatch = tRe.exec(pMatch[1] ?? '')) !== null) {
      runs.push(decodeXmlEntities(tMatch[1] ?? ''))
    }
    const joined = runs.join('').trim()
    if (joined !== '') lines.push(joined)
  }
  return lines.join('\n')
}

/**
 * Extract slide text and speaker notes per slide from a `.pptx` OOXML archive.
 * Flags slides with sparse text (image/diagram-heavy slides) in `lowTextPages`.
 * @param bytes - raw PPTX bytes.
 * @param sha256 - file digest.
 * @returns {@link ExtractedSourceDocument}.
 */
export function extractPptxBytes(bytes: Uint8Array, sha256: string): ExtractedSourceDocument {
  const archive = unzipSync(bytes)
  const slideEntries = Object.keys(archive)
    .map((name) => {
      const m = /^ppt\/slides\/slide(\d+)\.xml$/i.exec(name)
      return m !== null ? { name, slideNumber: Number(m[1]) } : null
    })
    .filter((item): item is { name: string; slideNumber: number } => item !== null)
    .sort((a, b) => a.slideNumber - b.slideNumber)

  const sections: ExtractedSection[] = []
  const lowTextPages: number[] = []

  for (const { name, slideNumber } of slideEntries) {
    const slideXml = strFromU8(archive[name]!)
    const slideText = extractDrawingText(slideXml)
    const notesKey = `ppt/notesSlides/notesSlide${slideNumber}.xml`
    const notesBytes = archive[notesKey]
    const notesText = notesBytes !== undefined ? extractDrawingText(strFromU8(notesBytes)) : ''

    const combined = notesText !== ''
      ? `${slideText}${slideText !== '' ? '\n\n' : ''}[Notes]\n${notesText}`
      : slideText
    const nonWsLen = combined.replace(/\s+/g, '').length
    const lowText = nonWsLen < LOW_TEXT_THRESHOLD
    if (lowText) lowTextPages.push(slideNumber)

    const firstLine = slideText.split('\n', 1)[0]?.trim()
    sections.push({
      locator: { kind: 'page', page: slideNumber },
      title: firstLine && firstLine.length > 0 ? firstLine.slice(0, 80) : `Slide ${slideNumber}`,
      text: combined,
      ...(lowText ? { lowText: true } : {}),
    })
  }

  return {
    version: 1,
    fileKind: 'ppt',
    sha256,
    size: bytes.byteLength,
    pageCount: slideEntries.length,
    lowTextPages,
    sections,
    extractedAt: Date.now(),
  }
}
