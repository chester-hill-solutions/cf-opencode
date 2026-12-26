import type { PGlite, Transaction } from "@electric-sql/pglite"
import { deepStrictEqual } from "node:assert"
import type { pair } from "./snapshot/store"

export const scope = "conversation-one"
export const other = "conversation-two"
export type Transition = {
  expected: number
  value: ReturnType<typeof pair>
  rejectCommit: boolean
  beforeCommit(): Promise<void>
}
export type State = { key: string; receipt: string; state: string }
export type Snapshot = { generation: number; state: State | null; wake: string | null }

export function stateOf({ key, receipt, state }: ReturnType<typeof pair>): State {
  return { key, receipt, state }
}

export function checkOwner(actual: unknown, expected: number) {
  if (actual !== expected) throw new Error("stale generation")
}

export async function initializePair(db: PGlite) {
  await db.exec(`
    CREATE TABLE owners(scope text PRIMARY KEY, generation int NOT NULL);
    CREATE TABLE kv(scope text REFERENCES owners, key text, value jsonb NOT NULL, PRIMARY KEY(scope,key));
    CREATE TABLE states(scope text PRIMARY KEY REFERENCES owners, state jsonb NOT NULL);
    CREATE TABLE wakes(scope text PRIMARY KEY REFERENCES owners, wake text NOT NULL);
    CREATE TABLE fault(scope text REFERENCES owners DEFERRABLE INITIALLY DEFERRED)`)
  await db.query("INSERT INTO owners VALUES ($1,1), ($2,9)", [scope, other])
}

export function deferForeignKeyFailure(tx: Transaction) {
  return tx.exec("INSERT INTO fault VALUES ('absent')")
}

export function attemptPair(db: PGlite, { expected, value, rejectCommit, beforeCommit }: Transition) {
  return db.transaction(async tx => {
    const owner = await tx.query<{ generation: number }>("SELECT generation FROM owners WHERE scope=$1 FOR UPDATE", [scope])
    checkOwner(owner.rows[0].generation, expected)
    await tx.query("INSERT INTO states VALUES ($1,$2) ON CONFLICT(scope) DO UPDATE SET state=excluded.state", [scope, JSON.stringify(stateOf(value))])
    await tx.query("INSERT INTO wakes VALUES ($1,$2) ON CONFLICT(scope) DO UPDATE SET wake=excluded.wake", [scope, value.wake])
    if (rejectCommit) await deferForeignKeyFailure(tx)
    const { rows } = await tx.query<{ state: State; wake: string }>(
      "SELECT state, wake FROM states JOIN wakes USING(scope) WHERE scope=$1", [scope])
    deepStrictEqual(rows, [{ state: stateOf(value), wake: value.wake }])
    await beforeCommit()
    return rows[0]
  })
}
