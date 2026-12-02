import type { SourceFileKind } from '../shared/types.ts'

/** Structured position locator within an extracted reference file. */
export type ExtractedLocator =
  | { readonly kind: 'page'; readonly page: number }
  | { readonly kind: 'sheet'; readonly sheet: string; readonly rowCount: number }
  | { readonly kind: 'rows'; readonly rowStart: number; readonly rowEnd: number; readonly totalRows: number }

/** One extracted logical chunk (a PDF/PPT page, Word section, Excel sheet, or CSV row block). */
export interface ExtractedSection {
  readonly locator: ExtractedLocator
  readonly title?: string
  readonly text: string
  readonly lowText?: boolean
}

/** Summary metadata for one spreadsheet sheet. */
export interface ExtractedSheetInfo {
  readonly name: string
  readonly rowCount: number
  readonly columnCount: number
  readonly headers: readonly string[]
}

/** Cached structured extraction of a single reference file (stored in plugin private cache). */
export interface ExtractedSourceDocument {
  readonly version: 1
  readonly fileKind: SourceFileKind
  readonly sha256: string
  readonly size: number
  readonly encoding?: string
  readonly pageCount?: number
  readonly lowTextPages: readonly number[]
  readonly sheets?: readonly ExtractedSheetInfo[]
  readonly totalRows?: number
  readonly truncatedRows?: boolean
  readonly sections: readonly ExtractedSection[]
  readonly extractedAt: number
}

/** Paginated table rows returned for Excel and CSV/TSV preview or AI reading. */
export interface TablePageData {
  readonly fileKind: 'excel' | 'csv'
  readonly sheet?: string
  readonly sheets?: readonly string[]
  readonly encoding?: string
  readonly totalRows: number
  readonly rowOffset: number
  readonly rows: readonly (readonly string[])[]
  readonly rawPreview?: string
  readonly truncated?: boolean
}
