import { readFile, stat } from 'node:fs/promises'
import type { ExtractedSection } from '../extract/types.ts'
import type { SourceExtractorService } from '../extract/service.ts'
import { DEFAULT_VISIBLE_EXTENSIONS, matchesExtensionAllowlist } from '../shared/extension-policy.ts'
import { extractHeadings, parseFrontmatter } from '../shared/markdown-utils.ts'
import { classifyAnyFileKind, hasBinaryNulByte, isExcludedKbPath, isInsideAssetsDir } from '../shared/path.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseRecord, KnowledgeFileKind, SourceFileKind, TreeNode } from '../shared/types.ts'
import { listKnowledgeTree, resolveKbPath } from '../host/fs-store.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { KnowledgeRetriever, SearchHit, SearchQuery, SearchSnippet, SnippetHighlight } from './seam.ts'
import { parseSearchQuery, tokenizeText } from './tokenizer.ts'

/** Maximum size in bytes for indexing custom plain-text/code files into the in-memory full-text search index. */
const MAX_INDEXED_TEXT_FILE_BYTES = 2 * 1024 * 1024

interface IndexScope {
  readonly kb: KnowledgeBaseRecord
  synced: boolean
  pending?: Promise<void>
}

interface IndexedSectionEntry {
  readonly heading?: string
  readonly line?: number
  readonly page?: number
  readonly sheet?: string
  readonly row?: number
  readonly text: string
  readonly lowerText: string
}

interface IndexedDocumentRecord {
  readonly key: string
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly path: DocPath
  readonly fileKind: KnowledgeFileKind
  readonly title: string
  readonly mtimeMs: number
  readonly size: number
  readonly filenameLower: string
  readonly frontmatterLower: string
  readonly headingsLower: string
  readonly sections: readonly IndexedSectionEntry[]
  readonly tokens: ReadonlySet<string>
}

function makeDocKey(kbId: KnowledgeBaseId, path: DocPath): string {
  return `${kbId}::${path}`
}

function flattenFiles(nodes: readonly TreeNode[]): Array<Extract<TreeNode, { kind: 'file' }>> {
  const out: Array<Extract<TreeNode, { kind: 'file' }>> = []
  for (const node of nodes) {
    if (node.kind === 'folder') out.push(...flattenFiles(node.children))
    else out.push(node)
  }
  return out
}

function buildSnippet(text: string, needles: readonly string[]): SearchSnippet {
  const lower = text.toLowerCase()
  let bestPos = -1
  for (const needle of needles) {
    if (needle.length === 0) continue
    const idx = lower.indexOf(needle)
    if (idx >= 0 && (bestPos < 0 || idx < bestPos)) {
      bestPos = idx
    }
  }
  const windowRadius = 70
  const start = bestPos < 0 ? 0 : Math.max(0, bestPos - windowRadius)
  const end = bestPos < 0 ? Math.min(text.length, 160) : Math.min(text.length, bestPos + windowRadius + 40)
  const slice = text.slice(start, end).replace(/\s+/g, ' ')
  const sliceLower = slice.toLowerCase()
  const highlights: SnippetHighlight[] = []
  for (const needle of needles) {
    if (needle.length === 0) continue
    let from = 0
    while (highlights.length < 6) {
      const idx = sliceLower.indexOf(needle, from)
      if (idx < 0) break
      highlights.push({ start: idx, end: idx + needle.length })
      from = idx + needle.length
    }
  }
  highlights.sort((a, b) => a.start - b.start)
  return {
    text: `${start > 0 ? '…' : ''}${slice}${end < text.length ? '…' : ''}`,
    highlights: start > 0
      ? highlights.map(h => ({ start: h.start + 1, end: h.end + 1 }))
      : highlights,
  }
}

/**
 * Local zero-external-dependency incremental full-text search index supporting Chinese (`Intl.Segmenter`)
 * and English across both Markdown notes and extracted PDF/Word/Excel/CSV·TSV/PPT reference files.
 */
export class LocalKnowledgeIndex implements KnowledgeRetriever {
  readonly id = 'local-fulltext'

  private readonly docs = new Map<string, IndexedDocumentRecord>()
  private readonly inverted = new Map<string, Set<string>>()
  private readonly scopes = new Map<KnowledgeBaseId, IndexScope>()

  constructor(
    private readonly registry: KnowledgeBaseRegistry,
    private readonly extractor: SourceExtractorService,
    private readonly getVisibleExtensions?: () => readonly string[] | Promise<readonly string[]>,
  ) {}

