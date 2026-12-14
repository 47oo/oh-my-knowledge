import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import * as records from '@deepseek-ai/dsh-session-store'
import { createKbProjection, KbSessionStateService } from '../src/agent/projection.ts'
import { onTestFinished } from 'vitest'

export async function createTestSession(id: SessionId, meta?: SessionHeaderMeta) {
  const ctx = new Context()
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(MemorySessionDataService)
  return createUnpublishedSession(ctx, { id, meta })
}

// Detached test sessions have no registry driving their projection.
export function createTestSessionState() {
  const projection = createKbProjection(records)
  return new KbSessionStateService(records, {
    stateOf(session) {
      return session.snapshotEvents().reduce((state, event) => projection.apply(state, event), projection.init())
    },
  })
}
