import type { KeyValueStorage } from "./state"
import { workBackend as backend } from "./blood/api-work"
import { defaultSettings, normalizeSettings, type HarnessSettings, type SettingsDefaults } from "./settings"
import { settingsInventoryPages, SettingsInventoryUnavailable, type SettingsInventoryReader } from "./settings-inventory-pages"
import { holdPricingCoversCost, parseHoldPricing, sameHoldPricing, validHoldPricing, type HoldPricing } from "./spend-catalog"

/** Storage operations available to the portable settings reservation policy. */
export interface SettingsReservationTransaction extends SettingsInventoryReader {
  get<T = unknown>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
}

export interface SettingsReservationStorage {
  transaction<T>(callback: (transaction: SettingsReservationTransaction) => Promise<T>): Promise<T>
}

export const SETTINGS_USAGE_RETENTION_DAYS = 30

export interface ReservationRetirement {
  conversationID: string
  reservationID: string
  date?: string
  reason: "released" | "cancelled_before_dispatch"
  retiredAt: number
  released: boolean
  operatorReceiptID?: string
}

export type ReserveUsageHoldResult =
  | { kind: "granted"; reservationID: string; date: string; priceVersion?: string }
  | { kind: "invalid_pricing" }
  | { kind: "retired"; retirement: ReservationRetirement }
  | { kind: "owner_conflict" }
  | { kind: "amount_conflict" }
  | { kind: "legacy_owner" }
  | { kind: "legacy_usage" }
  | { kind: "unavailable" }
  | { kind: "denied"; spentUSD: number; reservedUSD: number; budgetUSD: number }

export type ReleaseUsageHoldResult =
  | { kind: "released"; released: boolean; retirement: ReservationRetirement }
  | { kind: "owner_conflict" }
  | { kind: "unavailable" }

export type UsageEntry = {
  costUSD?: number
  reserved?: boolean
  input?: number
  output?: number
  sourced?: boolean
}

export function reservationRetirementKey(conversationID: string, reservationID: string): string {
  return backend.settingsReservationRetirementKey({ conversationID, reservationID })
}

export function isStoredUsageDate(value: unknown): value is string {
  return backend.settingsIsStoredUsageDate(value)
}

export function legacyUsageReservationOwner(key: string): string | undefined {
  return backend.settingsLegacyUsageOwner(key) ?? undefined
}

export function positiveUsageAmount(value: unknown): number {
  return backend.settingsPositiveUsageAmount(value)
}

export function usageHasPositiveAmounts(value: UsageEntry | undefined): boolean {
  return backend.settingsUsageHasPositiveAmounts(value ?? null)
}

function validOptionalAmount(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0)
}

export function validUsageLedgerEntry(value: unknown): value is UsageEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const entry = value as UsageEntry
  return [entry.costUSD, entry.input, entry.output].every(validOptionalAmount) &&
    (entry.reserved === undefined || typeof entry.reserved === "boolean") &&
    (entry.sourced === undefined || typeof entry.sourced === "boolean")
}

export interface StoredReservationHold {
  conversationID: string
  reservationID: string
  date: string
  costUSD: number
  pricing?: HoldPricing
}

function validHold(value: unknown): value is StoredReservationHold {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const hold = value as Record<string, unknown>
  const costUSD = finiteNonnegativeNumber(hold.costUSD)
  if (nonemptyString(hold.conversationID) === undefined || nonemptyString(hold.reservationID) === undefined ||
    !isStoredUsageDate(hold.date) || costUSD === undefined) return false
  if (hold.pricing === undefined) return true
  return validHoldPricing(hold.pricing) && holdPricingCoversCost(hold.pricing, costUSD)
}

export function parseStoredReservationHold(value: unknown): StoredReservationHold | undefined {
  return validHold(value) ? value : undefined
}

type ReserveHoldInput = {
  conversationID: string; reservationID: string; costUSD: number; budgetUSD: number; pricing?: HoldPricing; now?: number
}

async function priorOrInvalidPricing(
  transaction: SettingsReservationTransaction,
  input: ReserveHoldInput,
  pricing?: HoldPricing,
): Promise<ReserveUsageHoldResult | undefined> {
  const prior = await priorReservation(transaction, { ...input, pricing })
  if (prior) return prior
  return pricing && !holdPricingCoversCost(pricing, input.costUSD) ? { kind: "invalid_pricing" } : undefined
}

