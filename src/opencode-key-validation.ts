import { validProviderKeyShape } from "./blood/api-provider-keys"
import { workBackend as backend } from "./blood/api-work"

export type OpencodeKeyValidation = { ok: true } | { ok: false; status: 400 | 503; code: "OPENCODE_KEY_REJECTED" | "OPENCODE_KEY_UNAVAILABLE"; error: string }
export interface OpencodeKeyValidationOptions { fetcher?: (request: Request) => Promise<Response>; timeoutMs?: number }
const policy = backend.opencodeIssuerPolicy()
const rejected = (): OpencodeKeyValidation => ({ ...policy.rejected })
const unavailable = (): OpencodeKeyValidation => ({ ...policy.unavailable })
/** Issuer authentication only: no inference, onboarding mutation, redirects or response diagnostics. */
export async function validateOpencodeKey(key: unknown, options: OpencodeKeyValidationOptions = {}): Promise<OpencodeKeyValidation> {
  if (typeof key !== "string" || !validProviderKeyShape(key)) return rejected()
  const controller = new AbortController(), { cap, minMs, maxMs } = policy
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Math.max(minMs, Math.min(maxMs, options.timeoutMs!)) : maxMs
  let stopped = false, timer: ReturnType<typeof setTimeout> | undefined
  let reader: { cancel(reason?: unknown): Promise<void> } | undefined
  const operation = (async (): Promise<OpencodeKeyValidation> => {
    const request = new Request("https://opencode.ai/inference/v1/models", { method: "GET", redirect: "manual", signal: controller.signal, headers: { authorization: "Bearer " + key, accept: "application/json" } })
    const response = await (options.fetcher ?? (request => fetch(request)))(request)
    if (stopped || response.status !== policy.ok) {
      void response.body?.cancel().catch(() => {})
      return !stopped && (response.status === policy.reject[0] || response.status === policy.reject[1]) ? rejected() : unavailable()
    }
    const length = response.headers.get("content-length")
    if (!response.body || (length !== null && Number(length) > cap)) { void response.body?.cancel().catch(() => {}); return unavailable() }
    const bodyReader = response.body.getReader(); reader = bodyReader
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false })
    let bytes = 0, text = ""
    for (;;) {
      const part = await bodyReader.read()
      if (part.done) break
      bytes += part.value.byteLength
      if (stopped || bytes > cap) return unavailable()
      text += decoder.decode(part.value, { stream: true })
    }
    return backend.validOpencodeCatalogue(JSON.parse(text + decoder.decode()) as unknown) ? { ok: true } : unavailable()
  })()
  try {
    return await Promise.race([operation, new Promise<OpencodeKeyValidation>(resolve => { timer = setTimeout(() => resolve(unavailable()), timeoutMs) })])
  } catch { return unavailable() }
  finally {
    stopped = true
    if (timer) clearTimeout(timer)
    controller.abort()
    try { void reader?.cancel().catch(() => {}) } catch {}
  }
}
