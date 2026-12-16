import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from '../locales.ts'
import { RefreshGlyph } from './KnowledgeIcon.tsx'

/** Props for {@link DocumentRefreshButton}. */
export interface DocumentRefreshButtonProps {
  readonly refreshing: boolean
  readonly t: TranslateNS<typeof NS>
  readonly onClick: () => void
}

/**
 * Shared topbar refresh button for Markdown and reference-document panes.
 * @param props - refreshing state, locale translator, and click handler.
 * @returns icon button displaying a spinning circular arrow while busy.
 */
export function DocumentRefreshButton({ refreshing, t, onClick }: DocumentRefreshButtonProps) {
  const label = refreshing ? t('refreshing') : t('refreshDoc')
  return (
    <Button
      variant="ghost"
      disabled={refreshing}
      onClick={onClick}
      title={label}
      aria-label={label}
      data-omk-refresh-doc=""
    >
      <RefreshGlyph size={14} spinning={refreshing} />
    </Button>
  )
}
