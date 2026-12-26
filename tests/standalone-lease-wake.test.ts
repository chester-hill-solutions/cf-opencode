import { expect, setSystemTime, test } from "bun:test"
import type { StandaloneSessionWake } from "../scripts/standalone-session-jobs"
import { discoverDueStandaloneConversationKeys } from "../scripts/standalone-session-wake-index"
import { openAdmission } from "./fixtures/standalone-admission"
import { scope, settings, setup, turn } from "./fixtures/standalone-lease"

const key = "sessionJob:lease:renew"
type Fixture = Awaited<ReturnType<typeof setup>>

function open(f: Fixture, quota = f.host.binding.quota) {
  return openAdmission(f.root, scope, { leaseRenewal: { conversationID: scope, request: f.host.binding.request, quota } })
}

async function seed(f: Fixture) {
  await f.host.handle.storage.put("state", { phase: "idle", sessionID: turn.sessionID })
}

async function scheduled(f: Fixture) {
  await seed(f)
  const at = Date.now() + 20_000
  const host = await open(f)
  try {
    await host.startup
    const control = host.leaseRenewal()
    const row = await control.schedule(at)
    expect(row.kind).toBe("scheduled")
    expect(await control.schedule(0)).toEqual(row)
  } finally { await host.close() }
  const wake = await f.host.handle.storage.get<StandaloneSessionWake>(key)
  if (!wake) throw new Error("Missing wake")
  expect(wake.payload.claimID).toBe(f.host.binding.request.requestID)
  await f.host.close()
  setSystemTime(at + 1)
  return wake
}

async function exercise(run: (f: Fixture) => Promise<void>) {
  const f = await setup()
  try { await run(f) } finally { setSystemTime(); await f.close() }
}

test("lease wake catches up from the index on startup and replays one original renewal after reopen", () =>
  exercise(async f => {
    const wake = await scheduled(f)
    const due = await discoverDueStandaloneConversationKeys({ stateDirectory: f.root, authorizedConversationKeys: [scope] })
    expect(due).toContainEqual({ conversationKey: scope, kind: "lease:renew", dueAt: wake.time })
    const cold = await f.open()
    const host = await open(f)
    try {
      expect(await host.startup).toBe(true)
      const result = await host.leaseRenewal().status()
      if (result?.kind !== "renewed") throw new Error("Missing renewal receipt")
      expect(await host.wakeOnce()).toBe(false)
      expect(await cold.handle.storage.get(key)).toBeUndefined()
      await host.close()
      await cold.close()
      const again = await f.open()
      await again.handle.storage.put(key, wake)
      const replay = await open(f)
      try {
        expect(await replay.startup).toBe(true)
        expect(await again.handle.storage.get(key)).toBeUndefined()
        expect(await replay.leaseRenewal().schedule()).toEqual(result)
        expect(await replay.leaseRenewal().cancel()).toEqual(result)
        expect(f.updates()).toBe(1)
      } finally { await replay.close(); await again.close() }
    } finally { await host.close(); await cold.close() }
  }))

test("lease wake refuses the default host and cancellation survives a cold start", () =>
  exercise(async f => {
    const wake = await scheduled(f)
    setSystemTime(wake.time - 10_000)
    const cold = await f.open()
    const disabled = await openAdmission(f.root, scope, {})
    try {
      expect(await disabled.startup).toBe(false)
      expect(() => disabled.leaseRenewal()).toThrow("unsupported")
      expect(await cold.handle.storage.get(key)).toEqual(wake)
    } finally { await disabled.close() }
    const host = await open(f)
    try {
      await host.startup
      expect(await host.leaseRenewal().cancel()).toEqual({ kind: "cancelled" })
    } finally { await host.close(); await cold.close() }
    setSystemTime(wake.time + 1)
    const reopened = await f.open()
    const check = await open(f)
    try {
      expect(await check.startup).toBe(false)
      expect(await check.leaseRenewal().schedule()).toEqual({ kind: "cancelled" })
      expect(await reopened.handle.storage.get(key)).toBeUndefined()
      expect(f.updates()).toBe(0)
    } finally { await check.close(); await reopened.close() }
  }))

