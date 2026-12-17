import { expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { ConversationStore } from "../src/state"

test("standalone admission wake commits with state, survives reopen and fences a late acknowledgement", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-wake-"))
  let opened
  try {
    await provisionStandaloneConversationStorage(directory)
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const deadline = Date.now() + 60_000
    const owner = { sessionID: "session", reservationID: "first" }
    await expect(opened.transaction(async tx => {
      await new ConversationStore(tx).patch({ sessionID: owner.sessionID })
      await standaloneSessionJobs(tx).observe(deadline, owner)
      throw new Error("wake publication interrupted")
    })).rejects.toThrow("wake publication interrupted")
    expect((await new ConversationStore(opened.storage).get()).sessionID).toBeUndefined()
    expect(await opened.transaction(tx => standaloneSessionJobs(tx).next())).toBeUndefined()
    await opened.transaction(async tx => {
      await new ConversationStore(tx).patch({ sessionID: owner.sessionID })
      await standaloneSessionJobs(tx).observe(deadline, owner)
    })
    await opened.close()
    opened = await openStandaloneConversationStorage(directory, "conversation")
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction })
    expect((await new ConversationStore(opened.storage).get()).sessionID).toBe(owner.sessionID)
    const first = await jobs.next()
    if (!first) throw new Error("committed wake missing")
    expect(first).toMatchObject({ kind: "turn:observe", time: deadline, payload: { ...owner, dueAt: deadline } })
    await Promise.all([jobs.observe(deadline + 5000, owner), jobs.observe(deadline + 1000, owner)])
    expect((await jobs.next())?.time).toBe(deadline)
    expect(await jobs.acknowledge(first.kind, first.token)).toBe(false)
    await jobs.observe(deadline + 5000, { ...owner, reservationID: "next" })
    const next = await jobs.next()
    if (!next) throw new Error("replacement wake missing")
    expect(next).toMatchObject({ time: deadline + 5000, payload: { reservationID: "next" } })
    expect(await jobs.acknowledge(next.kind, next.token)).toBe(true)
    expect(await jobs.next()).toBeUndefined()
    await expect(jobs.schedule("container:idle", 0)).rejects.toThrow("Unsupported standalone session job")
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

const conversationID = "restart-fixture"
const start = Date.parse("2026-12-16T12:00:00Z")

async function runFixture(directory: string, mode: "commit" | "accept" | "tick", now = start) {
  const fixture = join(import.meta.dir, "../bench/hybrid/standalone/standalone-session-jobs.fixture.ts")
  const child = Bun.spawn([process.execPath, "--no-env-file", "--no-install", fixture, mode, directory, String(now)], {
    env: {}, stderr: "inherit", stdout: "pipe",
  })
  const timeout = setTimeout(() => child.kill("SIGTERM"), 5000)
  try {
    const code = await child.exited
    if (mode !== "tick") {
      expect(child.signalCode).toBe("SIGKILL")
      return
    }
    expect(code).toBe(0)
    return await new Response(child.stdout).json() as { progressed: boolean; dispatch?: unknown }
  } finally {
    clearTimeout(timeout)
  }
}

async function readCommittedRetry(directory: string) {
  const opened = await openStandaloneConversationStorage(directory, conversationID)
  try {
    const original = await opened.transaction(tx => standaloneSessionJobs(tx).next())
    if (original?.kind !== "admission:retry") throw new Error("missing admission wake")
    const queued = (await new ConversationStore(opened.storage).get()).queue?.[0]
    if (!queued?.turnID) throw new Error("missing queued turn")
    expect(original.payload.queueID).toBe(queued.id)
    return { original, turnID: queued.turnID }
  } finally {
    await opened.close()
  }
}

async function expectPendingObservation(store: ConversationStore, jobs: ReturnType<typeof standaloneSessionJobs>,
  turnID: string, accepted: string) {
  const state = await store.get()
  const hold = state.budgetReservation
  if (!hold?.dispatched || !state.turnID) throw new Error("missing dispatched hold")
  expect(state.turnID).toBe(turnID)
  expect(await readFile(accepted, "utf8")).toBe(`msg_${hold.reservationID}\n`)
  const observation = await jobs.next()
  if (observation?.kind !== "turn:observe") throw new Error("missing observation wake")
  expect(observation.time).toBeGreaterThan(start + 1)
  expect(observation.payload.reservationID).toBe(hold.reservationID)
  return { hold, observation }
}

test("no-client restart drains a committed retry once and holds an unconfirmed prompt after SIGKILL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-restart-"))
  const accepted = join(directory, "accepted")
  let opened
  try {
    await runFixture(directory, "commit")
    expect(await Bun.file(accepted).exists()).toBe(false)
    const { original, turnID } = await readCommittedRetry(directory)

    await runFixture(directory, "accept", start + 1)
    opened = await openStandaloneConversationStorage(directory, conversationID)
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction })
    const store = new ConversationStore(opened.storage)
    const { hold, observation } = await expectPendingObservation(store, jobs, turnID, accepted)

    // Deliver the original envelope again, including its token.
    await opened.storage.put("sessionJob:admission:retry", original)
    expect(await runFixture(directory, "tick", start + 1)).toMatchObject({ progressed: true })
    expect(await jobs.next()).toEqual(observation)
    expect(await runFixture(directory, "tick", observation.time - 1)).toMatchObject({ progressed: false })
    expect(await jobs.next()).toEqual(observation)

    expect((await store.get()).budgetReservation).toEqual(hold)
    expect(await store.getTurn(turnID)).toMatchObject({ state: "dispatched", reservationID: hold.reservationID })

    const dispatch = { outcome: "unknown", operationID: hold.reservationID, action: "reconcile-before-retry" }
    expect(await runFixture(directory, "tick", observation.time)).toMatchObject({ progressed: true, dispatch })
    const retry = await jobs.next()
    if (!retry) throw new Error("lost ambiguous dispatch wake")
    expect(retry).toMatchObject({
      kind: "turn:observe", payload: { reservationID: hold.reservationID, reason: "dispatch-outcome-unknown" },
    })
    expect(retry.time).toBeGreaterThan(observation.time)
    expect(await jobs.acknowledge(observation.kind, observation.token)).toBe(false)
    expect(await runFixture(directory, "tick", retry.time - 1)).toMatchObject({ progressed: false, dispatch })
    expect(await jobs.next()).toEqual(retry)
    expect((await store.get()).budgetReservation).toEqual(hold)
    expect(await readFile(accepted, "utf8")).toBe(`msg_${hold.reservationID}\n`)
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)

test("a stale observation cannot renew itself against another dispatched operation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "session-stale-"))
  let opened
  try {
    await runFixture(directory, "commit")
    await runFixture(directory, "accept", start + 1)
    opened = await openStandaloneConversationStorage(directory, conversationID)
    const store = new ConversationStore(opened.storage)
    const before = await store.get()
    const jobs = standaloneSessionJobs({ ...opened.storage, transaction: opened.transaction })
    const wake = await jobs.next()
    if (!wake || !before.budgetReservation) throw new Error("missing dispatched owner")
    await jobs.observe(wake.time, { ...wake.payload, reservationID: "previous-operation" })

    expect(await runFixture(directory, "tick", wake.time)).toMatchObject({
      progressed: false,
      dispatch: { outcome: "unknown", operationID: before.budgetReservation.reservationID },
    })
    expect(await jobs.next()).toBeUndefined()
    expect(await store.get()).toEqual(before)
    expect(await readFile(join(directory, "accepted"), "utf8")).toBe(`msg_${before.budgetReservation.reservationID}\n`)
  } finally {
    await opened?.close()
    await rm(directory, { recursive: true, force: true })
  }
}, 15000)
