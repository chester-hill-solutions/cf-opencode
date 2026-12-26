import { env, runInDurableObject } from "cloudflare:test"
import { expect, it, vi } from "vitest"
import type { RecoveryActionsOptions } from "../src/conversation/recovery-actions"
import { dispatchOwner, SESSION_RECHECK } from "../src/conversation/session-recheck"
import type { ConversationState } from "../src/state"
import { newTurn } from "../src/turns"
import { accountingPolicyConfig, accountingPolicyStart } from "./helpers/accounting-policy"
import { driveConversationJobs } from "./helpers/conversation-jobs"

async function pausedDispatch(runtime: DurableObjectState, epoch: number) {
  const startedAt = Date.now() - 5000
  const sessionID = "ses_recheck"
  const turn = newTurn({ delivery: "queue", digest: "paused", state: "running", acceptedAt: startedAt })
  const reservationID = "hold-" + turn.id
  const settings = env.SETTINGS.getByName("tenant:default:agent:default")
  const response = await settings.fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID: runtime.id.toString(), reservationID, costUSD: 0.1 }),
  })
  expect(response.status).toBe(200)
  const { date } = await response.json<{ date: string }>()
  const active = { ...turn, startedAt, sessionID, reservationID }
  const state = {
    phase: "running", turnID: turn.id, turns: [active], runStartedAt: startedAt, sessionID,
    budgetReservation: { reservationID, date, dispatched: true }, pending: {}, seen: [],
    settlementError: "Cannot verify which runtime reported the missing session. Operator review required.",
    settlementProgress: { pausedAt: startedAt, lastAttemptAt: startedAt, attempts: 1, exhausted: true },
  } satisfies ConversationState
  const marker = { owner: dispatchOwner(state), epoch, status: "paused" }
  await runtime.storage.put({ state, [SESSION_RECHECK]: marker })
  return { state, active, marker }
}

it("rechecks context once without resuming a due prompt or recycling on a second 503", async () => {
  const stub = env.CONVERSATION.getByName("C1:retry-unavailable")
  await runInDurableObject(stub, async (instance, runtime) => {
    await (await instance.fetch(new Request("https://conversation/health"))).text()
    const options = Reflect.get(Reflect.get(instance, "recoveryActions"), "options") as RecoveryActionsOptions
    const { state, active, marker } = await pausedDispatch(runtime, await options.jobs.epoch())
    const turnRetry = { turnID: active.id, attempts: 1, afterMessageID: "msg_failed", nextAttemptAt: Date.now() - 1, reason: "temporary failure" }
    await options.store.patch({ turnRetry })
    const owner = instance as unknown as {
      consecutiveFailures: number
      runtime: { stop(): Promise<boolean> }
      leases: { releaseAfterStop(): Promise<boolean> }
    }
    const stop = vi.spyOn(owner.runtime, "stop")
    const release = vi.spyOn(owner.leases, "releaseAfterStop")
    const calls: string[] = []
    const context = "/api/session/" + active.sessionID + "/context"
    instance.transport = () => ({
      async fetch(input) {
        const path = new URL(input instanceof Request ? input.url : input).pathname
        if (path === "/status") return Response.json({ initialized: true })
        if (path === "/configure") return Response.json({ ok: true })
        if (path === "/start") return Response.json(accountingPolicyStart)
        if (path === "/api/config") return Response.json(accountingPolicyConfig)
        calls.push(path)
        return Response.json({ error: "context unavailable" }, { status: 503 })
      },
    })
    const prior = await instance.fetch(new Request("https://conversation/context"))
    expect(prior.status).toBe(502)
    expect(owner.consecutiveFailures).toBe(1)
    expect(calls).toEqual([context])
    const url = "https://conversation/recovery"
    const { snapshotID } = await (await instance.fetch(new Request(url))).json<{ snapshotID: string }>()
    const retry = await instance.fetch(new Request(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "retry", expectedSnapshotID: snapshotID }),
    }))
    expect(retry.status).toBe(202)
    expect(await runtime.storage.get(SESSION_RECHECK)).toEqual({ ...marker, status: "pending" })
    await driveConversationJobs(instance, runtime.storage, ["recovery:wake"])
    await driveConversationJobs(instance, runtime.storage, ["turn:observe"])
    expect(calls).toEqual([context, context])
    expect(owner.consecutiveFailures).toBe(1)
    expect(stop).not.toHaveBeenCalled()
    expect(release).not.toHaveBeenCalled()
    expect(await runtime.storage.get(SESSION_RECHECK)).toEqual(marker)
    const after = await options.store.get()
    expect(after).toMatchObject({
      phase: "running", turnID: active.id, turns: [active], budgetReservation: state.budgetReservation,
      settlementError: state.settlementError, settlementProgress: { exhausted: true },
    })
    expect(after.turnRetry).toEqual(turnRetry)
    expect(after.settlementProgress?.nextRetryAt).toBeUndefined()
    expect(runtime.storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id IN ('recovery:wake', 'turn:observe')").toArray()).toEqual([])
  })
})

it.each(["turn ID", "start time", "missing marker", "marker epoch", "marker owner"])(
  "keeps the current pause when the %s changes at retry commit", async change => {
    const stub = env.CONVERSATION.getByName("C1:retry-conflict-" + change)
    await runInDurableObject(stub, async (instance, runtime) => {
      await (await instance.fetch(new Request("https://conversation/health"))).text()
      const options = Reflect.get(Reflect.get(instance, "recoveryActions"), "options") as RecoveryActionsOptions
      const { state, active, marker } = await pausedDispatch(runtime, await options.jobs.epoch())
      const url = "https://conversation/recovery"
      const preview = await (await instance.fetch(new Request(url))).json<{ snapshotID: string; actions: string[] }>()
      expect(preview.actions).toContain("retry")

      const id = change === "turn ID" ? "turn_successor" : active.id
      const startedAt = change === "start time" ? active.startedAt + 1 : active.startedAt
      const current = { ...state, turnID: id, runStartedAt: startedAt, turns: [{ ...active, id, startedAt }] }
      const guard = {
        ...marker, owner: change === "marker owner" ? "other" : dispatchOwner(current),
        epoch: change === "marker epoch" ? marker.epoch + 1 : marker.epoch,
      }
      // Simulate a takeover after the repeated snapshot check, before the transaction reads live state.
      const { storage, jobs } = options
      const epoch = jobs.epoch.bind(jobs)
      const swap = vi.spyOn(jobs, "epoch").mockImplementationOnce(async () => {
        await storage.put("state", current)
        if (change === "missing marker") await storage.delete(SESSION_RECHECK)
        else await storage.put(SESSION_RECHECK, guard)
        return epoch()
      })
      const result = await instance.fetch(new Request(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "retry", expectedSnapshotID: preview.snapshotID }),
      }))
      expect(swap).toHaveBeenCalled()
      swap.mockRestore()
      expect(result.status).toBe(409)
      expect(await storage.get("state")).toEqual(current)
      expect(await storage.get(SESSION_RECHECK)).toEqual(change === "missing marker" ? undefined : guard)
      expect(storage.sql.exec("SELECT id FROM cf_agents_jobs WHERE id IN ('recovery:wake', 'turn:observe')").toArray()).toEqual([])
    })
  },
)
