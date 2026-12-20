import { DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES } from "../src/conversation/dispatcher"
import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openStandaloneConversationStorage, provisionStandaloneConversationStorage } from "../scripts/standalone-conversation-storage"
import { openStandaloneFetch } from "../scripts/standalone-fetch"
import { standaloneSessionJobs } from "../scripts/standalone-session-jobs"
import { prepareObservation, recoverObservation } from "../scripts/standalone-session-recovery"
import { discoverDueStandaloneConversationKeys } from "../scripts/standalone-session-wake-index"
import { verifySessionOwner } from "../src/conversation/session-owner"
import { makeClient } from "../src/opencode"
import { handleSettingsAccountingRequest } from "../src/settings-usage-ledger"
import { assertNoAccountingWrite, qualificationLedger } from "../test/helpers/qualification-ledger"
import { usageLogResponse } from "../test/helpers/usage-log"
import { ConversationStore } from "../src/state"
import { conversationKey } from "../src/tenancy"
import { newTurn, turnDigest } from "../src/turns"
import { agentSettingsName, type SettingsHandle } from "../src/vault"
import { input, localName, origin, sessionRequest } from "./fixtures/fetch-session"

const sessionID = "ses_shared"
const pending = async () => false
function unexpected(): never { throw new Error("Receipt recovery needs only session history") }

async function seed(directory: string, tenantID: string, at = 0) {
  const agent = { tenantID, agentID: "default" }
  const key = conversationKey(agent, localName)
  const ledger = await openStandaloneConversationStorage(directory, key)
  const reservationID = "operation-" + tenantID
  const date = "2026-12-17"
  const turn = newTurn({ delivery: "queue", digest: "synthetic", state: "dispatched" })
  try {
    await verifySessionOwner(ledger, true)
    const wake = await ledger.transaction(async tx => {
      await new ConversationStore(tx).patch({
        phase: "admitting", sessionID, turnID: turn.id, runStartedAt: 1,
        budgetReservation: { reservationID, date, dispatched: true },
        turns: [{ ...turn, startedAt: 1, sessionID, reservationID, runtimeGeneration: "original" }],
      })
      const jobs = standaloneSessionJobs(tx)
      await jobs.observe(at, { sessionID, reservationID, reservationDate: date })
      return jobs.next()
    })
    if (!wake) throw new Error("Missing committed observation")
    return { agent, key, wake, turnID: turn.id, receipt: { type: "user", sessionID, id: `msg_${reservationID}` } }
  } finally {
    await ledger.close()
  }
}

type Seed = Awaited<ReturnType<typeof seed>>

function binding(directory: string, { agent }: Pick<Seed, "agent">, context: (id: string, options?: { signal: AbortSignal }) => Promise<unknown[]>) {
  return {
    agent, localName, developerToken: "fixture-" + agent.tenantID,
    session: {
      stateDirectory: directory, workspaceDirectory: directory,
      observation: { client: unexpected, verifyWorkspace: unexpected },
      openCode: { createSession: unexpected, getSession: unexpected, context, prompt: unexpected },
      beforeDispatch: unexpected,
      recovery: { active: () => false, pumping: () => false, pendingUpgrade: pending,
        providerRepairPending: pending, workspacePending: pending, upgradePending: pending },
    },
  }
}

async function inspect(directory: string, seed: Pick<Seed, "turnID" | "key">) {
  const ledger = await openStandaloneConversationStorage(directory, seed.key)
  try {
    return await ledger.transaction(async tx => {
      const turn = await new ConversationStore(tx).getTurn(seed.turnID)
      return { state: turn?.state, wake: await standaloneSessionJobs(tx).next() }
    })
  } finally {
    await ledger.close()
  }
}

async function acknowledgeOriginal(directory: string, { key, wake }: Seed) {
  const ledger = await openStandaloneConversationStorage(directory, key)
  try {
    return await ledger.transaction(tx => standaloneSessionJobs(tx).acknowledge(wake.kind, wake.token))
  } finally {
    await ledger.close()
  }
}

