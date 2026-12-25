import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import iconv from 'iconv-lite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeTabularText, extractCsvBytes, readCsvTablePage } from '../../src/extract/csv.ts'
import { extractDocxBytes } from '../../src/extract/docx.ts'
import { extractXlsxBytes, readXlsxTablePage } from '../../src/extract/excel.ts'
import { extractPptxBytes } from '../../src/extract/pptx.ts'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KbError, KbToolError, toKbToolError } from '../../src/host/errors.ts'
import type { KnowledgeBaseId, KnowledgeBaseRecord } from '../../src/shared/types.ts'

function xmlEscapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function buildXlsxArchive(options: {
  readonly sheets: ReadonlyArray<{
    readonly name: string
    readonly xml: string
    readonly target?: string
    readonly zipPath?: string
    readonly type?: string
  }>
  readonly sharedStringsXml?: string
  readonly stylesXml?: string
  readonly date1904?: boolean
  readonly workbookExtraXml?: string
  readonly extraEntries?: Record<string, Uint8Array>
}): Uint8Array {
  const entries: Record<string, Uint8Array> = { ...(options.extraEntries ?? {}) }
  const sheetTags: string[] = []
  const relTags: string[] = []

  options.sheets.forEach((sheet, idx) => {
    const relId = `rId${idx + 1}`
    const target = sheet.target ?? `worksheets/sheet${idx + 1}.xml`
    const relType = sheet.type ?? 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'
    sheetTags.push(`<sheet name="${xmlEscapeAttr(sheet.name)}" sheetId="${idx + 1}" r:id="${relId}"/>`)
    relTags.push(`<Relationship Id="${relId}" Type="${relType}" Target="${target}"/>`)
    const zipKey = sheet.zipPath ?? (target.startsWith('/') ? target.slice(1) : `xl/${target}`)
    entries[zipKey] = strToU8(sheet.xml)
  })

  if (options.sharedStringsXml !== undefined) {
    relTags.push(
      '<Relationship Id="rIdSharedStrings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>',
    )
    entries['xl/sharedStrings.xml'] = strToU8(options.sharedStringsXml)
  }
  if (options.stylesXml !== undefined) {
    relTags.push(
      '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    )
    entries['xl/styles.xml'] = strToU8(options.stylesXml)
  }

  const workbookPr = options.date1904 ? '<workbookPr date1904="1"/>' : ''
  const workbookExtra = options.workbookExtraXml ?? ''
  entries['_rels/.rels'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
    + '</Relationships>',
  )
  entries['xl/workbook.xml'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
    + workbookPr
    + `<sheets>${sheetTags.join('')}</sheets>`
    + workbookExtra
    + '</workbook>',
  )
  entries['xl/_rels/workbook.xml.rels'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + relTags.join('')
    + '</Relationships>',
  )

  return zipSync(entries)
}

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
    const raw = buildXlsxArchive({
      sharedStringsXml: `<?xml version="1.0" encoding="UTF-8"?>
        <sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <si><t>Region</t></si>
          <si><t>Revenue</t></si>
          <si><t>APAC</t></si>
          <si><t>EU</t></si>
          <si><t>Author</t></si>
          <si><t>Alice</t></si>
        </sst>`,
      sheets: [
        {
          name: 'Summary',
          xml: `<?xml version="1.0" encoding="UTF-8"?>
            <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <sheetData>
                <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
                <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1200</v></c></row>
                <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>950</v></c></row>
              </sheetData>
            </worksheet>`,
        },
        {
          name: 'Notes',
          xml: `<?xml version="1.0" encoding="UTF-8"?>
            <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <sheetData>
                <row r="1"><c r="A1" t="s"><v>4</v></c><c r="B1" t="s"><v>5</v></c></row>
              </sheetData>
            </worksheet>`,
        },
      ],
    })

    const extracted = await extractXlsxBytes(raw, 'hash-xlsx', 100)
    expect(extracted.sheets?.map(s => s.name)).toEqual(['Summary', 'Notes'])
    expect(extracted.sections[0]!.text).toContain('APAC | 1200')

    const page = await readXlsxTablePage(raw, { sheet: 'Summary', rowOffset: 1, pageSize: 1 })
    expect(page.sheet).toBe('Summary')
    expect(page.rows).toEqual([['APAC', '1200']])
    expect(page.totalRows).toBe(3)
    expect(page.truncated).toBe(true)
  })

  it('handles .xlsx rich text, phonetic runs, OOXML escapes, formulas, dates, non-date formats, and namespaces', async () => {
    const raw = buildXlsxArchive({
      sharedStringsXml: `<?xml version="1.0" encoding="UTF-8"?>
        <x:sst xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <x:si>
            <x:r><x:t xml:space="preserve">第一段 </x:t></x:r>
            <x:r><x:t>第二段 &lt;A&amp;B&gt;</x:t></x:r>
            <x:rPh sb="0" eb="1"><x:t>IGNORED_RUBY</x:t></x:rPh>
          </x:si>
          <x:si><x:t>Line1_x000D_\nLine2_x000D_Line3 _x005F_x000D_</x:t></x:si>
        </x:sst>`,
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <numFmts count="6">
            <numFmt numFmtId="164" formatCode="yyyy&quot;年&quot;m&quot;月&quot;d&quot;日&quot;"/>
            <numFmt numFmtId="165" formatCode="0.00&quot; days&quot;"/>
            <numFmt numFmtId="166" formatCode="USD#,##0.00;[Red]-USD#,##0.00"/>
            <numFmt numFmtId="167" formatCode="hh:mm:ss"/>
            <numFmt numFmtId="168" formatCode="[h]:mm:ss"/>
            <numFmt numFmtId="169" formatCode="[>0]0.00"/>
          </numFmts>
          <cellStyleXfs count="1"><xf numFmtId="14"/></cellStyleXfs>
          <cellXfs count="10">
            <xf numFmtId="0"/>
            <xf numFmtId="14"/>
            <xf numFmtId="31"/>
            <xf numFmtId="164"/>
            <xf numFmtId="165"/>
            <xf numFmtId="166"/>
            <xf numFmtId="167"/>
            <xf numFmtId="168"/>
            <xf numFmtId="20"/>
            <xf numFmtId="169"/>
          </cellXfs>
        </styleSheet>`,
      workbookExtraXml: '<extLst><ext><sheet name="Phantom" r:id="rId1"/></ext></extLst>',
      sheets: [
        {
          name: 'Plan & Status > Q4',
          target: '/xl/worksheets/Sheet%201.xml',
          zipPath: 'xl/worksheets/Sheet 1.xml',
          xml: `<?xml version="1.0" encoding="UTF-8"?>
            <x:worksheet xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
              <x:sheetData>
                <x:row r="1">
                  <x:c r="A1" t="s"><x:v>0</x:v></x:c>
                  <x:c r="B1" t="s"><x:v>1</x:v></x:c>
                  <x:c r="C1" t="inlineStr"><x:is><x:r><x:t>Inline </x:t></x:r><x:r><x:t><![CDATA[&<raw>]]></x:t></x:r><x:rPh sb="0" eb="1"><x:t>SKIP</x:t></x:rPh></x:is></x:c>
                  <x:c r="D1" t="str"><x:f>"O"&amp;"K"</x:f><x:v>OK!</x:v></x:c>
                  <x:c r="E1"><x:f>1+2</x:f><x:v>3</x:v></x:c>
                  <x:c r="F1"><x:f>UNCACHED()</x:f></x:c>
                  <x:c r="G1" t="b"><x:v>1</x:v></x:c>
                  <x:c r="H1" t="b"><x:v>0</x:v></x:c>
                  <x:c r="I1" t="e"><x:v>#DIV/0!</x:v></x:c>
                  <x:c r="J1" t="d"><x:v>2026-12-14</x:v></x:c>
                </x:row>
                <x:row r="2">
                  <x:c r="A2" s="1"><x:v>46370</x:v></x:c>
                  <x:c r="B2" s="2"><x:v>59</x:v></x:c>
                  <x:c r="C2" s="3"><x:v>61</x:v></x:c>
                  <x:c r="D2" s="4"><x:v>42.5</x:v></x:c>
                  <x:c r="E2" s="5"><x:v>99.9</x:v></x:c>
                  <x:c r="F2" s="6"><x:v>45292.5</x:v></x:c>
                  <x:c r="G2" s="7"><x:v>1.5</x:v></x:c>
                  <x:c r="H2" s="8"><x:v>0.5</x:v></x:c>
                  <x:c r="I2" s="9"><x:v>7.5</x:v></x:c>
                </x:row>
                <x:row r="3">
                  <x:c r="A3" s="1"/>
                </x:row>
                <x:row r="1048576">
                  <x:c r="A1048576" t="inlineStr"><x:is><x:t>SparseStart</x:t></x:is></x:c>
                  <x:c r="C1048576" t="inlineStr"><x:is><x:t>ColC</x:t></x:is></x:c>
                  <x:c t="inlineStr"><x:is><x:t>ColD</x:t></x:is></x:c>
                  <x:c r="XFD1048576" t="inlineStr"><x:is><x:t>PastColumnCap</x:t></x:is></x:c>
                </x:row>
              </x:sheetData>
            </x:worksheet>`,
        },
        {
          name: 'Chart1',
          target: 'chartsheets/sheet1.xml',
          type: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/chartsheet',
          xml: '<chartsheet/>',
        },
      ],
      extraEntries: {
        'xl/media/image1.png': new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      },
    })

    const extracted = await extractXlsxBytes(raw, 'hash-complex', 2)
    expect(extracted.sheets?.map(s => s.name)).toEqual(['Plan & Status > Q4'])
    expect(extracted.totalRows).toBe(3)
    expect(extracted.truncatedRows).toBe(true)

    const page = await readXlsxTablePage(raw, { sheet: 'Plan & Status > Q4', rowOffset: 0, pageSize: 10 })
    expect(page.totalRows).toBe(3)
    expect(page.rows[0]).toEqual([
      '第一段 第二段 <A&B>',
      'Line1\nLine2\nLine3 _x000D_',
      'Inline &<raw>',
      'OK!',
      '3',
      '',
      'true',
      'false',
      '#DIV/0!',
      '2026-12-14',
    ])
    expect(page.rows[1]).toEqual([
      '2026-12-14',
      '1900-02-28',
      '1900-03-01',
      '42.5',
      '99.9',
      '2024-01-01T12:00:00.000Z',
      '36:00:00',
      '12:00:00',
      '7.5',
    ])
    // Row 3 was an empty styled row (skipped); Row 1048576 keeps sparse alignment and caps >200 cols.
    expect(page.rows[2]).toEqual(['SparseStart', '', 'ColC', 'ColD'])
  })

  it('supports Mac 1904 date system and rejects encrypted OLE2 or truncated .xlsx workbooks cleanly', async () => {
    const raw1904 = buildXlsxArchive({
      date1904: true,
      stylesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
          <cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>
        </styleSheet>`,
      sheets: [{
        name: 'MacDates',
        xml: `<?xml version="1.0" encoding="UTF-8"?>
          <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
            <sheetData>
              <row r="1"><c r="A1" s="1"><v>0</v></c><c r="B1" s="1"><v>1</v></c></row>
            </sheetData>
          </worksheet>`,
      }],
    })
    const page = await readXlsxTablePage(raw1904, {})
    expect(page.rows).toEqual([['1904-01-01', '1904-01-02']])

    const ole2Header = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])
    await expect(extractXlsxBytes(ole2Header, 'hash-enc', 100)).rejects.toSatisfy(
      (err: unknown) => err instanceof KbError && err.code === 'source/extract-failed' && /Password-protected or legacy binary/i.test(err.message),
    )
    await expect(extractXlsxBytes(new Uint8Array([1, 2]), 'hash-short', 100)).rejects.toSatisfy(
      (err: unknown) => err instanceof KbError && err.code === 'source/extract-failed' && /Empty or truncated/i.test(err.message),
    )

    // Corrupted ZIP bytes must convert fflate errors into typed KbError('source/extract-failed') and KB_EXTRACT_FAILED via readTablePage.
    const corruptPath = join(kbDir, 'corrupt.xlsx')
    await writeFile(corruptPath, new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0xff, 0xff, 0xff]))
    const service = new SourceExtractorService(cacheDir, resolveKnowledgeConfig())
    let tableErr: unknown
    try {
      await service.readTablePage(kb, 'corrupt.xlsx')
    } catch (error: unknown) {
      tableErr = error
    }
    expect(tableErr).toBeInstanceOf(KbError)
    expect((tableErr as KbError).code).toBe('source/extract-failed')
    const toolErr = toKbToolError(tableErr)
    expect(toolErr).toBeInstanceOf(KbToolError)
    expect((toolErr as KbToolError).code).toBe('KB_EXTRACT_FAILED')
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
