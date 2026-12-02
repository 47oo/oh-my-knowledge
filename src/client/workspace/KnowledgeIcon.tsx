import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'

/** Pure reusable Knowledge Base book glyph SVG. */
export function KnowledgeGlyph({ size = 16 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M2.5 3.5C2.5 2.94772 2.94772 2.5 3.5 2.5H6.5C7.32843 2.5 8 3.17157 8 4V13.5C8 12.9477 7.55228 12.5 7 12.5H3.5C2.94772 12.5 2.5 12.0523 2.5 11.5V3.5Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M13.5 3.5C13.5 2.94772 13.0523 2.5 12.5 2.5H9.5C8.67157 2.5 8 3.17157 8 4V13.5C8 12.9477 8.44772 12.5 9 12.5H12.5C13.0523 12.5 13.5 12.0523 13.5 11.5V3.5Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

/**
 * Render the Knowledge Base book glyph in the left sidebar navigation row.
 * @param props - Sidebar icon props supplying the requested icon size.
 * @returns decorative book SVG icon.
 */
export function KnowledgeIcon({ size }: PropsRuntime<'sidebar.panellist'>) {
  return <KnowledgeGlyph size={size} />
}
