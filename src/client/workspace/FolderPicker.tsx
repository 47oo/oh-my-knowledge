import { useEffect, useRef, useState } from 'react'
import { Button, FileTypeIcon, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import { directoryFailure, folderLabel, type HostDirectoryListing, type PickDirectory } from '../desktop.ts'
import type { NS } from '../locales.ts'
import css from './SidebarTree.module.css'

interface FolderPickerProps {
  readonly t: TranslateNS<typeof NS>
  readonly pickDirectory: PickDirectory
  readonly disabled: boolean
  readonly onPicked: (path: string) => void
}

/** Keep navigation local to the picker until the user confirms a Host path. */
export function FolderPicker({ t, pickDirectory, disabled, onPicked }: FolderPickerProps) {
  const [listing, setListing] = useState<HostDirectoryListing | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<{
    path?: string
    message: 'folderUnreadable' | 'folderPickerFailed'
  } | null>(null)
  const [showHidden, setShowHidden] = useState(false)
  const request = useRef<AbortController | null>(null)
  const retryButton = useRef<HTMLButtonElement>(null)
  const firstFolder = useRef<HTMLButtonElement>(null)
  const parentButton = useRef<HTMLButtonElement>(null)
  const selectButton = useRef<HTMLButtonElement>(null)
  useEffect(() => () => request.current?.abort(), [])

  // Navigation replaces the focused row. Wait for the new controls to be enabled.
  useEffect(() => {
    if (loading || (!listing && !error)) return
    const target = retryButton.current ?? firstFolder.current ?? parentButton.current
    const next = target && !target.disabled ? target : selectButton.current
    next?.focus()
  }, [loading, listing, error])

  const close = () => {
    request.current?.abort()
    setLoading(false)
    setListing(null)
    setError(null)
  }

  const browse = async (path?: string) => {
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    setError(null)
    try {
      const result = await pickDirectory(path, controller.signal)
      if (controller.signal.aborted) return
      if (result === null || typeof result === 'string') {
        close()
        if (result?.trim()) onPicked(result)
      } else {
        setListing(result)
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError({
          path,
          message: directoryFailure(reason)?.code === 'directory-picker/unreadable'
            ? 'folderUnreadable' : 'folderPickerFailed',
        })
      }
    } finally {
      if (!controller.signal.aborted) setLoading(false)
    }
  }

  const parent = listing?.crumbs.at(-2)
  const entries = listing?.entries.filter(entry => showHidden || !entry.hidden) ?? []
  return (
    <>
      <Button variant="outline" type="button" disabled={disabled} onClick={event => {
        // Modal restores focus to the active element it captures on open.
        event.currentTarget.focus()
        void browse()
      }}>
        {t('browseFolder')}
      </Button>
      <Modal
        open={loading || listing !== null || error !== null}
        title={t('folderPickerTitle')}
        className={css.pickerDialog}
        contentClassName={css.pickerContent}
        onClose={close}
        closeLabel={t('cancel')}
        footer={<>
          <Button type="button" onClick={close}>{t('cancel')}</Button>
          <Button
            ref={selectButton}
            type="button"
            variant="primary"
            disabled={loading || !listing || error !== null}
            onClick={() => {
              if (!listing) return
              onPicked(listing.path)
              close()
            }}
          >{t('folderSelect')}</Button>
        </>}
      >
        <div className={css.modalBody}>
          {error && (
            <div className={`${css.pathRow} ${css.modalError}`}>
              <span role="alert">{t(error.message)}</span>
              <Button ref={retryButton} type="button" size="sm" onClick={() => void browse(error.path)}>
                {t('retry')}
              </Button>
            </div>
          )}
          {listing && (
            <>
              <div className={css.pathRow}>
                <span className={css.editKbPath} aria-live="polite">{folderLabel(listing.path)}</span>
                <Button ref={parentButton} type="button" size="sm" disabled={!parent || loading} onClick={() => void browse(parent?.path)}>
                  {t('folderParent')}
                </Button>
              </div>
              <div key={listing.path} className={css.folderList} aria-busy={loading}>
                {entries.map((entry, index) => (
                  <button
                    key={entry.path}
                    ref={index === 0 ? firstFolder : undefined}
                    type="button"
                    disabled={loading}
                    onClick={() => void browse(entry.path)}
                  >
                    <FileTypeIcon kind="folder" size={16} />
                    <span>{folderLabel(entry.name)}</span>
                  </button>
                ))}
                {!entries.length && <div className={css.empty}>{t('folderEmpty')}</div>}
              </div>
              {listing.truncated && <span className={css.fieldHint}>{t('folderTruncated')}</span>}
              <label className={css.checkboxRow}>
                <input type="checkbox" checked={showHidden} onChange={e => setShowHidden(e.target.checked)} />
                {t('folderHidden')}
              </label>
            </>
          )}
          {loading && <span role="status" className={css.fieldHint}>{t('treeLoading')}</span>}
        </div>
      </Modal>
    </>
  )
}
