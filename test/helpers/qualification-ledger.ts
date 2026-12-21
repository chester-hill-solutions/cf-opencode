import { isDeepStrictEqual } from "node:util"
import { reservationRetirementKey, type ReleaseUsageInput } from "../../src/settings-reservations"
import { ConversationUsage } from "../../src/conversation/usage"
import { ConversationStore, type KeyValueStorage } from "../../src/state"
import { UnknownUsagePriceError } from "../../src/usage"
import { agentSettingsName, type SettingsHandle } from "../../src/vault"
import { conversationKey } from "../../src/tenancy"
import { turnDigest, type TurnRecord } from "../../src/turns"
import { input, localName } from "../../tests/fixtures/fetch-session"

type Phase = "held" | "reported" | "settled"
const amounts = { costUSD: 0.01, input: 2, output: 1 }
const message = { sessionID: "ses_fixture", assistantMessageID: "answer" }
const sourceID = "evt_answer"

function accountingRows(rows: ReadonlyMap<string, unknown>) {
  return new Map([...rows].filter(([key]) => /^(usage|reservation|operator)[:-]/.test(key)))
}

/** Return only Settings accounting owned by one conversation, without exposing row data. */
export function scopedAccountingRows(rows: ReadonlyMap<string, unknown>, conversationID: string) {
  if (rows.size >= 1000) throw new Error("Incomplete Settings inventory")
  return new Map([...accountingRows(rows)].filter(([key, value]) => {
    if (value && typeof value === "object" && "conversationID" in value) {
      return value.conversationID === conversationID
    }
    return key.endsWith(`:${conversationID}`) || key.startsWith(`usage-source:[${JSON.stringify(conversationID)},`)
  }))
}

export function approvalLedger(rows: ReadonlyMap<string, unknown>, conversationID: string, turn?: TurnRecord) {
  const scoped = scopedAccountingRows(rows, conversationID)
  const reservationID = turn?.reservationID
  if (!reservationID || !turn.sessionID) throw new Error("Missing original dispatch")
  const retired = scoped.get(reservationRetirementKey(conversationID, reservationID))
  if (!retired || typeof retired !== "object" || !("date" in retired) || typeof retired.date !== "string") {
    throw new Error("Missing dated release")
  }
  qualificationLedger(scoped, { conversationID, reservationID, date: retired.date }, "settled", turn.sessionID)
  return { usageRows: 1, settledReservations: 1 }
}

// A rejected stale completion must not even refresh a timestamp.
export function assertNoAccountingWrite(before: ReadonlyMap<string, unknown>, after: ReadonlyMap<string, unknown>) {
  if (!accountingRows(before).size || before.size >= 1000 || after.size >= 1000 ||
      !isDeepStrictEqual(accountingRows(before), accountingRows(after))) throw new Error("Unverified or changed Settings inventory")
}

// Distinct scopes for usage and holds: a full first scan must not mask a
// broken second one. Check all rows and the attempted allocation separately.
export async function exerciseCapacityScan(
  kind: "usage" | "reservation",
  settings: SettingsHandle,
  seed: (rows: ReadonlyMap<string, unknown>) => Promise<void>,
  read: (prefix: string) => Promise<Map<string, unknown>>,
) {
  const date = "2026-12-16"
  const expected = new Map<string, unknown>()
  function add(index: number) {
    const conversationID = `capacity-${String(index).padStart(3, "0")}`
    const costUSD = index === 998 ? 0.1 : 0
    const key = kind === "usage" ? `usage:${date}:${conversationID}` : `reservation:${conversationID}`
    const row = kind === "usage" ? { costUSD, input: 0, output: 0 } :
      { conversationID, reservationID: `unknown-${index}`, date, costUSD }
    expected.set(key, row)
    return [key, row] as const
  }
  async function refuse(id: string) {
    const response = await settings.fetch("https://settings/usage/reserve", {
      method: "POST", body: JSON.stringify({ conversationID: "scan-attempt", reservationID: id, costUSD: 0.01 }),
    })
    const body = await response.json() as { code?: string; spentUSD?: number; reservedUSD?: number }
    const unchanged = isDeepStrictEqual(await read(kind + ":"), expected)
    if (!unchanged || (await read("reservation:scan-attempt")).size) throw new Error("Capacity refusal changed accounting")
    return { status: response.status, ...body }
  }
  for (let index = 0; index < 999; index++) add(index)
  await seed(expected)
  const below = await refuse("below-bound")
  const counted = kind === "usage" ? below.spentUSD : below.reservedUSD
  if (below.status !== 429 || below.code !== "budget_exceeded" || counted !== 0.1) {
    throw new Error("Last below-capacity row was not accounted")
  }
  await seed(new Map([add(999)]))
  const full = await refuse("at-bound")
  if (full.status !== 503 || full.code !== "reservation_unavailable") throw new Error("Full scan did not fail closed")
}

