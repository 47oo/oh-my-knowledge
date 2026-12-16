import type { ReactNode } from 'react'
import type { UserTextNodeProps, UserTextRule } from '@deepseek-ai/dsh-client-ui-conversation/client'
import * as primitives from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace } from '@deepseek-ai/dsh-client-ui-slots/client'
import { nextKbMention, type KbMentionKind } from '../../shared/mention.ts'
import type { DocPath, KnowledgeBaseId } from '../../shared/types.ts'

/** Resolved data attached to one sent Knowledge Base mention node in user text. */
export interface KbUserTextMentionData {
  readonly kbId: KnowledgeBaseId
  readonly path: DocPath
  readonly kind: KbMentionKind
  readonly label: string
}

declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface UserTextDataMap {
    'oh-my-knowledge': KbUserTextMentionData
  }
}

/** Navigation callbacks injected into {@link KbMentionChip}. */
export interface KbMentionChipInjected {
  readonly openFile: (kbId: KnowledgeBaseId, path: DocPath) => void
  readonly openFolder: (kbId: KnowledgeBaseId, path: DocPath) => void
}

/**
 * UserText rule folding canonical `@[name](kb://<kbId>/<path>)` mentions into interactive chips.
 * Runs at `order: 20` (before `ui-reference`'s `@path` file rule at `order: 30`) so `kb://` mentions
 * are never misread as workspace paths.
 */
export const kbMentionUserTextRule: UserTextRule<'oh-my-knowledge'> = {
  id: 'oh-my-knowledge',
  order: 20,
  match(text, from) {
    const match = nextKbMention(text, from)
    if (match === undefined) return undefined
    return {
      id: 'oh-my-knowledge',
      start: match.start,
      end: match.end,
      data: {
        kbId: match.kbId,
        path: match.path,
        kind: match.kind,
        label: match.label,
      },
    }
  },
}

type KbMentionChipProps = UserTextNodeProps<'oh-my-knowledge'> & InjectFace<KbMentionChipInjected>

/**
 * Render a sent Knowledge Base file or folder mention as an inline chip.
 * Clicking an interactive file chip opens the document in the Knowledge Base panel;
 * clicking an interactive folder chip opens the panel and expands that directory.
 * @param props - matched mention node, original wire text, interactivity flag, and navigation callbacks.
 * @returns inline reference chip element.
 */
export function KbMentionChip({ node, raw, interactive, openFile, openFolder }: KbMentionChipProps): ReactNode {
  const { kbId, path, kind, label } = node.data
  const onActivate = interactive
    ? () => {
      if (kind === 'folder') {
        openFolder(kbId, path)
      } else {
        openFile(kbId, path)
      }
    }
    : undefined

  // Guard against DSH <=0.2.2 primitives bundles that did not yet ship ReferenceChip.
  const Chip = (primitives as { ReferenceChip?: typeof primitives.ReferenceChip }).ReferenceChip
  if (Chip !== undefined) {
    return (
      <Chip
        appearance={kind}
        label={label}
        title={raw}
        {...(onActivate !== undefined ? { onActivate } : {})}
      />
    )
  }

  if (onActivate !== undefined) {
    return (
      <button type="button" title={raw} onClick={onActivate}>
        {label}
      </button>
    )
  }
  return <span title={raw}>{label}</span>
}
