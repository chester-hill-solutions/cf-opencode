import { expect, test } from "bun:test"
import { SessionOwnerError, verifySessionOwner } from "../src/conversation/session-owner"

class MemoryDurableStorage {
  readonly values = new Map<string, unknown>()
  writes = 0

  async transaction<T>(callback: (txn: {
    get<TValue = unknown>(key: string): Promise<TValue | undefined>
    list<TValue = unknown>(): Promise<Map<string, TValue>>
    put<TValue>(key: string, value: TValue): Promise<void>
  }) => Promise<T>): Promise<T> {
    const txn = {
      get: async <TValue>(key: string) => structuredClone(this.values.get(key)) as TValue | undefined,
      list: async <TValue>() => structuredClone(this.values) as Map<string, TValue>,
      put: async <TValue>(key: string, value: TValue) => {
        this.writes++
        this.values.set(key, structuredClone(value))
      },
    }
    return callback(txn)
  }
}

test("claims only an empty object and allows the embedded marker after restart", async () => {
  const storage = new MemoryDurableStorage()

  await verifySessionOwner(storage, true)
  expect([...storage.values]).toEqual([["conversation:session-owner", { schemaVersion: 1, owner: "embedded" }]])
  expect(storage.writes).toBe(1)

  await verifySessionOwner(storage, true)
  expect(storage.writes).toBe(1)
})

test("an unmarked native workspace remains native and cannot be claimed by embedded", async () => {
  const storage = new MemoryDurableStorage()
  storage.values.set("session", { id: "native-session" })
  storage.values.set("budgetReservation", { reservationID: "held", dispatched: true })
  const before = structuredClone([...storage.values])

  await verifySessionOwner(storage, false)
  expect(storage.writes).toBe(0)
  await expect(verifySessionOwner(storage, true)).rejects.toBeInstanceOf(SessionOwnerError)
  expect([...storage.values]).toEqual(before)
  expect(storage.writes).toBe(0)
})

test("malformed, unknown, and future owner markers are rejected without writes", async () => {
  for (const marker of [null, "embedded", { owner: "embedded" }, { schemaVersion: 2, owner: "embedded" }, { schemaVersion: 1, owner: "native" }, { schemaVersion: 1, owner: "embedded", extra: true }]) {
    const storage = new MemoryDurableStorage()
    storage.values.set("conversation:session-owner", marker)
    storage.values.set("session", { id: "retained" })
    const before = structuredClone([...storage.values])

    await expect(verifySessionOwner(storage, true)).rejects.toBeInstanceOf(SessionOwnerError)
    await expect(verifySessionOwner(storage, false)).rejects.toBeInstanceOf(SessionOwnerError)
    expect([...storage.values]).toEqual(before)
    expect(storage.writes).toBe(0)
  }
})

test("embedded marker cannot be switched back to the native host", async () => {
  const storage = new MemoryDurableStorage()
  await verifySessionOwner(storage, true)
  const before = structuredClone([...storage.values])

  await expect(verifySessionOwner(storage, false)).rejects.toBeInstanceOf(SessionOwnerError)
  expect([...storage.values]).toEqual(before)
  expect(storage.writes).toBe(1)
})
