import { authConfigured, signupEnabled } from "./auth-config"
import type { Env } from "./env"
import { tenancyMode } from "./tenancy"

/** Compile the deployed routing and account queries without reading customer rows. */
const ROUTING_SCHEMA = `SELECT t.id, t.slack_team_id, a.id, a.tenant_id, b.agent_id, b.channel_id, b.slack_team_id
  FROM tenants t, agents a, channel_bindings b LIMIT 0`
const ACCOUNT_SCHEMA = `SELECT t.owner_user_id, u.email_verified, s.user_id, a.user_id, v.identifier,
  w.source_reply_sha256, w.claimed_user_id, w.claimed_tenant_id
  FROM tenants t, "user" u, "session" s, account a, verification v, work_run_transfers w LIMIT 0`

function configurationError(env: Env): string | undefined {
  if (!authConfigured(env)) return "account configuration incomplete"
  if (env.SIGNUP_ENABLED !== "false" && !signupEnabled(env)) return "signup configuration incomplete"
  return undefined
}

export async function identityHealth(env: Env): Promise<{ ok: boolean; detail?: string }> {
  const accounts = Boolean(env.BETTER_AUTH_SECRET) || env.SIGNUP_ENABLED !== undefined
  if (!env.TENANCY) {
    if (accounts || tenancyMode(env) === "strict") return { ok: false, detail: "TENANCY binding missing" }
    return { ok: true }
  }
  const detail = accounts ? configurationError(env) : undefined
  if (detail) return { ok: false, detail }
  try {
    await env.TENANCY.prepare(ROUTING_SCHEMA).bind().all()
    if (accounts) await env.TENANCY.prepare(ACCOUNT_SCHEMA).bind().all()
    return { ok: true }
  } catch {
    return { ok: false, detail: "TENANCY unavailable or migrations incomplete" }
  }
}
