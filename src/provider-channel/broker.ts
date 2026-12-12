import type { Env } from "../env"
import { internetPolicy } from "../internet-policy"
import { createProviderProxyGrant, PROVIDER_PROXY_ID, type ProviderProxyScope } from "../provider-egress"
import type { HarnessSettings } from "../settings"
import { agentKeyPrefix, conversationKey, parseConversationKey, type AgentRef } from "../tenancy"
import { agentSettingsName } from "../vault"
import { brokerEnabled, checkGrant, openAIKey, type ProviderGrant } from "./keys"
import { channelModel, type ProviderRecord } from "./types"

export const brokerPath = "/internal/provider-broker"
export const brokerModel = PROVIDER_PROXY_ID + "/" + channelModel
export const jobPrefix = "provider-job:"
const prefix = "/broker-turn-"
const identifier = /^(chatcmpl-[a-f0-9]{64}|resp_[a-f0-9]{64})\.[a-f0-9-]{36}$/
const maxCalls = 8
type Broker = { scope: ProviderProxyScope; token: string; revision: number }
type Job = {
  record: ProviderRecord; grant: ProviderGrant; execution: string; broker?: Broker
  submitted?: boolean; stop?: string; model?: string
}
type BrokerEnv = Pick<Env, "PROVIDER_CHANNEL_MODES" | "CONTAINER_URL">
const unavailable = () => new Error("Isolated provider unavailable")

export function isBrokerTurn(key?: string): boolean {
  const agent = parseConversationKey(key)
  return Boolean(agent && key?.startsWith(agentKeyPrefix(agent) + prefix))
}

export function eligibleBroker(env: BrokerEnv, settings: HarnessSettings) {
  return brokerEnabled(env) && !env.CONTAINER_URL && settings.model === "openai/" + channelModel &&
    settings.workspaceRepo === "" && !internetPolicy(settings).length
}

function keyFor(job: Job) {
  return conversationKey(job.grant.agent, prefix + job.record.id + "." + job.execution)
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
  const [{ key, consume }, job] = await Promise.all([
    request.json<{ key: string; consume: boolean }>(), ctx.storage.get<Job>("provider-job"),
  ])
  if (!matchingJob(job, key, ctx.id.name) || !await allowed(env, job)) return denied()
  const [count, current, cancelled] = await Promise.all([
    ctx.storage.get<number>("broker-calls"), ctx.storage.get<Job>("provider-job"), ctx.storage.get("cancel"),
  ])
  const calls = count ?? 0
  if (!current || !active(current, key) || cancelled || calls >= maxCalls) return denied()
  if (consume) await ctx.storage.put("broker-calls", calls + 1)
  return Response.json(job.broker, { headers: { "cache-control": "no-store" } })
}

function brokerIdentity(key: string) {
  const agent = parseConversationKey(key)
  if (!agent || !isBrokerTurn(key)) throw unavailable()
  const id = identifier.exec(key.slice(agentKeyPrefix(agent).length + prefix.length))?.[1]
  if (!id) throw unavailable()
  return { agent, id }
}

type Access = Broker & { agent: AgentRef }
export async function brokerAccess(env: Partial<Pick<Env, "SETTINGS">> & BrokerEnv, key: string, consume = false): Promise<Access> {
  if (!env.SETTINGS || !brokerEnabled(env) || env.CONTAINER_URL) throw unavailable()
  const { agent, id } = brokerIdentity(key)
  const response = await env.SETTINGS.getByName(jobPrefix + id).fetch("https://settings" + brokerPath,
    { method: "POST", body: JSON.stringify({ key, consume }) })
  if (!response.ok) throw unavailable()
  const broker = await response.json<Broker>()
  if (broker.scope.conversationID !== key || broker.scope.expiresAt <= Date.now()) throw unavailable()
  return { ...broker, agent }
}
