import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { locked, migrate } from "../standalone/pglite/owner.ts"
import { initializePair, scope } from "../standalone/pglite/pair-store.ts"
import { postgresKV } from "../standalone/pglite/postgres-kv.ts"

// #457 owns the directory descriptor and connection for the entire callback.
// The workspace generation and pending edit share its existing scoped KV.
export async function withLockedLedger(root, marker, run) {
  if (!run) {
    await writeFile(join(root, "marker"), marker, { flag: "wx", mode: 0o600 })
    return locked(root, marker, true, async db => {
      await initializePair(db)
      // Same v1 bootstrap as the #457 owner; reopen must accept the schema.
      await db.exec("CREATE TABLE revisions(version int PRIMARY KEY); INSERT INTO revisions VALUES (1)")
      assert.equal(await migrate(db), true)
    })
  }
  return locked(root, marker, false, db => run({
    transaction: callback => db.transaction(tx => callback(postgresKV(tx, scope))),
  }))
}

// Run in a separate process while the first owner is paused before HEAD.
// A timeout, a missing flock helper or any other open failure fails the case.
export function requireBusy(root, marker) {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", import.meta.path], {
    env: { HOME: root }, stdin: Buffer.from(JSON.stringify({ root, marker })), timeout: 5000,
  })
  assert.equal(child.exitCode, 0, child.stderr.toString())
  const outcome = child.stdout.toString().trim()
  assert.equal(outcome, "busy")
  return outcome
}

if (import.meta.main) {
  const { root, marker } = await Bun.stdin.json()
  await assert.rejects(locked(root, marker, false, async () => assert.fail("second directory owner")),
    { message: /^Controller busy\./ })
  console.log("busy")
}
