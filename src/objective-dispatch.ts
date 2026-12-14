import { validObjectiveExecution } from "./objective-execution-integrity"
import { authenticateRequest } from "./auth-session"
import { sha256Hex } from "./control-auth"
import type { Env } from "./env"
import { dispatchBlock, issue, objectiveHold, objectiveModel, type ObjectiveBinding, type StoredObjective } from "./objective-admission"
import { objectiveDecisionPacket } from "./objective-acceptance"
import { objectiveExecution, objectiveResult, type ObjectiveDispatch } from "./objective-execution"
import type { ObjectiveTurn, ObjectiveTurnMutation } from "./objective-turn"
import { enabledModes, openAIKey } from "./provider-channel/keys"
import { infer, modelReservationUSD, settleModel, type Charge } from "./provider-channel/model"
import { normalizeProviderRequest } from "./provider-channel/protocol"
import { channelModel } from "./provider-channel/types"
import type { HarnessSettings } from "./settings"
import { conversationKey, type AgentRef } from "./tenancy"
import { turnDigest } from "./turns"
import { agentSettingsName } from "./vault"
import { workOrderPrompt } from "./work-order"
import { conversationStub } from "./worker-routes"
import { authorizeWorkspace, can } from "./workspace-authorization"
import { ownerIdentity } from "./workspace-owner-identity"

export type ObjectiveContext = {
  request: Request; env: Env; agent: AgentRef; userID: string; owner: boolean
  store(action?: object, write?: object, writerHash?: string): Promise<Response>
}

export async function currentOwner({ env, agent, userID, owner }: ObjectiveContext) {
  if (!owner) return
  const identity = await ownerIdentity(env, agent)
  return identity?.userID === userID ? identity.hash : undefined
}

async function live(ctx: ObjectiveContext, ownerHash: string) {
  const { request, env, userID } = ctx
  const auth = await authenticateRequest(request, env)
  if (!auth.ok || auth.actor.kind !== "session" || auth.actor.userID !== userID ||
    auth.actor.sessionID !== request.headers.get("x-aboiteau-session-id")) return false
  const fresh = await authorizeWorkspace(request, env, auth.actor)
  if (fresh instanceof Response || fresh.role !== "owner" || !can(fresh, "work.use")) return false
  return fresh.agentScope === request.headers.get("x-aboiteau-agent-scope") &&
    sameAgent(fresh.agent, ctx.agent) && await currentOwner(ctx) === ownerHash
}

function sameAgent(first: AgentRef, second: AgentRef) {
  return first.tenantID === second.tenantID && first.agentID === second.agentID
}

async function settings({ env, agent }: ObjectiveContext) {
  const response = await env.SETTINGS.getByName(agentSettingsName(agent)).fetch("https://settings/get")
  if (!response.ok) throw new Error("Settings unavailable")
  return response.json<HarnessSettings>()
}

export async function eligibility(ctx: ObjectiveContext, value: StoredObjective) {
  if (value.link || value.repositoryStarted) return "already_started" as const
  if (!ctx.owner) return "owner_required" as const
  if (!enabledModes(ctx.env).model) return "disabled" as const
  const current = await settings(ctx)
  const block = dispatchBlock(value.record, current)
  if (block) return block
  if (!await currentOwner(ctx)) return "owner_required" as const
  const providerRevision = current.onboarding.providerRevision
  if (!providerRevision || !await openAIKey(ctx.env, ctx.agent, providerRevision)) return "key_required" as const
  return { settingsVersion: current.version, providerRevision }
}

async function beforeSend(ctx: ObjectiveContext, link: ObjectiveBinding) {
  if (!await live(ctx, link.ownerHash)) return false
  const response = await ctx.store({ confirmTurn: link.turnID })
  return response.status === 204
}

function target({ env, agent }: ObjectiveContext, link: ObjectiveBinding, mutation?: ObjectiveTurnMutation) {
  const stub = conversationStub(env, conversationKey(agent, "/objective-turn-" + link.turnID))
  return stub.fetch("https://conversation/objective-turn", mutation ? { method: "POST", body: JSON.stringify(mutation) } : {})
}

async function write(ctx: ObjectiveContext, link: ObjectiveBinding, mutation: ObjectiveTurnMutation) {
  const response = await target(ctx, link, mutation)
  if (!response.ok) throw new Error("Work turn update unavailable")
}

async function settle(ctx: ObjectiveContext, link: ObjectiveBinding, charge: Charge) {
  await settleModel(ctx.env, ctx.agent, objectiveHold(link.turnID, link.date), charge)
  await write(ctx, link, { operation: "settle" })
}

type Inference = Awaited<ReturnType<typeof infer>>
function observation(reply: Inference) {
  if (reply.outcome !== "reported") {
    const charge = reply.outcome === "rejected" ? { input: 0, output: 0, costUSD: 0 } : null
    return { charge, reply: null }
  }
  const { result, charge } = reply
  const valid = result.finishReason === "stop" && !result.toolCalls && result.content?.trim()
  return { charge, reply: valid ? result.content : null }
}

/** Only the request creating the durable admission may reach inference. No
 * callback, retry, result read or alarm can repeat an uncertain provider call. */
async function run(ctx: ObjectiveContext, value: StoredObjective, link: ObjectiveBinding, upstream: Record<string, unknown>) {
  const order = value.record.current.workOrder
  await write(ctx, link, { operation: "start", order, model: objectiveModel, version: link.settingsVersion, authorizedAt: link.authorizedAt })
  const outcome = await infer(ctx.env, {
    ...ctx.agent, revision: link.providerRevision, beforeSend: () => beforeSend(ctx, link),
  }, link.turnID, upstream).catch(() => ({ outcome: "unknown" as const }))
  const result = observation(outcome)
  await write(ctx, link, { operation: "finish", ...result })
  if (result.charge) await settle(ctx, link, result.charge)
}

