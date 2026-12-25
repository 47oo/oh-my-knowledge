import { strFromU8, unzipSync } from 'fflate'
import type { UnzipFileInfo } from 'fflate'
import { KbError } from '../host/errors.ts'
import type { ExtractedSection, ExtractedSheetInfo, ExtractedSourceDocument, TablePageData } from './types.ts'

const MAX_COLUMNS = 200
const MAX_ENTRY_DECOMPRESSED_BYTES = 128 * 1024 * 1024
const MAX_TOTAL_DECOMPRESSED_BYTES = 256 * 1024 * 1024
const EXCEL_DAY_MS = 86_400_000
const MAX_EXCEL_SERIAL = 2_958_465 // 9999-12-31

const SKIPPED_ARCHIVE_SEGMENTS = [
  '/media/',
  '/drawings/',
  '/embeddings/',
  '/theme/',
  '/printersettings/',
  '/charts/',
  '/chartsheets/',
  '/diagrams/',
  '/docprops/',
  '/customxml/',
  '/ctrlprops/',
  '/activex/',
  '/pivottables/',
  '/pivotcache/',
]

interface XmlTagHandlers {
  onOpenTag?: (localName: string, rawAttrs: string, selfClosing: boolean) => void
  onCloseTag?: (localName: string) => void
  onText?: (rawText: string, isCdata: boolean) => void
}

interface SheetRef {
  readonly name: string
  readonly path: string
}

interface ParsedStyles {
  readonly dateStyles: ReadonlySet<number>
  readonly timeOnlyStyles: ReadonlySet<number>
  readonly elapsedTimeStyles: ReadonlySet<number>
}

interface ParsedWorkbook {
  readonly archive: ReadonlyMap<string, Uint8Array>
  readonly sheets: readonly SheetRef[]
  readonly sharedStringsPath: string
  readonly stylesPath: string
  readonly date1904: boolean
}

function normalizeZipPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
}

function resolveRelativeZipPath(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/')
  let joined: string
  if (cleaned.startsWith('/')) {
    joined = cleaned.slice(1)
  } else if (baseDir === '') {
    joined = cleaned
  } else {
    joined = `${baseDir}/${cleaned}`
  }
  const segments: string[] = []
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      segments.pop()
    } else {
      segments.push(part)
    }
  }
  return segments.join('/').toLowerCase()
}

function parentDirOf(normalizedPath: string): string {
  const idx = normalizedPath.lastIndexOf('/')
  return idx === -1 ? '' : normalizedPath.slice(0, idx)
}

function baseNameOf(normalizedPath: string): string {
  const idx = normalizedPath.lastIndexOf('/')
  return idx === -1 ? normalizedPath : normalizedPath.slice(idx + 1)
}

function shouldInflateEntry(file: UnzipFileInfo): boolean {
  const normalized = normalizeZipPath(file.name)
  if (normalized === '' || normalized.endsWith('/')) return false
  if (!normalized.endsWith('.xml') && !normalized.endsWith('.rels')) return false
  if (normalized === '[content_types].xml' || normalized.endsWith('/calcchain.xml')) return false
  const padded = `/${normalized}`
  for (const segment of SKIPPED_ARCHIVE_SEGMENTS) {
    if (padded.includes(segment)) return false
  }
  return true
}

function stripNamespacePrefix(name: string): string {
  const idx = name.indexOf(':')
  return idx === -1 ? name : name.slice(idx + 1)
}

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(?:lt|gt|amp|quot|apos|#x([0-9a-fA-F]+)|#(\d+));/g, (match, hex?: string, dec?: string) => {
    if (match === '&lt;') return '<'
    if (match === '&gt;') return '>'
    if (match === '&amp;') return '&'
    if (match === '&quot;') return '"'
    if (match === '&apos;') return '\''
    const codePoint = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec ?? '', 10)
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return match
    return String.fromCodePoint(codePoint)
  })
}

