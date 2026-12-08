import { useRef, useState, type ChangeEvent, type CSSProperties, type DragEvent } from 'react'
import { Button, FileTypeIcon, Input, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, KnowledgeFileKind, TreeNode } from '../../shared/types.ts'
import type { KnowledgeClientApi } from '../api.ts'
import { basenameOfLocalPath, extractDroppedLocalFolder } from '../desktop.ts'
import type { NS } from '../locales.ts'
import css from './SidebarTree.module.css'

export interface SidebarTreeProps {
  readonly api: KnowledgeClientApi
  readonly kbs: readonly KnowledgeBaseSummary[]
  readonly activeKbId: KnowledgeBaseId | null
  readonly activePath: DocPath | null
  readonly tree: readonly TreeNode[]
  readonly t: TranslateNS<typeof NS>
  readonly canPickDirectory?: boolean
  readonly onPickDirectory?: () => Promise<string | null>
  readonly onSelectKb: (kbId: KnowledgeBaseId) => void
  readonly onOpenFile: (path: DocPath, fileKind: KnowledgeFileKind) => void
  readonly onRefreshKbs: (selectKbId?: KnowledgeBaseId) => Promise<void>
  readonly onRefreshTree: () => Promise<void>
  readonly onEntryDeleted?: (kbId: KnowledgeBaseId, path: DocPath) => void
  readonly onEntryRenamed?: (kbId: KnowledgeBaseId, fromPath: DocPath, toPath: DocPath) => void
  readonly onError: (message: string) => void
}

type ModalMode =
  | null
  | { readonly kind: 'create-kb' }
  | { readonly kind: 'mount-kb' }
  | { readonly kind: 'remove-kb'; readonly kb: KnowledgeBaseSummary }
  | { readonly kind: 'create-note'; readonly dirPrefix: string }
  | { readonly kind: 'create-folder'; readonly dirPrefix: string }
  | { readonly kind: 'rename'; readonly fromPath: DocPath }
  | { readonly kind: 'delete'; readonly path: DocPath; readonly isFolder: boolean }

const SOURCE_ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.csv,.tsv,.ppt,.pptx'

/**
 * Left pane for Knowledge Base switching, creation/mounting, and mixed Markdown + reference tree management.
 */
