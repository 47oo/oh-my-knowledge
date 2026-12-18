import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {
  PluginUpdateCheckResult,
  PluginUpdateSourceKind,
  PluginUpdateStatus,
} from '../../shared/protocol.ts'
import type { KnowledgeClientApi } from '../api.ts'
import type { NS } from '../locales.ts'
import css from './PluginUpdateModal.module.css'

const POLL_INTERVAL_MS = 1000
const MAX_TRANSIENT_POLL_MS = 90_000

/** Format version + optional short commit SHA (e.g. `v0.1.2 (a1b2c3d)`). */
export function formatVersionRef(version: string | null | undefined, commit: string | null | undefined): string {
  const v = version ? `v${version.replace(/^v/i, '')}` : ''
  const shortSha = commit ? commit.slice(0, 7) : ''
  if (v && shortSha) return `${v} (${shortSha})`
  if (v) return v
  if (shortSha) return shortSha
  return '—'
}

function formatCheckedTime(timestamp: number): string {
  const d = new Date(timestamp)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function sourceKindLabel(kind: PluginUpdateSourceKind, t: TranslateNS<typeof NS>): string {
  switch (kind) {
    case 'git': return t('updateSourceGit')
    case 'registry': return t('updateSourceRegistry')
    case 'local': return t('updateSourceLocal')
    default: return t('updateSourceUnavailable')
  }
}

/** Combine localized source kind with non-empty source detail without repeating English placeholders. */
export function formatSourceDisplay(check: PluginUpdateCheckResult, t: TranslateNS<typeof NS>): string {
  const kind = sourceKindLabel(check.sourceKind, t)
  const detail = check.sourceLabel.trim()
  return detail !== '' ? `${kind} · ${detail}` : kind
}

export interface PluginUpdateModalProps {
  readonly open: boolean
  readonly api: KnowledgeClientApi
  readonly check: PluginUpdateCheckResult | null
  readonly t: TranslateNS<typeof NS>
  readonly onClose: () => void
  readonly onCheckUpdated?: (next: PluginUpdateCheckResult) => void
}

/**
 * Confirmation and live progress modal for updating `oh-my-knowledge`.
 * Handles initial loading when `check` is not yet populated and tolerates transient
 * 404/network gaps during HMR unload/reload while polling Host status.
 */
export function PluginUpdateModal({
  open,
  api,
  check,
  t,
  onClose,
  onCheckUpdated,
}: PluginUpdateModalProps) {
  const [status, setStatus] = useState<PluginUpdateStatus | null>(null)
  const [reloadingHost, setReloadingHost] = useState(false)
  const [starting, setStarting] = useState(false)
  const [checking, setChecking] = useState(false)
  const [localError, setLocalError] = useState<string | null>(null)
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const transientSinceRef = useRef<number | null>(null)
  const mountedRef = useRef(true)

  const clearPoll = useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current)
      pollTimerRef.current = null
    }
  }, [])

  const refreshCheckAfterUpdate = useCallback(() => {
    void api.checkPluginUpdate(true).then(
      (fresh) => {
        if (mountedRef.current) onCheckUpdated?.(fresh)
      },
      () => undefined,
    )
  }, [api, onCheckUpdated])

  const schedulePoll = useCallback(() => {
    clearPoll()
    pollTimerRef.current = setTimeout(() => {
      void (async () => {
        if (!mountedRef.current) return
        try {
          const next = await api.getPluginUpdateStatus()
          if (!mountedRef.current) return
          transientSinceRef.current = null
          setReloadingHost(false)
          setStatus(next)
          if (next.running) {
            schedulePoll()
          } else if (next.step === 'completed' || next.step === 'restart-required') {
            refreshCheckAfterUpdate()
          }
        } catch (error: unknown) {
          if (!mountedRef.current) return
          const now = Date.now()
          if (transientSinceRef.current === null) {
            transientSinceRef.current = now
          }
          if (now - transientSinceRef.current < MAX_TRANSIENT_POLL_MS) {
            // During HMR self-update, `removeBundle` briefly unregisters our RPC route before `installBundle` remounts it.
            setReloadingHost(true)
            schedulePoll()
          } else {
            setReloadingHost(false)
            setLocalError(error instanceof Error ? error.message : String(error))
          }
        }
      })()
    }, POLL_INTERVAL_MS)
  }, [api, clearPoll, refreshCheckAfterUpdate])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearPoll()
    }
  }, [clearPoll])

  useEffect(() => {
    if (!open) {
      clearPoll()
      transientSinceRef.current = null
      setReloadingHost(false)
      setLocalError(null)
      return
    }
    const controller = new AbortController()
    void api.getPluginUpdateStatus(controller.signal).then(
      (current) => {
        if (controller.signal.aborted || !mountedRef.current) return
        if (current.running) {
          setStatus(current)
          schedulePoll()
        } else {
          setStatus(null)
        }
      },
      () => undefined,
    )
    if (check === null) {
      setChecking(true)
      setLocalError(null)
      void api.checkPluginUpdate(true, controller.signal).then(
        (fresh) => {
          if (controller.signal.aborted || !mountedRef.current) return
          onCheckUpdated?.(fresh)
          if (fresh.error !== null) {
            setLocalError(t('updateStatusCheckError', { message: fresh.error }))
          }
          setChecking(false)
        },
        (error: unknown) => {
          if (controller.signal.aborted || !mountedRef.current) return
          setLocalError(t('updateStatusCheckError', { message: error instanceof Error ? error.message : String(error) }))
          setChecking(false)
        },
      )
    }
    return () => {
      controller.abort()
      clearPoll()
    }
  }, [api, check, clearPoll, onCheckUpdated, open, schedulePoll, t])

  const handleRecheck = async () => {
    if (checking || starting || status?.running) return
    setChecking(true)
    setLocalError(null)
    try {
      const fresh = await api.checkPluginUpdate(true)
      if (!mountedRef.current) return
      onCheckUpdated?.(fresh)
      if (fresh.error !== null) {
        setLocalError(t('updateStatusCheckError', { message: fresh.error }))
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setLocalError(t('updateStatusCheckError', { message: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      if (mountedRef.current) setChecking(false)
    }
  }

  const handleStartUpdate = async () => {
    if (starting || status?.running || check === null || !check.canUpdate) return
    setStarting(true)
    setLocalError(null)
    transientSinceRef.current = null
    try {
      const started = await api.startPluginUpdate()
      if (!mountedRef.current) return
      setStatus(started)
      if (started.running) {
        schedulePoll()
      } else if (started.step === 'completed' || started.step === 'restart-required') {
        refreshCheckAfterUpdate()
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        setLocalError(error instanceof Error ? error.message : String(error))
      }
    } finally {
      if (mountedRef.current) setStarting(false)
    }
  }

  if (!open) return null

  const running = status?.running === true || starting
  const currentRef = formatVersionRef(
    status?.fromVersion ?? check?.currentVersion,
    status?.fromCommit ?? check?.currentCommit,
  )
  const targetRef = formatVersionRef(
    status?.toVersion ?? check?.latestVersion,
    status?.toCommit ?? check?.latestCommit,
  )

  const stepText = (() => {
    if (reloadingHost) return t('updateStepReloading')
    if (status === null) return null
    switch (status.step) {
      case 'checking': return t('updateStepChecking')
      case 'removing': return t('updateStepRemoving')
      case 'installing': return t('updateStepInstalling')
      case 'restoring': return t('updateStepRestoring')
      case 'completed': return t('updateStepCompleted')
      case 'restart-required': return t('updateStepRestartRequired')
      case 'failed': return t('updateStepFailed', { message: status.error ?? t('updateErrorUnknown') })
      default: return null
    }
  })()

  const bannerClass = (() => {
    if (status?.step === 'completed') return `${css.stepBanner} ${css.stepBannerSuccess}`
    if (status?.step === 'restart-required') return `${css.stepBanner} ${css.stepBannerWarn}`
    if (status?.step === 'failed' || localError !== null) return `${css.stepBanner} ${css.stepBannerError}`
    return css.stepBanner
  })()

  const showConfirmAction = (status === null || status.step === 'idle' || status.step === 'failed')
    && check !== null
    && check.canUpdate

  return (
    <Modal
      open
      onClose={() => { if (!running) onClose() }}
      closeLabel={t('updateModalCloseBtn')}
      title={t('updateModalTitle')}
    >
      <div className={css.modalBody} data-omk-update-modal="">
        {check === null && localError === null && (
          <div className={css.stepBanner} role="status">{t('updateCheckingBtn')}</div>
        )}

        {check !== null && (
          <>
            {status === null && (
              <p className={css.modalDesc}>
                {check.sourceKind === 'local'
                  ? t('updateStatusLocalNotice')
                  : check.sourceKind === 'unavailable'
                    ? t('updateStatusUnavailableNotice')
                    : t('updateModalConfirmDesc')}
              </p>
            )}

            <div className={css.compareBox}>
              <div className={css.compareCol}>
                <span className={css.metaLabel}>{t('updateModalFromLabel')}</span>
                <span className={css.metaValue}>{currentRef}</span>
              </div>
              <span className={css.compareArrow} aria-hidden="true">→</span>
              <div className={css.compareCol}>
                <span className={css.metaLabel}>{t('updateModalToLabel')}</span>
                <span className={css.metaValue}>{check.canUpdate ? targetRef : currentRef}</span>
              </div>
            </div>

            <div className={css.metaItem}>
              <span className={css.metaLabel}>{t('updateSourceLabel')}</span>
              <span className={css.metaValue} title={check.sourceSpec ?? check.sourceLabel}>
                {formatSourceDisplay(check, t)}
              </span>
            </div>
          </>
        )}

        {(stepText !== null || localError !== null) && (
          <div className={bannerClass} role={status?.step === 'failed' || localError !== null ? 'alert' : 'status'}>
            <div>{localError ?? stepText}</div>
            {status?.restoredPrevious === true && (
              <div>{t('updateStepRestoredNotice')}</div>
            )}
          </div>
        )}

        {status !== null && status.logs.length > 0 && (
          <div className={css.logDetails}>
            <span className={css.logTitle}>{t('updateLogsTitle')}</span>
            <pre className={css.logPre}>{status.logs.join('\n')}</pre>
          </div>
        )}

        <div className={css.modalFooter}>
          {!running && (
            <Button
              variant="outline"
              disabled={checking}
              onClick={() => void handleRecheck()}
            >
              {checking ? t('updateCheckingBtn') : t('updateModalReloadBtn')}
            </Button>
          )}
          {showConfirmAction && (
            <Button
              variant="primary"
              disabled={running || checking}
              onClick={() => void handleStartUpdate()}
            >
              {t('updateModalStartBtn')}
            </Button>
          )}
          <Button
            variant={showConfirmAction ? 'ghost' : 'primary'}
            disabled={running}
            onClick={onClose}
          >
            {t('updateModalCloseBtn')}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

export interface PluginUpdateCardProps {
  readonly api: KnowledgeClientApi
  readonly t: TranslateNS<typeof NS>
}

/**
 * Full version & update section rendered on DSH's Plugins detail/config page (`PluginConfigPanel`).
 */
export function PluginUpdateCard({ api, t }: PluginUpdateCardProps) {
  const [check, setCheck] = useState<PluginUpdateCheckResult | null>(null)
  const [checking, setChecking] = useState(false)
  const [manualError, setManualError] = useState<string | null>(null)
  const [modalOpen, setModalOpen] = useState(false)

  const runCheck = useCallback(async (force: boolean, signal?: AbortSignal) => {
    setChecking(true)
    if (force) setManualError(null)
    try {
      const res = await api.checkPluginUpdate(force, signal)
      if (signal?.aborted) return
      setCheck(res)
      // Silent background checks ignore transient network errors; manual checks surface them.
      if (force && res.error !== null) {
        setManualError(t('updateStatusCheckError', { message: res.error }))
      } else if (res.error === null) {
        setManualError(null)
      }
    } catch (error: unknown) {
      if (signal?.aborted) return
      if (force) {
        setManualError(t('updateStatusCheckError', { message: error instanceof Error ? error.message : String(error) }))
      }
    } finally {
      if (!signal?.aborted) setChecking(false)
    }
  }, [api, t])

  useEffect(() => {
    const controller = new AbortController()
    void runCheck(false, controller.signal)
    return () => controller.abort()
  }, [runCheck])

  const targetRef = check !== null ? formatVersionRef(check.latestVersion, check.latestCommit) : ''

  return (
    <div className={css.card} data-omk-plugin-update="">
      <div className={css.header}>
        <div className={css.titleRow}>
          <h4 className={css.title}>{t('updateSectionTitle')}</h4>
          {check !== null && (
            <span className={css.checkedAt}>
              {t('updateLastChecked', { time: formatCheckedTime(check.checkedAt) })}
            </span>
          )}
        </div>
        <p className={css.subtitle}>{t('updateSectionSubtitle')}</p>
      </div>

      {check !== null && (
        <div className={css.metaGrid}>
          <div className={css.metaItem}>
            <span className={css.metaLabel}>{t('updateCurrentVersion')}</span>
            <span className={css.metaValue}>
              {formatVersionRef(check.currentVersion, check.currentCommit)}
            </span>
          </div>
          <div className={css.metaItem}>
            <span className={css.metaLabel}>{t('updateSourceLabel')}</span>
            <span className={css.metaValue} title={check.sourceSpec ?? check.sourceLabel}>
              {formatSourceDisplay(check, t)}
            </span>
          </div>
        </div>
      )}

      <div className={css.statusRow}>
        <div className={css.statusBadge} role="status">
          {manualError !== null ? (
            <span className={css.statusError}>{manualError}</span>
          ) : check === null ? (
            <span>{t('updateCheckingBtn')}</span>
          ) : check.sourceKind === 'local' ? (
            <span>{t('updateStatusLocalNotice')}</span>
          ) : check.sourceKind === 'unavailable' ? (
            <span>{t('updateStatusUnavailableNotice')}</span>
          ) : check.updateAvailable ? (
            <span className={css.statusAvailable}>{t('updateStatusAvailable', { target: targetRef })}</span>
          ) : (
            <span className={css.statusLatest}>{t('updateStatusLatest')}</span>
          )}
        </div>

        <div className={css.actions}>
          <Button
            variant="outline"
            disabled={checking}
            onClick={() => void runCheck(true)}
          >
            {checking ? t('updateCheckingBtn') : t('updateCheckBtn')}
          </Button>
          {check !== null && check.canUpdate && (
            <Button
              variant={check.updateAvailable ? 'primary' : 'ghost'}
              disabled={checking}
              onClick={() => setModalOpen(true)}
            >
              {check.updateAvailable ? t('updateActionBtn') : t('updateReinstallBtn')}
            </Button>
          )}
        </div>
      </div>

      <PluginUpdateModal
        open={modalOpen}
        api={api}
        check={check}
        t={t}
        onClose={() => setModalOpen(false)}
        onCheckUpdated={setCheck}
      />
    </div>
  )
}

export interface PluginUpdateSidebarBarProps {
  readonly api: KnowledgeClientApi
  readonly t: TranslateNS<typeof NS>
}

/**
 * Compact version & update status bar pinned to the bottom of the Knowledge Base left sidebar.
 * Runs a silent cooldown-cached check on mount and opens `PluginUpdateModal` on click.
 */
export function PluginUpdateSidebarBar({ api, t }: PluginUpdateSidebarBarProps) {
  const [check, setCheck] = useState<PluginUpdateCheckResult | null>(null)
  const [modalOpen, setModalOpen] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void api.checkPluginUpdate(false, controller.signal).then(
      (res) => {
        if (!controller.signal.aborted) setCheck(res)
      },
      () => undefined,
    )
    return () => controller.abort()
  }, [api])

  const versionLabel = check !== null
    ? formatVersionRef(check.currentVersion, check.currentCommit)
    : t('updateCheckBtn')
  const hasUpdate = check?.updateAvailable === true

  return (
    <div className={css.sidebarBar} data-omk-sidebar-update="">
      <button
        type="button"
        className={hasUpdate ? `${css.sidebarBtn} ${css.sidebarBtnHighlight}` : css.sidebarBtn}
        title={hasUpdate
          ? t('updateStatusAvailable', { target: formatVersionRef(check.latestVersion, check.latestCommit) })
          : t('updateSectionTitle')}
        onClick={() => setModalOpen(true)}
      >
        <span className={css.sidebarVersion}>{versionLabel}</span>
        <span className={css.sidebarPill}>
          {hasUpdate ? (
            <>
              <span className={css.dot} aria-hidden="true" />
              <span>{t('updateSidebarAvailable')}</span>
            </>
          ) : (
            <span>{t('updateCheckBtn')}</span>
          )}
        </span>
      </button>

      <PluginUpdateModal
        open={modalOpen}
        api={api}
        check={check}
        t={t}
        onClose={() => setModalOpen(false)}
        onCheckUpdated={setCheck}
      />
    </div>
  )
}
