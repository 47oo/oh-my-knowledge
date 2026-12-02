import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import * as plugin from '../../src/index.ts'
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

  it('registers /oh-my-knowledge RPC channel, enforces owner principal, and cleans up on dispose', async () => {
    const ctx = new Context()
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

    ctx.provide('webServer' as never, {} as never)
    ctx.provide('connection', connectionStub as never)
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
})
