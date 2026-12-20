/** Cap ordinary API requests before parsing, cloning, authentication adapters
 * or forwarding to a Durable Object. Content-Type and Content-Length are
 * advisory. Signed deliveries and check collectors have separate protocols. */
export const MAX_JSON_BYTES = 1024 * 1024
const bounded = new WeakSet<Request>()

const limits: readonly [RegExp, number][] = [
  [/^\/v1(?:\/|$)/, 65_536],
  [/^\/api\/agent\/connections\/github(?:\/start)?$/, 2048],
  [/^\/api\/objectives\//, 32 * 1024],
  [/^\/api\/agent\/provider-keys$/, 4096],
  [/^\/api\/workspace\/(?:members|invitations(?:\/preview)?|accept)$/, 4096],
  [/^\/api\/tenants\/[^/]+\/workspace\/(?:members|invitations)$/, 4096],
  [/^\/api\/agent\/slack-access$/, 16_384],
  [/^\/api\/automations\/webhooks\//, 65_536],
  [/^\/api\/conversations\/[^/]+\/workspace\/automation\/webhook$/, 65_536],
  [/^\/api\/agent\/preferences$/, 512 * 1024],
  [/^\/api\/agent\/integrations(?:\/|$)/, 12_288],
  [/^\/api\/agent\/commit$/, 32 * 1024],
  [/^\/api\/agent\/credential-consent$/, 8192],
  [/^\/api\/agent\/credential-consents\/decision$/, 2048],
  [/^\/api\/agent\/credential-use$/, 300 * 1024],
  [/^\/api\/work-run-transfers(?:\/|$)/, 4096],
  [/^\/api\/session\/agent$/, 1024],
  [/^\/api\/tenants\/[^/]+\/agents\/[^/]+\/internet$/, 16_384],
  [/^\/api\/tenants\/default\/agents\/default\/browser-access$/, 4096],
  [/^\/api\/conversations\/[^/]+\/workspace\/(?:profile|discard|automation\/slack-destination\/verify)$/, 4096],
  [/^\/api\/conversations\/[^/]+\/(?:providers\/repair|workspace\/checks)$/, 16_384],
]

function limitFor(path: string) {
  const canonical = path.replace(/\/+/g, "/").replace(/\/$/, "")
  return limits.find(([pattern]) => pattern.test(canonical))?.[1] ?? MAX_JSON_BYTES
}

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: { "cache-control": "private, no-store" } })
}

const exceeded = () => failure(413, "request body too large")

/** Resolve errors before stream cancellation. A stalled cancel handler must
 * not postpone the response. The sink never retains more than the cap. */
function boundedBody(body: ReadableStream<Uint8Array>, limit: number, timeout: number) {
  let bytes = new Uint8Array(Math.min(limit, 4096))
  let size = 0
  const abort = new AbortController()
  return new Promise<Response | Uint8Array<ArrayBuffer>>((resolve) => {
    const timer = setTimeout(() => {
      resolve(failure(408, "request body timed out"))
      abort.abort()
    }, timeout)
    const sink = new WritableStream<Uint8Array>({
      write(value) {
        const needed = size + value.byteLength
        if (needed > limit) {
          clearTimeout(timer)
          resolve(exceeded())
          throw new Error("request body too large")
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
      resolve(failure(400, "invalid request body"))
    })
  })
}

export async function boundApiRequest(request: Request, timeout = 5000): Promise<Request | Response> {
  if (!request.body || bounded.has(request)) return request
  const limit = limitFor(new URL(request.url).pathname)
  if (Number(request.headers.get("content-length")) > limit) {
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
