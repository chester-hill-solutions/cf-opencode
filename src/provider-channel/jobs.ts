import type { Env } from "../env"
import { agentSettingsName } from "../vault"
import { isTurnModel } from "../turn-model"
import { cancelAgent, observeAgent, startAgent } from "./agent"
import { checkGrant, type ProviderGrant } from "./keys"
import { infer, reserveModel, settleModel, type Charge, type ModelHold } from "./model"
import { providerError, type ProviderInput, type ProviderRecord, type ProviderResult } from "./types"

export const jobPrefix = "provider-job:"
export const jobPath = "/internal/provider-job"
const jobKey = "provider-job"
const retention = 24 * 60 * 60_000
const retry = 2000
type Storage = DurableObjectStorage
type Submission = { record: ProviderRecord; input: ProviderInput; digest: string }
export type Command = { grant: ProviderGrant; action: "submit" | "get" | "poll" | "cancel"; submission?: Submission }
type Job = {
  grant: ProviderGrant; record: ProviderRecord; digest: string; execution: string; expiresAt: number
  input?: ProviderInput; turn?: string; model?: string; submitted?: boolean; stop?: string
  hold?: ModelHold; settlement?: { charge?: Charge; result?: ProviderResult }
}
const missing = () => providerError(404, "response_not_found", "Response not found.")
const pending = ({ status }: ProviderRecord) => status === "queued" || status === "in_progress"
const reply = (job: Job) => Response.json(job.record, { headers: { "cache-control": "no-store" } })

async function create(storage: Storage, env: Env, grant: ProviderGrant, data: Submission) {
  const { record, digest, input } = data
  const checked = await checkGrant(env, grant, record.id)
  if (checked instanceof Response) return checked
  const job: Job = { grant: checked, record, digest, input, execution: crypto.randomUUID(), expiresAt: Date.now() + retention }
  if (grant.mode === "agent") {
    const settings = await env.SETTINGS.getByName(agentSettingsName(grant.agent)).fetch("https://settings/get")
    if (!settings.ok) throw new Error("Agent unavailable")
    job.model = (await settings.json<{ model: string }>()).model
    if (!isTurnModel(job.model)) return providerError(409, "model_unavailable", "Configure an agent model first.")
  }
  await save(storage, job, 0)
  return reply(job)
}

/** One private Settings object per response. Its fetch tail serializes competing creates. */
export async function providerJobRoute(request: Request, ctx: DurableObjectState, env: Env) {
  const { grant, action, submission } = await request.json<Command>()
  const saved = await ctx.storage.get<Job>(jobKey)
  if (!saved) {
    if (!submission || action !== "submit" || ctx.id.name !== jobPrefix + submission.record.id) return missing()
    return create(ctx.storage, env, grant, submission)
  }
  if (saved.grant.hash !== grant.hash || saved.expiresAt <= Date.now()) return missing()
  if (submission && submission.digest !== saved.digest) {
    return providerError(409, "idempotency_conflict", "The idempotency key was already used with different input.")
  }
  if ((action === "get" || action === "cancel") && !saved.record.store) return missing()
  if (action === "cancel") return cancel(ctx.storage, saved)
  return reply(saved)
}

async function cancel(storage: Storage, job: Job) {
  if (!job.record.background) return providerError(400, "not_background", "Only background responses support cancellation.")
  if (pending(job.record)) {
    await storage.put("cancel", true)
    await storage.setAlarm(Date.now())
  }
  return reply(job)
}

async function save(storage: Storage, job: Job, delay = retry) {
  await storage.transaction(async txn => {
    await txn.put(jobKey, job)
    await txn.setAlarm(pending(job.record) ? Date.now() + delay : job.expiresAt)
  })
}

function fail(job: Job, code: string) {
  job.record.status = "failed"
  job.record.error = { code, message: failureMessage(code) }
}

function failureMessage(code: string) {
  switch (code) {
    case "requires_action": return "The agent needs interactive approval or input. No response was supplied."
    case "budget_exceeded": return "The agent's daily admission budget has been reached."
    case "timeout": return "The request exceeded its time limit."
    case "model_rejected": return "The connected model rejected the request. Check the connection and input."
    case "usage_unknown": return "Provider usage is unconfirmed. The reservation is retained for reconciliation."
    default: return "Execution could not be confirmed."
  }
}