function decodeOoxmlText(raw: string): string {
  const decoded = raw.includes('_x')
    ? raw.replace(/_x([0-9a-fA-F]{4})_/g, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    : raw
  return decoded.replace(/\r\n?/g, '\n')
}

function scanXml(xml: string, handlers: XmlTagHandlers): void {
  const len = xml.length
  let pos = 0

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) {
      if (pos < len) handlers.onText?.(xml.slice(pos), false)
      break
    }
    if (lt > pos) {
      handlers.onText?.(xml.slice(pos, lt), false)
    }

    const next = xml.charCodeAt(lt + 1)
    // Close tag </name>
    if (next === 47) {
      const gt = xml.indexOf('>', lt + 2)
      if (gt === -1) break
      const rawName = xml.slice(lt + 2, gt).trim()
      handlers.onCloseTag?.(stripNamespacePrefix(rawName))
      pos = gt + 1
      continue
    }

    // Processing instruction <?...?>
    if (next === 63) {
      const end = xml.indexOf('?>', lt + 2)
      if (end === -1) break
      pos = end + 2
      continue
    }

    // Comment, CDATA, or DOCTYPE/declaration <!...>
    if (next === 33) {
      if (xml.startsWith('<!--', lt)) {
        const end = xml.indexOf('-->', lt + 4)
        if (end === -1) break
        pos = end + 3
        continue
      }
      if (xml.startsWith('<![CDATA[', lt)) {
        const end = xml.indexOf(']]>', lt + 9)
        if (end === -1) break
        handlers.onText?.(xml.slice(lt + 9, end), true)
        pos = end + 3
        continue
      }
      let i = lt + 2
      let bracketDepth = 0
      let quote = 0
      while (i < len) {
        const ch = xml.charCodeAt(i)
        if (quote !== 0) {
          if (ch === quote) quote = 0
        } else if (ch === 34 || ch === 39) {
          quote = ch
        } else if (ch === 91) {
          bracketDepth += 1
        } else if (ch === 93) {
          if (bracketDepth > 0) bracketDepth -= 1
        } else if (ch === 62 && bracketDepth === 0) {
          break
        }
        i += 1
      }
      pos = i < len ? i + 1 : len
      continue
    }

    // Open or self-closing tag <name ...>
    let tagEnd = lt + 1
    let quote = 0
    while (tagEnd < len) {
      const ch = xml.charCodeAt(tagEnd)
      if (quote !== 0) {
        if (ch === quote) quote = 0
      } else if (ch === 34 || ch === 39) {
        quote = ch
      } else if (ch === 62) {
        break
      }
      tagEnd += 1
    }
    if (tagEnd >= len) break

    let contentEnd = tagEnd
    while (contentEnd > lt + 1 && xml.charCodeAt(contentEnd - 1) <= 32) {
      contentEnd -= 1
    }
    const selfClosing = contentEnd > lt + 1 && xml.charCodeAt(contentEnd - 1) === 47
    if (selfClosing) contentEnd -= 1

    let nameEnd = lt + 1
    while (nameEnd < contentEnd && xml.charCodeAt(nameEnd) > 32) {
      nameEnd += 1
    }
    const localName = stripNamespacePrefix(xml.slice(lt + 1, nameEnd))
    const rawAttrs = nameEnd < contentEnd ? xml.slice(nameEnd, contentEnd) : ''

    handlers.onOpenTag?.(localName, rawAttrs, selfClosing)
    if (selfClosing) {
      handlers.onCloseTag?.(localName)
    }
    pos = tagEnd + 1
  }
}

function parseXmlAttributes(rawAttrs: string): Map<string, string> {
  const attrs = new Map<string, string>()
  const len = rawAttrs.length
  let i = 0

  while (i < len) {
    while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1
    if (i >= len) break

    const nameStart = i
    while (i < len && rawAttrs.charCodeAt(i) > 32 && rawAttrs.charCodeAt(i) !== 61) i += 1
    const fullName = rawAttrs.slice(nameStart, i)

    while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1
    if (i >= len || rawAttrs.charCodeAt(i) !== 61) continue
    i += 1
    while (i < len && rawAttrs.charCodeAt(i) <= 32) i += 1
    if (i >= len) break

    const quote = rawAttrs.charCodeAt(i)
    let rawValue = ''
    if (quote === 34 || quote === 39) {
      i += 1
      const valStart = i
      const endQuote = rawAttrs.indexOf(quote === 34 ? '"' : '\'', valStart)
      if (endQuote === -1) break
      rawValue = rawAttrs.slice(valStart, endQuote)
      i = endQuote + 1
    } else {
      const valStart = i
      while (i < len && rawAttrs.charCodeAt(i) > 32) i += 1
      rawValue = rawAttrs.slice(valStart, i)
    }

    const decoded = decodeXmlEntities(rawValue)
    attrs.set(fullName, decoded)
    const localName = stripNamespacePrefix(fullName)
    if (localName !== fullName && !attrs.has(localName)) {
      attrs.set(localName, decoded)
    }
  }

  return attrs
}

