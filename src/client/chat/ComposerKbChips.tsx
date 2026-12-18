import { useEffect, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import { KB_PROJECTION_KEY } from '../../shared/projection.ts'
import type { KnowledgeBaseId, KnowledgeBaseSummary } from '../../shared/types.ts'
import type { NS } from '../locales.ts'
import { KnowledgeGlyph } from '../workspace/KnowledgeIcon.tsx'
import type { ChatKbInjected } from './ComposerKbPicker.tsx'
import css from './ComposerKbChips.module.css'

type ComposerKbChipsProps =
  PropsRuntime<'conversation.input.dock'>
  & PropsLocale<typeof NS>
  & InjectFace<ChatKbInjected>

/**
 * Removable attached-KB chips docked above the composer.
 * In KB-editor sessions, renders chips for additional read-only reference KBs (excluding the active writable KB).
 */
export function ComposerKbChips({
  sessionId,
  useProjection,
  t,
  api,
  openKnowledgePanel,
  refreshSessionProjections,
  onSessionBindingsChanged,
}: ComposerKbChipsProps) {
  const projection = useProjection(KB_PROJECTION_KEY)
  const [byId, setById] = useState<Record<string, KnowledgeBaseSummary>>({})
  const [detaching, setDetaching] = useState(false)
  const detachingRef = useRef(false)

  const editorKbId = projection?.mode === 'kb-editor' ? (projection.editorKbId as KnowledgeBaseId | null) : null
  const attachedIds = (
    editorKbId !== null
      ? (projection?.kbIds ?? []).filter(id => id !== editorKbId)
      : (projection?.kbIds ?? [])
  ) as KnowledgeBaseId[]
  const attachedKey = attachedIds.join(',')

  useEffect(() => {
    if (attachedKey === '') return
    let cancelled = false
    void api.listKnowledgeBases().then(
      (list) => {
        if (cancelled) return
        const next: Record<string, KnowledgeBaseSummary> = {}
        for (const item of list) next[item.id] = item
        setById(next)
      },
      () => undefined,
    )
    return () => {
      cancelled = true
    }
  }, [api, attachedKey])

  if (attachedIds.length === 0) return null

  const detach = (kbId: KnowledgeBaseId) => {
    if (detachingRef.current) return
    detachingRef.current = true
    setDetaching(true)
    const remaining = attachedIds.filter(id => id !== kbId)
    const next = editorKbId !== null ? [editorKbId, ...remaining] : remaining
    void api.setSessionBindings(sessionId, next)
      .then((updated) => {
        onSessionBindingsChanged?.(sessionId, updated.kbIds as KnowledgeBaseId[])
        return refreshSessionProjections?.(sessionId)
      })
      .catch(() => undefined)
      .finally(() => {
        detachingRef.current = false
        setDetaching(false)
      })
  }

  return (
    <div className={css.bar} role="list" aria-label={t('chatKbButton')}>
      {attachedIds.map((kbId) => {
        const kb = byId[kbId]
        const name = kb?.name ?? kbId
        const tooltip = kb === undefined
          ? name
          : [
            kb.name,
            kb.tags.length > 0 ? kb.tags.map(tag => `#${tag}`).join(' ') : '',
            kb.rootPath,
          ].filter(Boolean).join('\n')
        return (
          <span key={kbId} className={css.chip} role="listitem">
            <button
              type="button"
              className={css.chipOpen}
              onClick={() => openKnowledgePanel(kbId)}
              title={tooltip}
            >
              <KnowledgeGlyph size={12} />
              <span className={css.chipLabel}>{name}</span>
            </button>
            <button
              type="button"
              className={css.chipRemove}
              disabled={detaching}
              aria-label={t('chatKbRemoveTooltip', { name })}
              title={t('chatKbRemoveTooltip', { name })}
              onClick={() => detach(kbId)}
            >
              ×
            </button>
          </span>
        )
      })}
    </div>
  )
}
