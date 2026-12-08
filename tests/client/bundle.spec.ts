import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { KB_LOCALE_NS, KB_PANEL_ID, KB_RPC_CHANNEL, KB_RPC_METHODS } from '../../src/shared/protocol.ts'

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
      '@deepseek-ai/dsh-error': expect.any(String),
      '@deepseek-ai/dsh-tools': expect.any(String),
      '@deepseek-ai/dsh-session': expect.any(String),
    })

    if (existsSync(resolve(ROOT, '.git'))) {
      const tracked = execFileSync('git', ['ls-files', 'lib/index.js', 'lib/client.js'], {
        cwd: ROOT,
        encoding: 'utf8',
      }).trim().split(/\r?\n/).filter(Boolean)
      expect(tracked).toEqual(['lib/client.js', 'lib/index.js'])
    }
  })

  it('loads built lib/client.js into DSH __ModuleLoader__ and registers sidebar + main panel', () => {
    const bundlePath = resolve(ROOT, 'lib/client.js')
    expect(existsSync(bundlePath)).toBe(true)
    const code = readFileSync(bundlePath, 'utf8')

    let loaded: RegisteredClientModule | undefined
    const mockDocument = {
      createElement: () => ({ style: {}, setAttribute: () => {}, getElementsByTagName: () => [] }),
      createElementNS: () => ({ style: {}, setAttribute: () => {} }),
      head: { appendChild: () => {} },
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
          useRef: () => ({ current: null }),
          useState: () => [null, () => {}],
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
    const registeredSlots: Array<{ name: string; id?: string; key?: string; inject?: () => unknown }> = []
    const cleanups: Array<() => void> = []

    const connectionMock = {
      rpc: {
        async call(channel: string, method: string) {
          expect(channel).toBe(KB_RPC_CHANNEL)
          expect(method).toBe(KB_RPC_METHODS.ping)
          return { ok: true, value: {} }
        },
      },
    }

    const connectionResetHandlers: Array<() => void> = []
    const injectedWatchers = new Map<string, () => void>()
    const optionalServices: Record<string, unknown> = {}
    const mockCtx = {
      effect(fn: () => (() => void) | void) {
        const dispose = fn()
        if (typeof dispose === 'function') cleanups.push(dispose)
      },
      on(event: string, listener: () => void) {
        if (event === 'connection/reset') connectionResetHandlers.push(listener)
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
          fn()
        },
        register(desc: { name: string; id?: string; key?: string }) {
          registeredSlots.push(desc)
          return () => {}
        },
      },
    }

    exportsObj.apply!(mockCtx)
    expect(registeredLocales).toContain(KB_LOCALE_NS)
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
      ]),
    )
    expect(cleanups.length).toBeGreaterThan(0)
    expect(connectionResetHandlers.length).toBe(1)

    const mainSlot = registeredSlots.find(slot => slot.name === 'main' && slot.key === KB_PANEL_ID)
    const injected = mainSlot?.inject?.() as {
      hooks?: { desktopState?: { getSnapshot(): { connectionGeneration: number; canPickDirectory: boolean; canSaveAs: boolean } } }
    }
    expect(injected?.hooks?.desktopState?.getSnapshot()).toEqual({
      connectionGeneration: 0,
      canPickDirectory: false,
      canSaveAs: false,
    })

    // Simulate connection/reset and late activation of optional uiWorkspace/fileActions services
    connectionResetHandlers[0]!()
    optionalServices.uiWorkspace = { pickDirectory: async () => '/tmp/kb' }
    optionalServices.fileActions = { canSaveAs: true, save: async () => ({ status: 'cancelled' }) }
    injectedWatchers.get('uiWorkspace')?.()
    injectedWatchers.get('fileActions')?.()

    expect(injected?.hooks?.desktopState?.getSnapshot()).toEqual({
      connectionGeneration: 1,
      canPickDirectory: true,
      canSaveAs: true,
    })

    for (const dispose of cleanups) dispose()
  })
})
