import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as plugin from '../../src/index.ts'
import { createKbEditorWriteTools } from '../../src/agent/editor-tools.ts'
import { createReadOnlyKbTools } from '../../src/agent/tools.ts'
import { SourceExtractorService } from '../../src/extract/service.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KnowledgeEventBus } from '../../src/host/events-stream.ts'
import { listKnowledgeTree } from '../../src/host/fs-store.ts'
import { createFileRegistryStore, KnowledgeBaseRegistry } from '../../src/host/registry.ts'
import { KnowledgeSettingsStore } from '../../src/host/settings-store.ts'
import { KbUndoLog } from '../../src/host/undo-log.ts'
import { KnowledgeWatcher } from '../../src/host/watcher.ts'
import { LocalKnowledgeIndex } from '../../src/search/local-index.ts'
import { DEFAULT_VISIBLE_EXTENSIONS } from '../../src/shared/extension-policy.ts'
import {
  KB_FETCH_ROUTES,
  KB_RPC_CHANNEL,
  KB_RPC_METHODS,
  type FileVersionsListResult,
  type PluginSettingsSnapshot,
} from '../../src/shared/protocol.ts'
import type { DocPath, KnowledgeBaseId, KnowledgeBaseSummary, TreeNode } from '../../src/shared/types.ts'
import { createTestSession, createTestSessionState } from '../session.ts'

function flattenFileNames(nodes: readonly TreeNode[]): Array<{ name: string; fileKind: string; readOnly: boolean }> {
  const out: Array<{ name: string; fileKind: string; readOnly: boolean }> = []
  for (const node of nodes) {
    if (node.kind === 'folder') out.push(...flattenFileNames(node.children))
    else out.push({ name: node.name, fileKind: node.fileKind, readOnly: node.readOnly })
  }
  return out
}

