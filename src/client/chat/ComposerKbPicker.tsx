import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MenuSurface } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-conversation/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { KB_PROJECTION_KEY } from '../../shared/projection.ts'
import type { KnowledgeBaseId, KnowledgeBaseSummary } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import { KnowledgeGlyph } from '../workspace/KnowledgeIcon.tsx'
import css from './ComposerKbPicker.module.css'

export interface ChatKbInjected {
  readonly api: KnowledgeClientApi
  readonly openKnowledgePanel: (kbId?: KnowledgeBaseId) => void
  readonly refreshSessionProjections?: (sessionId: SessionId) => Promise<void>
  readonly onSessionBindingsChanged?: (sessionId: SessionId, kbIds: readonly KnowledgeBaseId[]) => void
}

type ComposerKbPickerProps =
  PropsRuntime<'conversation.input.left'>
  & PropsLocale<typeof NS>
  & InjectFace<ChatKbInjected>

const POPOVER_WIDTH = 280
const POPOVER_MAX_HEIGHT = 340
const VIEWPORT_MARGIN = 8

/**
 * Multi-KB selector button rendered in Main Chat's `conversation.input.left` composer toolbar.
 * Portals its popover to `document.body` to avoid ancestor clipping and flips vertically when space above is tight.
 */
export function ComposerKbPicker({
  sessionId,
  useProjection,
  t,
  api,
  openKnowledgePanel,
  refreshSessionProjections,
  onSessionBindingsChanged,
}: ComposerKbPickerProps) {
  const projection = useProjection(KB_PROJECTION_KEY)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<KnowledgeBaseSummary[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [errorText, setErrorText] = useState<string | null>(null)
  const [optimisticIds, setOptimisticIds] = useState<KnowledgeBaseId[] | null>(null)
  const [popoverStyle, setPopoverStyle] = useState<{
    left?: number
    top?: number
    bottom?: number
    maxHeight?: number
  }>({})
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    setOptimisticIds(null)
  }, [sessionId, projection?.kbIds])

  const refresh = useCallback(async () => {
    setLoading(true)
    setErrorText(null)
    try {
      const list = await api.listKnowledgeBases()
      setItems(list)
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    if (!open) return
    void refresh()
  }, [open, refresh])

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current
    if (btn === null || typeof window === 'undefined') return
    const rect = btn.getBoundingClientRect()
    const left = Math.min(
      Math.max(VIEWPORT_MARGIN, rect.left),
      Math.max(VIEWPORT_MARGIN, window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN),
    )
    const spaceAbove = rect.top - VIEWPORT_MARGIN
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN
    if (spaceAbove >= 220 || spaceAbove >= spaceBelow) {
      setPopoverStyle({
        left,
        bottom: window.innerHeight - rect.top + 6,
        maxHeight: Math.min(POPOVER_MAX_HEIGHT, Math.max(160, spaceAbove - 6)),
      })
    } else {
      setPopoverStyle({
        left,
        top: rect.bottom + 6,
        maxHeight: Math.min(POPOVER_MAX_HEIGHT, Math.max(160, spaceBelow - 6)),
      })
    }
  }, [])

  useEffect(() => {
    if (!open) return
    updatePosition()
    window.addEventListener('resize', updatePosition)
    window.addEventListener('scroll', updatePosition, true)
    return () => {
      window.removeEventListener('resize', updatePosition)
      window.removeEventListener('scroll', updatePosition, true)
    }
  }, [open, updatePosition])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null
      if (target === null) return
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const isEditorMode = projection?.mode === 'kb-editor'
  const editorKbId = (isEditorMode ? projection?.editorKbId : null) as KnowledgeBaseId | null
  const rawAttachedIds = (optimisticIds ?? (projection?.kbIds ?? [])) as KnowledgeBaseId[]
  const attachedIds = editorKbId !== null
    ? [editorKbId, ...rawAttachedIds.filter(id => id !== editorKbId)]
    : rawAttachedIds
  const attachedSet = new Set(attachedIds)

  const toggleKb = async (kbId: KnowledgeBaseId) => {
    if (busy || kbId === editorKbId) return
    setBusy(true)
    setErrorText(null)
    const toggled = attachedSet.has(kbId)
      ? attachedIds.filter(id => id !== kbId)
      : [...attachedIds, kbId]
    const next = editorKbId !== null
      ? [editorKbId, ...toggled.filter(id => id !== editorKbId)]
      : toggled
    try {
      const updated = await api.setSessionBindings(sessionId, next)
      const nextIds = updated.kbIds as KnowledgeBaseId[]
      setOptimisticIds(nextIds)
      onSessionBindingsChanged?.(sessionId, nextIds)
      await refreshSessionProjections?.(sessionId)
    } catch (error: unknown) {
      setErrorText(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const extraRefCount = editorKbId !== null ? attachedIds.filter(id => id !== editorKbId).length : attachedIds.length
  const label = isEditorMode
    ? (extraRefCount > 0 ? t('chatKbAttachedCount', { count: attachedIds.length }) : t('chatKbButton'))
    : (attachedIds.length > 0 ? t('chatKbAttachedCount', { count: attachedIds.length }) : t('chatKbButton'))

  return (
    <div className={css.wrapper}>
      <button
        ref={triggerRef}
        type="button"
        className={extraRefCount > 0 ? `${css.trigger} ${css.triggerActive}` : css.trigger}
        aria-expanded={open}
        aria-haspopup="dialog"
        title={isEditorMode ? t('chatKbEditorPickerTitle') : t('chatKbPickerTitle')}
        onClick={() => setOpen(prev => !prev)}
      >
        <KnowledgeGlyph size={14} />
        <span>{label}</span>
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <MenuSurface
          ref={popoverRef}
          className={css.popover}
          style={popoverStyle}
          role="dialog"
          aria-label={isEditorMode ? t('chatKbEditorPickerTitle') : t('chatKbPickerTitle')}
        >
          <div className={css.header}>{isEditorMode ? t('chatKbEditorPickerTitle') : t('chatKbPickerTitle')}</div>
          <div className={css.list}>
            {loading && items.length === 0 && (
              <div className={css.empty}>{t('statusChecking')}</div>
            )}
            {errorText !== null && (
              <div className={css.empty} role="alert">{errorText}</div>
            )}
            {!loading && errorText === null && items.length === 0 && (
              <div className={css.empty}>{t('chatKbPickerEmpty')}</div>
            )}
            {items.map((kb) => {
              const isPinnedEditor = kb.id === editorKbId
              const checked = isPinnedEditor || attachedSet.has(kb.id)
              const inventory = t('kbInventoryMeta', { notes: kb.markdownCount, files: kb.sourceCount })
              const tooltip = [
                kb.name,
                kb.tags.length > 0 ? kb.tags.map(tag => `#${tag}`).join(' ') : '',
                kb.description,
                kb.rootPath,
              ].filter(Boolean).join('\n')
              return (
                <button
                  key={kb.id}
                  type="button"
                  className={isPinnedEditor ? `${css.item} ${css.itemPinned}` : css.item}
                  title={tooltip}
                  disabled={busy || isPinnedEditor || !kb.available}
                  onClick={() => void toggleKb(kb.id)}
                >
                  <input
                    type="checkbox"
                    className={css.checkbox}
                    checked={checked}
                    readOnly
                    tabIndex={-1}
                  />
                  <span className={css.itemBody}>
                    <span className={css.itemTitleRow}>
                      <span className={css.itemName}>{kb.name}</span>
                      {isPinnedEditor && (
                        <span className={css.itemPinnedBadge}>{t('chatKbCurrentEditorBadge')}</span>
                      )}
                      {kb.tags.length > 0 && (
                        <span className={css.itemTags}>
                          {kb.tags.slice(0, 3).map(tag => (
                            <span key={tag} className={css.itemTag}>{tag}</span>
                          ))}
                          {kb.tags.length > 3 && (
                            <span className={css.itemTagMore}>+{kb.tags.length - 3}</span>
                          )}
                        </span>
                      )}
                    </span>
                    <span className={css.itemMeta}>
                      {kb.available
                        ? `${inventory}${kb.description ? ` · ${kb.description}` : ''}`
                        : t('kbUnavailable')}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
          <div className={css.footer}>
            <button
              type="button"
              className={css.manageBtn}
              onClick={() => {
                setOpen(false)
                openKnowledgePanel()
              }}
            >
              {t('chatKbManage')}
            </button>
          </div>
        </MenuSurface>,
        document.body,
      )}
    </div>
  )
}
