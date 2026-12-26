import { openAdmission } from "./fixtures/standalone-admission"
import { fixture as checkpointFixture } from "./fixtures/standalone-checkpoint"
import { setup as leaseFixture } from "./fixtures/standalone-lease"
import { requireQuiet, writeStandaloneCheckpoint } from "../scripts/standalone-checkpoint"
import { expect, test } from "bun:test"
import { RuntimeUseGate } from "../src/conversation/runtime-gate"
import { sessionJobPolicies } from "../src/conversation/job-policies"
import { disposableSupervisor } from "../scripts/standalone-disposable-supervisor"
import { openStandaloneWorkspaceOwnership } from "../scripts/standalone-workspace-ownership"
import { fixture, health, turn } from "./fixtures/standalone-idle"

type Fixture = Awaited<ReturnType<typeof fixture>>
const key = "standalone:disposable-stop:v1"

function setup(f: Fixture, timeout = 5000) {
  const identity = {
    executionID: crypto.randomUUID(), imageDigest: `sha256:${"a".repeat(64)}`, containerID: "b".repeat(64),
    generation: String(f.handle.fence.generation), startedAt: "2026-12-20T01:02:03.123456789Z",
  }
  const gate = new RuntimeUseGate()
  const state = { current: true, quiet: true, requests: 0, inspections: 0, lost: false, exited: false,
    before: async () => {}, after: async () => {}, observed: { ...identity }, copies: 1 }
  const exit = Promise.withResolvers<void>()
  const binding = {
    conversationID: f.handle.scopeID, turn, gate, current: () => state.current, quiescent: () => state.quiet,
    workload: {
      disposable: true as const, identity, exited: exit.promise,
      async inspect() {
        state.inspections++
        await state.before()
        const row = { ...state.observed, status: state.exited ? "exited" : "running", running: !state.exited, exitCode: 0 }
        return Array.from({ length: state.copies }, () => row)
      },
      async requestExit() {
        state.requests++
        await state.after()
        if (state.lost) throw new Error("Reply lost")
      },
    },
  }
  const supervisor = disposableSupervisor(f.handle, binding, timeout)
  return { supervisor, binding, state, exit, gate }
}

test("owned supervisor needs acknowledgement, actual exit and matching readback, then replays without a second request", async () => {
  await using f = await fixture()
  const { supervisor, state, exit } = setup(f)
  const sent = Promise.withResolvers<void>()
  state.after = async () => { sent.resolve() }
  const stopped = supervisor.stop()
  await sent.promise
  expect(await supervisor.stop()).toBe("blocked")
  expect(state.inspections).toBe(1)
  state.exited = true
  exit.resolve()
  expect(await stopped).toBe("exited")
  expect(await supervisor.stop()).toBe("exited")
  expect(state.requests).toBe(1)
  expect(state.inspections).toBe(2)
  expect(await health(f.service.origin)).toBe("ok")
  expect(sessionJobPolicies["container:idle"].supported).toBe(false)
})

test.each(["executionID", "imageDigest", "containerID", "generation", "startedAt", "ambiguous", "absent"])(
  "owned supervisor rejects conflicting %s without intervention", async change => {
    await using f = await fixture()
    const { supervisor, state } = setup(f)
    if (change === "ambiguous") state.copies = 2
    else if (change === "absent") state.copies = 0
    else Object.assign(state.observed, { [change]: {
      executionID: crypto.randomUUID(), imageDigest: `sha256:${"c".repeat(64)}`, containerID: "d".repeat(64),
      generation: "2", startedAt: "2026-12-20T01:02:04Z",
    }[change] })
    expect(await supervisor.stop()).toBe("unknown")
    expect(state.requests).toBe(0)
    expect(await f.handle.storage.get(key)).toMatchObject({ outcome: "unknown" })
  })

test.each(["retired", "busy", "demand", "owner", "ledger"])("owned supervisor vetoes %s during last inspect", async fault => {
  await using f = await fixture()
  const { supervisor, state, gate } = setup(f)
  state.before = async () => {
    if (fault === "retired") state.current = false
    if (fault === "busy") state.quiet = false
    if (fault === "demand") void gate.use(() => {})
    if (fault === "owner") await f.workspace.bindTurn({ ...turn, operationID: "other" })
    if (fault === "ledger") await f.handle.storage.put("zzz:unknown", true)
  }
  expect(await supervisor.stop()).toBe("unknown")
  expect(state.requests).toBe(0)
  expect(await health(f.service.origin)).toBe("ok")
})

test.each(["timeout", "lost", "wrong exit", "still running"])("owned supervisor retains %s as unknown across reopen", async fault => {
  await using f = await fixture()
  const { supervisor, binding, state, exit } = setup(f, fault === "timeout" ? 50 : 5000)
  state.after = async () => {
    state.lost = fault === "lost"
    state.exited = fault !== "still running"
    if (fault === "wrong exit") state.observed.startedAt = "2026-12-20T02:00:00Z"
    if (fault !== "timeout") exit.resolve()
  }
  expect(await supervisor.stop()).toBe("unknown")
  exit.resolve()
  expect(await supervisor.stop()).toBe("unknown")
  await f.handle.close()
  await expect(openAdmission(f.root, f.handle.scopeID, {})).rejects.toThrow("Disposable scope is retired")
  const next = await f.open()
  try {
    const owner = await openStandaloneWorkspaceOwnership(next)
    await owner.bindTurn(turn)
    expect(() => disposableSupervisor(next, binding)).toThrow("Invalid disposable binding")
    const other = setup({ ...f, handle: next })
    expect(await other.supervisor.stop()).toBe("unknown")
    expect(other.state.requests).toBe(0)
    expect(await next.storage.get(key)).toMatchObject({ outcome: "unknown", identity: binding.workload.identity })
    expect(state.requests).toBe(1)
  } finally { await next.close() }
})