describe('Customizable visibleExtensions across tree, kb_list, search, kb_read, and Host RPC/Fetch', () => {
  let tmpRoot = ''

  beforeEach(async () => {
    tmpRoot = await mkdtemp(join(tmpdir(), 'omk-visible-ext-'))
  })

  afterEach(async () => {
    await rm(tmpRoot, { recursive: true, force: true })
  })

  it('filters listKnowledgeTree by visibleExtensions, supports wildcard *, and preserves hard safety exclusions', async () => {
    const config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')))
    const kb = await registry.createManaged({ name: 'FilterKB', initReadme: false })

    const outsideFile = join(tmpRoot, 'outside.txt')
    await writeFile(outsideFile, 'secret outside')

    await writeFile(join(kb.rootPath, 'guide.md'), '# Guide\n')
    await writeFile(join(kb.rootPath, 'report.pdf'), new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))
    await writeFile(join(kb.rootPath, 'notes.txt'), 'hello world\n')
    await writeFile(join(kb.rootPath, 'config.json'), '{"ok":true}\n')
    await writeFile(join(kb.rootPath, 'diagram.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    await writeFile(join(kb.rootPath, 'archive.zip'), new Uint8Array([0x50, 0x4b, 0x03, 0x04]))
    await writeFile(join(kb.rootPath, 'Makefile'), 'all:\n\techo hi\n')
    await writeFile(join(kb.rootPath, '.env'), 'SECRET=1\n')
    await mkdir(join(kb.rootPath, 'node_modules', 'pkg'), { recursive: true })
    await writeFile(join(kb.rootPath, 'node_modules', 'pkg', 'index.js'), 'export {}\n')
    await mkdir(join(kb.rootPath, 'assets'), { recursive: true })
    await writeFile(join(kb.rootPath, 'assets', 'inline.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))
    await symlink(outsideFile, join(kb.rootPath, 'escape.txt'))
    await symlink(join(kb.rootPath, 'assets', 'inline.png'), join(kb.rootPath, 'asset-link.png'))
    await symlink(join(kb.rootPath, 'archive.zip'), join(kb.rootPath, 'sneaky.txt'))
    await symlink(join(kb.rootPath, '.env'), join(kb.rootPath, 'env-alias.txt'))
    await symlink(join(kb.rootPath, 'node_modules'), join(kb.rootPath, 'nm-alias'))

    // 1. Defaults show only built-in Markdown and reference files.
    const defaultFiles = flattenFileNames(await listKnowledgeTree(kb))
    expect(defaultFiles).toEqual([
      { name: 'guide.md', fileKind: 'markdown', readOnly: false },
      { name: 'report.pdf', fileKind: 'pdf', readOnly: true },
    ])

    // 2. Adding .txt, .json, .png, .zip and removing .pdf updates visibility & readOnly flags accurately.
    const customFiles = flattenFileNames(await listKnowledgeTree(kb, ['.md', '.txt', '.json', '.png', '.zip']))
    expect(customFiles).toEqual([
      { name: 'archive.zip', fileKind: 'file', readOnly: true },
      { name: 'config.json', fileKind: 'text', readOnly: false },
      { name: 'diagram.png', fileKind: 'image', readOnly: true },
      { name: 'guide.md', fileKind: 'markdown', readOnly: false },
      { name: 'notes.txt', fileKind: 'text', readOnly: false },
      { name: 'sneaky.txt', fileKind: 'file', readOnly: true },
    ])

    // 3. When .zip is excluded, sneaky.txt -> archive.zip is ALSO filtered out via canonicalRelPath check.
    const textOnly = flattenFileNames(await listKnowledgeTree(kb, ['.txt']))
    expect(textOnly).toEqual([
      { name: 'notes.txt', fileKind: 'text', readOnly: false },
    ])

    // 4. Wildcard '*' reveals extensionless Makefile too, while NEVER exposing .env, node_modules, assets, or symlink escapes.
    const wildcardFiles = flattenFileNames(await listKnowledgeTree(kb, ['*']))
    const wildcardNames = wildcardFiles.map(f => f.name)
    expect(wildcardNames).toContain('Makefile')
    expect(wildcardNames).toContain('archive.zip')
    expect(wildcardNames).toContain('diagram.png')
    expect(wildcardNames).toContain('report.pdf')
    expect(wildcardNames).not.toContain('.env')
    expect(wildcardNames).not.toContain('index.js')
    expect(wildcardNames).not.toContain('inline.png')
    expect(wildcardNames).not.toContain('escape.txt')
    expect(wildcardNames).not.toContain('asset-link.png')
    expect(wildcardNames).not.toContain('env-alias.txt')
    expect(wildcardNames).not.toContain('nm-alias')
  })

  it('applies visibleExtensions union with AI policy in kb_list, enables kb_read/kb_search on visible text, and keeps AI writes gated', async () => {
    const config = resolveKnowledgeConfig({ defaultRoot: join(tmpRoot, 'kbs') })
    const settings = new KnowledgeSettingsStore(join(tmpRoot, 'storage'), {
      visibleExtensions: config.visibleExtensions,
      aiOrganizeExtensions: config.aiOrganizeExtensions,
      aiEditExtensions: config.aiEditExtensions,
    })
    const loadVisible = async () => (await settings.load()).visibleExtensions
    const registry = new KnowledgeBaseRegistry(config, createFileRegistryStore(join(tmpRoot, 'registry.json')), loadVisible)
    const extractor = new SourceExtractorService(join(tmpRoot, 'cache'), config)
    const searchIndex = new LocalKnowledgeIndex(registry, extractor, loadVisible)
    const undoLog = new KbUndoLog(join(tmpRoot, 'cache'))
    const events = new KnowledgeEventBus()
    const watcher = new KnowledgeWatcher(events, 50)

    try {
      const kb = await registry.createManaged({ name: 'AgentVisibleKB', initReadme: false })
      await writeFile(join(kb.rootPath, 'readme.md'), '# Readme\n')
      await writeFile(join(kb.rootPath, 'report.pdf'), new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))
      await writeFile(join(kb.rootPath, 'script.py'), 'def greet():\n    return "zebra-token-42"\n')
      await writeFile(join(kb.rootPath, 'fake.txt'), new Uint8Array([0x68, 0x69, 0x00, 0x01, 0x02]))
      await writeFile(join(kb.rootPath, '.env'), 'SECRET=should_never_leak\n')
      await symlink(join(kb.rootPath, '.env'), join(kb.rootPath, 'env-link.txt'))

      const readTools = createReadOnlyKbTools({
        registry,
        extractor,
        searchIndex,
        sessionState: createTestSessionState(),
        fixedKbId: kb.id,
        getAiPolicy: () => settings.load(),
        getVisibleExtensions: loadVisible,
      })
      const writeTools = createKbEditorWriteTools({
        kbId: kb.id,
        registry,
        undoLog,
        events,
        watcher,
        getAiPolicy: () => settings.load(),
      })
      const kbList = readTools.find(t => t.name === 'kb_list')!
      const kbRead = readTools.find(t => t.name === 'kb_read')!
      const kbSearch = readTools.find(t => t.name === 'kb_search')!
      const kbEdit = writeTools.find(t => t.name === 'kb_edit')!
      const exec = { signal: new AbortController().signal }

      // 1. Default visibleExtensions hides script.py from kb_list, kb_read, and kb_search.
      const beforeList = JSON.parse((await kbList.execute({ kbId: kb.id }, exec) as { content: string }).content) as {
        entries: Array<{ name: string; fileKind: string; readOnly: boolean }>
      }
      expect(beforeList.entries.map(e => e.name)).toEqual(['readme.md', 'report.pdf'])
      await expect(kbRead.execute({ kbId: kb.id, path: 'script.py' }, exec)).rejects.toMatchObject({
        code: 'KB_INVALID_EXTENSION',
      })

      // 2. Customize visibleExtensions: add .py and .txt, REMOVE .pdf — keep aiEdit/aiOrganize as ['.md'].
      await settings.update({ visibleExtensions: ['.md', '.py', '.txt'] })
      searchIndex.invalidateAll()

      const customList = JSON.parse((await kbList.execute({ kbId: kb.id }, exec) as { content: string }).content) as {
        entries: Array<{ name: string; fileKind: string; readOnly: boolean }>
      }
      expect(customList.entries.map(e => ({ name: e.name, fileKind: e.fileKind, readOnly: e.readOnly }))).toEqual([
        { name: 'fake.txt', fileKind: 'text', readOnly: true },
        { name: 'readme.md', fileKind: 'markdown', readOnly: false },
        { name: 'script.py', fileKind: 'text', readOnly: true },
      ])

      // Visible script.py is readable by kb_read and searchable by kb_search with line number...
      const readPy = JSON.parse((await kbRead.execute({ kbId: kb.id, path: 'script.py' }, exec) as { content: string }).content) as {
        fileKind: string
        text: string
      }
      expect(readPy.fileKind).toBe('text')
      expect(readPy.text).toContain('2:     return "zebra-token-42"')

      const searchPy = JSON.parse((await kbSearch.execute({ query: 'zebra-token-42', fileKinds: ['text'] }, exec) as { content: string }).content) as {
        hits: Array<{ path: string; fileKind: string; line?: number }>
      }
      expect(searchPy.hits).toHaveLength(1)
      expect(searchPy.hits[0]).toMatchObject({ path: 'script.py', fileKind: 'text', line: 2 })

      // Misnamed binary fake.txt (contains NUL byte) is rejected by kb_read and skipped from search.
      await expect(kbRead.execute({ kbId: kb.id, path: 'fake.txt' }, exec)).rejects.toMatchObject({
        code: 'KB_INVALID_EXTENSION',
      })

      // ...while AI write tool STILL rejects editing script.py because aiEditExtensions only permits ['.md']!
      await expect(
        kbEdit.execute({ path: 'script.py', oldText: 'zebra-token-42', newText: 'changed' }, exec),
      ).rejects.toMatchObject({ code: 'KB_SOURCE_READ_ONLY' })

      // 3. Union rule: even with .pdf hidden from visibleExtensions, adding .pdf to aiOrganizeExtensions keeps it in kb_list.
      await settings.update({ aiOrganizeExtensions: ['.md', '.pdf'] })
      const unionList = JSON.parse((await kbList.execute({ kbId: kb.id }, exec) as { content: string }).content) as {
        entries: Array<{ name: string; fileKind: string; readOnly: boolean }>
      }
      expect(unionList.entries.map(e => e.name)).toContain('report.pdf')
      expect(unionList.entries.map(e => e.name)).not.toContain('.env')
      expect(unionList.entries.map(e => e.name)).not.toContain('env-link.txt')

      // 4. Even under wildcard visibleExtensions '*', kb_read blocks .env and symlinks targeting .env.
      await settings.update({ visibleExtensions: ['*'] })
      await expect(kbRead.execute({ kbId: kb.id, path: '.env' }, exec)).rejects.toMatchObject({
        code: 'KB_PATH_OUTSIDE_ROOT',
      })
      await expect(kbRead.execute({ kbId: kb.id, path: 'env-link.txt' }, exec)).rejects.toMatchObject({
        code: 'KB_PATH_OUTSIDE_ROOT',
      })
    } finally {
      watcher.close()
      events.close()
    }
  })

  it('wires visibleExtensions end-to-end through Host RPC, doc.read/save/move/delete, version history, source Fetch, and live SSE refresh', async () => {
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = tmpRoot
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)

    const fetchRoutes = new Map<string, (req: Request) => Promise<Response>>()
    const liveAgents = new Map<SessionId, { session: Session; ctx: Context }>()
    ctx.provide('agents', {
      get: (id: SessionId) => liveAgents.get(id),
      create: async (opts: { sessionId: SessionId; meta?: Record<string, unknown> }) => {
        const session = await createTestSession(opts.sessionId, opts.meta)
        const agent = { session, ctx: new Context() }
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
        handle: () => () => {},
      },
    } as never)
    ctx.provide('webServer', {} as never)

    const fork = await ctx.plugin(plugin, { defaultRoot: join(tmpRoot, 'kbs') })
    try {
      const callRpcRaw = async <T>(method: string, payload: unknown): Promise<{
        ok: boolean
        value?: T
        error?: { code: string; message: string; details?: Record<string, unknown> }
      }> => {
        const rpcFetch = fetchRoutes.get(KB_FETCH_ROUTES.rpc)!
        const response = await rpcFetch(new Request(`http://127.0.0.1${KB_FETCH_ROUTES.rpc}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, payload }),
        }))
        return await response.json() as {
          ok: boolean
          value?: T
          error?: { code: string; message: string; details?: Record<string, unknown> }
        }
      }
      const callRpc = async <T>(method: string, payload: unknown): Promise<T> => {
        const res = await callRpcRaw<T>(method, payload)
        if (!res.ok) throw new Error(`${res.error?.code}: ${res.error?.message}`)
        return res.value as T
      }

      const kb = await callRpc<{ id: KnowledgeBaseId; rootPath: string }>(KB_RPC_METHODS.kbCreate, {
        name: 'CustomTypesKB',
        initReadme: false,
      })

      await writeFile(join(kb.rootPath, 'readme.md'), '# Hello\n')
      await writeFile(join(kb.rootPath, 'notes.txt'), 'first line\nsecond line\n')
      await writeFile(join(kb.rootPath, 'binary.txt'), new Uint8Array([0x00, 0x01, 0x02, 0x03]))
      await writeFile(join(kb.rootPath, 'logo.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
      await writeFile(join(kb.rootPath, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>')
      await writeFile(join(kb.rootPath, 'bundle.zip'), new Uint8Array([0x50, 0x4b, 0x03, 0x04]))
      await mkdir(join(kb.rootPath, 'assets'), { recursive: true })
      await writeFile(join(kb.rootPath, 'assets', 'secret.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

      // Default settings expose DEFAULT_VISIBLE_EXTENSIONS; .txt/.png/.zip are hidden & rejected on doc.read/source.
      const initialSettings = await callRpc<PluginSettingsSnapshot>(KB_RPC_METHODS.settingsGet, {})
      expect(initialSettings.visibleExtensions).toEqual([...DEFAULT_VISIBLE_EXTENSIONS])
      expect(initialSettings.defaults.visibleExtensions).toEqual([...DEFAULT_VISIBLE_EXTENSIONS])

      const defaultTree = await callRpc<TreeNode[]>(KB_RPC_METHODS.docTree, { kbId: kb.id })
      expect(flattenFileNames(defaultTree).map(f => f.name)).toEqual(['readme.md'])

      const deniedRead = await callRpcRaw(KB_RPC_METHODS.docRead, { kbId: kb.id, path: 'notes.txt' })
      expect(deniedRead.ok).toBe(false)
      expect(deniedRead.error?.code).toBe('doc/invalid-extension')

      const sourceFetch = fetchRoutes.get(KB_FETCH_ROUTES.source)!
      const deniedPng = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=logo.png`,
      ))
      expect(deniedPng.status).toBe(415)

      // Update visibleExtensions live to include .txt, .png, .svg, .zip.
      const updatedSettings = await callRpc<PluginSettingsSnapshot>(KB_RPC_METHODS.settingsUpdate, {
        visibleExtensions: 'md, txt, png, svg, zip',
      })
      expect(updatedSettings.visibleExtensions).toEqual(['.md', '.txt', '.png', '.svg', '.zip'])

      // Tree and KB summary counts immediately reflect newly visible files.
      const nextTree = await callRpc<TreeNode[]>(KB_RPC_METHODS.docTree, { kbId: kb.id })
      expect(flattenFileNames(nextTree)).toEqual([
        { name: 'binary.txt', fileKind: 'text', readOnly: false },
        { name: 'bundle.zip', fileKind: 'file', readOnly: true },
        { name: 'icon.svg', fileKind: 'image', readOnly: true },
        { name: 'logo.png', fileKind: 'image', readOnly: true },
        { name: 'notes.txt', fileKind: 'text', readOnly: false },
        { name: 'readme.md', fileKind: 'markdown', readOnly: false },
      ])
      const kbs = await callRpc<KnowledgeBaseSummary[]>(KB_RPC_METHODS.kbList, {})
      const summary = kbs.find(item => item.id === kb.id)!
      expect(summary.markdownCount).toBe(1)
      expect(summary.sourceCount).toBe(5)

      // Reading and saving notes.txt works and captures per-file version history.
      const loadedTxt = await callRpc<{ content: string; version: string }>(KB_RPC_METHODS.docRead, {
        kbId: kb.id,
        path: 'notes.txt',
      })
      expect(loadedTxt.content).toBe('first line\nsecond line\n')

      const savedTxt = await callRpc<{ version: string }>(KB_RPC_METHODS.docSave, {
        kbId: kb.id,
        path: 'notes.txt',
        content: 'updated line 1\nsecond line\n',
        expectedVersion: loadedTxt.version,
        saveOrigin: 'manual',
      })
      expect(await readFile(join(kb.rootPath, 'notes.txt'), 'utf8')).toBe('updated line 1\nsecond line\n')
      expect(savedTxt.version).not.toBe(loadedTxt.version)

      const txtVersions = await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'notes.txt',
      })
      expect(txtVersions.versions.length).toBeGreaterThanOrEqual(2)

      // Binary NUL-byte file disguised as .txt returns binaryDetected: true on doc.read.
      const binaryRead = await callRpcRaw(KB_RPC_METHODS.docRead, { kbId: kb.id, path: 'binary.txt' })
      expect(binaryRead.ok).toBe(false)
      expect(binaryRead.error?.code).toBe('doc/invalid-extension')
      expect(binaryRead.error?.details?.binaryDetected).toBe(true)

      // Source Fetch route serves .png, sandboxed .svg, and downloadable .zip while still rejecting assets/.
      const pngRes = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=logo.png`,
      ))
      expect(pngRes.status).toBe(200)
      expect(pngRes.headers.get('content-type')).toBe('image/png')

      const svgRes = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=icon.svg`,
      ))
      expect(svgRes.status).toBe(200)
      expect(svgRes.headers.get('content-type')).toBe('image/svg+xml')
      expect(svgRes.headers.get('content-security-policy')).toContain('sandbox')

      const zipRes = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=bundle.zip&download=1`,
      ))
      expect(zipRes.status).toBe(200)
      expect(zipRes.headers.get('content-type')).toBe('application/octet-stream')
      expect(zipRes.headers.get('content-disposition')).toContain('attachment')

      const assetsRes = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=assets/secret.png`,
      ))
      expect(assetsRes.status).toBe(403)

      // Search indexes the updated notes.txt and finds line 1 cleanly.
      const hits = await callRpc<Array<{ path: string; fileKind: string; line?: number }>>(KB_RPC_METHODS.searchQuery, {
        query: 'updated line 1',
        kbIds: [kb.id],
        fileKinds: ['text'],
      })
      expect(hits).toHaveLength(1)
      expect(hits[0]).toMatchObject({ path: 'notes.txt', fileKind: 'text', line: 1 })

      // Move & delete work on visible custom files and migrate version history.
      await callRpc(KB_RPC_METHODS.docMove, {
        kbId: kb.id,
        fromPath: 'notes.txt',
        toPath: 'archive/notes.txt',
      })
      const movedVersions = await callRpc<FileVersionsListResult>(KB_RPC_METHODS.versionsList, {
        kbId: kb.id,
        path: 'archive/notes.txt',
      })
      expect(movedVersions.versions.length).toBeGreaterThanOrEqual(2)

      await callRpc(KB_RPC_METHODS.docDelete, { kbId: kb.id, path: 'bundle.zip' })
      await expect(readFile(join(kb.rootPath, 'bundle.zip'))).rejects.toThrow()

      // doc.create supports recreating a visible plain-text file (e.g. after external deletion conflict).
      const recreatedTxt = await callRpc<{ path: string; content: string }>(KB_RPC_METHODS.docCreate, {
        kbId: kb.id,
        path: 'recreated.txt',
        content: 'recovered text\n',
      })
      expect(recreatedTxt.path).toBe('recreated.txt')
      expect(await readFile(join(kb.rootPath, 'recreated.txt'), 'utf8')).toBe('recovered text\n')

      // Even under wildcard '*', direct RPC/Fetch calls cannot read, write, create, move, delete, or serve hidden/ignored paths.
      await writeFile(join(kb.rootPath, '.env'), 'TOP_SECRET=1\n')
      await mkdir(join(kb.rootPath, 'node_modules', 'pkg'), { recursive: true })
      await writeFile(join(kb.rootPath, 'node_modules', 'pkg', 'index.js'), 'export {}\n')
      await callRpc(KB_RPC_METHODS.settingsUpdate, { visibleExtensions: ['*'] })

      const hiddenRead = await callRpcRaw(KB_RPC_METHODS.docRead, { kbId: kb.id, path: '.env' })
      expect(hiddenRead.ok).toBe(false)
      expect(hiddenRead.error?.code).toBe('kb/path-outside-root')

      const hiddenSave = await callRpcRaw(KB_RPC_METHODS.docSave, { kbId: kb.id, path: '.env', content: 'x' })
      expect(hiddenSave.ok).toBe(false)
      expect(hiddenSave.error?.code).toBe('kb/path-outside-root')

      const hiddenCreate = await callRpcRaw(KB_RPC_METHODS.docCreate, { kbId: kb.id, path: '.secret.txt', content: 'x' })
      expect(hiddenCreate.ok).toBe(false)
      expect(hiddenCreate.error?.code).toBe('kb/path-outside-root')

      const hiddenMove = await callRpcRaw(KB_RPC_METHODS.docMove, { kbId: kb.id, fromPath: '.env', toPath: 'leaked.env' })
      expect(hiddenMove.ok).toBe(false)
      expect(hiddenMove.error?.code).toBe('kb/path-outside-root')

      const hiddenDelete = await callRpcRaw(KB_RPC_METHODS.docDelete, { kbId: kb.id, path: '.env' })
      expect(hiddenDelete.ok).toBe(false)
      expect(hiddenDelete.error?.code).toBe('kb/path-outside-root')

      const hiddenSource = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=.env`,
      ))
      expect(hiddenSource.status).toBe(403)

      const nmSource = await sourceFetch(new Request(
        `http://127.0.0.1${KB_FETCH_ROUTES.source}?kbId=${encodeURIComponent(kb.id)}&path=node_modules/pkg/index.js`,
      ))
      expect(nmSource.status).toBe(403)

      // Reset restores default visibleExtensions and immediately hides custom extensions again.
      const resetSettings = await callRpc<PluginSettingsSnapshot>(KB_RPC_METHODS.settingsReset, {})
      expect(resetSettings.visibleExtensions).toEqual([...DEFAULT_VISIBLE_EXTENSIONS])
      const resetTree = await callRpc<TreeNode[]>(KB_RPC_METHODS.docTree, { kbId: kb.id })
      expect(flattenFileNames(resetTree).map(f => f.name)).toEqual(['readme.md'])
    } finally {
      await fork.dispose()
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
    }
  })
})
