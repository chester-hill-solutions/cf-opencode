/** bun bench/blood-saturation.ts [sustained turns per conversation, default 32]
 * Two queued turns per conversation, replenished after completion. Each tenant
 * offers factor × default slots. Rotation is synthetic, not a scheduler guarantee.
 */
import { graph } from "../tests/workspace-check-snapshot-fixture"
import { verifyWorkspaceCheckSnapshot } from "../src/workspace-check-snapshot"
import { streamWorkspaceCheckSnapshot, verifyWorkspaceCheckStream } from "../src/workspace-check-stream"
import { EventReplay } from "../src/conversation/event-replay"
import { SLOW_SUBSCRIBER_BYTES } from "../src/events"
import { stats } from "./measure"
import assert from "node:assert/strict"
import { Database, type SQLQueryBindings } from "bun:sqlite"
import { conversationAdmissionsBackend } from "../src/blood/api-conversation-admissions"
import { wasm } from "../src/blood/runtime"
import { CAPACITY_RETRY_MS, DEFAULT_QUEUE_CAPACITY } from "../src/queue"
import { recoveryQueueSummary } from "../src/recovery"
import { defaultSettings } from "../src/settings"
import { ConversationStore, type KeyValueStorage, type QueuedMessage } from "../src/state"
import {
  acquireQuotaLease, releaseQuotaLease, renewQuotaLease, setAccountQuotaPolicy,
  setTenantQuotaPolicy, sweepExpiredQuotaLeases, type QuotaDatabase,
} from "../src/tenancy-quota"

const cap = defaultSettings({}).maxContainers
const sustained = Number(Bun.argv[2] ?? 32)
assert(Number.isSafeInteger(sustained) && sustained > 2, "expected an integer > 2")
const schema = await Promise.all(["0001_tenancy", "0005_tenancy_quota"].map(name =>
  Bun.file(new URL(`../migrations/${name}.sql`, import.meta.url)).text()))

// D1 transport only. Run the original conditional mutations, trigger and sweep.
function authority(sql: Database): QuotaDatabase {
  for (const migration of schema) sql.exec(migration)
  return {
    prepare(query) {
      const stmt = sql.query(query)
      return { bind(...values) {
        const args = values as SQLQueryBindings[]
        return {
          async first<T>() { return stmt.get(...args) as T | null },
          async all<T>() { return { results: stmt.all(...args) as T[] } },
          async run() { return { meta: { changes: stmt.run(...args).changes } } },
        }
      } }
    },
    async batch(statements) {
      sql.exec("BEGIN")
      try {
        const results = []
        for (const statement of statements) results.push(await statement.run())
        sql.exec("COMMIT")
        return results
      } catch (error) {
        sql.exec("ROLLBACK")
        throw error
      }
    },
  }
}

function conversation(tenantID: string, index: number) {
  const data = new Map<string, unknown>()
  const storage: KeyValueStorage = {
    async get<T>(key: string) { return structuredClone(data.get(key)) as T | undefined },
    async put(key, value) { data.set(key, structuredClone(value)) },
    async delete(key) { return data.delete(key) },
  }
  return {
    tenantID, storage, store: new ConversationStore(storage), sent: 0, done: 0,
    id(sequence: number) { return `${tenantID}-${index}-${sequence}` },
  }
}

async function enqueue(store: ConversationStore, id: string, now: number) {
  const turn = { id, queueID: id, digest: id, delivery: "queue", state: "queued", acceptedAt: now } as const
  const { entry, plan } = conversationAdmissionsBackend.admissionEnqueuePrepare<QueuedMessage>({
    id, planNow: now, entryNow: now, text: id, slack: null, options: { turn }, queueLimit: DEFAULT_QUEUE_CAPACITY,
  })
  assert.equal((await store.enqueue(entry, plan.queueLimit)).kind, "enqueued")
  assert.equal((await store.beginTurn(turn)).kind, "created")
  return performance.now()
}

async function settle(store: ConversationStore, id: string, now: number) {
  const day = new Date(now).toISOString().slice(0, 10)
  await store.ensureBudgetReservation(id, id)
  assert(await store.setBudgetReservationDate(id, day, id))
  assert(await store.markBudgetReservationDispatched(id, day, undefined, { queueID: id }))
  assert.equal((await store.getTurn(id))?.state, "dispatched")
  await store.settleTurnRecord(id, false)
  assert.equal((await store.getTurn(id))?.state, "completed")
  assert(await store.clearBudgetReservation(id, day))
}

