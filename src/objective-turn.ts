import { z } from "zod"
import { sha256Hex } from "./control-auth"
import { objectiveWorkOrder } from "./objective-record"
import { ConversationStore } from "./state"
import { conversationKey, parseConversationKey } from "./tenancy"
import { newTurn, turnDigest } from "./turns"

const cost = z.strictObject({ input: z.int().nonnegative(), output: z.int().nonnegative(), costUSD: z.number().nonnegative() })
const outcome = z.strictObject({
  charge: cost.nullable(), replySHA256: z.string().regex(/^[a-f0-9]{64}$/).nullable(), settled: z.boolean(),
})
const start = z.strictObject({
  operation: z.literal("start"), order: objectiveWorkOrder, version: z.int().positive(), model: z.string(), authorizedAt: z.int().nonnegative(),
})
const finish = z.strictObject({
  operation: z.literal("finish"), charge: cost.nullable(), reply: z.string().min(1).nullable(),
})
const mutation = z.discriminatedUnion("operation", [start, finish, z.strictObject({ operation: z.literal("settle") })])
export type ObjectiveTurnMutation = z.infer<typeof mutation>
export type ObjectiveTurn = {
  id: string; digest: string; finishedAt?: number; reply?: string; outcome: z.infer<typeof outcome> | null
}
const receipt = "objective-model-outcome:v1"
const invalid = () => new Response(null, { status: 409 })

async function admit(store: ConversationStore, id: string, action: z.infer<typeof start>) {
  const { order, model, authorizedAt, version } = action
  const digest = await turnDigest({ delivery: "queue", model, text: order.goal, workOrder: order })
  const turn = newTurn({ delivery: "queue", state: "accepted", acceptedAt: authorizedAt, model, digest, settingsVersion: version })
  const result = await store.beginTurn({ ...turn, id }, { active: true, workOrder: order, key: id })
  if (result.kind !== "created") return invalid()
  await store.transitionTurn(id, { state: "dispatched", startedAt: Date.now(), appliedModel: model, reservationID: id })
  return new Response(null, { status: 201 })
}

async function update(txn: DurableObjectTransaction, id: string, action: ObjectiveTurnMutation) {
  const store = new ConversationStore(txn)
  const turn = await store.getTurn(id)
  if (action.operation === "start") return turn ? invalid() : admit(store, id, action)
  if (!turn) return invalid()
  const raw = await txn.get(receipt)
  if (action.operation === "settle") {
    const item = outcome.parse(raw)
    if (!item.charge) return invalid()
    await txn.put(receipt, { ...item, settled: true })
    return new Response(null, { status: 204 })
  }
  if (raw || turn.state !== "dispatched") return invalid()
  return complete(txn, store, id, action)
}

async function complete(txn: DurableObjectTransaction, store: ConversationStore, id: string, action: z.infer<typeof finish>) {
  const { reply, charge } = action
  if (reply && !charge) return invalid()
  if (reply) await store.appendEvent({ type: "assistant", turnID: id, text: reply })
  await store.transitionTurn(id, { state: reply ? "completed" : charge ? "failed" : "unknown", finishedAt: Date.now() })
  await txn.put(receipt, { charge, replySHA256: reply ? await sha256Hex(reply) : null, settled: false })
  return new Response(null, { status: 204 })
}

function observedState(item: ObjectiveTurn["outcome"], reply?: string) {
  return !item ? "dispatched" : !item.charge ? "unknown" : reply ? "completed" : "failed"
}

async function read(txn: DurableObjectTransaction, id: string) {
  const saved = await new ConversationStore(txn).readTurnOutput(id)
  if (!saved) return new Response(null, { status: 404 })
  const { digest, finishedAt } = saved.turn
  const item = outcome.nullable().parse(await txn.get(receipt) ?? null)
  const reply = saved.reply
  const state = observedState(item, reply)
  if (saved.turn.state !== state || (item?.replySHA256 ?? null) !== (reply ? await sha256Hex(reply) : null)) return invalid()
  return Response.json({ id, digest, finishedAt, outcome: item, reply } satisfies ObjectiveTurn)
}

/** Private, single-turn Work address outside the public conversation alphabet.
 * No scheduler, runtime, public mutation or client-selected completion input. */
export function objectiveTurn(request: Request, ctx: DurableObjectState, key = ctx.id.name) {
  const agent = parseConversationKey(key)
  const id = key?.split("/objective-turn-")[1]
  if (!agent || !id || key !== conversationKey(agent, "/objective-turn-" + id)) return
  return handle(request, ctx, id)
}

async function handle(request: Request, ctx: DurableObjectState, id: string) {
  if (new URL(request.url).pathname !== "/objective-turn") return new Response(null, { status: 403 })
  if (request.method === "GET") return ctx.storage.transaction(txn => read(txn, id))
  if (request.method !== "POST") return invalid()
  const action = mutation.parse(await request.json())
  return ctx.storage.transaction(txn => update(txn, id, action))
}
