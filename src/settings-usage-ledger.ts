import type { SettingsDefaults } from "./settings"
import {
  handleSettingsReservationRequest,
  parseStoredReservationHold,
  reservationRetirementKey,
  SETTINGS_USAGE_RETENTION_DAYS,
  isStoredUsageDate,
  legacyUsageReservationOwner,
  validUsageLedgerEntry,
} from "./settings-reservations"
import { operatorCoverageKey, operatorOverlapWarningKey } from "./operator-reconciliation"
import { settingsInventoryPages, SettingsInventoryUnavailable } from "./settings-inventory-pages"
import type { SettingsReservationStorage, SettingsReservationTransaction, ReservationRetirement } from "./settings-reservations"

const SNAPSHOT_LIST_LIMIT = 1000
const RECONCILIATION_USAGE_LIMIT = 999

export type UsageAmounts = { costUSD: number; input: number; output: number }
export type UsageRow = UsageAmounts & {
  sourced?: boolean
  legacyOpening?: UsageAmounts
  cutoverID?: string
  updatedAt?: number
  reserved?: boolean
  reservationID?: string
  date?: string
  conversationID?: string
}
export type UsageSource = UsageAmounts & {
  date: string
  updatedAt?: number
  cutoverID?: string
  seq?: number
  assistantMessageID?: string
  sourceKind?: "native" | "operator_observed"
  operatorReceiptID?: string
  /** Hold amount observed when this source settled, for overshoot visibility. */
  reservedUSD?: number
  priceVersion?: string
}
export type OperatorCoverage = {
  receiptID: string
  conversationID: string
  sessionID: string
  assistantMessageID: string
  date: string
  costUSD: number
  input: number
  output: number
  linkedSourceID?: string
}
export type UsageOpeningBalance = UsageAmounts & { date: string }
export type UsageCutoverReceipt = {
  cutoverID: string
  sessionID: string
  throughSeq: number
  expectedSnapshotID: string
  openingBalances: UsageOpeningBalance[]
  createdAt: number
  historicalUsageUnreconciled: true
}
export type UsageCutoverRow = UsageAmounts & {
  date: string
  sourced?: boolean
  legacyOpening?: UsageAmounts
  cutoverID?: string
  updatedAt?: number
}
export type UsageCutoverBlocker = { date: string; invalidFields: string[] }
export type UsageCutoverHold = {
  key: string
  kind: "reservation" | "legacy-reservation"
  conversationID: string | null
  reservationID: string | null
  date: string | null
  costUSD: number | null
  reserved?: boolean
  updatedAt: number | null
  invalidFields?: string[]
}
export type UsageCutoverSnapshot = {
  conversationID: string
  rows: UsageCutoverRow[]
  legacyRows: UsageCutoverRow[]
  blockers: UsageCutoverBlocker[]
  holds: UsageCutoverHold[]
  receipt?: UsageCutoverReceipt
  retirement?: ReservationRetirement
  snapshotID: string
}
export type UsageHoldRecord = {
  conversationID?: unknown
  reservationID?: unknown
  date?: unknown
  costUSD?: unknown
  updatedAt?: unknown
}

export class UsageLedgerInventoryUnavailable extends Error {
  constructor(reason: "limit" | "incomplete" = "limit") {
    super(reason === "limit" ? "usage accounting inventory exceeds the supported list limit"
      : "usage accounting inventory could not be read completely")
    this.name = "UsageLedgerInventoryUnavailable"
  }
}

export function usageLedgerInventoryError(error: unknown): Response {
  if (!(error instanceof UsageLedgerInventoryUnavailable)) throw error
  return Response.json({ error: error.message, code: "USAGE_LEDGER_UNAVAILABLE" }, { status: 503 })
}

function boundedID(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256
}

function validAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

export function validUsageDate(value: unknown, now = Date.now()): value is string {
  if (!isStoredUsageDate(value)) return false
  const today = new Date(now).toISOString().slice(0, 10)
  const cutoff = new Date(now - SETTINGS_USAGE_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10)
  return value <= today && value >= cutoff
}

export function highWaterUsage(current: Partial<UsageAmounts> | undefined, next: UsageAmounts): UsageAmounts {
  return {
    costUSD: Math.max(current?.costUSD ?? 0, next.costUSD),
    input: Math.max(current?.input ?? 0, next.input),
    output: Math.max(current?.output ?? 0, next.output),
  }
}

