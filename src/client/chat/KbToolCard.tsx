import { useEffect, useMemo, useState } from 'react'
import { DiffBlock, type DiffBlockLabels, type DiffHunk } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { classifyFileKind } from '../../shared/path.ts'
import type { KbEditMeta } from '../../shared/projection.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'
import { KbClientError, type KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import css from './KbToolCard.module.css'

export interface KbToolCardInjected {
  readonly api: KnowledgeClientApi
  readonly openKbTarget: (kbId: KnowledgeBaseId, path: DocPath) => void
}

type KbToolCardProps =
  ToolCallViewProps
  & PropsLocale<typeof NS>
  & InjectFace<KbToolCardInjected>

function extractKbEditMeta(meta: unknown): KbEditMeta | null {
  if (typeof meta !== 'object' || meta === null || !('kbEdit' in meta)) return null
  const candidate = (meta as { kbEdit?: unknown }).kbEdit
  if (typeof candidate !== 'object' || candidate === null) return null
  const rec = candidate as Record<string, unknown>
  if (
    typeof rec.editId !== 'string'
    || typeof rec.kbId !== 'string'
    || typeof rec.op !== 'string'
    || typeof rec.path !== 'string'
    || typeof rec.beforeContent !== 'string'
    || typeof rec.afterContent !== 'string'
  ) {
    return null
  }
  return candidate as KbEditMeta
}

function extractTargetPathFromArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return ''
  const rec = args as Record<string, unknown>
  if (typeof rec.path === 'string') return rec.path
  if (typeof rec.toPath === 'string') return rec.toPath
  if (typeof rec.fromPath === 'string') return rec.fromPath
  return ''
}

function flattenResultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map(part => (typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string' ? part.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * Custom DSH Tool View (`tool.call.toolview`) for `kb_edit`, `kb_write`, `kb_create`, `kb_move`, and `kb_delete`.
 * Displays a structured `DiffBlock` and a one-click "Revert change" control backed by Host `KbUndoLog`.
 */
export function KbToolCard(props: KbToolCardProps) {
  const { phase, toolName, t, api, openKbTarget } = props
  const [reverting, setReverting] = useState(false)
  const [reverted, setReverted] = useState(false)
  const [revertError, setRevertError] = useState<string | null>(null)
  const [needsForce, setNeedsForce] = useState(false)

  const diffLabels = useMemo<DiffBlockLabels>(() => ({
    codeLabel: t('kbEditCodeLabel'),
    wrapLabel: t('kbEditWrap'),
    unwrapLabel: t('kbEditUnwrap'),
    copy: t('kbEditCopy'),
    copied: t('kbEditCopied'),
    collapseAria: t('kbEditCollapse'),
    expandAria: (hidden: number) => t('kbEditExpand', { count: hidden }),
    collapse: t('kbEditCollapse'),
    expand: (hidden: number) => t('kbEditExpand', { count: hidden }),
  }), [t])

  const editMeta = phase === 'result' && !props.block.isError ? extractKbEditMeta(props.block.meta) : null
  const editId = editMeta?.editId

  // Restore persisted revert state across virtual-list remounts and page reloads.
  useEffect(() => {
    if (editId === undefined) return
    const controller = new AbortController()
    void api.getEditStatus(editId, controller.signal).then(
      (status) => {
        if (!controller.signal.aborted && status.reverted) {
          setReverted(true)
        }
      },
      () => undefined,
    )
    return () => controller.abort()
  }, [api, editId])

  if (phase === 'preparing' || phase === 'start') {
    const pendingPath = phase === 'start' ? extractTargetPathFromArgs(props.block.args) : ''
    return (
      <div className={css.card}>
        <div className={css.header}>
          <div className={css.titleRow}>
            <span className={css.opBadge}>{toolName.replace(/^kb_/, '')}</span>
            {pendingPath !== '' && <span className={css.path}>{pendingPath}</span>}
          </div>
          <span className={css.statusText}>{t('kbEditRunning')}</span>
        </div>
      </div>
    )
  }

  const { block } = props
  if (block.isError) {
    const errMsg = flattenResultText(block.content) || t('kbEditError')
    return (
      <div className={css.card}>
        <div className={css.header}>
          <div className={css.titleRow}>
            <span className={`${css.opBadge} ${css.opDelete}`}>{toolName.replace(/^kb_/, '')}</span>
            <span className={css.statusText}>{t('kbEditError')}</span>
          </div>
        </div>
        <div className={css.errorBox} role="alert">{errMsg}</div>
      </div>
    )
  }

  if (editMeta === null) {
    return (
      <div className={css.card}>
        <div className={css.header}>
          <span className={css.opBadge}>{toolName.replace(/^kb_/, '')}</span>
        </div>
        <div className={css.statusText}>{flattenResultText(block.content)}</div>
      </div>
    )
  }

  const handleRevert = async (force: boolean) => {
    if (reverting || reverted) return
    setReverting(true)
    setRevertError(null)
    try {
      await api.revertEdit(editMeta.editId, force)
      setReverted(true)
      setNeedsForce(false)
    } catch (error: unknown) {
      if (error instanceof KbClientError && error.code === 'edit/revert-conflict') {
        setNeedsForce(true)
        setRevertError(t('kbEditRevertError', { message: error.message }))
      } else {
        setRevertError(t('kbEditRevertError', { message: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      setReverting(false)
    }
  }

  const diffs: DiffHunk[] = editMeta.op === 'move'
    ? []
    : [{
      path: editMeta.path,
      oldText: editMeta.op === 'create' ? null : editMeta.beforeContent,
      newText: editMeta.op === 'delete' ? '' : editMeta.afterContent,
    }]

  const displayPath = editMeta.op === 'move' && editMeta.fromPath !== undefined
    ? `${editMeta.fromPath} → ${editMeta.path}`
    : editMeta.path

  return (
    <div className={css.card}>
      <div className={css.header}>
        <div className={css.titleRow}>
          <span className={editMeta.op === 'delete' ? `${css.opBadge} ${css.opDelete}` : css.opBadge}>
            {editMeta.op}
          </span>
          <span className={css.path} title={displayPath}>{displayPath}</span>
        </div>
        <div className={css.actions}>
          {editMeta.op !== 'delete' && classifyFileKind(editMeta.path) !== undefined && (
            <button
              type="button"
              className={css.actionBtn}
              onClick={() => openKbTarget(editMeta.kbId, editMeta.path)}
            >
              {t('kbEditOpenDoc')}
            </button>
          )}
          {reverted
            ? <span className={css.revertedTag}>{t('kbEditReverted')}</span>
            : (
              <button
                type="button"
                className={`${css.actionBtn} ${css.revertBtn}`}
                disabled={reverting}
                onClick={() => void handleRevert(false)}
              >
                {t('kbEditRevert')}
              </button>
            )}
        </div>
      </div>

      {diffs.length > 0 && <DiffBlock diffs={diffs} labels={diffLabels} />}

      {revertError !== null && (
        <div className={css.errorBox} role="alert">
          <span>{revertError}</span>
          {needsForce && !reverted && (
            <button
              type="button"
              className={`${css.actionBtn} ${css.revertBtn}`}
              disabled={reverting}
              onClick={() => void handleRevert(true)}
            >
              {t('kbEditForceRevert')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
