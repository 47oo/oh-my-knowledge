import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'
import type { SourceExtractorService } from '../extract/service.ts'
import type { KnowledgeBaseRegistry } from '../host/registry.ts'
import type { LocalKnowledgeIndex } from '../search/local-index.ts'
import {
  DEFAULT_AI_EDIT_EXTENSIONS,
  DEFAULT_AI_ORGANIZE_EXTENSIONS,
  formatExtensionList,
  type KnowledgeAiPolicy,
} from '../shared/extension-policy.ts'
import type { KnowledgeBaseId } from '../shared/types.ts'
import { KB_RECORD_TYPES, type KbSessionStateService } from './projection.ts'
import { createReadOnlyKbTools, type ToolImageAttachmentRef } from './tools.ts'

export interface QaBindingDeps {
  readonly registry: KnowledgeBaseRegistry
  readonly extractor: SourceExtractorService
  readonly searchIndex: LocalKnowledgeIndex
  readonly sessionState: KbSessionStateService
  /** Synchronous snapshot reader used when assembling per-turn system prompt context. */
  readonly getAiPolicy?: () => KnowledgeAiPolicy
  /** Async policy loader awaited by read-only tools (`kb_list`, `kb_read`) to eliminate cold-start races. */
  readonly loadAiPolicy?: () => Promise<KnowledgeAiPolicy>
  /** Synchronous snapshot reader for configured visible directory extensions. */
  readonly getVisibleExtensions?: () => readonly string[]
  /** Async loader for configured visible directory extensions awaited by `kb_list` and `kb_read`. */
  readonly loadVisibleExtensions?: () => Promise<readonly string[]>
}

const KB_MENTION_PROMPT_GUIDANCE =
  'When the user message cites `@[name](kb://<kbId>/<encodedPath>)` (file) or `@[name/](kb://<kbId>/<encodedDir>/)` (folder), URL-decode the path and prioritize inspecting that file with `kb_read` or listing/searching that folder with `kb_list` / `kb_search`.'

/**
 * Install main-Chat read-only Knowledge Base tools and dynamic per-session context injection.
 * Sessions with no attached knowledge bases receive zero extra system prompt tokens.
 * Per DSH Core Guideline P.1, single-tool parameter details live on each tool's schema description;
 * this context section carries only attached KB inventory, cross-tool workflow, and `kb://` citation rules.
 * @param ctx - Host Cordis context.
 * @param deps - Host services.
 */