/** Run inside the storage transaction that serializes settings and usage writes. */
export async function reserveUsageHold(
  transaction: SettingsReservationTransaction,
  input: ReserveHoldInput,
): Promise<ReserveUsageHoldResult> {
  const now = input.now ?? Date.now()
  const date = new Date(now).toISOString().slice(0, 10)
  const pricing = input.pricing === undefined ? undefined : parseHoldPricing(input.pricing)
  if (input.pricing !== undefined && !pricing) return { kind: "invalid_pricing" }
  const prior = await priorOrInvalidPricing(transaction, input, pricing)
  if (prior) return prior
  const totals = await reservationTotals(transaction, input.conversationID, date, now)
  if (totals.kind !== "totals") return totals
  const denial = budgetDenial(totals.actualUSD, totals.reservedUSD, input.costUSD, input.budgetUSD)
  if (denial) return denial
  await transaction.put(`reservation:${input.conversationID}`, {
    conversationID: input.conversationID, reservationID: input.reservationID, date, costUSD: input.costUSD,
    ...(pricing ? { pricing } : {}),
  })
  return { kind: "granted", reservationID: input.reservationID, date, ...(pricing ? { priceVersion: pricing.priceVersion } : {}) }
}

type ExistingPriorInput = { conversationID: string; reservationID: string; costUSD: number; pricing?: HoldPricing }

function grantedPrior(existing: StoredReservationHold, input: ExistingPriorInput, priceVersion: string | undefined): ReserveUsageHoldResult {
  return {
    kind: "granted", reservationID: input.reservationID, date: existing.date,
    ...(priceVersion ? { priceVersion } : {}),
  }
}

// A hold written before pricing metadata existed can be adopted on replay. If the
// legacy exact cost already covers the rounded bound, persist the pinned metadata;
// an unrounded pre-upgrade cost may stay legacy only while it covers the exact bound.
async function legacyHoldPrior(
  transaction: SettingsReservationTransaction,
  existing: StoredReservationHold,
  input: ExistingPriorInput,
): Promise<ReserveUsageHoldResult> {
  const pricing = input.pricing
  if (pricing === undefined) return grantedPrior(existing, input, undefined)
  if (holdPricingCoversCost(pricing, input.costUSD)) {
    await transaction.put(`reservation:${existing.conversationID}`, {
      conversationID: existing.conversationID, reservationID: existing.reservationID, date: existing.date,
      costUSD: existing.costUSD, pricing,
    })
    return grantedPrior(existing, input, pricing.priceVersion)
  }
  if (input.costUSD >= pricing.worstCaseUSD) return grantedPrior(existing, input, undefined)
  return { kind: "amount_conflict" }
}

async function existingPrior(
  transaction: SettingsReservationTransaction,
  existing: unknown,
  input: ExistingPriorInput,
): Promise<ReserveUsageHoldResult | undefined> {
  if (existing === undefined) return undefined
  if (!validHold(existing)) return { kind: "unavailable" }
  const prior = backend.settingsReservePrior<ReserveUsageHoldResult | { kind: "continue" }>({
    input, retirement: null, existingHold: existing,
  })
  if (prior.kind === "continue") return { kind: "unavailable" }
  if (prior.kind !== "granted") return prior
  if (existing.pricing === undefined) return legacyHoldPrior(transaction, existing, input)
  if (!sameHoldPricing(existing.pricing, input.pricing)) return { kind: "amount_conflict" }
  return grantedPrior(existing, input, existing.pricing.priceVersion)
}

async function priorReservation(
  transaction: SettingsReservationTransaction,
  input: ExistingPriorInput,
): Promise<ReserveUsageHoldResult | undefined> {
  const retired = await transaction.get<ReservationRetirement>(reservationRetirementKey(input.conversationID, input.reservationID))
  if (retired) return backend.settingsReservePrior<ReserveUsageHoldResult>({ input, retirement: retired, existingHold: null })
  return existingPrior(transaction, await transaction.get<StoredReservationHold>(`reservation:${input.conversationID}`), input)
}

