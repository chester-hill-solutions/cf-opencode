import { authConfigured, signupEnabled } from "./auth-config"
import { identityResult, identityStep, IdentityStep } from "./blood/api-identity-health"
import type { Env } from "./env"
import { tenancyMode } from "./tenancy"

/** Compile the deployed routing and account queries without reading customer rows. */
const ROUTING_SCHEMA = `SELECT t.id, t.slack_team_id, a.id, a.tenant_id, b.agent_id, b.channel_id, b.slack_team_id
  FROM tenants t, agents a, channel_bindings b LIMIT 0`
const ACCOUNT_SCHEMA = `SELECT t.owner_user_id, u.email_verified, s.user_id, a.user_id, v.identifier,
  w.source_reply_sha256, w.claimed_user_id, w.claimed_tenant_id
  FROM tenants t, "user" u, "session" s, account a, verification v, work_run_transfers w LIMIT 0`

async function probe(env: Env, sql: string): Promise<boolean> {
  try {
    const db = env.TENANCY
    if (!db) return false
    await db.prepare(sql).bind().all()
    return true
  } catch {
    return false
  }
}

type Health = { ok: boolean; detail?: string }

function configuration(env: Env): IdentityStep {
  let step = identityStep(IdentityStep.Secret, Boolean(env.BETTER_AUTH_SECRET))
  for (;;) {
    let yes: boolean
    switch (step) {
      case IdentityStep.SignupSet: yes = env.SIGNUP_ENABLED !== undefined; break
      case IdentityStep.RoutingBinding:
      case IdentityStep.AccountBinding: yes = Boolean(env.TENANCY); break
      case IdentityStep.Strict: yes = tenancyMode(env) === "strict"; break
      case IdentityStep.Auth: yes = authConfigured(env); break
      case IdentityStep.SignupDisabled: yes = env.SIGNUP_ENABLED === "false"; break
      case IdentityStep.Signup: yes = signupEnabled(env); break
      default: return step
    }
    step = identityStep(step, yes)
  }
}

async function runProbes(env: Env, step: IdentityStep): Promise<Health> {
  switch (step) {
    case IdentityStep.RoutingOnly:
    case IdentityStep.RoutingFirst:
      return runProbes(env, identityStep(step, await probe(env, ROUTING_SCHEMA)))
    case IdentityStep.Account:
      return runProbes(env, identityStep(step, await probe(env, ACCOUNT_SCHEMA)))
    default: return identityResult(step)
  }
}

export async function identityHealth(env: Env): Promise<Health> {
  return runProbes(env, configuration(env))
}