export function usageCutoverReceiptKey(conversationID: string): string {
  return `usage-cutover:${conversationID}`
}

export function usageActualKey(key: string): { date: string; conversationID: string } | undefined {
  const match = /^usage:(\d{4}-\d{2}-\d{2}):(.*)$/.exec(key)
  const date = match?.[1]
  const conversationID = match?.[2]
  if (!isStoredUsageDate(date) || conversationID === undefined) return undefined
  return { date, conversationID }
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return [...digest].map((byte) => (byte ?? 0).toString(16).padStart(2, "0")).join("")
}

export function canonicalSnapshotValue(value: unknown): unknown {
  if (typeof value === "number" && !Number.isFinite(value)) return { number: String(value) }
  if (typeof value === "bigint") return { bigint: value.toString() }
  return value
}

/** Bounded, read-only usage/cutover snapshot. Caller controls transaction scope. */
export async function readUsageCutoverSnapshot(
  transaction: SettingsReservationTransaction,
  conversationID: string,
  reservationID?: string,
  now = Date.now(),
): Promise<UsageCutoverSnapshot> {
  const cutoffDate = new Date(now - SETTINGS_USAGE_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10)
  const { rows, holds, receipt, retirement } = await snapshotUsage(transaction, conversationID, cutoffDate, reservationID)
  const blockers = rows.flatMap(row => row.sourced === true ? [] : invalidAmounts(row))
  const legacyRows = rows.filter(row => row.sourced !== true && positiveUsage(row))
  const canonicalRows = rows.map(row => [
    row.date, canonicalSnapshotValue(row.costUSD), canonicalSnapshotValue(row.input), canonicalSnapshotValue(row.output),
    row.sourced === true, row.legacyOpening ?? null, row.cutoverID ?? null, row.updatedAt ?? null,
  ])
  const canonicalHolds = holds.map(hold => {
    const fields: unknown[] = [hold.key, hold.kind, hold.conversationID, hold.reservationID, hold.date,
      hold.costUSD, hold.reserved ?? null, hold.updatedAt]
    return hold.invalidFields ? [...fields, hold.invalidFields] : fields
  })
  const canonicalReceipt = receipt ? [receipt.cutoverID, receipt.sessionID, receipt.throughSeq,
    receipt.expectedSnapshotID, receipt.openingBalances, receipt.createdAt, receipt.historicalUsageUnreconciled] : null
  const canonical: unknown[] = [canonicalRows, canonicalHolds, canonicalReceipt]
  if (reservationID !== undefined) canonical.push([reservationID, retirement ? [
    retirement.conversationID, retirement.reservationID, retirement.date ?? null,
    retirement.reason, retirement.retiredAt, retirement.released,
  ] : null])
  return {
    conversationID, rows, legacyRows, blockers, holds,
    ...(receipt ? { receipt } : {}),
    ...(reservationID !== undefined ? { retirement } : {}),
    snapshotID: await sha256Hex(JSON.stringify(canonical)),
  }
}

async function snapshotRecord<T>(transaction: SettingsReservationTransaction, key: string): Promise<T | undefined> {
  let value: T | undefined
  try { value = await transaction.get<T>(key) }
  catch { throw new UsageLedgerInventoryUnavailable("incomplete") }
  if (value !== undefined && !record(value)) throw new UsageLedgerInventoryUnavailable("incomplete")
  return value
}

type SnapshotUsage = Pick<UsageCutoverSnapshot, "rows" | "holds">

async function snapshotUsage(
  transaction: SettingsReservationTransaction,
  conversationID: string,
  cutoffDate: string,
  reservationID?: string,
) {
  const snapshot: SnapshotUsage = { rows: [], holds: [] }
  try {
    for await (const page of settingsInventoryPages<UsageRow>(transaction, "usage:")) {
      for (const [key, value] of page) {
        collectSnapshotEntry(snapshot, { key, value, conversationID, cutoffDate })
      }
    }
  } catch (error) {
    if (error instanceof SettingsInventoryUnavailable) throw new UsageLedgerInventoryUnavailable("incomplete")
    throw error
  }
  // Direct lookups share the transaction and consume no usage: inventory slots.
  const [hold, receipt, retirement] = await Promise.all([
    snapshotRecord<UsageHoldRecord>(transaction, `reservation:${conversationID}`),
    snapshotRecord<UsageCutoverReceipt>(transaction, usageCutoverReceiptKey(conversationID)),
    reservationID
      ? snapshotRecord<ReservationRetirement>(transaction, reservationRetirementKey(conversationID, reservationID))
      : Promise.resolve(undefined),
  ])
  if (hold) snapshot.holds.push(newReservationHold(hold, conversationID))
  snapshot.rows.sort((a, b) => a.date.localeCompare(b.date))
  snapshot.holds.sort((a, b) => a.key.localeCompare(b.key))
  return { ...snapshot, receipt, retirement }
}

