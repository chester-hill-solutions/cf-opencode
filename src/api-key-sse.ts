/**
 * Bounded revalidation for long-lived SSE responses authenticated by a
 * hashed tenant API key. A revoked/expired key (or a removed binding) closes
 * the stream rather than leaking events until the client disconnects.
 */

export const API_KEY_SSE_REVALIDATE_INTERVAL_MS = 1_000
export const API_KEY_SSE_MAX_LIFETIME_MS = 15 * 60 * 1000

/** Error returned by the revalidation callback when the credential no longer authorizes the stream. */
export interface StreamRevalidationFailure {
  code: string
  message: string
}

export interface StreamRevalidationOptions {
  intervalMs?: number
  maxLifetimeMs?: number
}

function errorFrame(failure: StreamRevalidationFailure): Uint8Array {
  return new TextEncoder().encode(
    `event: error\ndata: ${JSON.stringify({ type: "error", code: failure.code, message: failure.message })}\n\n`,
  )
}

/**
 * Wrap an SSE response body. Between chunks the reader is pumped normally;
 * timers independently revalidate the key and enforce a maximum stream
 * lifetime. Any failure emits one terminal error frame and cancels upstream.
 */
export function revalidateEventStream(
  response: Response,
  revalidate: () => Promise<StreamRevalidationFailure | undefined>,
  options: StreamRevalidationOptions = {},
): Response {
  if (response.status !== 200 || !response.body) return response
  const intervalMs = Math.max(10, options.intervalMs ?? API_KEY_SSE_REVALIDATE_INTERVAL_MS)
  const maxLifetimeMs = Math.max(intervalMs, options.maxLifetimeMs ?? API_KEY_SSE_MAX_LIFETIME_MS)
  const reader = response.body.getReader()
  let closed = false
  let timer: ReturnType<typeof setInterval> | undefined
  let lifetime: ReturnType<typeof setTimeout> | undefined
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined

  const stopTimers = () => {
    if (timer !== undefined) clearInterval(timer)
    if (lifetime !== undefined) clearTimeout(lifetime)
    timer = undefined
    lifetime = undefined
  }

  const terminate = async (failure: StreamRevalidationFailure): Promise<void> => {
    if (closed) return
    closed = true
    stopTimers()
    try {
      controllerRef?.enqueue(errorFrame(failure))
      // Let the terminal frame drain to a pending reader before closing.
      await Promise.resolve()
      controllerRef?.close()
    } catch {
      // The consumer may already have closed the stream.
    }
    try { await reader.cancel() } catch { /* upstream already gone */ }
  }

  const check = async (): Promise<void> => {
    if (closed) return
    try {
      const failure = await revalidate()
      if (failure) await terminate(failure)
    } catch {
      await terminate({ code: "api_key_revalidation_unavailable", message: "API key revalidation failed" })
    }
  }

  const settle = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return
    closed = true
    stopTimers()
    try { controller.close() } catch { /* already closed */ }
  }

  const pump = (controller: ReadableStreamDefaultController<Uint8Array>): void => {
    reader.read().then(({ done, value }) => {
      if (closed) return
      if (done) { settle(controller); return }
      if (value) controller.enqueue(value)
      pump(controller)
    }, () => settle(controller))
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller
      timer = setInterval(() => { void check() }, intervalMs)
      lifetime = setTimeout(() => {
        void terminate({ code: "stream_lifetime_expired", message: "stream lifetime reached its maximum" })
      }, maxLifetimeMs)
      pump(controller)
    },
    cancel(reason) {
      closed = true
      stopTimers()
      return reader.cancel(reason)
    },
  }, { highWaterMark: 0 })

  return new Response(stream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}
