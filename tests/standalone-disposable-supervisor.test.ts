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
