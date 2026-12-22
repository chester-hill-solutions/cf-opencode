import assert from "node:assert/strict"
import { reservationRetirementKey } from "../../src/settings-reservations"
import { turnDigest } from "../../src/turns"
import { assertNoAccountingWrite, qualificationLedger, scopedAccountingRows } from "../../test/helpers/qualification-ledger"
import { input } from "./fetch-session"

export type QueueRestartTurn = Readonly<{
  id: string
  state?: string
  digest?: string
  queueID?: string
  reservationID?: string
  sessionID?: string
}>

export type QueueRestartInspect = Readonly<{
  turn?: QueueRestartTurn
  queueTurnIDs: string[]
  admissionWake: boolean
  promptIDs: string[]
  rows: ReadonlyMap<string, unknown>
}>

export type QueueRestartCredentials = Readonly<{ developer: string; reader: string; foreign: string }>

export interface QueueRestartDrainHost {
  identity: Readonly<{ host: "worker" | "bun"; tenant: "default"; conversationID: string }>
  tenants: readonly string[]
  conversationID(tenant: string): string
  credentials(tenant: string): QueueRestartCredentials
  submit(tenant: string, body: { text: string; idempotencyKey: string }): Promise<Response>
  inspect(tenant: string, turnID: string): Promise<QueueRestartInspect>
  turn(tenant: string, turnID: string, credential: string): Promise<Response>
  replay(tenant: string, credential: string, body: { text: string; idempotencyKey: string }): Promise<Response>
  retry(tenant: string, credential: string, body: { text: string; idempotencyKey: string }): Promise<Response>
  events(tenant: string, credential: string): Promise<Response>
  restart(): Promise<void>
  drive(): Promise<void>
}

type TurnView = { id?: string; state?: string; accounting?: { state?: string }; acceptedAt?: string }

function scoped(inspect: QueueRestartInspect, conversationID: string) {
  return scopedAccountingRows(inspect.rows, conversationID)
}

function accountingCounts(inspect: QueueRestartInspect, conversationID: string) {
  const rows = scoped(inspect, conversationID)
  const keys = [...rows.keys()]
  return {
    usageRows: keys.filter(key => key.startsWith("usage:")).length,
    settledReservations: keys.filter(key => key.startsWith("reservation-retired:")).length,
    activeRows: rows.size,
  }
}

function assertQueued(inspect: QueueRestartInspect, turnID: string, digest: string, conversationID: string) {
  assert.equal(inspect.turn?.id, turnID, "queued receipt must retain the original turn ID")
  assert.equal(inspect.turn?.state, "queued", "capacity pressure must leave the turn waiting")
  assert.equal(inspect.turn?.digest, digest, "queued turn must retain the original request digest")
  assert.deepEqual(inspect.queueTurnIDs, [turnID], "queued entry must reference only the original turn")
  assert.equal(inspect.admissionWake, true, "queued turn must persist its admission retry wake")
  assert.deepEqual(inspect.promptIDs, [], "queued turn must not dispatch a prompt")
  assert.equal(inspect.rows.size < 1000, true, "Settings inventory must be bounded")
  assert.equal(scoped(inspect, conversationID).size, 0, "queued turn must create no usage, hold or settlement")
  assert.deepEqual(accountingCounts(inspect, conversationID), { usageRows: 0, settledReservations: 0, activeRows: 0 })
}

function assertSettled(
  inspect: QueueRestartInspect,
  turnID: string,
  digest: string,
  conversationID: string,
) {
  const turn = inspect.turn
  assert.equal(turn?.id, turnID, "settled turn must retain the original turn ID")
  assert.equal(turn?.state, "completed", "durable drain must complete the original turn")
  assert.equal(turn?.digest, digest, "settled turn must retain the original request digest")
  assert.ok(turn?.reservationID, "settled turn must retain its original reservation")
  assert.ok(turn?.sessionID, "settled turn must retain its dispatched session")
  assert.deepEqual(inspect.queueTurnIDs, [], "drained queue must be empty")
  assert.equal(inspect.admissionWake, false, "drained turn must not retain an admission retry wake")
  assert.deepEqual(inspect.promptIDs, ["msg_" + turn.reservationID], "one prompt must use the original reservation identity")
  const scopedRows = scoped(inspect, conversationID)
  const retired = scopedRows.get(reservationRetirementKey(conversationID, turn.reservationID))
  assert.ok(retired && typeof retired === "object" && "date" in retired && typeof retired.date === "string",
    "settlement must retire the original hold with a dated receipt")
  const owner = { conversationID, reservationID: turn.reservationID, date: retired.date }
  qualificationLedger(scopedRows, owner, "settled", turn.sessionID)
  assert.deepEqual(accountingCounts(inspect, conversationID), {
    usageRows: 1, settledReservations: 1, activeRows: 3,
  }, "one settled usage and reservation must exist without duplicates")
  return { turn, owner }
}

