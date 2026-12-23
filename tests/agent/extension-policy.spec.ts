import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createKbEditorWriteTools } from '../../src/agent/editor-tools.ts'
import { createTestSessionState } from '../session.ts'
import { createReadOnlyKbTools } from '../../src/agent/tools.ts'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KnowledgeSettingsStore } from '../../src/host/settings-store.ts'
import { KbUndoLog } from '../../src/host/undo-log.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'
import { LocalKnowledgeIndex } from '../../src/search/local-index.ts'
import {
  canAiEditTextPath,
  canAiOrganizePath,
  DEFAULT_VISIBLE_EXTENSIONS,
  ExtensionValidationError,
  normalizeExtensionToken,
  parseExtensionList,
} from '../../src/shared/extension-policy.ts'

describe('AI extension policy, settings store, and tool enforcement', () => {
  let tmpRoot = ''
  let registry: KnowledgeBaseRegistry
  let undoLog: KbUndoLog
  let events: KnowledgeEventBus
  let watcher: KnowledgeWatcher
  let settings: KnowledgeSettingsStore
  let extractor: SourceExtractorService
  let searchIndex: LocalKnowledgeIndex

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'omk-ext-policy-'))
    const config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
    undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    events = new KnowledgeEventBus()
    watcher = new KnowledgeWatcher(events, 50)
    settings = new KnowledgeSettingsStore(join(tmpRoot, 'storage'), {
      aiOrganizeExtensions: config.aiOrganizeExtensions,
      aiEditExtensions: config.aiEditExtensions,
    })
    extractor = new SourceExtractorService(join(tmpRoot, 'cache'), config)
    searchIndex = new LocalKnowledgeIndex(registry, extractor)
  })

  afterEach(async () => {
    watcher.close()
    events.close()
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('normalizes flexible suffix inputs and blocks binary suffixes from text editing', () => {
    expect(normalizeExtensionToken('pdf')).toBe('.pdf')
    expect(normalizeExtensionToken('.DOCX')).toBe('.docx')
    expect(normalizeExtensionToken('*.yaml')).toBe('.yaml')
    expect(normalizeExtensionToken('*')).toBe('*')
    expect(normalizeExtensionToken('.*')).toBe('*')

    expect(parseExtensionList('md, pdf; .docx\ntxt，PDF')).toEqual(['.md', '.pdf', '.docx', '.txt'])
    try {
      normalizeExtensionToken('../pdf')
      expect.unreachable('expected invalid-token error')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ExtensionValidationError)
      expect((error as ExtensionValidationError).kind).toBe('invalid-token')
      expect((error as ExtensionValidationError).token).toBe('../pdf')
    }
    expect(() => normalizeExtensionToken('a/b.txt')).toThrow(ExtensionValidationError)

    try {
      parseExtensionList('md, pdf', { rejectBinary: true })
      expect.unreachable('expected binary-not-editable error')
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(ExtensionValidationError)
      expect((error as ExtensionValidationError).kind).toBe('binary-not-editable')
      expect((error as ExtensionValidationError).token).toBe('.pdf')
    }
    expect(parseExtensionList('md, txt, json', { rejectBinary: true })).toEqual(['.md', '.txt', '.json'])

    // Even with '*' in aiEditExtensions, known binary files stay non-editable.
    const wildcardPolicy = { aiOrganizeExtensions: ['*'], aiEditExtensions: ['*'] }
    expect(canAiOrganizePath('docs/report.pdf', wildcardPolicy)).toBe(true)
    expect(canAiEditTextPath('docs/report.pdf', wildcardPolicy)).toBe(false)
    expect(canAiEditTextPath('assets/logo.png', wildcardPolicy)).toBe(false)
    expect(canAiEditTextPath('notes/todo.txt', wildcardPolicy)).toBe(true)
  })

  it('persists settings updates across reloads and resets cleanly to defaults', async () => {
    const defaultVersionsDir = join(tmpRoot, 'storage', 'versions')
    expect(await settings.load()).toEqual({
      visibleExtensions: [...DEFAULT_VISIBLE_EXTENSIONS],
      aiOrganizeExtensions: ['.md'],
      aiEditExtensions: ['.md'],
      versionsDir: defaultVersionsDir,
      maxFileVersions: 5,
    })

    const customVersionsDir = join(tmpRoot, 'custom-versions')
    const updated = await settings.update({
      visibleExtensions: 'md, pdf, txt, png',
      aiOrganizeExtensions: 'md, pdf, docx',
      aiEditExtensions: 'md txt json',
      versionsDir: customVersionsDir,
      maxFileVersions: 8,
    })
    expect(updated).toEqual({
      visibleExtensions: ['.md', '.pdf', '.txt', '.png'],
      aiOrganizeExtensions: ['.md', '.pdf', '.docx'],
      aiEditExtensions: ['.md', '.txt', '.json'],
      versionsDir: customVersionsDir,
      maxFileVersions: 8,
    })

    const reloaded = new KnowledgeSettingsStore(join(tmpRoot, 'storage'), {
      aiOrganizeExtensions: ['.md'],
      aiEditExtensions: ['.md'],
    })
    expect(await reloaded.load()).toEqual(updated)

    await expect(settings.update({ aiEditExtensions: 'md, pdf' })).rejects.toMatchObject({ code: 'kb/bad-request' })
    await expect(settings.update({ maxFileVersions: 0 })).rejects.toMatchObject({ code: 'kb/bad-request' })

    const reset = await reloaded.reset()
    expect(reset).toEqual({
      visibleExtensions: [...DEFAULT_VISIBLE_EXTENSIONS],
      aiOrganizeExtensions: ['.md'],
      aiEditExtensions: ['.md'],
      versionsDir: defaultVersionsDir,
      maxFileVersions: 5,
    })
  })

  it('enforces live organize/edit suffix allowlists, extension preservation on move, and lossless binary delete undo', async () => {
    const kb = await registry.createManaged({ name: 'PolicyKB', initReadme: false })
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff, 0x10])
    await writeFile(join(kb.rootPath, 'report.pdf'), pdfBytes)
    await writeFile(join(kb.rootPath, 'notes.txt'), 'line one\nline two\n')

    let approved = false
    const tools = createKbEditorWriteTools({
      confirmDelete: async () => approved ? 'approved' : 'declined',
      kbId: kb.id,
      registry,
      undoLog,
      events,
      watcher,
      getAiPolicy: () => settings.getSnapshot(),
    })
    const byName = new Map(tools.map(t => [t.name, t]))
    const exec = { signal: new AbortController().signal }

    const readTools = createReadOnlyKbTools({
      registry,
      extractor,
      searchIndex,
      sessionState: createTestSessionState(),
      fixedKbId: kb.id,
      getAiPolicy: () => settings.getSnapshot(),
    })
    const kbRead = readTools.find(t => t.name === 'kb_read')!

    // 1. Default policy (.md only) rejects moving/deleting .pdf and editing .txt
    await expect(
      byName.get('kb_move')!.execute({ fromPath: 'report.pdf', toPath: 'archive/report.pdf' }, exec),
    ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })
    await expect(
      byName.get('kb_delete')!.execute({ path: 'report.pdf' }, exec),
    ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })
    await expect(
      byName.get('kb_edit')!.execute({ path: 'notes.txt', oldText: 'line one', newText: 'LINE 1' }, exec),
    ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })

    // 2. Live settings update enables .pdf move/delete and .txt text editing without recreating tools
    await settings.update({
      aiOrganizeExtensions: ['md', 'pdf', 'txt'],
      aiEditExtensions: ['md', 'txt'],
    })

    // kb_move rejects changing extension (.pdf -> .md)
    await expect(
      byName.get('kb_move')!.execute({ fromPath: 'report.pdf', toPath: 'report.md' }, exec),
    ).rejects.toMatchObject({ code: 'KB_INVALID_EXTENSION' })

    // kb_move succeeds for report.pdf -> archive/report.pdf
    const moveRes = await byName.get('kb_move')!.execute({
      fromPath: 'report.pdf',
      toPath: 'archive/report.pdf',
    }, exec) as { meta: { editId: string } }
    expect(new Uint8Array(await readFile(join(kb.rootPath, 'archive/report.pdf')))).toEqual(pdfBytes)

    // Even if .pdf is removed from allowlist later, reverting the recorded move still succeeds!
    await settings.update({ aiOrganizeExtensions: ['md'] })
    await undoLog.revert(moveRes.meta.editId, kb)
    expect(new Uint8Array(await readFile(join(kb.rootPath, 'report.pdf')))).toEqual(pdfBytes)

    // Re-enable .pdf and test kb_delete + lossless binary restore
    await settings.update({ aiOrganizeExtensions: ['md', 'pdf'] })
    await expect(
      byName.get('kb_delete')!.execute({ path: 'report.pdf' }, exec),
    ).rejects.toMatchObject({ code: 'KB_DELETE_UNCONFIRMED' })

    approved = true
    const delRes = await byName.get('kb_delete')!.execute({
      path: 'report.pdf',
    }, exec) as { meta: { editId: string; beforeContent: string } }
    expect(delRes.meta.beforeContent).toContain('[Binary file: report.pdf')
    await expect(readFile(join(kb.rootPath, 'report.pdf'))).rejects.toThrow()

    await undoLog.revert(delRes.meta.editId, kb)
    expect(new Uint8Array(await readFile(join(kb.rootPath, 'report.pdf')))).toEqual(pdfBytes)

    // 3. Text reading/editing on custom .txt suffix works and rolls back cleanly
    const readTxt = await kbRead.execute({ kbId: kb.id, path: 'notes.txt' }, exec) as { content: string }
    expect(readTxt.content).toContain('line one')

    const editRes = await byName.get('kb_edit')!.execute({
      path: 'notes.txt',
      oldText: 'line one',
      newText: 'LINE ONE',
    }, exec) as { meta: { editId: string } }
    expect(await readFile(join(kb.rootPath, 'notes.txt'), 'utf8')).toBe('LINE ONE\nline two\n')
    await undoLog.revert(editRes.meta.editId, kb)
    expect(await readFile(join(kb.rootPath, 'notes.txt'), 'utf8')).toBe('line one\nline two\n')

    // 4. Wildcard '*' still blocks binary UTF-8 text editing AND still protects assets/
    await settings.update({ aiOrganizeExtensions: ['*'], aiEditExtensions: ['*'] })
    await expect(
      byName.get('kb_write')!.execute({ path: 'report.pdf', content: 'corrupt' }, exec),
    ).rejects.toMatchObject({ code: 'KB_BINARY_NOT_EDITABLE' })
    await expect(
      byName.get('kb_create')!.execute({ path: 'new.pdf', content: 'corrupt' }, exec),
    ).rejects.toMatchObject({ code: 'KB_BINARY_NOT_EDITABLE' })

    await mkdir(join(kb.rootPath, 'assets'), { recursive: true })
    await writeFile(join(kb.rootPath, 'assets', 'pic.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    await expect(
      byName.get('kb_delete')!.execute({ path: 'assets/pic.png' }, exec),
    ).rejects.toMatchObject({ code: 'KB_PATH_OUTSIDE_ROOT' })
  })

  it('blocks in-root symlinks targeting binary files or assetsDir across all read/write/move/delete tools', async () => {
    const kb = await registry.createManaged({ name: 'SymlinkKB', initReadme: false })
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37])
    await writeFile(join(kb.rootPath, 'report.pdf'), pdfBytes)
    await mkdir(join(kb.rootPath, 'assets'), { recursive: true })
    await writeFile(join(kb.rootPath, 'assets', 'pic.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    await symlink(join(kb.rootPath, 'report.pdf'), join(kb.rootPath, 'link.txt'))
    await symlink(join(kb.rootPath, 'assets', 'pic.png'), join(kb.rootPath, 'link.md'))
    await symlink(join(kb.rootPath, 'assets'), join(kb.rootPath, 'assets-alias'))

    await settings.update({
      aiOrganizeExtensions: ['md', 'txt'],
      aiEditExtensions: ['md', 'txt'],
    })

    const writeTools = createKbEditorWriteTools({
      kbId: kb.id,
      registry,
      undoLog,
      events,
      watcher,
      getAiPolicy: () => settings.load(),
    })
    const byName = new Map(writeTools.map(t => [t.name, t]))
    const readTools = createReadOnlyKbTools({
      registry,
      extractor,
      searchIndex,
      sessionState: createTestSessionState(),
      fixedKbId: kb.id,
      getAiPolicy: () => settings.load(),
    })
    const kbList = readTools.find(t => t.name === 'kb_list')!
    const kbRead = readTools.find(t => t.name === 'kb_read')!
    const exec = { signal: new AbortController().signal }

    // link.txt -> report.pdf cannot be read/edited/written/moved/deleted under .txt policy
    await expect(kbRead.execute({ kbId: kb.id, path: 'link.txt' }, exec)).rejects.toMatchObject({
      code: 'KB_INVALID_EXTENSION',
    })
    await expect(
      byName.get('kb_write')!.execute({ path: 'link.txt', content: 'overwrite' }, exec),
    ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })
    await expect(
      byName.get('kb_move')!.execute({ fromPath: 'link.txt', toPath: 'renamed.txt' }, exec),
    ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })
    await expect(
      byName.get('kb_delete')!.execute({ path: 'link.txt' }, exec),
    ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })

    // Even under wildcard policy, link.txt -> report.pdf cannot be text-edited or moved with mismatched extension
    await settings.update({ aiOrganizeExtensions: ['*'], aiEditExtensions: ['*'] })
    await expect(
      byName.get('kb_write')!.execute({ path: 'link.txt', content: 'overwrite' }, exec),
    ).rejects.toMatchObject({ code: 'KB_BINARY_NOT_EDITABLE' })
    await expect(
      byName.get('kb_move')!.execute({ fromPath: 'link.txt', toPath: 'renamed.txt' }, exec),
    ).rejects.toMatchObject({ code: 'KB_INVALID_EXTENSION' })

    // link.md -> assets/pic.png and assets-alias/new.md are blocked as assetsDir escapes
    await expect(
      byName.get('kb_write')!.execute({ path: 'link.md', content: 'overwrite' }, exec),
    ).rejects.toMatchObject({ code: 'KB_PATH_OUTSIDE_ROOT' })
    await expect(
      byName.get('kb_delete')!.execute({ path: 'link.md' }, exec),
    ).rejects.toMatchObject({ code: 'KB_PATH_OUTSIDE_ROOT' })
    await expect(
      byName.get('kb_create')!.execute({ path: 'assets-alias/new.md', content: '# escape' }, exec),
    ).rejects.toMatchObject({ code: 'KB_PATH_OUTSIDE_ROOT' })

    // kb_list never exposes symlinks targeting assetsDir
    const listed = JSON.parse((await kbList.execute({ kbId: kb.id }, exec) as { content: string }).content) as {
      entries: Array<{ name: string }>
    }
    expect(listed.entries.map(e => e.name)).not.toContain('link.md')
    expect(listed.entries.map(e => e.name)).not.toContain('assets-alias')
  })

  it('exposes custom-policy files in kb_list while keeping non-allowed files and assets hidden', async () => {
    const kb = await registry.createManaged({ name: 'ListKB', initReadme: false })
    await writeFile(join(kb.rootPath, 'readme.md'), '# hi\n')
    await writeFile(join(kb.rootPath, 'notes.txt'), 'plain text\n')
    await writeFile(join(kb.rootPath, 'diagram.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(join(kb.rootPath, 'ignored.xyz'), 'secret')
    await mkdir(join(kb.rootPath, 'assets'), { recursive: true })
    await writeFile(join(kb.rootPath, 'assets', 'img.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

    const readTools = createReadOnlyKbTools({
      registry,
      extractor,
      searchIndex,
      sessionState: createTestSessionState(),
      fixedKbId: kb.id,
      getAiPolicy: () => settings.load(),
    })
    const kbList = readTools.find(t => t.name === 'kb_list')!
    const exec = { signal: new AbortController().signal }

    // Default policy hides .txt, .png, and .xyz
    const before = JSON.parse((await kbList.execute({ kbId: kb.id }, exec) as { content: string }).content) as {
      entries: Array<{ name: string; fileKind: string; readOnly: boolean }>
    }
    expect(before.entries.map(e => e.name)).toEqual(['readme.md'])

    // Enabling .png for organize and .txt for edit reveals both with accurate readOnly flags
    await settings.update({
      aiOrganizeExtensions: ['md', 'png'],
      aiEditExtensions: ['md', 'txt'],
    })
    const after = JSON.parse((await kbList.execute({ kbId: kb.id }, exec) as { content: string }).content) as {
      entries: Array<{ name: string; fileKind: string; readOnly: boolean }>
    }
    expect(after.entries.map(e => ({ name: e.name, fileKind: e.fileKind, readOnly: e.readOnly }))).toEqual([
      { name: 'diagram.png', fileKind: 'image', readOnly: true },
      { name: 'notes.txt', fileKind: 'text', readOnly: false },
      { name: 'readme.md', fileKind: 'markdown', readOnly: false },
    ])
  })

  it('eliminates cold-start settings.json races and serializes concurrent load + update', async () => {
    const kb = await registry.createManaged({ name: 'ColdStartKB', initReadme: false })
    await writeFile(join(kb.rootPath, 'report.pdf'), new Uint8Array([0x25, 0x50, 0x44, 0x46]))

    // Persist custom settings via the initial store
    await settings.update({ aiOrganizeExtensions: ['md', 'pdf'], aiEditExtensions: ['md', 'txt'] })

    // Fresh store WITHOUT calling load() beforehand
    const freshStore = new KnowledgeSettingsStore(join(tmpRoot, 'storage'), {
      aiOrganizeExtensions: ['.md'],
      aiEditExtensions: ['.md'],
    })
    const writeTools = createKbEditorWriteTools({
      kbId: kb.id,
      registry,
      undoLog,
      events,
      watcher,
      getAiPolicy: () => freshStore.load(),
    })
    const kbMove = writeTools.find(t => t.name === 'kb_move')!
    const exec = { signal: new AbortController().signal }

    // First tool invocation on cold start must honor persisted settings.json immediately
    await kbMove.execute({ fromPath: 'report.pdf', toPath: 'moved/report.pdf' }, exec)
    expect(await readFile(join(kb.rootPath, 'moved/report.pdf'))).toBeInstanceOf(Buffer)

    // Concurrent load() + update() on another fresh store must never let load() clobber update()
    const racingStore = new KnowledgeSettingsStore(join(tmpRoot, 'storage'), {
      aiOrganizeExtensions: ['.md'],
      aiEditExtensions: ['.md'],
    })
    const [, updated] = await Promise.all([
      racingStore.load(),
      racingStore.update({ aiOrganizeExtensions: ['md', 'zip'] }),
    ])
    expect(updated.aiOrganizeExtensions).toEqual(['.md', '.zip'])
    expect(racingStore.getSnapshot().aiOrganizeExtensions).toEqual(['.md', '.zip'])
  })

  it('rejects tampered beforeBlobFile paths in persisted undo-log.json', async () => {
    const kb = await registry.createManaged({ name: 'UndoSafetyKB', initReadme: false })
    const cacheDir = join(tmpRoot, 'tampered-cache')
    await mkdir(cacheDir, { recursive: true })
    await writeFile(
      join(cacheDir, 'undo-log.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          editId: 'edit_0123456789ab',
          kbId: kb.id,
          op: 'delete',
          path: 'report.pdf',
          beforeContent: null,
          afterContent: null,
          beforeBlobFile: '../../outside.bin',
          createdAt: Date.now(),
          reverted: false,
        }],
      }),
    )
    const tamperedLog = new KbUndoLog(cacheDir)
    await expect(tamperedLog.revert('edit_0123456789ab', kb)).rejects.toMatchObject({
      code: 'edit/revert-conflict',
    })
  })
})
