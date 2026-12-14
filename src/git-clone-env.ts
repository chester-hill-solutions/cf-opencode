/** Git credential placement and the validated proxy base. No real-token path. */
const DEFAULT_BASE = "http://git.aboiteau"
let base = DEFAULT_BASE

function parseBase(value: string): URL | undefined {
  try { return new URL(value) } catch { return undefined }
}

function loopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1"
}

function fixedOrigin(url: URL, raw: string): boolean {
  if (raw === DEFAULT_BASE) return true
  return url.protocol === "http:" && loopbackHost(url.hostname)
}

function cleanPath(url: URL): boolean {
  return !url.username && !url.password && !url.search && !url.hash && (url.pathname === "/" || url.pathname === "")
}

/** Only the fixed default or an explicit loopback origin is accepted. */
export function configureGitProxyBase(value: string | undefined): string {
  if (value === undefined || value === "") { base = DEFAULT_BASE; return base }
  const url = parseBase(value)
  if (!url || !fixedOrigin(url, value) || !cleanPath(url)) {
    throw new Error("Git proxy base must be http://git.aboiteau or a loopback http URL")
  }
  base = url.origin
  return base
}

export function gitProxyBaseURL(): string { return base }

/** Credential environment for one clone; always the scoped proxy path. */
export function gitCloneEnvironment(repo: string, proxyToken: string | undefined): Record<string, string> {
  if (!/^https:\/\/github\.com\//.test(repo) || !proxyToken) return {}
  const encoded = Buffer.from(`x-access-token:${proxyToken}`).toString("base64")
  const origin = gitProxyBaseURL()
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: `url.${origin}/.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/",
    GIT_CONFIG_KEY_1: `http.${origin}/.extraheader`,
    GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${encoded}`,
  }
}
