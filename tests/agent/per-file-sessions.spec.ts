import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as plugin from '../../src/index.ts'
import { KbEditorSessionService } from '../../src/agent/kb-session.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KbError } from '../../src/host/errors.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KbUndoLog } from '../../src/host/undo-log.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'
import { KB_RPC_CHANNEL, KB_RPC_METHODS } from '../../src/shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'
import { createTestSession, createTestSessionState } from '../session.ts'

interface FakeTool {
  readonly name: string
  readonly execute: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>
}

interface FakeAgentRecord {
  session: Session
  ctx: Context
  status: 'idle' | 'running'
  tools: Map<string, FakeTool>
}

interface FakeAgentHarness {
  readonly persistedSessions: Map<SessionId, Session>
  readonly liveAgents: Map<SessionId, FakeAgentRecord>
  readonly disposedIds: SessionId[]
  readonly agentsService: Record<string, unknown>
}

function createFakeAgentsHarness(): FakeAgentHarness {
  const persistedSessions = new Map<SessionId, Session>()
  const liveAgents = new Map<SessionId, FakeAgentRecord>()
  const disposedIds: SessionId[] = []

  const mountTools = (agentCtx: Context, tools: Map<string, FakeTool>) => {
    agentCtx.provide('tools' as never, {
      register: (tool: FakeTool) => {
        tools.set(tool.name, tool)
        return () => { tools.delete(tool.name) }
      },
    } as never)
  }

  const agentsService = {
    get: (id: SessionId) => liveAgents.get(id),
    create: async (opts: {
      sessionId: SessionId
      meta?: Record<string, unknown>
      setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => Promise<void> | void
    }) => {
      const session = await createTestSession(opts.sessionId, opts.meta)
      persistedSessions.set(opts.sessionId, session)
      const agentCtx = new Context()
      const tools = new Map<string, FakeTool>()
      mountTools(agentCtx, tools)
      const agent: FakeAgentRecord = { session, ctx: agentCtx, status: 'idle', tools }
      await opts.setup?.(agentCtx, agent)
      liveAgents.set(opts.sessionId, agent)
      return {
        agent,
        dispose: async () => {
          disposedIds.push(opts.sessionId)
          liveAgents.delete(opts.sessionId)
        },
      }
    },
    resume: async (opts: {
      resumeSessionId: SessionId
      setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => Promise<void> | void
    }) => {
      const session = persistedSessions.get(opts.resumeSessionId)
      if (session === undefined) throw new Error(`Session ${opts.resumeSessionId} not found`)
      const agentCtx = new Context()
      const tools = new Map<string, FakeTool>()
      mountTools(agentCtx, tools)
      const agent: FakeAgentRecord = { session, ctx: agentCtx, status: 'idle', tools }
      await opts.setup?.(agentCtx, agent)
      liveAgents.set(opts.resumeSessionId, agent)
      return {
        agent,
        dispose: async () => {
          disposedIds.push(opts.resumeSessionId)
          liveAgents.delete(opts.resumeSessionId)
        },
      }
    },
  }

  return { persistedSessions, liveAgents, disposedIds, agentsService }
}

type RpcHandler = (
  method: string,
  payload: unknown,
  signal: AbortSignal,
  peer: { principal: { kind: string } },
) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }>