async function run(sql: Database, factor: number, tenants: string[], turns: number) {
  const db = authority(sql)
  let now = 1_800_000_000_000
  await setAccountQuotaPolicy(db, { maxContainers: cap }, { now })
  for (const tenant of tenants) {
    sql.run("INSERT INTO tenants VALUES (?, ?, ?, ?)", [tenant, tenant, tenant, now])
    sql.run("INSERT INTO agents (id, tenant_id, name, created_at) VALUES (?, ?, ?, ?)", [tenant, tenant, tenant, now])
    await setTenantQuotaPolicy(db, tenant, { maxContainers: cap }, { now })
  }
  const width = cap * factor
  assert(Number.isInteger(width))
  const lanes = Array.from({ length: width }, (_, i) => tenants.map(t => conversation(t, i))).flat()
  const total = lanes.length * turns
  const queued = new Map<string, number>()
  const waits = new Map(tenants.map(t => [t, [] as number[]] as const))
  const completion: number[] = [], acquire: number[] = [], occupancy: number[] = [], age: number[] = []
  let refused = 0, wave = 0
  const start = performance.now()
  async function admit(pending: typeof lanes) {
    for (const lane of pending) {
      while (lane.sent < Math.min(turns, lane.done + 2)) {
        const id = lane.id(lane.sent++)
        queued.set(id, await enqueue(lane.store, id, now))
      }
    }
    const grants = []
    for (const lane of pending) {
      const id = lane.id(lane.done)
      const summary = recoveryQueueSummary(await lane.store.recoveryState())
      assert.equal(summary.head?.id, id)
      assert.equal(summary.depth, lane.sent - lane.done)
      const identity = { tenantID: lane.tenantID, agentID: lane.tenantID, leaseID: id }
      const before = performance.now()
      const result = await acquireQuotaLease(db, identity, { now })
      acquire.push(performance.now() - before)
      if (result.kind === "refused") {
        assert.equal(result.refusal.quota.limit, "containers")
        assert.equal(grants.length, cap)
        refused++
        continue
      }
      assert(result.kind === "granted", JSON.stringify(result))
      assert(!result.refreshed && result.active.account === grants.length + 1 && result.active.account <= cap)
      grants.push({ lane, identity, lease: result.lease })
    }
    assert.equal(grants.length, Math.min(cap, pending.length))
    return grants
  }

  while (completion.length < total) {
    assert(wave <= total, "drain stalled")
    const order = lanes.slice(wave % lanes.length).concat(lanes.slice(0, wave % lanes.length))
    const pending = order.filter(lane => lane.done < turns)
    const grants = await admit(pending)
    occupancy.push(grants.length)
    const first = grants[0]
    if (tenants.length > 1) {
      const other = tenants.find(t => t !== first.lane.tenantID)
      assert(other)
      assert.deepEqual(await releaseQuotaLease(db, {
        tenantID: other, agentID: other, leaseID: first.identity.leaseID,
      }, { now }), { kind: "released", released: false })
    }
    // One pre-dispatch crash per case. Reopen the same storage after TTL expiry.
    now += CAPACITY_RETRY_MS
    for (const { lane, identity, lease } of grants) {
      if (!wave && lane === first.lane) continue
      assert.equal((await renewQuotaLease(db, identity, { now })).kind, "renewed")
      const id = identity.leaseID
      const entered = queued.get(id)
      assert(entered !== undefined)
      const samples = waits.get(lane.tenantID)
      assert(samples)
      samples.push(performance.now() - entered)
      await settle(lane.store, id, now)
      assert.deepEqual(await releaseQuotaLease(db, identity, { now: now + 1 }), { kind: "released", released: true })
      age.push(now + 1 - lease.acquiredAt)
      completion.push(performance.now() - entered)
      assert(queued.delete(id))
      lane.done++
    }
    now++
    if (!wave) {
      now = first.lease.expiresAt
      assert.deepEqual(await sweepExpiredQuotaLeases(db, { now }), { kind: "ok", expired: 1 })
      age.push(now - first.lease.acquiredAt)
      first.lane.store = new ConversationStore(first.lane.storage)
    }
    assert.deepEqual(sql.query("SELECT count(*) AS n FROM quota_leases").get(), { n: 0 })
    wave++
  }
  const elapsedMs = performance.now() - start
  assert.equal(queued.size, 0)
  for (const lane of lanes) {
    const state = await lane.store.recoveryState()
    assert.equal(lane.done, turns)
    assert.equal(recoveryQueueSummary(state).depth, 0)
    assert(!state.budgetReservation)
  }
  assert.deepEqual(sql.query("SELECT sum(duration_ms) AS ms FROM container_minute_intervals").get(),
    { ms: age.reduce((a, b) => a + b, 0) })
  return {
    factorPerTenant: factor, conversations: lanes.length, turnsPerConversation: turns, refused,
    completed: completion.length, abandoned: queued.size, recovered: 1, elapsedMs,
    turnsPerSecond: total * 1000 / elapsedMs, acquireMs: stats(acquire),
    queueMs: stats([...waits.values()].flat()), queueMsByTenant: Object.fromEntries([...waits].map(([t, w]) => [t, stats(w)])),
    completionMs: stats(completion), occupiedSlotsPerWave: stats(occupancy), simulatedLeaseAgeMs: stats(age),
    wasmBytes: wasm.memory.buffer.byteLength,
  }
}

