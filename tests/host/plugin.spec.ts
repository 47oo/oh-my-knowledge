import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { Context, Service } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as plugin from '../../src/index.ts'
import { KnowledgeClientApi } from '../../src/client/api.ts'
import { resolveKnowledgeConfig } from '../../src/host/config.ts'
import { KB_RPC_CHANNEL, KB_RPC_METHODS, pingResponseSchema } from '../../src/shared/protocol.ts'

type RpcHandler = (
  method: string,
  payload: unknown,
  signal: AbortSignal,
  peer: { principal: { kind: string } },
) => Promise<{ ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }>

describe('oh-my-knowledge Host plugin (M0)', () => {
  it('resolves defaultRoot from DSH_HOME and validates config fields', () => {
    const resolved = resolveKnowledgeConfig({}, { DSH_HOME: '/tmp/custom-dsh' })
    expect(resolved.defaultRoot).toBe('/tmp/custom-dsh/knowledge')
    expect(resolved.defaultAssetsDir).toBe('assets')
    expect(resolved.maxImageBytes).toBe(15 * 1024 * 1024)
    expect(resolved.maxSourceFileBytes).toBe(50 * 1024 * 1024)

    expect(() => resolveKnowledgeConfig({ defaultAssetsDir: '../escape' })).toThrow(/defaultAssetsDir/)
    expect(() => resolveKnowledgeConfig({ maxImageBytes: 10 })).toThrow(/maxImageBytes/)
  })

  it('registers /oh-my-knowledge RPC channel, enforces owner principal, and cleans up on dispose', async (t) => {
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    t.onTestFinished(() => ctx.fiber.dispose())
    const handlers = new Map<string, RpcHandler>()

    const connectionStub = {
      rpc: {
        handle(channel: string, handler: RpcHandler) {
          handlers.set(channel, handler)
          return () => {
            handlers.delete(channel)
          }
        },
      },
    }

    ctx.provide('connection', connectionStub as never)
    ctx.provide('webServer', {} as never)
    const fork = await ctx.plugin(plugin, { defaultRoot: '/tmp/omk-root' })

    const handler = handlers.get(KB_RPC_CHANNEL)
    expect(handler).toBeTypeOf('function')

    const controller = new AbortController()
    const ownerRes = await handler!(KB_RPC_METHODS.ping, {}, controller.signal, { principal: { kind: 'owner' } })
    expect(ownerRes.ok).toBe(true)
    if (ownerRes.ok) {
      const parsed = pingResponseSchema.parse(ownerRes.value)
      expect(parsed.plugin).toBe('oh-my-knowledge')
      expect(parsed.defaultRoot).toBe('/tmp/omk-root')
    }

    const guestRes = await handler!(KB_RPC_METHODS.ping, {}, controller.signal, { principal: { kind: 'guest' } })
    expect(guestRes.ok).toBe(false)
    if (!guestRes.ok) {
      expect(guestRes.error.code).toBe('kb/forbidden')
    }

    const unknownRes = await handler!('nonexistent', {}, controller.signal, { principal: { kind: 'owner' } })
    expect(unknownRes.ok).toBe(false)
    if (!unknownRes.ok) {
      expect(unknownRes.error.code).toBe('kb/unknown-method')
    }

    await fork.dispose()
    expect(handlers.has(KB_RPC_CHANNEL)).toBe(false)
  })

  it('completes unary RPCs over connection.fetch under DSH <=0.2.2 where connection.rpc.handle fails shadow inject check', async () => {
    const tmpRoot = await mkdtemp(join(tmpdir(), 'omk-v022-rpc-'))
    const prevDshHome = process.env.DSH_HOME
    process.env.DSH_HOME = tmpRoot

    interface RegisteredFetchRoute {
      readonly path: string
      readonly methods: readonly string[]
      readonly requestBody: 'buffered' | 'streaming'
      readonly fetch: (request: Request) => Promise<Response>
    }

    interface RegisteredPrefixRoute {
      readonly path: string
      readonly dispatch: (request: Request) => Promise<Response>
    }

    const prefixRoutes = new Map<string, RegisteredPrefixRoute>()
    const fetchRoutes = new Map<string, RegisteredFetchRoute>()

    // Faithful model of DSH v0.2.2-rc.5 HostConnectionService:
    // the defining plugin injects only ['credentials'] (not 'webServer'), so
    // `owner.webServer.register(...)` inside `get rpc().handle()` throws
    // `cannot get property "webServer" without inject` through Cordis's shadow context.
    class LegacyV022ConnectionService extends Service {
      constructor(ctx: Context) {
        super(ctx, 'connection')
      }

      get rpc() {
        const owner = this.ctx as Context & {
          webServer: { register: (route: RegisteredPrefixRoute) => () => void }
        }
        return {
          handle: (channel: string, handler: RpcHandler) => {
            const route: RegisteredPrefixRoute = {
              path: channel,
              dispatch: async (request: Request) => {
                const body = await request.json() as { rpcId: string; method: string; payload: unknown }
                const result = await handler(body.method, body.payload, request.signal, { principal: { kind: 'owner' } })
                return Response.json({ type: 'server-response', rpcId: body.rpcId, result })
              },
            }
            return owner.effect(
              () => owner.webServer.register(route),
              `client-connection: ${channel} rpc channel`,
            )
          },
        }
      }

      get fetch() {
        const owner = this.ctx
        return {
          register: (route: RegisteredFetchRoute) => owner.effect(() => {
            fetchRoutes.set(route.path, route)
            return () => { fetchRoutes.delete(route.path) }
          }, `client-connection: ${route.path} Fetch route`),
        }
      }
    }

    const legacyConnectionPlugin = {
      name: 'client-connection',
      inject: ['credentials'] as const,
      apply(c: Context) {
        new LegacyV022ConnectionService(c)
        c.inject(['webServer'], (webCtx) => {
          const ws = webCtx.webServer as unknown as {
            register: (route: RegisteredPrefixRoute) => () => void
          }
          webCtx.effect(() => ws.register({
            path: '/api',
            dispatch: async (request: Request) => {
              const pathname = new URL(request.url).pathname
              const route = fetchRoutes.get(pathname)
              if (route === undefined || !route.methods.includes(request.method)) {
                return new Response('not found', { status: 404 })
              }
              return route.fetch(request)
            },
          }), 'client-connection: /api route')
        })
      },
    }

    // Dispatch incoming HTTP requests like DSH WebServer + frontend-static SPA fallback:
    // unmatched POST requests fall through to the static SPA resource and get 405 Method Not Allowed.
    const dispatchHttp = async (input: string | URL, init: RequestInit = {}): Promise<Response> => {
      const rawUrl = typeof input === 'string' ? input : input.toString()
      const url = new URL(rawUrl, 'dsh-app://app/')
      const request = new Request(`http://127.0.0.1${url.pathname}${url.search}`, init)
      for (const [prefix, route] of prefixRoutes) {
        if (url.pathname === prefix || url.pathname.startsWith(`${prefix}/`)) {
          return route.dispatch(request)
        }
      }
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response('method not allowed', { status: 405, headers: { allow: 'GET, HEAD' } })
      }
      return new Response('<html>spa</html>', { status: 200, headers: { 'content-type': 'text/html' } })
    }

    const webServerPlugin = {
      name: 'webserver',
      apply(c: Context) {
        c.provide('webServer', {
          register: (route: RegisteredPrefixRoute) => {
            prefixRoutes.set(route.path, route)
            return () => { prefixRoutes.delete(route.path) }
          },
        } as never)
      },
    }

    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const origFetch = globalThis.fetch
    try {
      ctx.provide('credentials' as never, {} as never)
      const webFiber = ctx.plugin(webServerPlugin)
      const connFiber = ctx.plugin(legacyConnectionPlugin)
      const omkFiber = ctx.plugin(plugin, { defaultRoot: join(tmpRoot, 'kbs') })
      await Promise.all([webFiber.await(), connFiber.await(), omkFiber.await()])
      await new Promise(resolve => setTimeout(resolve, 20))

      // Every fiber registered under ctx (including oh-my-knowledge's inject children) must stay healthy (not FAILED=3).
      for (const runtime of ctx.registry.values()) {
        for (const fiber of runtime.fibers) {
          expect(fiber.state, `fiber ${runtime.name || '<anonymous>'} (${Object.keys(fiber.inject).join(',')}) should not fail`).not.toBe(3)
        }
      }

      // Simulate Desktop Web client calling KnowledgeClientApi with global fetch & createWebConnectionRpc-like stub
      globalThis.fetch = dispatchHttp as typeof globalThis.fetch
      const clientConnection = {
        rpc: {
          async call(channel: string, endpoint: string, payload: unknown, signal?: AbortSignal) {
            const rpcId = '00000000-0000-4000-8000-000000000001'
            const res = await dispatchHttp(`${channel}/${endpoint}`.slice(1), {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
              ...signal === undefined ? {} : { signal },
            })
            if (!res.ok) throw new Error(`transport failure for ${channel}/${endpoint}: HTTP ${res.status}`)
            const body = await res.json() as { result: { ok: true; value: unknown } | { ok: false; error: { code: string; message: string; details: Record<string, unknown> } } }
            return body.result
          },
        },
      }
      const api = new KnowledgeClientApi(clientConnection as never)

      const ping = await api.ping()
      expect(ping.plugin).toBe('oh-my-knowledge')

      const initialList = await api.listKnowledgeBases()
      expect(initialList).toEqual([])

      const mounted = await api.mountKnowledgeBase({ name: 'Local Docs', rootPath: tmpRoot })
      expect(mounted.name).toBe('Local Docs')
      expect((await api.listKnowledgeBases()).map(item => item.id)).toContain(mounted.id)

      await omkFiber.dispose()
      expect(fetchRoutes.size).toBe(0)
      await connFiber.dispose()
      await webFiber.dispose()
    } finally {
      await ctx.fiber.dispose()
      globalThis.fetch = origFetch
      if (prevDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = prevDshHome
      await rm(tmpRoot, { recursive: true, force: true })
    }
  })
})