test("Fetch startup discovers unopened bound wakes without requests and fences the pre-restart token", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fetch-wakes-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "first")
    const b = await seed(directory, "second")
    const settings = new Map([a, b].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const reads: string[] = []
    const first = binding(directory, a, async id => {
      reads.push("first:" + id)
      return [b.receipt] // Same local name and session ID, wrong operation.
    })
    const second = binding(directory, b, async id => {
      reads.push("second:" + id)
      return [b.receipt]
    })
    // Hold a real receipt completion across the owner change. Only A has been opened.
    const old = await openStandaloneConversationStorage(directory, a.key)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const late = prepareObservation({ ...old.storage, transaction: old.transaction }, a.wake, async () => {
      entered.resolve()
      await release.promise
      return [a.receipt]
    }, new AbortController().signal)
    try {
      await entered.promise
      // A Settings handle and durable data alone must not authorize B.
      const initial = await openStandaloneFetch({ origin, bindings: [first], settings })
      await initial.close()
      expect(reads).toEqual(["first:" + sessionID])
      expect(await inspect(directory, b)).toEqual({ state: "dispatched", wake: b.wake })
      const deferred = await inspect(directory, a)
      expect(deferred).toMatchObject({ state: "dispatched", wake: { payload: { reason: "dispatch-outcome-unknown" } } })

      const restarted = await openStandaloneFetch({ origin, bindings: [first, second], settings })
      try {
        expect(reads).toEqual(["first:" + sessionID, "second:" + sessionID])
        release.resolve()
        expect(await late).toBe("stale")
        expect(await inspect(directory, a)).toEqual(deferred)
        const recovered = await inspect(directory, b)
        expect(recovered).toMatchObject({ state: "running", wake: { payload: { reason: "dispatch-reconciled" } } })
        expect(await acknowledgeOriginal(directory, b)).toBe(false)
        expect(await inspect(directory, b)).toEqual(recovered)
      } finally {
        await restarted.close()
      }
    } finally {
      release.resolve()
      await late.finally(() => old.close())
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("startup hands only matching recovery wakes to receipt observation without replacing a future retry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-owner-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const future = Date.now() + 60_000
    const matching = await seed(directory, "matching")
    const delayed = await seed(directory, "delayed", future)
    const stale = await seed(directory, "stale")
    const seeds = [matching, delayed, stale]
    for (const item of seeds) {
      const ledger = await openStandaloneConversationStorage(directory, item.key)
      try {
        await ledger.transaction(async tx => {
          const jobs = standaloneSessionJobs(tx)
          if (item !== delayed) await jobs.acknowledge(item.wake.kind, item.wake.token)
          await jobs.schedule("recovery:wake", 0, {
            ...item.wake.payload, ...(item === stale ? { reservationDate: "2026-12-18" } : {}),
          })
        })
      } finally {
        await ledger.close()
      }
    }
    const settings = new Map(seeds.map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const bindings = seeds.map(item => binding(directory, item, async () => [item.receipt]))
    const host = await openStandaloneFetch({ origin, settings, bindings })
    await host.close()
    expect(await inspect(directory, stale)).toEqual({ state: "dispatched", wake: undefined })
    expect(await inspect(directory, delayed)).toEqual({ state: "dispatched", wake: delayed.wake })
    expect(await inspect(directory, matching)).toMatchObject({ state: "dispatched", wake: { kind: "turn:observe" } })
    const restarted = await openStandaloneFetch({ origin, settings, bindings })
    await restarted.close()
    expect(await inspect(directory, matching)).toMatchObject({ state: "running", wake: { payload: { reason: "dispatch-reconciled" } } })
    expect(await inspect(directory, delayed)).toEqual({ state: "dispatched", wake: delayed.wake })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("the last unknown receipt read retires a delayed recovery for that operation across restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-cap-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const item = await seed(directory, "exhausted")
    const ledger = await openStandaloneConversationStorage(directory, item.key)
    async function exhaust() {
      const storage = { ...ledger.storage, transaction: ledger.transaction }
      const jobs = standaloneSessionJobs(storage)
      const store = new ConversationStore(ledger.storage)
      const hold = (await store.get()).budgetReservation
      expect(hold).toMatchObject({ reservationID: item.wake.payload.reservationID, dispatched: true })
      await jobs.acknowledge(item.wake.kind, item.wake.token)
      await jobs.schedule("recovery:wake", 0, item.wake.payload)
      const recovery = await jobs.next()
      if (!recovery) throw new Error("missing recovery")
      expect(await recoverObservation(storage, recovery)).toBe(true)
      expect(await jobs.acknowledge(recovery.kind, recovery.token)).toBe(false)
      const signal = new AbortController().signal
      for (let attempt = 1; attempt <= DEFAULT_UNKNOWN_OBSERVATION_MAX_RETRIES; attempt++) {
        const due = await jobs.next()
        if (!due) throw new Error("missing observation")
        expect(await prepareObservation(storage, due, async () => [], signal)).toBe("unknown")
        const next = await jobs.next()
        if (!next) throw new Error("missing renewal")
        expect(next.payload).toMatchObject({ reservationID: hold?.reservationID, unknownRetries: attempt })
        expect((await store.get()).budgetReservation).toEqual(hold)
        await jobs.observe(0, next.payload)
      }
      const last = await jobs.next()
      if (!last) throw new Error("Missing final retry")
      await jobs.schedule("recovery:wake", 1, item.wake.payload)
      expect(await prepareObservation(storage, last, async () => [], signal)).toBe("unknown-stop")
      expect((await store.get()).budgetReservation).toEqual(hold)
      let reads = 0
      expect(await prepareObservation(storage, last, async () => { reads++; return [] }, signal)).toBe("stale")
      expect(reads).toBe(0)
    }
    try { await exhaust() } finally { await ledger.close() }
    const settings = new Map([[agentSettingsName(item.agent), { fetch: unexpected }]])
    const host = await openStandaloneFetch({ origin, settings, bindings: [binding(directory, item, unexpected)] })
    await host.close()
    expect(await inspect(directory, item)).toEqual({ state: "dispatched", wake: undefined })
    expect(await discoverDueStandaloneConversationKeys({ stateDirectory: directory, authorizedConversationKeys: [item.key], now: Date.now() })).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("a blocked receipt leaves a startup slot for another tenant to commit and advance", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-barrier-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "first")
    const b = await seed(directory, "second")
    const c = await seed(directory, "third")
    const settings = new Map([a, b, c].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const advanced = Promise.withResolvers<void>()
    const first = binding(directory, a, async () => {
      entered.resolve()
      await release.promise
      return [a.receipt]
    })
    const second = binding(directory, b, async () => {
      await entered.promise
      return [b.receipt]
    })
    const third = binding(directory, c, async () => {
      advanced.resolve()
      return [c.receipt]
    })
    const opening = openStandaloneFetch({ origin, bindings: [first, second, third], settings })
    try {
      // With two slots C can start only once B commits. A still owns its original wake.
      await Promise.race([advanced.promise, opening])
      expect(await inspect(directory, a)).toEqual({ state: "dispatched", wake: a.wake })
      expect(await inspect(directory, b)).toMatchObject({ state: "running", wake: { payload: { reason: "dispatch-reconciled" } } })
    } finally {
      release.resolve()
      await (await opening).close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}, 15_000)

test("startup validates all bindings first and retires partial opens before rejecting", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-partial-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "first")
    const b = await seed(directory, "second")
    const c = await seed(directory, "third")
    const settings = new Map([a, b, c].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const first = binding(directory, a, async () => [a.receipt])
    const second = binding(directory, b, async () => [b.receipt])
    const third = binding(directory, c, async () => [c.receipt])
    const options = { origin, settings, bindings: [first, second, third] }
    await expect(openStandaloneFetch({ ...options, bindings: [...options.bindings, first] }))
      .rejects.toThrow("Duplicate conversation")
    expect(await inspect(directory, a)).toEqual({ state: "dispatched", wake: a.wake })

    const ledger = await openStandaloneConversationStorage(directory, c.key)
    try {
      await ledger.storage.put("sessionJob:turn:observe", { ...c.wake, token: "invalid" })
      await expect(openStandaloneFetch(options)).rejects.toThrow("Invalid standalone session job")
      await ledger.storage.put("sessionJob:turn:observe", c.wake)
    } finally {
      await ledger.close()
    }
    // Each open creates fresh delivery ports; a leaked owner rejects different bindings.
    const reopened = await openStandaloneFetch(options)
    await reopened.close()
    for (const seed of [a, b, c]) expect((await inspect(directory, seed)).state).toBe("running")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

async function queueTurn(directory: string) {
  const agent = { tenantID: "stalled", agentID: "default" }
  const key = conversationKey(agent, localName)
  const ledger = await openStandaloneConversationStorage(directory, key)
  try {
    await verifySessionOwner(ledger, true)
    const queueID = "queued"
    const digest = await turnDigest({ text: input.text, delivery: "queue" })
    const turn = newTurn({ delivery: "queue", digest, state: "queued", queueID })
    await ledger.transaction(async tx => {
      const store = new ConversationStore(tx)
      await store.beginTurn(turn, { key: input.idempotencyKey })
      await store.enqueue({
        id: queueID, turnID: turn.id, ...input, source: "http",
        attempts: 0, enqueuedAt: turn.acceptedAt, nextAttemptAt: turn.acceptedAt,
      })
      await standaloneSessionJobs(tx).schedule("admission:retry", turn.acceptedAt, { queueID })
    })
    return { agent, key, turnID: turn.id }
  } finally {
    await ledger.close()
  }
}

test("failed startup retires a stalled prompt before its reply and never dispatches twice", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-retire-"))
  const accepted = Promise.withResolvers<void>()
  const reply = Promise.withResolvers<void>()
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "ready")
    const b = await queueTurn(directory)
    const c = await seed(directory, "broken")
    const prompts: string[] = []
    const settings = new Map<string, SettingsHandle>([a, c].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    settings.set(agentSettingsName(b.agent), {
      async fetch(url, init) {
        if (url !== "https://settings/usage/reserve" || typeof init?.body !== "string") return unexpected()
        const { reservationID } = JSON.parse(init.body)
        return Response.json({ ok: true, reservationID, date: "2026-12-17" })
      },
    })
    // C gets a slot only after A completes, which in turn waits for B's external acceptance.
    const first = binding(directory, a, async () => { await accepted.promise; return [a.receipt] })
    const base = binding(directory, b, async () => [])
    const second = {
      ...base,
      session: {
        ...base.session, async beforeDispatch() {},
        openCode: {
          ...base.session.openCode,
          async createSession() { return { id: sessionID } },
          async prompt(_id: string, _text: string, options: { id: string }) {
            prompts.push(options.id)
            accepted.resolve()
            await reply.promise
            return { accepted: true }
          },
        },
      },
    }
    const third = binding(directory, c, async () => [c.receipt])
    const options = { origin, settings, bindings: [first, second, third] }
    const ledger = await openStandaloneConversationStorage(directory, c.key)
    try {
      await ledger.storage.put("sessionJob:turn:observe", { ...c.wake, token: "invalid" })
      // Watchdog only: the failed sibling must reject before the prompt returns.
      let expired = false
      const watchdog = setTimeout(() => { expired = true; reply.resolve() }, 5_000)
      try {
        await expect(openStandaloneFetch(options)).rejects.toThrow("Invalid standalone session job")
        expect(expired).toBe(false)
      } finally {
        clearTimeout(watchdog)
      }
      await ledger.storage.put("sessionJob:turn:observe", c.wake)
    } finally {
      await ledger.close()
    }
    expect((await inspect(directory, a)).state).toBe("running")
    const before = await inspect(directory, b)
    expect(before).toMatchObject({ state: "dispatched", wake: { kind: "turn:observe" } })
    if (!before.wake) throw new Error("Missing prompt observation")
    expect(prompts).toEqual(["msg_" + before.wake.payload.reservationID])
    const observation = await openStandaloneConversationStorage(directory, b.key)
    try {
      const { payload } = before.wake
      await observation.transaction(tx => standaloneSessionJobs(tx).observe(0, payload))
    } finally {
      await observation.close()
    }
    const reopened = await openStandaloneFetch(options)
    try {
      const replacement = await inspect(directory, b)
      expect(replacement).toMatchObject({ state: "dispatched", wake: { payload: { reason: "dispatch-outcome-unknown" } } })
      expect(replacement.wake?.token).not.toBe(before.wake.token)
      reply.resolve()
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(await inspect(directory, b)).toEqual(replacement)
      expect(prompts).toHaveLength(1)
    } finally {
      await reopened.close()
    }
  } finally {
    reply.resolve()
    await rm(directory, { recursive: true, force: true })
  }
}, 10_000)

function usageReader() {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const drained = Promise.withResolvers<void>()
  const messages = [
    { id: "user", type: "user", content: [{ type: "text", text: input.text }] },
    { id: "answer", type: "assistant", finish: "stop", cost: 0.01,
      tokens: { input: 2, output: 1 }, content: [{ type: "text", text: "final" }] },
  ]
  const client = makeClient(async url => {
    const path = new URL(url instanceof Request ? url.url : url).pathname
    if (path.endsWith("/permission")) return Response.json({ data: [] })
    if (path.endsWith("/context")) return Response.json({ data: messages })
    if (path.endsWith("/log")) return usageLogResponse(url, sessionID, messages)
    throw new Error("Unexpected observation")
  })
  let advanced = false
  const log = client.experimental.session.log
  client.experimental.session.log = async function* (...args) {
    try {
      for await (const item of log(...args)) {
        if (item.type === "session.step.ended") {
          entered.resolve()
          await release.promise
        }
        yield item
        // The consumer asks for another item only after accepting the priced step.
        if (item.type === "session.step.ended") advanced = true
      }
    } finally { drained.resolve() }
  }
  return { advanced: () => advanced, entered: entered.promise, release: release.resolve, drained: drained.promise, client: () => client }
}

async function usageScope(directory: string, a: Seed) {
  const ledger = await openStandaloneConversationStorage(directory, agentSettingsName(a.agent))
  const rows = () => ledger.transaction(tx => tx.list({ limit: 1000 }))
  const requests: string[] = []
  const settings: SettingsHandle = {
    async fetch(url, init) {
      const request = new Request(String(url), init)
      requests.push(request.method + " " + new URL(request.url).pathname)
      return await handleSettingsAccountingRequest(request, {
        transaction: run => ledger.transaction(tx => run({ ...tx, async delete(key) { await tx.delete(key) } })),
      }, {}) ?? unexpected()
    },
  }
  await ledger.storage.put("settings", { dailyBudgetUSD: 1 })
  const reservationID = a.wake.payload.reservationID
  if (!reservationID) throw new Error("Missing reservation")
  const grant = await settings.fetch("https://settings/usage/reserve", {
    method: "POST", body: JSON.stringify({ conversationID: a.key, reservationID, costUSD: 0.1 }),
  })
  const { date } = await grant.json() as { date: string }
  const owner = { conversationID: a.key, reservationID, date }
  qualificationLedger(await rows(), owner, "held")
  const actor = await openStandaloneConversationStorage(directory, a.key)
  try {
    const store = new ConversationStore(actor.storage)
    await store.patch({ phase: "running", runStartedAt: Date.now(), budgetReservation: { reservationID, date, dispatched: true } })
    await store.transitionTurn(a.turnID, { state: "running" })
    await actor.transaction(tx => standaloneSessionJobs(tx).observe(0, { ...a.wake.payload, reservationDate: date }))
  } finally { await actor.close() }
  return { rows, owner, settings, requests, close: () => ledger.close() }
}

type UsageCut = "before dispatch" | "after commit" | "unconfirmed replay"

function delayAcknowledgement(authority: SettingsHandle, cut: UsageCut) {
  const committed = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let reports = 0
  const settings: SettingsHandle = {
    async fetch(url, init) {
      const response = await authority.fetch(url, init)
      if (url !== "https://settings/usage" || !response.ok) return response
      if (++reports === 1 && cut !== "before dispatch") {
        committed.resolve()
        await release.promise
      } else if (cut === "unconfirmed replay") {
        throw new Error("Replacement receipt unavailable")
      }
      return response
    },
  }
  return { settings, committed: committed.promise, release: release.resolve }
}

async function verifyReplay(
  scope: Awaited<ReturnType<typeof usageScope>>, status: () => Promise<unknown>, cut: UsageCut,
) {
  const sent = cut !== "before dispatch"
  expect(scope.requests.filter(request => request === "POST /usage")).toHaveLength(sent ? 2 : 1)
  const uncertain = cut === "unconfirmed replay"
  expect(scope.requests.filter(request => request === "POST /usage/release")).toHaveLength(uncertain ? 0 : 1)
  const before = await scope.rows()
  qualificationLedger(before, scope.owner, uncertain ? "reported" : "settled", sessionID)
  const receipt = await status()
  expect(receipt).toMatchObject({ turn: uncertain
    ? { accounting: { state: "held" }, settlement: { hold: true } }
    : { state: "completed", accounting: { state: "settled" } } })
  return { before, receipt }
}

async function usageRetirement(cut: UsageCut) {
  const directory = await mkdtemp(join(tmpdir(), "wake-usage-"))
  const retired = usageReader()
  const live = usageReader()
  let delayed
  let scope
  let reopened
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "usage")
    const b = await seed(directory, "barrier")
    const c = await seed(directory, "broken")
    scope = await usageScope(directory, a)
    const settings = new Map<string, SettingsHandle>([b, c].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    delayed = delayAcknowledgement(scope.settings, cut)
    settings.set(agentSettingsName(a.agent), delayed.settings)
    const sent = cut !== "before dispatch"
    const stalled = sent ? delayed.committed : retired.entered
    if (sent) retired.release()
    const base = binding(directory, a, unexpected)
    const reader = (client: typeof retired.client) => ({
      ...base, session: { ...base.session, observation: { client, verifyWorkspace: async () => true } },
    })
    // The third binding fails only after the selected cut in the first activation.
    const barrier = binding(directory, b, async () => { await stalled; return [b.receipt] })
    const broken = await openStandaloneConversationStorage(directory, c.key)
    try {
      await broken.storage.put("sessionJob:turn:observe", { ...c.wake, token: "invalid" })
    } finally { await broken.close() }
    const bindings = [reader(retired.client), barrier, binding(directory, c, unexpected)]
    await expect(openStandaloneFetch({ origin, settings, bindings })).rejects.toThrow("Invalid standalone session job")
    qualificationLedger(await scope.rows(), scope.owner, sent ? "reported" : "held", sessionID)
    live.release()
    reopened = await openStandaloneFetch({ origin, settings, bindings: [reader(live.client)] })
    await live.drained
    expect(live.advanced()).toBe(cut !== "unconfirmed replay")
    const replacement = await inspect(directory, a)
    if (cut === "unconfirmed replay") expect(replacement.wake?.kind).toBe("turn:observe")
    const current = reopened
    const status = async () => (await current.fetch(sessionRequest(a.agent.tenantID, base.developerToken, "turns/" + a.turnID))).json()
    const { before, receipt } = await verifyReplay(scope, status, cut)
    scope.requests.length = 0
    retired.release()
    delayed.release()
    await retired.drained
    expect(retired.advanced()).toBe(false)
    expect(await status()).toEqual(receipt)
    expect(await inspect(directory, a)).toEqual(replacement)
    expect(scope.requests).toEqual([])
    assertNoAccountingWrite(before, await scope.rows())
  } finally {
    delayed?.release()
    retired.release()
    live.release()
    await reopened?.close()
    await scope?.close()
    await rm(directory, { recursive: true, force: true })
  }
}

for (const cut of ["before dispatch", "after commit", "unconfirmed replay"] as const) {
  test("retired usage reader across sibling failure and reopen: " + cut, () => usageRetirement(cut), 15_000)
}

test("host startup scans only authorized due index hashes and leaves unregistered wakes untouched", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-fetch-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const a = await seed(directory, "first")
    const b = await seed(directory, "unregistered")
    const settings = new Map([a].map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const reads: string[] = []
    const first = binding(directory, a, async id => {
      reads.push("first:" + id)
      return [a.receipt]
    })
    const host = await openStandaloneFetch({ origin, bindings: [first], settings })
    try {
      expect(reads).toEqual(["first:" + sessionID])
      expect((await inspect(directory, a)).state).toBe("running")
      expect(await inspect(directory, b)).toEqual({ state: "dispatched", wake: b.wake })
    } finally {
      await host.close()
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("Fetch opens authorized due bindings first by due time and leaves an indexed unregistered key untouched", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wake-index-order-"))
  try {
    await provisionStandaloneConversationStorage(directory)
    const now = Date.now()
    const early = await seed(directory, "due-early", now - 1_000)
    const later = await seed(directory, "due-later", now - 500)
    const latest = await seed(directory, "due-latest", now - 100)
    const future = await seed(directory, "future-broken", now + 60_000)
    const unregistered = await seed(directory, "unregistered-due", now - 200)
    const discovered = await discoverDueStandaloneConversationKeys({
      stateDirectory: directory,
      authorizedConversationKeys: [future.key, latest.key, later.key, early.key],
      now,
    })
    expect(discovered).toEqual([
      { conversationKey: early.key, kind: "turn:observe", dueAt: now - 1_000 },
      { conversationKey: later.key, kind: "turn:observe", dueAt: now - 500 },
      { conversationKey: latest.key, kind: "turn:observe", dueAt: now - 100 },
    ])
    expect(JSON.stringify(discovered)).not.toContain(unregistered.key)
    const brokenLedger = await openStandaloneConversationStorage(directory, future.key)
    try {
      await brokenLedger.storage.put("sessionJob:turn:observe", { version: 0 })
    } finally {
      await brokenLedger.close()
    }
    const settings = new Map([early, later, latest, future]
      .map(({ agent }) => [agentSettingsName(agent), { fetch: unexpected }]))
    const reads: string[] = []
    const releaseEarly = Promise.withResolvers<void>()
    const earlyBinding = binding(directory, early, async (_id, options) => {
      reads.push("early")
      await new Promise<void>(resolve => {
        const done = () => resolve()
        void releaseEarly.promise.then(done)
        if (options?.signal?.aborted) done()
        else options?.signal?.addEventListener("abort", done, { once: true })
      })
      return [early.receipt]
    })
    const laterBinding = binding(directory, later, async () => {
      reads.push("later")
      return [later.receipt]
    })
    const latestBinding = binding(directory, latest, async () => {
      reads.push("latest")
      return [latest.receipt]
    })
    const futureBinding = binding(directory, future, async () => {
      reads.push("future")
      return [future.receipt]
    })
    const opening = openStandaloneFetch({
      origin, bindings: [futureBinding, latestBinding, laterBinding, earlyBinding], settings,
    })
    try {
      const failure = await opening.then(() => undefined, (error: unknown) => error)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toContain("Invalid standalone session job")
      expect([...reads].sort()).toEqual(["early", "later", "latest"])
      expect(reads.indexOf("later")).toBeLessThan(reads.indexOf("latest"))
      expect(reads).not.toContain("future")
      expect(await inspect(directory, unregistered)).toEqual({ state: "dispatched", wake: unregistered.wake })
    } finally {
      releaseEarly.resolve()
      await opening.catch(() => {})
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
