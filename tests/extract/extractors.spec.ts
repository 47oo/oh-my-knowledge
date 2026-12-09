import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ExcelJS from 'exceljs'
import { strToU8, zipSync } from 'fflate'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeTabularText, extractCsvBytes, readCsvTablePage } from '../../src/extract/csv.ts'
import { extractDocxBytes } from '../../src/extract/docx.ts'
import { extractXlsxBytes, readXlsxTablePage } from '../../src/extract/excel.ts'
import { extractPptxBytes } from '../../src/extract/pptx.ts'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord } from '../../src/shared/types.ts'

describe('reference document extractors & private cache (M3)', () => {
  let kbDir: string
  let cacheDir: string
  let kb: KnowledgeBaseRecord

  beforeEach(async () => {
    kbDir = await mkdtemp(join(tmpdir(), 'omk-ext-kb-'))
    cacheDir = await mkdtemp(join(tmpdir(), 'omk-ext-cache-'))
    kb = {
      id: 'kb_ext' as KnowledgeBaseId,
      name: 'Ext KB',
      description: '',
      tags: [],
      rootPath: kbDir,
      kind: 'mounted',
      assetsDir: 'assets',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
  })

  afterEach(async () => {
    await rm(kbDir, { recursive: true, force: true })
    await rm(cacheDir, { recursive: true, force: true })
  })

  it('auto-detects UTF-8 BOM and GB18030/GBK CSV exports, handles RFC 4180 quoted newlines, and paginates', () => {
    const chineseCsv = '姓名,部门,备注\n张三,研发,"第一行\n第二行"\n李四,产品,正常\n'
    const gbkBytes = new Uint8Array(iconv.encode(chineseCsv, 'gb18030'))
    const decoded = decodeTabularText(gbkBytes)
    expect(decoded.encoding).toBe('gb18030')
    expect(decoded.text).toContain('张三')

    const extracted = extractCsvBytes(gbkBytes, 'hash-gbk', { isTsv: false, maxIndexedRows: 2 })
    expect(extracted.encoding).toBe('gb18030')
    expect(extracted.totalRows).toBe(3)
    expect(extracted.truncatedRows).toBe(true)
    expect(extracted.sheets?.[0]?.headers).toEqual(['姓名', '部门', '备注'])

    const page = readCsvTablePage(gbkBytes, { isTsv: false, rowOffset: 1, pageSize: 1 })
    expect(page.rows).toEqual([['张三', '研发', '第一行\n第二行']])
    expect(page.truncated).toBe(true)
  })

  it('extracts headings and body paragraphs from .docx OOXML archives', () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Design &amp; Spec</w:t></w:r></w:p>
          <w:p><w:r><w:t>Knowledge base portable storage.</w:t></w:r></w:p>
        </w:body>
      </w:document>`
    const docxBytes = zipSync({ 'word/document.xml': strToU8(docXml) })
    const extracted = extractDocxBytes(docxBytes, 'hash-docx')
    expect(extracted.fileKind).toBe('word')
    expect(extracted.sections).toHaveLength(1)
    expect(extracted.sections[0]!.text).toContain('# Design & Spec')
    expect(extracted.sections[0]!.text).toContain('Knowledge base portable storage.')
  })

  it('extracts slides + speaker notes from .pptx and flags image-only slides in lowTextPages', () => {
    const slide1 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Q4 Roadmap Overview and Key Milestones</a:t></a:p></p:sld>`
    const notes1 = `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Remember to discuss launch dates.</a:t></a:p></p:notes>`
    const slide2 = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:p><a:t>Chart</a:t></a:p></p:sld>`
    const pptxBytes = zipSync({
      'ppt/slides/slide1.xml': strToU8(slide1),
      'ppt/notesSlides/notesSlide1.xml': strToU8(notes1),
      'ppt/slides/slide2.xml': strToU8(slide2),
    })

    const extracted = extractPptxBytes(pptxBytes, 'hash-pptx')
    expect(extracted.pageCount).toBe(2)
    expect(extracted.lowTextPages).toEqual([2])
    expect(extracted.sections[0]!.text).toContain('Remember to discuss launch dates.')
    expect(extracted.sections[1]!.lowText).toBe(true)
  })

  it('extracts multi-sheet .xlsx workbooks and paginates sheets cleanly', async () => {
    const wb = new ExcelJS.Workbook()
    const s1 = wb.addWorksheet('Summary')
    s1.addRow(['Region', 'Revenue'])
    s1.addRow(['APAC', 1200])
    s1.addRow(['EU', 950])
    const s2 = wb.addWorksheet('Notes')
    s2.addRow(['Author', 'Alice'])
    const raw = new Uint8Array(await wb.xlsx.writeBuffer())

    const extracted = await extractXlsxBytes(raw, 'hash-xlsx', 100)
    expect(extracted.sheets?.map(s => s.name)).toEqual(['Summary', 'Notes'])
    expect(extracted.sections[0]!.text).toContain('APAC | 1200')

    const page = await readXlsxTablePage(raw, { sheet: 'Summary', rowOffset: 1, pageSize: 1 })
    expect(page.sheet).toBe('Summary')
    expect(page.rows).toEqual([['APAC', '1200']])
  })

  it('caches extracted files by sha256 in private cacheDir without touching KB folder', async () => {
    const csvPath = join(kbDir, 'sales.csv')
    await writeFile(csvPath, 'item,qty\nBook,10\n')
    const service = new SourceExtractorService(cacheDir, resolveKnowledgeConfig())

    const first = await service.extract(kb, 'sales.csv')
    const second = await service.extract(kb, 'sales.csv')
    expect(second.sha256).toBe(first.sha256)
    // Zero intrusive files created inside KB folder
    expect(await readdir(kbDir)).toEqual(['sales.csv'])

    // Modify file -> new sha256 invalidates cache automatically
    await writeFile(csvPath, 'item,qty\nBook,99\n')
    const third = await service.extract(kb, 'sales.csv')
    expect(third.sha256).not.toBe(first.sha256)
    expect(third.sections[0]!.text).toContain('99')
  })
})
