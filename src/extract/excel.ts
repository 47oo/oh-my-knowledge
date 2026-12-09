import { createRequire } from 'node:module'
import type ExcelJS from 'exceljs'
import type { ExtractedSection, ExtractedSheetInfo, ExtractedSourceDocument, TablePageData } from './types.ts'

// Load ExcelJS's CommonJS exports directly, avoiding host ESM interop wrappers.
const { Workbook } = createRequire(import.meta.url)('exceljs') as typeof ExcelJS

function cellToString(value: ExcelJS.CellValue): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'object') {
    if ('result' in value && value.result !== undefined) return cellToString(value.result as ExcelJS.CellValue)
    if ('text' in value && typeof value.text === 'string') return value.text
    if ('richText' in value && Array.isArray(value.richText)) {
      return value.richText.map(part => part.text).join('')
    }
    if ('hyperlink' in value && typeof value.hyperlink === 'string') {
      return 'text' in value && typeof value.text === 'string' ? value.text : value.hyperlink
    }
  }
  return String(value)
}

async function loadWorkbook(bytes: Uint8Array): Promise<ExcelJS.Workbook> {
  const workbook = new Workbook()
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
  await workbook.xlsx.load(arrayBuffer)
  return workbook
}

function sheetRows(sheet: ExcelJS.Worksheet, limit: number): { rows: string[][]; totalRows: number; columnCount: number } {
  const rows: string[][] = []
  let totalRows = 0
  let columnCount = 0
  sheet.eachRow({ includeEmpty: false }, (row) => {
    totalRows += 1
    if (rows.length >= limit) return
    const values: string[] = []
    const maxCol = Math.min(row.cellCount, 200)
    for (let c = 1; c <= maxCol; c += 1) {
      values.push(cellToString(row.getCell(c).value))
    }
    while (values.length > 0 && values[values.length - 1] === '') values.pop()
    if (values.length > columnCount) columnCount = values.length
    rows.push(values)
  })
  return { rows, totalRows, columnCount }
}

/**
 * Extract structured per-sheet text and metadata from an `.xlsx` workbook.
 * @param bytes - raw XLSX bytes.
 * @param sha256 - content hash.
 * @param maxIndexedRows - per-sheet row cap for indexing.
 * @returns {@link ExtractedSourceDocument}.
 */
export async function extractXlsxBytes(
  bytes: Uint8Array,
  sha256: string,
  maxIndexedRows: number,
): Promise<ExtractedSourceDocument> {
  const workbook = await loadWorkbook(bytes)
  const sheets: ExtractedSheetInfo[] = []
  const sections: ExtractedSection[] = []
  let totalRowsAll = 0
  let truncatedRows = false

  for (const sheet of workbook.worksheets) {
    const { rows, totalRows, columnCount } = sheetRows(sheet, maxIndexedRows)
    totalRowsAll += totalRows
    if (totalRows > maxIndexedRows) truncatedRows = true
    const headers = rows[0] ?? []
    sheets.push({
      name: sheet.name,
      rowCount: totalRows,
      columnCount,
      headers,
    })
    sections.push({
      locator: { kind: 'sheet', sheet: sheet.name, rowCount: totalRows },
      title: sheet.name,
      text: rows.map(r => r.join(' | ')).join('\n'),
    })
  }

  return {
    version: 1,
    fileKind: 'excel',
    sha256,
    size: bytes.byteLength,
    lowTextPages: [],
    sheets,
    totalRows: totalRowsAll,
    truncatedRows,
    sections,
    extractedAt: Date.now(),
  }
}

/**
 * Read a paginated slice of rows from one worksheet of an `.xlsx` workbook.
 * @param bytes - raw XLSX bytes.
 * @param options - requested sheet name, row offset, and page size.
 * @returns {@link TablePageData}.
 */
export async function readXlsxTablePage(
  bytes: Uint8Array,
  options: { readonly sheet?: string; readonly rowOffset?: number; readonly pageSize?: number },
): Promise<TablePageData> {
  const workbook = await loadWorkbook(bytes)
  const sheetNames = workbook.worksheets.map(s => s.name)
  const activeSheet = (options.sheet !== undefined ? workbook.getWorksheet(options.sheet) : undefined)
    ?? workbook.worksheets[0]
  if (activeSheet === undefined) {
    return { fileKind: 'excel', sheets: [], totalRows: 0, rowOffset: 0, rows: [] }
  }
  const rowOffset = Math.max(0, options.rowOffset ?? 0)
  const pageSize = Math.min(Math.max(1, options.pageSize ?? 200), 1000)
  const { rows, totalRows } = sheetRows(activeSheet, rowOffset + pageSize)
  const slice = rows.slice(rowOffset, rowOffset + pageSize)
  return {
    fileKind: 'excel',
    sheet: activeSheet.name,
    sheets: sheetNames,
    totalRows,
    rowOffset,
    rows: slice,
    truncated: rowOffset + slice.length < totalRows,
  }
}
