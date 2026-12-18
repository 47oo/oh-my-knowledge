import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestSession, createTestSessionState } from '../session.ts'
import { KbEditorSessionService } from '../../src/agent/kb-session.ts'
import { installMainChatQaBinding } from '../../src/agent/qa-binding.ts'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KbUndoLog } from '../../src/host/undo-log.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'
import { LocalKnowledgeIndex } from '../../src/search/local-index.ts'

describe('KB AI editor conversation parity with regular chat', () => {
  let tmpRoot: string
  let registry: KnowledgeBaseRegistry
  let config: ReturnType<typeof resolveKnowledgeConfig>

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'omk-editor-parity-'))
    config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('mounts DSH default agentPreset on create and upgrades legacy minimal sessions on resume without restricting tools', async () => {
    const kb = await registry.createManaged({ name: 'MainKB', initReadme: false })
    const root = new Context()
    const mountCalls: Array<{ presetId: string | undefined; hasTools: boolean }> = []
    const createMetas: Array<Record<string, unknown> | undefined> = []
    const persistedSessions = new Map<SessionId, Session>()
    const liveAgents = new Map<SessionId, { session: Session; ctx: Context }>()

    root.provide('agentPresets' as never, {
      resolve: async (id?: string) => ({ id: id ?? 'standard' }),
      mount: async (agentCtx: Context, id?: string) => {
        mountCalls.push({ presetId: id, hasTools: agentCtx.get('tools') !== undefined })
        return { id: id ?? 'standard' }
      },
    } as never)

    root.provide('agents', {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (opts: {
        sessionId: SessionId
        meta?: Record<string, unknown>
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => Promise<void> | void
      }) => {
        createMetas.push(opts.meta)
        const session = await createTestSession(opts.sessionId, opts.meta)
        persistedSessions.set(opts.sessionId, session)
        const agentCtx = new Context()
        const registered: string[] = []
        agentCtx.provide('tools' as never, {
          restrict: () => { throw new Error('tools.restrict must not be called for KB editor sessions') },
          register: (tool: { name: string }) => {
            registered.push(tool.name)
            return () => {}
          },
        } as never)
        const agent = { session, ctx: agentCtx }
        await opts.setup?.(agentCtx, agent)
        liveAgents.set(opts.sessionId, agent)
        return { agent, dispose: async () => { liveAgents.delete(opts.sessionId) } }
      },
      resume: async (opts: {
        resumeSessionId: SessionId
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => Promise<void> | void
      }) => {
        const session = persistedSessions.get(opts.resumeSessionId)
        if (session === undefined) throw new Error('not found')
        const agentCtx = new Context()
        agentCtx.provide('tools' as never, {
          restrict: () => { throw new Error('tools.restrict must not be called on resume') },
          register: () => () => {},
        } as never)
        const agent = { session, ctx: agentCtx }
        await opts.setup?.(agentCtx, agent)
        liveAgents.set(opts.resumeSessionId, agent)
        return { agent, dispose: async () => { liveAgents.delete(opts.resumeSessionId) } }
      },
    } as never)

    const storageDir = join(tmpRoot, 'storage')
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    const sessionState = createTestSessionState()

    // Pre-seed a legacy `minimal` KB editor session on disk to simulate upgrading an existing user.
    const legacyId = 'session-legacy-minimal' as SessionId
    const legacySession = await createTestSession(legacyId, { agentPreset: 'minimal', cwd: kb.rootPath })
    sessionState.markEditorSession(legacySession, kb.id)
    persistedSessions.set(legacyId, legacySession)
    await (await import('node:fs/promises')).mkdir(storageDir, { recursive: true })
    await writeFile(
      join(storageDir, 'kb-sessions.json'),
      JSON.stringify({ version: 1, activeByKb: { [kb.id]: legacyId }, historyByKb: { [kb.id]: [legacyId] } }),
    )

    const fork = await root.plugin(async (ctx) => {
      sessionState.listen(ctx)
      const svc = new KbEditorSessionService(ctx, storageDir, {
        registry,
        undoLog,
        events,
        watcher,
        sessionState,
      })
      ctx.effect(() => () => svc.disposeAll())

      // 1. Resuming legacy minimal session mounts the current default preset (`standard`).
      const resumed = await svc.getOrCreate(kb.id)
      expect(resumed.sessionId).toBe(legacyId)
      expect(mountCalls).toHaveLength(1)
      expect(mountCalls[0]!.presetId).toBe('standard')

      // 2. Creating a brand new editor session sets meta.agentPreset = 'standard' and mounts it.
      const created = await svc.createNew(kb.id)
      expect(created.sessionId).not.toBe(legacyId)
      expect(createMetas[0]?.agentPreset).toBe('standard')
      expect(createMetas[0]?.origin).toBe('side')
      expect(mountCalls).toHaveLength(2)
      expect(mountCalls[1]!.presetId).toBe('standard')
    })

    watcher.close()
    events.close()
    await fork.dispose()
  })

  it('pins editorKbId while allowing extra read-only KBs and suppresses sidechat:policy in kb-editor mode', async () => {
    const primaryKb = await registry.createManaged({ name: 'PrimaryKB', initReadme: false })
    const refKb = await registry.createManaged({ name: 'ReferenceKB', tags: ['spec'], initReadme: false })
    await registry.preload()

    const sessionState = createTestSessionState()
    const editorSession = await createTestSession('session-editor-multi' as SessionId, { origin: 'side' as never })
    sessionState.markEditorSession(editorSession, primaryKb.id)

    // Even if caller passes only [refKb.id], primaryKb.id stays pinned first!
    const nextState = sessionState.setBindings(editorSession, [refKb.id])
    expect(nextState.mode).toBe('kb-editor')
    expect(nextState.editorKbId).toBe(primaryKb.id)
    expect(nextState.kbIds).toEqual([primaryKb.id, refKb.id])

    // Clearing bindings still preserves primaryKb.id.
    const clearedState = sessionState.setBindings(editorSession, [])
    expect(clearedState.kbIds).toEqual([primaryKb.id])

    // Re-attach refKb and verify systemPrompt context + sidechat:policy suppression.
    sessionState.setBindings(editorSession, [primaryKb.id, refKb.id])

    const root = new Context()
    let registeredContextText: ((input: { agent?: { session: Session } }) => string) | undefined
    root.provide('tools' as never, {
      register: () => () => {},
    } as never)
    root.provide('systemPrompt' as never, {
      context: (opts: { text: (input: { agent?: { session: Session } }) => string }) => {
        registeredContextText = opts.text
        return () => {}
      },
    } as never)

    const extractor = new SourceExtractorService(join(tmpRoot, 'cache'), config)
    const searchIndex = new LocalKnowledgeIndex(registry, extractor)

    const fork = await root.plugin((ctx) => {
      installMainChatQaBinding(ctx, {
        registry,
        extractor,
        searchIndex,
        sessionState,
      })
    })

    expect(registeredContextText).toBeDefined()
    const promptText = registeredContextText!({ agent: { session: editorSession } })
    expect(promptText).toContain('PrimaryKB')
    expect(promptText).toContain('Additional Attached Knowledge Bases (Read-Only Reference)')
    expect(promptText).toContain('ReferenceKB')
    expect(promptText).toContain('skills, MCP, external plugins')

    // Verify `system-prompt/assemble` suppresses `sidechat:policy` for kb-editor sessions
    // while leaving ordinary non-kb-editor side sessions untouched.
    const editorAssembly = {
      sections: [
        { name: 'sidechat:policy', text: 'Read-only sidechat default', replacement: 'Old retirement' },
        { name: 'other', text: 'Keep me', replacement: '' },
      ],
    }
    await root.waterfall(
      'system-prompt/assemble' as never,
      editorAssembly as never,
      { session: editorSession } as never,
      (() => Promise.resolve(editorAssembly)) as never,
    )
    expect(editorAssembly.sections[0]).toEqual({ name: 'sidechat:policy', text: '', replacement: '' })
    expect(editorAssembly.sections[1]!.text).toBe('Keep me')

    const ordinarySideSession = await createTestSession('session-ordinary-side' as SessionId, { origin: 'side' as never })
    const ordinaryAssembly = {
      sections: [
        { name: 'sidechat:policy', text: 'Read-only sidechat default', replacement: '' },
      ],
    }
    await root.waterfall(
      'system-prompt/assemble' as never,
      ordinaryAssembly as never,
      { session: ordinarySideSession } as never,
      (() => Promise.resolve(ordinaryAssembly)) as never,
    )
    expect(ordinaryAssembly.sections[0]!.text).toBe('Read-only sidechat default')

    await fork.dispose()
  })
})
