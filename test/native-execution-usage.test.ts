import { describe, expect, it } from "vitest"
import type { WorkspaceCheckTurnOwner } from "../src/conversation/workspace-checks"
import { NativeExecutionUsage, nativeExecutionCharge } from "../src/conversation/native-execution-usage"
import type { NativeExecutionSample } from "../src/conversation/native-execution-usage"

interface TestStorage {
  get<T>(key: string): Promise<T | undefined>
  get<T>(keys: string[]): Promise<Map<string, T>>
  put<T>(key: string, value: T): Promise<void>
  transaction<T>(callback: (tx: TestStorage) => Promise<T>): Promise<T>
}

function memoryStorage() {
  const values = new Map<string, unknown>()
  let tail = Promise.resolve()
  let batchReads = 0
  let writes = 0
  const storage: TestStorage = {
    async get<T>(key: string | string[]): Promise<T | undefined | Map<string, T>> {
      if (Array.isArray(key)) {
        batchReads++
        return new Map(key.flatMap(item => values.has(item) ? [[item, values.get(item) as T]] : []))
      }
      return values.get(key) as T | undefined
    },
    async put<T>(key: string, value: T) { writes++; values.set(key, structuredClone(value)) },
    async transaction<T>(callback: (tx: TestStorage) => Promise<T>): Promise<T> {
      const prior = tail
      let unlock!: () => void
      tail = new Promise<void>(resolve => { unlock = resolve })
      await prior
      try { return await callback(storage) } finally { unlock() }
    },
  }
  return {
    storage: storage as never,
    values,
    batchReads: () => batchReads,
    writes: () => writes,
  }
}

function owner(turnID = "turn_usage_1", overrides: Partial<WorkspaceCheckTurnOwner> = {}): WorkspaceCheckTurnOwner {
  return {
    turnID, sessionID: "ses_usage_1", operationID: "op_usage_1", revisionID: "rev_usage_1",
    ...overrides,
  }
}

const measured: NativeExecutionSample = {
  state: "measured", startedAt: 10_000, stoppedAt: 10_275,
  machineIdentitySHA256: "a".repeat(64), receiptSHA256: "b".repeat(64),
}

