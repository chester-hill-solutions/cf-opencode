/**
 * Harness-only rate-limit helpers for the staging G1-C parity run.
 *
 * Retry/backoff applies only to the Worker's staging `RATE_LIMITED` 429
 * contract and never to quota/admission 429s. Retry-After is honored as a
 * bounded delay; pacing keeps message submissions below the per-client window.
 */

export interface RateLimitPolicy {
  maxAttempts: number
  maxWaitMs: number
  fallbackDelayMs: number
}

export const DEFAULT_RATE_LIMIT_POLICY: RateLimitPolicy = {
  maxAttempts: 3,
  maxWaitMs: 65_000,
  fallbackDelayMs: 1_000,
}

function errorCodes(value: unknown): string[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return []
  const record = value as { code?: unknown; error?: unknown }
  const codes: string[] = []
  if (typeof record.code === "string") codes.push(record.code)
  if (typeof record.error === "string") codes.push(record.error)
  if (typeof record.error === "object" && record.error !== null) {
    const nested = (record.error as { code?: unknown }).code
    if (typeof nested === "string") codes.push(nested)
  }
  return codes
}

export function isRateLimitedResponse(status: number, body: unknown, code?: string): boolean {
  if (status !== 429) return false
  const codes = [...(code === undefined ? [] : [code]), ...errorCodes(body)]
    .map(item => item.trim().toLowerCase()).filter(Boolean)
  if (codes.includes("quota_exceeded") || codes.includes("admission_in_progress")) return false
  return codes.includes("rate_limited")
}

export function isRateLimitedError(status: number, code?: string): boolean {
  return status === 429 && typeof code === "string" && code.trim().toLowerCase() === "rate_limited"
}

function numericRetryAfterMs(raw: string): number | undefined {
  if (!/^\d+(?:\.\d+)?$/.test(raw)) return undefined
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1_000 : undefined
}

function dateRetryAfterMs(raw: string, now: number): number | undefined {
  if (raw.length === 0) return undefined
  const at = Date.parse(raw)
  return Number.isFinite(at) && at >= now ? at - now : undefined
}

export function retryAfterDelayMs(
  header: string | null | undefined,
  attempt: number,
  policy: Pick<RateLimitPolicy, "fallbackDelayMs" | "maxWaitMs"> = DEFAULT_RATE_LIMIT_POLICY,
  now: number = Date.now(),
): number {
  const raw = header?.trim() ?? ""
  const parsed = numericRetryAfterMs(raw) ?? dateRetryAfterMs(raw, now)
  const fallback = policy.fallbackDelayMs * 2 ** Math.max(0, attempt - 1)
  const delay = parsed ?? fallback
  return Math.max(0, Math.min(policy.maxWaitMs, Math.round(delay)))
}

export interface RequestPacer {
  readonly intervalMs: number
  wait(): Promise<void>
}

export function createRequestPacer(options: {
  intervalMs: number
  sleep: (ms: number) => Promise<void>
  now?: () => number
}): RequestPacer {
  const now = options.now ?? Date.now
  let last: number | undefined
  return {
    intervalMs: options.intervalMs,
    async wait() {
      if (options.intervalMs <= 0) return
      const started = now()
      if (last !== undefined) {
        const remaining = options.intervalMs - (started - last)
        if (remaining > 0) await options.sleep(remaining)
      }
      last = now()
    },
  }
}