type ReservationTotals = { kind: "totals"; actualUSD: number; reservedUSD: number }
type TotalsResult = ReservationTotals | Exclude<ReserveUsageHoldResult, { kind: "granted" | "retired" | "owner_conflict" | "amount_conflict" | "denied" | "invalid_pricing" }>

// Neumaier summation for validated nonnegative charges. Keep the correction
// across page boundaries, including the transition from legacy to modern holds.
class UsageSum {
  private sum = 0
  private correction = 0

  add(amount: number) {
    const next = this.sum + amount
    if (!Number.isFinite(next)) throw new SettingsInventoryUnavailable()
    this.correction += this.sum >= amount ? (this.sum - next) + amount : (amount - next) + this.sum
    this.sum = next
  }

  get value() {
    return this.sum + this.correction
  }
}

export async function reservationTotals(
  transaction: SettingsReservationTransaction,
  conversationID: string,
  date: string,
  now: number,
): Promise<TotalsResult> {
  const totals = { actual: new UsageSum(), reserved: new UsageSum() }
  const cutoff = new Date(now - SETTINGS_USAGE_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10)
  try {
    for await (const rows of settingsInventoryPages<UsageEntry>(transaction, "usage:")) {
      const failure = collectUsagePage(rows, { totals, conversationID, date, cutoff })
      if (failure) return failure
    }
    const failure = await collectReservationHolds(transaction, totals.reserved)
    if (failure) return failure
    const actualUSD = totals.actual.value
    const reservedUSD = totals.reserved.value
    if (!Number.isFinite(actualUSD + reservedUSD)) return { kind: "unavailable" }
    return { kind: "totals", actualUSD, reservedUSD }
  } catch (error) {
    if (error instanceof SettingsInventoryUnavailable) return { kind: "unavailable" }
    throw error
  }
}

type UsageRowInput = {
  totals: { actual: UsageSum; reserved: UsageSum }
  key: string
  entry: UsageEntry
  conversationID: string
  date: string
  cutoff: string
}
type UsageRowFailure = { kind: "unavailable" | "legacy_owner" | "legacy_usage" }

function collectUsagePage(rows: Map<string, UsageEntry>, context: Omit<UsageRowInput, "key" | "entry">) {
  for (const [key, entry] of rows) {
    const failure = collectUsageRow({ ...context, key, entry })
    if (failure) return failure
  }
  return undefined
}

function collectUsageRow(input: UsageRowInput): UsageRowFailure | undefined {
  if (!validUsageLedgerEntry(input.entry)) return { kind: "unavailable" }
  const legacy = collectLegacyUsage(input)
  if (legacy === true) return undefined
  if (legacy) return legacy
  return collectActualUsage(input)
}

function collectLegacyUsage(input: UsageRowInput): true | UsageRowFailure | undefined {
  const owner = legacyUsageReservationOwner(input.key)
  if (owner === input.conversationID) return { kind: "legacy_owner" }
  if (owner === undefined) return undefined
  input.totals.reserved.add(positiveUsageAmount(input.entry.costUSD))
  return true
}

function collectActualUsage(input: UsageRowInput): UsageRowFailure | undefined {
  if (isRetainedLegacyUsage(input)) return { kind: "legacy_usage" }
  addCurrentSpend(input)
  return undefined
}

function isRetainedLegacyUsage(input: UsageRowInput): boolean {
  const actual = /^usage:(\d{4}-\d{2}-\d{2}):(.*)$/.exec(input.key)
  return Boolean(actual && actual[2] === input.conversationID && isStoredUsageDate(actual[1]) && actual[1] >= input.cutoff &&
    input.entry.reserved !== true && input.entry.sourced !== true && usageHasPositiveAmounts(input.entry))
}

function addCurrentSpend(input: UsageRowInput): void {
  if (input.key.startsWith(`usage:${input.date}:`) && input.entry.reserved !== true) {
    if (typeof input.entry.costUSD === "number") input.totals.actual.add(input.entry.costUSD)
  }
}

async function collectReservationHolds(transaction: SettingsReservationTransaction, reserved: UsageSum): Promise<{ kind: "unavailable" } | undefined> {
  for await (const holds of settingsInventoryPages(transaction, "reservation:")) {
    for (const entry of holds.values()) {
      if (!validHold(entry)) return { kind: "unavailable" }
      reserved.add(entry.costUSD)
    }
  }
  return undefined
}

