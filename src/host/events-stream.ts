import type { KnowledgeStreamEvent } from '../shared/types.ts'

/** Pub/sub bus bridging Host knowledge-base mutations and filesystem watcher updates to SSE clients. */
export class KnowledgeEventBus {
  private readonly listeners = new Set<(event: KnowledgeStreamEvent) => void>()
  private readonly streamClosers = new Set<() => void>()
  private closed = false

  /**
   * Subscribe to live knowledge base events.
   * @param listener - callback invoked synchronously for each emitted event.
   * @returns idempotent unsubscribe function.
   */
  subscribe(listener: (event: KnowledgeStreamEvent) => void): () => void {
    if (this.closed) return () => {}
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Publish an event to all subscribers while isolating subscriber failures.
   * @param event - event payload to broadcast.
   */
  emit(event: KnowledgeStreamEvent): void {
    if (this.closed) return
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (_listenerError) {
        // Isolate failing listeners so other connected clients keep receiving updates.
      }
    }
  }

  /** Stop delivering future events, close all active SSE streams, and clear heartbeat timers. */
  close(): void {
    this.closed = true
    this.listeners.clear()
    for (const closeStream of [...this.streamClosers]) {
      try {
        closeStream()
      } catch (_alreadyClosed) {
        // Stream controller was already closed by client disconnect.
      }
    }
    this.streamClosers.clear()
  }

  /**
   * Build a streaming Server-Sent Events Fetch response bound to the caller request's abort signal
   * and this bus's lifecycle.
   * @param request - incoming Fetch request carrying an optional abort signal.
   * @returns streaming `text/event-stream` Response.
   */
  createSseResponse(request: Request): Response {
    const encoder = new TextEncoder()
    let unsubscribe: (() => void) | undefined
    let heartbeat: ReturnType<typeof setInterval> | undefined
    let closeStream: (() => void) | undefined

    const cleanup = () => {
      if (heartbeat !== undefined) {
        clearInterval(heartbeat)
        heartbeat = undefined
      }
      if (unsubscribe !== undefined) {
        unsubscribe()
        unsubscribe = undefined
      }
      if (closeStream !== undefined) {
        this.streamClosers.delete(closeStream)
        closeStream = undefined
      }
    }

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (this.closed) {
          controller.close()
          return
        }

        const safeEnqueue = (chunk: string) => {
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            cleanup()
          }
        }

        closeStream = () => {
          cleanup()
          try {
            controller.close()
          } catch (_alreadyClosed) {
            // Stream may already be closed by reader cancellation.
          }
        }
        this.streamClosers.add(closeStream)

        safeEnqueue(': connected\n\n')

        unsubscribe = this.subscribe((event) => {
          safeEnqueue(`data: ${JSON.stringify(event)}\n\n`)
        })

        heartbeat = setInterval(() => {
          safeEnqueue(': ping\n\n')
        }, 25_000)

        request.signal.addEventListener('abort', () => {
          closeStream?.()
        }, { once: true })
      },
      cancel: () => {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
      },
    })
  }
}
