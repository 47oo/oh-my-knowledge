import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as plugin from '../../src/index.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KbError } from '../../src/host/errors.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { FileVersionStore } from '../../src/host/version-store.ts'
import {
  KB_FETCH_ROUTES,
  KB_RPC_CHANNEL,
  KB_RPC_METHODS,
  type FileVersionsListResult,
} from '../../src/shared/protocol.ts'
import type { DocPath, KnowledgeBaseId } from '../../src/shared/types.ts'
import { createTestSession } from '../session.ts'

describe('FileVersionStore & Host version history integration', () => {
  let tmpRoot: string
  let registry: KnowledgeBaseRegistry
  let config: ReturnType<typeof resolveKnowledgeConfig>

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'omk-versions-'))
    config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('retains up to 5 versions per file, deduplicates and GCs orphan blobs, and supports binary files without touching KB folders', async () => {
    const kb = await registry.createManaged({ name: 'DocsKB', initReadme: false })
    const versionsDir = join(tmpRoot, 'storage', 'versions')
    let clock = 1_700_000_000_000
    const store = new FileVersionStore({
      getVersionsDir: () => versionsDir,
      getMaxVersions: () => 5,
      autoCoalesceMs: 300_000,
      maxFileBytes: 5 * 1024 * 1024,
      now: () => {
        clock += 1000
        return clock
      },
    })

    // Capture 7 distinct Markdown versions for notes/a.md.
    const hashes: string[] = []
    for (let i = 1; i <= 7; i += 1) {
      const outcome = await store.captureSnapshot({
        kbId: kb.id,
        path: 'notes/a.md',
        bytes: Buffer.from(`# 版本 ${i}\nHello version ${i}\n`, 'utf8'),
        source: 'manual-save',
      })
      expect(outcome?.created).toBe(true)
      hashes.push(outcome!.entry.hash)
    }

    // Also pin version #1's content on another file so its blob stays referenced after eviction from a.md.
    await store.captureSnapshot({
      kbId: kb.id,
      path: 'notes/shared.md',
      bytes: Buffer.from('# 版本 1\nHello version 1\n', 'utf8'),
      source: 'snapshot',
    })

    // Capture a newer version on a.md that triggers eviction of #2 (already evicted) and verify GC.
    const listed = await store.listVersions(kb.id, 'notes/a.md')
    expect(listed.maxVersions).toBe(5)
    expect(listed.versions).toHaveLength(5)
    expect(listed.versions.map(v => v.hash)).toEqual([
      hashes[6],
      hashes[5],
      hashes[4],
      hashes[3],
      hashes[2],
    ])
    // Markdown stats are persisted on each snapshot entry.
    expect(listed.versions[0]!.words).toBeGreaterThan(0)
    expect(listed.versions[0]!.lines).toBe(3)

    // Evicted #2 blob is garbage-collected, while #1 blob still exists because notes/shared.md references it.
    const blobs = await readdir(join(versionsDir, 'blobs'))
    expect(blobs).not.toContain(`${hashes[1]}.gz`)
    expect(blobs).toContain(`${hashes[0]}.gz`)
    expect(blobs).toContain(`${hashes[6]}.gz`)

    // Read decoded UTF-8 content back cleanly.
    const readV7 = await store.readVersion(kb.id, 'notes/a.md', listed.versions[0]!.versionId)
    expect(readV7.content).toBe('# 版本 7\nHello version 7\n')

    // Binary PDF snapshot stores raw .bin blob and returns content: null on readVersion.
    const pdfV1 = Buffer.from('%PDF-1.7\n%binary-v1\x00\x01\x02', 'binary')
    const pdfCaptured = await store.captureSnapshot({
      kbId: kb.id,
      path: 'refs/manual.pdf',
      bytes: pdfV1,
      source: 'upload-overwrite',
    })
    expect(pdfCaptured?.entry.encoding).toBe('binary')
    const pdfRead = await store.readVersion(kb.id, 'refs/manual.pdf', pdfCaptured!.entry.versionId)
    expect(pdfRead.content).toBeNull()

    // User KB directory remains 100% pure-file (no hidden version metadata inside kb.rootPath).
    expect(await readdir(kb.rootPath)).toEqual([])

    await store.dispose()
  })

  it('coalesces auto-saves within the window, deduplicates unchanged hashes, and captures explicit boundaries immediately', async () => {
    const kb = await registry.createManaged({ name: 'CoalesceKB', initReadme: false })
    const versionsDir = join(tmpRoot, 'versions-coalesce')
    let clock = 1_700_000_000_000
    const store = new FileVersionStore({
      getVersionsDir: () => versionsDir,
      getMaxVersions: () => 5,
      autoCoalesceMs: 300_000,
      maxFileBytes: 1024 * 1024,
      now: () => clock,
    })

    // First auto-save records pre-edit baseline V0.
    const auto1 = await store.captureSnapshot({
      kbId: kb.id,
      path: 'note.md',
      bytes: Buffer.from('V0', 'utf8'),
      source: 'auto-save',
    })
    expect(auto1?.created).toBe(true)

    // Second auto-save 10s later is coalesced (returns null) so 800ms typing bursts do not burn the 5 slots.
    clock += 10_000
    const auto2 = await store.captureSnapshot({
      kbId: kb.id,
      path: 'note.md',
      bytes: Buffer.from('V1-typing', 'utf8'),
      source: 'auto-save',
    })
    expect(auto2).toBeNull()

    // Explicit manual save within the 5-minute window is captured immediately.
    clock += 5_000
    const manual1 = await store.captureSnapshot({
      kbId: kb.id,
      path: 'note.md',
      bytes: Buffer.from('V2-manual', 'utf8'),
      source: 'manual-save',
    })
    expect(manual1?.created).toBe(true)

    // Repeated manual save with identical bytes deduplicates cleanly.
    const manualDup = await store.captureSnapshot({
      kbId: kb.id,
      path: 'note.md',
      bytes: Buffer.from('V2-manual', 'utf8'),
      source: 'manual-save',
    })
    expect(manualDup?.created).toBe(false)
    expect(manualDup?.entry.versionId).toBe(manual1!.entry.versionId)

    // AI edit captures immediately.
    clock += 5_000
    const ai1 = await store.captureSnapshot({
      kbId: kb.id,
      path: 'note.md',
      bytes: Buffer.from('V3-before-ai', 'utf8'),
      source: 'ai-edit',
    })
    expect(ai1?.created).toBe(true)

    // After >5 minutes, auto-save records again.
    clock += 305_000
    const autoAfterWindow = await store.captureSnapshot({
      kbId: kb.id,
      path: 'note.md',
      bytes: Buffer.from('V4-later-auto', 'utf8'),
      source: 'auto-save',
    })
    expect(autoAfterWindow?.created).toBe(true)

    const listed = await store.listVersions(kb.id, 'note.md')
    expect(listed.versions.map(v => v.source)).toEqual(['auto-save', 'ai-edit', 'manual-save', 'auto-save'])

    await store.dispose()
  })

  it('restores safely with pre-restore backup and CAS conflict protection, migrates/cleans paths, switches custom dir live, and stops after dispose', async () => {
    const kb = await registry.createManaged({ name: 'LifecycleKB', initReadme: false })
    let activeDir = join(tmpRoot, 'versions-primary')
    let maxVersions = 5
    const store = new FileVersionStore({
      getVersionsDir: () => activeDir,
      getMaxVersions: () => maxVersions,
      autoCoalesceMs: 300_000,
      maxFileBytes: 1024 * 1024,
    })

    await mkdir(join(kb.rootPath, 'guides'), { recursive: true })
    await writeFile(join(kb.rootPath, 'guides/a.md'), 'Version 1')
    const snap1 = await store.createManualSnapshot(kb, 'guides/a.md')
    expect(snap1.created).toBe(true)

    await writeFile(join(kb.rootPath, 'guides/a.md'), 'Version 2 current')

    // Wrong expectedVersion triggers doc/version-conflict without overwriting disk.
    await expect(store.restoreVersion(kb, 'guides/a.md', snap1.entry.versionId, {
      expectedVersion: '0:0:stale' as never,
    })).rejects.toSatisfy((err: unknown) => err instanceof KbError && err.code === 'doc/version-conflict')
    expect(await readFile(join(kb.rootPath, 'guides/a.md'), 'utf8')).toBe('Version 2 current')

    // Valid restore writes Version 1 to disk AND creates a pre-restore backup of Version 2!
    const restored = await store.restoreVersion(kb, 'guides/a.md', snap1.entry.versionId)
    expect(await readFile(join(kb.rootPath, 'guides/a.md'), 'utf8')).toBe('Version 1')
    expect(restored.backupEntry?.source).toBe('pre-restore')

    // Folder rename migrates descendant history without touching sibling prefix guides-extra/.
    await store.captureSnapshot({
      kbId: kb.id,
      path: 'guides-extra/other.md',
      bytes: Buffer.from('Sibling'),
      source: 'snapshot',
    })
    await store.renamePath(kb.id, 'guides', 'archive/guides')
    expect((await store.listVersions(kb.id, 'guides/a.md')).versions).toHaveLength(0)
    expect((await store.listVersions(kb.id, 'archive/guides/a.md')).versions).toHaveLength(2)
    expect((await store.listVersions(kb.id, 'guides-extra/other.md')).versions).toHaveLength(1)

    // Deleting folder cleans up versions & GCs blobs.
    await store.deletePath(kb.id, 'archive/guides')
    expect((await store.listVersions(kb.id, 'archive/guides/a.md')).versions).toHaveLength(0)

    // Live switch to custom versionsDir and custom maxVersions takes effect immediately without touching old dir.
    const customDir = join(tmpRoot, 'versions-custom')
    activeDir = customDir
    maxVersions = 2
    await store.captureSnapshot({ kbId: kb.id, path: 'c.md', bytes: Buffer.from('1'), source: 'snapshot' })
    await store.captureSnapshot({ kbId: kb.id, path: 'c.md', bytes: Buffer.from('2'), source: 'snapshot' })
    await store.captureSnapshot({ kbId: kb.id, path: 'c.md', bytes: Buffer.from('3'), source: 'snapshot' })
    const customList = await store.listVersions(kb.id, 'c.md')
    expect(customList.versionsDir).toBe(customDir)
    expect(customList.maxVersions).toBe(2)
    expect(customList.versions).toHaveLength(2)

    // Custom dir handles corrupted entries safely: unknown source / invalid hash filtered out, invalid JSON throws KbError.
    const indexPath = join(customDir, 'index.json')
    const rawIndex = JSON.parse(await readFile(indexPath, 'utf8')) as {
      version: 1
      byKb: Record<string, Record<string, Array<Record<string, unknown>>>>
    }
    rawIndex.byKb[kb.id]!['c.md']!.push({
      versionId: 'ver_abcdef012345',
      hash: 'z'.repeat(64),
      size: 1,
      encoding: 'utf8',
      createdAt: 1,
      source: 'unknown-source',
      blobFile: `${'a'.repeat(64)}.gz`,
    })
    await writeFile(indexPath, JSON.stringify(rawIndex))
    expect((await store.listVersions(kb.id, 'c.md')).versions).toHaveLength(2)

    await writeFile(indexPath, '{corrupt json')
    await expect(store.listVersions(kb.id, 'c.md')).rejects.toSatisfy(
      (err: unknown) => err instanceof KbError && err.code === 'kb/bad-request',
    )

    // Quiescent dispose rejects/ignores post-disposal writes.
    await store.dispose()
    expect(await store.captureSnapshot({ kbId: kb.id, path: 'after.md', bytes: Buffer.from('x'), source: 'snapshot' })).toBeNull()
    await expect(store.createManualSnapshot(kb, 'guides/a.md')).rejects.toSatisfy(
      (err: unknown) => err instanceof KbError && err.code === 'kb/path-unavailable',
    )
  })

  it('wires doc.save, AI kb_edit, source overwrite upload, version-blob download, move/delete sync, and custom versionsDir settings through Host plugin', async () => {
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = tmpRoot
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)

    type RpcHandler = (
      method: string,
      payload: unknown,
      signal: AbortSignal,
      peer: { principal: { kind: string } },
    ) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }>
    const fetchRoutes = new Map<string, (req: Request) => Promise<Response>>()
    const rpcHandlers = new Map<string, RpcHandler>()

    interface FakeTool {
      readonly name: string
      readonly execute: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>
    }
    const liveAgents = new Map<SessionId, { session: Session; ctx: Context; tools: Map<string, FakeTool> }>()
    ctx.provide('agents', {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (opts: {
        sessionId: SessionId
        meta?: Record<string, unknown>
        setup?: (agentCtx: Context, agent: { session: Session; ctx: Context }) => Promise<void> | void
      }) => {
        const session = await createTestSession(opts.sessionId, opts.meta)
        const agentCtx = new Context()
        const tools = new Map<string, FakeTool>()
        agentCtx.provide('tools' as never, {
          register: (tool: FakeTool) => {
            tools.set(tool.name, tool)
            return () => { tools.delete(tool.name) }
          },
        } as never)
        const agent = { session, ctx: agentCtx, tools }
        await opts.setup?.(agentCtx, agent)
        liveAgents.set(opts.sessionId, agent)
        return { agent, dispose: async () => { liveAgents.delete(opts.sessionId) } }
      },
    } as never)

    ctx.provide('connection', {
      fetch: {
        register: (route: { path: string; fetch: (req: Request) => Promise<Response> }) => {
          fetchRoutes.set(route.path, route.fetch)
          return () => { fetchRoutes.delete(route.path) }
        },
      },
      rpc: {
        handle: (channel: string, handler: RpcHandler) => {
          rpcHandlers.set(channel, handler)
          return () => { rpcHandlers.delete(channel) }
        },
      },
    } as never)
    ctx.provide('webServer', {} as never)

    const fork = await ctx.plugin(plugin, { defaultRoot: join(tmpRoot, 'kbs') })
    try {
      const callRpc = async <T>(method: string, payload: unknown): Promise<T> => {
        const rpcFetch = fetchRoutes.get(KB_FETCH_ROUTES.rpc)
        if (rpcFetch !== undefined) {
          const response = await rpcFetch(new Request(`http://127.0.0.1${KB_FETCH_ROUTES.rpc}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ method, payload }),
          }))
          const body = await response.json() as { ok: boolean; value?: T; error?: { code: string; message: string } }
          if (!body.ok) throw new Error(`${body.error?.code}: ${body.error?.message}`)
          return body.value as T
        }
        const handler = rpcHandlers.get(KB_RPC_CHANNEL)!
        const res = await handler(method, payload, new AbortController().signal, { principal: { kind: 'owner' } })
        if (!res.ok) throw new Error(`${res.error.code}: ${res.error.message}`)
        return res.value as T
      }

      const kb = await callRpc<{ id: KnowledgeBaseId; rootPath: string }>(KB_RPC_METHODS.kbCreate, {
        name: 'EndToEndKB',
        initReadme: false,
      })

      // 1. Create doc, auto-save twice (coalesced), manual-save once.
      const created = await callRpc<{ path: DocPath; version: string }>(KB_RPC_METHODS.docCreate, {
        kbId: kb.id,
        path: 'plan.md',
        content: 'Initial draft',
      })
      const savedAuto1 = await callRpc<{ version: string }>(KB_RPC_METHODS.docSave, {
        kbId: kb.id,
        path: created.path,
        content: 'Auto 1',
        expectedVersion: created.version,
        saveOrigin: 'auto',
      })
      const savedAuto2 = await callRpc<{ version: string }>(KB_RPC_METHODS.docSave, {
        kbId: kb.id,
        path: created.path,
        content: 'Auto 2',
        expectedVersion: savedAuto1.version,
        saveOrigin: 'auto',
      })
      await callRpc<{ version: string }>(KB_RPC_METHODS.docSave, {
        kbId: kb.id,
        path: created.path,
        content: 'Manual checkpoint',
        expectedVersion: savedAuto2.version,
        saveOrigin: 'manual',
      })

      // 2. AI kb_edit records 'ai-edit' pre-edit snapshot.
      const sess = await callRpc<{ sessionId: SessionId }>(KB_RPC_METHODS.kbSessionGetOrCreate, {
        kbId: kb.id,
        docPath: 'plan.md',
      })
      const agent = liveAgents.get(sess.sessionId)!
      await agent.tools.get('kb_edit')!.execute(
        { path: 'plan.md', oldText: 'Manual checkpoint', newText: 'AI updated content' },
        { agent, signal: new AbortController().signal },
      )

      // 3. List versions, download historical snapshot via Fetch route, and restore Initial draft.
      const list = await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'plan.md',
      })
      expect(list.versions.length).toBeGreaterThanOrEqual(2)
      const initialEntry = list.versions.at(-1)!
      expect(initialEntry.source).toBe('auto-save')

      const blobFetch = fetchRoutes.get(KB_FETCH_ROUTES.versionBlob)!
      const downloadRes = await blobFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.versionBlob}?kbId=${encodeURIComponent(kb.id)}&path=plan.md&versionId=${encodeURIComponent(initialEntry.versionId)}`,
      ))
      expect(downloadRes.status).toBe(200)
      expect(downloadRes.headers.get('content-disposition')).toContain('attachment')
      expect(await downloadRes.text()).toBe('Initial draft')

      await callRpc(KB_RPC_METHODS.versionsRestore, {
        kbId: kb.id,
        path: 'plan.md',
        versionId: initialEntry.versionId,
      })
      expect(await readFile(join(kb.rootPath, 'plan.md'), 'utf8')).toBe('Initial draft')

      // 4. Overwriting a PDF source file snapshots prior binary bytes.
      const uploadRoute = fetchRoutes.get(KB_FETCH_ROUTES.uploadSource)!
      const pdf1 = Buffer.from('%PDF-1.4\nfirst-pdf-payload', 'binary')
      const pdf2 = Buffer.from('%PDF-1.4\nsecond-pdf-payload', 'binary')
      const up1 = await uploadRoute(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.uploadSource}?kbId=${encodeURIComponent(kb.id)}&filename=spec.pdf`,
        { method: 'POST', body: pdf1 },
      ))
      expect(up1.status).toBe(200)
      const up2 = await uploadRoute(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.uploadSource}?kbId=${encodeURIComponent(kb.id)}&filename=spec.pdf&overwrite=1`,
        { method: 'POST', body: pdf2 },
      ))
      expect(up2.status).toBe(200)

      const pdfVersions = await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'spec.pdf',
      })
      expect(pdfVersions.versions).toHaveLength(1)
      expect(pdfVersions.versions[0]!.source).toBe('upload-overwrite')
      await callRpc(KB_RPC_METHODS.versionsRestore, {
        kbId: kb.id,
        path: 'spec.pdf',
        versionId: pdfVersions.versions[0]!.versionId,
      })
      expect(Buffer.from(await readFile(join(kb.rootPath, 'spec.pdf'))).equals(pdf1)).toBe(true)

      // 5. Rename migrates history; delete clears history.
      await callRpc(KB_RPC_METHODS.docMove, { kbId: kb.id, fromPath: 'plan.md', toPath: 'plan-renamed.md' })
      expect((await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'plan-renamed.md',
      })).versions.length).toBeGreaterThanOrEqual(2)
      await callRpc(KB_RPC_METHODS.docDelete, { kbId: kb.id, path: 'plan-renamed.md' })
      expect((await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'plan-renamed.md',
      })).versions).toHaveLength(0)

      // 6. Custom versionsDir & maxFileVersions via settings.update work live.
      const customDir = join(tmpRoot, 'custom-snapshots')
      const updatedSettings = await callRpc<{ versionsDir: string; maxFileVersions: number }>(
        KB_RPC_METHODS.settingsUpdate,
        { versionsDir: customDir, maxFileVersions: 3 },
      )
      expect(updatedSettings.versionsDir).toBe(customDir)
      expect(updatedSettings.maxFileVersions).toBe(3)
      const listInCustom = await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'spec.pdf',
      })
      expect(listInCustom.versionsDir).toBe(customDir)
      expect(listInCustom.maxVersions).toBe(3)
    } finally {
      await fork.dispose()
      await ctx.fiber.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })
})
