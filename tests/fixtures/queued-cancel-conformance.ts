import assert from "node:assert/strict"

export type QueuedCancelState = Readonly<{
  turnState: string | undefined
  queueTurnIDs: string[]
  admissionWake: boolean
  accountingRows: number
  providerPrompts: number
}>

export interface QueuedCancelHost {
  identity: Readonly<{ host: "worker" | "bun"; tenant: string; conversationID: string }>
  developerToken: string
  readerToken: string
  controlToken: string
  submit(): Promise<Response>
  cancel(turnID: string, token: string): Promise<Response>
  inspect(turnID: string): Promise<QueuedCancelState>
  restart(): Promise<void>
}

/** Shared black-box contract for the only permitted cancellation case. */
export async function exerciseQueuedCancellation(host: QueuedCancelHost) {
  const submitted = await host.submit()
  assert.equal(submitted.status, 202, "ordinary turn must be accepted into the queue")
  const receipt = await submitted.json() as { turn?: { id?: string }; queue?: { id?: string } }
  const turnID = receipt.turn?.id
  assert.ok(turnID, "queue receipt must identify the turn")
  assert.ok(receipt.queue?.id, "queue receipt must identify the queue entry")

  const queued: QueuedCancelState = {
    turnState: "queued", queueTurnIDs: [turnID], admissionWake: true, accountingRows: 0, providerPrompts: 0,
  }
  assert.deepEqual(await host.inspect(turnID), queued, "new work must remain unclaimed and uncharged")

  for (const token of [host.developerToken, host.readerToken]) {
    const denied = await host.cancel(turnID, token)
    await denied.body?.cancel()
    assert.ok([403, 404].includes(denied.status), "developer and reader credentials must not imply control")
    assert.deepEqual(await host.inspect(turnID), queued, "unauthorized cancellation must have no durable effect")
  }

  const response = await host.cancel(turnID, host.controlToken)
  assert.equal(response.status, 202, "control-only credential must cancel an unclaimed queued turn")
  assert.deepEqual(await response.json(), {
    ok: true,
    cancellation: { requested: true, queuedCleared: true, observedStop: false, settled: true },
  })
  const cancelled: QueuedCancelState = {
    turnState: "cancelled", queueTurnIDs: [], admissionWake: false, accountingRows: 0, providerPrompts: 0,
  }
  assert.deepEqual(await host.inspect(turnID), cancelled, "cancellation must clear only queued work and create no spend")

  await host.restart()
  const retry = await host.cancel(turnID, host.controlToken)
  await retry.body?.cancel()
  assert.equal(retry.status, 409, "retry after a lost cancellation acknowledgement must find a terminal turn")
  assert.deepEqual(await host.inspect(turnID), cancelled, "terminal cancellation and no-spend outcome must survive restart")
  return Object.freeze({
    version: 1,
    scenario: "queued-cancel-before-claim-v1",
    identity: host.identity,
    status: response.status,
    turnState: cancelled.turnState,
    queueCount: cancelled.queueTurnIDs.length,
    admissionWake: cancelled.admissionWake,
    accountingRows: cancelled.accountingRows,
    providerPrompts: cancelled.providerPrompts,
  })
}