function collectSnapshotEntry(snapshot: SnapshotUsage, input: {
  key: string; value: UsageRow; conversationID: string; cutoffDate: string
}) {
  const { key, value, conversationID, cutoffDate } = input
  const legacyOwner = legacyUsageReservationOwner(key)
  const actual = usageActualKey(key)
  if ((legacyOwner ?? actual?.conversationID) !== conversationID) return
  if (!record(value)) throw new UsageLedgerInventoryUnavailable("incomplete")
  if (legacyOwner !== undefined || value.reserved === true) {
    requireSnapshotSpace(snapshot)
    snapshot.holds.push(legacyReservationHold({
      key, value, conversationID, actualReserved: legacyOwner === undefined, actualDate: actual?.date,
    }))
  } else if (actual && actual.date >= cutoffDate) {
    requireSnapshotSpace(snapshot)
    snapshot.rows.push(makeUsageSnapshotRow(actual.date, value))
  }
}

function requireSnapshotSpace({ rows, holds }: SnapshotUsage) {
  if (rows.length + holds.length >= RECONCILIATION_USAGE_LIMIT) throw new UsageLedgerInventoryUnavailable()
}

function makeUsageSnapshotRow(date: string, row: UsageRow): UsageCutoverRow {
  return {
    date,
    costUSD: row.costUSD === undefined ? 0 : row.costUSD,
    input: row.input === undefined ? 0 : row.input,
    output: row.output === undefined ? 0 : row.output,
    ...(row.sourced === true ? { sourced: true } : {}),
    ...(row.legacyOpening ? { legacyOpening: row.legacyOpening } : {}),
    ...(row.cutoverID ? { cutoverID: row.cutoverID } : {}),
    ...(typeof row.updatedAt === "number" ? { updatedAt: row.updatedAt } : {}),
  }
}

async function boundedList<T>(transaction: SettingsReservationTransaction, prefix: string): Promise<Map<string, T>> {
  let entries: Map<string, T>
  try { entries = await transaction.list<T>({ prefix, limit: SNAPSHOT_LIST_LIMIT }) }
  catch (error) {
    if (error instanceof Error && /list cap exceeded/i.test(error.message)) throw new UsageLedgerInventoryUnavailable()
    throw error
  }
  if (entries.size >= SNAPSHOT_LIST_LIMIT) throw new UsageLedgerInventoryUnavailable()
  return entries
}

function invalidAmounts(row: UsageCutoverRow): UsageCutoverBlocker[] {
  const invalidFields = (["costUSD", "input", "output"] as const).filter(field => !validAmount(row[field]))
  return invalidFields.length ? [{ date: row.date, invalidFields }] : []
}

function positiveUsage(row: UsageCutoverRow): boolean {
  return [row.costUSD, row.input, row.output].some(amount => typeof amount === "number" && Number.isFinite(amount) && amount > 0)
}

function newReservationHold(newHold: UsageHoldRecord, conversationID: string): UsageCutoverHold {
  const invalidFields = invalidReservationHoldFields(newHold, conversationID)
  return {
    key: `reservation:${conversationID}`, kind: "reservation",
    conversationID: typeof newHold.conversationID === "string" ? newHold.conversationID : null,
    reservationID: typeof newHold.reservationID === "string" ? newHold.reservationID : null,
    date: isStoredUsageDate(newHold.date) ? newHold.date : null,
    costUSD: validAmount(newHold.costUSD) ? newHold.costUSD : null,
    updatedAt: typeof newHold.updatedAt === "number" && Number.isFinite(newHold.updatedAt) ? newHold.updatedAt : null,
    ...(invalidFields.length ? { invalidFields } : {}),
  }
}

function invalidReservationHoldFields(newHold: UsageHoldRecord, conversationID: string): string[] {
  return [
    ...(newHold.conversationID !== conversationID ? ["conversationID"] : []),
    ...(!boundedID(newHold.reservationID) ? ["reservationID"] : []),
    ...(!isStoredUsageDate(newHold.date) ? ["date"] : []),
    ...(!validAmount(newHold.costUSD) ? ["costUSD"] : []),
  ]
}

