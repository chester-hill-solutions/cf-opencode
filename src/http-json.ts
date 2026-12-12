import { boundApiRequest } from "./request-body.js"

/** Parse a request body that is expected to contain a JSON object. */
export async function parseObjectJson(
  request: Request,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: "invalid json" | "body must be an object" | "request body too large" }> {
  let value: unknown
  try {
    const input = await boundApiRequest(request)
    if (input instanceof Response) return { ok: false, error: input.status === 413 ? "request body too large" : "invalid json" }
    value = await input.json()
  } catch {
    return { ok: false, error: "invalid json" }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, error: "body must be an object" }
  }
  return { ok: true, value: value as Record<string, unknown> }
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
  if (!body) throw new Error("Response has no body")
  if (declaredBytes > maxBytes) {
    void body.cancel().catch(() => {})
    throw new Error("Response exceeds its size limit")
  }

  const bytes = new Uint8Array(maxBytes)
  let offset = 0
  const abort = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("Response exceeded its read deadline"))
      abort.abort()
    }, timeoutMs)
  })
  const sink = new WritableStream<Uint8Array>({ write(chunk) {
    if (chunk.byteLength > bytes.byteLength - offset) throw new Error("Response exceeds its size limit")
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