test("owned supervisor cannot act on a late inspection or an unresolved scope", async () => {
  await using f = await fixture()
  const { supervisor, state } = setup(f, 25)
  const late = Promise.withResolvers<void>()
  state.before = () => late.promise
  expect(await supervisor.stop()).toBe("unknown")
  late.resolve()
  await Bun.sleep(5)
  expect(state.requests).toBe(0)
  await using other = await fixture()
  const second = setup(other)
  await other.handle.storage.put("zzz:unknown", true)
  expect(await second.supervisor.stop()).toBe("unknown")
  expect(second.state.inspections).toBe(0)
  expect(second.state.requests).toBe(0)
})

test("an active admission host vetoes disposal before intent even through a second SQLite handle", async () => {
  await using f = await fixture()
  const { supervisor, state, exit } = setup(f)
  const host = await openAdmission(f.root, f.handle.scopeID, {})
  try {
    await host.startup
    expect(await supervisor.stop()).toBe("blocked")
    expect(await f.handle.storage.get(key)).toBeUndefined()
    expect(state.inspections).toBe(0)
  } finally { await host.close() }
  state.after = async () => { state.exited = true; exit.resolve() }
  expect(await supervisor.stop()).toBe("exited")
  await expect(openAdmission(f.root, f.handle.scopeID, {})).rejects.toThrow("Disposable scope is retired")
  expect(state.requests).toBe(1)
})

test("a committed stop fences racing admission before the private request and on cold reopen", async () => {
  await using f = await fixture()
  const { supervisor, state } = setup(f)
  const reading = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  state.before = async () => { reading.resolve(); await resume.promise }
  const stopped = supervisor.stop()
  await reading.promise
  try {
    await expect(openAdmission(f.root, f.handle.scopeID, {})).rejects.toThrow("Disposable scope is retired")
  } finally { resume.resolve() }
  expect(await stopped).toBe("unknown")
  expect(state.requests).toBe(0)
  await f.handle.close()
  await expect(openAdmission(f.root, f.handle.scopeID, {})).rejects.toThrow("Disposable scope is retired")
  expect(await health(f.service.origin)).toBe("ok")
})

test("even a malformed stop blocks preparation only for its own scope", async () => {
  await using f = await fixture()
  await f.handle.storage.put(key, false)
  await expect(openAdmission(f.root, f.handle.scopeID, {})).rejects.toThrow("Disposable scope is retired")
  const other = await openAdmission(f.root, "sibling", {})
  try { await other.startup; expect(other.isLive()).toBe(true) } finally { await other.close() }
  await expect(f.handle.transaction(tx => requireQuiet(tx, turn.sessionID))).rejects.toThrow("Disposable scope is retired")
})

test.each(["sessionJob:checkpoint:retry", "sessionJob:lease:renew", "containerLease", "nativeWriterHost:v1:child"])(
  "a pending %s prevents claiming the disposable scope", async row => {
    await using f = await fixture()
    const { supervisor, state } = setup(f)
    await f.handle.storage.put(row, { outcome: "unknown" })
    expect(await supervisor.stop()).toBe("unknown")
    expect(await f.handle.storage.get(key)).toBeUndefined()
    expect(state.inspections).toBe(0)
    expect(state.requests).toBe(0)
  })

test("retired scopes cannot renew a lease or publish a configured workspace archive", async () => {
  const lease = await leaseFixture()
  try {
    const before = lease.rows()
    await lease.host.handle.storage.put(key, { outcome: "unknown" })
    await expect(lease.host.renew()).rejects.toThrow("Disposable scope is retired")
    expect(lease.rows()).toEqual(before)
    expect(lease.updates()).toBe(0)
  } finally { await lease.close() }

  await checkpointFixture(async input => {
    let puts = 0
    await input.handle.storage.put(key, { outcome: "unknown" })
    await expect(writeStandaloneCheckpoint({
      ...input, archive: { ...input.archive, async put() { puts++ } },
    })).rejects.toThrow("Disposable scope is retired")
    expect(puts).toBe(0)
  })
})

test("admission alone excludes a supervisor storage open in a separate process", async () => {
  await using f = await fixture()
  const scope = f.handle.scopeID
  await f.handle.close()
  const host = await openAdmission(f.root, scope, {})
  try {
    await host.startup
    const moduleURL = import.meta.resolve("../scripts/standalone-conversation-storage.ts")
    const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", "--eval", `
      const { openStandaloneConversationStorage } = await import(${JSON.stringify(moduleURL)})
      try {
        const handle = await openStandaloneConversationStorage(${JSON.stringify(f.root)}, ${JSON.stringify(scope)})
        await handle.close()
        process.exitCode = 1
      } catch (error) {
        if (error.code !== "STANDALONE_LEDGER_OWNED") throw error
      }
    `], { stdout: "ignore", stderr: "inherit" })
    expect(await child.exited).toBe(0)
  } finally { await host.close() }
  const next = await f.open()
  try { expect(await next.storage.get(key)).toBeUndefined() } finally { await next.close() }
})
