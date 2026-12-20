import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import {
  effectiveDailyBudgetUSD,
  handleSettingsReservationRequest,
  releaseUsageHold,
  reserveUsageHold,
  settingsReservationStorage,
  type SettingsReservationStorage,
} from "../src/settings-reservations"
import { durableUsageEvent } from "../src/usage"
import { handleSettingsAccountingRequest, UsageLedgerInventoryUnavailable } from "../src/settings-usage-ledger"

test("portable reservation policy reuses defaults, survives reopen, and retires exact owners", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settings-reservation-"))
  await provisionStandaloneConversationStorage(directory)
  let storage = await openStandaloneConversationStorage(directory, "settings-global")
  const txStorage: SettingsReservationStorage = {
    transaction: callback => storage.transaction(transaction => callback({
      get: key => transaction.get(key),
      list: options => transaction.list(options),
      put: (key, value) => transaction.put(key, value),
      delete: async key => { await transaction.delete(key) },
    })),
  }
  try {
    const defaults = {}
    const defaultBudget = effectiveDailyBudgetUSD(undefined, defaults)
    expect(defaultBudget).toBe(0)
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 0.2 }))
    const budgetUSD = await txStorage.transaction(async tx => effectiveDailyBudgetUSD(await tx.get("settings"), defaults))
    expect(budgetUSD).toBe(0.2)
    const first = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "conversation-a", reservationID: "reservation-a", costUSD: 0.1, budgetUSD, now: Date.UTC(2026, 11, 2),
    }))
    expect(first).toEqual({ kind: "granted", reservationID: "reservation-a", date: "2026-12-02" })
    await storage.close()

    storage = await openStandaloneConversationStorage(directory, "settings-global")
    const replay = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "conversation-a", reservationID: "reservation-a", costUSD: 0.1, budgetUSD,
      now: Date.UTC(2026, 11, 3),
    }))
    expect(replay).toEqual(first)
    const amountConflict = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "conversation-a", reservationID: "reservation-a", costUSD: 0.2, budgetUSD,
    }))
    expect(amountConflict).toEqual({ kind: "amount_conflict" })
    const wrongRelease = await txStorage.transaction(tx => releaseUsageHold(tx, {
      conversationID: "conversation-a", reservationID: "stale", date: "2026-12-02",
    }))
    expect(wrongRelease).toEqual({ kind: "owner_conflict" })
    const released = await txStorage.transaction(tx => releaseUsageHold(tx, {
      conversationID: "conversation-a", reservationID: "reservation-a", date: "2026-12-02", now: 100,
    }))
    expect(released).toMatchObject({ kind: "released", released: true })
    const retiredReplay = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "conversation-a", reservationID: "reservation-a", costUSD: 0.1, budgetUSD,
    }))
    expect(retiredReplay).toMatchObject({ kind: "retired", retirement: { released: true } })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("portable reservation policy refuses malformed accounting rows and capped inventories", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settings-reservation-invalid-"))
  await provisionStandaloneConversationStorage(directory)
  const storage = await openStandaloneConversationStorage(directory, "settings-global")
  const txStorage: SettingsReservationStorage = {
    transaction: callback => storage.transaction(transaction => callback({
      get: key => transaction.get(key),
      list: options => transaction.list(options),
      put: (key, value) => transaction.put(key, value),
      delete: async key => { await transaction.delete(key) },
    })),
  }
  try {
    await txStorage.transaction(tx => tx.put(`usage:${new Date().toISOString().slice(0, 10)}:bad-row`, { costUSD: "0.1" }))
    const malformed = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "new", reservationID: "malformed", costUSD: 0.1, budgetUSD: 1,
    }))
    expect(malformed).toEqual({ kind: "unavailable" })
    await txStorage.transaction(async tx => {
      await tx.delete(`usage:${new Date().toISOString().slice(0, 10)}:bad-row`)
      await tx.put("reservation:malformed-hold", { reservationID: "incomplete" })
    })
    const malformedHold = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "new", reservationID: "malformed-hold", costUSD: 0.1, budgetUSD: 1,
    }))
    expect(malformedHold).toEqual({ kind: "unavailable" })
    const malformedRelease = await txStorage.transaction(tx => releaseUsageHold(tx, {
      conversationID: "malformed-hold", reservationID: "incomplete", date: "2026-12-02",
    }))
    expect(malformedRelease).toEqual({ kind: "unavailable" })
    await txStorage.transaction(async tx => {
      await tx.delete("reservation:malformed-hold")
      for (let index = 0; index < 1000; index++) {
        await tx.put(`usage:2026-12-02:row-${index}`, { costUSD: 0 })
      }
    })
    const capped = await txStorage.transaction(tx => reserveUsageHold(tx, {
      conversationID: "new", reservationID: "capped", costUSD: 0.1, budgetUSD: 1,
    }))
    expect(capped).toEqual({ kind: "unavailable" })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("concurrent budget contenders share the transaction that checks and writes holds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settings-reservation-race-"))
  await provisionStandaloneConversationStorage(directory)
  const ledger = await openStandaloneConversationStorage(directory, "settings-global")
  // Direct operations each start a new transaction; using them inside
  // admission would attempt a nested transaction on the same ledger.
  const storage = {
    ...ledger.storage,
    transaction: ledger.transaction,
    list: <T>(options: { prefix?: string; limit?: number }) => ledger.transaction(tx => tx.list<T>(options)),
  }
  const adapter = settingsReservationStorage(storage)
  try {
    await storage.put("settings", { dailyBudgetUSD: 0.2 })
    const contender = (suffix: string) => adapter.transaction(async transaction => reserveUsageHold(transaction, {
      conversationID: `concurrent-${suffix}`,
      reservationID: `hold-${suffix}`,
      costUSD: 0.15,
      budgetUSD: 0.2,
    }))

    const results = await Promise.all([contender("a"), contender("b")])
    expect(results.filter(result => result.kind === "granted")).toHaveLength(1)
    expect(results.filter(result => result.kind === "denied")).toHaveLength(1)
    const holds = await adapter.transaction(transaction => transaction.list({ prefix: "reservation:" }))
    expect(holds.size).toBe(1)
  } finally {
    await ledger.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("portable reservation HTTP adapter preserves reserve and release receipts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settings-reservation-http-"))
  await provisionStandaloneConversationStorage(directory)
  const storage = await openStandaloneConversationStorage(directory, "settings-global")
  const txStorage: SettingsReservationStorage = {
    transaction: callback => storage.transaction(transaction => callback({
      get: key => transaction.get(key),
      list: options => transaction.list(options),
      put: (key, value) => transaction.put(key, value),
      delete: async key => { await transaction.delete(key) },
    })),
  }
  try {
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 0.1 }))
    const request = (path: string, body: unknown) => new Request(`https://settings${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const reserveInput = { conversationID: "conversation-http", reservationID: "hold-http", costUSD: 0.1 }
    const first = await handleSettingsReservationRequest(request("/usage/reserve", reserveInput), txStorage, {})
    const replay = await handleSettingsReservationRequest(request("/usage/reserve", reserveInput), txStorage, {})
    expect(first?.status).toBe(200)
    const firstReceipt = await first?.json() as { date: string }
    expect(await replay?.json()).toEqual(firstReceipt)
    const denied = await handleSettingsReservationRequest(request("/usage/reserve", {
      conversationID: "conversation-other", reservationID: "hold-other", costUSD: 0.1,
    }), txStorage, {})
    expect(denied?.status).toBe(429)
    const stale = await handleSettingsReservationRequest(request("/usage/release", {
      conversationID: "conversation-http", reservationID: "stale", date: new Date().toISOString().slice(0, 10),
    }), txStorage, {})
    expect(stale?.status).toBe(409)
    const released = await handleSettingsReservationRequest(request("/usage/release", {
      conversationID: "conversation-http", reservationID: "hold-http", date: firstReceipt.date,
    }), txStorage, {})
    expect(released?.status).toBe(200)
    const retiredRetry = await handleSettingsReservationRequest(request("/usage/reserve", reserveInput), txStorage, {})
    expect(retiredRetry?.status).toBe(409)
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("portable accounting replays a durable usage report after reopen without double counting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settings-accounting-replay-"))
  await provisionStandaloneConversationStorage(directory)
  let storage = await openStandaloneConversationStorage(directory, "settings-global")
  const txStorage: SettingsReservationStorage = {
    transaction: callback => storage.transaction(transaction => callback({
      get: key => transaction.get(key),
      list: options => transaction.list(options),
      put: (key, value) => transaction.put(key, value),
      delete: async key => { await transaction.delete(key) },
    })),
  }
  const fetch = (path: string, method: string, body?: unknown) => handleSettingsAccountingRequest(
    new Request(`https://settings${path}`, {
      method,
      ...(body === undefined ? {} : {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    }), txStorage, {},
  )
  try {
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 1 }))
    const conversationID = "conversation-durable"
    const reservationID = "reservation-durable"
    const reserve = await fetch("/usage/reserve", "POST", { conversationID, reservationID, costUSD: 0.1 })
    expect(reserve?.status).toBe(200)
    const event = durableUsageEvent({
      type: "session.usage.recorded",
      id: "event-durable-1",
      created: Date.now(),
      durable: { aggregateID: "session-durable", seq: 4, version: 1 },
      data: {
        sessionID: "session-durable",
        assistantMessageID: "message-durable",
        cost: 0.07,
        tokens: { input: 70, output: 8 },
      },
    }, "session-durable")
    expect(event).toBeDefined()
    const report = { conversationID, ...event }
    const settled = await fetch("/usage", "POST", report)
    expect(settled?.status).toBe(200)
    const firstAggregate = await settled?.json()

    // Simulate the caller losing the successful acknowledgement, then reopening its SQLite ledger.
    await storage.close()
    storage = await openStandaloneConversationStorage(directory, "settings-global")
    const replay = await fetch("/usage", "POST", report)
    expect(replay?.status).toBe(200)
    expect(await replay?.json()).toMatchObject(firstAggregate as Record<string, unknown>)
    const release = await fetch("/usage/release", "POST", {
      conversationID, reservationID, date: new Date().toISOString().slice(0, 10),
    })
    expect(release?.status).toBe(200)
    const snapshot = await fetch(`/usage/cutover?conversationID=${conversationID}&reservationID=${reservationID}`, "GET")
    expect(snapshot?.status).toBe(200)
    expect(await snapshot?.json()).toMatchObject({
      conversationID,
      rows: [{ sourced: true, costUSD: 0.07, input: 70, output: 8 }],
      holds: [],
      retirement: { reservationID, released: true },
    })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("portable accounting snapshots fail closed when the scoped ledger list is capped", async () => {
  const directory = await mkdtemp(join(tmpdir(), "settings-accounting-cap-"))
  await provisionStandaloneConversationStorage(directory)
  const storage = await openStandaloneConversationStorage(directory, "settings-global")
  const txStorage: SettingsReservationStorage = {
    transaction: callback => storage.transaction(transaction => callback({
      get: key => transaction.get(key),
      list: options => transaction.list(options),
      put: (key, value) => transaction.put(key, value),
      delete: async key => { await transaction.delete(key) },
    })),
  }
  try {
    await txStorage.transaction(async tx => {
      for (let index = 0; index < 1000; index++) await tx.put(`usage:2026-12-02:cap-${index}`, { costUSD: 0 })
    })
    const response = await handleSettingsAccountingRequest(
      new Request("https://settings/usage/cutover?conversationID=cap", { method: "GET" }), txStorage, {},
    )
    expect(response?.status).toBe(503)
    expect(await response?.json()).toEqual({
      error: new UsageLedgerInventoryUnavailable().message,
      code: "USAGE_LEDGER_UNAVAILABLE",
    })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

const holdPricing = {
  kind: "broker-call" as const,
  guarantee: "broker-pre-call" as const,
  model: "openai/gpt-6-luna",
  priceVersion: "test-catalog-2026-12-18/openai/gpt-6-luna",
  worstCaseUSD: 0.265572,
  basis: "catalog-worst-case-v1" as const,
}

async function portableStorage(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix))
  await provisionStandaloneConversationStorage(directory)
  const storage = await openStandaloneConversationStorage(directory, "settings-global")
  const txStorage: SettingsReservationStorage = {
    transaction: callback => storage.transaction(transaction => callback({
      get: key => transaction.get(key),
      list: options => transaction.list(options),
      put: (key, value) => transaction.put(key, value),
      delete: async key => { await transaction.delete(key) },
    })),
  }
  return { directory, storage, txStorage }
}

test("portable reservations pin catalog pricing and reject changed or malformed metadata", async () => {
  const setup = await portableStorage("settings-pricing-")
  const { directory, storage, txStorage } = setup
  try {
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 10 }))
    const reserve = (input: Parameters<typeof reserveUsageHold>[1]) => txStorage.transaction(tx => reserveUsageHold(tx, input))
    const first = await reserve({
      conversationID: "priced", reservationID: "priced-1", costUSD: 0.266, budgetUSD: 10, pricing: holdPricing,
      now: Date.UTC(2026, 11, 18),
    })
    expect(first).toEqual({
      kind: "granted", reservationID: "priced-1", date: "2026-12-18",
      priceVersion: "test-catalog-2026-12-18/openai/gpt-6-luna",
    })
    const replay = await reserve({
      conversationID: "priced", reservationID: "priced-1", costUSD: 0.266, budgetUSD: 10, pricing: holdPricing,
      now: Date.UTC(2026, 11, 19),
    })
    expect(replay).toEqual(first)
    const changedPrice = await reserve({
      conversationID: "priced", reservationID: "priced-1", costUSD: 0.266, budgetUSD: 10,
      pricing: { ...holdPricing, priceVersion: "test-catalog-2026-12-19/openai/gpt-6-luna" },
    })
    expect(changedPrice).toEqual({ kind: "amount_conflict" })
    const invalid = await reserve({
      conversationID: "priced-invalid", reservationID: "priced-invalid-1", costUSD: 0.1, budgetUSD: 10,
      pricing: { ...holdPricing, worstCaseUSD: -1 },
    })
    expect(invalid).toEqual({ kind: "invalid_pricing" })
    const underfunded = await reserve({
      conversationID: "priced-underfunded", reservationID: "priced-underfunded-1", costUSD: 0.265, budgetUSD: 10,
      pricing: holdPricing,
    })
    expect(underfunded).toEqual({ kind: "invalid_pricing" })
    await txStorage.transaction(tx => tx.put("reservation:legacy", {
      conversationID: "legacy", reservationID: "legacy-1", date: "2026-12-18", costUSD: 0.1,
    }))
    expect(await reserve({ conversationID: "legacy", reservationID: "legacy-1", costUSD: 0.1, budgetUSD: 10 }))
      .toEqual({ kind: "granted", reservationID: "legacy-1", date: "2026-12-18" })
    expect(await reserve({
      conversationID: "legacy", reservationID: "legacy-1", costUSD: 0.1, budgetUSD: 10, pricing: holdPricing,
    })).toEqual({ kind: "amount_conflict" })
    await txStorage.transaction(tx => tx.put("reservation:corrupt", {
      conversationID: "corrupt", reservationID: "corrupt-1", date: "2026-12-18", costUSD: 0.1,
      pricing: { ...holdPricing, priceVersion: "bad space" },
    }))
    expect(await reserve({ conversationID: "corrupt", reservationID: "corrupt-1", costUSD: 0.1, budgetUSD: 10 }))
      .toEqual({ kind: "unavailable" })
    const request = (body: unknown) => new Request("https://settings/usage/reserve", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    })
    const httpDenied = await handleSettingsReservationRequest(request({
      conversationID: "other", reservationID: "hold-bad-price", costUSD: 0.1, pricing: { ...holdPricing, model: "bad" },
    }), txStorage, {})
    expect(httpDenied?.status).toBe(400)
    expect(await httpDenied?.json()).toMatchObject({ code: "invalid_reservation_input" })
    const corruptInventory = await handleSettingsReservationRequest(request({
      conversationID: "other", reservationID: "hold-legacy", costUSD: 0.1,
    }), txStorage, {})
    expect(corruptInventory?.status).toBe(503)
    await txStorage.transaction(tx => tx.delete("reservation:corrupt"))
    const unstated = await handleSettingsReservationRequest(request({
      conversationID: "other", reservationID: "hold-legacy", costUSD: 0.1,
    }), txStorage, {})
    expect(unstated?.status).toBe(200)
    expect(await unstated?.json()).toMatchObject({ ok: true })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("portable exposure reports worst-case holds, pinned versions and settled overshoot", async () => {
  const setup = await portableStorage("settings-exposure-")
  const { directory, storage, txStorage } = setup
  try {
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 1 }))
    const today = new Date().toISOString().slice(0, 10)
    const fetch = (path: string, method: string, body?: unknown) => handleSettingsAccountingRequest(
      new Request(`https://settings${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }), txStorage, {},
    )
    const reserve = await fetch("/usage/reserve", "POST", {
      conversationID: "provider-call", reservationID: "call-1", costUSD: 0.266, pricing: holdPricing,
    })
    expect(reserve?.status).toBe(200)
    const legacy = await fetch("/usage/reserve", "POST", {
      conversationID: "legacy-hold", reservationID: "legacy-1", costUSD: 0.1,
    })
    expect(legacy?.status).toBe(200)
    const before = await (await fetch("/usage/exposure", "GET"))?.json() as Record<string, unknown>
    expect(before).toMatchObject({
      reservedUSD: 0.366, worstCaseReservedUSD: 0.365572, overshootUSD: null, overshootCount: 0,
      holds: { total: 2, priced: 1, legacy: 1 },
      priceVersions: ["test-catalog-2026-12-18/openai/gpt-6-luna"],
    })
    const usage = await fetch("/usage", "POST", {
      conversationID: "provider-call", sessionID: "call-1", sourceID: "call-1", date: today,
      costUSD: 0.5, input: 100, output: 20,
    })
    expect(usage?.status).toBe(200)
    const release = await fetch("/usage/release", "POST", {
      conversationID: "provider-call", reservationID: "call-1", date: today,
    })
    expect(release?.status).toBe(200)
    const after = await (await fetch("/usage/exposure", "GET"))?.json() as { overshootUSD: number; overshootCount: number; [key: string]: unknown }
    expect(after.overshootUSD).toBeCloseTo(0.234, 12)
    expect(after).toMatchObject({
      reservedUSD: 0.1, worstCaseReservedUSD: 0.1, overshootCount: 1,
      holds: { total: 1, priced: 0, legacy: 1 },
    })
    expect(await txStorage.transaction(tx => tx.get("usage-source:" + JSON.stringify(["provider-call", "call-1", "call-1"]))))
      .toMatchObject({ reservedUSD: 0.266, priceVersion: holdPricing.priceVersion, costUSD: 0.5 })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("legacy reservations adopt pinned pricing or stay explicitly legacy without wedging upgrade replay", async () => {
  const setup = await portableStorage("settings-legacy-pricing-")
  const { directory, storage, txStorage } = setup
  try {
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 10 }))
    const reserve = (input: Parameters<typeof reserveUsageHold>[1]) => txStorage.transaction(tx => reserveUsageHold(tx, input))
    await txStorage.transaction(tx => tx.put("reservation:legacy-adopt", {
      conversationID: "legacy-adopt", reservationID: "legacy-adopt-1", date: "2026-12-18", costUSD: 0.266,
    }))
    expect(await reserve({
      conversationID: "legacy-adopt", reservationID: "legacy-adopt-1", costUSD: 0.266, budgetUSD: 10, pricing: holdPricing,
    })).toEqual({
      kind: "granted", reservationID: "legacy-adopt-1", date: "2026-12-18",
      priceVersion: holdPricing.priceVersion,
    })
    expect(await txStorage.transaction(tx => tx.get("reservation:legacy-adopt"))).toEqual({
      conversationID: "legacy-adopt", reservationID: "legacy-adopt-1", date: "2026-12-18",
      costUSD: 0.266, pricing: holdPricing,
    })
    const reviewPricing = {
      kind: "github-review" as const, guarantee: "broker-pre-call" as const, model: "openai/gpt-review",
      priceVersion: "github-review-env-2026-12-18/gpt-review/2/0.5/8", worstCaseUSD: 0.312768,
      basis: "catalog-worst-case-v1" as const,
    }
    await txStorage.transaction(tx => tx.put("reservation:conv:github-review", {
      conversationID: "conv:github-review", reservationID: "review-1", date: "2026-12-18", costUSD: 0.312768,
    }))
    expect(await reserve({
      conversationID: "conv:github-review", reservationID: "review-1", costUSD: 0.312768, budgetUSD: 10,
      pricing: reviewPricing,
    })).toEqual({ kind: "granted", reservationID: "review-1", date: "2026-12-18" })
    expect(await txStorage.transaction(tx => tx.get("reservation:conv:github-review"))).toEqual({
      conversationID: "conv:github-review", reservationID: "review-1", date: "2026-12-18", costUSD: 0.312768,
    })
    expect(await txStorage.transaction(tx => releaseUsageHold(tx, {
      conversationID: "conv:github-review", reservationID: "review-1", date: "2026-12-18",
    }))).toMatchObject({ kind: "released", released: true })
    expect(await reserve({
      conversationID: "new-review", reservationID: "review-new", costUSD: 0.312768, budgetUSD: 10,
      pricing: reviewPricing,
    })).toEqual({ kind: "invalid_pricing" })
    expect(await reserve({
      conversationID: "new-review", reservationID: "review-new", costUSD: 0.313, budgetUSD: 10,
      pricing: reviewPricing,
    })).toMatchObject({ kind: "granted", priceVersion: reviewPricing.priceVersion })
    await txStorage.transaction(tx => tx.put("reservation:bad-cover", {
      conversationID: "bad-cover", reservationID: "bad-cover-1", date: "2026-12-18", costUSD: 0.1,
      pricing: holdPricing,
    }))
    expect(await reserve({
      conversationID: "bad-cover", reservationID: "bad-cover-1", costUSD: 0.1, budgetUSD: 10,
    })).toEqual({ kind: "unavailable" })
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("exposure includes legacy reserve rows and reports null without evidence versus zero with evidence", async () => {
  const setup = await portableStorage("settings-exposure-legacy-")
  const { directory, storage, txStorage } = setup
  try {
    await txStorage.transaction(tx => tx.put("settings", { dailyBudgetUSD: 10 }))
    const today = new Date().toISOString().slice(0, 10)
    await txStorage.transaction(tx => tx.put(`usage:${today}:reserve:legacy-owner`, { costUSD: 0.05 }))
    const fetch = (path: string, method: string, body?: unknown) => handleSettingsAccountingRequest(
      new Request(`https://settings${path}`, {
        method,
        ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      }), txStorage, {},
    )
    const initial = await (await fetch("/usage/exposure", "GET"))?.json() as Record<string, unknown>
    expect(initial).toMatchObject({
      reservedUSD: 0.05, worstCaseReservedUSD: 0.05, overshootUSD: null, overshootCount: 0,
      holds: { total: 1, priced: 0, legacy: 1 }, priceVersions: [],
    })
    expect((await fetch("/usage/reserve", "POST", {
      conversationID: "under", reservationID: "under-1", costUSD: 0.266, pricing: holdPricing,
    }))?.status).toBe(200)
    expect((await fetch("/usage", "POST", {
      conversationID: "under", sessionID: "under-1", sourceID: "under-1", date: today,
      costUSD: 0.1, input: 10, output: 2,
    }))?.status).toBe(200)
    const withEvidence = await (await fetch("/usage/exposure", "GET"))?.json() as {
      overshootUSD: number | null; worstCaseReservedUSD: number; [key: string]: unknown
    }
    expect(withEvidence.worstCaseReservedUSD).toBeCloseTo(0.315572, 12)
    expect(withEvidence).toMatchObject({
      reservedUSD: 0.316, overshootUSD: 0, overshootCount: 0,
      holds: { total: 2, priced: 1, legacy: 1 },
      priceVersions: [holdPricing.priceVersion],
    })
    await txStorage.transaction(tx => tx.put(`usage:${today}:reserve:bad-legacy`, { costUSD: "0.1" }))
    expect((await fetch("/usage/exposure", "GET"))?.status).toBe(503)
    await txStorage.transaction(tx => tx.put(`usage:${today}:reserve:bad-legacy`, "not-an-object"))
    expect((await fetch("/usage/exposure", "GET"))?.status).toBe(503)
    await txStorage.transaction(tx => tx.put(`usage:${today}:reserve:bad-legacy`, null))
    expect((await fetch("/usage/exposure", "GET"))?.status).toBe(503)
  } finally {
    await storage.close()
    await rm(directory, { recursive: true, force: true })
  }
})