function legacyReservationHold(input: {
  key: string; value: UsageRow; conversationID: string; actualReserved: boolean; actualDate?: string
}): UsageCutoverHold {
  const { key, value, conversationID, actualReserved, actualDate } = input
  const legacyDate = legacyHoldDate(key, value, actualReserved, actualDate)
  const invalidFields = legacyHoldInvalidFields(value, legacyDate)
  return {
    key, kind: "legacy-reservation", conversationID,
    reservationID: holdReservationID(value),
    date: legacyDate,
    costUSD: holdCost(value),
    reserved: value?.reserved === true,
    updatedAt: holdUpdatedAt(value),
    ...(invalidFields.length ? { invalidFields } : {}),
  }
}

function legacyHoldDate(key: string, value: UsageRow, actualReserved: boolean, actualDate?: string): string | null {
  if (isStoredUsageDate(value?.date)) return value.date
  const matchDate = /^usage:(\d{4}-\d{2}-\d{2}):reserve:/.exec(key)?.[1]
  if (isStoredUsageDate(matchDate)) return matchDate
  return actualReserved ? actualDate ?? null : null
}

function legacyHoldInvalidFields(value: UsageRow, date: string | null): string[] {
  return [...(date === null ? ["date"] : []), ...(!validAmount(value?.costUSD) ? ["costUSD"] : [])]
}

function holdReservationID(value: UsageRow): string | null {
  return typeof value?.reservationID === "string" ? value.reservationID : null
}

function holdCost(value: UsageRow): number | null {
  return validAmount(value?.costUSD) ? value.costUSD : null
}

function holdUpdatedAt(value: UsageRow): number | null {
  return typeof value?.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : null
}

/** Portable POST /usage and GET /usage/cutover routes used by both Settings hosts. */
export async function handleSettingsUsageRequest(
  request: Request,
  storage: SettingsReservationStorage,
): Promise<Response | undefined> {
  const url = new URL(request.url)
  if (url.pathname === "/usage" && request.method === "POST") return postUsage(request, storage)
  if (url.pathname === "/usage/cutover" && request.method === "GET") return getUsageCutover(url, storage)
  if (url.pathname === "/usage/exposure" && request.method === "GET") return getUsageExposure(storage)
  return undefined
}

export async function handleSettingsAccountingRequest(
  request: Request,
  storage: SettingsReservationStorage,
  defaults: SettingsDefaults,
): Promise<Response | undefined> {
  const reservation = await handleSettingsReservationRequest(request, storage, defaults)
  return reservation ?? handleSettingsUsageRequest(request, storage)
}

async function postUsage(request: Request, storage: SettingsReservationStorage): Promise<Response> {
  let value: unknown
  try { value = await request.json() } catch { return Response.json({ error: "valid JSON is required" }, { status: 400 }) }
  const body = record(value) ? value : undefined
  if (!body) return Response.json({ error: "usage report must be a JSON object" }, { status: 400 })
  const { conversationID, sessionID, sourceID, date, costUSD, input, output, assistantMessageID } = body
  if (!boundedID(conversationID) || !validUsageDate(date)) {
    return Response.json({ error: "conversationID and a retained UTC date are required" }, { status: 400 })
  }
  if (sessionID === undefined && sourceID === undefined) return postLegacyUsage(storage, conversationID, date, body)
  return postSourcedUsage(storage, {
    conversationID, sessionID, sourceID, date, costUSD, input, output, assistantMessageID, body,
  })
}

async function postLegacyUsage(
  storage: SettingsReservationStorage,
  conversationID: string,
  date: string,
  body: Record<string, unknown>,
): Promise<Response> {
  const totals = { costUSD: body.costUSD === undefined ? 0 : body.costUSD,
    input: body.input === undefined ? 0 : body.input, output: body.output === undefined ? 0 : body.output }
  if (![totals.costUSD, totals.input, totals.output].every(validAmount)) {
    return Response.json({ error: "costUSD, input, and output must be finite nonnegative numbers" }, { status: 400 })
  }
  const result = await storage.transaction(async transaction => {
    const receipt = await transaction.get<UsageCutoverReceipt>(usageCutoverReceiptKey(conversationID))
    if (receipt) return { conflict: "cutover" as const }
    const key = `usage:${date}:${conversationID}`
    const current = await transaction.get<UsageRow>(key)
    if (current?.sourced === true) return { conflict: "sourced" as const }
    const next = highWaterUsage(current, totals as UsageAmounts)
    await transaction.put(key, { ...next, updatedAt: Date.now() })
    return { row: next }
  })
  if ("conflict" in result) {
    const error = result.conflict === "cutover" ? "legacy usage writes are blocked after cutover"
      : "legacy usage cannot update a sourced ledger row"
    return Response.json({ error }, { status: 409 })
  }
  return Response.json({ ok: true, ...result.row })
}

