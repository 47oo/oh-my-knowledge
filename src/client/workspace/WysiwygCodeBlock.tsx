import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import {
  FenceMathBlock,
  useCodeHighlighter,
  writeClipboard,
  type CodeHighlighter,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { NS } from '../locales.ts'
import { MermaidBlock } from './MermaidBlock.tsx'
import { COMMON_CODE_LANGUAGES, getSpecialFenceKind, type SpecialFenceKind } from './wysiwyg-code-block.ts'
import css from './WysiwygEditor.module.css'

/** One mounted ProseMirror `code_block` NodeView managed via React portals. */
export interface CodeBlockPortalRecord {
  readonly id: number
  readonly bannerHost: HTMLDivElement
  readonly previewHost: HTMLDivElement
  readonly language: string
  readonly code: string
  readonly mode: 'edit' | 'preview'
  readonly onChangeLanguage: (nextLanguage: string) => void
  readonly onToggleMode: (nextMode: 'edit' | 'preview') => void
}

/**
 * Invisible React bridge that subscribes to DSH's shared lazy Shiki highlighter for one language
 * and forwards updated highlighter callbacks back into the ProseMirror decoration plugin.
 */
export function CodeLanguageHighlighter({
  language,
  onUpdate,
}: {
  readonly language: string
  readonly onUpdate: (language: string, highlighter: CodeHighlighter) => void
}) {
  const highlighter = useCodeHighlighter(language)
  useEffect(() => {
    onUpdate(language, highlighter)
  }, [language, highlighter, onUpdate])
  return null
}

async function copyCodeText(text: string): Promise<boolean> {
  if (typeof writeClipboard === 'function') {
    try {
      return await writeClipboard(text)
    } catch (_clipboardErr) {
      // Fall through to navigator.clipboard below.
    }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch (_navClipboardErr) {
      return false
    }
  }
  return false
}

interface CodeBlockBannerProps {
  readonly language: string
  readonly code: string
  readonly specialKind: SpecialFenceKind | null
  readonly mode: 'edit' | 'preview'
  readonly t: TranslateNS<typeof NS>
  readonly onChangeLanguage: (nextLanguage: string) => void
  readonly onToggleMode: (nextMode: 'edit' | 'preview') => void
}

function CodeBlockBanner({
  language,
  code,
  specialKind,
  mode,
  t,
  onChangeLanguage,
  onToggleMode,
}: CodeBlockBannerProps) {
  const [pickerOpen, setPickerOpen] = useState(false)
  const [draft, setDraft] = useState(language)
  const [activeIndex, setActiveIndex] = useState(0)
  const [copied, setCopied] = useState(false)
  const pickerRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (!pickerOpen) setDraft(language)
  }, [language, pickerOpen])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const filteredOptions = useMemo(() => {
    const query = draft.trim().toLowerCase()
    const base = query === ''
      ? COMMON_CODE_LANGUAGES
      : COMMON_CODE_LANGUAGES.filter(lang => lang.includes(query))
    return base
  }, [draft])

  // Index 0 is optional custom entry (when typed value is non-empty and not already in list), followed by matched languages + plain text.
  const menuEntries = useMemo(() => {
    const query = draft.trim().toLowerCase()
    const entries: Array<{ readonly value: string; readonly label: string; readonly isPlain?: boolean }> = []
    if (query !== '' && !filteredOptions.includes(query)) {
      entries.push({ value: query, label: query })
    }
    for (const lang of filteredOptions) {
      entries.push({ value: lang, label: lang })
    }
    if (query === '' || t('mdCodePlainText').toLowerCase().includes(query) || 'plain'.includes(query) || 'text'.includes(query)) {
      entries.push({ value: '', label: t('mdCodePlainText'), isPlain: true })
    }
    return entries
  }, [draft, filteredOptions, t])

  useEffect(() => {
    setActiveIndex(0)
  }, [draft, pickerOpen])

  useEffect(() => {
    if (!pickerOpen) return
    inputRef.current?.focus()
    inputRef.current?.select()

    const onPointerDown = (event: MouseEvent) => {
      const target = event.target
      if (pickerRef.current !== null && target instanceof Node && !pickerRef.current.contains(target)) {
        setPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    return () => document.removeEventListener('mousedown', onPointerDown)
  }, [pickerOpen])

  const commitLanguage = useCallback((next: string) => {
    setPickerOpen(false)
    onChangeLanguage(next.trim())
  }, [onChangeLanguage])

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setDraft(language)
      setPickerOpen(false)
      return
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      if (menuEntries.length > 0) {
        setActiveIndex(prev => (prev + 1) % menuEntries.length)
      }
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      if (menuEntries.length > 0) {
        setActiveIndex(prev => (prev - 1 + menuEntries.length) % menuEntries.length)
      }
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      const picked = menuEntries[activeIndex]
      if (picked !== undefined) {
        commitLanguage(picked.value)
      } else {
        commitLanguage(draft)
      }
    }
  }

  const handleCopy = useCallback(() => {
    if (copied) return
    void copyCodeText(code).then((ok) => {
      if (!ok) return
      setCopied(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        setCopied(false)
        copyTimerRef.current = null
      }, 1200)
    })
  }, [code, copied])

  return (
    <div className={css.codeBanner} data-code-block-banner="">
      <div ref={pickerRef} className={css.langPicker}>
        {pickerOpen ? (
          <>
            <input
              ref={inputRef}
              type="text"
              className={css.langInput}
              value={draft}
              aria-label={t('mdCodeLanguageLabel')}
              placeholder={t('mdCodeLanguagePlaceholder')}
              onChange={event => setDraft(event.target.value)}
              onKeyDown={handleKeyDown}
            />
            {menuEntries.length > 0 && (
              <div className={css.langMenu} role="listbox" aria-label={t('mdCodeLanguageLabel')}>
                {menuEntries.map((entry, idx) => (
                  <button
                    key={entry.isPlain ? '__plain__' : entry.value}
                    type="button"
                    role="option"
                    aria-selected={idx === activeIndex}
                    className={`${css.langOption}${idx === activeIndex ? ` ${css.langOptionActive}` : ''}${entry.isPlain ? ` ${css.langOptionMuted}` : ''}`}
                    onMouseDown={(event) => {
                      event.preventDefault()
                      commitLanguage(entry.value)
                    }}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>
            )}
          </>
        ) : (
          <button
            type="button"
            className={`${css.langButton}${language === '' ? ` ${css.langButtonEmpty}` : ''}`}
            title={t('mdCodeLanguageLabel')}
            aria-label={t('mdCodeLanguageLabel')}
            onClick={() => {
              setDraft(language)
              setPickerOpen(true)
            }}
          >
            <span>{language !== '' ? language : t('mdCodePlainText')}</span>
            <span className={css.langCaret} aria-hidden="true">▾</span>
          </button>
        )}
      </div>

      <div className={css.bannerActions}>
        {specialKind !== null && (
          <button
            type="button"
            className={css.bannerActionBtn}
            onClick={() => onToggleMode(mode === 'preview' ? 'edit' : 'preview')}
          >
            {mode === 'preview' ? t('mdCodeEditSource') : t('mdCodePreview')}
          </button>
        )}
        <button type="button" className={css.bannerActionBtn} onClick={handleCopy}>
          {copied ? t('mdCopied') : t('mdCopy')}
        </button>
      </div>
    </div>
  )
}

interface CodeBlockPreviewProps {
  readonly specialKind: SpecialFenceKind
  readonly code: string
  readonly colorScheme: 'light' | 'dark'
  readonly t: TranslateNS<typeof NS>
  readonly onEnterEdit: () => void
}

function CodeBlockPreview({
  specialKind,
  code,
  colorScheme,
  t,
  onEnterEdit,
}: CodeBlockPreviewProps) {
  const formatMermaidError = useCallback((message: string) => t('mermaidError', { message }), [t])
  const trimmed = code.trim()

  return (
    <div
      className={css.codePreview}
      title={t('mdCodeDoubleClickToEdit')}
      onDoubleClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onEnterEdit()
      }}
    >
      {trimmed === '' ? (
        <button type="button" className={css.codePreviewEmpty} onClick={onEnterEdit}>
          {t('mdCodeEditSource')}
        </button>
      ) : specialKind === 'mermaid' ? (
        <MermaidBlock code={code} colorScheme={colorScheme} formatError={formatMermaidError} />
      ) : (
        <FenceMathBlock code={code} />
      )}
    </div>
  )
}

/**
 * Renders React portals for every mounted ProseMirror `code_block` NodeView
 * (banner header + optional Mermaid/KaTeX visual preview).
 */
export function WysiwygCodeBlockPortals({
  records,
  colorScheme,
  t,
}: {
  readonly records: readonly CodeBlockPortalRecord[]
  readonly colorScheme: 'light' | 'dark'
  readonly t: TranslateNS<typeof NS>
}) {
  return (
    <>
      {records.map((record) => {
        const specialKind = getSpecialFenceKind(record.language)
        return (
          <span key={record.id} style={{ display: 'contents' }}>
            {createPortal(
              <CodeBlockBanner
                language={record.language}
                code={record.code}
                specialKind={specialKind}
                mode={record.mode}
                t={t}
                onChangeLanguage={record.onChangeLanguage}
                onToggleMode={record.onToggleMode}
              />,
              record.bannerHost,
            )}
            {specialKind !== null && record.mode === 'preview' && createPortal(
              <CodeBlockPreview
                specialKind={specialKind}
                code={record.code}
                colorScheme={colorScheme}
                t={t}
                onEnterEdit={() => record.onToggleMode('edit')}
              />,
              record.previewHost,
            )}
          </span>
        )
      })}
    </>
  )
}