export function SidebarTree({
  api,
  kbs,
  activeKbId,
  activePath,
  tree,
  t,
  canPickDirectory = false,
  onPickDirectory,
  onSelectKb,
  onOpenFile,
  onRefreshKbs,
  onRefreshTree,
  onEntryDeleted,
  onEntryRenamed,
  onError,
}: SidebarTreeProps) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set())
  const [modal, setModal] = useState<ModalMode>(null)
  const [nameInput, setNameInput] = useState('')
  const [descInput, setDescInput] = useState('')
  const [pathInput, setPathInput] = useState('')
  const [deleteDiskFiles, setDeleteDiskFiles] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [modalError, setModalError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const uploadInputRef = useRef<HTMLInputElement | null>(null)

  const activeKb = kbs.find(k => k.id === activeKbId) ?? null

  const toggleFolder = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  const expandAncestors = (targetPath: string) => {
    const parts = targetPath.split('/').filter(Boolean)
    if (parts.length <= 1) return
    setExpanded((prev) => {
      const next = new Set(prev)
      let current = ''
      for (let i = 0; i < parts.length - 1; i += 1) {
        current = current === '' ? parts[i]! : `${current}/${parts[i]!}`
        next.add(current)
      }
      return next
    })
  }

  const openModal = (next: ModalMode, prefill?: { readonly name?: string; readonly path?: string }) => {
    setNameInput(prefill?.name ?? '')
    setDescInput('')
    setPathInput(
      prefill?.path
        ?? (next?.kind === 'rename' ? next.fromPath : next?.kind === 'create-note' ? `${next.dirPrefix}` : next?.kind === 'create-folder' ? `${next.dirPrefix}` : ''),
    )
    setDeleteDiskFiles(false)
    setModalError(null)
    setModal(next)
  }

  const handleBrowseFolder = async () => {
    if (onPickDirectory === undefined) return
    try {
      const picked = await onPickDirectory()
      if (picked === null || picked.trim() === '') return
      setPathInput(picked)
      setNameInput(prev => (prev.trim() === '' ? basenameOfLocalPath(picked) : prev))
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      setModalError(msg)
      onError(msg)
    }
  }

  const handleUploadFiles = async (files: FileList | readonly File[], dirPath = '') => {
    if (activeKbId === null) return
    const list = Array.from(files)
    if (list.length === 0) return
    try {
      let lastUploaded: { path: DocPath; fileKind: KnowledgeFileKind } | undefined
      for (const file of list) {
        const res = await api.uploadSourceFile(activeKbId, dirPath, file)
        lastUploaded = { path: res.path, fileKind: res.fileKind }
      }
      await onRefreshTree()
      if (lastUploaded !== undefined) {
        onOpenFile(lastUploaded.path, lastUploaded.fileKind)
      }
    } catch (error: unknown) {
      onError(error instanceof Error ? error.message : String(error))
    }
  }

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files) {
      void handleUploadFiles(event.target.files)
    }
    event.target.value = ''
  }

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    const droppedFolder = extractDroppedLocalFolder(event.dataTransfer)
    if (droppedFolder !== null) {
      openModal({ kind: 'mount-kb' }, { name: droppedFolder.name, path: droppedFolder.rootPath })
      return
    }
    if (event.dataTransfer.files.length > 0) {
      void handleUploadFiles(event.dataTransfer.files)
    }
  }

  const handleSubmitModal = async () => {
    if (modal === null || submitting) return
    setModalError(null)
    setSubmitting(true)
    try {
      if (modal.kind === 'create-kb') {
        const created = await api.createKnowledgeBase({ name: nameInput.trim(), description: descInput.trim() })
        setModal(null)
        await onRefreshKbs(created.id)
      } else if (modal.kind === 'mount-kb') {
        const mounted = await api.mountKnowledgeBase({
          name: nameInput.trim(),
          rootPath: pathInput.trim(),
          description: descInput.trim(),
        })
        setModal(null)
        await onRefreshKbs(mounted.id)
      } else if (modal.kind === 'remove-kb') {
        await api.removeKnowledgeBase(modal.kb.id, modal.kb.kind === 'managed' && deleteDiskFiles)
        setModal(null)
        await onRefreshKbs()
      } else if (modal.kind === 'create-note' && activeKbId !== null) {
        const raw = pathInput.trim()
        if (raw === '' || raw.endsWith('/')) {
          setModalError(t('notePathPlaceholder'))
          return
        }
        const target = raw.toLowerCase().endsWith('.md') ? raw : `${raw}.md`
        const stem = target.split('/').pop()?.replace(/\.md$/i, '') ?? 'Untitled'
        const created = await api.createMarkdown(activeKbId, target, `# ${stem}\n\n`)
        expandAncestors(created.path)
        setModal(null)
        await onRefreshTree()
        onOpenFile(created.path, 'markdown')
      } else if (modal.kind === 'create-folder' && activeKbId !== null) {
        const folderInput = pathInput.trim().replace(/^\/+|\/+$/g, '')
        if (folderInput === '') {
          setModalError(t('folderPathPlaceholder'))
          return
        }
        const created = await api.createFolder(activeKbId, folderInput)
        expandAncestors(created.path)
        setExpanded((prev) => {
          const next = new Set(prev)
          next.add(created.path)
          return next
        })
        setModal(null)
        await onRefreshTree()
      } else if (modal.kind === 'rename' && activeKbId !== null) {
        const moved = await api.moveEntry(activeKbId, modal.fromPath, pathInput.trim())
        onEntryRenamed?.(activeKbId, moved.fromPath, moved.toPath)
        setModal(null)
        await onRefreshTree()
      } else if (modal.kind === 'delete' && activeKbId !== null) {
        const deleted = await api.deleteEntry(activeKbId, modal.path, modal.isFolder)
        onEntryDeleted?.(activeKbId, deleted.path)
        setModal(null)
        await onRefreshTree()
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error)
      setModalError(msg)
      onError(msg)
    } finally {
      setSubmitting(false)
    }
  }

  const renderNodes = (nodes: readonly TreeNode[], depth: number) =>
    nodes.map((node) => {
      if (node.kind === 'folder') {
        const isOpen = expanded.has(node.path)
        return (
          <div key={node.path}>
            <div
              className={css.row}
              style={{ '--omk-depth-indent': `${8 + depth * 14}px` } as CSSProperties}
              onClick={() => toggleFolder(node.path)}
            >
              <span>{isOpen ? '▾' : '▸'}</span>
              <FileTypeIcon kind="folder" size={16} />
              <span className={css.rowLabel} title={node.path}>{node.name}</span>
              <span className={css.rowActions} onClick={e => e.stopPropagation()}>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('newNote')}
                  aria-label={t('newNote')}
                  onClick={() => openModal({ kind: 'create-note', dirPrefix: `${node.path}/` })}
                >
                  +
                </button>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('newFolder')}
                  aria-label={t('newFolder')}
                  onClick={() => openModal({ kind: 'create-folder', dirPrefix: `${node.path}/` })}
                >
                  /
                </button>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('rename')}
                  aria-label={t('rename')}
                  onClick={() => openModal({ kind: 'rename', fromPath: node.path })}
                >
                  ✎
                </button>
                <button
                  type="button"
                  className={css.miniBtn}
                  title={t('delete')}
                  aria-label={t('delete')}
                  onClick={() => openModal({ kind: 'delete', path: node.path, isFolder: true })}
                >
                  ×
                </button>
              </span>
            </div>
            {isOpen && renderNodes(node.children, depth + 1)}
          </div>
        )
      }

      const isActive = activePath === node.path
      return (
        <div
          key={node.path}
          className={`${css.row} ${isActive ? css.rowActive : ''}`}
          style={{ '--omk-depth-indent': `${20 + depth * 14}px` } as CSSProperties}
          onClick={() => onOpenFile(node.path, node.fileKind)}
        >
          <FileTypeIcon path={node.name} size={16} />
          <span className={css.rowLabel} title={node.path}>{node.name}</span>
          {node.readOnly && <span className={css.kindTag}>{node.fileKind}</span>}
          <span className={css.rowActions} onClick={e => e.stopPropagation()}>
            <button
              type="button"
              className={css.miniBtn}
              title={t('rename')}
              aria-label={t('rename')}
              onClick={() => openModal({ kind: 'rename', fromPath: node.path })}
            >
              ✎
            </button>
            <button
              type="button"
              className={css.miniBtn}
              title={t('delete')}
              aria-label={t('delete')}
              onClick={() => openModal({ kind: 'delete', path: node.path, isFolder: false })}
            >
              ×
            </button>
          </span>
        </div>
      )
    })

  return (
    <aside
      className={`${css.sidebar} ${dragOver ? css.dropActive : ''}`}
      onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setDragOver(false)
        }
      }}
      onDrop={handleDrop}
    >
      <div className={css.kbHeader}>
        <select
          className={css.kbSelect}
          aria-label={t('selectKb')}
          value={activeKbId ?? ''}
          onChange={e => { if (e.target.value) onSelectKb(e.target.value as KnowledgeBaseId) }}
        >
          {kbs.length === 0 && <option value="">{t('noKbTitle')}</option>}
          {kbs.map(item => (
            <option key={item.id} value={item.id}>
              {item.name}{item.available ? '' : ` (${t('kbUnavailable')})`}
            </option>
          ))}
        </select>
        <Button variant="ghost" onClick={() => openModal({ kind: 'create-kb' })} title={t('createKb')} aria-label={t('createKb')}>+</Button>
        <Button variant="ghost" onClick={() => openModal({ kind: 'mount-kb' })} title={t('mountKb')} aria-label={t('mountKb')}>
          <FileTypeIcon kind="folder" size={14} />
        </Button>
        {activeKb && (
          <Button variant="ghost" onClick={() => openModal({ kind: 'remove-kb', kb: activeKb })} title={t('kbRemove')} aria-label={t('kbRemove')}>×</Button>
        )}
      </div>

      {activeKb && activeKb.available && (
        <div className={css.toolbar}>
          <button type="button" className={css.toolbarBtn} onClick={() => openModal({ kind: 'create-note', dirPrefix: '' })}>
            + {t('newNote')}
          </button>
          <button type="button" className={css.toolbarBtn} onClick={() => openModal({ kind: 'create-folder', dirPrefix: '' })}>
            + {t('newFolder')}
          </button>
          <button type="button" className={css.toolbarBtn} onClick={() => uploadInputRef.current?.click()}>
            ↑ {t('uploadSource')}
          </button>
          <input
            ref={uploadInputRef}
            className={css.hiddenInput}
            type="file"
            multiple
            accept={SOURCE_ACCEPT}
            onChange={handleFileInputChange}
          />
        </div>
      )}

      <div className={css.treeScroll}>
        {activeKb === null ? (
          <div className={css.empty}>{t('noKbDesc')}</div>
        ) : !activeKb.available ? (
          <div className={css.empty}>{t('kbUnavailable')}: {activeKb.rootPath}</div>
        ) : tree.length === 0 ? (
          <div className={css.empty}>{t('emptyTree')}</div>
        ) : (
          renderNodes(tree, 0)
        )}
      </div>

      {modal !== null && (
        <Modal
          open
          onClose={() => setModal(null)}
          closeLabel={t('cancel')}
          title={
            modal.kind === 'create-kb' ? t('createKb')
              : modal.kind === 'mount-kb' ? t('mountKb')
                : modal.kind === 'remove-kb' ? t('kbRemove')
                  : modal.kind === 'create-note' ? t('newNote')
                    : modal.kind === 'create-folder' ? t('newFolder')
                      : modal.kind === 'rename' ? t('rename')
                        : t('delete')
          }
        >
          <form
            className={css.modalBody}
            onSubmit={(e) => {
              e.preventDefault()
              void handleSubmitModal()
            }}
          >
            {(modal.kind === 'create-kb' || modal.kind === 'mount-kb') && (
              <>
                <label className={css.field}>
                  <span>{t('kbNameLabel')}</span>
                  <Input data-modal-autofocus="" value={nameInput} onChange={e => setNameInput(e.target.value)} placeholder={t('kbNamePlaceholder')} />
                </label>
                {modal.kind === 'mount-kb' && (
                  <label className={css.field}>
                    <span>{t('kbPathLabel')}</span>
                    <div className={css.pathRow}>
                      <Input value={pathInput} onChange={e => setPathInput(e.target.value)} placeholder={t('kbPathPlaceholder')} />
                      {canPickDirectory && onPickDirectory !== undefined && (
                        <Button variant="outline" type="button" onClick={() => void handleBrowseFolder()}>
                          {t('browseFolder')}
                        </Button>
                      )}
                    </div>
                  </label>
                )}
                <label className={css.field}>
                  <span>{t('kbDescLabel')}</span>
                  <Input value={descInput} onChange={e => setDescInput(e.target.value)} placeholder={t('kbDescPlaceholder')} />
                </label>
              </>
            )}

            {(modal.kind === 'create-note' || modal.kind === 'create-folder' || modal.kind === 'rename') && (
              <label className={css.field}>
                <Input
                  data-modal-autofocus=""
                  value={pathInput}
                  onChange={e => setPathInput(e.target.value)}
                  placeholder={
                    modal.kind === 'create-note' ? t('notePathPlaceholder')
                      : modal.kind === 'create-folder' ? t('folderPathPlaceholder')
                        : t('renamePlaceholder')
                  }
                />
              </label>
            )}

            {modal.kind === 'remove-kb' && (
              <>
                <p>
                  {modal.kb.kind === 'managed'
                    ? t('kbRemoveConfirmManaged', { name: modal.kb.name })
                    : t('kbRemoveConfirmMounted', { name: modal.kb.name })}
                </p>
                {modal.kb.kind === 'managed' && (
                  <label className={css.checkboxRow}>
                    <input
                      type="checkbox"
                      checked={deleteDiskFiles}
                      onChange={e => setDeleteDiskFiles(e.target.checked)}
                    />
                    <span>{t('kbAlsoDeleteDisk')}</span>
                  </label>
                )}
              </>
            )}

            {modal.kind === 'delete' && (
              <p>{t('confirmDeleteFile', { path: modal.path })}</p>
            )}

            {modalError !== null && (
              <div className={css.modalError} role="alert">{modalError}</div>
            )}

            <div className={css.modalFooter}>
              <Button variant="ghost" onClick={() => setModal(null)}>{t('cancel')}</Button>
              <Button variant="primary" type="submit" disabled={submitting}>
                {t('confirm')}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </aside>
  )
}
