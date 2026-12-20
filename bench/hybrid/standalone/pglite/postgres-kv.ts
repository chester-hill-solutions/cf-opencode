import { deferForeignKeyFailure, initializePair, scope } from "./pair-store"
import { PGlite, type Transaction } from "@electric-sql/pglite"
import { encodeLedgerValue } from "../../../../scripts/standalone-workspace-ledger"
import type { StandaloneConversationTransaction as KV } from "../../../../scripts/standalone-conversation-storage"

// Parent waits for child death before reopen; no directory lock here.
export async function openFixtureLedger(path: string, initialize = false) {
  const db = await PGlite.create(path, { relaxedDurability: false })
  if (initialize) await initializePair(db)
  return {
    transaction<T>(run: (tx: KV, rejectCommit: () => Promise<unknown>) => Promise<T>) {
      return db.transaction(tx => run(postgresKV(tx, scope), () => deferForeignKeyFailure(tx)))
    },
    close: () => db.close(),
  }
}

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
        ON CONFLICT(scope,key) DO UPDATE SET value=excluded.value`, [scope, key, encodeLedgerValue(value)])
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
