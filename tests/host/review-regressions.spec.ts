import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestSession, createTestSessionState } from '../session.ts'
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

  it('waits for a late projection handle on unload and rejects failed registration', async () => {
    const pending = Promise.withResolvers<{ dispose(): Promise<void> }>()
    const started = Promise.withResolvers<void>()
    let disposed = 0
    const root = new Context()
    root.provide('sessionProjections', { register() {
      started.resolve()
      return pending.promise
    } } as never)
    const registration = KbSessionStateService.register(root)
    await started.promise
    const unloading = root.fiber.dispose()
    pending.resolve({ dispose: async () => { disposed++ } })
    await expect(registration).rejects.toMatchObject({ name: 'AbortError' })
    await unloading
    expect(disposed).toBe(1)

    const broken = new Context()
    broken.provide('sessionProjections', { register: async () => { throw new Error('invalid projection') } } as never)
    await expect(KbSessionStateService.register(broken)).rejects.toThrow('invalid projection')
    await broken.fiber.dispose()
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
        const session = await createTestSession(opts.sessionId)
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
    const sessionState = createTestSessionState()

    let editor!: KbEditorSessionService
    let r1!: { sessionId: SessionId }
    let r2!: { sessionId: SessionId }
    const fork = await root.plugin(async (ctx) => {
      sessionState.listen(ctx)
      const svc = new KbEditorSessionService(ctx, join(tmpRoot, 'storage'), {
        registry,
        undoLog,
        events,
        watcher,
        sessionState,
      })
      ctx.effect(() => () => svc.disposeAll())
      editor = svc
      ;[r1, r2] = await Promise.all([svc.getOrCreate(kb.id), svc.getOrCreate(kb.id)])
    })

    expect(createdCount).toBe(1)
    expect(r1.sessionId).toBe(r2.sessionId)

    for (let i = 0; i < 20; i++) await editor.createNew(kb.id)
    expect(liveAgents.size).toBeLessThanOrEqual(20)
    await editor.disposeForKnowledgeBase(kb.id)
    expect(liveAgents.size).toBe(0)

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

  it('persists draft bindings after the store completes its read-only creation announcement', async (t) => {
    const root = new Context()
    t.onTestFinished(() => root.fiber.dispose())
    await root.plugin(MemorySessionDataService)
    await root.plugin(SessionStore)
    await root.plugin(SessionProjectionRegistry)
    const svc = await KbSessionStateService.register(root)

    const draftId = 'sess_draft_1' as SessionId
    const queued = svc.setPendingBindings(draftId, ['kb_a' as KnowledgeBaseId, 'kb_b' as KnowledgeBaseId])
    expect(queued.kbIds).toEqual(['kb_a', 'kb_b'])

    const session = await createLiveSession(root, { id: draftId })
    expect(session.snapshotEvents()).toHaveLength(0)
    await root.serial('agent/created', { agent: { session }, source: 'startup' } as never)
    expect(session.snapshotEvents()).toMatchObject([{
      type: 'plugin:oh-my-knowledge/bindings',
      data: { kbIds: ['kb_a', 'kb_b'] },
    }])
    expect(svc.stateOf(session).kbIds).toEqual(['kb_a', 'kb_b'])
    for (const ids of [[], ['kb_b' as KnowledgeBaseId]]) {
      const id = ('draft_' + ids.length) as SessionId
      svc.setPendingBindings(id, ['kb_a' as KnowledgeBaseId])
      const live = await createLiveSession(root, { id })
      svc.setBindings(live, ids)
      await root.serial('agent/created', { agent: { session: live }, source: 'startup' } as never)
      expect(svc.stateOf(live).kbIds).toEqual(ids)
    }
  })

  it('overlays KB editor write tools without restricting inherited tools and wires kb_delete to ctx.approval', async () => {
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
      create: async (opts: { sessionId: SessionId; setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => Promise<void> | void }) => {
        const session = await createTestSession(opts.sessionId)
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
        await opts.setup?.(agentCtx, agent)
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
    const sessionState = createTestSessionState()

    const fork = await root.plugin(async (ctx) => {
      sessionState.listen(ctx)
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

    // External plugins, skills, MCP, and standard preset tools stay unrestricted.
    expect(restrictions).toEqual([])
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
    const { createKbProjection, KbSessionStateService } = await import('../../src/agent/projection.ts')
    const session = await createTestSession('session-ctx-null-test' as SessionId)
    const svc = createTestSessionState()
    const def = createKbProjection(svc.records)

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

  it('falls back to omitting session origin on DSH <=0.2.2 when origin "side" is rejected, while keeping origin "side" on DSH >=0.2.3', async () => {
    const kb = await registry.createManaged({ name: 'OriginCompat', initReadme: false })

    // 1. DSH <=0.2.2 host rejects origin: 'side' with 'session header origin must be "subagent"'
    const legacyRoot = new Context()
    const legacyCreateMetas: Array<Record<string, unknown> | undefined> = []
    const legacyAgents = new Map<SessionId, { session: Session; ctx: Context }>()

    legacyRoot.provide('agents', {
      get: (id: SessionId) => legacyAgents.get(id),
      create: async (opts: {
        sessionId: SessionId
        meta?: Record<string, unknown>
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => void
      }) => {
        legacyCreateMetas.push(opts.meta)
        if (opts.meta?.origin !== undefined && opts.meta.origin !== 'subagent') {
          throw new Error('session header origin must be "subagent"')
        }
        const session = await createTestSession(opts.sessionId, opts.meta)
        const agentCtx = new Context()
        const agent = { session, ctx: agentCtx }
        await opts.setup?.(agentCtx, agent)
        legacyAgents.set(opts.sessionId, agent)
        return { agent, dispose: async () => { legacyAgents.delete(opts.sessionId) } }
      },
      resume: async () => { throw new Error('not persisted') },
    } as never)

    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache-legacy'))
    const sessionState = createTestSessionState()

    const legacyFork = await legacyRoot.plugin(async (ctx) => {
      sessionState.listen(ctx)
      const svc = new KbEditorSessionService(ctx, join(tmpRoot, 'storage-legacy'), {
        registry,
        undoLog,
        events,
        watcher,
        sessionState,
      })
      ctx.effect(() => () => svc.disposeAll())

      const first = await svc.getOrCreate(kb.id)
      const firstAgent = legacyAgents.get(first.sessionId)
      expect(firstAgent).toBeDefined()
      expect(firstAgent!.session.header.origin).toBeUndefined()
      expect(firstAgent!.session.header.agentPreset).toBeUndefined()
      expect(sessionState.stateOf(firstAgent!.session).mode).toBe('kb-editor')

      // Subsequent createNew remembers that side origin is unsupported and skips the throwing attempt.
      const second = await svc.createNew(kb.id)
      const secondAgent = legacyAgents.get(second.sessionId)
      expect(secondAgent!.session.header.origin).toBeUndefined()
      expect(legacyCreateMetas.map(meta => meta?.origin)).toEqual(['side', undefined, undefined])
    })

    // 2. DSH >=0.2.3 host accepts origin: 'side' directly
    const modernRoot = new Context()
    const modernCreateMetas: Array<Record<string, unknown> | undefined> = []
    const modernAgents = new Map<SessionId, { session: Session; ctx: Context }>()

    modernRoot.provide('agents', {
      get: (id: SessionId) => modernAgents.get(id),
      create: async (opts: {
        sessionId: SessionId
        meta?: Record<string, unknown>
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => void
      }) => {
        modernCreateMetas.push(opts.meta)
        const session = await createTestSession(opts.sessionId, opts.meta)
        const agentCtx = new Context()
        const agent = { session, ctx: agentCtx }
        opts.setup?.(agentCtx, agent)
        modernAgents.set(opts.sessionId, agent)
        return { agent, dispose: async () => { modernAgents.delete(opts.sessionId) } }
      },
      resume: async () => { throw new Error('not persisted') },
    } as never)

    const modernSessionState = createTestSessionState()
    const modernFork = await modernRoot.plugin(async (ctx) => {
      modernSessionState.listen(ctx)
      const svc = new KbEditorSessionService(ctx, join(tmpRoot, 'storage-modern'), {
        registry,
        undoLog,
        events,
        watcher,
        sessionState: modernSessionState,
      })
      ctx.effect(() => () => svc.disposeAll())

      const created = await svc.getOrCreate(kb.id)
      expect(modernAgents.get(created.sessionId)?.session.header.origin).toBe('side')
      expect(modernCreateMetas.map(meta => meta?.origin)).toEqual(['side'])
    })

    watcher.close()
    events.close()
    await legacyFork.dispose()
    await modernFork.dispose()
  })

  it('passes live agentDefaultModel agentOptions and installs model-selection notices on both create and resume', async () => {
    const kb = await registry.createManaged({ name: 'DefaultModelKb', initReadme: false })

    let currentModel: { provider: string; model: string; reasoningEffort?: string } = {
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: 'medium',
    }

    const createOptionsSeen: Array<Record<string, unknown> | undefined> = []
    const resumeOptionsSeen: Array<Record<string, unknown> | undefined> = []
    const preStepListeners: Array<Context> = []

    const storageDir = join(tmpRoot, 'storage-default-model')
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache-default-model'))

    // Phase 1: create a new KB editor session and verify agentOptions getters track agentDefaultModel live
    const root1 = new Context()
    const agents1 = new Map<SessionId, { session: Session; ctx: Context }>()
    root1.provide('agentDefaultModel' as never, {
      currentSelection: () => ({ ...currentModel }),
    } as never)
    root1.provide('agents', {
      get: (id: SessionId) => agents1.get(id),
      create: async (opts: {
        sessionId: SessionId
        agentOptions?: Record<string, unknown>
        meta?: Record<string, unknown>
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => void
      }) => {
        createOptionsSeen.push(opts.agentOptions)
        const session = await createTestSession(opts.sessionId)
        const agentCtx = new Context()
        const origOn = agentCtx.on.bind(agentCtx)
        agentCtx.on = ((name: string, ...rest: unknown[]) => {
          if (name === 'agent/pre-step') preStepListeners.push(agentCtx)
          return (origOn as (...args: unknown[]) => () => void)(name, ...rest)
        }) as typeof agentCtx.on
        const agent = { session, ctx: agentCtx }
        opts.setup?.(agentCtx, agent)
        agents1.set(opts.sessionId, agent)
        return { agent, dispose: async () => { agents1.delete(opts.sessionId) } }
      },
      resume: async () => { throw new Error('unexpected resume') },
    } as never)

    let createdSessionId: SessionId | undefined
    const sessionState1 = createTestSessionState()
    const fork1 = await root1.plugin(async (ctx) => {
      sessionState1.listen(ctx)
      const svc = new KbEditorSessionService(ctx, storageDir, {
        registry,
        undoLog,
        events,
        watcher,
        sessionState: sessionState1,
      })
      ctx.effect(() => () => svc.disposeAll())
      createdSessionId = (await svc.getOrCreate(kb.id)).sessionId
    })

    expect(createOptionsSeen).toHaveLength(1)
    expect(createOptionsSeen[0]).toBeDefined()
    expect(createOptionsSeen[0]?.provider).toBe('deepseek')
    expect(createOptionsSeen[0]?.model).toBe('deepseek-chat')
    expect(createOptionsSeen[0]?.reasoningEffort).toBe('medium')

    // Changing default model dynamically is observed through the live getters (matching SessionController)
    currentModel = { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' }
    expect(createOptionsSeen[0]?.model).toBe('deepseek-reasoner')
    expect(createOptionsSeen[0]?.reasoningEffort).toBe('high')
    expect(preStepListeners).toHaveLength(1)

    await fork1.dispose()

    // Phase 2: simulate Host restart and verify agents.resume also receives live agentOptions and installs model selection
    const root2 = new Context()
    const agents2 = new Map<SessionId, { session: Session; ctx: Context }>()
    root2.provide('agentDefaultModel' as never, {
      currentSelection: () => ({ ...currentModel }),
    } as never)
    root2.provide('agents', {
      get: (id: SessionId) => agents2.get(id),
      create: async () => { throw new Error('unexpected create on resume') },
      resume: async (opts: {
        resumeSessionId: SessionId
        agentOptions?: Record<string, unknown>
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => void
      }) => {
        resumeOptionsSeen.push(opts.agentOptions)
        const session = await createTestSession(opts.resumeSessionId)
        const agentCtx = new Context()
        const origOn = agentCtx.on.bind(agentCtx)
        agentCtx.on = ((name: string, ...rest: unknown[]) => {
          if (name === 'agent/pre-step') preStepListeners.push(agentCtx)
          return (origOn as (...args: unknown[]) => () => void)(name, ...rest)
        }) as typeof agentCtx.on
        const agent = { session, ctx: agentCtx }
        opts.setup?.(agentCtx, agent)
        agents2.set(opts.resumeSessionId, agent)
        return { agent, dispose: async () => { agents2.delete(opts.resumeSessionId) } }
      },
    } as never)

    const sessionState2 = createTestSessionState()
    const fork2 = await root2.plugin(async (ctx) => {
      sessionState2.listen(ctx)
      const svc = new KbEditorSessionService(ctx, storageDir, {
        registry,
        undoLog,
        events,
        watcher,
        sessionState: sessionState2,
      })
      ctx.effect(() => () => svc.disposeAll())
      const resumed = await svc.getOrCreate(kb.id)
      expect(resumed.sessionId).toBe(createdSessionId)
    })

    expect(resumeOptionsSeen).toHaveLength(1)
    expect(resumeOptionsSeen[0]?.provider).toBe('deepseek')
    expect(resumeOptionsSeen[0]?.model).toBe('deepseek-reasoner')
    expect(resumeOptionsSeen[0]?.reasoningEffort).toBe('high')
    expect(preStepListeners).toHaveLength(2)

    watcher.close()
    events.close()
    await fork2.dispose()
  })
})