describe("native execution usage journal", () => {
  it("projects pending, not-started, and measured samples without inventing rates", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const turn = owner()

    await usage.record(turn, "req_usage_1", { state: "pending" })
    expect(await usage.get(turn.turnID)).toEqual({ state: "pending", starts: null, activeMs: null, costUSD: null })
    await usage.record(turn, "req_usage_1", { state: "not_started" })
    expect(await usage.get(turn.turnID)).toEqual({ state: "not_started", starts: 0, activeMs: 0, costUSD: 0 })

    const measuredTurn = owner("turn_usage_2", { sessionID: "ses_usage_2", operationID: "op_usage_2", revisionID: "rev_usage_2" })
    await usage.record(measuredTurn, "req_usage_2", measured)
    expect(await usage.get(measuredTurn.turnID)).toEqual({ state: "measured", starts: 1, activeMs: 275, costUSD: null })
  })

  it("keeps terminal samples immutable and ignores stale pending duplicates", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const turn = owner()
    await usage.record(turn, "req_usage_1", measured)
    expect(fixture.writes()).toBe(2)
    await usage.record(turn, "req_usage_1", { state: "pending" })
    expect(await usage.get(turn.turnID)).toEqual({ state: "measured", starts: 1, activeMs: 275, costUSD: null })
    await usage.record(turn, "req_usage_1", measured)
    await expect(usage.record(turn, "req_usage_1", { ...measured, stoppedAt: 10_276 })).rejects.toThrow(/terminal execution sample changed/)
    await expect(usage.record(turn, "req_usage_1", { state: "not_started" })).rejects.toThrow(/terminal execution sample changed/)
    expect(fixture.writes()).toBe(2)
  })

  it("binds one request and exact owner to one turn under concurrent records", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const first = owner("turn_usage_a")
    const second = owner("turn_usage_b", { sessionID: "ses_usage_b", operationID: "op_usage_b", revisionID: "rev_usage_b" })

    const outcomes = await Promise.allSettled([
      usage.record(first, "req_shared", { state: "pending" }),
      usage.record(second, "req_shared", { state: "pending" }),
    ])
    expect(outcomes.filter(value => value.status === "fulfilled")).toHaveLength(1)
    expect(outcomes.filter(value => value.status === "rejected")).toHaveLength(1)
    const accepted = await usage.get(first.turnID) ?? await usage.get(second.turnID)
    expect(accepted?.state).toBe("pending")

    const acceptedOwner = outcomes[0].status === "fulfilled" ? first : second
    await expect(usage.record(acceptedOwner, "req_other", { state: "pending" })).rejects.toThrow(/another native request/)
    await expect(usage.record({ ...acceptedOwner, operationID: "op_changed" }, "req_shared", measured))
      .rejects.toThrow(/another native request|another turn grant|disagree/)
  })

  it("reads multiple turns in one batch and omits missing rows", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const first = owner("turn_usage_a")
    const second = owner("turn_usage_b", { sessionID: "ses_usage_b", operationID: "op_usage_b", revisionID: "rev_usage_b" })
    await usage.record(first, "req_a", { state: "not_started" })
    await usage.record(second, "req_b", measured)

    expect(await usage.getMany([first.turnID, second.turnID, "turn_missing", first.turnID])).toEqual(new Map([
      [first.turnID, { state: "not_started", starts: 0, activeMs: 0, costUSD: 0 }],
      [second.turnID, { state: "measured", starts: 1, activeMs: 275, costUSD: null }],
    ]))
    expect(fixture.batchReads()).toBe(1)
  })

  it("returns only the request bound to the exact owning turn", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const turn = owner("turn_usage_binding")
    await usage.record(turn, "req_bound", { state: "pending" })
    expect(await usage.getRequestBinding(turn.turnID)).toEqual({ owner: turn, requestID: "req_bound" })
    expect(await usage.getRequestBinding("turn_without_binding")).toBeUndefined()
  })

  it("rejects malformed samples, invalid times or hashes, and corrupt stored rows", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const turn = owner()
    await expect(usage.record(turn, "req", { state: "unknown" } as never)).rejects.toThrow(/unknown state/)
    await expect(usage.record(turn, "req", { ...measured, stoppedAt: 9_999 })).rejects.toThrow(/time range/)
    await expect(usage.record(turn, "req", { ...measured, receiptSHA256: "A".repeat(64) })).rejects.toThrow(/digest/)
    await expect(usage.record(turn, "req", { state: "pending", extra: true } as never)).rejects.toThrow(/unknown fields/)

    fixture.values.set("nativeExecutionUsage:v1:turn:turn_usage_corrupt", {
      schemaVersion: 1, owner: owner("turn_usage_corrupt"), requestID: "req_corrupt", sample: { state: "pending", extra: true },
    })
    await expect(usage.get("turn_usage_corrupt")).rejects.toThrow(/sample has unknown fields/)
    await expect(usage.getMany(["turn_usage_corrupt"])).rejects.toThrow(/sample has unknown fields/)
  })

  it("rejects malformed request bindings and owner changes", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const turn = owner()
    fixture.values.set("nativeExecutionUsage:v1:request:req_bad", { schemaVersion: 1, requestID: "req_bad", turnID: "different" })
    await expect(usage.record(turn, "req_bad", { state: "pending" })).rejects.toThrow(/request binding is malformed/)

    await usage.record(turn, "req_good", { state: "pending" })
    await expect(usage.record({ ...turn, revisionID: "rev_changed" }, "req_good", { state: "pending" }))
      .rejects.toThrow(/another native request|another turn grant|disagree/)
  })

  it("prices recorded active time only from a supplied rate", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const turn = owner("turn_usage_charge")
    await usage.record(turn, "req_charge", measured)
    const writes = fixture.writes()

    expect(await usage.charge(turn.turnID)).toEqual({
      turnID: turn.turnID,
      charge: { kind: "unknown", reason: "rate_unavailable" },
    })
    const rate = { activeUSDPerHour: 0.72 }
    const priced = await usage.charge(turn.turnID, rate)
    expect(priced).toEqual({
      turnID: turn.turnID,
      charge: { kind: "priced", costUSD: 275 / 3_600_000 * 0.72 },
    })
    expect(nativeExecutionCharge({ state: "measured", starts: 1, activeMs: 100, costUSD: 0.02 }))
      .toEqual({ kind: "priced", costUSD: 0.02 })
    // A replay reads the same immutable sample and writes nothing.
    expect(await usage.charge(turn.turnID, rate)).toEqual(priced)
    expect(fixture.writes()).toBe(writes)
    expect(await usage.charge("turn_usage_missing")).toBeUndefined()
    await expect(usage.charge(turn.turnID, { activeUSDPerHour: Number.NaN })).rejects.toThrow(/rate/)
    // Rate validation is lazy: summaries that need no rate never consult it.
    expect([
      nativeExecutionCharge({ state: "not_started", starts: 0, activeMs: 0, costUSD: 0 }, { activeUSDPerHour: Number.NaN }),
      nativeExecutionCharge({ state: "measured", starts: 1, activeMs: 100, costUSD: 0.02 }, { activeUSDPerHour: Number.NaN }),
    ]).toEqual([{ kind: "priced", costUSD: 0 }, { kind: "priced", costUSD: 0.02 }])
  })

  it("keeps pending machine time unknown and a confirmed no-start at zero", async () => {
    const fixture = memoryStorage()
    const usage = new NativeExecutionUsage(fixture.storage)
    const pending = owner("turn_usage_pending")
    const skipped = owner("turn_usage_skipped")
    await usage.record(pending, "req_pending", { state: "pending" })
    await usage.record(skipped, "req_skipped", { state: "not_started" })

    expect(await usage.charge(pending.turnID))
      .toMatchObject({ charge: { kind: "unknown", reason: "machine_pending" } })
    expect(await usage.charge(skipped.turnID))
      .toMatchObject({ charge: { kind: "priced", costUSD: 0 } })
  })
})
