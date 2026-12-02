import { useEffect, useId, useState } from 'react'

interface MermaidBlockProps {
  readonly code: string
  readonly formatError: (message: string) => string
}

/**
 * Lazy-loaded Mermaid diagram renderer synced with DSH dark/light theme.
 * Falls back gracefully to showing the localized syntax diagnostic and original diagram source.
 */
export function MermaidBlock({ code, formatError }: MermaidBlockProps) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '')
  const [svg, setSvg] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    const render = async () => {
      try {
        const mod = await import('mermaid')
        const mermaid = mod.default
        const isDark = typeof document !== 'undefined' && document.body.hasAttribute('data-ds-dark-theme')
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDark ? 'dark' : 'default',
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
  }, [code, reactId])

  if (error !== null) {
    return (
      <div style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l2, #ccc)', fontSize: 12 }}>
        <div style={{ color: 'var(--dsw-alias-error-text, #dc2626)', marginBottom: 6 }}>{formatError(error)}</div>
        <pre style={{ margin: 0, overflow: 'auto' }}>{code}</pre>
      </div>
    )
  }

  if (svg === null) {
    return <pre style={{ margin: 0, fontSize: 12, opacity: 0.7 }}>{code}</pre>
  }

  return (
    <div
      style={{ overflow: 'auto', padding: '8px 0' }}
      // Rendered by mermaid with securityLevel: 'strict'.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  )
}
