/**
 * Control-plane authentication. Shared by the container control server and its
 * tests; no runtime dependencies so it works in Bun and Workers.
 */

/** Length-independent comparison for bearer tokens. */
export function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let index = 0; index < a.length; index++) {
    diff |= a.charCodeAt(index) ^ b.charCodeAt(index)
  }
  return diff === 0
}

/** True only for `Authorization: Bearer <token>` with the expected token. */
export function bearerAuthorized(header: string | null, token: string): boolean {
  if (!token) return false
  return constantTimeEqual(header ?? "", `Bearer ${token}`)
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("")
}

/** HMAC-SHA256 as lowercase hex; shared by session CSRF and consent bindings. */
export async function hmacSha256Hex(secret: string, value: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  )
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))
  return bytesToHex(new Uint8Array(signature))
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  return bytesToHex(new Uint8Array(digest))
}