// Dedicated synthetic scope only. Compare identities before redacting; never
// print a diff containing keys, request data or arbitrary stored values.
export function qualificationLedger(
  rows: ReadonlyMap<string, unknown> | undefined,
  owner: ReleaseUsageInput,
  phase: Phase,
  sessionID = message.sessionID,
) {
  if (!rows || rows.size >= 1000) throw new Error("Missing or incomplete Settings inventory")
  const { conversationID, reservationID, date } = owner
  const accounting = accountingRows(rows)
  function check(key: string, expected: object, clock?: string) {
    const row = accounting.get(key)
    if (!row || typeof row !== "object") throw new Error(`Missing Settings evidence: ${phase}`)
    const fields: Record<string, unknown> = { ...row }
    if (clock) {
      if (!Number.isSafeInteger(fields[clock]) || Number(fields[clock]) <= 0) throw new Error("Invalid Settings timestamp")
      delete fields[clock]
    }
    if (!isDeepStrictEqual(fields, expected)) throw new Error(`Unexpected Settings evidence: ${phase}`)
    accounting.delete(key)
  }
  if (phase === "settled") {
    check(reservationRetirementKey(conversationID, reservationID), { ...owner, reason: "released", released: true }, "retiredAt")
  } else {
    check(`reservation:${conversationID}`, { ...owner, costUSD: 0.1 })
  }
  if (phase !== "held") {
    check(`usage-source:${JSON.stringify([conversationID, sessionID, sourceID])}`, {
      ...amounts, date, assistantMessageID: message.assistantMessageID, sourceKind: "native",
    }, "updatedAt")
    check(`usage:${date}:${conversationID}`, { ...amounts, sourced: true }, "updatedAt")
  }
  if (accounting.size) throw new Error(`Extra Settings evidence: ${phase}`)
  return { date, phase, heldUSD: phase === "settled" ? 0 : 0.1, costUSD: phase === "held" ? null : amounts.costUSD }
}

// Compare private witnesses in memory. A failed comparison must not dump a
// bearer, conversation key, prompt, response body or Settings inventory.
export async function qualifyReconnect({
  queued, current, owner, prompts, phase, inventory, peer, replay, retry, status, events,
}: {
  queued: TurnRecord
  current: TurnRecord | undefined
  owner: ReleaseUsageInput
  prompts: string[]
  phase: "held" | "settled"
  inventory: ReadonlyMap<string, unknown>
  peer: Response
  replay: Response
  retry: Response
  status: Response
  events: Response
}) {
  if (!current?.sessionID) throw new Error("Missing dispatched session")
  await verifyQueuedIdentity(queued, current, owner, prompts)
  if (phase === "settled" && current.state !== "completed") throw new Error("Settlement without completion")
  if (![401, 403, 404].includes(peer.status)) throw new Error("Peer read was not denied")
  await verifyReplayedReceipts(queued.id, replay, retry)
  await verifyPublicStatus(queued.id, phase, status)
  const reconnectText = await verifyReconnect(events)
  qualificationLedger(inventory, owner, phase, current.sessionID)
  return reconnectText
}

async function verifyReconnect(events: Response) {
  if (!events.ok || events.headers.get("content-type") !== "text/event-stream" || !events.body) {
    throw new Error("Authenticated event reconnect failed")
  }
  const reader = events.body.getReader()
  let text = ""
  try {
    for (let index = 0; index < 16; index++) {
      const chunk = await reader.read()
      if (chunk.done) break
      text += new TextDecoder().decode(chunk.value)
      if (text.includes(": connected")) return text
    }
    throw new Error("Authenticated event stream did not reconnect")
  } finally {
    await reader.cancel().catch(() => {})
  }
}

