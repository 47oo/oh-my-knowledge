import type { ExtractedSection } from '../extract/types.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeFileKind, SourceFileKind } from '../shared/types.ts'

/** Highlighted match range within a snippet (character offsets). */
export interface SnippetHighlight {
  readonly start: number
  readonly end: number
}

/** One contextual match snippet returned by full-text or semantic search. */
export interface SearchSnippet {
  readonly text: string
  readonly highlights: readonly SnippetHighlight[]
}

/** Query parameters accepted by any {@link KnowledgeRetriever} implementation. */
export interface SearchQuery {
  readonly query: string
  readonly kbIds?: readonly KnowledgeBaseId[]
  readonly fileKinds?: readonly KnowledgeFileKind[]
  readonly limit?: number
  readonly includeSnippets?: boolean
}

/** Ranked search hit pointing to a Markdown line or reference page/sheet/row. */
export interface SearchHit {
  readonly kbId: KnowledgeBaseId
  readonly kbName: string
  readonly path: DocPath
  readonly fileKind: KnowledgeFileKind
  readonly title: string
  readonly matchedHeading?: string
  readonly line?: number
  readonly page?: number
  readonly sheet?: string
  readonly row?: number
  readonly score: number
  readonly snippets: readonly SearchSnippet[]
}

/**
 * Capability Seam for knowledge base retrieval.
 * Shipped default is local CJK-aware full-text indexing; future semantic/vector retrievers implement this same contract.
 */
export interface KnowledgeRetriever {
  readonly id: string
  search(query: SearchQuery, signal?: AbortSignal): Promise<readonly SearchHit[]>
  indexMarkdown(
    kbId: KnowledgeBaseId,
    kbName: string,
    path: DocPath,
    content: string,
    mtimeMs: number,
    sizeBytes?: number,
  ): Promise<void>
  indexExtractedSource(
    kbId: KnowledgeBaseId,
    kbName: string,
    path: DocPath,
    fileKind: SourceFileKind,
    sections: readonly ExtractedSection[],
    mtimeMs: number,
    sizeBytes?: number,
  ): Promise<void>
  removeDocument(kbId: KnowledgeBaseId, path: DocPath): Promise<void>
  removeKnowledgeBase(kbId: KnowledgeBaseId): Promise<void>
}