function parseRelationships(xml: string): Map<string, { readonly target: string; readonly type: string; readonly external: boolean }> {
  const rels = new Map<string, { readonly target: string; readonly type: string; readonly external: boolean }>()
  scanXml(xml, {
    onOpenTag(localName, rawAttrs) {
      if (localName !== 'Relationship') return
      const attrs = parseXmlAttributes(rawAttrs)
      const id = attrs.get('Id')
      const target = attrs.get('Target')
      if (id === undefined || target === undefined) return
      const type = attrs.get('Type') ?? ''
      const external = (attrs.get('TargetMode') ?? '').toLowerCase() === 'external'
      rels.set(id, { target, type, external })
    },
  })
  return rels
}

function resolveArchiveBytes(archive: ReadonlyMap<string, Uint8Array>, path: string): Uint8Array | undefined {
  const direct = archive.get(path)
  if (direct !== undefined) return direct
  if (path.includes('%')) {
    try {
      return archive.get(decodeURIComponent(path).toLowerCase())
    } catch (_invalidPercentEncoding) {
      // Malformed percent sequences simply fall through as a missing archive entry.
    }
  }
  return undefined
}

function readArchiveText(archive: ReadonlyMap<string, Uint8Array>, path: string): string | undefined {
  const bytes = resolveArchiveBytes(archive, path)
  if (bytes === undefined) return undefined
  return strFromU8(bytes)
}