  private async resolveVisibleExtensions(): Promise<readonly string[]> {
    if (this.getVisibleExtensions === undefined) return DEFAULT_VISIBLE_EXTENSIONS
    return await this.getVisibleExtensions()
  }

  private addTokens(docKey: string, tokens: ReadonlySet<string>): void {
    for (const token of tokens) {
      let posting = this.inverted.get(token)
      if (posting === undefined) {
        posting = new Set()
        this.inverted.set(token, posting)
      }
      posting.add(docKey)
    }
  }

  private removeTokens(docKey: string, tokens: ReadonlySet<string>): void {
    for (const token of tokens) {
      const posting = this.inverted.get(token)
      if (posting === undefined) continue
      posting.delete(docKey)
      if (posting.size === 0) this.inverted.delete(token)
    }
  }

  private upsertRecord(record: IndexedDocumentRecord): void {
    const existing = this.docs.get(record.key)
    if (existing !== undefined) {
      this.removeTokens(existing.key, existing.tokens)
    }
    this.docs.set(record.key, record)
    this.addTokens(record.key, record.tokens)
  }

  async indexMarkdown(
    kbId: KnowledgeBaseId,
    kbName: string,
    path: DocPath,
    content: string,
    mtimeMs: number,
    sizeBytes?: number,
  ): Promise<void> {
    const parsed = parseFrontmatter(content)
    const headings = extractHeadings(content)
    const lines = parsed.body.replace(/\r\n/g, '\n').split('\n')

    const fmTitle = typeof parsed.frontmatter?.title === 'string' ? parsed.frontmatter.title.trim() : ''
    const firstHeading = headings[0]?.text ?? ''
    const basename = path.split('/').pop()?.replace(/\.md$/i, '') ?? path
    const title = fmTitle || firstHeading || basename

    // Build section entries aligned to headings with exact 1-based line numbers
    const sections: IndexedSectionEntry[] = []
    let currentHeading: string | undefined
    let blockStart = parsed.bodyStartLine
    let buffer: string[] = []

    const flush = () => {
      const text = buffer.join('\n').trim()
      if (text !== '') {
        sections.push({
          heading: currentHeading,
          line: blockStart,
          text,
          lowerText: text.toLowerCase(),
        })
      }
      buffer = []
    }

    let inFence = false
    let fenceChar = ''

    for (let i = 0; i < lines.length; i += 1) {
      const lineText = lines[i] ?? ''
      const lineNum = parsed.bodyStartLine + i
      const fenceMatch = /^\s*(```+|~~~+)/.exec(lineText)
      if (fenceMatch !== null) {
        const marker = fenceMatch[1]![0]!
        if (!inFence) {
          inFence = true
          fenceChar = marker
        } else if (marker === fenceChar) {
          inFence = false
          fenceChar = ''
        }
        if (buffer.length === 0) blockStart = lineNum
        buffer.push(lineText)
        if (buffer.length >= 20) flush()
        continue
      }
      const headingMatch = !inFence ? /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lineText) : null
      if (headingMatch !== null) {
        flush()
        currentHeading = headingMatch[2]!.trim()
        blockStart = lineNum
        buffer.push(lineText)
      } else {
        if (buffer.length === 0) blockStart = lineNum
        buffer.push(lineText)
        if (buffer.length >= 20) flush()
      }
    }
    flush()

    const frontmatterText = parsed.rawFrontmatter ?? ''
    const headingsText = headings.map(h => h.text).join(' ')
    const allTokens = new Set<string>([
      ...tokenizeText(path),
      ...tokenizeText(title),
      ...tokenizeText(frontmatterText),
      ...tokenizeText(headingsText),
      ...tokenizeText(parsed.body),
    ])

    this.upsertRecord({
      key: makeDocKey(kbId, path),
      kbId,
      kbName,
      path,
      fileKind: 'markdown',
      title,
      mtimeMs,
      size: sizeBytes ?? Buffer.byteLength(content, 'utf8'),
      filenameLower: path.toLowerCase(),
      frontmatterLower: frontmatterText.toLowerCase(),
      headingsLower: headingsText.toLowerCase(),
      sections,
      tokens: allTokens,
    })
  }

  /**
   * Index a plain-text or source-code file with 1-based line-numbered chunks for unified search.
   * @param kbId - owning knowledge base ID.
   * @param kbName - owning knowledge base display name.
   * @param path - normalized relative file path.
   * @param content - UTF-8 text content.
   * @param mtimeMs - last modified timestamp in milliseconds.
   * @param sizeBytes - optional file byte length.
   */
  async indexTextFile(
    kbId: KnowledgeBaseId,
    kbName: string,
    path: DocPath,
    content: string,
    mtimeMs: number,
    sizeBytes?: number,
  ): Promise<void> {
    const lines = content.replace(/\r\n/g, '\n').split('\n')
    const basename = path.split('/').pop() ?? path
    const sections: IndexedSectionEntry[] = []
    let blockStart = 1
    let buffer: string[] = []

    const flush = () => {
      const text = buffer.join('\n').trim()
      if (text !== '') {
        sections.push({
          line: blockStart,
          text,
          lowerText: text.toLowerCase(),
        })
      }
      buffer = []
    }

    for (let i = 0; i < lines.length; i += 1) {
      if (buffer.length === 0) blockStart = i + 1
      buffer.push(lines[i] ?? '')
      if (buffer.length >= 20) flush()
    }
    flush()

    const allTokens = new Set<string>([
      ...tokenizeText(path),
      ...tokenizeText(basename),
      ...tokenizeText(content),
    ])

    this.upsertRecord({
      key: makeDocKey(kbId, path),
      kbId,
      kbName,
      path,
      fileKind: 'text',
      title: basename,
      mtimeMs,
      size: sizeBytes ?? Buffer.byteLength(content, 'utf8'),
      filenameLower: path.toLowerCase(),
      frontmatterLower: '',
      headingsLower: '',
      sections,
      tokens: allTokens,
    })
  }

  async indexExtractedSource(
    kbId: KnowledgeBaseId,
    kbName: string,
    path: DocPath,
    fileKind: SourceFileKind,
    sections: readonly ExtractedSection[],
    mtimeMs: number,
    sizeBytes?: number,
  ): Promise<void> {
    const basename = path.split('/').pop() ?? path
    const indexedSections: IndexedSectionEntry[] = sections.map(sec => ({
      heading: sec.title,
      page: sec.locator.kind === 'page' ? sec.locator.page : undefined,
      sheet: sec.locator.kind === 'sheet' ? sec.locator.sheet : undefined,
      row: sec.locator.kind === 'rows' ? sec.locator.rowStart : undefined,
      text: sec.text,
      lowerText: sec.text.toLowerCase(),
    }))
    const titlesText = sections.map(s => s.title ?? '').join(' ')
    const allText = sections.map(s => s.text).join('\n')
    const allTokens = new Set<string>([
      ...tokenizeText(path),
      ...tokenizeText(basename),
      ...tokenizeText(titlesText),
      ...tokenizeText(allText),
    ])

    this.upsertRecord({
      key: makeDocKey(kbId, path),
      kbId,
      kbName,
      path,
      fileKind,
      title: basename,
      mtimeMs,
      size: sizeBytes ?? allText.length,
      filenameLower: path.toLowerCase(),
      frontmatterLower: '',
      headingsLower: titlesText.toLowerCase(),
      sections: indexedSections,
      tokens: allTokens,
    })
  }

  async removeDocument(kbId: KnowledgeBaseId, path: DocPath): Promise<void> {
    const key = makeDocKey(kbId, path)
    const existing = this.docs.get(key)
    if (existing !== undefined) {
      this.removeTokens(existing.key, existing.tokens)
      this.docs.delete(key)
    }
  }

  async removeKnowledgeBase(kbId: KnowledgeBaseId): Promise<void> {
    this.invalidate(kbId)
  }

  /**
   * Drop all indexed documents and sync scopes so the next search or sync rescans with updated visibility settings.
   */
  invalidateAll(): void {
    this.scopes.clear()
    this.docs.clear()
    this.inverted.clear()
  }

  private invalidate(kbId: KnowledgeBaseId): void {
    this.scopes.delete(kbId)
    for (const [key, doc] of [...this.docs.entries()]) {
      if (doc.kbId === kbId) {
        this.removeTokens(key, doc.tokens)
        this.docs.delete(key)
      }
    }
  }

  private scopeFor(kb: KnowledgeBaseRecord, force = false): IndexScope | undefined {
    if (!this.registry.matchesIndexScope(kb)) return
    const current = this.scopes.get(kb.id)
    if (!force && current && this.registry.matchesIndexScope(current.kb)) return current
    this.invalidate(kb.id)
    const scope = { kb, synced: false }
    this.scopes.set(kb.id, scope)
    return scope
  }

  private isCurrent(scope: IndexScope): boolean {
    return this.scopes.get(scope.kb.id) === scope && this.registry.matchesIndexScope(scope.kb)
  }

  /**
   * Incrementally index or remove one changed file inside a knowledge base.
   * @param kb - target knowledge base.
   * @param path - normalized relative file path.
   */
  async syncFile(kb: KnowledgeBaseRecord, path: DocPath, force = false): Promise<void> {
    const scope = this.scopeFor(kb)
    if (!scope) return
    return this.syncScopedFile(scope, path, force)
  }

  private async syncScopedFile(scope: IndexScope, path: DocPath, force: boolean): Promise<void> {
    const { kb } = scope
    const visibleExtensions = await this.resolveVisibleExtensions()
    if (!matchesExtensionAllowlist(path, visibleExtensions)) {
      if (this.isCurrent(scope)) await this.removeDocument(kb.id, path)
      return
    }
    try {
      const target = await resolveKbPath(kb, path, { mustExist: true })
      const info = await stat(target.absPath)
      if (!this.isCurrent(scope)) return
      if (
        !info.isFile()
        || isInsideAssetsDir(path, kb.assetsDir)
        || isInsideAssetsDir(target.canonicalRelPath, kb.assetsDir)
        || isExcludedKbPath(path)
        || isExcludedKbPath(target.canonicalRelPath)
        || !matchesExtensionAllowlist(target.canonicalRelPath, visibleExtensions)
      ) {
        await this.removeDocument(kb.id, path)
        return
      }
      const fileKind = classifyAnyFileKind(target.canonicalRelPath)
      if (fileKind === 'image' || fileKind === 'file') {
        await this.removeDocument(kb.id, path)
        return
      }
      const existing = this.docs.get(makeDocKey(kb.id, path))
      if (!force && existing !== undefined && Math.trunc(existing.mtimeMs) === Math.trunc(info.mtimeMs) && existing.size === info.size && existing.kbName === kb.name) {
        return
      }
      if (fileKind === 'markdown') {
        const content = await readFile(target.absPath, 'utf8')
        if (!this.isCurrent(scope)) return
        await this.indexMarkdown(kb.id, kb.name, path, content, info.mtimeMs, info.size)
      } else if (fileKind === 'text') {
        if (info.size > MAX_INDEXED_TEXT_FILE_BYTES) {
          await this.removeDocument(kb.id, path)
          return
        }
        const rawBytes = await readFile(target.absPath)
        if (!this.isCurrent(scope)) return
        if (hasBinaryNulByte(rawBytes)) {
          await this.removeDocument(kb.id, path)
          return
        }
        await this.indexTextFile(kb.id, kb.name, path, rawBytes.toString('utf8'), info.mtimeMs, info.size)
      } else {
        const extracted = await this.extractor.extract(kb, path)
        if (!this.isCurrent(scope)) return
        await this.indexExtractedSource(kb.id, kb.name, path, fileKind, extracted.sections, info.mtimeMs, info.size)
      }
    } catch (_unindexableFile) {
      // Missing, unreadable, or unsupported files are pruned from the search index.
      if (this.isCurrent(scope)) await this.removeDocument(kb.id, path)
    }
  }

  /**
   * Synchronize all visible indexable files (Markdown, reference documents, and plain-text/code files)
   * for one knowledge base (reindexing only modified files).
   * @param kb - target knowledge base.
   * @param force - when true, reindexes every file regardless of cached mtime.
   */
  async syncKnowledgeBase(kb: KnowledgeBaseRecord, force = false): Promise<void> {
    const scope = this.scopeFor(kb, force)
    if (!scope) return
    if (scope.pending) return scope.pending
    scope.pending = this.scan(scope, force).finally(() => { scope.pending = undefined })
    return scope.pending
  }

  private async scan(scope: IndexScope, force: boolean): Promise<void> {
    const { kb } = scope
    const visibleExtensions = await this.resolveVisibleExtensions()
    let tree: TreeNode[]
    try {
      tree = await listKnowledgeTree(kb, visibleExtensions)
    } catch (_unscannableKb) {
      // Unavailable KB directory cannot be scanned; existing entries will reconcile on next availability check.
      return
    }
    const files = flattenFiles(tree)
    const liveKeys = new Set<string>()

    for (const file of files) {
      if (!this.isCurrent(scope)) return
      if (file.fileKind === 'image' || file.fileKind === 'file') continue
      const key = makeDocKey(kb.id, file.path)
      liveKeys.add(key)
      const existing = this.docs.get(key)
      if (!force && existing !== undefined && Math.trunc(existing.mtimeMs) === Math.trunc(file.mtimeMs) && existing.size === file.size && existing.kbName === kb.name) {
        continue
      }
      await this.syncScopedFile(scope, file.path, force)
    }

    if (!this.isCurrent(scope)) return
    // Prune deleted files
    for (const [key, doc] of [...this.docs.entries()]) {
      if (doc.kbId === kb.id && !liveKeys.has(key)) {
        this.removeTokens(key, doc.tokens)
        this.docs.delete(key)
      }
    }
    scope.synced = true
  }

  private async ensureSynced(kbIds?: readonly KnowledgeBaseId[]): Promise<void> {
    const all = await this.registry.list()
    const targetKbs = kbIds !== undefined && kbIds.length > 0
      ? all.filter(kb => kbIds.includes(kb.id))
      : all
    for (const kb of targetKbs) {
      const scope = this.scopeFor(kb)
      if (!kb.available || !scope || scope.synced) continue
      await this.syncKnowledgeBase(kb)
    }
  }

  async search(query: SearchQuery, signal?: AbortSignal): Promise<readonly SearchHit[]> {
    const parsed = parseSearchQuery(query.query)
    if (parsed.raw === '' || (parsed.terms.length === 0 && parsed.phrases.length === 0)) {
      return []
    }
    signal?.throwIfAborted()
    await this.ensureSynced(query.kbIds)
    signal?.throwIfAborted()

    const allowedKbs = query.kbIds !== undefined && query.kbIds.length > 0 ? new Set(query.kbIds) : null
    const allowedKinds = query.fileKinds !== undefined && query.fileKinds.length > 0 ? new Set(query.fileKinds) : null
    const limit = Math.min(Math.max(1, query.limit ?? 30), 100)

    // Candidate narrowing via inverted index (with full scan fallback for single-char or exact phrase queries)
    let candidateKeys: Iterable<string>
    if (parsed.terms.length > 0) {
      const matched = new Set<string>()
      for (const term of parsed.terms) {
        const posting = this.inverted.get(term)
        if (posting !== undefined) {
          for (const key of posting) matched.add(key)
        }
      }
      candidateKeys = matched.size > 0 ? matched : this.docs.keys()
    } else {
      candidateKeys = this.docs.keys()
    }

    const needles = [...parsed.phrases, ...parsed.terms].filter(n => n.length > 0)
    const hits: SearchHit[] = []

    for (const key of candidateKeys) {
      const doc = this.docs.get(key)
      if (doc === undefined) continue
      const scope = this.scopes.get(doc.kbId)
      if (scope && !this.isCurrent(scope)) continue
      if (allowedKbs !== null && !allowedKbs.has(doc.kbId)) continue
      if (allowedKinds !== null && !allowedKinds.has(doc.fileKind)) continue

      // Verify exact quoted phrases if specified
      if (parsed.phrases.length > 0) {
        const allPhrasesMatch = parsed.phrases.every(phrase =>
          doc.filenameLower.includes(phrase)
          || doc.headingsLower.includes(phrase)
          || doc.frontmatterLower.includes(phrase)
          || doc.sections.some(sec => sec.lowerText.includes(phrase)),
        )
        if (!allPhrasesMatch) continue
      }

      let score = 0
      for (const needle of needles) {
        if (doc.filenameLower.includes(needle)) score += 4.0
        if (doc.headingsLower.includes(needle)) score += 3.0
        if (doc.frontmatterLower.includes(needle)) score += 2.5
      }

      let bestSection: IndexedSectionEntry | undefined
      let bestSectionScore = 0

      for (const sec of doc.sections) {
        let secScore = 0
        for (const needle of needles) {
          if (sec.lowerText.includes(needle)) secScore += 1.0
        }
        if (secScore > bestSectionScore) {
          bestSectionScore = secScore
          bestSection = sec
        }
      }
      score += bestSectionScore

      if (score <= 0) continue

      // Refine exact 1-based line number for Markdown and plain-text hits inside the matched section
      let hitLine = bestSection?.line
      if ((doc.fileKind === 'markdown' || doc.fileKind === 'text') && bestSection !== undefined && bestSection.line !== undefined) {
        const secLines = bestSection.text.split('\n')
        for (let i = 0; i < secLines.length; i += 1) {
          const lineLower = secLines[i]!.toLowerCase()
          if (needles.some(n => lineLower.includes(n))) {
            hitLine = bestSection.line + i
            break
          }
        }
      }

      const snippets: SearchSnippet[] = query.includeSnippets === false
        ? []
        : bestSection !== undefined
          ? [buildSnippet(bestSection.text, needles)]
          : [buildSnippet(doc.title, needles)]

      hits.push({
        kbId: doc.kbId,
        kbName: doc.kbName,
        path: doc.path,
        fileKind: doc.fileKind,
        title: doc.title,
        matchedHeading: bestSection?.heading,
        line: hitLine,
        page: bestSection?.page,
        sheet: bestSection?.sheet,
        row: bestSection?.row,
        score,
        snippets,
      })
    }

    hits.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    return hits.slice(0, limit)
  }
}
