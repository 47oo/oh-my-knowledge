import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createKbEditorWriteTools } from '../../src/agent/editor-tools.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { readMarkdownDoc } from '../../src/host/fs-store.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KbUndoLog } from '../../src/host/undo-log.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'

describe('M6 KB editor write tools & one-click UndoLog', () => {
  let baseDir: string
  let registry: KnowledgeBaseRegistry
  let undoLog: KbUndoLog
  let events: KnowledgeEventBus
  let watcher: KnowledgeWatcher

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'omk-editor-'))
    const config = resolveKnowledgeConfig({ defaultRoot: join(baseDir, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(baseDir, 'reg.json')))
    undoLog = new KbUndoLog(join(baseDir, 'cache'))
    events = new KnowledgeEventBus()
    watcher = new KnowledgeWatcher(events, 50)
  })

  afterEach(async () => {
    watcher.close()
    events.close()
    await rm(baseDir, { recursive: true, force: true })
  })

  it('retains the staged snapshot if the file changed but history publication fails', async () => {
    const kb = await registry.createManaged({ name: 'Backup', initReadme: false })
    const file = join(kb.rootPath, 'note.md')
    await writeFile(file, 'original')
    const { path } = await readMarkdownDoc(kb, 'note.md')
    const cache = join(baseDir, 'cache')
    const pending = join(cache, 'undo-pending')
    const input = { kbId: kb.id, op: 'write' as const, path, beforeContent: 'original', afterContent: 'changed' }
    await expect(undoLog.commit(input, async () => {
      expect(await readdir(pending)).toHaveLength(1)
      await writeFile(file, 'changed')
      await mkdir(join(cache, 'undo-log.json'))
    })).rejects.toMatchObject({ code: 'edit/commit-failed' })
    expect(await readFile(file, 'utf8')).toBe('changed')
    const [backup] = await readdir(pending)
    expect(JSON.parse(await readFile(join(pending, backup!), 'utf8'))).toMatchObject(input)
  })

  it('keeps entries written concurrently by hosts sharing the same undo directory', async () => {
    const kb = await registry.createManaged({ name: 'Shared', initReadme: false })
    await writeFile(join(kb.rootPath, 'note.md'), 'original')
    const { path } = await readMarkdownDoc(kb, 'note.md')
    const cache = join(baseDir, 'cache')
    const entries = await Promise.all([undoLog, new KbUndoLog(cache)].map(log =>
      log.record({ kbId: kb.id, op: 'create', path, beforeContent: null, afterContent: 'original' })))
    const fresh = new KbUndoLog(cache)
    for (const entry of entries) expect(await fresh.get(entry.editId)).toEqual(entry)
    expect(await readdir(join(cache, 'undo-pending'))).toEqual([])
  })

  it('keeps dollar expressions in replacement text literal', async () => {
    const kb = await registry.createManaged({ name: 'Replacement', initReadme: false })
    await writeFile(join(kb.rootPath, 'note.md'), 'hello hello')
    const [edit] = createKbEditorWriteTools({ kbId: kb.id, registry, undoLog, events, watcher })
    await edit.execute({ path: 'note.md', oldText: 'hello', newText: '$&', replaceAll: true },
      { signal: new AbortController().signal, callId: 'replace' } as never)
    expect((await readMarkdownDoc(kb, 'note.md')).content).toBe('$& $&')
  })

  it('edits, creates, moves, deletes .md with undo rollback and strictly blocks writing/deleting reference files', async () => {
    const kb = await registry.createManaged({ name: 'Notes', initReadme: false })
    await writeFile(join(kb.rootPath, 'doc.md'), '# Title\n\nHello world.\n')
    await writeFile(join(kb.rootPath, 'ref.pdf'), '%PDF-1.7\n')

    let approved = false
    const [kbEdit, _kbWrite, kbCreate, kbMove, kbDelete] = createKbEditorWriteTools({
      kbId: kb.id,
      registry,
      undoLog,
      events,
      watcher,
      confirmDelete: async () => approved ? 'approved' : 'unavailable',
    })

    const execCtx = { signal: new AbortController().signal, callId: 'c1' } as never

    // 1. Edit .md and revert
    const editRes = await kbEdit.execute({ path: 'doc.md', oldText: 'Hello world.', newText: 'Hello DSH!' }, execCtx)
    expect((await readMarkdownDoc(kb, 'doc.md')).content).toContain('Hello DSH!')
    const editId = (editRes.meta as { editId: string }).editId
    await undoLog.revert(editId, kb)
    expect((await readMarkdownDoc(kb, 'doc.md')).content).toContain('Hello world.')

    // 2. Create .md and revert
    const createRes = await kbCreate.execute({ path: 'new-note.md', content: '# New\n' }, execCtx)
    expect(existsSync(join(kb.rootPath, 'new-note.md'))).toBe(true)
    await undoLog.revert((createRes.meta as { editId: string }).editId, kb)
    expect(existsSync(join(kb.rootPath, 'new-note.md'))).toBe(false)

    // 3. Move .md and revert
    const moveRes = await kbMove.execute({ fromPath: 'doc.md', toPath: 'renamed.md' }, execCtx)
    expect(existsSync(join(kb.rootPath, 'renamed.md'))).toBe(true)
    await undoLog.revert((moveRes.meta as { editId: string }).editId, kb)
    expect(existsSync(join(kb.rootPath, 'doc.md'))).toBe(true)

    // 4. Delete .md requires confirmation (structured KB_DELETE_UNCONFIRMED), and can be restored from undoLog
    await expect(kbDelete.execute({ path: 'doc.md' }, execCtx)).rejects.toMatchObject({
      name: 'KbToolError',
      code: 'KB_DELETE_UNCONFIRMED',
    })
    approved = true
    const delRes = await kbDelete.execute({ path: 'doc.md' }, execCtx)
    expect(existsSync(join(kb.rootPath, 'doc.md'))).toBe(false)
    await undoLog.revert((delRes.meta as { editId: string }).editId, kb)
    expect((await readMarkdownDoc(kb, 'doc.md')).content).toContain('Hello world.')

    // 5. Reference files (PDF/Office/CSV) are strictly read-only for ALL AI write tools (structured KB_SOURCE_READ_ONLY)
    await expect(kbEdit.execute({ path: 'ref.pdf', oldText: 'a', newText: 'b' }, execCtx)).rejects.toMatchObject({
      name: 'KbToolError',
      code: 'KB_SOURCE_READ_ONLY',
    })
    await expect(kbDelete.execute({ path: 'ref.pdf' }, execCtx)).rejects.toMatchObject({
      name: 'KbToolError',
      code: 'KB_SOURCE_READ_ONLY',
    })
    await expect(kbEdit.execute({ path: 'doc.md', oldText: '', newText: 'x' }, execCtx)).rejects.toMatchObject({
      name: 'ToolArgsError',
      code: 'INVALID_ARGS',
    })

    // 6. Large documents bound Session presentationMeta while preserving lossless full revert in KbUndoLog
    const hugeBody = `# Huge\n\nTarget line\n\n${'Paragraph content.\n'.repeat(1200)}`
    await writeFile(join(kb.rootPath, 'huge.md'), hugeBody)
    const hugeRes = await kbEdit.execute({ path: 'huge.md', oldText: 'Target line', newText: 'Updated line' }, execCtx)
    const hugeMeta = hugeRes.meta as { editId: string; beforeContent: string; afterContent: string; truncated?: boolean }
    expect(hugeMeta.truncated).toBe(true)
    expect(hugeMeta.beforeContent.length).toBeLessThan(hugeBody.length)
    await undoLog.revert(hugeMeta.editId, kb)
    expect((await readMarkdownDoc(kb, 'huge.md')).content).toBe(hugeBody)
  })

  it('rejects self-confirmation, changes during approval and files too large to back up', async () => {
    const kb = await registry.createManaged({ name: 'approval', initReadme: false })
    const path = 'note.md'
    const file = join(kb.rootPath, path)
    await writeFile(file, 'first')
    const controller = new AbortController()
    const exec = { signal: controller.signal } as never
    const deps = { kbId: kb.id, registry, undoLog, events, watcher }
    const args = { path, confirmed: true }
    for (const confirmDelete of [undefined, async () => 'unavailable' as const, async () => 'declined' as const]) {
      const tool = createKbEditorWriteTools({ ...deps, confirmDelete })[4]
      await expect(tool.execute(args, exec)).rejects.toMatchObject({ code: 'KB_DELETE_UNCONFIRMED' })
    }
    const changed = createKbEditorWriteTools({ ...deps, confirmDelete: async () => {
      await writeFile(file, 'later')
      return 'approved'
    } })[4]
    await expect(changed.execute(args, exec)).rejects.toMatchObject({ code: 'KB_DOC_CONFLICT' })
    let permitted = true
    const revoked = createKbEditorWriteTools({ ...deps,
      getAiPolicy: () => ({ aiOrganizeExtensions: permitted ? ['.md'] : [], aiEditExtensions: ['.md'] }),
      confirmDelete: async () => { permitted = false; return 'approved' },
    })[4]
    await expect(revoked.execute(args, exec)).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })
    const oversized = createKbEditorWriteTools({ ...deps, maxDeleteBackupBytes: 4, confirmDelete: async () => 'approved' })[4]
    await expect(oversized.execute(args, exec)).rejects.toMatchObject({ code: 'KB_BACKUP_TOO_LARGE' })
    const cancelled = createKbEditorWriteTools({ ...deps, confirmDelete: async () => {
      controller.abort()
      return 'approved'
    } })[4]
    await expect(cancelled.execute(args, exec)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await readMarkdownDoc(kb, path)).content).toBe('later')
  })

  it('leaves all files untouched if the undo journal is not writable', async () => {
    const kb = await registry.createManaged({ name: 'journal', initReadme: false })
    const path = 'note.md'
    await writeFile(join(kb.rootPath, path), 'original')
    const blocked = join(baseDir, 'blocked')
    await writeFile(blocked, 'not a directory')
    const [edit, write, create, move, del] = createKbEditorWriteTools({
      kbId: kb.id, registry, undoLog: new KbUndoLog(blocked), events, watcher, confirmDelete: async () => 'approved',
    })
    const exec = { signal: new AbortController().signal } as never
    for (const attempt of [
      () => edit.execute({ path, oldText: 'original', newText: 'edited' }, exec),
      () => write.execute({ path, content: 'updated' }, exec),
      () => create.execute({ path: 'new.md', content: 'created' }, exec),
      () => move.execute({ fromPath: path, toPath: 'new.md' }, exec),
      () => del.execute({ path }, exec),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'KB_UNDO_FAILED' })
      expect((await readMarkdownDoc(kb, path)).content).toBe('original')
      expect(existsSync(join(kb.rootPath, 'new.md'))).toBe(false)
    }
  })
})
