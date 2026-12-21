import assert from "node:assert/strict"
import type { MemoryServices } from "../../src/conversation/memory-port"

export async function exerciseNoteTransactions(memory: MemoryServices) {
  const [first, second, personal] = await Promise.all([
    memory.remember("team", "first"), memory.remember("team", "second"),
    memory.remember("user", "private", "U1"),
  ])
  assert(first.ok && second.ok && personal.ok)
  const { team, user } = await memory.context("U1")
  assert.deepEqual(team.map(entry => entry.id).sort(), [first.entry.id, second.entry.id].sort())
  assert.deepEqual(user, [personal.entry])
  assert.deepEqual((await memory.context("U2")).user, [])
  const old = team[0]
  assert(old)
  const selection = { scope: "team", index: 1, expectedId: old.id } as const
  assert.deepEqual(await memory.forget(selection), { ok: true, entry: old })
  assert.equal((await memory.forget(selection)).ok, false)
  const retained = { team: team.slice(1), user }
  assert.deepEqual(await memory.context("U1"), retained)
  return retained
}
