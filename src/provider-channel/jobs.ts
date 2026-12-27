import { channelJobsBackend as backend } from "../blood/api-channel-jobs"
import type { ChannelJobPlan } from "../blood/api-channel-jobs"
import type { Env } from "../env"
import { agentSettingsName } from "../vault"
import { isTurnModel } from "../turn-model"
import { cancelAgent, cleanAgent, observeAgent, startAgent } from "./agent"
import { brokerEnabled, checkGrant, providerKeyStore, type ProviderGrant } from "./keys"
import { infer, reserveModel, settleModel, type Charge, type ModelHold } from "./model"
import { providerError, type ProviderInput, type ProviderRecord, type ProviderResult } from "./types"
import type { HarnessSettings } from "../settings"
import { brokerAdmission, brokerModel, brokerPath, jobPrefix, newBroker } from "./broker"
export { jobPrefix }
export const jobPath = "/internal/provider-job"
const jobKey = "provider-job"
type Storage = DurableObjectStorage
type Submission = { record: ProviderRecord; input: ProviderInput; digest: string }
export type Command = { grant: ProviderGrant; action: "submit" | "get" | "poll" | "cancel"; submission?: Submission }
type Job = {
  grant: ProviderGrant; record: ProviderRecord; digest: string; execution: string; expiresAt: number
  broker?: NonNullable<Awaited<ReturnType<typeof newBroker>>>
  input?: ProviderInput; turn?: string; model?: string; submitted?: boolean; stop?: string
  hold?: ModelHold; settlement?: { charge?: Charge; result?: ProviderResult }
}
const plan = backend.channelJobPlan
const state = (job?: Job) => ({
  status: job?.record.status ?? "", agent: job?.grant.mode === "agent", submitted: !!job?.submitted,
})
const modelFacts = (job: Job) => ({
  hold: !!job.hold, settlement: !!job.settlement, upstream: !!job.input?.upstream, submitted: !!job.submitted,
})
const age = (job: Job) => Date.now() - job.record.created * 1000

async function save(storage: Storage, job: Job, delay: number) {
  await storage.transaction(async txn => {
    await txn.put(jobKey, job)
    const [alarm] = plan({ stage: "schedule", ...state(job) }).effects
    await txn.setAlarm(alarm === "wake" ? Date.now() + delay : job.expiresAt)
  })
}

/** One private Settings object per response. Its fetch tail serializes competing creates. */
export function providerSettingsRoute(request: Request, ctx: DurableObjectState, env: Env) {
  const path = new URL(request.url).pathname
  if (path === brokerPath) return brokerAdmission(request, ctx, env)
  if (path === jobPath) return providerJobRoute(request, ctx, env)
  if (path.startsWith("/provider-channel/")) return providerKeyStore(request, ctx, env)
  return undefined
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Missing provider job effect input")
  return value
}

type Effect = ChannelJobPlan["effects"][number]
type Step = ChannelJobPlan | void
type Handlers = Partial<Record<Effect, (p: ChannelJobPlan) => Step | Promise<Step>>>

// A crossing returns the continuation for its projected outcome. Pure writes
// remain synchronous and ordered, including deletions before a checkpoint.
async function execute(p: ChannelJobPlan, handlers: Handlers, index = 0): Promise<void> {
  const effect = p.effects[index]
  if (!effect) return
  const step = required(handlers[effect])(p)
  const next = step instanceof Promise ? await step : step
  if (next) await execute(next, handlers)
  return execute(p, handlers, index + 1)
}

function commandPlan(ctx: DurableObjectState, { grant, action, submission }: Command, saved?: Job) {
  if (!saved) {
    const initial = !!submission && action === "submit" && ctx.id.name === jobPrefix + submission.record.id
    return plan({ stage: "command", saved: false, action, initial })
  }
  const owner = saved.grant.hash === grant.hash
  return plan({
    stage: "command", saved: true, action, owner, expired: owner && saved.expiresAt <= Date.now(),
    conflict: !!submission && submission.digest !== saved.digest, store: !!saved.record.store,
    background: !!saved.record.background, status: saved.record.status,
  })
}

async function providerJobRoute(request: Request, ctx: DurableObjectState, env: Env) {
  const { storage } = ctx
  const [command, saved] = await Promise.all([request.json<Command>(), storage.get<Job>(jobKey)])
  const { grant, submission } = command
  let job = saved
  let settings: HarnessSettings | undefined
  let broker: Awaited<ReturnType<typeof newBroker>>
  let denial: Response | undefined
  let reply: Response | undefined
  await execute(commandPlan(ctx, command, saved), {
    error: p => { reply = providerError(p.status, p.code, p.message) },
    throw: p => { throw new Error(p.message) },
    markCancel: () => storage.put("cancel", true),
    wake: () => storage.setAlarm(Date.now()),
    create: async p => {
      const { record, digest, input } = required(submission)
      const checked = await checkGrant(env, grant, record.id)
      if (checked instanceof Response) denial = checked
      else job = { grant: checked, record, digest, input, execution: crypto.randomUUID(), expiresAt: Date.now() + p.delay }
      return plan({ stage: "grant", ok: !denial, agent: grant.mode === "agent" })
    },
    denied: () => { reply = required(denial) },
    settings: async () => {
      const name = agentSettingsName(required(job).grant.agent)
      const response = await env.SETTINGS.getByName(name).fetch("https://settings/get")
      if (response.ok) settings = await response.json<HarnessSettings>()
      const model = response.ok && isTurnModel(required(settings).model)
      return plan({ stage: "settings", ok: response.ok, model, enabled: model && brokerEnabled(env) })
    },
    select: () => { required(job).model = required(settings).model },
    broker: async () => {
      broker = await newBroker(env, required(job), required(settings))
      return plan({ stage: "broker", ok: !!broker })
    },
    isolate: () => {
      required(job).broker = required(broker)
      required(job).model = brokerModel
    },
    save: p => save(storage, required(job), p.delay),
    reply: () => { reply = Response.json(required(job).record, { headers: { "cache-control": "no-store" } }) },
  })
  return required(reply)
}