export async function verifyPublicStatus(id: string, phase: Phase, status: Response) {
  const view = await status.json() as { turn?: { id?: string; accounting?: { state?: string } } }
  if (!status.ok || view.turn?.id !== id || view.turn.accounting?.state !== phase) throw new Error("Public accounting mismatch")
}

async function verifyQueuedIdentity(queued: TurnRecord, current: TurnRecord, owner: ReleaseUsageInput, prompts: string[]) {
  const digest = await turnDigest({ text: input.text, delivery: "queue" })
  if (queued.state !== "queued" || !queued.queueID || queued.digest !== digest ||
      current.id !== queued.id || current.digest !== digest ||
      current.reservationID !== owner.reservationID ||
      !isDeepStrictEqual(prompts, ["msg_" + owner.reservationID])) throw new Error("Lost queued operation identity")
}

async function verifyReplayedReceipts(id: string, replay: Response, retry: Response) {
  for (const response of [replay, retry]) {
    const receipt = await response.json() as { replayed?: boolean; turn?: { id?: string } }
    if (!response.ok || receipt.replayed !== true || receipt.turn?.id !== id) throw new Error("Original receipt not replayed")
  }
}

interface Authority {
  conversationID: string
  settings: SettingsHandle
  rows(): Promise<Map<string, unknown>>
  withStorage(run: (storage: KeyValueStorage) => Promise<void>): Promise<void>
  restart(): Promise<void>
}

async function post(actor: Authority, suffix: string, body: object, status = 200) {
  const response = await actor.settings.fetch("https://settings/usage" + suffix, {
    method: "POST", body: JSON.stringify(body),
  })
  if (response.status !== status) throw new Error(`Unexpected Settings status: ${response.status}`)
  return response
}

async function reserve(actor: Authority) {
  const reservationID = "original-operation"
  const { conversationID } = actor
  const response = await actor.settings.fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID, reservationID, costUSD: 0.1 }),
  })
  if (response.status === 429) {
    const refusal = await response.json() as { code: string; reservedUSD: number; budgetUSD: number }
    if (refusal.code !== "budget_exceeded" || refusal.reservedUSD !== 0.1 || refusal.budgetUSD !== 0.1) {
      throw new Error("Expected the final allocation to be held")
    }
    return undefined
  }
  if (!response.ok) throw new Error("Unexpected reservation response")
  const grant = await response.json() as { date: string; reservationID: string; ok: boolean }
  if (grant.ok !== true || grant.reservationID !== reservationID || !/^\d{4}-\d\d-\d\d$/.test(grant.date)) {
    throw new Error("Invalid Settings grant")
  }
  const owner = { conversationID, reservationID, date: grant.date }
  qualificationLedger(await actor.rows(), owner, "held")
  return owner
}

type ReplayMode = "unknown" | "lost" | "retry"

async function verifyReplay(usage: ConversationUsage, store: ConversationStore, mode: ReplayMode, lost: Error) {
  try {
    await usage.refresh(message.sessionID)
    if (mode !== "retry") throw new Error("Unexpected acknowledgement")
  } catch (error) {
    if (mode === "retry") throw error
    if (mode === "lost" ? error !== lost : !(error instanceof UnknownUsagePriceError)) throw error
  }
  await verifyCursor(store, mode)
}

async function verifyCursor(store: ConversationStore, mode: ReplayMode) {
  const state = await store.get()
  if (mode !== "retry") {
    if (state.usageCursor || !state.usageError) throw new Error("Uncertain usage advanced")
    return
  }
  if (state.usageCursor?.seq !== 3 || state.usageTerminal?.assistantMessageID !== message.assistantMessageID ||
      state.usageError) throw new Error("Missing terminal acknowledgement")
}