type SourcedReportInput = {
  conversationID: string; sessionID: unknown; sourceID: unknown; date: string
  costUSD: unknown; input: unknown; output: unknown; assistantMessageID: unknown
  body: Record<string, unknown>
}

async function postSourcedUsage(storage: SettingsReservationStorage, report: SourcedReportInput): Promise<Response> {
  const { conversationID, sessionID, sourceID, date, costUSD, input, output, assistantMessageID, body } = report
  if (!boundedID(sessionID) || !boundedID(sourceID)) {
    return Response.json({ error: "sessionID and sourceID must be bounded nonempty strings" }, { status: 400 })
  }
  if (assistantMessageID !== undefined && !boundedID(assistantMessageID)) {
    return Response.json({ error: "assistantMessageID must be a bounded nonempty string" }, { status: 400 })
  }
  if (![costUSD, input, output].every(validAmount)) {
    return Response.json({ error: "costUSD, input, and output must be finite nonnegative numbers" }, { status: 400 })
  }
  const totals = { costUSD, input, output } as UsageAmounts
  try {
    const result = await storage.transaction(transaction => applySourcedUsage(transaction, {
      conversationID, sessionID, sourceID, date, totals, assistantMessageID, body,
    }))
    return sourcedUsageResponse(result)
  } catch (error) {
    if (error instanceof UsageLedgerInventoryUnavailable) {
      return Response.json({ error: error.message, code: "USAGE_LEDGER_UNAVAILABLE" }, { status: 503 })
    }
    throw error
  }
}

type SourcedInput = {
  conversationID: string; sessionID: string; sourceID: string; date: string; totals: UsageAmounts
  assistantMessageID: unknown; body: Record<string, unknown>
}
type SourcedResult = { row: UsageAmounts } | { covered: true } | { conflict: string }

async function applySourcedUsage(transaction: SettingsReservationTransaction, input: SourcedInput): Promise<SourcedResult> {
  const keys = sourcedKeys(input)
  const [previous, receipt, storedHold] = await Promise.all([
    transaction.get<UsageSource>(keys.sourceKey),
    transaction.get<UsageCutoverReceipt>(usageCutoverReceiptKey(input.conversationID)),
    transaction.get(`reservation:${input.conversationID}`),
  ])
  const reservation = holdEvidence(storedHold, input.sourceID)
  if (previous && previous.date !== input.date) return { conflict: "date" }
  const receiptResult = receiptOutcome(input, receipt)
  if (receiptResult) return receiptResult
  const messageID = input.assistantMessageID ?? previous?.assistantMessageID
  const coverage = await getCoverage(transaction, input, messageID)
  const coverageConflict = checkCoverage({ coverage, previous, date: input.date, sourceID: input.sourceID, messageID })
  if (coverageConflict) return { conflict: coverageConflict }
  const [overlapWarning, current] = await Promise.all([
    operatorOverlap(transaction, input, messageID),
    transaction.get<UsageRow>(keys.aggregateKey),
  ])
  const update = prepareSourcedUpdate({ input, keys, current, previous, receipt, coverage, messageID, overlapWarning, reservation })
  if ("conflict" in update) return update
  await persistSourcedUpdate(transaction, update)
  return { row: update.nextAggregate }
}

type SourcedKeys = { sourceKey: string; aggregateKey: string }
type SourcedUpdate = {
  input: SourcedInput; keys: SourcedKeys; nextAggregate: UsageAmounts
  source: UsageSource; coverage?: OperatorCoverage; messageID: unknown; overlapWarning: boolean
}
type SourceReservation = { reservedUSD: number; priceVersion?: string }

