/**
 * Control-plane authentication. Shared by the container control server and its
 * tests; no runtime dependencies so it works in Bun and Workers. The token
 * comparisons and hex encoding run in blood/backend/control_auth.blood.
 */
import { backend } from "./blood/backend"

/** Length-independent comparison for bearer tokens. */
export function constantTimeEqual(a: string, b: string): boolean {
  return backend.constantTimeEqual(a, b)
}

/** True only for `Authorization: Bearer <token>` with the expected token. */
export function bearerAuthorized(header: string | null, token: string): boolean {
  return backend.bearerAuthorized(header ?? "", token)
}

export function bytesToHex(bytes: Uint8Array): string {
  return backend.bytesToHex(bytes)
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
