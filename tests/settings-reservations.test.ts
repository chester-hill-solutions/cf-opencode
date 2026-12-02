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
      durable: { seq: 4 },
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