function budgetDenial(actualUSD: number, reservedUSD: number, costUSD: number, budgetUSD: number): ReserveUsageHoldResult | undefined {
  const admittedUSD = actualUSD + reservedUSD + costUSD
  if (!Number.isFinite(admittedUSD)) return { kind: "unavailable" }
  const toleranceUSD = Number.EPSILON * Math.max(Math.abs(admittedUSD), Math.abs(budgetUSD)) * 2
  return budgetUSD > 0 && admittedUSD - budgetUSD > toleranceUSD
    ? { kind: "denied", spentUSD: actualUSD, reservedUSD, budgetUSD }
    : undefined
}

function priorRelease(input: ReleaseUsageInput, retirement: ReservationRetirement): ReleaseUsageHoldResult {
  const result = backend.settingsReleaseDecision<ReleaseUsageHoldResult>({ input, retirement, hold: null })
  // A retry must identify the original dated hold even after retirement.
  if (result.kind === "released" && retirement.date !== undefined && retirement.date !== input.date) return { kind: "owner_conflict" }
  return result
}

/** Run inside the storage transaction that serializes release with reservation. */
export async function releaseUsageHold(
  transaction: SettingsReservationTransaction,
  input: { conversationID: string; reservationID: string; date: string; now?: number },
): Promise<ReleaseUsageHoldResult> {
  const { conversationID, reservationID, date } = input
  const key = `reservation:${conversationID}`
  const retiredKey = reservationRetirementKey(conversationID, reservationID)
  const retirement = await transaction.get<ReservationRetirement>(retiredKey)
  if (retirement) return priorRelease(input, retirement)
  const hold = await transaction.get<{ conversationID?: unknown; reservationID?: unknown; date?: unknown }>(key)
  if (hold && !validHold(hold)) return { kind: "unavailable" }
  const now = input.now ?? Date.now()
  const result = backend.settingsReleaseDecision<ReleaseUsageHoldResult>({
    input: { conversationID, reservationID, date, now },
    retirement: null,
    hold: hold ?? null,
  })
  if (result.kind === "released") {
    if (result.released) await transaction.delete(key)
    await transaction.put(retiredKey, result.retirement)
  }
  return result
}

/** Use the same normalization/defaulting rules for every Settings host. */
export function effectiveDailyBudgetUSD(stored: unknown, defaults: SettingsDefaults): number {
  return normalizeSettings(stored as Partial<HarnessSettings> | undefined, defaultSettings(defaults)).dailyBudgetUSD
}

export type ReserveUsageInput = { conversationID: string; reservationID: string; costUSD: number; pricing?: HoldPricing }
export type ReleaseUsageInput = { conversationID: string; reservationID: string; date: string }

function requestRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

function finiteNonnegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function parseReserveUsageInput(value: unknown): ReserveUsageInput | undefined {
  const body = requestRecord(value)
  if (!body) return undefined
  const parsed = backend.settingsParseReserveInput<ReserveUsageInput>(body)
  if (!parsed) return undefined
  const pricing = body.pricing === undefined ? undefined : parseHoldPricing(body.pricing)
  if (body.pricing !== undefined && !pricing) return undefined
  return pricing ? { ...parsed, pricing } : parsed
}

export function parseReleaseUsageInput(value: unknown): ReleaseUsageInput | undefined {
  return backend.settingsParseReleaseInput<ReleaseUsageInput>(value) ?? undefined
}

function grantedResponse(result: Extract<ReserveUsageHoldResult, { kind: "granted" }>): Response {
  return Response.json({
    ok: true, reservationID: result.reservationID, date: result.date,
    ...(result.priceVersion ? { priceVersion: result.priceVersion } : {}),
  })
}

