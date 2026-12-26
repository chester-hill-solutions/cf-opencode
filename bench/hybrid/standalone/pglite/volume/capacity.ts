import { deepStrictEqual, equal, rejects } from "node:assert/strict"
import { closeSync, mkdirSync, openSync, statfsSync, unlinkSync, writeSync } from "node:fs"
import { guard } from "./guard"

// The Docker command stages the ledger with its repository-relative imports
// intact. Run the same private 112 MiB /tmp checks in both processes.
guard()
const staged = "/tmp/bench/hybrid/standalone/pglite/journal/controller.ts"
const { openController, provisionController }: typeof import("../journal/controller") = await import(staged)
const root = "/tmp/port-journal-Full456"
const first = { key: "op-1", intent: "reserve-1", receipt: "receipt-1", wake: "wake-1", state: "held" }
const pad = root + "/pad"

function fill() {
  const fd = openSync(pad, "wx", 0o600)
  try {
    const block = Buffer.alloc(64 * 1024, 1)
    for (let i = 0; i < 1792; i++) writeSync(fd, block)
    throw new Error("Did not reach the tmpfs limit")
  } catch (error) {
    equal((error as NodeJS.ErrnoException).code, "ENOSPC")
    equal(statfsSync(root).bavail, 0)
  } finally {
    closeSync(fd)
  }
}

async function write() {
  mkdirSync(root, { mode: 0o700 })
  await provisionController(root)
  const owner = await openController(root)
  const token = owner.generation
  try {
    deepStrictEqual(await owner.reserve(token, first.key, first.intent), first)
    fill()
    await rejects(owner.reserve(token, "op-2", "reserve-2"), { code: "SQLITE_FULL" })
    unlinkSync(pad)
    await rejects(owner.events(token), /uncertain/i)
    await rejects(owner.lookup(token, first.key), /uncertain/i)
    await rejects(owner.reserve(token, "op-2", "reserve-2"), /uncertain/i)
    await rejects(openController(root), /busy/i)
  } finally {
    await owner.close()
  }
  console.log("ACK1 ENOSPC SQLITE_FULL OWNER_BLOCKED LOCK_RETAINED")
}

async function read() {
  const owner = await openController(root)
  const token = owner.generation
  try {
    deepStrictEqual(await owner.events(token), [first])
    deepStrictEqual(await owner.lookup(token, first.key), first)
    equal(await owner.lookup(token, "op-2"), undefined)
    deepStrictEqual(await owner.reserve(token, first.key, first.intent), first)
    deepStrictEqual(await owner.events(token), [first])
  } finally {
    await owner.close()
  }
  console.log("PASS PAIR1_ONLY REPLAY_MATCHED eligible=false")
}

if (process.argv[2] === "write") await write()
else if (process.argv[2] === "read") await read()
else throw new Error("Expected write or read")
