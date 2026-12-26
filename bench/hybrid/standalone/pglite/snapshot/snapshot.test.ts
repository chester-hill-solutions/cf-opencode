import { expect, test } from "bun:test"
import { readFileSync, renameSync, statSync, truncateSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fixture, recover, request, run } from "./driver"

type Result = Awaited<ReturnType<typeof run>>

function failed(result: Result, kind: string, message: RegExp) {
  expect(result.code).toBe(1)
  expect(result.events).toHaveLength(1)
  expect(result.events[0]).toMatchObject({ kind, data: { message: expect.stringMatching(message) } })
}

async function checkRetry(root: string, id: number, replayed: boolean) {
  const reply = await run(root, "commit", id)
  expect(reply.code).toBe(0)
  expect(reply.events).toHaveLength(1)
  expect(reply.events[0]).toMatchObject({ kind: "ack", data: { generation: id, row: request(id), replayed } })
  await recover(root, id)
}

const linux = test.skipIf(process.platform !== "linux")

linux("a killed writer releases its lock and only a published request survives a lost reply", async () => {
  await fixture(async root => {
    const interrupted = await run(root, "before-commit", 1, {
      async paused() {
        failed(await run(root, "commit", 1), "busy", /writer/i)
      },
    })
    expect(interrupted.signal).toBe("SIGKILL")
    expect(interrupted.events.map(e => e.kind)).toEqual(["ready"])
    await recover(root, 0)
    await checkRetry(root, 1, false)

    const lost = await run(root, "before-reply", 2)
    expect(lost.signal).toBe("SIGKILL")
    expect(lost.events.map(e => e.kind)).toEqual(["ready"])
    await recover(root, 2)
    await checkRetry(root, 2, true)
    failed(await run(root, "conflict", 2), "conflict", /intent|conflict/i)

    const acknowledged = await run(root, "after-ack", 3)
    expect(acknowledged.signal).toBe("SIGKILL")
    expect(acknowledged.events.map(e => e.kind)).toEqual(["ack", "ready"])
    expect(acknowledged.events[0]).toMatchObject({ data: { generation: 3, row: request(3), replayed: false } })
    await recover(root, 3)
    await checkRetry(root, 3, true)
  })
}, 150_000)

linux("injected write and sync failures never send an acknowledgement", async () => {
  await fixture(async root => {
    await checkRetry(root, 1, false)
    for (const action of ["enospc", "sync-error"] as const) {
      failed(await run(root, action, 2), "rejected", /not committed|rejected/i)
      await recover(root, 1)
    }
    const uncertain = await run(root, "dir-sync-error", 2)
    failed(uncertain, "unknown", /check.*original/i)
    expect(uncertain.events[0]?.data).toMatchObject({ key: "op-2" })
    // The kernel remains alive. The rename is visible, so resolve the original ID first.
    await recover(root, 2)
    await checkRetry(root, 2, true)
  })
}, 120_000)

linux("reopening never accepts a stale, missing or corrupt generation as an empty store", async () => {
  await fixture(async root => {
    const head = join(root, "CURRENT")
    const old = readFileSync(head)
    await checkRetry(root, 1, false)
    const latest = readFileSync(head)
    writeFileSync(head, old)
    failed(await run(root, "read"), "restore", /restore/i)
    renameSync(head, head + ".saved")
    failed(await run(root, "read"), "restore", /restore/i)
    renameSync(head + ".saved", head)
    writeFileSync(head, latest)
    const archive = join(root, "1.tar")
    renameSync(archive, archive + ".saved")
    failed(await run(root, "read"), "restore", /restore/i)
    renameSync(archive + ".saved", archive)
    await recover(root, 1)
    truncateSync(archive, 32)
    failed(await run(root, "commit", 2), "restore", /restore/i)
    expect(readFileSync(head)).toEqual(latest)
  })
}, 100_000)

linux("a kill after linking a generation but before advancing CURRENT requires reconciliation", async () => {
  await fixture(async root => {
    const stopped = await run(root, "before-pointer", 1)
    expect(stopped.signal).toBe("SIGKILL")
    expect(stopped.events.map(e => e.kind)).toEqual(["ready"])
    const current = readFileSync(join(root, "CURRENT"))
    expect(JSON.parse(current.toString()).generation).toBe(0)
    expect(statSync(join(root, "1.tar")).size).toBeGreaterThan(0)
    failed(await run(root, "read"), "restore", /restore/i)
    failed(await run(root, "commit", 1), "restore", /restore/i)
    failed(await run(root, "init", 0), "restore", /restore/i)
    expect(readFileSync(join(root, "CURRENT"))).toEqual(current)
  })
}, 90_000)

linux("a lost batch reply identifies the affected key and cleanup cannot retract an acknowledgement", async () => {
  await fixture(async root => {
    const lost = await run(root, "reply-error", 1, { count: 2 })
    expect(lost.code).toBe(1)
    expect(lost.events.map(e => e.kind)).toEqual(["ack", "unknown"])
    expect(lost.events[0]?.data).toMatchObject({ row: request(1) })
    expect(lost.events[1]?.data).toMatchObject({ key: "op-2", message: expect.stringMatching(/check.*original/i) })
    await recover(root, 2)
    await checkRetry(root, 2, true)

    const cleanup = await run(root, "cleanup-error", 3)
    expect(cleanup.code).toBe(1)
    expect(cleanup.events.map(e => e.kind)).toEqual(["ack", "cleanup"])
    expect(cleanup.events[0]?.data).toMatchObject({ row: request(3) })
    expect(cleanup.events[1]?.data).toMatchObject({ key: "op-3", message: expect.stringMatching(/still stands/i) })
    await recover(root, 3)
  })
}, 90_000)
