import assert from "node:assert/strict"

export type AccountingRequest = { method: string; path: string; status: number; ok: boolean }
export type AccountingRows = {
  holds: [string, unknown][]
  usage: [string, unknown][]
  retirements: [string, unknown][]
  settingsRequests: AccountingRequest[]
  promptIDs: string[]
}
export type HoldSnapshot = {
  key: string
  reservationID: string
  date: string
  costUSD: number
  value: Record<string, unknown>
}
export type AccountingCounts = { holds: number; usage: number; retirements: number }
export type ConversationAccountingState = {
  phase?: string
  sessionID?: string
  budgetReservation?: { reservationID?: string; date?: string; dispatched?: boolean }
}

const holdFields = ["conversationID", "costUSD", "date", "reservationID"]
const identityPattern = /^[A-Za-z0-9_.:-]{1,256}$/
const storedDatePattern = /^\d{4}-\d{2}-\d{2}$/

function validStoredDate(value: string) {
  if (!storedDatePattern.test(value)) return false
  const date = new Date(value + "T00:00:00.000Z")
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function sortedValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedValue)
  if (!record(value)) return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedValue(value[key])]))
}

function sortedRows(rows: [string, unknown][]): [string, unknown][] {
  return rows.map(([key, value]) => [key, sortedValue(value)] as [string, unknown])
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
}

function holdEntry(accounting: Pick<AccountingRows, "holds">, conversationID: string): [string, unknown] {
  assert.equal(accounting.holds.length, 1, "exactly one Settings reservation hold exists")
  const entry = accounting.holds[0]
  assert.ok(entry, "the Settings hold exists before prompt dispatch")
  assert.equal(entry[0], "reservation:" + conversationID, "the hold belongs to the conversation")
  return entry
}

function holdValue(value: unknown, conversationID: string): HoldSnapshot {
  assert.ok(record(value), "the Settings hold is a record")
  assert.deepEqual(Object.keys(value).sort(), holdFields, "the Settings hold has its dated fields")
  assert.equal(value.conversationID, conversationID, "the hold names the conversation")
  assert.equal(typeof value.reservationID, "string", "the hold has a reservation identity")
  assert.match(String(value.reservationID), identityPattern, "the reservation identity is well formed")
  assert.equal(typeof value.date, "string", "the hold has a date")
  assert.ok(validStoredDate(String(value.date)), "the hold date is stored as a calendar date")
  const costUSD = value.costUSD
  assert.equal(typeof costUSD, "number", "the hold has a cost")
  const cost = costUSD as number
  assert.ok(Number.isFinite(cost) && cost >= 0, "the hold cost is a nonnegative finite number")
  return { key: "reservation:" + conversationID, reservationID: String(value.reservationID), date: String(value.date),
    costUSD: cost, value: sortedValue(value) as Record<string, unknown> }
}

/** Read and validate the single dated Settings hold that authorises this turn. */
export function holdSnapshot(accounting: Pick<AccountingRows, "holds">, conversationID: string): HoldSnapshot {
  const entry = holdEntry(accounting, conversationID)
  return holdValue(entry[1], conversationID)
}

/** The workspace admission identity and dispatched prompt id both derive from the hold. */
export function operationIdentity(hold: HoldSnapshot): { operationID: string; promptID: string } {
  return { operationID: hold.reservationID, promptID: "msg_" + hold.reservationID }
}

/** The hold must carry identical keys and values before and after a fatal interruption. */
export function holdUnchanged(before: HoldSnapshot, after: HoldSnapshot): boolean {
  assert.equal(after.key, before.key, "the hold key changed")
  assert.equal(after.reservationID, before.reservationID, "the reservation identity changed")
  assert.deepEqual(after.value, before.value, "the dated hold fields changed")
  return true
}

export function accountingCounts(accounting: Pick<AccountingRows, "holds" | "usage" | "retirements">): AccountingCounts {
  return { holds: accounting.holds.length, usage: accounting.usage.length, retirements: accounting.retirements.length }
}