function modelEffects(storage: Storage, env: Env, job: Job, attach: (result?: ProviderResult) => void): Handlers {
  const { agent } = job.grant
  const upstream = job.input?.upstream
  let hold: ModelHold | undefined
  let settlement: Job["settlement"]
  return {
    model: () => plan({ stage: "model", ...modelFacts(job) }),
    reserve: async () => {
      const reservation = await reserveModel(env, agent, job.execution)
      if (typeof reservation !== "number") hold = reservation
      return plan({ stage: "reserved", ok: !!hold, limited: reservation === 429 })
    },
    hold: () => { job.hold = required(hold) },
    dispatch: async () => plan({ stage: "dispatch", cancelled: !!await storage.get("cancel") }),
    recheck: async () => plan({ stage: "recheck", ok: !(await checkGrant(env, job.grant) instanceof Response) }),
    infer: async () => {
      const report = await infer(env, agent, job.execution, required(upstream))
      if (report.outcome === "reported") settlement = { charge: report.charge, result: report.result }
      return plan({ stage: "inferred", outcome: report.outcome })
    },
    report: () => { job.settlement = required(settlement) },
    reject: () => { job.settlement = {} },
    settle: async () => {
      const { charge, result } = required(job.settlement)
      await settleModel(env, agent, required(job.hold), charge)
      attach(result)
      return plan({ stage: "settled", cancelled: !!await storage.get("cancel"), result: !!result, finish: result?.finishReason })
    },
    release: () => { delete job.settlement; delete job.hold },
  }
}

async function advance(storage: Storage, env: Env, job: Job) {
  const agent = job.grant.mode === "agent"
  let turn: string | undefined
  let result: ProviderResult | undefined
  const transition = (status: ProviderRecord["status"]) => { job.record = { ...job.record, status } }
  const start = async (replay: boolean) => {
    const accepted = await startAgent(env, job, required(job.input?.prompt), replay)
    turn = accepted.turn
    return plan({ stage: "started", retry: !!accepted.retry, turn: !!turn, limited: accepted.failed === 429 })
  }
  const handlers: Handlers = {
    ...modelEffects(storage, env, job, value => { result = value }),
    stop: p => { job.stop ??= p.code },
    checkCancel: async () => plan({ stage: "stop", stop: job.stop ?? "", cancelled: !!await storage.get("cancel"), age: age(job) }),
    authorize: async () => plan({ stage: "authority", ok: !(await checkGrant(env, job.grant) instanceof Response) }),
    run: () => plan({ stage: "run", agent, submitted: !!job.submitted, stop: job.stop ?? "",
      turn: !!job.turn, model: !!job.model, prompt: !!job.input?.prompt }),
    in_progress: () => transition("in_progress"),
    completed: () => transition("completed"),
    incomplete: () => transition("incomplete"),
    cancelled: () => transition("cancelled"),
    failed: p => {
      transition("failed")
      job.record.error = { code: p.code, message: p.message }
    },
    result: () => { job.record.result = required(result) },
    submitted: () => { job.submitted = true },
    save: p => save(storage, job, p.delay),
    dropInput: () => { delete job.input },
    cancelAgent: () => cancelAgent(env, job),
    observe: async () => {
      const obs = await observeAgent(env, job)
      if (obs.state === "completed") result = obs.result
      return plan({ stage: "observed", outcome: obs.state, stop: job.stop ?? "", finish: result?.finishReason })
    },
    start: () => start(false),
    replay: () => start(true),
    turn: () => { job.turn = required(turn) },
  }
  await execute(plan({ stage: "advance", ...modelFacts(job), agent,
    enabled: !job.hold && agent && brokerEnabled(env), broker: !!job.broker }), handlers)
  await execute(plan({ stage: "finish", status: job.record.status, age: age(job) }), handlers)
}

/** Only persisted phases may be resumed after an uncertain crossing. */
export async function providerAlarm(storage: Storage, env: Env) {
  const job = await storage.get<Job>(jobKey)
  let handled = true
  const initial = plan({ stage: "alarm", saved: !!job, expired: !!job && job.expiresAt <= Date.now(), ...state(job) })
  await execute(initial, {
    absent: () => { handled = false },
    purge: async () => { await storage.delete([jobKey, "cancel", "broker-calls"]) },
    expiry: () => storage.setAlarm(required(job).expiresAt),
    wake: p => storage.setAlarm(Date.now() + p.delay),
    bounded: p => storage.setAlarm(Math.min(required(job).expiresAt, Date.now() + p.delay)),
    clean: async () => plan({ stage: "clean", ok: await cleanAgent(env, required(job)).catch(() => false) }),
    advance: async () => {
      try {
        await advance(storage, env, required(job))
        return undefined
      } catch {
        return plan({ stage: "recover", age: age(required(job)) })
      }
    },
  })
  return handled
}
