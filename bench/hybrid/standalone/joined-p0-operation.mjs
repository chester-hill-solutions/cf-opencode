import assert from "node:assert/strict"
import { orders } from "../../../integrations/harness/objective-spec.ts"
import { beginOperation, reconcileOperation } from "./fencing-reference.mjs"
import { createUsageAdapter, dispatchEffect } from "./fencing-reference-adapters.mjs"

export async function recordJoinedOperation({ authority, fence, plan, owner, operationID, continuity, source, reviewer, scratch, pin, now, prompt }) {
  const conversationID = owner.key
  const request = {
    conversationID, sessionID: plan.sessionID, sourceID: operationID, date: new Date(now).toISOString().slice(0, 10),
    input: 30, output: 3, costUSD: 0.00006,
  }
  const effects = [
    { kind: "prompt", request: { text: orders.contract.goal, sessionID: plan.sessionID, messageID: "msg_" + operationID } },
    { kind: "workspace-edit", request: { parent: "seeded-base", operationID } },
    { kind: "usage", request, lookup: request },
  ]
  const started = await beginOperation(authority, fence, {
    conversationID, reservationID: operationID, costUSD: plan.limit.costUSD, budgetUSD: plan.limit.budgetUSD,
    sessionID: plan.sessionID, effects, now,
  })
  assert.equal(started.granted.kind, "granted")
  const identity = kind => ({ kind, operationID })
  const sent = await dispatchEffect(authority, fence, prompt, identity("prompt"), effects[0].request, { now })
  assert.equal(sent.replayed, false)
  await authority.completeEffect(fence, identity("prompt"), { result: {
    messageID: sent.outcome.result.id, dispatches: prompt.counters().dispatches, identity: owner, pin,
  } }, { now })
  assert.equal((await authority.markDispatched(fence, identity("workspace-edit"), { now })).dispatched, true)
  const selection = await continuity.commit(source.snapshot)
  const evidence = { snapshot: source.snapshot, patch: source.captured, historical: false }
  const proof = await reviewer.inspect({
    scratch, plan, initial: source.initial, completed: true, captured: source.captured, evidence,
  })
  await authority.completeEffect(fence, identity("workspace-edit"), { result: {
    selection, snapshot: source.snapshot, patch: Buffer.from(source.captured).toString("base64"), signed: proof.check,
  } }, { now })
  assert.equal((await authority.markDispatched(fence, identity("usage"), { now })).dispatched, true)
  const usage = createUsageAdapter(authority)
  await usage.dispatch(fence, await authority.getEffect("usage", operationID), request)
  // A missing usage acknowledgement is reconciled by source, never by resending.
  const reconciled = await reconcileOperation(authority, fence, { usage }, { operationID, conversationID, now })
  assert.equal(reconciled.receipt?.settled, true)
  assert.deepEqual(usage.counters(), { dispatches: 1, readbacks: 1 })
  throw new Error("Lost joined result acknowledgement")
}
