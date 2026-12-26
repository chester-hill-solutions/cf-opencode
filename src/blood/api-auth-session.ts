import type { AuthBinding, BrowserSession, SessionWindowIssue } from "../auth-session"
import { bool, callOut, wasm, writeBytes, writeText } from "./runtime.js"

export type AuthFailure = SessionWindowIssue | "missing" | "badID" | "invalid" | "postOnly" | "readWrite" |
  "tokens" | "unauthorized" | "config" | "unavailable" | "revoked" | "user" | "unbound" | "tenant" |
  "origin" | "secret" | "csrf"
type Failure = { status: number; error: string; allow?: string }
type Credential = -1 | 0 | 1 | 2

// Keep opaque identifiers in host memory, including malformed input.
const sessionPattern = /^[A-Za-z0-9_-]{1,128}$/

function validText(value: unknown, check: (pointer: number, length: number) => number): boolean {
  if (typeof value !== "string") return false
  const { pointer, length } = writeText(value)
  return bool(check(pointer, length))
}

function tenantValid(value: unknown): boolean {
  return validText(value, wasm.auth_tenant)
}

function dateValid(value: unknown): boolean {
  return typeof value === "number" && bool(wasm.auth_timestamp(value))
}

function nullable(value: unknown, valid: (input: unknown) => boolean): number {
  if (value === undefined) return 0
  if (value === null) return 1
  return valid(value) ? 2 : 3
}

const issues = [undefined, "expired", "absolute", "idle"] as const

export const authSession = {
  errors: JSON.parse(callOut(wasm.auth_errors)) as Record<AuthFailure, Failure>,
  validID(value: string) {
    return sessionPattern.test(value)
  },
  identity(id: unknown, user: unknown, email: unknown) {
    return bool(wasm.auth_identity(Number(typeof id === "string" && sessionPattern.test(id)),
      Number(validText(user, wasm.auth_user)), typeof email === "string" ? email.length : 0))
  },
  binding(value: Record<string, unknown>, put: boolean) {
    const { sessionID, tenantID, agentID, userID, slackTeamID, createdAt, revokedAt } = value
    return bool(wasm.auth_binding(Number(put), Number(typeof sessionID === "string" && sessionPattern.test(sessionID)),
      Number(tenantValid(tenantID)), Number(tenantValid(agentID)), Number(validText(userID, wasm.auth_user)),
      nullable(slackTeamID, tenantValid), Number(dateValid(createdAt)), nullable(revokedAt, dateValid)))
  },
  path(raw: string, action: string | undefined, extra: string | undefined) {
    return bool(wasm.auth_path(Number(Boolean(raw)), Number(action !== undefined), Number(action === "revoke"), Number(extra !== undefined)))
  },
  route(valid: boolean, revoke: boolean, method: string) {
    const { pointer, length } = writeText(method)
    return callOut((out, n) => wasm.auth_route(Number(valid), Number(revoke), pointer, length, out, n)) as
      "read" | "write" | "revoke" | "badID" | "postOnly" | "readWrite"
  },
  owner(count: number) {
    return bool(wasm.auth_owner(count))
  },
  window(now: number, session: Pick<BrowserSession, "expiresAt" | "createdAt" | "updatedAt">, absolute: number, idle: number) {
    // NaN stands for an absent or not-yet-read date. Preserve short circuiting.
    const expires = session.expiresAt === undefined ? NaN : Number(session.expiresAt)
    if (wasm.auth_window(now, expires, NaN, NaN, absolute, idle)) return 1
    const created = session.createdAt === undefined ? NaN : Number(session.createdAt)
    if (wasm.auth_window(now, NaN, created, NaN, absolute, idle)) return 2
    const updated = session.updatedAt === undefined ? NaN : Number(session.updatedAt)
    return wasm.auth_window(now, NaN, NaN, updated, absolute, idle)
  },
  issue(code: number) {
    return issues[code]
  },
  read(configError: boolean, found: boolean, issue: number) {
    return callOut((out, n) => wasm.auth_read(Number(configError), Number(found), issue, out, n)) as
      "config" | "unauthorized" | SessionWindowIssue | "resolve"
  },
  inherit(existing: boolean, teamMissing: boolean, revokedMissing: boolean) {
    const mask = wasm.auth_inherit(Number(existing), Number(teamMissing), Number(revokedMissing))
    return { created: Boolean(mask & 1), team: Boolean(mask & 2), revoked: Boolean(mask & 4) }
  },
  first<T>(candidates: (T | null)[]): T | null {
    const { pointer, length } = writeBytes(Uint8Array.from(candidates, value => Number(value !== null)))
    return candidates[wasm.auth_first(pointer, length)] ?? null
  },
  start(header: boolean, cookie = -1) {
    return callOut((out, n) => wasm.auth_start(Number(header), cookie, out, n)) as "bearer" | "cookie" | "read" | "unauthorized"
  },
  bearer(api: Credential, mcp: Credential = -1) {
    return callOut((out, n) => wasm.auth_bearer(api, mcp, out, n)) as "api" | "checkMcp" | "mcp" | "tokens" | "unauthorized"
  },
  bound(binding: AuthBinding | null, session: BrowserSession, tenant: string | undefined) {
    return callOut((out, n) => wasm.auth_bound(Number(Boolean(binding)), Number(Boolean(binding?.revokedAt)),
      Number(binding?.userID === session.userID), Number(tenant !== undefined), Number(binding?.tenantID === tenant), out, n)) as
      "method" | "revoked" | "user" | "unbound" | "tenant"
  },
  safe(method: string) {
    const { pointer, length } = writeText(method)
    return bool(wasm.auth_safe(pointer, length))
  },
  csrf(trusted: boolean, configured = -1, matches = -1) {
    return callOut((out, n) => wasm.auth_csrf(Number(trusted), configured, matches, out, n)) as
      "origin" | "checkSecret" | "secret" | "sign" | "csrf" | "allow"
  },
  source(parts: string[]) {
    return wasm.auth_tenant_source(Number(parts[0] === "api"), Number(parts[1] === "tenants"), Number(parts[1] === "conversations"))
  },
}
