import { expect, test } from "bun:test"
import { sessionJobPolicies } from "../src/conversation/job-policies"
import { openDisposableIdleService } from "../scripts/standalone-idle-service"
import { openStandaloneWorkspaceOwnership } from "../scripts/standalone-workspace-ownership"
import { fixture, health, idle, turn } from "./fixtures/standalone-idle"

test("idle close stops only its owned listener and reports the original binding after shutdown", async () => {
  await using f = await fixture()
  expect(sessionJobPolicies["container:idle"].supported).toBe(false)
  expect(await health(f.service.origin)).toBe("ok")
  const close = await f.service.arm()
  await Bun.sleep(12)
  expect(await close()).toEqual({ serviceID: f.service.serviceID, generation: String(f.handle.fence.generation), ...turn })
  expect(await close()).toBeUndefined()
  await expect(health(f.service.origin)).rejects.toThrow()
  expect(await f.workspace.status()).toBe("active")
})

test("new listener traffic and transient sibling activity invalidate an armed close", async () => {
  await using f = await fixture()
  const close = await f.service.arm()
  expect(await health(f.service.origin)).toBe("ok")
  await Bun.sleep(12)
  expect(await close()).toBeUndefined()
  const sibling = await f.open()
  try {
    const stale = await f.service.arm()
    await sibling.storage.put("state", { ...idle, phase: "running" })
    await sibling.storage.put("state", idle)
    await Bun.sleep(12)
    expect(await stale()).toBeUndefined()
    expect(await health(f.service.origin)).toBe("ok")
  } finally { await sibling.close() }
})

test("activity queued during final idle proof vetoes shutdown before the competing write commits", async () => {
  await using f = await fixture()
  const close = await f.service.arm()
  await Bun.sleep(12)
  const attempt = close()
  const write = f.handle.storage.put("standalone:lease-renew:v1:pending", "unknown")
  expect(await attempt).toBeUndefined()
  await write
  await expect(f.service.arm()).rejects.toThrow()
  expect(await health(f.service.origin)).toBe("ok")
})

test("active work, unknown effects and replaced workspace ownership block idle close", async () => {
  await using f = await fixture()
  for (const change of [{ phase: "running" }, { pending: { ask: "session" } }, { checkpointPending: true },
    { queue: [{ id: "queued" }] }, { budgetReservation: { dispatched: true } }, { turnRetry: { delivery: { state: "unknown" } } }]) {
    await f.handle.storage.put("state", { ...idle, ...change })
    await expect(f.service.arm()).rejects.toThrow()
  }
  await f.handle.storage.put("state", idle)
  const close = await f.service.arm()
  await f.workspace.bindTurn({ ...turn, operationID: "replacement" })
  await Bun.sleep(12)
  expect(await close()).toBeUndefined()
  await expect(f.service.arm()).rejects.toThrow()
  expect(await health(f.service.origin)).toBe("ok")
})

test("idle proof cannot cross SQLite reopen or stop a replacement listener", async () => {
  await using f = await fixture()
  const close = await f.service.arm()
  await f.handle.close()
  const next = await f.open()
  try {
    expect(next.fence.generation).toBeGreaterThan(f.handle.fence.generation)
    await expect(openDisposableIdleService(next, turn, 5)).rejects.toThrow()
    const owner = await openStandaloneWorkspaceOwnership(next)
    await owner.bindTurn(turn)
    await using replacement = await openDisposableIdleService(next, turn, 5)
    await Bun.sleep(12)
    expect(await close()).toBeUndefined()
    expect(replacement.serviceID).not.toBe(f.service.serviceID)
    expect(await health(replacement.origin)).toBe("ok")
    expect(await health(f.service.origin)).toBe("ok")
  } finally { await next.close() }
})

test("idle service refuses early delivery and a pending workspace tool receipt", async () => {
  await using f = await fixture()
  await using slow = await openDisposableIdleService(f.handle, turn, 60_000)
  const early = await slow.arm()
  expect(await early()).toBeUndefined()
  await f.workspace.ledger.transaction(async tx => {
    await tx.put("workspace-tool:v1:unsettled", { result: { status: "unknown" } })
  })
  await expect(f.service.arm()).rejects.toThrow("pending work")
  expect(await health(slow.origin)).toBe("ok")
  expect(await health(f.service.origin)).toBe("ok")
})

test("idle service refuses an unknown effect sorted after every allowed ledger row", async () => {
  await using f = await fixture()
  await f.handle.storage.put("zzz:effect", { status: "unknown" })
  await expect(f.service.arm()).rejects.toThrow("Unverified disposable scope")
  expect(await health(f.service.origin)).toBe("ok")
})