export function installMainChatQaBinding(ctx: Context, deps: QaBindingDeps): void {
  const saveImage = async (input: { data: Uint8Array; mediaType: 'image/png'; name: string }) => {
    const attachments = ctx.get('attachments') as { saveImage?: (arg: { data: Uint8Array; mediaType: 'image/png'; name: string }) => Promise<ToolImageAttachmentRef> } | undefined
    if (attachments?.saveImage === undefined) return undefined
    return await attachments.saveImage(input)
  }

  const readOnlyTools = createReadOnlyKbTools({
    ...deps,
    getAiPolicy: deps.loadAiPolicy ?? deps.getAiPolicy,
    getVisibleExtensions: deps.loadVisibleExtensions ?? deps.getVisibleExtensions,
    saveImage,
  })
  const readOnlyToolNames = readOnlyTools.map(tool => tool.name)

  ctx.inject(['tools'], (scope) => {
    for (const tool of readOnlyTools) {
      scope.effect(() => scope.tools.register(tool), `oh-my-knowledge: tool ${tool.name}`)
    }

    // Dynamically hide read-only KB tools from ordinary sessions with zero attached KBs
    // so unrelated conversations pay zero tool-schema token/KV-cache overhead.
    const hiddenMasks = new WeakMap<Agent, () => void>()

    const syncAgentVisibility = (agent: Agent): void => {
      const state = deps.sessionState.stateOf(agent.session)
      const needsKbTools = state.mode === 'kb-editor' || state.kbIds.length > 0
      const existingMask = hiddenMasks.get(agent)
      if (needsKbTools) {
        if (existingMask !== undefined) {
          hiddenMasks.delete(agent)
          existingMask()
        }
      } else if (existingMask === undefined && agent.ctx.get('tools') !== undefined) {
        try {
          hiddenMasks.set(agent, agent.ctx.tools.restrict({ deny: readOnlyToolNames }))
        } catch (_unscopedAgentCtx) {
          // Minimal unit-test agent contexts without scope metadata skip per-agent restriction.
        }
      }
    }

    scope.on('agent/created', ({ agent }) => {
      syncAgentVisibility(agent)
      return undefined
    })

    scope.on('session/event', (session, event) => {
      const record = deps.sessionState.records.pluginRecordOf(event)
      if (
        record === undefined
        || (record.type !== KB_RECORD_TYPES.bindings && record.type !== KB_RECORD_TYPES.editorSession)
      ) {
        return
      }
      const agent = scope.get('agents')?.get(session.id)
      if (agent !== undefined) syncAgentVisibility(agent)
    })

    scope.on('agent/disposed', ({ agent }) => {
      hiddenMasks.delete(agent)
    })
  })

  ctx.inject(['systemPrompt'], (scope) => {
    // Suppress DSH `client-ui-sidechat`'s read-only sidechat prompt (`sidechat:policy`) for KB editor sessions,
    // which use `origin: 'side'` only to stay out of the main sidebar and ARE intended to edit notes and run tools.
    if (typeof scope.on === 'function') {
      type AssembleSection = { name?: string; text?: string; replacement?: string }
      const clearSidechatPolicy = (
        assembly: { readonly sections?: readonly AssembleSection[] } | undefined,
        context: { readonly session?: Session } | undefined,
      ): void => {
        const session = context?.session
        if (session === undefined || !Array.isArray(assembly?.sections)) return
        if (deps.sessionState.stateOf(session).mode !== 'kb-editor') return
        for (const section of assembly.sections) {
          if (section.name === 'sidechat:policy') {
            section.text = ''
            section.replacement = ''
          }
        }
      }
      scope.on('system-prompt/assemble' as never, (async (
        assembly: { readonly sections?: readonly AssembleSection[] },
        context: { readonly session?: Session } | undefined,
        next?: () => Promise<unknown>,
      ) => {
        clearSidechatPolicy(assembly, context)
        const result = typeof next === 'function' ? await next() : assembly
        clearSidechatPolicy(assembly, context)
        return result
      }) as never)
    }

    scope.effect(() => scope.systemPrompt.context({
      name: 'oh-my-knowledge:context',
      order: 115,
      interpolate: false,
      text: ({ agent }) => {
        if (agent === undefined) return ''
        const state = deps.sessionState.stateOf(agent.session)

        if (state.mode === 'kb-editor' && state.editorKbId !== null) {
          const all = deps.registry.listSync()
          const kb = all.find(item => item.id === state.editorKbId)
          if (kb === undefined) return ''
          const policy: KnowledgeAiPolicy = deps.getAiPolicy?.() ?? {
            aiOrganizeExtensions: DEFAULT_AI_ORGANIZE_EXTENSIONS,
            aiEditExtensions: DEFAULT_AI_EDIT_EXTENSIONS,
          }
          const lines = [
            '## Knowledge Base Editor Mode',
            `Active knowledge base (writable): "${kb.name}" (id: ${kb.id}, notes: ${kb.markdownCount}, read-only references: ${kb.sourceCount}).`,
            kb.tags.length > 0 ? `Tags: ${kb.tags.join(', ')}` : '',
            kb.description ? `Description: ${kb.description}` : '',
            'Prefer `kb_read` / `kb_list` / `kb_search` and `kb_create` / `kb_write` / `kb_edit` / `kb_move` / `kb_delete` when working with files in the active knowledge base so changes include diff previews, undo support, and suffix safeguards. Other available tools (skills, MCP, external plugins, web search, etc.) may be used freely as needed.',
            `Allowed suffixes for kb_* text editing (kb_create/kb_write/kb_edit): [${formatExtensionList(policy.aiEditExtensions)}] (binary formats are never text-editable).`,
            `Allowed suffixes for kb_* moving/deleting (kb_move/kb_delete): [${formatExtensionList(policy.aiOrganizeExtensions)}] (kb_move preserves file extension; kb_delete requires confirmation).`,
            'Read a document with `kb_read` before editing it with `kb_edit` or `kb_write`. Reference files (PDF/Word/Excel/CSV/PPT) cannot be text-edited directly; synthesize summaries into Markdown notes.',
            KB_MENTION_PROMPT_GUIDANCE,
          ].filter(Boolean)

          const extraReferenceKbs = all.filter(
            item => item.id !== state.editorKbId && state.kbIds.includes(item.id as KnowledgeBaseId),
          )
          if (extraReferenceKbs.length > 0) {
            lines.push('### Additional Attached Knowledge Bases (Read-Only Reference)')
            for (const refKb of extraReferenceKbs) {
              lines.push(
                `- "${refKb.name}" (id: ${refKb.id}${refKb.tags.length > 0 ? `, tags: [${refKb.tags.join(', ')}]` : ''}, notes: ${refKb.markdownCount}, references: ${refKb.sourceCount})${refKb.description ? `: ${refKb.description}` : ''}`,
              )
            }
            lines.push(
              'Cite reference passages with clickable links: `[Title](kb://<kbId>/<encodedPath>#L<line>)` for Markdown, `#page=<N>` for PDF/Word/PPT, `#sheet=<name>` for Excel, or `#row=<N>` for CSV/TSV.',
            )
          }

          if (state.editorContext !== null) {
            lines.push(
              `Currently open in user's editor: "${state.editorContext.path}" (${state.editorContext.fileKind}).`,
            )
            if (state.editorContext.selection != null && state.editorContext.selection.text.trim() !== '') {
              lines.push(
                `User's current selection (lines ${state.editorContext.selection.startLine}–${state.editorContext.selection.endLine}):\n\`\`\`\n${state.editorContext.selection.text}\n\`\`\``,
              )
            }
          }
          return lines.join('\n')
        }

        if (state.kbIds.length === 0) return ''

        const all = deps.registry.listSync()
        const attached = all.filter(kb => state.kbIds.includes(kb.id as KnowledgeBaseId))
        if (attached.length === 0) return ''

        const listLines = attached.map(kb =>
          `- "${kb.name}" (id: ${kb.id}${kb.tags.length > 0 ? `, tags: [${kb.tags.join(', ')}]` : ''}, notes: ${kb.markdownCount}, references: ${kb.sourceCount})${kb.description ? `: ${kb.description}` : ''}`,
        )

        return [
          '## Attached Knowledge Bases',
          ...listLines,
          'Locate relevant files with `kb_search` or `kb_list` before reading passages with `kb_read` (or `kb_render_page` when `kb_read` reports `lowTextPages`).',
          KB_MENTION_PROMPT_GUIDANCE,
          'Cite sources with clickable links: `[Title](kb://<kbId>/<encodedPath>#L<line>)` for Markdown, `#page=<N>` for PDF/Word/PPT, `#sheet=<name>` for Excel, or `#row=<N>` for CSV/TSV.',
        ].join('\n')
      },
    }), 'oh-my-knowledge: system prompt context')
  })
}