async function eventText(response: Response) {
  assert.equal(response.status, 200, "authenticated event read must succeed")
  assert.equal(response.headers.get("content-type"), "text/event-stream", "event read must return SSE")
  const reader = response.body?.getReader()
  assert.ok(reader, "event read must include a stream body")
  const decoder = new TextDecoder()
  let text = ""
  try {
    for (let chunks = 0; chunks < 64 && !text.includes(": connected"); chunks++) {
      const next = await reader.read()
      if (next.done) break
      text += decoder.decode(next.value, { stream: true })
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  assert.ok(text.includes(": connected"), "authenticated event read must reconnect")
  return text
}

async function deniedRead(response: Response, sensitive: string) {
  const text = await response.text()
  assert.ok([401, 403, 404].includes(response.status), "foreign credential must be denied")
  assert.equal(text.includes(sensitive), false, "denied read must not disclose the original turn")
}

async function assertReads(
  host: QueueRestartDrainHost,
  tenant: string,
  turnID: string,
  credentials: QueueRestartCredentials,
) {
  const readerTurn = await host.turn(tenant, turnID, credentials.reader)
  assert.equal(readerTurn.status, 200, "reader must read the original turn")
  const readerView = await readerTurn.json() as { turn?: TurnView }
  assert.equal(readerView.turn?.id, turnID, "turn read must return the original ID")
  assert.equal(readerView.turn?.state, "completed", "turn read must retain completion")
  assert.equal(readerView.turn?.accounting?.state, "settled", "turn read must retain settled accounting")
  const developerTurn = await host.turn(tenant, turnID, credentials.developer)
  assert.equal(developerTurn.status, 200, "developer must read the original turn")
  const developerView = await developerTurn.json() as { turn?: TurnView }
  assert.equal(developerView.turn?.id, turnID, "developer turn read must return the original ID")
  assert.equal(developerView.turn?.accounting?.state, "settled", "developer turn read must retain settled accounting")
  const text = await eventText(await host.events(tenant, credentials.reader))
  assert.ok(text.includes(turnID), "authenticated events must retain the original turn")
  for (const credential of [credentials.foreign, "invalid-foreign-token"]) {
    await deniedRead(await host.turn(tenant, turnID, credential), turnID)
    await deniedRead(await host.replay(tenant, credential, { text: input.text, idempotencyKey: input.idempotencyKey }), turnID)
    await deniedRead(await host.events(tenant, credential), turnID)
  }
  return { turnView: readerView.turn, events: text }
}

async function replayAndRetry(host: QueueRestartDrainHost, tenant: string, credential: string, turnID: string) {
  const body = { text: input.text, idempotencyKey: input.idempotencyKey }
  for (const [label, response] of [["replay", await host.replay(tenant, credential, body)],
    ["retry", await host.retry(tenant, credential, body)]] as const) {
    assert.equal(response.status, 200, label + " must return the original receipt")
    const receipt = await response.json() as { ok?: boolean; replayed?: boolean; turn?: { id?: string } }
    assert.equal(receipt.ok, true, label + " must report ok")
    assert.equal(receipt.replayed, true, label + " must report the original receipt")
    assert.equal(receipt.turn?.id, turnID, label + " must preserve the original turn ID")
  }
}

function sameTurnIdentity(left: TurnView | undefined, right: TurnView | undefined) {
  assert.deepEqual(
    left && { id: left.id, state: left.state, acceptedAt: left.acceptedAt, accounting: left.accounting?.state },
    right && { id: right.id, state: right.state, acceptedAt: right.acceptedAt, accounting: right.accounting?.state },
    "authenticated turn reads must match the original after restart",
  )
}

type InitialQueue = {
  turns: Map<string, string>
  queuedTurns: number
  admissionWakes: number
  prompts: number
  accountingRows: number
}

function assertSubmitted(receipt: { ok?: boolean; replayed?: boolean; queued?: boolean; queue?: { id?: string }; turn?: { id?: string } }, turnID: string | undefined) {
  assert.equal(receipt.ok, true, "queued receipt must report ok")
  assert.equal(receipt.replayed, false, "first submission must not be a replay")
  assert.equal(receipt.queued, true, "occupied capacity must enqueue the turn")
  assert.ok(receipt.queue?.id, "queued receipt must identify its queue entry")
  assert.ok(turnID, "queued receipt must identify its original turn")
}

async function submitQueued(host: QueueRestartDrainHost, body: { text: string; idempotencyKey: string }, digest: string) {
  const initial: InitialQueue = { turns: new Map(), queuedTurns: 0, admissionWakes: 0, prompts: 0, accountingRows: 0 }
  for (const tenant of host.tenants) {
    const submitted = await host.submit(tenant, body)
    assert.equal(submitted.status, 202, "occupied capacity must return a queued receipt")
    const receipt = await submitted.json() as { ok?: boolean; replayed?: boolean; queued?: boolean; queue?: { id?: string }; turn?: { id?: string } }
    const turnID = receipt.turn?.id
    assertSubmitted(receipt, turnID)
    if (!turnID) throw new Error("missing queued turn identity")
    initial.turns.set(tenant, turnID)
    const conversationID = host.conversationID(tenant)
    const queued = await host.inspect(tenant, turnID)
    assertQueued(queued, turnID, digest, conversationID)
    initial.queuedTurns += Number(queued.turn?.state === "queued")
    initial.admissionWakes += Number(queued.admissionWake)
    initial.prompts += queued.promptIDs.length
    initial.accountingRows += scoped(queued, conversationID).size
  }
  return initial
}

async function drainQueued(host: QueueRestartDrainHost, turns: ReadonlyMap<string, string>) {
  await host.restart()
  for (let attempt = 0; attempt < 6; attempt++) {
    const states = await Promise.all(host.tenants.map(tenant => host.inspect(tenant, turns.get(tenant) ?? "")))
    if (states.every(state => state.turn?.state === "completed" && state.queueTurnIDs.length === 0)) return
    await host.drive()
  }
}

type EvidenceState = {
  promptIDs: Map<string, string[]>
  rowsBefore: Map<string, Map<string, unknown>>
  turnViews: Map<string, TurnView | undefined>
  eventReads: Map<string, string>
  settledUsageRows: number
  settledReservations: number
  unknownHolds: number
  promptsAfterReplay: number
  promptsAfterRestart: number
}

function evidenceState(): EvidenceState {
  return {
    promptIDs: new Map(), rowsBefore: new Map(), turnViews: new Map(), eventReads: new Map(),
    settledUsageRows: 0, settledReservations: 0, unknownHolds: 0,
    promptsAfterReplay: 0, promptsAfterRestart: 0,
  }
}

function assertPrompts(inspect: QueueRestartInspect, expected: readonly string[] | undefined, label: string) {
  assert.deepEqual(inspect.promptIDs, expected, label)
}

type TenantVerification = Readonly<{ tenant: string; turnID: string; digest: string; state: EvidenceState }>

async function verifyDrainedTenant(host: QueueRestartDrainHost, { tenant, turnID, digest, state }: TenantVerification) {
  const conversationID = host.conversationID(tenant)
  const credentials = host.credentials(tenant)
  const drained = await host.inspect(tenant, turnID)
  assertSettled(drained, turnID, digest, conversationID)
  state.promptIDs.set(tenant, [...drained.promptIDs])
  state.rowsBefore.set(tenant, new Map(drained.rows))
  const counts = accountingCounts(drained, conversationID)
  state.settledUsageRows += counts.usageRows
  state.settledReservations += counts.settledReservations
  state.unknownHolds += [...scoped(drained, conversationID).keys()].filter(key => key.startsWith("reservation:")).length

  await replayAndRetry(host, tenant, credentials.developer, turnID)
  const afterReplay = await host.inspect(tenant, turnID)
  assertSettled(afterReplay, turnID, digest, conversationID)
  assertPrompts(afterReplay, state.promptIDs.get(tenant), "replay and retry must not dispatch a prompt")
  assertNoAccountingWrite(state.rowsBefore.get(tenant) ?? new Map(), afterReplay.rows)
  state.promptsAfterReplay += afterReplay.promptIDs.length

  const reads = await assertReads(host, tenant, turnID, credentials)
  state.turnViews.set(tenant, reads.turnView)
  state.eventReads.set(tenant, reads.events)
  const afterReads = await host.inspect(tenant, turnID)
  assertSettled(afterReads, turnID, digest, conversationID)
  assertPrompts(afterReads, state.promptIDs.get(tenant), "reads must not dispatch another prompt")
  assertNoAccountingWrite(state.rowsBefore.get(tenant) ?? new Map(), afterReads.rows)
}

async function verifyRestartedTenant(host: QueueRestartDrainHost, { tenant, turnID, digest, state }: TenantVerification) {
  const conversationID = host.conversationID(tenant)
  const credentials = host.credentials(tenant)
  const afterRestart = await host.inspect(tenant, turnID)
  assertSettled(afterRestart, turnID, digest, conversationID)
  assertPrompts(afterRestart, state.promptIDs.get(tenant), "restart must not dispatch a prompt")
  assertNoAccountingWrite(state.rowsBefore.get(tenant) ?? new Map(), afterRestart.rows)
  state.promptsAfterRestart += afterRestart.promptIDs.length

  await replayAndRetry(host, tenant, credentials.developer, turnID)
  const afterReplay = await host.inspect(tenant, turnID)
  assertSettled(afterReplay, turnID, digest, conversationID)
  assertPrompts(afterReplay, state.promptIDs.get(tenant), "post-restart replay must not dispatch a prompt")
  assertNoAccountingWrite(state.rowsBefore.get(tenant) ?? new Map(), afterReplay.rows)

  const reads = await assertReads(host, tenant, turnID, credentials)
  sameTurnIdentity(state.turnViews.get(tenant), reads.turnView)
  assert.equal(reads.events, state.eventReads.get(tenant), "authenticated event replay must match the original")
  const afterReads = await host.inspect(tenant, turnID)
  assertSettled(afterReads, turnID, digest, conversationID)
  assertPrompts(afterReads, state.promptIDs.get(tenant), "post-restart reads must not dispatch a prompt")
  assertNoAccountingWrite(state.rowsBefore.get(tenant) ?? new Map(), afterReads.rows)
}

/** Shared Worker/private-Fetch contract for keyed queue drain from durable wakes. */
export async function exerciseQueueRestartDrain(host: QueueRestartDrainHost) {
  assert.deepEqual([...host.tenants].sort(), ["default", "second"], "fixture requires the two isolated tenants")
  const body = { text: input.text, idempotencyKey: input.idempotencyKey }
  const digest = await turnDigest({ text: body.text, delivery: "queue" })
  const initial = await submitQueued(host, body, digest)
  await drainQueued(host, initial.turns)
  const state = evidenceState()
  for (const tenant of host.tenants) {
    await verifyDrainedTenant(host, { tenant, turnID: initial.turns.get(tenant) ?? "", digest, state })
  }
  await host.restart()
  await host.drive()
  for (const tenant of host.tenants) {
    await verifyRestartedTenant(host, { tenant, turnID: initial.turns.get(tenant) ?? "", digest, state })
  }

  return Object.freeze({
    version: 1,
    scenario: "queue-restart-drain-v1",
    identity: host.identity,
    initialStatus: 202,
    initialQueuedTurns: initial.queuedTurns,
    initialAdmissionWakes: initial.admissionWakes,
    initialPrompts: initial.prompts,
    initialAccountingRows: initial.accountingRows,
    drainedPrompts: [...state.promptIDs.values()].reduce((total, ids) => total + ids.length, 0),
    settledUsageRows: state.settledUsageRows,
    settledReservations: state.settledReservations,
    unknownHolds: state.unknownHolds,
    replayExact: true,
    readParity: true,
    foreignDenied: true,
    promptsAfterReplay: state.promptsAfterReplay,
    promptsAfterRestart: state.promptsAfterRestart,
    accountingUnchangedAfterRestart: true,
  })
}
