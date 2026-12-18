import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Input } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  COMMON_EDIT_EXTENSION_PRESETS,
  COMMON_ORGANIZE_EXTENSION_PRESETS,
  ExtensionValidationError,
  parseExtensionList,
} from '../../shared/extension-policy.ts'
import type { PluginSettingsSnapshot } from '../../shared/protocol.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import { PluginUpdateCard } from './PluginUpdateModal.tsx'
import css from './PluginConfigPanel.module.css'

/** Slot contract matching `@deepseek-ai/dsh-client-ui-plugin-manager`'s `plugins.bundle.config` slot. */
declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotMap {
    'plugins.bundle.config': {
      kind: 'keyed'
      scope: 'root'
      owner: { readonly view: 'summary' | 'page' }
    }
  }
}

export interface PluginConfigPanelInjected {
  readonly api: KnowledgeClientApi
}

type PluginConfigPanelProps =
  PropsRuntime<'plugins.bundle.config'>
  & InjectFace<PluginConfigPanelInjected>
  & PropsLocale<typeof NS>

function safeParseSet(raw: string): ReadonlySet<string> {
  try {
    return new Set(parseExtensionList(raw))
  } catch (_partialInput) {
    return new Set(
      raw
        .split(/[\s,;，；]+/u)
        .map(tok => tok.trim().toLowerCase())
        .filter(Boolean)
        .map(tok => (tok === '*' || tok === '.*' ? '*' : tok.startsWith('.') ? tok : `.${tok}`)),
    )
  }
}

function toggleExtensionInDraft(raw: string, ext: string): string {
  const tokens = raw
    .split(/[\s,;，；]+/u)
    .map(tok => tok.trim())
    .filter(Boolean)
  const normalized: string[] = []
  const seen = new Set<string>()
  for (const tok of tokens) {
    const lower = tok.toLowerCase()
    const key = lower === '*' || lower === '.*' ? '*' : lower.startsWith('*.') ? lower.slice(1) : lower.startsWith('.') ? lower : `.${lower}`
    if (!seen.has(key)) {
      seen.add(key)
      normalized.push(key)
    }
  }
  const next = seen.has(ext)
    ? normalized.filter(item => item !== ext)
    : [...normalized, ext]
  return next.join(', ')
}

/**
 * Plugin configuration panel mounted on DSH's `plugins.bundle.config` slot for `oh-my-knowledge`.
 * Allows users to customize allowed file suffixes for AI move/delete and text-editing operations live.
 */