function replay(actor: Authority, date: string, mode: ReplayMode) {
  return actor.withStorage(async storage => {
    const store = new ConversationStore(storage)
    const { sessionID } = message
    if (mode !== "retry") await store.patch({ sessionID })
    const lost = new Error("Dropped usage acknowledgement")
    const usage = new ConversationUsage({
      conversationID: actor.conversationID, store,
      settings: {
        async fetch(input, init) {
          const response = await actor.settings.fetch(input, init)
          if (mode === "lost" && input === "https://settings/usage" && response.ok) throw lost
          return response
        },
      },
      withClient: run => run({ experimental: { session: {
        async *log({ after }) {
          if (after !== 0) throw new Error("Unacknowledged usage skipped")
          const fence = (seq: number) => ({ aggregateID: sessionID, seq, version: 1 })
          yield { id: "start", type: "session.execution.started", durable: fence(1), data: { sessionID } }
          yield {
            id: sourceID, type: "session.step.ended", durable: fence(2), created: Date.parse(date),
            data: { ...message, tokens: { input: 2, output: 1 }, cost: mode === "unknown" ? undefined : 0.01 },
          }
          yield { id: "end", type: "session.execution.succeeded", durable: fence(3), data: { sessionID } }
          yield { type: "log.synced", aggregateID: sessionID, seq: 3 }
        },
      } } }),
    })
    await verifyReplay(usage, store, mode, lost)
  })
}

async function raceLateUsage(actor: Authority, owner: ReleaseUsageInput) {
  const report = { conversationID: owner.conversationID, date: owner.date, sourceID, ...message, ...amounts }
  // Use a retained day so the replay reaches source identity validation.
  const previousDay = new Date(Date.parse(owner.date) - 86_400_000).toISOString().slice(0, 10)
  await actor.restart()
  const before = await actor.rows()
  qualificationLedger(before, owner, "settled")
  await post(actor, "", { ...report, date: previousDay, costUSD: 0.2 }, 409)
  assertNoAccountingWrite(before, await actor.rows())
  await Promise.all([post(actor, "", report), post(actor, "", report), post(actor, "/release", owner)])
  await actor.restart()
}

export const allocationReceipt: ReturnType<typeof qualificationLedger>[] = [
  { date: "2026-12-16", phase: "settled", costUSD: 0.01, heldUSD: 0 },
  { date: "2026-12-16", phase: "held", costUSD: null, heldUSD: 0.1 },
]

async function contend(a: Authority, b: Authority) {
  if (a.conversationID === b.conversationID) throw new Error("Expected distinct conversations")
  const [left, right] = await Promise.all([reserve(a), reserve(b)])
  if (left && !right) return { first: a, loser: b, owner: left }
  if (right && !left) return { first: b, loser: a, owner: right }
  throw new Error("Expected exactly one final allocation")
}

// Adapter qualification only. Generation fencing belongs before /usage: the
// Settings report has no generation. A duplicate is not proof of that fence.
export async function exerciseAccounting(
  open: (name: string, key: string) => Promise<Authority>, advance: (at: Date) => void,
) {
  const connect = (tenantID: string, name: string) => {
    const agent = { tenantID, agentID: "default" }
    return open(agentSettingsName(agent), conversationKey(agent, name))
  }
  const a = await connect("oracle-a", localName)
  const b = await connect("oracle-a", localName + ":second")
  const { first, loser, owner } = await contend(a, b)
  const other = await connect("oracle-b", first === a ? localName : localName + ":second")
  const pending = await reserve(other)
  if (!pending) throw new Error("Sibling scope lost its independent balance")
  await replay(other, pending.date, "unknown")
  const liability = await other.rows()
  advance(new Date("2026-12-17T00:01:00Z"))
  await first.restart()
  if (new Date().toISOString().slice(0, 10) !== "2026-12-17") throw new Error("Expected UTC rollover")
  const held = await first.rows()
  qualificationLedger(held, owner, "held")
  if (await reserve(loser)) throw new Error("Rollover admitted another conversation")
  assertNoAccountingWrite(held, await first.rows())
  await replay(first, owner.date, "lost")
  await first.restart()
  qualificationLedger(await first.rows(), owner, "reported")
  await replay(first, owner.date, "retry")
  const before = await first.rows()
  await post(first, "/release", { ...owner, date: "2026-12-17" }, 409)
  assertNoAccountingWrite(before, await first.rows())
  qualificationLedger(before, owner, "reported")
  await post(first, "/release", owner)
  await raceLateUsage(first, owner)
  await other.restart()
  assertNoAccountingWrite(liability, await other.rows())
  return [
    qualificationLedger(await first.rows(), owner, "settled"),
    qualificationLedger(await other.rows(), pending, "held"),
  ]
}