function modelInput(order: StoredObjective["record"]["current"]["workOrder"]) {
  const content = workOrderPrompt(order.goal, order)
  const input = normalizeProviderRequest("chat", { model: channelModel, messages: [{ role: "user", content }] },
    { mode: "model", alias: channelModel })
  return input instanceof Response ? undefined : input.upstream
}

export async function dispatch(ctx: ObjectiveContext, value: StoredObjective, dispatch: ObjectiveDispatch, ownerHash: string) {
  const { record } = value
  if (dispatch.expectedRevision !== record.current.revision) return issue(409, "Review the latest goal revision.")
  if (value.link) return retry(ctx, value, value.link)
  const ready = await eligibility(ctx, value)
  if (typeof ready === "string") return issue(409, "This goal cannot start. Check its questions, budget and agent configuration.")
  const upstream = modelInput(record.current.workOrder)
  if (!upstream) return issue(422, "This order cannot be sent as one text response.")
  const { inputSHA256, criteriaSHA256, objectiveRevision } = await objectiveDecisionPacket(record)
  const pin = { ...ready, inputSHA256, criteriaSHA256, objectiveRevision, ownerHash, turnID: "turn_" + crypto.randomUUID() }
  if (!await live(ctx, ownerHash)) return issue(403, "Workspace access changed.")
  const response = await ctx.store({ dispatch, pin })
  if (!response.ok) return response
  const saved = await response.json<StoredObjective>()
  if (saved.created && saved.link?.turnID === pin.turnID) await run(ctx, saved, saved.link, upstream)
  return ctx.store()
}

async function retry(ctx: ObjectiveContext, value: StoredObjective, link: ObjectiveBinding) {
  if (link.objectiveRevision !== value.record.current.revision) return issue(409, "An earlier revision already used this response.")
  const row = await read(ctx, link)
  if (row?.outcome?.charge && !row.outcome.settled) return reconcile(ctx, value, link.turnID)
  return ctx.store()
}

async function read(ctx: ObjectiveContext, link: ObjectiveBinding) {
  const response = await target(ctx, link)
  if (response.status === 404) return null
  if (!response.ok) throw new Error("Work turn unavailable")
  const turn = await response.json<ObjectiveTurn>()
  if (turn.id !== link.turnID) throw new Error("Work turn mismatch")
  return turn
}

async function matching(ctx: ObjectiveContext, { record }: StoredObjective, link: ObjectiveBinding) {
  const current = [...record.history, record.current][link.objectiveRevision - 1]
  if (!current) throw new Error("Work revision missing")
  const order = current.workOrder
  const [input, digest, row] = await Promise.all([
    objectiveDecisionPacket({ ...record, current }),
    turnDigest({ text: order.goal, workOrder: order, model: objectiveModel, delivery: "queue" }), read(ctx, link),
  ])
  if (input.criteriaSHA256 !== link.criteriaSHA256 || input.inputSHA256 !== link.inputSHA256 ||
    (row && row.digest !== digest)) throw new Error("Work order mismatch")
  return row
}

function state(row: ObjectiveTurn | null, authorizedAt: number) {
  if (!row?.outcome) return Date.now() - authorizedAt > 120_000 ? "unknown" : "pending"
  if (!row.outcome.charge) return "unknown"
  return row.reply ? "completed" : "failed"
}

export async function inspect(ctx: ObjectiveContext, value: StoredObjective, link: ObjectiveBinding) {
  const row = await matching(ctx, value, link)
  const execution = projection(value, link, row)
  if (!await live(ctx, link.ownerHash)) return issue(403, "Workspace access changed.")
  if (!validObjectiveExecution(execution, value.record)) throw new Error("Work evidence mismatch")
  const charge = row?.outcome?.charge
  if (!row?.reply || !execution.replySHA256) return { execution, charge }
  const reply = row.reply
  if (await sha256Hex(reply) !== execution.replySHA256) throw new Error("Work reply mismatch")
  const { objectiveRevision, turnID } = link
  return { execution, charge, result: objectiveResult.parse({ schemaVersion: 1, objectiveRevision, turnID, replySHA256: execution.replySHA256, reply }) }
}

function projection(value: StoredObjective, link: ObjectiveBinding, row: ObjectiveTurn | null) {
  const { objectiveRevision, turnID, inputSHA256, criteriaSHA256, authorizedAt, review } = link
  const receipt = row?.outcome ?? { charge: null, settled: false, replySHA256: null }
  return objectiveExecution.parse({
    schemaVersion: 1, profile: "one-response-v1", objectiveRevision, turnID, inputSHA256, criteriaSHA256, authorizedAt,
    role: "owner", model: objectiveModel, reservationUSD: modelReservationUSD, finishedAt: row?.finishedAt ?? null,
    state: state(row, authorizedAt), replySHA256: receipt.replySHA256, costUSD: receipt.charge?.costUSD ?? null,
    settlement: receipt.settled ? "settled" : "held", current: objectiveRevision === value.record.current.revision, review,
  })
}

export async function reconcile(ctx: ObjectiveContext, value: StoredObjective, turnID: string) {
  const link = value.link
  if (!link || turnID !== link.turnID) return issue(409, "Check the original turn before reconciling its usage.")
  const checked = await inspect(ctx, value, link)
  if (checked instanceof Response) return checked
  if (!checked.charge) return issue(409, "No known charge to reconcile.")
  if (checked.execution.settlement !== "settled") await settle(ctx, link, checked.charge)
  return ctx.store()
}
