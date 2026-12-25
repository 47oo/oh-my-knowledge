import { createHash } from 'node:crypto'
import { mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { OfficeExtension, OfficeImageInputExtension, OfficeKit, OfficeSourceKey } from '@deepseek-ai/dsh-office-kit'
import { classifySourceKind, lowerExtension } from '../shared/path.ts'
import type { KnowledgeBaseRecord } from '../shared/types.ts'
import type { ResolvedKnowledgeConfig } from '../host/config.ts'
import { KbError } from '../host/errors.ts'
import { atomicWriteFile, resolveKbPath } from '../host/fs-store.ts'
import { extractCsvBytes, readCsvTablePage } from './csv.ts'
import { extractDocxBytes } from './docx.ts'
import { extractXlsxBytes, readXlsxTablePage } from './excel.ts'
import { extractPdfBytes } from './pdf.ts'
import { extractPptxBytes } from './pptx.ts'
import type { ExtractedSourceDocument, TablePageData } from './types.ts'

export interface RenderedPageImage {
  readonly page: number
  readonly mimeType: 'image/png'
  readonly base64: string
  readonly bytes: number
}

/**
 * Extracts structured text from PDF / Word / Excel / CSV·TSV / PPT reference documents
 * and caches results by content SHA-256 in the plugin's private cache directory (zero intrusion in KB folders).
 * Integrates with DSH's optional `ctx.officeKit` for Office-to-PDF preview and on-demand page image rendering.
 */
export class SourceExtractorService {
  private readonly inMemory = new Map<string, ExtractedSourceDocument>()

  constructor(
    private readonly cacheDir: string,
    private readonly config: ResolvedKnowledgeConfig,
    private readonly getOfficeKit?: () => OfficeKit | undefined,
  ) {}

  private cacheFileFor(sha256: string): string {
    return join(this.cacheDir, 'extracted', `${sha256}.json`)
  }

  private async readCached(sha256: string): Promise<ExtractedSourceDocument | undefined> {
    const hit = this.inMemory.get(sha256)
    if (hit !== undefined) return hit
    let raw: string
    try {
      raw = await readFile(this.cacheFileFor(sha256), 'utf8')
    } catch (_cacheMiss) {
      // Missing or unreadable cache file simply triggers fresh extraction.
      return undefined
    }
    try {
      const parsed = JSON.parse(raw) as ExtractedSourceDocument
      if (parsed.version === 1 && parsed.sha256 === sha256) {
        this.inMemory.set(sha256, parsed)
        return parsed
      }
    } catch (_corruptCache) {
      // Truncated cache JSON is safely discarded and rebuilt from the source file.
    }
    return undefined
  }

  private async writeCached(doc: ExtractedSourceDocument): Promise<void> {
    this.inMemory.set(doc.sha256, doc)
    const dir = join(this.cacheDir, 'extracted')
    try {
      await mkdir(dir, { recursive: true })
    } catch (_mkdirFailed) {
      // Cache persistence is optional; in-memory copy already serves the caller.
      return
    }
    try {
      await atomicWriteFile(this.cacheFileFor(doc.sha256), JSON.stringify(doc))
    } catch (_writeFailed) {
      // Failed disk cache write leaves no partial target file and memory remains valid.
    }
  }

  private buildOfficeSource(kb: KnowledgeBaseRecord, relPath: string, absPath: string, size: number, mtimeMs: number) {
    const version = `${Math.trunc(mtimeMs)}:${size}`
    const key = `omk:${kb.id}:${relPath}` as OfficeSourceKey
    return {
      key,
      version,
      bytes: size,
      read: async (signal: AbortSignal, maxBytes: number) => {
        signal.throwIfAborted()
        const info = await stat(absPath)
        const currentVersion = `${Math.trunc(info.mtimeMs)}:${info.size}`
        if (info.size > maxBytes) {
          throw new KbError('source/too-large', `File exceeds converter capacity (${maxBytes} bytes)`)
        }
        const bytes = await readFile(absPath)
        signal.throwIfAborted()
        return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), version: currentVersion }
      },
    }
  }

  /**
   * Extract (or return cached) structured sections for a reference document inside a knowledge base.
   * @param kb - target knowledge base.
   * @param rawPath - relative path to the reference document.
   * @param signal - optional cancellation signal.
   * @returns structured {@link ExtractedSourceDocument}.
   */
  async extract(kb: KnowledgeBaseRecord, rawPath: string, signal?: AbortSignal): Promise<ExtractedSourceDocument> {
    const target = await resolveKbPath(kb, rawPath, { mustExist: true })
    const fileKind = classifySourceKind(target.relPath)
    if (fileKind === undefined) {
      throw new KbError('source/unsupported-type', `Not a supported reference file: "${target.relPath}"`)
    }
    const info = await stat(target.absPath)
    if (!info.isFile()) {
      throw new KbError('doc/not-found', `Reference file not found: "${target.relPath}"`)
    }
    if (info.size > this.config.maxSourceFileBytes) {
      throw new KbError('source/too-large', `File exceeds maximum allowed size (${this.config.maxSourceFileBytes} bytes)`)
    }

    const rawBuffer = await readFile(target.absPath)
    signal?.throwIfAborted()
    const bytes = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength)
    const sha256 = createHash('sha256').update(bytes).digest('hex')

    const cached = await this.readCached(sha256)
    if (cached !== undefined) return cached

    const ext = lowerExtension(target.relPath)
    let extracted: ExtractedSourceDocument

    try {
      if (ext === '.pdf') {
        extracted = await extractPdfBytes(bytes, sha256, 'pdf')
      } else if (ext === '.csv' || ext === '.tsv') {
        extracted = extractCsvBytes(bytes, sha256, {
          isTsv: ext === '.tsv',
          maxIndexedRows: this.config.maxIndexedTableRows,
        })
      } else if (ext === '.xlsx') {
        extracted = await extractXlsxBytes(bytes, sha256, this.config.maxIndexedTableRows)
      } else if (ext === '.docx') {
        extracted = extractDocxBytes(bytes, sha256)
      } else if (ext === '.pptx') {
        extracted = extractPptxBytes(bytes, sha256)
      } else if (ext === '.doc' || ext === '.ppt' || ext === '.xls') {
        const kit = this.getOfficeKit?.()
        if (kit === undefined) {
          extracted = {
            version: 1,
            fileKind,
            sha256,
            size: bytes.byteLength,
            pageCount: 0,
            lowTextPages: [],
            sections: [{
              locator: { kind: 'page', page: 1 },
              title: target.relPath,
              text: `Legacy binary Office file (${ext}). Enable DSH office-kit for full text extraction and PDF preview.`,
              lowText: true,
            }],
            extractedAt: Date.now(),
          }
        } else {
          const officeExt = ext.slice(1) as OfficeExtension
          const converted = await kit.convert({
            extension: officeExt,
            priority: 'background',
            source: this.buildOfficeSource(kb, target.relPath, target.absPath, info.size, info.mtimeMs),
          }, signal)
          extracted = await extractPdfBytes(converted.pdf, sha256, fileKind)
        }
      } else {
        throw new KbError('source/unsupported-type', `Unsupported extension: "${ext}"`)
      }
    } catch (error: unknown) {
      if (error instanceof KbError) throw error
      throw new KbError(
        'source/extract-failed',
        `Failed to extract "${target.relPath}": ${error instanceof Error ? error.message : String(error)}`,
        { path: target.relPath },
        { cause: error },
      )
    }

    await this.writeCached(extracted)
    return extracted
  }

  /**
   * Read paginated table rows for Excel (`.xlsx`) or CSV/TSV reference files.
   * @param kb - target knowledge base.
   * @param rawPath - relative file path.
   * @param options - sheet name, row offset, and page size.
   * @returns {@link TablePageData}.
   */
  async readTablePage(
    kb: KnowledgeBaseRecord,
    rawPath: string,
    options: { readonly sheet?: string; readonly rowOffset?: number; readonly pageSize?: number } = {},
  ): Promise<TablePageData> {
    const target = await resolveKbPath(kb, rawPath, { mustExist: true })
    const ext = lowerExtension(target.relPath)
    const info = await stat(target.absPath)
    if (info.size > this.config.maxSourceFileBytes) {
      throw new KbError('source/too-large', `File exceeds limit (${this.config.maxSourceFileBytes} bytes)`)
    }
    const rawBuffer = await readFile(target.absPath)
    const bytes = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength)

    try {
      if (ext === '.csv' || ext === '.tsv') {
        return readCsvTablePage(bytes, { isTsv: ext === '.tsv', rowOffset: options.rowOffset, pageSize: options.pageSize })
      }
      if (ext === '.xlsx') {
        return await readXlsxTablePage(bytes, options)
      }
    } catch (error: unknown) {
      if (error instanceof KbError) throw error
      throw new KbError(
        'source/extract-failed',
        `Failed to read table "${target.relPath}": ${error instanceof Error ? error.message : String(error)}`,
        { path: target.relPath },
        { cause: error },
      )
    }
    throw new KbError('source/preview-unavailable', `Tabular preview is only available for .xlsx, .csv, and .tsv files`)
  }

  /**
   * Convert a Word or PowerPoint document to PDF bytes via DSH's optional `ctx.officeKit` for high-fidelity preview.
   * @param kb - target knowledge base.
   * @param rawPath - relative path to `.doc`/`.docx`/`.ppt`/`.pptx`.
   * @param signal - cancellation signal.
   * @returns PDF byte array.
   */
  async convertToPreviewPdf(
    kb: KnowledgeBaseRecord,
    rawPath: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    const target = await resolveKbPath(kb, rawPath, { mustExist: true })
    const ext = lowerExtension(target.relPath)
    if (ext === '.pdf') {
      const buf = await readFile(target.absPath)
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    if (!['.doc', '.docx', '.ppt', '.pptx'].includes(ext)) {
      throw new KbError('source/preview-unavailable', `PDF conversion is only supported for Word and PowerPoint documents`)
    }
    const kit = this.getOfficeKit?.()
    if (kit === undefined) {
      throw new KbError('source/preview-unavailable', 'DSH office-kit is not available in this Host composition')
    }
    const info = await stat(target.absPath)
    try {
      const result = await kit.convert({
        extension: ext.slice(1) as OfficeExtension,
        priority: 'foreground',
        source: this.buildOfficeSource(kb, target.relPath, target.absPath, info.size, info.mtimeMs),
      }, signal)
      return result.pdf
    } catch (error: unknown) {
      throw new KbError(
        'source/preview-unavailable',
        `Office PDF conversion failed: ${error instanceof Error ? error.message : String(error)}`,
        { path: target.relPath },
        { cause: error },
      )
    }
  }

  /**
   * Render selected pages of a PDF, Word, or PowerPoint file into PNG images for visual AI inspection (`kb_render_page`).
   * @param kb - target knowledge base.
   * @param rawPath - relative path to the file.
   * @param pages - 1-based page numbers (capped at 4 pages per call).
   * @param signal - cancellation signal.
   * @returns PNG image buffers encoded as base64.
   */
  async renderPageImages(
    kb: KnowledgeBaseRecord,
    rawPath: string,
    pages: readonly number[],
    signal?: AbortSignal,
  ): Promise<RenderedPageImage[]> {
    const target = await resolveKbPath(kb, rawPath, { mustExist: true })
    const ext = lowerExtension(target.relPath)
    if (!['.pdf', '.doc', '.docx', '.ppt', '.pptx'].includes(ext)) {
      throw new KbError('source/render-unavailable', `Visual page rendering is only supported for PDF, Word, and PowerPoint files`)
    }
    const kit = this.getOfficeKit?.()
    if (kit === undefined) {
      throw new KbError('source/render-unavailable', 'Visual page rendering requires DSH office-kit (not mounted in this Host)')
    }
    const uniquePages = [...new Set(pages.filter(p => Number.isInteger(p) && p >= 1))].slice(0, 4)
    if (uniquePages.length === 0) {
      throw new KbError('kb/bad-request', 'Provide at least one valid 1-based page number')
    }
    const info = await stat(target.absPath)
    try {
      const rendered = await kit.renderImages({
        extension: ext.slice(1) as OfficeImageInputExtension,
        source: this.buildOfficeSource(kb, target.relPath, target.absPath, info.size, info.mtimeMs),
        pages: uniquePages,
        dpi: 144,
        maxImages: 4,
        maxPixels: 4_000_000,
        maxDimension: 2200,
        maxBytes: 6 * 1024 * 1024,
      }, signal)
      return rendered.images.map((img, index) => ({
        page: img.page ?? uniquePages[index] ?? (index + 1),
        mimeType: 'image/png',
        base64: Buffer.from(img.png).toString('base64'),
        bytes: img.png.byteLength,
      }))
    } catch (error: unknown) {
      throw new KbError(
        'source/render-unavailable',
        `Page image rendering failed: ${error instanceof Error ? error.message : String(error)}`,
        { path: target.relPath, pages: uniquePages },
        { cause: error },
      )
    }
  }
}

/**
 * Helper resolving optional `officeKit` from Cordis context without declaring a hard dependency.
 * @param ctx - Cordis Host context.
 * @returns active OfficeKit instance or undefined.
 */
export function resolveOptionalOfficeKit(ctx: Context): OfficeKit | undefined {
  return (ctx.get('officeKit' as never) as OfficeKit | undefined) ?? undefined
}