function complete(job: Job, result: ProviderResult) {
  job.record.status = ["length", "content_filter"].includes(result.finishReason) ? "incomplete" : "completed"
  job.record.result = result
}

async function settle(storage: Storage, env: Env, job: Job, hold: ModelHold, settlement: NonNullable<Job["settlement"]>) {
  await settleModel(env, job.grant.agent, hold, settlement.charge)
  if (await storage.get("cancel")) job.record.status = "cancelled"
  else if (settlement.result) complete(job, settlement.result)
  else fail(job, "model_rejected")
  delete job.settlement
  delete job.hold
}

async function runModel(storage: Storage, env: Env, job: Job) {
  if (job.hold && job.settlement) return settle(storage, env, job, job.hold, job.settlement)
  // A crash after dispatch cannot establish that the provider did no work.
  if (job.submitted || !job.input?.upstream) return fail(job, "usage_unknown")
  const hold = await reserveModel(env, job.grant.agent, job.execution)
  if (typeof hold === "number") return fail(job, hold === 429 ? "budget_exceeded" : "budget_unavailable")
  job.hold = hold
  const upstream = job.input.upstream
  job.submitted = true
  delete job.input
  await save(storage, job, 90_000)
  const denied = await storage.get("cancel") || await checkGrant(env, job.grant) instanceof Response
  const result = denied ? { outcome: "rejected" as const } :
    await infer(env, job.grant.agent, job.execution, upstream, AbortSignal.timeout(60_000))
  if (result.outcome === "unknown") return fail(job, "usage_unknown")
  job.settlement = result.outcome === "reported" ? { charge: result.charge, result: result.result } : {}
  await save(storage, job)
  await settle(storage, env, job, hold, job.settlement)
}

async function submitAgent(storage: Storage, env: Env, job: Job) {
  if (!job.input?.prompt || !job.model) return fail(job, "missing_input")
  const replay = !!job.submitted
  job.submitted = true
  await save(storage, job, 100_000)
  const accepted = await startAgent(env, job, job.input.prompt, replay)
  if (accepted.retry) return
  if (!accepted.turn) return fail(job, accepted.failed === 429 ? "budget_exceeded" : "admission_failed")
  job.turn = accepted.turn
  delete job.input
}

async function runAgent(storage: Storage, env: Env, job: Job) {
  if (!job.turn) return submitAgent(storage, env, job)
  const observation = await observeAgent(env, job)
  if (observation.state === "completed") return complete(job, observation.result)
  if (observation.state === "failed") return fail(job, "turn_failed")
  if (observation.state === "cancelled") {
    if (job.stop && job.stop !== "cancel") return fail(job, job.stop)
    job.record.status = "cancelled"
    return
  }
  if (observation.state === "interactive") job.stop = "requires_action"
  if (job.stop) await cancelAgent(env, job)
}

async function advance(storage: Storage, env: Env, job: Job) {
  if (job.hold) return runModel(storage, env, job)
  if (await storage.get("cancel")) job.stop ??= "cancel"
  if (Date.now() >= job.record.created * 1000 + 300_000) job.stop ??= "timeout"
  if (await checkGrant(env, job.grant) instanceof Response) job.stop ??= "access_revoked"
  if (job.stop && !job.submitted) {
    if (job.stop === "cancel") job.record.status = "cancelled"
    else fail(job, job.stop)
    return
  }
  job.record.status = "in_progress"
  if (job.grant.mode === "agent") await runAgent(storage, env, job)
  else await runModel(storage, env, job)
}

/** Keep a durable retry before any network crossing. Model replay only settles
 * a retained report. Agent replay uses the existing immutable turn identity. */
export async function providerAlarm(storage: Storage, env: Env) {
  const job = await storage.get<Job>(jobKey)
  if (!job) return false
  if (job.expiresAt <= Date.now()) {
    await storage.delete([jobKey, "cancel"])
    return true
  }
  if (!pending(job.record)) {
    await storage.setAlarm(job.expiresAt)
    return true
  }
  await storage.setAlarm(Date.now() + 30_000)
  try {
    await advance(storage, env, job)
    if (!pending(job.record)) delete job.input
    await save(storage, job)
  } catch {
    // Only persisted phases may be resumed. A crossing with an unknown result
    // must never be retried by replaying the original model request.
    await storage.setAlarm(Date.now() + 5000)
  }
  return true
}
