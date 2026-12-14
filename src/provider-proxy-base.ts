/** Portable provider proxy base. The Worker keeps the fixed default. */
const DEFAULT_BASE = "http://provider.aboiteau"
let base = DEFAULT_BASE

function loopback(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1"
}

function clean(url: URL, raw: string): boolean {
  if (raw === DEFAULT_BASE) return true
  return url.protocol === "http:" && loopback(url.hostname) &&
    !url.username && !url.password && !url.search && !url.hash &&
    (url.pathname === "/" || url.pathname === "")
}

export function configureProviderProxyBase(value: string | undefined): string {
  if (value === undefined || value === "") { base = DEFAULT_BASE; return base }
  let url: URL
  try { url = new URL(value) } catch { throw new Error("Invalid provider proxy base URL") }
  if (!clean(url, value)) throw new Error("Provider proxy base must be http://provider.aboiteau or a loopback http URL")
  base = url.origin
  return base
}

export function providerProxyBaseURL(): string { return base }

/** Session-lifetime grant: the host revokes on stop; idle sessions are not cut at 15m. */
export function sessionProviderScope<T extends { expiresAt: number }>(scope: T, ttlMs = 24 * 60 * 60_000): T {
  scope.expiresAt = Date.now() + ttlMs
  return scope
}