describe('Per-file KB AI editing sessions', () => {
  let tmpRoot: string
  let registry: KnowledgeBaseRegistry
  let config: ReturnType<typeof resolveKnowledgeConfig>

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'omk-per-file-sessions-'))
    config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('isolates sessions per (kbId, docPath), persists across restarts, and keeps other files alive on createNew', async () => {
    const kb = await registry.createManaged({ name: 'NotesKB', initReadme: false })
    const storageDir = join(tmpRoot, 'storage')
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    const sessionState = createTestSessionState()
    const fake = createFakeAgentsHarness()

    const root1 = new Context()
    root1.provide('agents', fake.agentsService as never)
    const svc1 = new KbEditorSessionService(root1, storageDir, {
      registry,
      undoLog,
      events,
      watcher,
      sessionState,
    })

    // Concurrent calls for the same file deduplicate; calls for distinct files isolate cleanly.
    const [a1, a1Dup, b1, pdf1, kbFallback] = await Promise.all([
      svc1.getOrCreate(kb.id, 'notes/a.md' as DocPath),
      svc1.getOrCreate(kb.id, 'notes/a.md' as DocPath),
      svc1.getOrCreate(kb.id, 'notes/b.md' as DocPath),
      svc1.getOrCreate(kb.id, 'docs/spec.pdf' as DocPath),
      svc1.getOrCreate(kb.id),
    ])

    expect(a1.sessionId).toBe(a1Dup.sessionId)
    expect(new Set([a1.sessionId, b1.sessionId, pdf1.sessionId, kbFallback.sessionId]).size).toBe(4)

    // Starting a new chat on File A replaces only File A's active session and never disposes File B's live handle.
    const a2 = await svc1.createNew(kb.id, 'notes/a.md' as DocPath)
    expect(a2.sessionId).not.toBe(a1.sessionId)
    expect(a2.history).toEqual([a2.sessionId, a1.sessionId])
    expect((await svc1.getOrCreate(kb.id, 'notes/a.md' as DocPath)).sessionId).toBe(a2.sessionId)
    expect((await svc1.getOrCreate(kb.id, 'notes/b.md' as DocPath)).sessionId).toBe(b1.sessionId)
    expect(fake.liveAgents.has(b1.sessionId)).toBe(true)

    // Invalid traversal path is rejected loudly with kb/path-outside-root.
    await expect(svc1.getOrCreate(kb.id, '../escape.md' as DocPath)).rejects.toSatisfy(
      (err: unknown) => err instanceof KbError && err.code === 'kb/path-outside-root',
    )

    // Dispose service 1 (simulating Host restart) and inject a malformed persisted path entry to ensure safe loading.
    await svc1.disposeAll()
    expect(fake.liveAgents.size).toBe(0)

    const persistedRaw = JSON.parse(await readFile(join(storageDir, 'kb-sessions.json'), 'utf8')) as {
      activeByKbFile: Record<string, Record<string, string>>
      historyByKbFile: Record<string, Record<string, string[]>>
    }
    persistedRaw.activeByKbFile[kb.id]!['../corrupt.md'] = 'session-corrupt'
    persistedRaw.historyByKbFile[kb.id]!['../corrupt.md'] = ['session-corrupt']
    await writeFile(join(storageDir, 'kb-sessions.json'), JSON.stringify(persistedRaw, null, 2))

    // Fresh service resumes each file's persisted last conversation and legacy KB fallback.
    const root2 = new Context()
    root2.provide('agents', fake.agentsService as never)
    const svc2 = new KbEditorSessionService(root2, storageDir, {
      registry,
      undoLog,
      events,
      watcher,
      sessionState,
    })

    expect((await svc2.getOrCreate(kb.id, 'notes/a.md' as DocPath)).sessionId).toBe(a2.sessionId)
    expect((await svc2.getOrCreate(kb.id, 'notes/b.md' as DocPath)).sessionId).toBe(b1.sessionId)
    expect((await svc2.getOrCreate(kb.id, 'docs/spec.pdf' as DocPath)).sessionId).toBe(pdf1.sessionId)
    expect((await svc2.getOrCreate(kb.id)).sessionId).toBe(kbFallback.sessionId)

    await svc2.disposeAll()
    watcher.close()
    events.close()
  })

  it('migrates single-file and folder-descendant bindings on renamePath and cleans up handles on deletePath', async () => {
    const kb = await registry.createManaged({ name: 'OrgKB', initReadme: false })
    const storageDir = join(tmpRoot, 'storage')
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    const sessionState = createTestSessionState()
    const fake = createFakeAgentsHarness()

    const root = new Context()
    root.provide('agents', fake.agentsService as never)
    const svc = new KbEditorSessionService(root, storageDir, {
      registry,
      undoLog,
      events,
      watcher,
      sessionState,
    })

    const intro = await svc.getOrCreate(kb.id, 'guides/intro.md' as DocPath)
    const nestedPdf = await svc.getOrCreate(kb.id, 'guides/sub/spec.pdf' as DocPath)
    const siblingPrefix = await svc.getOrCreate(kb.id, 'guides-extra/keep.md' as DocPath)

    // Folder rename migrates descendants under `guides/` without touching `guides-extra/`.
    await svc.renamePath(kb.id, 'guides' as DocPath, 'archive/guides' as DocPath)
    expect((await svc.getOrCreate(kb.id, 'archive/guides/intro.md' as DocPath)).sessionId).toBe(intro.sessionId)
    expect((await svc.getOrCreate(kb.id, 'archive/guides/sub/spec.pdf' as DocPath)).sessionId).toBe(nestedPdf.sessionId)
    expect((await svc.getOrCreate(kb.id, 'guides-extra/keep.md' as DocPath)).sessionId).toBe(siblingPrefix.sessionId)

    // Old path no longer points to the migrated session.
    const freshOld = await svc.getOrCreate(kb.id, 'guides/intro.md' as DocPath)
    expect(freshOld.sessionId).not.toBe(intro.sessionId)

    // Single-file delete removes binding and disposes only that file's owned handle.
    await svc.deletePath(kb.id, 'guides/intro.md' as DocPath)
    expect(fake.disposedIds).toContain(freshOld.sessionId)
    expect(fake.liveAgents.has(intro.sessionId)).toBe(true)

    // Self-delete with keepSessionId removes persisted binding without self-disposing mid-turn.
    await svc.deletePath(kb.id, 'archive/guides/intro.md' as DocPath, { keepSessionId: intro.sessionId })
    expect(fake.liveAgents.has(intro.sessionId)).toBe(true)

    // Creating a new KB-level fallback session must not accidentally dispose the detached kept handle.
    await svc.createNew(kb.id)
    expect(fake.liveAgents.has(intro.sessionId)).toBe(true)

    // Reopening the deleted path creates a brand new session.
    const recreated = await svc.getOrCreate(kb.id, 'archive/guides/intro.md' as DocPath)
    expect(recreated.sessionId).not.toBe(intro.sessionId)

    // Folder delete disposes remaining descendant handles.
    await svc.deletePath(kb.id, 'archive/guides' as DocPath)
    expect(fake.disposedIds).toContain(nestedPdf.sessionId)
    expect(fake.disposedIds).toContain(recreated.sessionId)

    // Plugin teardown still disposes the detached kept handle cleanly.
    await svc.disposeAll()
    expect(fake.disposedIds).toContain(intro.sessionId)

    watcher.close()
    events.close()
  })

  it('syncs per-file sessions across Host RPC doc.move, doc.delete, AI kb_move/kb_delete, and edits.revert', async () => {
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = tmpRoot
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)

    const handlers = new Map<string, RpcHandler>()
    const fake = createFakeAgentsHarness()
    ctx.provide('agents', fake.agentsService as never)
    ctx.provide('approval', {
      request: async () => 'allowed-once',
    } as never)
    ctx.provide('connection', {
      rpc: {
        handle(channel: string, handler: RpcHandler) {
          handlers.set(channel, handler)
          return () => { handlers.delete(channel) }
        },
      },
    } as never)
    ctx.provide('webServer', {} as never)

    const fork = await ctx.plugin(plugin, { defaultRoot: join(tmpRoot, 'kbs') })
    try {
      const rpc = handlers.get(KB_RPC_CHANNEL)!
      const call = async <T>(method: string, payload: unknown): Promise<T> => {
        const res = await rpc(method, payload, new AbortController().signal, { principal: { kind: 'owner' } })
        if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`)
        return res.value as T
      }

      const kb = await call<{ id: KnowledgeBaseId; rootPath: string }>(KB_RPC_METHODS.kbCreate, {
        name: 'RpcKB',
        initReadme: false,
      })
      await mkdir(join(kb.rootPath, 'notes'), { recursive: true })
      await writeFile(join(kb.rootPath, 'notes/a.md'), '# A\nhello\n')
      await writeFile(join(kb.rootPath, 'notes/b.md'), '# B\nworld\n')

      // 1. Per-file sessions via RPC
      const sessA = await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/a.md',
      })
      const sessB = await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/b.md',
      })
      expect(sessA.sessionId).not.toBe(sessB.sessionId)

      // 2. Sidebar doc.move migrates File A's session binding
      await call(KB_RPC_METHODS.docMove, {
        kbId: kb.id,
        fromPath: 'notes/a.md',
        toPath: 'notes/a-moved.md',
      })
      const sessAMoved = await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/a-moved.md',
      })
      expect(sessAMoved.sessionId).toBe(sessA.sessionId)

      // 3. AI kb_move migrates binding and edits.revert of that move migrates it back!
      const agentA = fake.liveAgents.get(sessA.sessionId)!
      const kbMoveTool = agentA.tools.get('kb_move')!
      const moveResult = await kbMoveTool.execute(
        { fromPath: 'notes/a-moved.md', toPath: 'notes/a-ai.md' },
        { agent: agentA, signal: new AbortController().signal },
      ) as { meta: { editId: string } }
      expect((await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/a-ai.md',
      })).sessionId).toBe(sessA.sessionId)

      await call(KB_RPC_METHODS.editsRevert, { editId: moveResult.meta.editId })
      expect((await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/a-moved.md',
      })).sessionId).toBe(sessA.sessionId)

      // 4. AI kb_delete removes binding without self-disposing executing session mid-turn
      const kbDeleteTool = agentA.tools.get('kb_delete')!
      await kbDeleteTool.execute(
        { path: 'notes/a-moved.md' },
        { agent: agentA, signal: new AbortController().signal },
      )
      expect(fake.liveAgents.has(sessA.sessionId)).toBe(true)
      const sessAAfterDelete = await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/a-moved.md',
      })
      expect(sessAAfterDelete.sessionId).not.toBe(sessA.sessionId)

      // 5. Sidebar doc.delete removes binding and disposes File B's owned handle
      await call(KB_RPC_METHODS.docDelete, { kbId: kb.id, path: 'notes/b.md' })
      expect(fake.disposedIds).toContain(sessB.sessionId)
      const sessBAfterDelete = await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/b.md',
      })
      expect(sessBAfterDelete.sessionId).not.toBe(sessB.sessionId)

      // 6. Post-commit session persistence failure must not fail committed doc.move / kb_move operations
      await writeFile(join(kb.rootPath, 'notes/c.md'), '# C\n')
      const sessC = await call<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'notes/c.md',
      })
      const sessionsFile = join(tmpRoot, 'storage', 'oh-my-knowledge', 'kb-sessions.json')
      await rm(sessionsFile, { force: true })
      await mkdir(sessionsFile, { recursive: true })
      const movedResult = await call<{ fromPath: DocPath; toPath: DocPath }>(KB_RPC_METHODS.docMove, {
        kbId: kb.id,
        fromPath: 'notes/c.md',
        toPath: 'notes/c-moved.md',
      })
      expect(movedResult.toPath).toBe('notes/c-moved.md')
      expect(await readFile(join(kb.rootPath, 'notes/c-moved.md'), 'utf8')).toBe('# C\n')
      expect(fake.liveAgents.has(sessC.sessionId)).toBe(true)
      await rm(sessionsFile, { recursive: true, force: true })
    } finally {
      await fork.dispose()
      await ctx.fiber.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })

  it('evicts oldest idle handles past the LRU limit without touching running agents, rolls back failed persist, and ignores path sync after disposeAll', async () => {
    const kb = await registry.createManaged({ name: 'LruKB', initReadme: false })
    const storageDir = join(tmpRoot, 'storage-lru')
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache-lru'))
    const sessionState = createTestSessionState()
    const fake = createFakeAgentsHarness()

    const root = new Context()
    root.provide('agents', fake.agentsService as never)
    const svc = new KbEditorSessionService(root, storageDir, {
      registry,
      undoLog,
      events,
      watcher,
      sessionState,
    })

    // Open 11 distinct files with file-0 actively streaming (`running`).
    const sessions: SessionId[] = []
    for (let i = 0; i < 11; i += 1) {
      const res = await svc.getOrCreate(kb.id, `notes/file-${i}.md` as DocPath)
      sessions.push(res.sessionId)
      if (i === 0) {
        fake.liveAgents.get(res.sessionId)!.status = 'running'
      }
    }

    // Running file-0 stays live; only 8 idle handles stay warm (file-1 and file-2 evicted).
    expect(fake.liveAgents.has(sessions[0]!)).toBe(true)
    expect(fake.liveAgents.has(sessions[1]!)).toBe(false)
    expect(fake.liveAgents.has(sessions[2]!)).toBe(false)
    expect(fake.liveAgents.size).toBe(9)

    // Returning to evicted file-1 seamlessly resumes the exact same persisted session.
    const resumedFile1 = await svc.getOrCreate(kb.id, 'notes/file-1.md' as DocPath)
    expect(resumedFile1.sessionId).toBe(sessions[1])
    expect(fake.liveAgents.has(sessions[1]!)).toBe(true)

    // Failed persist in renamePath/deletePath rolls back in-memory maps and preserves live handles.
    const storeFile = join(storageDir, 'kb-sessions.json')
    const savedSnapshot = await readFile(storeFile, 'utf8')
    await rm(storeFile, { force: true })
    await mkdir(storeFile, { recursive: true })
    await expect(svc.renamePath(kb.id, 'notes/file-1.md' as DocPath, 'notes/file-1-new.md' as DocPath)).rejects.toThrow()
    await expect(svc.deletePath(kb.id, 'notes/file-1.md' as DocPath)).rejects.toThrow()
    expect(fake.liveAgents.has(sessions[1]!)).toBe(true)
    // Restore file and confirm in-memory binding stayed at notes/file-1.md.
    await rm(storeFile, { recursive: true, force: true })
    await writeFile(storeFile, savedSnapshot)
    expect((await svc.getOrCreate(kb.id, 'notes/file-1.md' as DocPath)).sessionId).toBe(sessions[1])

    // Quiescent teardown: renamePath and deletePath are no-ops after disposeAll() and write nothing to disk.
    await svc.disposeAll()
    await rm(storeFile, { force: true })
    await svc.renamePath(kb.id, 'notes/file-1.md' as DocPath, 'notes/file-1-after-dispose.md' as DocPath)
    await svc.deletePath(kb.id, 'notes/file-1.md' as DocPath)
    await expect(readFile(storeFile, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })

    watcher.close()
    events.close()
  })
})
