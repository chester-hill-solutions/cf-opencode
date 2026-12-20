import { expect, test } from "bun:test"
import { RuntimeUseGate } from "../src/conversation/runtime-gate"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { openStandaloneWorkspaceOwnership } from "../scripts/standalone-workspace-ownership"
import { openAdmission } from "./fixtures/standalone-admission"
import { fixture, health, turn } from "./fixtures/standalone-idle"
import { fakeClient, type ClientOptions } from "./fixtures/runtime-quiescence"

type Fixture = Awaited<ReturnType<typeof fixture>>
async function start(f: Fixture, options: ClientOptions = {}) {
  const { client, calls } = fakeClient(options)
  const gate = new RuntimeUseGate()
  const conversationID = f.handle.scopeID
  const state = { generation: "warm-1", snapshotID: "a".repeat(64), blockers: [] as string[] }
  const host = await openAdmission(f.root, conversationID, { idleProbe: {
    turn, gate, client, conversationID, runtimeGeneration: state.generation, getRuntimeGeneration: async () => state.generation,
  } }, { async fetch(input) {
    const { pathname, searchParams } = new URL(input instanceof Request ? input.url : input)
    if (pathname !== "/usage/cutover" || searchParams.get("conversationID") !== conversationID) throw new Error("Unexpected Settings call")
    return Response.json({ conversationID, snapshotID: state.snapshotID, rows: [], holds: [], legacyRows: [], blockers: state.blockers })
  } })
  await host.startup
  return { host, state, calls, gate, [Symbol.asyncDispose]: () => host.close() }
}

test("idle probe timer returns only a digest and never closes a sibling service or acknowledges container idle", async () => {
  await using f = await fixture()
  await using p = await start(f)
  const probe = p.host.scheduleIdleProbe(Date.now() + 30)
  expect(await probe.result).toEqual({ kind: "observed", digest: expect.stringMatching(/^[a-f0-9]{64}$/) })
  expect(await probe.wakeOnce()).toBe(false)
  expect(p.calls).toEqual(["wait", "session.get", "context", "inbox", "permissions", "forms.list"])
  expect(await health(f.service.origin)).toBe("ok")
  await expect(standaloneSessionJobs(f.handle.storage).schedule("container:idle", 0)).rejects.toThrow("Unsupported")
})

test("idle probe rejects trailing unknown work and replaced workspace ownership before native reads", async () => {
  await using f = await fixture()
  await using p = await start(f)
  await f.handle.storage.put("zzz:unresolved", { outcome: "unknown" })
  expect(await p.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
  await f.handle.storage.delete("zzz:unresolved")
  await f.workspace.bindTurn({ ...turn, operationID: "other" })
  expect(await p.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
  expect(p.calls).toEqual([])
})

test.each(["runtime", "ledger", "generation", "usage", "retirement"])("idle probe vetoes %s change during native wait", async fault => {
  await using f = await fixture()
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  await using p = await start(f, { wait: async () => { started.resolve(); await resume.promise } })
  const probe = p.host.scheduleIdleProbe(0)
  const first = probe.wakeOnce()
  await started.promise
  expect(await probe.wakeOnce()).toBe(false)
  let demand: Promise<void> | undefined
  if (fault === "runtime") demand = p.gate.use(() => {})
  if (fault === "ledger") {
    await f.handle.storage.put("zzz:work", true)
    await f.handle.storage.delete("zzz:work")
  }
  if (fault === "generation") p.state.generation = "warm-2"
  if (fault === "usage") p.state.snapshotID = "b".repeat(64)
  if (fault === "retirement") await p.host.close()
  resume.resolve()
  expect(await first).toBe(false)
  expect(await probe.result).toEqual({ kind: "unverified" })
  await demand
  expect(p.calls.filter(call => call === "wait")).toHaveLength(1)
  expect(await health(f.service.origin)).toBe("ok")
})

test("idle probe rejects unresolved usage, mismatched runtime and pending native work", async () => {
  await using f = await fixture()
  await using p = await start(f, { inbox: [{ id: "pending" }] })
  p.state.blockers.push("unknown")
  expect(await p.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
  p.state.blockers.length = 0
  p.state.generation = "unrelated"
  expect(await p.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
  expect(p.calls).toEqual([])
  p.state.generation = "warm-1"
  expect(await p.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
  expect(p.calls).toContain("inbox")
})

test("idle probe restart retires old delivery and requires a fresh opt-in and binding", async () => {
  await using f = await fixture()
  const p = await start(f)
  const stale = p.host.scheduleIdleProbe(Date.now() + 60_000)
  await p.host.close()
  await f.handle.close()
  expect(await stale.result).toEqual({ kind: "unverified" })
  const next = await f.open()
  try {
    const disabled = await openAdmission(f.root, next.scopeID, {})
    try {
      await disabled.startup
      expect(() => disabled.scheduleIdleProbe(0)).toThrow("unsupported")
    } finally { await disabled.close() }
    await using fresh = await start(f)
    expect(await stale.wakeOnce()).toBe(false)
    expect(await fresh.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
    expect(fresh.calls).toEqual([])
    const owner = await openStandaloneWorkspaceOwnership(next)
    await owner.bindTurn(turn)
    const probe = fresh.host.scheduleIdleProbe(0)
    expect(await probe.wakeOnce()).toBe(true)
    expect(await probe.wakeOnce()).toBe(false)
    expect(fresh.calls.filter(call => call === "wait")).toHaveLength(1)
    expect(p.calls).toEqual([])
  } finally { await next.close() }
})

test("idle probe refuses an occupied runtime, early delivery and cancelled work", async () => {
  await using f = await fixture()
  await using p = await start(f)
  await p.gate.exclusive(async () => {
    expect(await p.host.scheduleIdleProbe(0).result).toEqual({ kind: "unverified" })
  })
  const early = p.host.scheduleIdleProbe(Date.now() + 60_000)
  expect(await early.wakeOnce()).toBe(false)
  expect(() => p.host.scheduleIdleProbe(0)).toThrow("unavailable")
  early.cancel()
  expect(await early.wakeOnce()).toBe(false)
  expect(await early.result).toEqual({ kind: "unverified" })
  expect(p.calls).toEqual([])
})
