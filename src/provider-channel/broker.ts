import { providerBroker as policy } from "../blood/api-provider-broker"
import type { Env } from "../env"
import { internetPolicy } from "../internet-policy"
import { createProviderProxyGrant, PROVIDER_PROXY_ID, type ProviderProxyScope } from "../provider-egress"
import type { HarnessSettings } from "../settings"
import type { AgentRef } from "../tenancy"
import { brokerIdentity, brokerKey } from "./broker-key"
import { agentSettingsName } from "../vault"
import { brokerEnabled, checkGrant, openAIKey, type ProviderGrant } from "./keys"
import { channelModel, type ProviderRecord } from "./types"

export const brokerPath = "/internal/provider-broker"
export const brokerModel = PROVIDER_PROXY_ID + "/" + channelModel
export const jobPrefix = "provider-job:"
type Admission = "check" | "consume" | "recheck"
type Broker = { scope: ProviderProxyScope; token: string; revision: number }
type Job = {
  record: ProviderRecord; grant: ProviderGrant; execution: string; broker?: Broker
  submitted?: boolean; stop?: string; model?: string
}
type BrokerEnv = Pick<Env, "PROVIDER_CHANNEL_MODES" | "CONTAINER_URL">
const unavailable = () => new Error(policy.unavailable)

export function eligibleBroker(env: BrokerEnv, settings: HarnessSettings) {
  return policy.check("eligible", {
    enabled: () => brokerEnabled(env),
    local: () => !env.CONTAINER_URL,
    model: () => settings.model === "openai/" + channelModel,
    emptyRepo: () => settings.workspaceRepo === "",
    unrestricted: () => !internetPolicy(settings).length,
  })
}

function keyFor(job: Job) {
  return brokerKey(job.grant.agent, job.record.id, job.execution)
}

function canIssue(env: Env, settings: HarnessSettings, revision?: number): revision is number {
  return policy.check("issue", { revision: () => !!revision, eligible: () => eligibleBroker(env, settings) })
}

export async function newBroker(env: Env, job: Job, settings: HarnessSettings) {
  const revision = settings.onboarding.providerRevision
  if (!canIssue(env, settings, revision) || !await openAIKey(env, job.grant.agent, revision)) return
  const proof = await createProviderProxyGrant(keyFor(job), channelModel)
  proof.scope.expiresAt = policy.expiry(job.record.created)
  return { ...proof, revision }
}

function active(job: Job, key: string) {
  return policy.check("active", {
    agent: () => job.grant.mode === "agent",
    model: () => job.model === brokerModel,
    submitted: () => !!job.submitted,
    running: () => !job.stop,
    progress: () => job.record.status === "in_progress",
    conversation: () => job.broker?.scope.conversationID === key,
    execution: () => keyFor(job) === key,
    scopeModel: () => job.broker?.scope.model === channelModel,
    live: () => (job.broker?.scope.expiresAt ?? 0) > Date.now(),
  })
}

function matchingJob(job: Job | undefined, key: string, name?: string): job is Job & { broker: Broker } {
  return !!job?.broker && policy.check("matchJob", {
    active: () => active(job, key),
    name: () => name === jobPrefix + job.record.id,
  })
}

async function allowed(env: Env, job: Job) {
  const grant = await checkGrant(env, job.grant)
  if (grant instanceof Response || !policy.check("grant", {
    sameGrant: () => grant.id === job.grant.id,
    agent: () => grant.mode === "agent",
  })) return false
  const res = await env.SETTINGS.getByName(agentSettingsName(grant.agent)).fetch("https://settings/get")
  if (!res.ok) return false
  const settings = await res.json<HarnessSettings>()
  return policy.check("settings", {
    eligible: () => eligibleBroker(env, settings),
    sameRevision: () => settings.onboarding.providerRevision === job.broker?.revision,
  })
}

/** Private binding only. Admissions serialize on the job DO's fetch tail. The
 * independent counter cannot be overwritten by concurrent alarm snapshots. */
export async function brokerAdmission(request: Request, ctx: DurableObjectState, env: Env) {
  const denied = () => new Response(null, { status: policy.denied })
  const [{ key, admission: phase, consume }, job] = await Promise.all([
    request.json<{ key: string; admission?: Admission; consume?: boolean }>(), ctx.storage.get<Job>("provider-job"),
  ])
  if (!matchingJob(job, key, ctx.id.name) || !await allowed(env, job)) return denied()
  const [count, current, cancelled] = await Promise.all([
    ctx.storage.get<number>("broker-calls"), ctx.storage.get<Job>("provider-job"), ctx.storage.get("cancel"),
  ])
  const calls = count ?? 0
  const [first, second] = policy.admission({
    active: !!current && active(current, key), cancelled: !!cancelled,
    calls, phase: admissionPhase(phase, consume),
  })
  if (first === "increment") await ctx.storage.put("broker-calls", calls + 1)
  if ((second ?? first) !== "reply") return denied()
  return Response.json(job.broker, { headers: { "cache-control": "no-store" } })
}

// Older callers send only a boolean. An explicit phase always takes precedence.
function admissionPhase(phase?: Admission, consume?: boolean) {
  if (phase !== undefined || typeof consume !== "boolean") return phase
  return consume ? "consume" : "check"
}

type Access = Broker & { agent: AgentRef }
type AccessEnv = Partial<Pick<Env, "SETTINGS">> & BrokerEnv

function canAccess(env: AccessEnv): env is AccessEnv & Pick<Env, "SETTINGS"> {
  return policy.check("access", {
    binding: () => !!env.SETTINGS,
    enabled: () => brokerEnabled(env),
    local: () => !env.CONTAINER_URL,
  })
}

export async function brokerAccess(env: AccessEnv, key: string, admission: Admission = "check"): Promise<Access> {
  if (!canAccess(env)) throw unavailable()
  const { agent, id } = brokerIdentity(key)
  // Older job objects read the consume flag. Never let a rolling update skip counting a request.
  const response = await env.SETTINGS.getByName(jobPrefix + id).fetch("https://settings" + brokerPath,
    { method: "POST", body: JSON.stringify({ key, admission, consume: admission === "consume" }) })
  if (!response.ok) throw unavailable()
  const broker = await response.json<Broker>()
  if (!policy.check("proof", {
    conversation: () => broker.scope.conversationID === key,
    unexpired: () => !(broker.scope.expiresAt <= Date.now()),
  })) throw unavailable()
  return { ...broker, agent }
}