function holdEvidence(storedHold: unknown, sourceID: string): SourceReservation | undefined {
  const hold = parseStoredReservationHold(storedHold)
  if (!hold || hold.reservationID !== sourceID) return undefined
  return { reservedUSD: hold.costUSD, ...(hold.pricing ? { priceVersion: hold.pricing.priceVersion } : {}) }
}

function sourcedKeys(input: SourcedInput): SourcedKeys {
  return {
    sourceKey: `usage-source:${JSON.stringify([input.conversationID, input.sessionID, input.sourceID])}`,
    aggregateKey: `usage:${input.date}:${input.conversationID}`,
  }
}

function receiptOutcome(input: SourcedInput, receipt?: UsageCutoverReceipt): SourcedResult | undefined {
  if (!receipt) return undefined
  const seq = input.body.seq
  if (input.body.cutoverID !== receipt.cutoverID || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) {
    return { conflict: "epoch" }
  }
  if (input.sessionID === receipt.sessionID && seq <= receipt.throughSeq) return { covered: true }
  return undefined
}

function getCoverage(
  transaction: SettingsReservationTransaction,
  input: SourcedInput,
  messageID: unknown,
): Promise<OperatorCoverage | undefined> {
  if (typeof messageID !== "string") return Promise.resolve(undefined)
  return transaction.get<OperatorCoverage>(operatorCoverageKey(input.conversationID, input.sessionID, messageID))
}

async function operatorOverlap(
  transaction: SettingsReservationTransaction,
  input: SourcedInput,
  messageID: unknown,
): Promise<boolean> {
  return messageID === undefined && hasOperatorOverlap(transaction, input.conversationID, input.sessionID)
}

function prepareSourcedUpdate(input: {
  input: SourcedInput; keys: SourcedKeys; current?: UsageRow; previous?: UsageSource
  receipt?: UsageCutoverReceipt; coverage?: OperatorCoverage; messageID: unknown; overlapWarning: boolean
  reservation?: SourceReservation
}): SourcedUpdate | { conflict: string } {
  const { input: sourceInput, keys, current, previous, receipt, coverage, messageID, overlapWarning, reservation } = input
  const conflict = sourcedUpdateConflict(current, previous, coverage)
  if (conflict) return { conflict }
  const nextSource = highWaterUsage(previous, usageAfterCoverage(sourceInput.totals, coverage))
  const nextAggregate = aggregateUsage(current, nextSource, previous)
  if (!validTotals(nextAggregate)) return { conflict: "overflow" }
  const evidence = reservation ?? previousEvidence(previous)
  const source = makeUsageSource({ sourceInput, nextSource, coverage, messageID, receipt, evidence })
  return { input: sourceInput, keys, nextAggregate, source, coverage, messageID, overlapWarning }
}

function previousEvidence(previous: UsageSource | undefined): SourceReservation | undefined {
  if (!previous || typeof previous.reservedUSD !== "number") return undefined
  return { reservedUSD: previous.reservedUSD, ...(previous.priceVersion ? { priceVersion: previous.priceVersion } : {}) }
}

function sourcedUpdateConflict(
  current: UsageRow | undefined,
  previous: UsageSource | undefined,
  coverage: OperatorCoverage | undefined,
): string | undefined {
  if (!previous && current?.sourced !== true && positiveUsageAmounts(current)) return "legacy"
  if (coverage && previous && previous.assistantMessageID === undefined) return "coverage-identity"
  return undefined
}

function makeUsageSource(input: {
  sourceInput: SourcedInput; nextSource: UsageAmounts; coverage?: OperatorCoverage
  messageID: unknown; receipt?: UsageCutoverReceipt; evidence?: SourceReservation
}): UsageSource {
  const { sourceInput, nextSource, coverage, messageID, receipt, evidence } = input
  return {
    date: sourceInput.date, ...nextSource, sourceKind: "native",
    ...(typeof messageID === "string" ? { assistantMessageID: messageID } : {}),
    ...(coverage ? { operatorReceiptID: coverage.receiptID } : {}),
    ...(receipt ? { cutoverID: receipt.cutoverID, seq: sourceInput.body.seq as number } : {}),
    ...(evidence ? { reservedUSD: evidence.reservedUSD } : {}),
    ...(evidence?.priceVersion ? { priceVersion: evidence.priceVersion } : {}),
    updatedAt: Date.now(),
  }
}

