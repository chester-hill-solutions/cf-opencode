import { sha256Hex } from "./control-auth"
import { slackAccess } from "./slack-access"
import type { Env } from "./env"
import { logEvent } from "./log"
import { admitSlackActor } from "./slack-actor"
import { resolveChannelAgent } from "./tenancy"
import { conversationStub } from "./worker-routes"
import { backend } from "./blood/backend"
import type {
  SlackIntakeAlarmPlanJson,
  SlackIntakeCompletePlanJson,
  SlackIntakeDispatchResultJson,
  SlackIntakeInputJson,
  SlackIntakePending,
  SlackIntakeResponsePlanJson,
  SlackIntakeTerminalJson,
} from "./blood/api-slack-intake"

const INTAKE = backend.slackIntakeConstants()
export const SLACK_INTAKE_PATH = INTAKE.path as "/slack/intake"
const PENDING = INTAKE.pendingPrefix
const HISTORY = INTAKE.historyPrefix
const SEQUENCE = INTAKE.sequenceKey
const DISPATCH_TIMEOUT_MS = INTAKE.dispatchTimeoutMs

type Intake = SlackIntakeInputJson

type Pending = SlackIntakePending<Intake>
type Receipt = Omit<Pending, "input" | "nextAt"> & SlackIntakeTerminalJson & { finishedAt: number }
type DispatchResult = SlackIntakeDispatchResultJson

// Keep up to 32 large event bodies in the host. The claim carries the original
// index through sorting so the same input can be restored before storage.
function pendingMetadata(rows: Map<string, Pending>) {
  return Array.from(rows.values(), (row, input) => ({ ...row, input }))
}

/** Keep Slack retries in one mailbox even when the tenant binding changes. */
export function slackIntakeStub(env: Pick<Env, "SETTINGS">, key: string) {
  return env.SETTINGS.getByName(backend.slackIntakeStubName({ key }).name)
}

function intakeResponse(plan: SlackIntakeResponsePlanJson): Response {
  const headers: Record<string, string> = {}
  if (plan.allow !== null) headers.allow = plan.allow
  if (plan.cacheControl !== null) headers["cache-control"] = plan.cacheControl
  if (!plan.json) return new Response(plan.body as string | null, { status: plan.status, headers })
  return Response.json(plan.body, { status: plan.status, headers })
}

async function applyAlarm(txn: DurableObjectTransaction, alarm: SlackIntakeAlarmPlanJson): Promise<void> {
  if (alarm.kind === "set") await txn.setAlarm(alarm.nextAt)
  else if (alarm.kind === "delete") await txn.deleteAlarm()
}

/** Receipt and wake commit together before Slack gets a successful acknowledgement. */
async function accept(storage: DurableObjectStorage, input: Intake, digest: string): Promise<Response> {
  const id = input.dispatch.eventID
  const now = Date.now()
  const result = await storage.transaction(async txn => {
    const [saved, pending] = await Promise.all([
      txn.get<Receipt>(HISTORY + id),
      txn.list<Pending>({ prefix: PENDING }),
    ])
    const plan = backend.slackIntakeAcceptPlan({
      input, digest, now, saved: saved ?? null, pending: pendingMetadata(pending),
    })
    if (plan.action === "reply") {
      await applyAlarm(txn, plan.alarm)
      return plan.response
    }
    const sequence = await txn.get<number>(SEQUENCE)
    const store = backend.slackIntakeAcceptStorePlan({
      input, digest, now, currentSequence: sequence ?? null,
    })
    await txn.put(store.put)
    await applyAlarm(txn, plan.alarm)
    return plan.response
  })
  return intakeResponse(result)
}

async function status(storage: DurableObjectStorage, key: string) {
  const [pending, history] = await Promise.all([
    storage.list<Pending>({ prefix: PENDING }),
    storage.list<Receipt>({ prefix: HISTORY }),
  ])
  const plan = backend.slackIntakeStatusPlan({
    key, observedAt: Array.from(history.values(), () => Date.now()), pending: pendingMetadata(pending), history: [...history.values()],
  })
  return intakeResponse(plan)
}

export async function handleSlackIntake(request: Request, storage: DurableObjectStorage): Promise<Response> {
  const requestPlan = backend.slackIntakeRequestPlan({
    method: request.method,
    queryKey: request.method === "GET" ? new URL(request.url).searchParams.get("key") : null,
  })
  if (requestPlan.action === "reply") return intakeResponse(requestPlan.response)
  if (requestPlan.action === "status") return status(storage, requestPlan.key)
  const body = await request.text()
  const byteLength = new TextEncoder().encode(body).byteLength
  const bodyPlan = backend.slackIntakeBodyPlan({ byteLength, payload: byteLength > INTAKE.maxEventBytes ? null : parseBody(body) })
  if (bodyPlan.action === "reply") return intakeResponse(bodyPlan.response)
  return accept(storage, bodyPlan.intake, await sha256Hex(JSON.stringify(bodyPlan.identity)))
}

function parseBody(body: string): unknown {
  try { return JSON.parse(body) } catch { return null }
}

