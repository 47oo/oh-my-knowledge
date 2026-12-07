import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { Session, type SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { KbEditorSessionService } from '../../src/agent/kb-session.ts'
import { KbSessionStateService } from '../../src/agent/projection.ts'
import { saveMarkdownImage, serveMarkdownAsset } from '../../src/host/assets.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KbUndoLog } from '../../src/host/undo-log.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'

const TINY_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

describe('Code review security & lifecycle regressions', () => {
  let tmpRoot: string
  let registry: KnowledgeBaseRegistry
  let config: ReturnType<typeof resolveKnowledgeConfig>

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'omk-review-'))
    config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('closes active SSE streams and stops timers when KnowledgeEventBus.close() runs', async () => {
    const bus = new KnowledgeEventBus()
    const ac = new AbortController()
    const res = bus.createSseResponse(new Request('http://localhost/api/oh-my-knowledge/events', { signal: ac.signal }))
    const reader = res.body!.getReader()

    // First chunk is the initial ": connected" heartbeat
    const first = await reader.read()
    expect(first.done).toBe(false)

    bus.emit({ type: 'kb/changed', reason: 'created', kbId: 'kb_1' as KnowledgeBaseId })
    const second = await reader.read()
    expect(new TextDecoder().decode(second.value)).toContain('"kb/changed"')

    bus.close()
    const end = await reader.read()
    expect(end.done).toBe(true)
  })

  it('rejects malformed percent-encoding in serveMarkdownAsset with kb/bad-request', async () => {
    const kb = await registry.createManaged({ name: 'Assets', initReadme: false })
    await expect(
      serveMarkdownAsset(kb, 'note.md', 'assets/%E0%A4%A.png', new Request('http://localhost/asset')),
    ).rejects.toMatchObject({ code: 'kb/bad-request' })
  })

  it('rejects saving a Markdown image when assetsDir is a symlink escaping KB root', async () => {
    const kb = await registry.createManaged({ name: 'SymlinkCheck', initReadme: false })
    const outsideDir = join(tmpRoot, 'outside')
    await mkdir(outsideDir, { recursive: true })
    await symlink(outsideDir, join(kb.rootPath, kb.assetsDir))

    await expect(
      saveMarkdownImage(kb, config, {
        docPath: 'note.md',
        filename: 'shot.png',
        mimeType: 'image/png',
        bytes: TINY_PNG,
      }),
    ).rejects.toMatchObject({ code: 'kb/path-outside-root' })
  })

  it('disposes ProjectionHandle cleanly even if register() resolves after Cordis fiber unload', async () => {
    let resolveRegister: ((handle: { stateOf: () => never; dispose: () => Promise<void> }) => void) | undefined
    let disposedCount = 0

    const root = new Context()
    root.provide('sessionProjections' as never, {
      register: () => new Promise((resolve) => {
        resolveRegister = resolve as typeof resolveRegister
      }),
    } as never)

    const svc = new KbSessionStateService()
    const fork = await root.plugin((ctx) => {
      svc.register(ctx)
    })

    // Unload BEFORE register() settles
    await fork.dispose()
    expect(resolveRegister).toBeTypeOf('function')

    resolveRegister!({
      stateOf: () => { throw new Error('unused') },
      dispose: async () => { disposedCount += 1 },
    })

    await new Promise(resolve => setTimeout(resolve, 20))
    expect(disposedCount).toBe(1)
  })

  it('deduplicates concurrent KbEditorSessionService.getOrCreate calls and serializes KbUndoLog writes', async () => {
    const kb = await registry.createManaged({ name: 'Concurrent', initReadme: false })
    const root = new Context()
    let createdCount = 0
    const liveAgents = new Map<SessionId, { session: Session; ctx: Context }>()

    root.provide('agents', {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (opts: { sessionId: SessionId; setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => void }) => {
        createdCount += 1
        await new Promise(resolve => setTimeout(resolve, 25))
        const session = Session.create(opts.sessionId)
        const agentCtx = new Context()
        const agent = { session, ctx: agentCtx }
        opts.setup?.(agentCtx, agent)
        liveAgents.set(opts.sessionId, agent)
        return {
          agent,
          dispose: async () => { liveAgents.delete(opts.sessionId) },
        }
      },
      resume: async () => { throw new Error('not persisted') },
    } as never)

    const undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const sessionState = new KbSessionStateService()

    let r1!: { sessionId: SessionId }
    let r2!: { sessionId: SessionId }
    const fork = await root.plugin(async (ctx) => {
      sessionState.register(ctx)
      const svc = new KbEditorSessionService(ctx, join(tmpRoot, 'storage'), {
        registry,
        undoLog,
        events,
        watcher,
        sessionState,
      })
      ctx.effect(() => () => svc.disposeAll())
      ;[r1, r2] = await Promise.all([svc.getOrCreate(kb.id), svc.getOrCreate(kb.id)])
    })

    expect(createdCount).toBe(1)
    expect(r1.sessionId).toBe(r2.sessionId)

    // Verify concurrent undoLog.record calls persist every entry without losing writes
    const entries = await Promise.all(
      Array.from({ length: 6 }, (_, i) => undoLog.record({
        kbId: kb.id,
        op: 'edit',
        path: `note-${i}.md` as DocPath,
        beforeContent: 'before',
        afterContent: 'after',
      })),
    )
    for (const item of entries) {
      expect((await undoLog.get(item.editId)).path).toBe(item.path)
    }

    watcher.close()
    events.close()
    await fork.dispose()
    expect(liveAgents.size).toBe(0)
  })

  it('refuses relocating rootPath on managed KBs and prevents arbitrary directory deletion', async () => {
    const managed = await registry.createManaged({ name: 'Protected', initReadme: false })
    const outsideDir = join(tmpRoot, 'important-user-dir')
    await mkdir(outsideDir, { recursive: true })

    await expect(
      registry.update(managed.id, { rootPath: outsideDir }),
    ).rejects.toMatchObject({ code: 'kb/bad-request' })
  })

  it('queues pending bindings for draft sessions and persists them when session/created fires', async () => {
    const root = new Context()
    const svc = new KbSessionStateService()
    const fork = await root.plugin((ctx) => {
      svc.register(ctx)
    })

    const draftId = 'sess_draft_1' as SessionId
    const queued = svc.setPendingBindings(draftId, ['kb_a' as KnowledgeBaseId, 'kb_b' as KnowledgeBaseId])
    expect(queued.kbIds).toEqual(['kb_a', 'kb_b'])

    const session = Session.create(draftId)
    root.emit('session/created', session)
    expect(svc.stateOf(session).kbIds).toEqual(['kb_a', 'kb_b'])

    await fork.dispose()
  })

  it('isolates KB editor agent tools via tools.restrict and wires kb_delete to ctx.approval', async () => {
    const kb = await registry.createManaged({ name: 'Isolated', initReadme: false })
    const root = new Context()
    const restrictions: unknown[] = []
    const registeredTools = new Map<string, { execute: (args: unknown, exec: unknown) => Promise<unknown> }>()
    const approvalCalls: Array<{ toolName: string }> = []

    root.provide('approval' as never, {
      request: async (req: { toolName: string }) => {
        approvalCalls.push({ toolName: req.toolName })
        return 'rejected'
      },
    } as never)

    const liveAgents = new Map<SessionId, { session: Session; ctx: Context }>()
    root.provide('agents', {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (opts: { sessionId: SessionId; setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => void }) => {
        const session = Session.create(opts.sessionId)
        const agentCtx = new Context()
        agentCtx.provide('tools' as never, {
          restrict: (filter: unknown) => {
            restrictions.push(filter)
            return () => {}
          },
          register: (tool: { name: string; execute: (args: unknown, exec: unknown) => Promise<unknown> }) => {
            registeredTools.set(tool.name, tool)
            return () => { registeredTools.delete(tool.name) }
          },
        } as never)
        const agent = { session, ctx: agentCtx }
        liveAgents.set(opts.sessionId, agent)
        opts.setup?.(agentCtx, agent)
        return {
          agent,
          dispose: async () => { liveAgents.delete(opts.sessionId) },
        }
      },
      resume: async () => { throw new Error('not persisted') },
    } as never)

    const undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const sessionState = new KbSessionStateService()

    const fork = await root.plugin(async (ctx) => {
      sessionState.register(ctx)
      const svc = new KbEditorSessionService(ctx, join(tmpRoot, 'storage'), {
        registry,
        undoLog,
        events,
        watcher,
        sessionState,
      })
      await svc.getOrCreate(kb.id)
      ctx.effect(() => () => svc.disposeAll())
    })

    expect(restrictions.length).toBeGreaterThan(0)
    expect(registeredTools.has('kb_delete')).toBe(true)

    const { writeFile } = await import('node:fs/promises')
    await writeFile(join(kb.rootPath, 'target.md'), '# Target\n')
    const kbDelete = registeredTools.get('kb_delete')!
    await expect(
      kbDelete.execute({ path: 'target.md', confirmed: true }, { signal: new AbortController().signal, callId: 'c1' }),
    ).rejects.toMatchObject({ code: 'KB_DELETE_UNCONFIRMED' })
    expect(approvalCalls).toEqual([{ toolName: 'kb_delete' }])

    watcher.close()
    events.close()
    await fork.dispose()
    expect(liveAgents.size).toBe(0)
  })

  it('writes non-null object payloads for cleared editor-context records so DSH conversation indexers never crash', async () => {
    const { Session } = await import('@deepseek-ai/dsh-session')
    const { createKbProjection, KbSessionStateService } = await import('../../src/agent/projection.ts')
    const session = Session.create('session-ctx-null-test' as never)
    const svc = new KbSessionStateService()
    const def = createKbProjection()

    svc.setEditorContext(session, { path: 'notes/a.md', fileKind: 'markdown' })
    svc.setEditorContext(session, null)

    let folded = def.init()
    const recorded = session.snapshotEvents()
    expect(recorded.length).toBeGreaterThanOrEqual(2)
    for (const event of recorded) {
      expect(typeof event.data).toBe('object')
      expect(event.data).not.toBeNull()
      folded = def.apply(folded, event)
    }
    expect(folded.editorContext).toBeNull()
  })

  it('uses single-brace {name} interpolation placeholders compatible with @deepseek-ai/dsh-client-locale', async () => {
    const { en, zh } = await import('../../src/client/locales.ts')
    for (const [localeName, dict] of [['en', en], ['zh', zh]] as const) {
      for (const [key, value] of Object.entries(dict)) {
        expect(value, `${localeName}.${key} must not contain double-brace placeholders`).not.toMatch(/\{\{.*\}\}/)
      }
    }
  })
})