async function persistSourcedUpdate(transaction: SettingsReservationTransaction, update: SourcedUpdate): Promise<void> {
  const { input, keys, source, nextAggregate, coverage, messageID, overlapWarning } = update
  const writes: Promise<void>[] = [
    transaction.put(keys.sourceKey, source),
    transaction.put(keys.aggregateKey, { ...nextAggregate, sourced: true, updatedAt: Date.now() }),
  ]
  if (coverage && typeof messageID === "string") {
    writes.push(transaction.put(operatorCoverageKey(input.conversationID, input.sessionID, messageID), {
      ...coverage, linkedSourceID: input.sourceID,
    }))
  }
  if (overlapWarning) writes.push(transaction.put(operatorOverlapWarningKey(input.conversationID, input.sessionID), true))
  await Promise.all(writes)
}

function checkCoverage(input: {
  coverage: OperatorCoverage | undefined; previous: UsageSource | undefined
  date: string; sourceID: string; messageID: unknown
}): string | undefined {
  const { coverage, previous, date, sourceID, messageID } = input
  if (!coverage) return undefined
  if (coverage.date !== date) return "coverage-date"
  if (coverage.linkedSourceID && coverage.linkedSourceID !== sourceID) return "coverage-source"
  if (previous && previous.assistantMessageID !== messageID) return "coverage-identity"
  return undefined
}

async function hasOperatorOverlap(
  transaction: SettingsReservationTransaction,
  conversationID: string,
  sessionID: string,
): Promise<boolean> {
  const coverageEntries = await boundedList<OperatorCoverage>(transaction, "operator-reconciliation:coverage:")
  return [...coverageEntries.values()].some(entry => entry.conversationID === conversationID && entry.sessionID === sessionID)
}

function usageAfterCoverage(totals: UsageAmounts, coverage?: OperatorCoverage): UsageAmounts {
  if (!coverage) return totals
  return {
    costUSD: Math.max(0, totals.costUSD - coverage.costUSD),
    input: Math.max(0, totals.input - coverage.input),
    output: Math.max(0, totals.output - coverage.output),
  }
}

function aggregateUsage(current: UsageRow | undefined, next: UsageAmounts, previous: UsageSource | undefined): UsageRow {
  return {
    ...current,
    costUSD: aggregateAmount(current?.costUSD, next.costUSD, previous?.costUSD),
    input: aggregateAmount(current?.input, next.input, previous?.input),
    output: aggregateAmount(current?.output, next.output, previous?.output),
  }
}

function aggregateAmount(current: number | undefined, next: number, previous: number | undefined): number {
  return (current ?? 0) + next - (previous ?? 0)
}

function validTotals(value: UsageAmounts): boolean {
  return [value.costUSD, value.input, value.output].every(Number.isFinite)
}

function positiveUsageAmounts(value: Partial<UsageAmounts> | undefined): boolean {
  return (value?.costUSD ?? 0) > 0 || (value?.input ?? 0) > 0 || (value?.output ?? 0) > 0
}

function sourcedUsageResponse(result: SourcedResult): Response {
  if ("conflict" in result) {
    if (result.conflict === "overflow") return Response.json({ error: "usage aggregate exceeds finite numeric limits" }, { status: 400 })
    if (result.conflict === "epoch") return Response.json({ error: "usage report does not match the active cutover epoch" }, { status: 409 })
    if (result.conflict === "coverage-date") return Response.json({ error: "native usage date conflicts with operator evidence" }, { status: 409 })
    if (result.conflict === "coverage-source") return Response.json({ error: "assistant usage is already linked to a different native source" }, { status: 409 })
    if (result.conflict === "coverage-identity") return Response.json({ error: "native usage identity conflicts with operator evidence" }, { status: 409 })
    return Response.json({ error: result.conflict === "date" ? "sourceID was already recorded for a different date"
      : "sourced usage cannot be mixed with a nonzero legacy ledger row" }, { status: 409 })
  }
  if ("covered" in result) return Response.json({ ok: true, covered: true })
  return Response.json({ ok: true, ...result.row })
}

type UsageExposureResult =
  | { kind: "ok"; value: Record<string, unknown> }
  | { kind: "unavailable"; error: string }

function validExposureAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

interface HoldSummary {
  reservedUSD: number
  worstCaseReservedUSD: number
  total: number
  priced: number
  legacy: number
  versions: Set<string>
}

