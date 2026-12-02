import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'
import type { DocPath, KnowledgeBaseId, KnowledgeFileKind } from './types.ts'

/** Projection key exposed to browser clients via `useProjection('ohMyKnowledge')`. */
export const KB_PROJECTION_KEY = 'ohMyKnowledge'

/** Active document and optional text selection in the Knowledge Base page editor. */
export type KbEditorContext = {
  readonly path: string
  readonly fileKind: KnowledgeFileKind
  readonly selection?: {
    readonly startLine: number
    readonly endLine: number
    readonly text: string
  } | null
}

/** Wire view value exposed by the `ohMyKnowledge` session projection. */
export type KbProjectionView = {
  readonly mode: 'qa' | 'kb-editor'
  readonly kbIds: string[]
  readonly editorKbId: string | null
  readonly editorContext: KbEditorContext | null
}

/** Structured presentation metadata emitted by AI Markdown write tools (`kb_edit`, `kb_write`, `kb_create`, `kb_move`, `kb_delete`). */
export type KbEditMeta = {
  readonly editId: string
  readonly kbId: KnowledgeBaseId
  readonly op: 'edit' | 'write' | 'create' | 'move' | 'delete'
  readonly path: DocPath
  readonly fromPath?: DocPath
  readonly beforeContent: string
  readonly afterContent: string
  readonly truncated?: boolean
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    [KB_PROJECTION_KEY]: SessionProjectionSummaryExcluded<KbProjectionView>
  }
}
