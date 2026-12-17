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

  test(kind + " rejects cancellation, replacement, reset, sealing and malformed payloads", () => {
    for (const change of [{ currentToken: undefined }, { currentToken: "replacement" }, { epoch: 2 }, { sealed: true }]) {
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

test("v1 bootstrap only consumes its scheduled marker once", () => {
  const job = delivery("legacy:bootstrap")
  const decision = prepareLifecycleJob(job, current)
  if (decision.action !== "bootstrap") throw new Error("expected migration")
  expect(decision.consumed).toEqual({ version: 1, scheduled: false, consumed: true, dueAt: 100 })
  for (const migration of [decision.consumed, undefined, { ...current.migration, dueAt: 200 }]) {
    expect(prepareLifecycleJob(job, { ...current, migration }).action).toBe("stale")
  }
})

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