async function applyComplete(
  txn: DurableObjectTransaction,
  complete: SlackIntakeCompletePlanJson,
  finishedAt: number,
): Promise<void> {
  await txn.put(complete.receiptKey, complete.receipt)
  await txn.delete(complete.pendingKey)
  const history = await txn.list<Receipt>({ prefix: HISTORY })
  const prune = backend.slackIntakeHistoryPrunePlan({
    entries: [...history.entries()], now: finishedAt,
  })
  if (prune.batches.length > 0) {
    await Promise.all(prune.batches.map(keys => txn.delete(keys)))
  }
  const pending = await txn.list<Pending>({ prefix: PENDING })
  await applyAlarm(txn, backend.slackIntakeAlarmPlan({ rows: pendingMetadata(pending) }))
}

/** Reserve a retry before crossing the DO boundary so a crash leaves a durable wake. */
function claimDelivery(storage: DurableObjectStorage): Promise<Pending | undefined> {
  return storage.transaction(async txn => {
    const rows = await txn.list<Pending>({ prefix: PENDING })
    const plan = backend.slackIntakeClaimPlan({ rows: pendingMetadata(rows), now: rows.size ? Date.now() : 0 })
    if (plan.action === "idle") {
      await applyAlarm(txn, plan.alarm)
      return undefined
    }
    if (plan.action === "complete") {
      const finishedAt = Date.now()
      const complete = backend.slackIntakeCompletePlan({
        row: plan.row, result: plan.result, finishedAt,
      })
      await applyComplete(txn, complete, finishedAt)
      return undefined
    }
    const original = [...rows.values()][plan.claimed.input]
    if (!original) throw new Error("Slack intake claim referenced a missing row")
    const claimed = { ...plan.claimed, input: original.input }
    await txn.put(plan.putKey, claimed)
    await applyAlarm(txn, plan.alarm)
    return claimed
  })
}

type DispatchAuthorization = "allowed" | "denied" | "retry"

/**
 * Re-check identity at dispatch, not only at ingress: a receipt may outlive a
 * binding change. Strict mode accepts only the key the current binding owns;
 * an unreadable database retries instead of delivering or silently dropping.
 */
async function dispatchAllowed(env: Env, input: Intake): Promise<DispatchAuthorization> {
  const { event: source } = input.dispatch
  if (!admitSlackActor(env, source, input.teamID)) return "denied"
  const resolution = await resolveChannelAgent(env, input.teamID, source.channel)
  const resolutionInput = resolution.state === "resolved"
    ? { state: resolution.state, agent: resolution.agent }
    : { state: resolution.state }
  const gate = backend.slackIntakeResolutionGate({
    key: input.key,
    resolution: resolutionInput,
    tenancyPresent: Boolean(env.TENANCY),
    tenancyMode: env.TENANCY_MODE ?? null,
  })
  if (gate.action === "retry") {
    logEvent("tenancy.unavailable", { conversationKey: input.key })
    return "retry"
  }
  if (gate.action === "denied") return "denied"
  return slackAccess(env, { ...source, team: input.teamID }, input.key, "dispatch")
}

async function forwardingResult(response: Response): Promise<DispatchResult> {
  const http = backend.slackIntakeForwardHttpPlan({ ok: response.ok, status: response.status })
  if (http.result !== null) {
    if (http.cancelBody) await response.body?.cancel().catch(() => {})
    return http.result
  }
  const body = await response.json().catch(() => null)
  return backend.slackIntakeForwardAckPlan({ payload: body })
}

async function forward(env: Env, row: Pending, signal: AbortSignal): Promise<DispatchResult> {
  const authorization = await dispatchAllowed(env, row.input)
  if (authorization === "retry") return INTAKE.retryAccess
  if (authorization === "denied") return INTAKE.denied
  signal.throwIfAborted()
  const body = backend.slackIntakeForwardBodyPlan({ input: row.input }).body
  const response = await conversationStub(env, row.key).fetch("https://conversation/slack", {
    method: "POST", body: JSON.stringify(body), signal,
  })
  return forwardingResult(response)
}

async function dispatch(env: Env, row: Pending): Promise<DispatchResult> {
  const controller = new AbortController()
  const retry = INTAKE.unavailable
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<DispatchResult>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(retry) }, DISPATCH_TIMEOUT_MS)
  })
  try {
    return await Promise.race([forward(env, row, controller.signal).catch(() => retry), deadline])
  } finally {
    clearTimeout(timer)
  }
}

export async function drainSlackIntake(storage: DurableObjectStorage, env: Env): Promise<void> {
  const row = await claimDelivery(storage)
  if (!row) return
  const result = await dispatch(env, row)
  const terminal = await storage.transaction(async txn => {
    const current = await txn.get<Pending>(PENDING + row.eventID)
    const plan = backend.slackIntakeDrainPlan({ row, current: current ?? null, result })
    if (plan.action === "ignore") return
    if (plan.action === "retry") {
      const now = Date.now()
      const retry = backend.slackIntakeRetryPlan({ row, now })
      await txn.put(retry.putKey, retry.row)
      await applyAlarm(txn, retry.alarm)
      return
    }
    const now = Date.now()
    const complete = backend.slackIntakeCompletePlan({
      row, result: plan.terminalResult, finishedAt: now,
    })
    await applyComplete(txn, complete, now)
    return plan.terminalResult
  })
  if (terminal && terminal.state !== "delivered") {
    logEvent("slack.intake.delivery", {
      conversationKey: row.key, state: terminal.state, reason: terminal.reason, attempts: row.attempts,
    })
  }
}