console.log(JSON.stringify({ bun: Bun.version, arch: process.arch, cap, source: "defaultSettings({}).maxContainers",
  timing: "Serial Bun/SQLite including assertions. Queue: persisted to dispatch preparation. Completion: persisted through release. Virtual lease clock; no runtime startup, D1, network or provider." }))
async function scenario(factor: number, tenants: string[], turns: number) {
  const sql = new Database(":memory:")
  try { console.log(JSON.stringify(await run(sql, factor, tenants, turns))) }
  finally { sql.close() }
}

for (const turns of [2, sustained]) {
  for (const tenants of [["alpha"], ["alpha", "beta"]]) {
    for (const factor of [.5, 1, 2, 4]) {
      await scenario(factor, tenants, turns)
    }
  }
}

async function deliveryBurst() {
  const { store, storage } = conversation("alpha", 0)
  const ids = Array.from({ length: 64 }, (_, i) => `slack:C1:${i}.0`)
  const start = performance.now()
  const claims = await Promise.all(ids.flatMap(id => [store.claimEvent(id), store.claimEvent(id)]))
  assert.deepEqual(claims, ids.flatMap(() => [true, false]))
  const reopened = new ConversationStore(storage)
  assert.equal(await reopened.claimEvent(ids[63]), false)
  const claimsMs = performance.now() - start

  const replay = new EventReplay({ eventsAfter: async () => [] }, async () => {})
  const response = await replay.open(new Request("https://offline.invalid/events"))
  assert(response.body)
  try {
    await replay.publish({ type: "assistant", text: "x".repeat(Math.abs(SLOW_SUBSCRIBER_BYTES) + 1) }, 1)
    assert(!replay.active, "slow consumer retained")
  } finally {
    await response.body.cancel()
  }
  console.log(JSON.stringify({ claims: claims.length, accepted: ids.length, claimsMs, slowConsumerDropped: true }))
}

async function workspaceStreams() {
  const snapshot = await verifyWorkspaceCheckSnapshot(await graph([{ name: "demo", content: "x".repeat(65536) }]))
  const elapsed: number[] = []
  for (let i = 0; i < 32; i++) {
    const start = performance.now()
    const { body, bytes } = streamWorkspaceCheckSnapshot(snapshot)
    let accepted = 0
    await body.pipeThrough(verifyWorkspaceCheckStream(bytes, identity => {
      assert.equal(identity.commit, snapshot.commit)
      accepted++
    })).pipeTo(new WritableStream())
    assert.equal(accepted, 1)
    elapsed.push(performance.now() - start)
  }
  console.log(JSON.stringify({ blobBytes: 65536, workspaceRoundTripMs: stats(elapsed) }))
}

await deliveryBurst()
await workspaceStreams()