function openWorkbook(bytes: Uint8Array): ParsedWorkbook {
  if (bytes.byteLength < 4) {
    throw new KbError('source/extract-failed', 'Empty or truncated XLSX workbook')
  }
  // OLE2 Compound File Binary magic (encrypted .xlsx or legacy .xls)
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new KbError('source/extract-failed', 'Password-protected or legacy binary Excel workbook is not supported')
  }

  let totalDeclaredBytes = 0
  let unzipped: Record<string, Uint8Array>
  try {
    unzipped = unzipSync(bytes, {
      filter(file) {
        if (!shouldInflateEntry(file)) return false
        if (file.originalSize > MAX_ENTRY_DECOMPRESSED_BYTES) {
          throw new KbError('source/extract-failed', `Workbook XML entry "${file.name}" exceeds maximum safe size`)
        }
        totalDeclaredBytes += file.originalSize
        if (totalDeclaredBytes > MAX_TOTAL_DECOMPRESSED_BYTES) {
          throw new KbError('source/extract-failed', 'Workbook XML exceeds maximum safe decompressed size')
        }
        return true
      },
    })
  } catch (error: unknown) {
    if (error instanceof KbError) throw error
    throw new KbError(
      'source/extract-failed',
      `Invalid XLSX archive: ${error instanceof Error ? error.message : String(error)}`,
      {},
      { cause: error },
    )
  }

  const archive = new Map<string, Uint8Array>()
  let totalActualBytes = 0
  for (const [entryName, entryBytes] of Object.entries(unzipped)) {
    if (entryBytes.byteLength > MAX_ENTRY_DECOMPRESSED_BYTES) {
      throw new KbError('source/extract-failed', `Workbook XML entry "${entryName}" exceeds maximum safe size`)
    }
    totalActualBytes += entryBytes.byteLength
    if (totalActualBytes > MAX_TOTAL_DECOMPRESSED_BYTES) {
      throw new KbError('source/extract-failed', 'Workbook XML exceeds maximum safe decompressed size')
    }
    archive.set(normalizeZipPath(entryName), entryBytes)
  }

  // Locate workbook.xml via root _rels/.rels when present, falling back to xl/workbook.xml.
  let workbookPath = 'xl/workbook.xml'
  const rootRelsXml = readArchiveText(archive, '_rels/.rels')
  if (rootRelsXml !== undefined) {
    const rootRels = parseRelationships(rootRelsXml)
    for (const rel of rootRels.values()) {
      if (!rel.external && rel.type.toLowerCase().endsWith('/officedocument')) {
        workbookPath = resolveRelativeZipPath('', rel.target)
        break
      }
    }
  }

  const workbookXml = readArchiveText(archive, workbookPath)
  if (workbookXml === undefined) {
    throw new KbError('source/extract-failed', 'Invalid XLSX archive: missing workbook.xml')
  }

  const wbDir = parentDirOf(workbookPath)
  const wbBase = baseNameOf(workbookPath)
  const wbRelsPath = wbDir === '' ? `_rels/${wbBase}.rels` : `${wbDir}/_rels/${wbBase}.rels`
  const wbRelsXml = readArchiveText(archive, wbRelsPath)
  const wbRels = wbRelsXml !== undefined ? parseRelationships(wbRelsXml) : new Map()

  let sharedStringsPath = resolveRelativeZipPath(wbDir, 'sharedStrings.xml')
  let stylesPath = resolveRelativeZipPath(wbDir, 'styles.xml')
  for (const rel of wbRels.values()) {
    if (rel.external) continue
    const lowerType = rel.type.toLowerCase()
    if (lowerType.endsWith('/sharedstrings')) {
      sharedStringsPath = resolveRelativeZipPath(wbDir, rel.target)
    } else if (lowerType.endsWith('/styles')) {
      stylesPath = resolveRelativeZipPath(wbDir, rel.target)
    }
  }

  const rawSheets: Array<{ readonly name: string; readonly relId?: string }> = []
  let date1904 = false
  let inSheets = false

  scanXml(workbookXml, {
    onOpenTag(localName, rawAttrs) {
      if (localName === 'sheets') {
        inSheets = true
        return
      }
      if (localName === 'workbookPr') {
        const attrs = parseXmlAttributes(rawAttrs)
        const val = (attrs.get('date1904') ?? '').toLowerCase()
        if (val === '1' || val === 'true') date1904 = true
        return
      }
      if (inSheets && localName === 'sheet') {
        const attrs = parseXmlAttributes(rawAttrs)
        const name = attrs.get('name')
        if (name === undefined) return
        const relId = attrs.get('r:id') ?? attrs.get('id')
        rawSheets.push({ name, relId })
      }
    },
    onCloseTag(localName) {
      if (localName === 'sheets') inSheets = false
    },
  })

  const sheets: SheetRef[] = []
  for (let i = 0; i < rawSheets.length; i += 1) {
    const rawSheet = rawSheets[i]!
    let targetPath: string | undefined
    if (rawSheet.relId !== undefined) {
      const rel = wbRels.get(rawSheet.relId)
      if (rel !== undefined) {
        if (rel.external) continue
        const lowerType = rel.type.toLowerCase()
        if (lowerType.endsWith('/chartsheet') || lowerType.endsWith('/dialogsheet')) {
          continue
        }
        targetPath = resolveRelativeZipPath(wbDir, rel.target)
      }
    }
    if (targetPath === undefined) {
      const fallback = resolveRelativeZipPath(wbDir, `worksheets/sheet${i + 1}.xml`)
      if (resolveArchiveBytes(archive, fallback) !== undefined) targetPath = fallback
    }
    if (targetPath !== undefined && resolveArchiveBytes(archive, targetPath) !== undefined) {
      sheets.push({ name: rawSheet.name, path: targetPath })
    }
  }

  return { archive, sheets, sharedStringsPath, stylesPath, date1904 }
}