function addLegacyReserveRows(summary: HoldSummary, usage: Map<string, UsageRow>): boolean {
  for (const [key, row] of usage) {
    if (legacyUsageReservationOwner(key) === undefined) continue
    if (!validUsageLedgerEntry(row) || !validExposureAmount(row.costUSD)) return false
    const costUSD = row.costUSD
    summary.total++
    summary.legacy++
    summary.reservedUSD += costUSD
    summary.worstCaseReservedUSD += costUSD
  }
  return true
}

function summarizeHolds(holds: Map<string, unknown>, usage: Map<string, UsageRow>): HoldSummary | undefined {
  const summary: HoldSummary = {
    reservedUSD: 0, worstCaseReservedUSD: 0, total: 0, priced: 0, legacy: 0, versions: new Set(),
  }
  for (const raw of holds.values()) {
    const hold = parseStoredReservationHold(raw)
    if (!hold) return undefined
    summary.total++
    summary.reservedUSD += hold.costUSD
    summary.worstCaseReservedUSD += hold.pricing?.worstCaseUSD ?? hold.costUSD
    if (!hold.pricing) { summary.legacy++; continue }
    summary.priced++
    summary.versions.add(hold.pricing.priceVersion)
  }
  return addLegacyReserveRows(summary, usage) ? summary : undefined
}

function summarizeSources(
  sources: Map<string, UsageSource>,
  date: string,
  versions: Set<string>,
): { overshootUSD: number | null; overshootCount: number } | undefined {
  let overshootUSD = 0
  let overshootCount = 0
  let evidenceCount = 0
  for (const source of sources.values()) {
    if (source.date !== date || source.reservedUSD === undefined) continue
    if (!validExposureAmount(source.costUSD) || !validExposureAmount(source.reservedUSD)) return undefined
    evidenceCount++
    const over = Math.max(0, source.costUSD - source.reservedUSD)
    if (over > 0) { overshootUSD += over; overshootCount++ }
    if (source.priceVersion) versions.add(source.priceVersion)
  }
  return { overshootUSD: evidenceCount === 0 ? null : overshootUSD, overshootCount }
}

async function buildUsageExposure(transaction: SettingsReservationTransaction, date: string): Promise<UsageExposureResult> {
  const [holds, usage] = await Promise.all([
    boundedList<unknown>(transaction, "reservation:"),
    boundedList<UsageRow>(transaction, "usage:"),
  ])
  const summary = summarizeHolds(holds, usage)
  if (!summary) return { kind: "unavailable", error: "reservation hold or legacy usage is unreadable" }
  const sources = await boundedList<UsageSource>(transaction, "usage-source:")
  const overshoot = summarizeSources(sources, date, summary.versions)
  if (!overshoot) return { kind: "unavailable", error: "usage source is unreadable" }
  return {
    kind: "ok",
    value: {
      date, reservedUSD: summary.reservedUSD, worstCaseReservedUSD: summary.worstCaseReservedUSD,
      overshootUSD: overshoot.overshootUSD, overshootCount: overshoot.overshootCount,
      holds: { total: summary.total, priced: summary.priced, legacy: summary.legacy },
      priceVersions: [...summary.versions].sort().slice(0, 64),
    },
  }
}

async function getUsageExposure(storage: SettingsReservationStorage): Promise<Response> {
  try {
    const date = new Date().toISOString().slice(0, 10)
    const result = await storage.transaction(transaction => buildUsageExposure(transaction, date))
    if (result.kind === "unavailable") {
      return Response.json({ ok: false, code: "exposure_unavailable", error: result.error }, { status: 503 })
    }
    return Response.json(result.value)
  } catch (error) {
    if (error instanceof UsageLedgerInventoryUnavailable) {
      return Response.json({ ok: false, code: "exposure_unavailable", error: error.message }, { status: 503 })
    }
    throw error
  }
}

async function getUsageCutover(url: URL, storage: SettingsReservationStorage): Promise<Response> {
  const conversationID = url.searchParams.get("conversationID")
  const reservationID = url.searchParams.get("reservationID")
  if (!boundedID(conversationID)) return Response.json({ error: "bounded conversationID is required" }, { status: 400 })
  if (reservationID !== null && !boundedID(reservationID)) {
    return Response.json({ error: "reservationID must be a bounded nonempty string" }, { status: 400 })
  }
  try {
    const snapshot = await storage.transaction(transaction => readUsageCutoverSnapshot(transaction, conversationID, reservationID ?? undefined))
    return Response.json(snapshot)
  } catch (error) {
    return usageLedgerInventoryError(error)
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