/** Compare Settings rows and requests across the explicit same-session conflict lookup. */
export function lookupEvidence(before: AccountingRows, after: AccountingRows) {
  const countsBefore = accountingCounts(before)
  const countsAfter = accountingCounts(after)
  assert.deepEqual(countsAfter, countsBefore, "the conflict lookup changed the Settings row counts")
  assert.deepEqual(sortedRows(after.holds), sortedRows(before.holds), "the conflict lookup changed the hold")
  assert.deepEqual(sortedRows(after.usage), sortedRows(before.usage), "the conflict lookup wrote usage")
  assert.deepEqual(sortedRows(after.retirements), sortedRows(before.retirements), "the conflict lookup retired the hold")
  assert.ok(after.settingsRequests.length >= before.settingsRequests.length, "the Settings request log rewound")
  const requests = after.settingsRequests.slice(before.settingsRequests.length)
  assert.deepEqual(requests, [], "the conflict lookup issued Settings accounting requests")
  assert.deepEqual(after.promptIDs, before.promptIDs, "the conflict lookup dispatched another admission prompt")
  return { countsBefore, countsAfter, settingsRequestsDuringLookup: requests.length,
    admissionPromptsDuringLookup: after.promptIDs.length - before.promptIDs.length }
}

/** Missing terminal usage stays explicitly unresolved; no charge or release is fabricated. */
export function missingUsageEvidence(input: {
  state: ConversationAccountingState
  hold: HoldSnapshot
  accounting: Pick<AccountingRows, "holds" | "usage" | "retirements">
}) {
  const counts = accountingCounts(input.accounting)
  const reservation = input.state.budgetReservation
  assert.notEqual(input.state.phase, "idle", "missing terminal usage must not settle the turn")
  assert.ok(reservation, "missing terminal usage must retain the reservation")
  assert.equal(reservation.reservationID, input.hold.reservationID, "the retained reservation matches the hold")
  assert.equal(reservation.date, input.hold.date, "the retained reservation date matches the hold")
  assert.equal(reservation.dispatched, true, "the retained reservation records dispatch")
  assert.equal(counts.holds, 1, "the Settings hold remains while usage is unresolved")
  assert.equal(counts.usage, 0, "no usage was fabricated")
  assert.equal(counts.retirements, 0, "no release was fabricated")
  return { status: "unresolved" as const,
    reason: "the interrupted turn produced no terminal usage; no charge or release was fabricated",
    holdRemained: true, released: false, phase: input.state.phase ?? null, dispatched: true,
    usageRows: counts.usage, retirementRows: counts.retirements }
}

/** Settings accounting authority never lives inside the PGlite workspace directory. */
export function assertIsolatedAccountingDirectories(settingsDirectory: string, journalDirectory: string) {
  const settings = settingsDirectory.replace(/\/+$/g, "")
  const journal = journalDirectory.replace(/\/+$/g, "")
  assert.notEqual(settings, journal, "Settings accounting lives outside the PGlite journal directory")
  assert.ok(!settings.startsWith(journal + "/") && !journal.startsWith(settings + "/"),
    "Settings accounting and the PGlite journal are separate directories")
  return { settingsDirectory: settings, journalDirectory: journal, disjoint: true }
}

/** Joined evidence: hold survives both deaths and the conflict lookup without accounting writes. */
export function joinedAccountingEvidence(input: {
  conversationID: string
  operationID: string
  holdBefore: HoldSnapshot
  holdAfter: HoldSnapshot
  lookupBefore: AccountingRows
  lookupAfter: AccountingRows
  state: ConversationAccountingState
}) {
  const identity = operationIdentity(input.holdBefore)
  assert.equal(identity.operationID, input.operationID, "the admission identity derives from the Settings hold")
  assert.equal(input.lookupBefore.promptIDs.length, 1, "exactly one prompt was dispatched before the conflict lookup")
  assert.equal(input.lookupBefore.promptIDs[0], identity.promptID, "the dispatched prompt is msg_<reservationID>")
  const unchanged = holdUnchanged(input.holdBefore, input.holdAfter)
  const lookup = lookupEvidence(input.lookupBefore, input.lookupAfter)
  const missingTerminalUsage = missingUsageEvidence({ state: input.state, hold: input.holdAfter, accounting: input.lookupAfter })
  return { joined: true, conversationID: input.conversationID, operationID: input.operationID,
    dispatchedPromptID: identity.promptID, holdBefore: input.holdBefore, holdAfter: input.holdAfter,
    holdUnchangedAcrossDeaths: unchanged, ...lookup, missingTerminalUsage }
}
