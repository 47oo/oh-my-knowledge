import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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

  it('edits, creates, moves, deletes .md with undo rollback and strictly blocks writing/deleting reference files', async () => {
    const kb = await registry.createManaged({ name: 'Notes', initReadme: false })
    await writeFile(join(kb.rootPath, 'doc.md'), '# Title\n\nHello world.\n')
    await writeFile(join(kb.rootPath, 'ref.pdf'), '%PDF-1.7\n')

    const [kbEdit, _kbWrite, kbCreate, kbMove, kbDelete] = createKbEditorWriteTools({
      kbId: kb.id,
      registry,
      undoLog,
      events,
      watcher,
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
    const delRes = await kbDelete.execute({ path: 'doc.md', confirmed: true }, execCtx)
    expect(existsSync(join(kb.rootPath, 'doc.md'))).toBe(false)
    await undoLog.revert((delRes.meta as { editId: string }).editId, kb)
    expect((await readMarkdownDoc(kb, 'doc.md')).content).toContain('Hello world.')

    // 5. Reference files (PDF/Office/CSV) are strictly read-only for ALL AI write tools (structured KB_SOURCE_READ_ONLY)
    await expect(kbEdit.execute({ path: 'ref.pdf', oldText: 'a', newText: 'b' }, execCtx)).rejects.toMatchObject({
      name: 'KbToolError',
      code: 'KB_SOURCE_READ_ONLY',
    })
    await expect(kbDelete.execute({ path: 'ref.pdf', confirmed: true }, execCtx)).rejects.toMatchObject({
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
})
