import assert from "node:assert/strict"
import type { ConversationState } from "../../src/state"
import type { QuotaRefusal } from "../../src/tenancy-quota-contract"
import { assertNoAccountingWrite, qualificationLedger } from "../../test/helpers/qualification-ledger"

interface BudgetRaceHost {
  identity: { host: "worker" | "bun"; tenant: "default"; conversationID: string }
  submit(index: number): Promise<Response>
  inspect(index: number): Promise<{
    conversationID: string
    promptIDs: readonly string[]
    state: ConversationState
    rows: ReadonlyMap<string, unknown>
  }>
}

async function refusal(response: Response) {
  assert.equal(response.status, 429)
  const body = await response.json() as QuotaRefusal & {
    spentUSD: number; reservedUSD: number; budgetUSD: number
  }
  assert.equal(body.ok, false)
  assert.equal(body.code, "quota_exceeded")
  assert.equal(body.quota.limit, "usage_usd")
  assert.equal(body.quota.scope, "agent")
  assert.deepEqual([body.spentUSD, body.reservedUSD, body.budgetUSD], [0, 0.1, 0.1])
  assert.ok(!("turn" in body) && !("queue" in body))
  return response.status
}

function verifyWinner(winner: Awaited<ReturnType<BudgetRaceHost["inspect"]>>, turnID: string) {
  const hold = winner.state.budgetReservation
  assert.ok(hold?.dispatched && hold.date && hold.reservationID)
  assert.ok(winner.state.turnID === turnID && winner.state.turns?.length === 1)
  assert.ok(winner.state.turns[0]?.id === turnID && winner.state.turns[0]?.reservationID === hold.reservationID)
  assert.ok(winner.promptIDs.length === 1 && winner.promptIDs[0] === "msg_" + hold.reservationID)
  const owner = { conversationID: winner.conversationID, reservationID: hold.reservationID, date: hold.date }
  const { heldUSD } = qualificationLedger(winner.rows, owner, "held")
  return heldUSD
}

// The same idempotency key belongs to two distinct conversations sharing one agent.
export async function exerciseBudgetRace(host: BudgetRaceHost) {
  const [left, right] = await Promise.all([host.submit(0), host.submit(1)])
  const [accepted, rejected] = left.ok ? [left, right] : [right, left]
  assert.equal(accepted.status, 200)
  const deniedStatus = await refusal(rejected)
  const { turn } = await accepted.json() as { turn: { id: string } }
  assert.ok(turn?.id)
  const [a, b] = await Promise.all([host.inspect(0), host.inspect(1)])
  assert.ok(a.conversationID === host.identity.conversationID && a.conversationID !== b.conversationID)
  const [winner, loser] = left.ok ? [a, b] : [b, a]
  const heldUSD = verifyWinner(winner, turn.id)
  assert.equal(loser.promptIDs.length, 0)
  assert.ok(!loser.state.budgetReservation && !loser.state.turnID && !loser.state.turns?.length && !loser.state.queue?.length)
  assertNoAccountingWrite(winner.rows, loser.rows)
  return {
    version: 1, scenario: "last-budget-race-v1", identity: host.identity,
    acceptedStatus: accepted.status, deniedStatus, heldUSD,
    winnerPrompts: winner.promptIDs.length, deniedPrompts: loser.promptIDs.length,
  }
}