function parseSharedStrings(archive: ReadonlyMap<string, Uint8Array>, path: string): string[] {
  const xml = readArchiveText(archive, path)
  if (xml === undefined) return []

  const strings: string[] = []
  let inSi = false
  let inT = false
  let phoneticDepth = 0
  let currentParts: string[] = []

  scanXml(xml, {
    onOpenTag(localName) {
      if (localName === 'si') {
        inSi = true
        currentParts = []
      } else if (inSi && localName === 'rPh') {
        phoneticDepth += 1
      } else if (inSi && phoneticDepth === 0 && localName === 't') {
        inT = true
      }
    },
    onText(rawText, isCdata) {
      if (!inT) return
      currentParts.push(isCdata ? rawText : decodeXmlEntities(rawText))
    },
    onCloseTag(localName) {
      if (localName === 't' && inT) {
        inT = false
      } else if (localName === 'rPh' && phoneticDepth > 0) {
        phoneticDepth -= 1
      } else if (localName === 'si' && inSi) {
        strings.push(decodeOoxmlText(currentParts.join('')))
        inSi = false
      }
    },
  })

  return strings
}

function isBuiltInDateNumFmt(numFmtId: number): boolean {
  if (numFmtId >= 14 && numFmtId <= 22) return true
  if (numFmtId >= 27 && numFmtId <= 36) return true
  if (numFmtId >= 45 && numFmtId <= 47) return true
  if (numFmtId >= 50 && numFmtId <= 58) return true
  return false
}

function isBuiltInTimeOnlyNumFmt(numFmtId: number): boolean {
  return (numFmtId >= 18 && numFmtId <= 21) || (numFmtId >= 45 && numFmtId <= 47)
}

function isBuiltInElapsedTimeNumFmt(numFmtId: number): boolean {
  return numFmtId === 46
}

function classifyDateFormatCode(formatCode: string): {
  readonly isDate: boolean
  readonly timeOnly: boolean
  readonly elapsed: boolean
} {
  // Take only the positive format section (before the first unquoted semicolon).
  let sectionEnd = formatCode.length
  let inQuotes = false
  for (let i = 0; i < formatCode.length; i += 1) {
    const ch = formatCode[i]
    if (ch === '\\') {
      i += 1
      continue
    }
    if (ch === '"') {
      inQuotes = !inQuotes
    } else if (ch === ';' && !inQuotes) {
      sectionEnd = i
      break
    }
  }
  const positiveSection = formatCode.slice(0, sectionEnd)

  // Strip quoted literals, escaped chars, layout padding/repeat chars, and non-elapsed bracket tokens.
  const stripped = positiveSection
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/_./g, '')
    .replace(/\*./g, '')
    .replace(/\[(?![hmsHMS]+\])[^\]]*\]/g, '')

  const elapsed = /\[[hms]+\]/i.test(stripped)
  const hasAmPm = /am\/pm|a\/p/i.test(stripped)
  let hasDatePart = /[年月日]/.test(stripped)
  let hasTimePart = elapsed || hasAmPm || /[时分秒]/.test(stripped)
  let hasMonthToken = false

  // Inspect contiguous ASCII letter runs so unquoted words like USD/CNY/General never false-positive.
  const withoutAmPm = stripped.replace(/am\/pm|a\/p/gi, ' ')
  const runs = withoutAmPm.match(/[a-z]+/gi) ?? []
  for (const run of runs) {
    if (!/^(?:y{2,4}|m{1,5}|d{1,4}|h{1,2}|s{1,2})+$/i.test(run)) continue
    if (/[yd]/i.test(run)) hasDatePart = true
    if (/[hs]/i.test(run)) hasTimePart = true
    if (/m/i.test(run)) hasMonthToken = true
  }

  if (!hasDatePart && !hasTimePart && !hasMonthToken) {
    return { isDate: false, timeOnly: false, elapsed: false }
  }
  return { isDate: true, timeOnly: hasTimePart && !hasDatePart, elapsed }
}

