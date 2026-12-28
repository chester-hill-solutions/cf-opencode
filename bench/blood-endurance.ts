/** Concurrent application calls, serialized SQLite statements and a virtual lease clock. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { authority } from "../tests/fixtures/quota-authority"
import { ConversationStore } from "../src/state"
import { recoveryQueueSummary } from "../src/recovery"
import {
  acquireQuotaLease, releaseQuotaLease, setAccountQuotaPolicy, setTenantQuotaPolicy,
  sweepExpiredQuotaLeases, type QuotaDatabase,
} from "../src/tenancy-quota"
import { stats } from "./measure"
import { conversation, enqueue, settle } from "./blood-queue"

type Lane = ReturnType<typeof conversation>
const cap = 2

async function compete(db: QuotaDatabase, lanes: Lane[], now: number, timings: number[]) {
  const heads = await Promise.all(lanes.map(async lane => {
    const head = recoveryQueueSummary(await lane.store.recoveryState()).head
    const leaseID = lane.id(lane.done)
    assert.equal(head?.id, leaseID, "FIFO order changed")
    return { lane, identity: { tenantID: lane.tenantID, agentID: lane.tenantID, leaseID } }
  }))
  let started = 0
  return Promise.all(heads.map(async ({ lane, identity }) => {
    const start = performance.now()
    started++
    const result = await acquireQuotaLease(db, identity, { now })
    assert.equal(started, heads.length, "admission serialized before the competing calls started")
    timings.push(performance.now() - start)
    if (result.kind === "refused") {
      assert.equal(result.refusal.quota.limit, "containers")
      return
    }
    assert(result.kind === "granted" && !result.refreshed)
    assert.equal(result.lease.tenantID, lane.tenantID)
    return { lane, identity, lease: result.lease }
  }))
}

async function prepare(sql: Database, db: QuotaDatabase, now: number) {
  await setAccountQuotaPolicy(db, { maxContainers: cap }, { now })
  const lanes = Array.from({ length: 4 }, (_, i) => conversation(`tenant-${i}`, 0))
  for (const lane of lanes) {
    const id = lane.tenantID
    sql.run("INSERT INTO tenants VALUES (?, ?, ?, ?)", [id, id, id, now])
    sql.run("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)", [id, id, id, now])
    await setTenantQuotaPolicy(db, id, { maxContainers: 1 }, { now })
    await enqueue(lane.store, lane.id(lane.sent++), now)
    const cancelled = `${id}-cancel`
    await enqueue(lane.store, cancelled, now)
    await enqueue(lane.store, lane.id(lane.sent++), now)
    assert.equal(await lane.store.cancelQueuedTurn(cancelled), "removed")
    assert.equal((await lane.store.getTurn(cancelled))?.state, "cancelled")
    assert.equal(await lane.store.cancelQueuedTurn(cancelled), "not_queued")
  }
  return lanes
}

async function drain(sql: Database, turns: number) {
  const db = authority(sql)
  let now = 1_800_000_000_000
  const lanes = await prepare(sql, db, now)
  const timings: number[] = []
  const start = performance.now()
  let wave = 0, expectedMs = 0, refused = 0, recovered = 0
  let retry: string | undefined
  while (lanes.some(lane => lane.done < turns)) {
    assert(wave <= turns * lanes.length, "stalled")
    // Rotate simultaneous arrivals for a reproducible workload, not a fairness policy.
    const offset = wave % lanes.length
    const pending = lanes.slice(offset).concat(lanes.slice(0, offset)).filter(lane => lane.done < turns)
    const attempts = await compete(db, pending, now, timings)
    const grants = attempts.filter(item => item !== undefined)
    assert.equal(grants.length, Math.min(cap, pending.length))
    refused += attempts.length - grants.length
    assert.deepEqual(sql.query("SELECT count(*) AS n, count(DISTINCT tenant_id) AS tenants FROM quota_leases").get(),
      { n: grants.length, tenants: grants.length })

    const crash = wave === 0 ? grants.shift() : undefined
    now += 17
    for (const { lane, identity, lease } of grants) {
      if (identity.leaseID === retry) recovered++
      await settle(lane.store, identity.leaseID, now)
      assert.deepEqual(await releaseQuotaLease(db, identity, { now }), { kind: "released", released: true })
      expectedMs += now - lease.acquiredAt
      lane.done++
      if (lane.sent < turns) await enqueue(lane.store, lane.id(lane.sent++), now)
    }
    if (crash) {
      retry = crash.identity.leaseID
      now = crash.lease.expiresAt
      assert.deepEqual(await sweepExpiredQuotaLeases(db, { now }), { kind: "ok", expired: 1 })
      expectedMs += now - crash.lease.acquiredAt
      crash.lane.store = new ConversationStore(crash.lane.storage)
    }
    assert.deepEqual(sql.query("SELECT count(*) AS n FROM quota_leases").get(), { n: 0 })
    wave++
  }
  for (const lane of lanes) {
    const state = await lane.store.recoveryState()
    assert.equal(recoveryQueueSummary(state).depth, 0)
    assert(!state.budgetReservation)
    assert.equal(lane.done, turns)
  }
  assert.equal(recovered, 1)
  assert.deepEqual(sql.query("SELECT sum(duration_ms) AS ms FROM container_minute_intervals").get(), { ms: expectedMs })
  return { tenants: lanes.length, completed: turns * lanes.length, cancelled: lanes.length, recovered,
    attempts: timings.length, refused, meteredMs: expectedMs, elapsedMs: performance.now() - start, acquireMs: stats(timings) }
}

export async function runEndurance(turns: number) {
  assert(Number.isSafeInteger(turns) && turns >= 2)
  const sql = new Database(":memory:")
  try { return await drain(sql, turns) } finally { sql.close() }
}

if (import.meta.main) console.log(JSON.stringify(await runEndurance(Number(Bun.argv[2] ?? 1000))))
