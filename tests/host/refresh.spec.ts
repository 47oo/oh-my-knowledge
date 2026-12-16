import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'
import * as plugin from '../../src/index.ts'
import { LocalKnowledgeIndex } from '../../src/search/local-index.ts'
import type { SearchHit } from '../../src/search/seam.ts'
import { KB_RPC_CHANNEL, KB_RPC_METHODS } from '../../src/shared/protocol.ts'
import type { KnowledgeBaseRecord, KnowledgeBaseSummary } from '../../src/shared/types.ts'

type RpcResult =
  | { ok: true; value: unknown }
  | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }

type RpcHandler = (
  method: string,
  payload: unknown,
  signal: AbortSignal,
  peer: { principal: { kind: string } },
) => Promise<RpcResult>

describe('oh-my-knowledge active refresh Host RPC & watcher recovery', () => {
  it('supports incremental full-KB and single-file search.reindex, prunes offline KBs, and rejects path without kbId', async (t) => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'omk-refresh-host-'))
    const mountedDir = join(tmpRoot, 'mounted-vault')
    await mkdir(mountedDir, { recursive: true })
    await writeFile(join(mountedDir, 'alpha.md'), '# Alpha\ninitial alpha marker\n', 'utf8')
    await writeFile(join(mountedDir, 'beta.md'), '# Beta\ninitial beta keyword\n', 'utf8')

    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = join(tmpRoot, 'dsh-home')

    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const handlers = new Map<string, RpcHandler>()
    ctx.provide('connection', {
      rpc: {
        handle(channel: string, handler: RpcHandler) {
          handlers.set(channel, handler)
          return () => { handlers.delete(channel) }
        },
      },
    } as never)
    ctx.provide('webServer', {} as never)

    await ctx.plugin(plugin, { defaultRoot: join(tmpRoot, 'managed') })
    t.onTestFinished(async () => {
      await ctx.fiber.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(tmpRoot, { recursive: true, force: true })
    })

    const handler = handlers.get(KB_RPC_CHANNEL)!
    const rawCall = (method: string, payload: unknown = {}) =>
      handler(method, payload, new AbortController().signal, { principal: { kind: 'owner' } })
    const call = async <T>(method: string, payload: unknown = {}): Promise<T> => {
      const res = await rawCall(method, payload)
      expect(res.ok, res.ok ? '' : res.error.message).toBe(true)
      if (!res.ok) throw new Error(res.error.message)
      return res.value as T
    }

    // Spec validation: path without kbId must fail loud with kb/bad-request
    const invalidReindex = await rawCall(KB_RPC_METHODS.searchReindex, { path: 'alpha.md', force: false })
    expect(invalidReindex.ok).toBe(false)
    if (!invalidReindex.ok) {
      expect(invalidReindex.error.code).toBe('kb/bad-request')
    }

    const kb = await call<KnowledgeBaseRecord>(KB_RPC_METHODS.kbMount, { rootPath: mountedDir })

    // Prime search index
    const initialHits = await call<SearchHit[]>(KB_RPC_METHODS.searchQuery, { query: 'initial alpha marker', kbIds: [kb.id] })
    expect(initialHits.some(h => h.path === 'alpha.md')).toBe(true)

    // External update to alpha.md (advance mtime to guarantee mtime difference)
    const future = new Date(Date.now() + 5000)
    await writeFile(join(mountedDir, 'alpha.md'), '# Alpha\nrefreshed single file token\n', 'utf8')
    await utimes(join(mountedDir, 'alpha.md'), future, future)

    // Single-file incremental reindex syncs alpha.md immediately
    await call<{ ok: true }>(KB_RPC_METHODS.searchReindex, { kbId: kb.id, path: 'alpha.md', force: false })
    const alphaHits = await call<SearchHit[]>(KB_RPC_METHODS.searchQuery, { query: 'refreshed single file token', kbIds: [kb.id] })
    expect(alphaHits.some(h => h.path === 'alpha.md')).toBe(true)

    // Add gamma.md and delete beta.md, then run incremental KB reindex (force: false)
    await writeFile(join(mountedDir, 'gamma.md'), '# Gamma\nbrand new gamma phrase\n', 'utf8')
    await rm(join(mountedDir, 'beta.md'))
    await call<{ ok: true }>(KB_RPC_METHODS.searchReindex, { kbId: kb.id, force: false })

    const gammaHits = await call<SearchHit[]>(KB_RPC_METHODS.searchQuery, { query: 'brand new gamma phrase', kbIds: [kb.id] })
    expect(gammaHits.some(h => h.path === 'gamma.md')).toBe(true)
    const betaHits = await call<SearchHit[]>(KB_RPC_METHODS.searchQuery, { query: 'beta keyword', kbIds: [kb.id] })
    expect(betaHits).toHaveLength(0)

    // Simulate mounted folder disappearing; search.reindex prunes offline KB entries
    await rm(mountedDir, { recursive: true, force: true })
    const unavailableList = await call<KnowledgeBaseSummary[]>(KB_RPC_METHODS.kbList)
    expect(unavailableList.find(item => item.id === kb.id)?.available).toBe(false)

    await call<{ ok: true }>(KB_RPC_METHODS.searchReindex, { kbId: kb.id, force: false })
    const staleOfflineHits = await call<SearchHit[]>(KB_RPC_METHODS.searchQuery, { query: 'brand new gamma phrase', kbIds: [kb.id] })
    expect(staleOfflineHits).toHaveLength(0)

    // Restore folder and confirm kb.list + global incremental reindex pick up new content
    await mkdir(mountedDir, { recursive: true })
    await writeFile(join(mountedDir, 'restored.md'), '# Restored\nrestored disk marker\n', 'utf8')
    const restoredList = await call<KnowledgeBaseSummary[]>(KB_RPC_METHODS.kbList)
    expect(restoredList.find(item => item.id === kb.id)?.available).toBe(true)

    await call<{ ok: true }>(KB_RPC_METHODS.searchReindex, { force: false })
    const restoredHits = await call<SearchHit[]>(KB_RPC_METHODS.searchQuery, { query: 'restored disk marker', kbIds: [kb.id] })
    expect(restoredHits.some(h => h.path === 'restored.md')).toBe(true)
  })

  it('skips re-extracting unchanged reference files during incremental sync using disk file size', async (t) => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'omk-refresh-src-'))
    const kbDir = join(tmpRoot, 'vault')
    await mkdir(kbDir, { recursive: true })
    const csvPath = join(kbDir, 'metrics.csv')
    await writeFile(csvPath, 'metric,value\nlatency,42ms\n', 'utf8')

    const config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'managed') })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
    const extractor = new SourceExtractorService(join(tmpRoot, 'cache'), config)
    const extractSpy = vi.spyOn(extractor, 'extract')
    const index = new LocalKnowledgeIndex(registry, extractor)

    t.onTestFinished(async () => {
      await rm(tmpRoot, { recursive: true, force: true })
    })

    const kb = await registry.mountLocal({ rootPath: kbDir })
    await index.syncKnowledgeBase(kb, false)
    expect(extractSpy).toHaveBeenCalledTimes(1)

    // Incremental sync with unchanged mtime + size must skip re-extraction
    await index.syncKnowledgeBase(kb, false)
    expect(extractSpy).toHaveBeenCalledTimes(1)

    // Updating the CSV file must trigger re-extraction and update search results
    const future = new Date(Date.now() + 5000)
    await writeFile(csvPath, 'metric,value\nthroughput,999rps\n', 'utf8')
    await utimes(csvPath, future, future)

    await index.syncKnowledgeBase(kb, false)
    expect(extractSpy).toHaveBeenCalledTimes(2)
    const hits = await index.search({ query: '999rps', kbIds: [kb.id] })
    expect(hits.some(h => h.path === 'metrics.csv')).toBe(true)
  })

  it('re-attaches KnowledgeWatcher when a mounted directory is removed and recreated at the same path', async (t) => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'omk-refresh-watch-'))
    const mountedDir = join(tmpRoot, 'mounted-dir')
    await mkdir(mountedDir, { recursive: true })

    const config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'managed') })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
    const events = new KnowledgeEventBus()
    const changedPaths: string[] = []
    const watcher = new KnowledgeWatcher(events, 25, (_kbId, path) => {
      if (path !== undefined) changedPaths.push(path)
    })

    t.onTestFinished(async () => {
      watcher.close()
      events.close()
      await rm(tmpRoot, { recursive: true, force: true })
    })

    await registry.mountLocal({ rootPath: mountedDir })
    watcher.sync(await registry.list())

    // Remove and recreate directory at the exact same path (new inode)
    await rm(mountedDir, { recursive: true, force: true })
    watcher.sync(await registry.list())

    await mkdir(mountedDir, { recursive: true })
    watcher.sync(await registry.list())

    await writeFile(join(mountedDir, 'live.md'), '# Live\nreattached watcher\n', 'utf8')

    await vi.waitFor(() => {
      expect(changedPaths).toContain('live.md')
    }, { timeout: 3000, interval: 40 })
  })
})
