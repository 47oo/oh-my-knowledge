import iconv from 'iconv-lite'
import Papa from 'papaparse'
import type { ExtractedSection, ExtractedSourceDocument, TablePageData } from './types.ts'

const CSV_CHUNK_ROWS = 100

/**
 * Detect and decode CSV/TSV text bytes across UTF-8 BOM, UTF-16 LE/BE BOM, strict UTF-8, and GB18030/GBK.
 * @param bytes - raw file bytes.
 * @returns decoded text and detected encoding label.
 */
export function decodeTabularText(bytes: Uint8Array): { readonly text: string; readonly encoding: string } {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { text: buf.subarray(3).toString('utf8'), encoding: 'utf-8-bom' }
  }
  // UTF-16 LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { text: iconv.decode(buf.subarray(2), 'utf16-le'), encoding: 'utf-16le' }
  }
  // UTF-16 BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { text: iconv.decode(buf.subarray(2), 'utf16-be'), encoding: 'utf-16be' }
  }
  // Strict UTF-8 check
  try {
    const strict = new TextDecoder('utf-8', { fatal: true })
    return { text: strict.decode(buf), encoding: 'utf-8' }
  } catch {
    // Fallback to GB18030 (superset of GBK, standard for Chinese Excel CSV exports)
    return { text: iconv.decode(buf, 'gb18030'), encoding: 'gb18030' }
  }
}

function parseDelimitedRows(text: string, isTsv: boolean): string[][] {
  const parsed = Papa.parse<string[]>(text, {
    delimiter: isTsv ? '\t' : ',',
    skipEmptyLines: 'greedy',
    dynamicTyping: false,
  })
  return parsed.data.map(row => row.map(cell => (cell ?? '').toString()))
}

/**
 * Extract structured row-block sections from a CSV or TSV file with automatic encoding detection.
 * @param bytes - raw CSV/TSV bytes.
 * @param sha256 - file digest.
 * @param options - delimiter selection and indexing row cap.
 * @returns {@link ExtractedSourceDocument}.
 */
export function extractCsvBytes(
  bytes: Uint8Array,
  sha256: string,
  options: { readonly isTsv: boolean; readonly maxIndexedRows: number },
): ExtractedSourceDocument {
  const { text, encoding } = decodeTabularText(bytes)
  const allRows = parseDelimitedRows(text, options.isTsv)
  const totalRows = allRows.length
  const indexedCount = Math.min(totalRows, options.maxIndexedRows)
  const truncatedRows = totalRows > options.maxIndexedRows
  const headers = allRows[0] ?? []

  const sections: ExtractedSection[] = []
  for (let start = 0; start < indexedCount; start += CSV_CHUNK_ROWS) {
    const end = Math.min(start + CSV_CHUNK_ROWS, indexedCount)
    const slice = allRows.slice(start, end)
    const blockText = slice.map(r => r.join(' | ')).join('\n')
    sections.push({
      locator: { kind: 'rows', rowStart: start + 1, rowEnd: end, totalRows },
      title: `Rows ${start + 1}–${end}`,
      text: blockText,
    })
  }

  return {
    version: 1,
    fileKind: 'csv',
    sha256,
    size: bytes.byteLength,
    encoding,
    lowTextPages: [],
    sheets: [{
      name: options.isTsv ? 'TSV' : 'CSV',
      rowCount: totalRows,
      columnCount: headers.length,
      headers,
    }],
    totalRows,
    truncatedRows,
    sections,
    extractedAt: Date.now(),
  }
}

/**
 * Read a paginated slice of rows from a CSV or TSV file for preview or AI reading.
 * @param bytes - raw CSV/TSV bytes.
 * @param options - delimiter, row offset, and page size.
 * @returns paginated {@link TablePageData}.
 */
export function readCsvTablePage(
  bytes: Uint8Array,
  options: { readonly isTsv: boolean; readonly rowOffset?: number; readonly pageSize?: number },
): TablePageData {
  const { text, encoding } = decodeTabularText(bytes)
  const allRows = parseDelimitedRows(text, options.isTsv)
  const rowOffset = Math.max(0, options.rowOffset ?? 0)
  const pageSize = Math.min(Math.max(1, options.pageSize ?? 200), 1000)
  const slice = allRows.slice(rowOffset, rowOffset + pageSize)
  const rawLines = text.replace(/\r\n/g, '\n').split('\n').slice(rowOffset, rowOffset + pageSize).join('\n')
  return {
    fileKind: 'csv',
    encoding,
    totalRows: allRows.length,
    rowOffset,
    rows: slice,
    rawPreview: rawLines,
    truncated: rowOffset + slice.length < allRows.length,
  }
}
