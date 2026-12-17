import { expect } from "bun:test"
import type { Transaction } from "@electric-sql/pglite"
import type { StandaloneConversationTransaction as KV } from "../../../../scripts/standalone-conversation-storage"
import { readNativeWriterProof, saveNativeWriterProof, type NativeWriterProofRef } from "../../../../src/conversation/native-writer-proof-store"

// Test-only binding of the existing callback shape to one borrowed transaction.
// No database lifecycle, queue, generation or commit authority here.
export function postgresKV(tx: Transaction, scope: string): KV {
  return {
    async get<T>(key: string) {
      const { rows } = await tx.query<{ value: T }>("SELECT value FROM kv WHERE scope=$1 AND key=$2", [scope, key])
      return rows[0]?.value
    },
    async put(key, value) {
      await tx.query(`INSERT INTO kv(scope,key,value) VALUES ($1,$2,$3)
        ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scope, key, JSON.stringify(value)])
    },
    async delete(key) {
      const result = await tx.query("DELETE FROM kv WHERE scope=$1 AND key=$2", [scope, key])
      return result.affectedRows === 1
    },
    async list<T>({ prefix = "", limit = 256 } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new RangeError("Invalid list limit")
      const { rows } = await tx.query<{ key: string; value: T }>(`
        SELECT key,value FROM kv WHERE scope=$1 AND starts_with(key,$2)
        ORDER BY key COLLATE "C" LIMIT $3`, [scope, prefix, limit + 1])
      if (rows.length > limit) throw new Error(`list cap exceeded (${limit})`)
      return new Map(rows.map(row => [row.key, row.value]))
    },
  }
}

export type ScopedKV = <T>(scope: string, run: (tx: KV) => Promise<T>) => Promise<T>
const prefix = "usage:🧪%_"
const first = prefix + "Z"
const second = prefix + "a"
const requestID = "11111111-1111-4111-8111-111111111111"
const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i))
const iso = "2026-12-16T12:34:56.789Z"
const payload = { at: Date.parse(iso), iso, optional: null, contentBase64: bytes.toString("base64") }

async function seed(tx: KV) {
  expect(await tx.get(first)).toBeUndefined()
  await tx.put(second, "before")
  await tx.put(second, payload)
  await tx.put(first, null)
  await tx.put("usage:🧪X_", "percent decoy")
  await tx.put("usage:🧪%X", "underscore decoy")
  await tx.put("discard", 0)
  expect(await tx.delete("discard")).toBe(true)
  expect(await tx.delete("discard")).toBe(false)
  expect(await tx.get(first)).toBeNull()
  expect(await tx.get(second)).toEqual(payload)
  const ref = await saveNativeWriterProof(tx, requestID, payload)
  await tx.put("ref", ref)
  return tx
}

async function expired(tx: KV) {
  await expect(tx.get(first)).rejects.toThrow()
  await expect(tx.put(first, "late")).rejects.toThrow()
  await expect(tx.delete(second)).rejects.toThrow()
  await expect(tx.list({ prefix })).rejects.toThrow()
}

export async function exercise(kv: ScopedKV, scope: string, other: string) {
  const [finished] = await Promise.all([
    kv(scope, seed),
    kv(other, async tx => { await tx.put(first, "sibling") }),
  ])
  await expired(finished)

  // Two concurrent read-modify-write callbacks must serialize, not lose an update.
  const increment = () => kv(scope, async tx => {
    const next = (await tx.get<number>("counter") ?? 0) + 1
    await tx.put("counter", next)
    return next
  })
  expect((await Promise.all([increment(), increment()])).sort()).toEqual([1, 2])

  await expect(kv(scope, async tx => {
    for (let i = 0; i < 257; i++) await tx.put("bulk:" + i, i)
    expect((await tx.list({ prefix: "bulk:", limit: 1000 })).size).toBe(257)
    return tx.list({ prefix: "bulk:" })
  })).rejects.toThrow("list cap exceeded (256)")
  for (const limit of [0, 1.5, 1001]) {
    await expect(kv(scope, tx => tx.list({ prefix, limit }))).rejects.toThrow(RangeError)
  }
  await expect(kv(scope, async tx => {
    await tx.put("overflow", true)
    return tx.list({ prefix, limit: 1 })
  })).rejects.toThrow("list cap exceeded (1)")

  let rolledBack: KV | undefined
  await expect(kv(scope, async tx => {
    rolledBack = tx
    expect(await tx.delete(first)).toBe(true)
    expect(await tx.get(first)).toBeUndefined()
    await tx.put(second, "changed")
    await tx.put("inserted", true)
    throw new Error("abort synthetic mutation")
  })).rejects.toThrow("abort synthetic mutation")
  if (!rolledBack) throw new Error("Missing rollback handle")
  await expired(rolledBack)

  // Exercise the real consumer's strict schema check, not a database version cast.
  for (const schemaVersion of [2, "1"]) {
    await expect(kv(scope, async tx => {
      const ref = await tx.get<NativeWriterProofRef>("ref")
      await tx.put("ref", { ...ref, schemaVersion })
      return readNativeWriterProof(tx, requestID, await tx.get("ref"))
    })).rejects.toThrow("Invalid native writer proof reference")
  }
}

export async function verifyReopened(kv: ScopedKV, scope: string, other: string) {
  await kv(scope, async tx => {
    expect([...(await tx.list({ prefix, limit: 2 }))]).toEqual([[first, null], [second, payload]])
    expect(await tx.get(first)).toBeNull()
    const stored = await tx.get<typeof payload>(second)
    if (!stored) throw new Error("Missing payload after reopen")
    expect(stored).toEqual(payload)
    expect(Buffer.from(stored.contentBase64, "base64")).toEqual(bytes)
    expect(await tx.get("counter")).toBe(2)
    expect((await tx.list({ prefix: "bulk:" })).size).toBe(0)
    for (const key of ["discard", "overflow", "inserted"]) expect(await tx.get(key)).toBeUndefined()
    const proof = await readNativeWriterProof(tx, requestID, await tx.get("ref"))
    expect(proof).toEqual(payload)
  })
  await kv(other, async tx => {
    expect([...(await tx.list({ prefix }))]).toEqual([[first, "sibling"]])
    expect(await tx.get(second)).toBeUndefined()
    expect(await tx.get("ref")).toBeUndefined()
  })
}
