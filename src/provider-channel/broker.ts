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
const maxCalls = 8
type Admission = "check" | "consume" | "recheck"
type Broker = { scope: ProviderProxyScope; token: string; revision: number }
type Job = {
  record: ProviderRecord; grant: ProviderGrant; execution: string; broker?: Broker
  submitted?: boolean; stop?: string; model?: string
}
type BrokerEnv = Pick<Env, "PROVIDER_CHANNEL_MODES" | "CONTAINER_URL">
const unavailable = () => new Error("Isolated provider unavailable")

export function eligibleBroker(env: BrokerEnv, settings: HarnessSettings) {
  return brokerEnabled(env) && !env.CONTAINER_URL && settings.model === "openai/" + channelModel &&
    settings.workspaceRepo === "" && !internetPolicy(settings).length
}

function keyFor(job: Job) {
  return brokerKey(job.grant.agent, job.record.id, job.execution)
}

export async function newBroker(env: Env, job: Job, settings: HarnessSettings) {
  const revision = settings.onboarding.providerRevision
  if (!revision || !eligibleBroker(env, settings) || !await openAIKey(env, job.grant.agent, revision)) return
  const proof = await createProviderProxyGrant(keyFor(job), channelModel)
  proof.scope.expiresAt = job.record.created * 1000 + 300_000
  return { ...proof, revision }
}

function active(job: Job, key: string) {
  return job.grant.mode === "agent" && job.model === brokerModel && job.submitted && !job.stop &&
    job.record.status === "in_progress" && job.broker?.scope.conversationID === key && keyFor(job) === key &&
    job.broker.scope.model === channelModel && job.broker.scope.expiresAt > Date.now()
}

function matchingJob(job: Job | undefined, key: string, name?: string): job is Job & { broker: Broker } {
  return Boolean(job?.broker && active(job, key) && name === jobPrefix + job.record.id)
}

async function allowed(env: Env, job: Job) {
  const grant = await checkGrant(env, job.grant)
  if (grant instanceof Response || grant.id !== job.grant.id || grant.mode !== "agent") return false
  const res = await env.SETTINGS.getByName(agentSettingsName(grant.agent)).fetch("https://settings/get")
  if (!res.ok) return false
  const settings = await res.json<HarnessSettings>()
  return eligibleBroker(env, settings) && settings.onboarding.providerRevision === job.broker?.revision
}

/** Private binding only. Admissions serialize on the job DO's fetch tail. The
 * independent counter cannot be overwritten by concurrent alarm snapshots. */
export async function brokerAdmission(request: Request, ctx: DurableObjectState, env: Env) {
  const denied = () => new Response(null, { status: 403 })
  const [{ key, admission }, job] = await Promise.all([
    request.json<{ key: string; admission: Admission }>(), ctx.storage.get<Job>("provider-job"),
  ])
  if (!matchingJob(job, key, ctx.id.name) || !await allowed(env, job)) return denied()
  const [count, current, cancelled] = await Promise.all([
    ctx.storage.get<number>("broker-calls"), ctx.storage.get<Job>("provider-job"), ctx.storage.get("cancel"),
  ])
  const calls = count ?? 0
  if (!current || !active(current, key) || cancelled) return denied()
  // The final authority check follows consumption. The eighth admitted
  // call must still pass this check, while a ninth cannot acquire a slot.
  if (!validCount(calls, admission)) return denied()
  if (admission === "consume") await ctx.storage.put("broker-calls", calls + 1)
  return Response.json(job.broker, { headers: { "cache-control": "no-store" } })
}

function validCount(calls: number, admission: Admission) {
  if (!Number.isSafeInteger(calls) || calls < 0) return false
  if (admission === "recheck") return calls > 0 && calls <= maxCalls
  return (admission === "check" || admission === "consume") && calls < maxCalls
}

type Access = Broker & { agent: AgentRef }
export async function brokerAccess(env: Partial<Pick<Env, "SETTINGS">> & BrokerEnv, key: string, admission: Admission = "check"): Promise<Access> {
  if (!env.SETTINGS || !brokerEnabled(env) || env.CONTAINER_URL) throw unavailable()
  const { agent, id } = brokerIdentity(key)
  // Older job objects read the consume flag. Never let a rolling update skip counting a request.
  const response = await env.SETTINGS.getByName(jobPrefix + id).fetch("https://settings" + brokerPath,
    { method: "POST", body: JSON.stringify({ key, admission, consume: admission === "consume" }) })
  if (!response.ok) throw unavailable()
  const broker = await response.json<Broker>()
  if (broker.scope.conversationID !== key || broker.scope.expiresAt <= Date.now()) throw unavailable()
  return { ...broker, agent }
}
