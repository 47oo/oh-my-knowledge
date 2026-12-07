import { useEffect, useId, useState } from 'react'
import css from './MarkdownPreview.module.css'

interface MermaidBlockProps {
  readonly code: string
  readonly colorScheme: 'light' | 'dark'
  readonly formatError: (message: string) => string
}

/**
 * Lazy-loaded Mermaid diagram renderer synced with DSH `useTheme().active.colorScheme`.
 * Falls back gracefully to showing the localized syntax diagnostic and original diagram source.
 */
export function MermaidBlock({ code, colorScheme, formatError }: MermaidBlockProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const render = async () => {
      try {
        const mod = await import('mermaid')
        const mermaid = mod.default
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: colorScheme === 'dark' ? 'dark' : 'default',
        })
        const { svg: rendered } = await mermaid.render(`omk-mmd-${reactId}-${Date.now()}`, code)
        if (!cancelled) {
          setSvg(rendered)
          setError(null)
        }
      } catch (err: unknown) {
        if (!cancelled) {
          setSvg(null)
          setError(err instanceof Error ? err.message : String(err))
        }
      }
    }
    void render()
    return () => {
      cancelled = true
    }
  }, [code, colorScheme, reactId])

  if (error !== null) {
    return (
      <div className={css.mermaidErrorCard}>
        <div className={css.mermaidErrorMsg}>{formatError(error)}</div>
        <pre className={css.mermaidSource}>{code}</pre>
      </div>
    )
  }

  if (svg === null) {
    return <pre className={css.mermaidPending}>{code}</pre>
  }

  return (
    <div
      className={css.mermaidCanvas}
      // Rendered by mermaid with securityLevel: 'strict'.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
