import { expect, test } from "bun:test"
import { prepareLifecycleJob } from "../src/conversation/lifecycle-handlers"
import { renewConversationLease } from "../src/conversation/lease-renewal"

const lifecycle = ["checkpoint:retry", "legacy:bootstrap", "lease:renew", "container:idle"] as const
const current = {
  now: 100, epoch: 1, currentToken: "original", sealed: false, receipt: "new",
  checkpointPending: true, checkpointRetryAt: 100,
  idle: { version: 1, id: "intent", generation: "runtime", phase: "waiting", dueAt: 100 },
  migration: { version: 1, scheduled: true, consumed: false, dueAt: 100 },
} as const

function delivery(kind: typeof lifecycle[number]) {
  const owner = kind === "container:idle" ? { idleID: "intent", runtimeGeneration: "runtime" } : {}
  return { kind, token: "original", time: 100, payload: { epoch: 1, dueAt: 100, ...owner } }
}

for (const kind of lifecycle) {
  const job = delivery(kind)
  test(kind + " waits for its persisted deadline and catches up after restart", () => {
    expect(prepareLifecycleJob(job, { ...current, now: 99 })).toEqual({ action: "defer", rescheduleAt: 100 })
    for (const now of [100, 10_000]) {
      expect(prepareLifecycleJob(job, { ...current, now }).action).toBe(kind === "legacy:bootstrap" ? "bootstrap" : "claim")
    }
  })

  test(kind + " rejects cancellation, replacement, reset and malformed payloads", () => {
    for (const change of [{ currentToken: undefined }, { currentToken: "replacement" }, { epoch: 2 }]) {
      expect(prepareLifecycleJob(job, { ...current, ...change }).action).toBe("stale")
    }
    for (const payload of [null, {}, { ...job.payload, dueAt: 99 }, { ...job.payload, epoch: -1 }, { ...job.payload, extra: true }, { ...job.payload, queueID: "foreign" }]) {
      expect(prepareLifecycleJob({ ...job, payload }, current).action).toBe("invalid")
    }
  })

  test(kind + " distinguishes lost acknowledgement from lost completion", () => {
    expect(prepareLifecycleJob(job, { ...current, receipt: "completed" })).toEqual({ action: "acknowledge" })
    expect(prepareLifecycleJob(job, { ...current, receipt: "unresolved" })).toEqual({ action: "reconcile" })
    expect(prepareLifecycleJob(job, { ...current, receipt: "completed", currentToken: "replacement" }).action).toBe("stale")
  })
}

test("sealing still blocks every external lifecycle handler", () => {
  for (const kind of ["checkpoint:retry", "lease:renew", "container:idle"] as const) {
    expect(prepareLifecycleJob(delivery(kind), { ...current, sealed: true })).toEqual({ action: "stale" })
  }
})

for (const sealed of [true, false]) {
  const job = delivery("legacy:bootstrap")
  const state = { ...current, sealed, now: 200 }
  test("v1 marker transitions once, rehydrating only when open (sealed=" + sealed + ")", () => {
    const first = prepareLifecycleJob(job, state)
    if (!("consumed" in first)) throw new Error("expected marker transition")
    expect(first.consumed).toEqual({ version: 1, scheduled: false, consumed: true, dueAt: 100 })
    const replay = prepareLifecycleJob(job, { ...state, migration: first.consumed })
    expect([first.action, replay.action]).toEqual([sealed ? "consume-only" : "bootstrap", "stale"])
    expect(prepareLifecycleJob(job, { ...state, receipt: "completed" })).toEqual({ action: "acknowledge" })
    expect(prepareLifecycleJob(job, { ...state, receipt: "unresolved" })).toEqual({ action: "reconcile" })
  })

  test("v1 refuses extra or inherited marker fields (sealed=" + sealed + ")", () => {
    const extra = { ...state.migration, extra: true }
    const inherited = Object.assign(Object.create({ version: 1 }), { scheduled: true, consumed: false, dueAt: 100, extra: true })
    for (const migration of [extra, inherited]) {
      expect(prepareLifecycleJob(job, { ...state, migration })).toEqual({ action: "stale" })
    }
  })

  test("v1 consumption requires a current due wake and matching marker (sealed=" + sealed + ")", () => {
    expect(prepareLifecycleJob(job, { ...state, now: 99 })).toEqual({ action: "defer", rescheduleAt: 100 })
    for (const change of [
      { currentToken: undefined }, { currentToken: "replacement" }, { epoch: 2 }, { migration: undefined },
      { migration: { ...state.migration, dueAt: 150 } }, { migration: { ...state.migration, scheduled: false } },
      { migration: { ...state.migration, consumed: true } },
    ]) {
      expect(prepareLifecycleJob(job, { ...state, ...change })).toEqual({ action: "stale" })
    }
  })
}

test("a coalesced wake cannot shorten the checkpoint or waiting idle deadline", () => {
  const later = { ...current, checkpointRetryAt: 300, idle: { ...current.idle, dueAt: 300 } }
  for (const kind of ["checkpoint:retry", "container:idle"] as const) {
    expect(prepareLifecycleJob(delivery(kind), later)).toEqual({ action: "defer", rescheduleAt: 300 })
  }
  expect(prepareLifecycleJob(delivery("checkpoint:retry"), { ...current, checkpointPending: false }).action).toBe("stale")
  for (const change of [{ id: "new" }, { generation: "new" }]) {
    const idle = { ...current.idle, ...change }
    expect(prepareLifecycleJob(delivery("container:idle"), { ...current, idle }).action).toBe("stale")
  }
})

test("one step yields the domain backoff; a pending renewal does not serialize other work", async () => {
  const calls: string[] = []
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<void>()
  const run = async (kind: typeof lifecycle[number]) => {
    const decision = prepareLifecycleJob(delivery(kind), current)
    if (decision.action !== "claim") throw new Error("expected claim")
    return decision.run({
      async rehydrateConversationJobs() { calls.push("rehydrate") },
      async checkpointRetry() { calls.push("busy"); return { rescheduleAt: 2100 } },
      async idleClose(payload) { calls.push("close:" + payload.idleID); return undefined },
      leaseRenew: payload => renewConversationLease({
        async status() { return { desired: "held" } },
        nativeEnabled: () => true, containerRunning: true,
        async ensureHeld() { throw new Error("unexpected adoption") },
        async releaseUnused() { throw new Error("unexpected release") },
        async beforeRenew() { calls.push("repair") },
        async maintain() { calls.push("renew"); started.resolve(); await pending.promise },
      }, payload.reason),
    })
  }
  const renewal = run("lease:renew")
  await started.promise
  expect(calls).toEqual(["rehydrate", "repair", "renew"])
  expect(await run("checkpoint:retry")).toEqual({ rescheduleAt: 2100 })
  await run("container:idle")
  pending.resolve()
  await renewal
  expect(calls).toEqual(["rehydrate", "repair", "renew", "busy", "close:intent"])
})

test("other groups and baseline jobs stay outside this handler group", () => {
  for (const kind of ["turn:observe", "admission:retry", "recovery:wake", "check:notify", "reply:deliver",
    "workspace:sync", "automation:run", "github-review:run", "harness-feedback:verify"] as const) {
    expect(prepareLifecycleJob({ ...delivery("lease:renew"), kind }, current)).toEqual({ action: "unsupported" })
  }
})
