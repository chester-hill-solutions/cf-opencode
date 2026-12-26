import { bodyPolicy, exceedsLimit, type BodyReply } from "./blood/api-request-body.js"
import { backend } from "./blood/backend.js"

/** Cap ordinary API requests before parsing, cloning, authentication adapters
 * or forwarding to a Durable Object. Content-Type and Content-Length are
 * advisory. Signed deliveries and check collectors have separate protocols. */
export const MAX_JSON_BYTES = backend.maxJsonBytes()
const bounded = new WeakSet<Request>()

function limitFor(path: string) {
  return backend.requestBodyLimit(path)
}

function failure([status, error]: BodyReply) {
  return Response.json({ error }, { status, headers: { "cache-control": bodyPolicy.cache } })
}

const exceeded = () => failure(bodyPolicy.large)

/** Resolve errors before stream cancellation. A stalled cancel handler must
 * not postpone the response. The sink never retains more than the cap. */
function boundedBody(body: ReadableStream<Uint8Array>, limit: number, timeout: number) {
  let bytes = new Uint8Array(Math.min(limit, 4096))
  let size = 0
  const abort = new AbortController()
  return new Promise<Response | Uint8Array<ArrayBuffer>>((resolve) => {
    const timer = setTimeout(() => {
      resolve(failure(bodyPolicy.timeoutReply))
      abort.abort()
    }, timeout)
    const sink = new WritableStream<Uint8Array>({
      write(value) {
        const needed = size + value.byteLength
        if (exceedsLimit(needed, limit)) {
          clearTimeout(timer)
          resolve(exceeded())
          throw new Error(bodyPolicy.large[1])
        }
        if (needed > bytes.length) {
          const larger = new Uint8Array(Math.min(limit, Math.max(needed, bytes.length * 2)))
          larger.set(bytes)
          bytes = larger
        }
        bytes.set(value, size)
        size = needed
      },
    })
    void body.pipeTo(sink, { signal: abort.signal }).then(() => {
      clearTimeout(timer)
      resolve(bytes.subarray(0, size))
    }, () => {
      clearTimeout(timer)
      resolve(failure(bodyPolicy.invalid))
    })
  })
}

export async function boundApiRequest(request: Request, timeout = bodyPolicy.timeout): Promise<Request | Response> {
  if (!request.body || bounded.has(request)) return request
  const limit = limitFor(new URL(request.url).pathname)
  if (exceedsLimit(Number(request.headers.get("content-length")), limit)) {
    void request.body.cancel().catch(() => undefined)
    return exceeded()
  }
  const bytes = await boundedBody(request.body, limit, timeout)
  if (bytes instanceof Response) return bytes
  const headers = new Headers(request.headers)
  headers.delete("content-length")
  headers.delete("transfer-encoding")
  const copy = new Request(request, { body: bytes, headers })
  bounded.add(copy)
  return copy
}