/** Shared public HTTP contract for Cloudflare and portable Settings callers. */
export function reserveUsageResponse(result: ReserveUsageHoldResult): Response {
  switch (result.kind) {
    case "granted": return grantedResponse(result)
    case "invalid_pricing": return Response.json({ error: "reservation pricing metadata is invalid", code: "invalid_pricing" }, { status: 400 })
    case "retired": return Response.json({
      code: "reservation_retired", error: "reservation ID was already retired", retirement: result.retirement,
    }, { status: 409 })
    case "owner_conflict": return Response.json({ error: "conversation already has an outstanding reservation" }, { status: 409 })
    case "amount_conflict": return Response.json({ error: "reservation amount does not match the existing hold" }, { status: 409 })
    case "legacy_owner": return Response.json({ error: "conversation has an unresolved legacy reservation" }, { status: 409 })
    case "legacy_usage": return Response.json({
      code: "legacy_usage_requires_migration",
      error: "conversation has retained legacy usage; legacy accounting migration is required before reserving",
    }, { status: 409 })
    case "denied": return Response.json({ ok: false, code: "budget_exceeded", spentUSD: result.spentUSD,
      reservedUSD: result.reservedUSD, budgetUSD: result.budgetUSD }, { status: 429 })
    case "unavailable": return Response.json({ ok: false, code: "reservation_unavailable", error: "usage accounting inventory could not be verified", reservation: "unavailable" }, { status: 503 })
  }
}

export function releaseUsageResponse(result: ReleaseUsageHoldResult): Response {
  if (result.kind === "unavailable") {
    return Response.json({ ok: false, error: "reservation accounting record is unreadable", reservation: "unavailable" }, { status: 503 })
  }
  if (result.kind === "owner_conflict") {
    return Response.json({ error: "reservation reference does not match the outstanding hold" }, { status: 409 })
  }
  return Response.json({ ok: true, released: result.released, retirement: result.retirement })
}

export function invalidReserveUsageResponse(): Response {
  return Response.json({
    error: "conversationID, reservationID, finite nonnegative costUSD, and valid optional pricing are required",
    code: "invalid_reservation_input",
  }, { status: 400 })
}

export function invalidReleaseUsageResponse(): Response {
  return Response.json({ error: "conversationID, reservationID, and date are required" }, { status: 400 })
}

/** Shared HTTP adapter for standalone hosts and the Cloudflare Settings DO. */
export async function handleSettingsReservationRequest(
  request: Request,
  storage: SettingsReservationStorage,
  defaults: SettingsDefaults,
): Promise<Response | undefined> {
  const url = new URL(request.url)
  if (url.pathname === "/usage/reserve" && request.method === "POST") {
    const input = parseReserveUsageInput(await request.json())
    if (!input) return invalidReserveUsageResponse()
    const result = await storage.transaction(async transaction => {
      const budgetUSD = effectiveDailyBudgetUSD(await transaction.get("settings"), defaults)
      return reserveUsageHold(transaction, { ...input, budgetUSD })
    })
    return reserveUsageResponse(result)
  }
  if (url.pathname === "/usage/release" && request.method === "POST") {
    const input = parseReleaseUsageInput(await request.json())
    if (!input) return invalidReleaseUsageResponse()
    const result = await storage.transaction(transaction => releaseUsageHold(transaction, input))
    return releaseUsageResponse(result)
  }
  return undefined
}

type ReservationSource = SettingsInventoryReader & KeyValueStorage

interface ReservationStorage {
  transaction<T>(callback: (transaction: ReservationSource) => Promise<T>): Promise<T>
}

export function settingsReservationTransaction(storage: ReservationSource, paging?: "startAfter"): SettingsReservationTransaction {
  const transaction: SettingsReservationTransaction = {
    get: <T>(key: string) => storage.get<T>(key),
    list: async <T>({ prefix, limit }: { prefix?: string; limit?: number }) =>
      storage.list<T>({ ...(prefix === undefined ? {} : { prefix }), ...(limit === undefined ? {} : { limit }) }),
    put: (key, value) => storage.put(key, value),
    delete: async (key) => { await storage.delete(key) },
  }
  // Only native Durable Object callers opt into exclusive cursors on list itself.
  if (paging === "startAfter") transaction.listPage = page => storage.list(page)
  else if (storage.listPage) transaction.listPage = storage.listPage.bind(storage)
  return transaction
}

export function settingsReservationStorage(storage: ReservationStorage, paging?: "startAfter") {
  return {
    transaction: <T>(callback: (transaction: SettingsReservationTransaction) => Promise<T>) =>
      storage.transaction(transaction => callback(settingsReservationTransaction(transaction, paging))),
  }
}
