import { backend } from "./blood/backend"
import { defaultSettings, normalizeSettings, type HarnessSettings, type SettingsDefaults } from "./settings"

/** Storage operations available to the portable settings reservation policy. */
export interface SettingsReservationTransaction {
  get<T = unknown>(key: string): Promise<T | undefined>
  list<T = unknown>(options: { prefix?: string; limit?: number }): Promise<Map<string, T>>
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
  | { kind: "granted"; reservationID: string; date: string }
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

type UsageEntry = {
  costUSD?: number
  reserved?: boolean
  input?: number
  output?: number
  sourced?: boolean
}

function isListLimitError(error: unknown): boolean {
  return error instanceof Error && /list cap exceeded/i.test(error.message)
}

type BoundedRows<T> = { kind: "rows"; rows: Map<string, T> } | { kind: "unavailable" }

async function boundedRows<T>(transaction: SettingsReservationTransaction, prefix: string): Promise<BoundedRows<T>> {
  let rows: Map<string, T>
  try { rows = await transaction.list<T>({ prefix, limit: 1000 }) }
  catch (error) { if (isListLimitError(error)) return { kind: "unavailable" }; throw error }
  if (rows.size >= 1000) return { kind: "unavailable" }
  return { kind: "rows", rows }
}

async function reservePriorDecision(
  transaction: SettingsReservationTransaction,
  input: { conversationID: string; reservationID: string; costUSD: number },
): Promise<ReserveUsageHoldResult | undefined> {
  const retiredKey = reservationRetirementKey(input.conversationID, input.reservationID)
  const retirement = await transaction.get<ReservationRetirement>(retiredKey)
  let existingHold: unknown = null
  if (!retirement) {
    existingHold = await transaction.get(`reservation:${input.conversationID}`) ?? null
  }
  const prior = backend.settingsReservePrior<ReserveUsageHoldResult | { kind: "continue" }>({
    input,
    retirement: retirement ?? null,
    existingHold,
  })
  return prior.kind === "continue" ? undefined : prior
}

/** Run inside the storage transaction that serializes settings and usage writes. */
export async function reserveUsageHold(
  transaction: SettingsReservationTransaction,
  input: { conversationID: string; reservationID: string; costUSD: number; budgetUSD: number; now?: number },
): Promise<ReserveUsageHoldResult> {
  const now = input.now ?? Date.now()
  const date = new Date(now).toISOString().slice(0, 10)
  const prior = await reservePriorDecision(transaction, input)
  if (prior) return prior

  const usageRows = await boundedRows<UsageEntry>(transaction, "usage:")
  if (usageRows.kind !== "rows") return { kind: "unavailable" }
  const cutoff = new Date(now - SETTINGS_USAGE_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10)
  const totals = backend.settingsReserveRows<ReserveUsageHoldResult | { kind: "totals"; actualUSD: number; reservedUSD: number }>({
    conversationID: input.conversationID,
    date,
    cutoff,
    rows: Array.from(usageRows.rows.entries(), ([key, entry]) => ({ key, entry: entry ?? null })),
  })
  if (totals.kind !== "totals") return totals

  const holds = await boundedRows<{ costUSD?: number }>(transaction, "reservation:")
  if (holds.kind !== "rows") return { kind: "unavailable" }
  const result = backend.settingsReserveFinal<ReserveUsageHoldResult>({
    input: {
      conversationID: input.conversationID,
      reservationID: input.reservationID,
      costUSD: input.costUSD,
      budgetUSD: input.budgetUSD,
    },
    date,
    totals: { actualUSD: totals.actualUSD, reservedUSD: totals.reservedUSD },
    holds: Array.from(holds.rows.values(), entry => entry ?? null),
  })
  if (result.kind === "granted") {
    await transaction.put(`reservation:${input.conversationID}`, {
      conversationID: input.conversationID, reservationID: input.reservationID, date, costUSD: input.costUSD,
    })
  }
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
  if (retirement) {
    return backend.settingsReleaseDecision<ReleaseUsageHoldResult>({
      input: { conversationID, reservationID, date, now: input.now ?? 0 },
      retirement,
      hold: null,
    })
  }
  const hold = await transaction.get<{ conversationID?: unknown; reservationID?: unknown; date?: unknown }>(key)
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

/** Use the same normalization/defaulting rules for every Settings host. */
export function effectiveDailyBudgetUSD(stored: unknown, defaults: SettingsDefaults): number {
  return normalizeSettings(stored as Partial<HarnessSettings> | undefined, defaultSettings(defaults)).dailyBudgetUSD
}

export type ReserveUsageInput = { conversationID: string; reservationID: string; costUSD: number }
export type ReleaseUsageInput = { conversationID: string; reservationID: string; date: string }

export function parseReserveUsageInput(value: unknown): ReserveUsageInput | undefined {
  return backend.settingsParseReserveInput<ReserveUsageInput>(value) ?? undefined
}

export function parseReleaseUsageInput(value: unknown): ReleaseUsageInput | undefined {
  return backend.settingsParseReleaseInput<ReleaseUsageInput>(value) ?? undefined
}

/** Shared public HTTP contract for Cloudflare and portable Settings callers. */
export function reserveUsageResponse(result: ReserveUsageHoldResult): Response {
  switch (result.kind) {
    case "granted": return Response.json({ ok: true, reservationID: result.reservationID, date: result.date })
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
    case "denied": return Response.json({ ok: false, spentUSD: result.spentUSD, reservedUSD: result.reservedUSD,
      budgetUSD: result.budgetUSD }, { status: 429 })
    case "unavailable": return Response.json({ ok: false, error: "usage accounting inventory exceeds the supported reservation scan limit", reservation: "unavailable" }, { status: 503 })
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
  return Response.json({ error: "conversationID, reservationID, and finite nonnegative costUSD are required" }, { status: 400 })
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

interface ReservationStorage {
  get<T>(key: string): Promise<T | undefined>
  list<T>(options: { prefix?: string; limit?: number }): Promise<Map<string, T>>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  transaction<T>(callback: () => Promise<T>): Promise<T>
}

export function settingsReservationTransaction(storage: ReservationStorage): SettingsReservationTransaction {
  return {
    get: <T>(key: string) => storage.get<T>(key),
    list: async <T>({ prefix, limit }: { prefix?: string; limit?: number }) =>
      storage.list<T>({ ...(prefix === undefined ? {} : { prefix }), ...(limit === undefined ? {} : { limit }) }),
    put: (key, value) => storage.put(key, value),
    delete: async (key) => { await storage.delete(key) },
  }
}

export function settingsReservationStorage(storage: ReservationStorage) {
  return {
    transaction: <T>(callback: (transaction: SettingsReservationTransaction) => Promise<T>) =>
      storage.transaction(() => callback(settingsReservationTransaction(storage))),
  }
}