test.each(["payload", "owner", "epoch", "token"])("lease wake rejects stale or invalid %s before Settings", fault =>
  exercise(async f => {
    const wake = await scheduled(f)
    const cold = await f.open()
    const db = cold.handle.storage
    if (fault === "payload") await db.put(key, { ...wake, payload: { ...wake.payload, reason: "adopt-running-lease" } })
    if (fault === "owner") await cold.workspace.bindTurn({ ...turn, operationID: "replacement" })
    if (fault === "epoch") await db.put("conversationJobEpoch", 2)
    if (fault === "token") await db.put(key, { ...wake, token: crypto.randomUUID() })
    const host = await open(f)
    try {
      if (fault === "epoch" || fault === "token") expect(await host.startup).toBe(false)
      else await expect(host.startup).rejects.toThrow()
      expect(await db.get(key)).toBeDefined()
      expect(f.updates()).toBe(0)
    } finally { await host.close(); await cold.close() }
  }))

test.each(["quota", "expiry", "replacement"])("lease wake checks %s again at dispatch without acquisition", fault =>
  exercise(async f => {
    await scheduled(f)
    if (fault === "expiry") setSystemTime(f.host.binding.request.expiresAt)
    if (fault === "replacement") f.db.exec("UPDATE quota_leases SET acquired_at = acquired_at + 1")
    if (fault === "quota") f.db.exec("INSERT INTO quota_leases SELECT 'other', tenant_id, agent_id, acquired_at, renewed_at, expires_at, metered_until FROM quota_leases")
    const before = f.rows()
    const cold = await f.open()
    const host = await open(f)
    try {
      expect(await host.startup).toBe(true)
      const status = await host.leaseRenewal().status()
      expect(status?.kind).toBe(fault === "quota" ? "refused" : "not_found")
      expect(await cold.handle.storage.get("containerLease")).toEqual(f.held)
      expect(f.rows()).toEqual(before)
      expect(await cold.handle.storage.get(key)).toBeUndefined()
    } finally { await host.close(); await cold.close() }
  }))

test("lease wake retains unknown after lost Settings reply across SQLite restart without another update", () =>
  exercise(async f => {
    await scheduled(f)
    const cold = await f.open()
    let writes = 0
    const host = await open(f, settings(f.db, () => { writes++; throw new Error("lost reply") }))
    try {
      expect(await host.startup).toBe(true)
      expect(await host.leaseRenewal().status()).toEqual({ kind: "unknown" })
      expect(writes).toBe(1)
    } finally { await host.close(); await cold.close() }
    const again = await f.open()
    const replay = await open(f)
    try {
      expect(await replay.startup).toBe(false)
      expect(await replay.leaseRenewal().schedule()).toEqual({ kind: "unknown" })
      expect(await replay.leaseRenewal().cancel()).toEqual({ kind: "unknown" })
      expect(await again.handle.storage.get("containerLease")).toEqual(f.held)
      expect(f.updates()).toBe(0)
    } finally { await replay.close(); await again.close() }
  }))

test("lease wake scheduling requires a matching live quota row", () =>
  exercise(async f => {
    await seed(f)
    f.db.exec("DELETE FROM quota_leases")
    const host = await open(f)
    try {
      await host.startup
      await expect(host.leaseRenewal().schedule()).rejects.toThrow("Active lease required")
      expect(await f.host.handle.storage.get(key)).toBeUndefined()
      expect(f.rows()).toEqual([])
    } finally { await host.close() }
  }))

test("lease timer renews once and restores a missing queued wake without moving its deadline", () =>
  exercise(async f => {
    await seed(f)
    const deadline = Date.now() + 45_000
    await f.host.handle.storage.put("state", {
      phase: "queued", sessionID: turn.sessionID,
      turns: [{ id: "waiting", state: "queued", queueID: "queued" }],
      queue: [{ id: "queued", turnID: "waiting", text: "wait", source: "http", enqueuedAt: Date.now(), nextAttemptAt: deadline, attempts: 0 }],
    })
    const committed = Promise.withResolvers<void>()
    let calls = 0
    const host = await open(f, settings(f.db, () => { calls++; committed.resolve() }))
    const watchdog = setTimeout(() => committed.reject(new Error("Lease timer did not fire")), 5_000)
    try {
      await host.startup
      await host.leaseRenewal().schedule(Date.now() + 200)
      await committed.promise
      expect((await host.leaseRenewal().status())?.kind).toBe("renewed")
      expect(await f.host.handle.storage.get("sessionJob:admission:retry")).toMatchObject({ time: deadline, payload: { queueID: "queued" } })
      expect(calls).toBe(1)
    } finally { clearTimeout(watchdog); await host.close() }
  }), 10_000)

test("lease wake never establishes workspace ownership on cold open", () =>
  exercise(async f => {
    await scheduled(f)
    const host = await open(f)
    try {
      await expect(host.startup).rejects.toThrow()
      expect(f.updates()).toBe(0)
    } finally { await host.close() }
  }))
