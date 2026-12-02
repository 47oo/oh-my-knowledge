import { strFromU8, unzipSync } from 'fflate'
import type { ExtractedSection, ExtractedSourceDocument } from './types.ts'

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

function extractParagraphText(paragraphXml: string): string {
  const parts: string[] = []
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g
  let match: RegExpExecArray | null
  while ((match = tokenRe.exec(paragraphXml)) !== null) {
    if (match[1] !== undefined) parts.push(decodeXmlEntities(match[1]))
    else if (match[0].startsWith('<w:tab')) parts.push('\t')
    else parts.push('\n')
  }
  return parts.join('').trim()
}

/**
 * Extract paragraphs, headings, and table rows from a `.docx` OOXML archive without external native dependencies.
 * @param bytes - raw DOCX bytes.
 * @param sha256 - file digest.
 * @returns {@link ExtractedSourceDocument}.
 */
export function extractDocxBytes(bytes: Uint8Array, sha256: string): ExtractedSourceDocument {
  const archive = unzipSync(bytes)
  const docEntry = archive['word/document.xml']
  if (docEntry === undefined) {
    return {
      version: 1,
      fileKind: 'word',
      sha256,
      size: bytes.byteLength,
      pageCount: 0,
      lowTextPages: [],
      sections: [],
      extractedAt: Date.now(),
    }
  }
  const xml = strFromU8(docEntry)
  const paragraphs: string[] = []
  const pRe = /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g
  let match: RegExpExecArray | null
  while ((match = pRe.exec(xml)) !== null) {
    const inner = match[1] ?? ''
    const text = extractParagraphText(inner)
    if (text === '') continue
    const headingStyle = /<w:pStyle\s+[^>]*w:val="(?:Heading|Title)(\d)?"/i.exec(inner)
    if (headingStyle !== null) {
      const level = Math.min(6, Math.max(1, Number(headingStyle[1] ?? '1')))
      paragraphs.push(`${'#'.repeat(level)} ${text}`)
    } else {
      paragraphs.push(text)
    }
  }

  // Group paragraphs into logical page-sized chunks (~3500 chars each) for targeted AI reading.
  const sections: ExtractedSection[] = []
  let buffer: string[] = []
  let bufferLen = 0
  let page = 1

  const flush = () => {
    if (buffer.length === 0) return
    sections.push({
      locator: { kind: 'page', page },
      title: `Section ${page}`,
      text: buffer.join('\n\n'),
    })
    page += 1
    buffer = []
    bufferLen = 0
  }

  for (const para of paragraphs) {
    if (bufferLen > 0 && bufferLen + para.length > 3500) {
      flush()
    }
    buffer.push(para)
    bufferLen += para.length + 2
  }
  flush()

  return {
    version: 1,
    fileKind: 'word',
    sha256,
    size: bytes.byteLength,
    pageCount: sections.length,
    lowTextPages: [],
    sections,
    extractedAt: Date.now(),
  }
}
