/** Branded identifier for a registered knowledge base. */
export type KnowledgeBaseId = string & { readonly __brand: 'KnowledgeBaseId' }

/** POSIX-normalized path relative to a knowledge base root directory. */
export type DocPath = string & { readonly __brand: 'DocPath' }

/** Optimistic concurrency version string (`mtimeMs:size:sha256Prefix`). */
export type DocVersion = string & { readonly __brand: 'DocVersion' }

/** Supported read-only reference document categories with built-in rich extraction/preview. */
export type SourceFileKind = 'pdf' | 'word' | 'excel' | 'csv' | 'ppt'

/** All file categories surfaced in the knowledge base tree. */
export type KnowledgeFileKind = 'markdown' | SourceFileKind | 'text' | 'image' | 'file'

/** Supported storage ownership mode for a knowledge base. */
export type KnowledgeBaseKind = 'managed' | 'mounted'

/** Persisted metadata for one registered knowledge base (stored outside the KB folder). */
export interface KnowledgeBaseRecord {
  readonly id: KnowledgeBaseId
  readonly name: string
  readonly description: string
  readonly tags: readonly string[]
  readonly rootPath: string
  readonly kind: KnowledgeBaseKind
  readonly assetsDir: string
  readonly createdAt: number
  readonly updatedAt: number
}

/** Runtime view of a knowledge base including directory availability and counts. */
export interface KnowledgeBaseSummary extends KnowledgeBaseRecord {
  readonly available: boolean
  readonly markdownCount: number
  readonly sourceCount: number
}

/** One node in a knowledge base's mixed Markdown + reference-document directory tree. */
export type TreeNode =
  | {
    readonly kind: 'folder'
    readonly name: string
    readonly path: DocPath
    readonly children: readonly TreeNode[]
  }
  | {
    readonly kind: 'file'
    readonly name: string
    readonly path: DocPath
    readonly fileKind: KnowledgeFileKind
    readonly readOnly: boolean
    readonly size: number
    readonly mtimeMs: number
  }

/** Loaded Markdown document with optimistic concurrency version. */
export interface MarkdownDocument {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly content: string
  readonly version: DocVersion
  readonly mtimeMs: number
  readonly size: number
}

/** Result of uploading an image into a knowledge base's assets folder. */
export interface ImageUploadResult {
  readonly kbId: KnowledgeBaseId
  readonly relativePath: string
  readonly markdown: string
  readonly assetUrl: string
  readonly size: number
  readonly mimeType: string
}

/** Result of uploading a reference document (PDF/Word/Excel/CSV/PPT) into a knowledge base folder. */
export interface SourceUploadResult {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly fileKind: SourceFileKind
  readonly size: number
  readonly mtimeMs: number
}

/** Real-time server-sent events published to connected Knowledge Base clients. */
export type KnowledgeStreamEvent =
  | {
    readonly type: 'kb/changed'
    readonly reason: 'created' | 'mounted' | 'updated' | 'removed'
    readonly kbId: KnowledgeBaseId
  }
  | {
    readonly type: 'tree/changed'
    readonly kbId: KnowledgeBaseId
    readonly path?: DocPath
  }
  | {
    readonly type: 'doc/changed'
    readonly kbId: KnowledgeBaseId
    readonly path: DocPath
    readonly origin: 'self' | 'external' | 'ai'
    readonly version?: DocVersion
  }
