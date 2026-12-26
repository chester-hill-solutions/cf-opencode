import { bodyPolicy, exceedsLimit, objectResult } from "./blood/api-request-body.js"
import { boundApiRequest } from "./request-body.js"

/** Parse a request body that is expected to contain a JSON object. */
export async function parseObjectJson(
  request: Request,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: "invalid json" | "body must be an object" | "request body too large" }> {
  let value: unknown
  try {
    const input = await boundApiRequest(request)
    if (input instanceof Response) return objectResult(input.status, false)
    value = await input.json()
  } catch {
    return objectResult(0, false)
  }
  return objectResult(0, true, value)
}

/** Read a complete JSON response under one size limit and one body deadline. */
export async function readBoundedJsonResponse(response: Response, maxBytes: number, timeoutMs: number): Promise<unknown> {
  const bytes = await readBoundedResponseBytes(response, maxBytes, timeoutMs)
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes)
  return JSON.parse(text) as unknown
}

/** Read exact body bytes under one size limit and one body deadline. */
export async function readBoundedResponseBytes(response: Response, maxBytes: number, timeoutMs: number): Promise<Uint8Array> {
  const body = response.body
  const declaredBytes = Number(response.headers.get("content-length"))
  if (!body) throw new Error(bodyPolicy.missing)
  if (exceedsLimit(declaredBytes, maxBytes)) {
    void body.cancel().catch(() => {})
    throw new Error(bodyPolicy.size)
  }

  const bytes = new Uint8Array(maxBytes)
  let offset = 0
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(bodyPolicy.deadline))
      abort.abort()
    }, timeoutMs)
  })
  const sink = new WritableStream<Uint8Array>({ write(chunk) {
    if (exceedsLimit(chunk.byteLength, bytes.byteLength - offset)) throw new Error(bodyPolicy.size)
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  } })
  try {
    await Promise.race([body.pipeTo(sink, { signal: abort.signal }), deadline])
    return bytes.subarray(0, offset)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
