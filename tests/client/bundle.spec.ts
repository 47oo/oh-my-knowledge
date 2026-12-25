import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import yaml from 'js-yaml'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { KB_LOCALE_NS, KB_PANEL_ID, KB_RPC_METHODS } from '../../src/shared/protocol.ts'

const ROOT = resolve(import.meta.dirname, '../..')

interface RegisteredClientModule {
  id: string
  factory: (req: (specifier: string) => unknown) => {
    inject?: string[]
    apply?: (ctx: unknown) => void
  }
  meta?: () => { stylesheets?: Record<string, { text: () => string }> }
}

describe('oh-my-knowledge package & client bundle (M0)', () => {
  it('activates the built host entry with the installed DSH runtime in native Node ESM', () => {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import assert from 'node:assert/strict'
      import { mkdtemp, rm } from 'node:fs/promises'
      import { tmpdir } from 'node:os'
      import { join } from 'node:path'
      import { Context } from '@deepseek-ai/cordis'
      import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
      import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
      import * as plugin from 'oh-my-knowledge'
      assert.equal(plugin.name, 'oh-my-knowledge')
      assert.ok(plugin.inject.includes('sessionProjections'))
      const host = new Context()
      const home = await mkdtemp(join(tmpdir(), 'omk-entry-'))
      process.env.DSH_HOME = home
      try {
        await host.plugin(MemorySessionDataService)
        await host.plugin(SessionProjectionRegistry)
        let registered = false
        host.provide('webServer', {})
        host.provide('connection', { rpc: { handle() { registered = true; return () => {} } } })
        await host.plugin(plugin)
        assert.ok(registered)
      } finally {
        await host.fiber.dispose()
        await rm(home, { recursive: true, force: true })
      }
    `], { cwd: ROOT, stdio: 'pipe' })
  })

  it('declares valid DSH bundle, client entry, and bilingual plugin metadata', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      name: string
      engines?: { dsh?: string }
      exports?: Record<string, unknown>
      dsh?: { bundle?: { patch?: string }; client?: { platform?: string; inject?: string[] } }
    }
    expect(manifest.name).toBe('oh-my-knowledge')
    expect(manifest.engines?.dsh).toBe('>=0.2.0-0 <1.0.0')
    expect(manifest.dsh?.bundle?.patch).toBe('./cordis.patch.yml')
    expect(manifest.dsh?.client?.platform).toBe('web')
    expect(existsSync(resolve(ROOT, 'cordis.patch.yml'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'icon.svg'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'lib/index.js'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'lib/client.js'))).toBe(true)

    const enMeta = JSON.parse(readFileSync(resolve(ROOT, 'locale/en.json'), 'utf8')) as { meta?: { title?: string } }
    const zhMeta = JSON.parse(readFileSync(resolve(ROOT, 'locale/zh.json'), 'utf8')) as { meta?: { title?: string } }
    expect(enMeta.meta?.title).toBe('Knowledge base')
    expect(zhMeta.meta?.title).toBe('知识库')
  })

  it('tracks built runtime bundles in Git and declares Host @deepseek-ai peers for GitHub and link installs', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      peerDependencies?: Record<string, string>
    }
    expect(manifest.peerDependencies).toMatchObject({
      '@deepseek-ai/cordis': expect.any(String),
      '@deepseek-ai/schemastery': expect.any(String),
      '@deepseek-ai/dsh-agent': expect.any(String),
      '@deepseek-ai/dsh-error': expect.any(String),
      '@deepseek-ai/dsh-tools': expect.any(String),
      '@deepseek-ai/dsh-session': expect.any(String),
      '@deepseek-ai/dsh-session-store': expect.any(String),
    })

    if (existsSync(resolve(ROOT, '.git'))) {
      const tracked = execFileSync('git', ['ls-files', 'lib/index.js', 'lib/client.js'], {
        cwd: ROOT,
        encoding: 'utf8',
      }).trim().split(/\r?\n/).filter(Boolean)
      expect(tracked).toEqual(['lib/client.js', 'lib/index.js'])
    }
  })

  it('keeps runtime dependencies free of deprecated subdependencies in pnpm-lock.yaml', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>
    }
    const lock = yaml.load(readFileSync(resolve(ROOT, 'pnpm-lock.yaml'), 'utf8')) as {
      importers?: Record<string, { dependencies?: Record<string, { version: string }> }>
      packages?: Record<string, { deprecated?: string }>
      snapshots?: Record<string, { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>
    }

    const prodDeps = manifest.dependencies ?? {}
    expect(prodDeps).not.toHaveProperty('exceljs')

    const lockDeps = lock.importers?.['.']?.dependencies ?? {}
    const snapshots = lock.snapshots ?? {}
    const packages = lock.packages ?? {}

    const visited = new Set<string>()
    const queue: string[] = []
    for (const depName of Object.keys(prodDeps)) {
      const entry = lockDeps[depName]
      expect(entry, `missing ${depName} in pnpm-lock.yaml`).toBeDefined()
      const key = `${depName}@${entry!.version}`
      visited.add(key)
      queue.push(key)
    }

    const deprecatedFound: string[] = []
    while (queue.length > 0) {
      const current = queue.shift()!
      const parenIdx = current.indexOf('(')
      const pkgKey = parenIdx === -1 ? current : current.slice(0, parenIdx)
      const deprecated = packages[pkgKey]?.deprecated
      if (deprecated !== undefined) {
        deprecatedFound.push(`${pkgKey}: ${deprecated}`)
      }
      const snap = snapshots[current]
      expect(snap, `missing snapshot for ${current} in pnpm-lock.yaml`).toBeDefined()
      const children = { ...(snap!.dependencies ?? {}), ...(snap!.optionalDependencies ?? {}) }
      for (const [childName, childVer] of Object.entries(children)) {
        const firstParen = childVer.indexOf('(')
        const head = firstParen === -1 ? childVer : childVer.slice(0, firstParen)
        const childKey = head.lastIndexOf('@') > 0 ? childVer : `${childName}@${childVer}`
        if (!visited.has(childKey)) {
          visited.add(childKey)
          queue.push(childKey)
        }
      }
    }

    expect(deprecatedFound).toEqual([])
  })

  it('loads built lib/client.js into DSH __ModuleLoader__ and registers sidebar + main panel', async () => {
    const bundlePath = resolve(ROOT, 'lib/client.js')
    expect(existsSync(bundlePath)).toBe(true)
    const code = readFileSync(bundlePath, 'utf8')

    let loaded: RegisteredClientModule | undefined
    const appendedHeadNodes: Array<{
      attrs: Record<string, string>
      textContent: string
      removed: boolean
      setAttribute: (k: string, v: string) => void
      remove: () => void
    }> = []
    const fetchCalls: Array<{ url: string; method?: string; body?: string; credentials?: string }> = []
    const mockFetch = async (input: string | URL, init?: RequestInit) => {
      fetchCalls.push({
        url: typeof input === 'string' ? input : input.toString(),
        method: init?.method,
        body: typeof init?.body === 'string' ? init.body : undefined,
        credentials: init?.credentials,
      })
      return Response.json({ ok: true, value: [] }, { status: 200 })
    }
    const mockDocument = {
      baseURI: 'dsh-app://app/',
      createElement: () => {
        const node = {
          style: {},
          attrs: {} as Record<string, string>,
          textContent: '',
          removed: false,
          setAttribute(k: string, v: string) { this.attrs[k] = v },
          remove() { this.removed = true },
          getElementsByTagName: () => [],
        }
        return node
      },
      createElementNS: () => ({ style: {}, setAttribute: () => {} }),
      querySelector: () => null,
      head: {
        appendChild: (node: (typeof appendedHeadNodes)[number]) => {
          appendedHeadNodes.push(node)
        },
      },
      body: { appendChild: () => {}, hasAttribute: () => false },
      documentElement: { style: {}, dataset: {} },
    }
    const mockWindow: Record<string, unknown> = {
      document: mockDocument,
      navigator: { userAgent: 'Mozilla/5.0', platform: 'Linux', language: 'en-US' },
      location: { href: 'http://127.0.0.1:3000/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      __ModuleLoader__: {
        load(registration: RegisteredClientModule) {
          loaded = registration
        },
      },
    }
    const sandbox = {
      window: mockWindow,
      self: mockWindow,
      globalThis: mockWindow,
      document: mockDocument,
      navigator: mockWindow.navigator,
      location: mockWindow.location,
      HTMLElement: class {},
      Element: class {},
      Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
      CSSStyleSheet: class {},
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      console,
      fetch: mockFetch,
      setTimeout,
      clearTimeout,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
    }
    vm.runInNewContext(code, sandbox, { filename: 'client.js' })

    expect(loaded).toBeDefined()
    expect(loaded!.id).toBe('oh-my-knowledge')

    const meta = loaded!.meta?.()
    expect(meta?.stylesheets).toBeDefined()
    const styleEntries = Object.entries(meta!.stylesheets!)
    expect(styleEntries.length).toBeGreaterThan(0)
    const combinedCss = styleEntries.map(([, entry]) => entry.text()).join('\n')
    expect(combinedCss).toContain('--dsh-frame-top-clearance')
    expect(combinedCss).toContain('data-windows-titlebar')
    expect(combinedCss).toContain('data-fullscreen')
    expect(combinedCss).toContain('-webkit-app-region')
    expect(combinedCss).toContain('--dsw-alias-markdown-code-block-banner')
    expect(combinedCss).toContain('--dsw-font-markdown-code-block')

    const requestedSpecifiers = new Set<string>()
    // Mirror DSH 0.2.2's ClientModuleSystem.makeRequire(): platform seeds are matched
    // by exact canonical key BEFORE stripClientSuffix(), so a "/client" suffix on a
    // platform package (e.g. "@deepseek-ai/dsh-client-ui-primitives/client") misses
    // the seed table on released DSH <=0.2.2 while bare package names work on both
    // <=0.2.2 (platform seed) and >=0.2.3 (immediately dynamic plugin).
    const mockRequire = (specifier: string): unknown => {
      requestedSpecifiers.add(specifier)
      if (specifier === 'react') {
        return {
          useCallback: () => () => {},
          useEffect: () => {},
          useLayoutEffect: () => {},
          useId: () => 'id-1',
          useMemo: (fn: () => unknown) => fn(),
          useRef: (init: unknown = null) => ({ current: init }),
          useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => {}],
        }
      }
      if (specifier === 'react-dom') return { createPortal: (node: unknown) => node }
      if (specifier === 'react/jsx-runtime') return { jsx: () => null, jsxs: () => null, Fragment: Symbol('Fragment') }
      if (specifier === 'zod') return { z }
      if (specifier === '@deepseek-ai/dsh-client-store') {
        return {
          createSnapshotStore: <T>(initial: T) => {
            let value = initial
            const listeners = new Set<() => void>()
            return {
              getSnapshot: () => value,
              set: (next: T) => { value = next; for (const l of listeners) l() },
              subscribe: (l: () => void) => { listeners.add(l); return () => listeners.delete(l) },
            }
          },
        }
      }
      if (specifier === '@deepseek-ai/dsh-client-ui-primitives') {
        return {
          Button: () => null,
          StateDot: () => null,
          FileTypeIcon: () => null,
          Input: () => null,
          MenuSurface: () => null,
          Modal: () => null,
          SegmentedControl: () => null,
          MarkdownText: () => null,
          MarkdownDelegateProvider: () => null,
          FenceCodeBlock: () => null,
          FenceMathBlock: () => null,
          ImageLightbox: () => null,
          DiffBlock: () => null,
          ReferenceChip: () => null,
          useCodeHighlighter: () => () => undefined,
          writeClipboard: async () => true,
        }
      }
      throw new Error(
        `client-modules: require("${specifier}") missed the module table — not a platform seed word, not a materialized module, `
        + 'and no registered package factory (a build-time externals drift, or a dynamic dependency that did not arrive)',
      )
    }

    const exportsObj = loaded!.factory(mockRequire)
    expect([...requestedSpecifiers]).not.toContain('@deepseek-ai/dsh-client-ui-primitives/client')
    expect(requestedSpecifiers.has('@deepseek-ai/dsh-client-ui-primitives')).toBe(true)
    expect(exportsObj.inject).toEqual(['slots', 'locale', 'connection'])
    expect(exportsObj.apply).toBeTypeOf('function')

    const registeredLocales: string[] = []
    const registeredSlots: Array<{
      name: string
      id?: string
      key?: string
      inject?: () => unknown
      component?: (props: Record<string, unknown>) => unknown
    }> = []
    const cleanups: Array<() => void> = []

    const connectionMock = {
      rpc: {
        async call(channel: string, method: string) {
          throw new Error(`Unexpected legacy connection.rpc.call(${channel}, ${method})`)
        },
      },
    }

    const connectionResetHandlers: Array<() => void> = []
    const themeChangeHandlers: Array<(snapshot?: { active?: { colorScheme?: 'light' | 'dark' } }) => void> = []
    const injectedWatchers = new Map<string, () => void>()
    const optionalServices: Record<string, unknown> = {}
    const mockCtx = {
      effect(fn: () => (() => void) | void) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'connection/reset') connectionResetHandlers.push(listener as () => void)
        if (event === 'theme/change') {
          themeChangeHandlers.push(listener as (snapshot?: { active?: { colorScheme?: 'light' | 'dark' } }) => void)
        }
        return () => {}
      },
      inject(deps: string[], fn: (scope: { effect(cb: () => (() => void) | void): void }) => void) {
        for (const dep of deps) {
          injectedWatchers.set(dep, () => {
            fn({
              effect(cb: () => (() => void) | void) {
                const dispose = cb()
                if (typeof dispose === 'function') cleanups.push(dispose)
              },
            })
          })
        }
      },
      get(key: string) {
        if (key === 'connection') return connectionMock
        return optionalServices[key]
      },
      locale: {
        register(ns: string) {
          registeredLocales.push(ns)
          return () => {}
        },
        bind() {
          return (key: string) => key
        },
      },
      connection: connectionMock,
      slots: {
        inject(_slotName: string, fn: () => unknown) {
          return fn()
        },
        register(desc: { name: string; id?: string; key?: string; inject?: () => unknown }, component?: (props: Record<string, unknown>) => unknown) {
          registeredSlots.push({ ...desc, component })
          return () => {}
        },
      },
    }

    exportsObj.apply!(mockCtx)
    expect(registeredLocales).toContain(KB_LOCALE_NS)
    // Legacy DSH <=0.2.2 fallback injects <style data-plugin="oh-my-knowledge"> tags when DocumentStyles did not mount [data-path].
    expect(appendedHeadNodes.length).toBeGreaterThan(0)
    expect(appendedHeadNodes.every(node => node.attrs['data-plugin'] === KB_PANEL_ID && typeof node.attrs['data-plugin-css'] === 'string')).toBe(true)

    expect(registeredSlots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'main', key: KB_PANEL_ID }),
        expect.objectContaining({ name: 'oh-my-knowledge.editor.sidebar' }),
        expect.objectContaining({ name: 'oh-my-knowledge.editor.conversation' }),
        expect.objectContaining({ name: 'sidebar.panellist', id: KB_PANEL_ID }),
        expect.objectContaining({ name: 'conversation.input.left', id: 'oh-my-knowledge.composer.picker' }),
        expect.objectContaining({ name: 'conversation.input.dock', id: 'oh-my-knowledge.composer.chips' }),
        expect.objectContaining({ name: 'tool.call.toolview', key: 'kb_edit' }),
        expect.objectContaining({ name: 'tool.call.toolview', key: 'kb_write' }),
        expect.objectContaining({ name: 'tool.call.toolview', key: 'kb_create' }),
        expect.objectContaining({ name: 'tool.call.toolview', key: 'kb_move' }),
        expect.objectContaining({ name: 'tool.call.toolview', key: 'kb_delete' }),
        expect.objectContaining({ name: 'plugins.bundle.config', key: 'oh-my-knowledge' }),
      ]),
    )
    expect(cleanups.length).toBeGreaterThan(0)
    expect(connectionResetHandlers.length).toBe(1)
    expect(themeChangeHandlers.length).toBe(1)

    const mainSlot = registeredSlots.find(slot => slot.name === 'main' && slot.key === KB_PANEL_ID)
    const injected = mainSlot?.inject?.() as {
      api?: {
        listKnowledgeBases(): Promise<unknown[]>
      }
      navActions?: unknown
      desktop?: { pickDirectory(path?: string): Promise<unknown> }
      hooks?: {
        nav?: { getSnapshot(): unknown }
        desktopState?: { getSnapshot(): { connectionGeneration: number; canPickDirectory: boolean; canSaveAs: boolean } }
        colorScheme?: { getSnapshot(): 'light' | 'dark' }
      }
    }
    expect(injected?.hooks?.desktopState?.getSnapshot()).toEqual({
      connectionGeneration: 0,
      canPickDirectory: false,
      canSaveAs: false,
    })
    expect(injected?.hooks?.colorScheme?.getSnapshot()).toBe('light')

    // Built client bundle must dispatch unary RPCs through POST /api/oh-my-knowledge/rpc resolved against document.baseURI.
    expect(await injected.api!.listKnowledgeBases()).toEqual([])
    expect(fetchCalls).toEqual([{
      url: 'dsh-app://app/api/oh-my-knowledge/rpc',
      method: 'POST',
      body: JSON.stringify({ method: KB_RPC_METHODS.kbList, payload: {} }),
      credentials: 'same-origin',
    }])

    // Render KnowledgePage with DSH <=0.2.2 standard props (no global useTheme) to guard against blank-page crashes.
    expect(mainSlot?.component).toBeTypeOf('function')
    expect(() => mainSlot!.component!({
      api: injected.api,
      navActions: injected.navActions,
      desktop: injected.desktop,
      useNav: <T,>(sel: (s: unknown) => T) => sel(injected.hooks!.nav!.getSnapshot()),
      useDesktopState: <T,>(sel: (s: unknown) => T) => sel(injected.hooks!.desktopState!.getSnapshot()),
      useColorScheme: <T,>(sel: (s: unknown) => T) => sel(injected.hooks!.colorScheme!.getSnapshot()),
      renderSlot: () => null,
      t: (key: string) => key,
    })).not.toThrow()

    // Simulate connection/reset, theme/change, and late activation of optional uiWorkspace/fileActions/theme services
    connectionResetHandlers[0]!()
    themeChangeHandlers[0]!({ active: { colorScheme: 'dark' } })
    expect(injected?.hooks?.colorScheme?.getSnapshot()).toBe('dark')

    optionalServices.uiWorkspace = {
      listDirectory: async (path = '/home') => ({ path, entries: [], crumbs: [], truncated: false }),
    }
    optionalServices.fileActions = { canSaveAs: true, save: async () => ({ status: 'cancelled' }) }
    optionalServices.theme = { getTheme: () => ({ active: { colorScheme: 'light' } }) }
    const registeredTriggerSources: Array<{ trigger: string; name: string; order?: number }> = []
    const registeredUserTextRules: Array<{ id: string; order: number }> = []
    let triggerSourceDisposed = false
    let userTextRuleDisposed = false
    let mentionSlotDisposed = false
    const originalRegister = mockCtx.slots.register.bind(mockCtx.slots)
    mockCtx.slots.register = (desc, component) => {
      const dispose = originalRegister(desc, component)
      if (desc.name === 'conversation.user.text.node' && desc.key === 'oh-my-knowledge') {
        return () => {
          mentionSlotDisposed = true
          dispose()
        }
      }
      return dispose
    }
    optionalServices.inputTriggers = {
      registerSource(source: { trigger: string; name: string; order?: number }) {
        registeredTriggerSources.push(source)
        return () => { triggerSourceDisposed = true }
      },
    }
    optionalServices.uiConversation = {
      userText: {
        register(rule: { id: string; order: number }) {
          registeredUserTextRules.push(rule)
          return () => { userTextRuleDisposed = true }
        },
      },
    }
    injectedWatchers.get('uiWorkspace')?.()
    injectedWatchers.get('fileActions')?.()
    injectedWatchers.get('theme')?.()
    injectedWatchers.get('inputTriggers')?.()
    injectedWatchers.get('uiConversation')?.()

    expect(registeredTriggerSources).toEqual([
      expect.objectContaining({ trigger: '@', name: 'oh-my-knowledge', order: -10 }),
    ])
    expect(registeredUserTextRules).toEqual([
      expect.objectContaining({ id: 'oh-my-knowledge', order: 20 }),
    ])
    expect(registeredSlots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'conversation.user.text.node', key: 'oh-my-knowledge' }),
      ]),
    )

    expect(injected?.hooks?.desktopState?.getSnapshot()).toEqual({
      connectionGeneration: 1,
      canPickDirectory: true,
      canSaveAs: true,
    })
    expect(injected?.hooks?.colorScheme?.getSnapshot()).toBe('light')

    expect(await injected.desktop!.pickDirectory()).toMatchObject({ path: '/home' })
    expect(await injected.desktop!.pickDirectory('/home/docs')).toMatchObject({ path: '/home/docs' })

    for (const dispose of cleanups) dispose()
    expect(appendedHeadNodes.every(node => node.removed)).toBe(true)
    expect(triggerSourceDisposed).toBe(true)
    expect(userTextRuleDisposed).toBe(true)
    expect(mentionSlotDisposed).toBe(true)
  })
})