function parseStyles(archive: ReadonlyMap<string, Uint8Array>, path: string): ParsedStyles {
  const dateStyles = new Set<number>()
  const timeOnlyStyles = new Set<number>()
  const elapsedTimeStyles = new Set<number>()
  const xml = readArchiveText(archive, path)
  if (xml === undefined) return { dateStyles, timeOnlyStyles, elapsedTimeStyles }

  const customNumFmts = new Map<number, string>()
  const cellXfNumFmtIds: number[] = []
  let inNumFmts = false
  let inCellXfs = false

  scanXml(xml, {
    onOpenTag(localName, rawAttrs) {
      if (localName === 'numFmts') {
        inNumFmts = true
        return
      }
      if (localName === 'cellXfs') {
        inCellXfs = true
        return
      }
      if (inNumFmts && localName === 'numFmt') {
        const attrs = parseXmlAttributes(rawAttrs)
        const id = Number.parseInt(attrs.get('numFmtId') ?? '', 10)
        const code = attrs.get('formatCode')
        if (Number.isInteger(id) && code !== undefined) {
          customNumFmts.set(id, code)
        }
        return
      }
      if (inCellXfs && localName === 'xf') {
        const attrs = parseXmlAttributes(rawAttrs)
        const id = Number.parseInt(attrs.get('numFmtId') ?? '0', 10)
        cellXfNumFmtIds.push(Number.isInteger(id) ? id : 0)
      }
    },
    onCloseTag(localName) {
      if (localName === 'numFmts') inNumFmts = false
      else if (localName === 'cellXfs') inCellXfs = false
    },
  })

  for (let styleIdx = 0; styleIdx < cellXfNumFmtIds.length; styleIdx += 1) {
    const numFmtId = cellXfNumFmtIds[styleIdx]!
    const customCode = customNumFmts.get(numFmtId)
    if (customCode !== undefined) {
      const classified = classifyDateFormatCode(customCode)
      if (classified.isDate) {
        dateStyles.add(styleIdx)
        if (classified.timeOnly) timeOnlyStyles.add(styleIdx)
        if (classified.elapsed) elapsedTimeStyles.add(styleIdx)
      }
    } else if (isBuiltInDateNumFmt(numFmtId)) {
      dateStyles.add(styleIdx)
      if (isBuiltInTimeOnlyNumFmt(numFmtId)) timeOnlyStyles.add(styleIdx)
      if (isBuiltInElapsedTimeNumFmt(numFmtId)) elapsedTimeStyles.add(styleIdx)
    }
  }

  return { dateStyles, timeOnlyStyles, elapsedTimeStyles }
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

function formatExcelDate(serial: number, date1904: boolean, timeOnly: boolean, elapsed: boolean): string {
  if (!Number.isFinite(serial) || serial < 0 || serial > MAX_EXCEL_SERIAL) {
    return String(serial)
  }

  if (elapsed || (timeOnly && serial < 1) || (!date1904 && serial < 1)) {
    const totalSeconds = Math.round(serial * 86_400)
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)}`
  }

  let epochMs: number
  if (date1904) {
    epochMs = Date.UTC(1904, 0, 1)
  } else if (serial < 60) {
    // Account for Excel's Lotus 1-2-3 1900 leap-year bug (serial 1 = 1900-01-01, serial 59 = 1900-02-28).
    epochMs = Date.UTC(1899, 11, 31)
  } else {
    epochMs = Date.UTC(1899, 11, 30)
  }

  const date = new Date(epochMs + Math.round(serial * EXCEL_DAY_MS))
  if (Number.isNaN(date.getTime())) return String(serial)

  if (
    date.getUTCHours() === 0
    && date.getUTCMinutes() === 0
    && date.getUTCSeconds() === 0
    && date.getUTCMilliseconds() === 0
  ) {
    return date.toISOString().slice(0, 10)
  }
  return date.toISOString()
}

function parseCellColumnIndex(cellRef: string | undefined, fallbackCol: number): number {
  if (cellRef === undefined || cellRef === '') return fallbackCol
  let col = 0
  for (let i = 0; i < cellRef.length; i += 1) {
    const code = cellRef.charCodeAt(i)
    if (code >= 65 && code <= 90) {
      col = col * 26 + (code - 64)
    } else if (code >= 97 && code <= 122) {
      col = col * 26 + (code - 96)
    } else {
      break
    }
    if (col > MAX_COLUMNS) return col
  }
  return col > 0 ? col : fallbackCol
}

function parseWorksheetRows(
  xml: string,
  sharedStrings: readonly string[],
  styles: ParsedStyles,
  date1904: boolean,
  limit: number,
): { readonly rows: string[][]; readonly totalRows: number; readonly columnCount: number } {
  const rows: string[][] = []
  let totalRows = 0
  let columnCount = 0

  let inSheetData = false
  let inRow = false
  let rowValues: string[] = []
  let rowHasValue = false
  let lastCol = 0

  let inCell = false
  let skipCell = false
  let cellCol = 0
  let cellType = ''
  let cellStyle = -1
  let inValue = false
  let inInlineStr = false
  let inInlineT = false
  let phoneticDepth = 0
  let valueParts: string[] = []
  let inlineParts: string[] = []

  scanXml(xml, {
    onOpenTag(localName, rawAttrs) {
      if (localName === 'sheetData') {
        inSheetData = true
        return
      }
      if (!inSheetData) return

      if (localName === 'row') {
        inRow = true
        rowHasValue = false
        lastCol = 0
        rowValues = []
        return
      }
      if (!inRow) return

      if (localName === 'c') {
        inCell = true
        inValue = false
        inInlineStr = false
        inInlineT = false
        phoneticDepth = 0

        // Once row cap is reached and this row already has a non-empty cell, skip remaining cells in this row.
        if (rows.length >= limit && rowHasValue) {
          skipCell = true
          return
        }

        const attrs = rawAttrs !== '' ? parseXmlAttributes(rawAttrs) : undefined
        const col = parseCellColumnIndex(attrs?.get('r'), lastCol + 1)
        lastCol = col
        cellCol = col

        if (col > MAX_COLUMNS) {
          skipCell = true
          return
        }

        skipCell = false
        cellType = attrs?.get('t') ?? ''
        const rawStyle = attrs?.get('s')
        cellStyle = rawStyle !== undefined ? Number.parseInt(rawStyle, 10) : -1
        valueParts = []
        inlineParts = []
        return
      }

      if (!inCell || skipCell) return

      if (localName === 'v') {
        inValue = true
      } else if (localName === 'is') {
        inInlineStr = true
      } else if (inInlineStr && localName === 'rPh') {
        phoneticDepth += 1
      } else if (inInlineStr && phoneticDepth === 0 && localName === 't') {
        inInlineT = true
      }
    },

    onText(rawText, isCdata) {
      if (!inCell || skipCell) return
      if (inValue) {
        valueParts.push(isCdata ? rawText : decodeXmlEntities(rawText))
      } else if (inInlineT) {
        inlineParts.push(isCdata ? rawText : decodeXmlEntities(rawText))
      }
    },

    onCloseTag(localName) {
      if (localName === 'sheetData') {
        inSheetData = false
        return
      }
      if (!inSheetData) return

      if (localName === 'v' && inValue) {
        inValue = false
        return
      }
      if (localName === 't' && inInlineT) {
        inInlineT = false
        return
      }
      if (localName === 'rPh' && phoneticDepth > 0) {
        phoneticDepth -= 1
        return
      }
      if (localName === 'is' && inInlineStr) {
        inInlineStr = false
        return
      }

      if (localName === 'c' && inCell) {
        inCell = false
        if (skipCell) {
          skipCell = false
          return
        }

        let cellText = ''
        if (cellType === 's') {
          const idx = Number.parseInt(valueParts.join('').trim(), 10)
          if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
            cellText = sharedStrings[idx] ?? ''
          }
        } else if (cellType === 'inlineStr') {
          cellText = decodeOoxmlText(inlineParts.join(''))
        } else if (cellType === 'str') {
          cellText = decodeOoxmlText(valueParts.join(''))
        } else if (cellType === 'b') {
          const rawBool = valueParts.join('').trim().toLowerCase()
          if (rawBool === '1' || rawBool === 'true') cellText = 'true'
          else if (rawBool === '0' || rawBool === 'false') cellText = 'false'
          else cellText = rawBool
        } else if (cellType === 'e' || cellType === 'd') {
          cellText = valueParts.join('').trim()
        } else {
          const rawNum = valueParts.join('').trim()
          if (rawNum !== '') {
            const num = Number(rawNum)
            if (Number.isFinite(num)) {
              if (cellStyle >= 0 && styles.dateStyles.has(cellStyle)) {
                cellText = formatExcelDate(
                  num,
                  date1904,
                  styles.timeOnlyStyles.has(cellStyle),
                  styles.elapsedTimeStyles.has(cellStyle),
                )
              } else {
                cellText = String(num)
              }
            } else {
              cellText = rawNum
            }
          }
        }

        if (cellText !== '') {
          rowHasValue = true
          if (rows.length < limit) {
            while (rowValues.length < cellCol - 1) rowValues.push('')
            rowValues[cellCol - 1] = cellText
          }
        }
        return
      }

      if (localName === 'row' && inRow) {
        inRow = false
        if (!rowHasValue) return
        totalRows += 1
        if (rows.length >= limit) return
        while (rowValues.length > 0 && rowValues[rowValues.length - 1] === '') {
          rowValues.pop()
        }
        if (rowValues.length > columnCount) columnCount = rowValues.length
        rows.push(rowValues)
      }
    },
  })

  return { rows, totalRows, columnCount }
}

/**
 * Extract structured per-sheet text and metadata from an `.xlsx` OOXML workbook.
 * Rejects with `KbError('source/extract-failed')` when the archive is corrupted, encrypted, or exceeds XML size caps.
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
  const workbook = openWorkbook(bytes)
  const sharedStrings = parseSharedStrings(workbook.archive, workbook.sharedStringsPath)
  const styles = parseStyles(workbook.archive, workbook.stylesPath)

  const sheets: ExtractedSheetInfo[] = []
  const sections: ExtractedSection[] = []
  let totalRowsAll = 0
  let truncatedRows = false

  for (const sheet of workbook.sheets) {
    const sheetXml = readArchiveText(workbook.archive, sheet.path)
    if (sheetXml === undefined) continue
    const { rows, totalRows, columnCount } = parseWorksheetRows(
      sheetXml,
      sharedStrings,
      styles,
      workbook.date1904,
      maxIndexedRows,
    )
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
 * Read a paginated slice of rows from one worksheet of an `.xlsx` OOXML workbook.
 * Falls back to the first worksheet when `options.sheet` is omitted or absent, returns empty rows when no worksheets
 * exist, and rejects with `KbError('source/extract-failed')` on malformed, encrypted, or oversized archives.
 * @param bytes - raw XLSX bytes.
 * @param options - requested sheet name, row offset, and page size.
 * @returns {@link TablePageData}.
 */
export async function readXlsxTablePage(
  bytes: Uint8Array,
  options: { readonly sheet?: string; readonly rowOffset?: number; readonly pageSize?: number },
): Promise<TablePageData> {
  const workbook = openWorkbook(bytes)
  const sheetNames = workbook.sheets.map(s => s.name)
  const activeSheet = (options.sheet !== undefined ? workbook.sheets.find(s => s.name === options.sheet) : undefined)
    ?? workbook.sheets[0]
  if (activeSheet === undefined) {
    return { fileKind: 'excel', sheets: [], totalRows: 0, rowOffset: 0, rows: [] }
  }
  const sheetXml = readArchiveText(workbook.archive, activeSheet.path)
  if (sheetXml === undefined) {
    return { fileKind: 'excel', sheet: activeSheet.name, sheets: sheetNames, totalRows: 0, rowOffset: 0, rows: [] }
  }
  const sharedStrings = parseSharedStrings(workbook.archive, workbook.sharedStringsPath)
  const styles = parseStyles(workbook.archive, workbook.stylesPath)

  const rowOffset = Math.max(0, options.rowOffset ?? 0)
  const pageSize = Math.min(Math.max(1, options.pageSize ?? 200), 1000)
  const { rows, totalRows } = parseWorksheetRows(
    sheetXml,
    sharedStrings,
    styles,
    workbook.date1904,
    rowOffset + pageSize,
  )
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