export function PluginConfigPanel({ api, t }: PluginConfigPanelProps) {
  const [snapshot, setSnapshot] = useState<PluginSettingsSnapshot | null>(null)
  const [organizeDraft, setOrganizeDraft] = useState('')
  const [editDraft, setEditDraft] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [savedNotice, setSavedNotice] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const applySnapshot = useCallback((next: PluginSettingsSnapshot) => {
    setSnapshot(next)
    setOrganizeDraft(next.aiOrganizeExtensions.join(', '))
    setEditDraft(next.aiEditExtensions.join(', '))
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setErrorMessage(null)
    void api.getSettings(controller.signal).then(
      (res) => {
        if (!controller.signal.aborted) {
          applySnapshot(res)
          setLoading(false)
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) {
          setErrorMessage(t('settingsLoadError', { message: error instanceof Error ? error.message : String(error) }))
          setLoading(false)
        }
      },
    )
    return () => controller.abort()
  }, [api, applySnapshot, t])

  const activeOrganizeSet = useMemo(() => safeParseSet(organizeDraft), [organizeDraft])
  const activeEditSet = useMemo(() => safeParseSet(editDraft), [editDraft])

  const validationError = useMemo(() => {
    try {
      parseExtensionList(organizeDraft)
      parseExtensionList(editDraft, { rejectBinary: true })
      return null
    } catch (error: unknown) {
      if (error instanceof ExtensionValidationError) {
        return error.kind === 'binary-not-editable'
          ? t('settingsErrorBinaryNotEditable', { ext: error.token })
          : t('settingsErrorInvalidExtension', { token: error.token })
      }
      return error instanceof Error ? error.message : String(error)
    }
  }, [organizeDraft, editDraft, t])

  const isDirty = useMemo(() => {
    if (snapshot === null) return false
    try {
      const nextOrg = parseExtensionList(organizeDraft)
      const nextEdit = parseExtensionList(editDraft, { rejectBinary: true })
      return (
        nextOrg.join(',') !== snapshot.aiOrganizeExtensions.join(',')
        || nextEdit.join(',') !== snapshot.aiEditExtensions.join(',')
      )
    } catch (_invalidDraft) {
      return true
    }
  }, [snapshot, organizeDraft, editDraft])

  const handleSave = async () => {
    if (saving || validationError !== null) return
    setSaving(true)
    setSavedNotice(false)
    setErrorMessage(null)
    try {
      const updated = await api.updateSettings({
        aiOrganizeExtensions: organizeDraft,
        aiEditExtensions: editDraft,
      })
      applySnapshot(updated)
      setSavedNotice(true)
    } catch (error: unknown) {
      setErrorMessage(t('settingsSaveError', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSaving(false)
    }
  }

  const handleReset = async () => {
    if (saving) return
    setSaving(true)
    setSavedNotice(false)
    setErrorMessage(null)
    try {
      const reset = await api.resetSettings()
      applySnapshot(reset)
      setSavedNotice(true)
    } catch (error: unknown) {
      setErrorMessage(t('settingsSaveError', { message: error instanceof Error ? error.message : String(error) }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={css.stack} data-omk-plugin-config="">
      <PluginUpdateCard api={api} t={t} />
      <div className={css.card}>
        <div className={css.header}>
          <h4 className={css.title}>{t('settingsTitle')}</h4>
          <p className={css.subtitle}>{t('settingsSubtitle')}</p>
        </div>

      {loading ? (
        <p className={css.loading} role="status">{t('settingsLoading')}</p>
      ) : (
        <>
          <div className={css.field}>
            <label className={css.label} htmlFor="omk-organize-ext">{t('settingsOrganizeLabel')}</label>
            <Input
              id="omk-organize-ext"
              value={organizeDraft}
              placeholder={t('settingsOrganizePlaceholder')}
              onChange={(event) => {
                setOrganizeDraft(event.target.value)
                setSavedNotice(false)
                setErrorMessage(null)
              }}
            />
            <div className={css.chipsRow}>
              <span className={css.chipsLabel}>{t('settingsQuickToggle')}</span>
              {COMMON_ORGANIZE_EXTENSION_PRESETS.map((ext) => {
                const active = activeOrganizeSet.has(ext)
                return (
                  <button
                    key={ext}
                    type="button"
                    aria-pressed={active}
                    className={active ? `${css.chip} ${css.chipActive}` : css.chip}
                    onClick={() => {
                      setOrganizeDraft(prev => toggleExtensionInDraft(prev, ext))
                      setSavedNotice(false)
                      setErrorMessage(null)
                    }}
                  >
                    {ext}
                  </button>
                )
              })}
            </div>
            <p className={css.hint}>{t('settingsOrganizeHint')}</p>
          </div>

          <div className={css.field}>
            <label className={css.label} htmlFor="omk-edit-ext">{t('settingsEditLabel')}</label>
            <Input
              id="omk-edit-ext"
              value={editDraft}
              placeholder={t('settingsEditPlaceholder')}
              onChange={(event) => {
                setEditDraft(event.target.value)
                setSavedNotice(false)
                setErrorMessage(null)
              }}
            />
            <div className={css.chipsRow}>
              <span className={css.chipsLabel}>{t('settingsQuickToggle')}</span>
              {COMMON_EDIT_EXTENSION_PRESETS.map((ext) => {
                const active = activeEditSet.has(ext)
                return (
                  <button
                    key={ext}
                    type="button"
                    aria-pressed={active}
                    className={active ? `${css.chip} ${css.chipActive}` : css.chip}
                    onClick={() => {
                      setEditDraft(prev => toggleExtensionInDraft(prev, ext))
                      setSavedNotice(false)
                      setErrorMessage(null)
                    }}
                  >
                    {ext}
                  </button>
                )
              })}
            </div>
            <p className={css.hint}>{t('settingsEditHint')}</p>
          </div>

          {(validationError !== null || errorMessage !== null) && (
            <div className={css.errorBox} role="alert">{validationError ?? errorMessage}</div>
          )}

          <div className={css.footer}>
            <div className={css.actions}>
              <Button
                variant="primary"
                disabled={saving || validationError !== null || !isDirty}
                onClick={() => void handleSave()}
              >
                {saving ? t('settingsSaving') : t('settingsSave')}
              </Button>
              <Button
                variant="outline"
                disabled={saving}
                onClick={() => void handleReset()}
              >
                {t('settingsReset')}
              </Button>
            </div>
            {savedNotice && <span className={css.statusOk} role="status">{t('settingsSaved')}</span>}
          </div>
        </>
      )}
      </div>
    </div>
  )
}
