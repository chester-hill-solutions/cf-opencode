import { beforeAll, expect, it, vi } from "vitest"
import { env, runInDurableObject, SELF } from "cloudflare:test"
import { client } from "../tools/cli/client"
import { ConversationStore, type BudgetReservation } from "../src/state"
import type { ConversationAdmissions } from "../src/conversation/admissions"
import type { ConversationBudgetReservations } from "../src/conversation/budget-reservations"
import type { WorkspaceRepositoryReceipt } from "../src/workspace-repository"
import { runtimeCache } from "./helpers/runtime-cache"
import { newTurn, turnDigest, TURN_RETENTION_COUNT, TURN_RETENTION_MS } from "../src/turns"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"

const repository = "https://github.com/example/revision"
const sessionID = "ses_reviewed"
const base = "a".repeat(40), commit = "b".repeat(40), tree = "c".repeat(40), prior = "d".repeat(40), moved = "e".repeat(40)
const origin = "https://harness.test"
const headers = { authorization: "Bearer test-token", "content-type": "application/json" }
let tenantToken = ""
beforeAll(async () => { tenantToken = await defaultTenantKey(env); headers.authorization = "Bearer " + tenantToken })
type Submitted = { turn: { id: string; state: string } }

async function fixture(key: string) {
  const binding: WorkspaceRepositoryReceipt = {
    schemaVersion: 1, status: "bound", bindingID: crypto.randomUUID(), repository, baseCommit: base, baseBranch: "main", workingBranch: "task/revision",
  }
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    const store = new ConversationStore(state.storage)
    await store.selectWorkspaceRepository({ repository, baseBranch: binding.baseBranch, workingBranch: binding.workingBranch }, binding.bindingID)
    await store.acknowledgeWorkspaceRepository(binding)
    await store.patch({ phase: "idle", sessionID })
  })
  return { binding, input: { text: "Tighten the regression check", idempotencyKey: "request-one", revision: { bindingID: binding.bindingID, base, commit, tree, remoteHead: prior } } }
}

// Each fixture uses one synthetic client for both endpoints under the normal per-client limit.
const clients = new Map<string, string>()
function messages(key: string, body: unknown, suffix: "" | "/replay", token = tenantToken) {
  const clientIP = clients.get(key) ?? "192.0.2." + (clients.size + 1)
  clients.set(key, clientIP)
  return SELF.fetch(`${origin}/api/conversations/${key}/messages${suffix}`, {
    method: "POST", headers: { ...headers, "cf-connecting-ip": clientIP, authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  })
}

function send(key: string, body: unknown, token?: string) {
  return messages(key, body, "", token)
}

function lookup(key: string, body: unknown) {
  return messages(key, body, "/replay")
}

it("exposes Manual Sync by default and saves Keep synced without starting a cold workspace", async () => {
  const key = defaultConversationKey("revision:sync-mode")
  await fixture(key)
  const url = `${origin}/api/conversations/${key}/workspace/sync`
  expect((await SELF.fetch(url)).status).toBe(401)
  expect(await (await SELF.fetch(url, { headers })).json()).toEqual({ mode: "manual", result: null, syncedAt: null })
  const save = await SELF.fetch(url, { method: "PUT", headers, body: JSON.stringify({ mode: "keep-synced" }) })
  expect(save.status).toBe(200)
  expect(await (await SELF.fetch(url, { headers })).json()).toMatchObject({ mode: "keep-synced" })
  expect((await SELF.fetch(url, { method: "POST", headers })).status).toBe(409)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    expect((await new ConversationStore(state.storage).get()).containerStarts).toBeUndefined()
  })
})

async function runQueued(key: string, binding: WorkspaceRepositoryReceipt, observed: {
  remote: string | null; tree: string; expectedAncestor?: string; failRemote?: boolean
  remoteAfterReserve?: string; failDispatchMarker?: boolean
}) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (instance, state) => {
    const store = new ConversationStore(state.storage), head = (await store.get()).queue?.[0]
    if (!head) throw new Error("Revision was not queued")
    await store.updateQueueHead(head.id, { nextAttemptAt: 0 })
    const calls: string[] = []
    const admissions: ConversationAdmissions = Reflect.get(instance, "admissions")
    const ports = Reflect.get(admissions, "options")
    const detachedSession = () => { throw new Error("A revision cannot start a different session") }
    ports.session = {
      resumeRevision: async (current: string) => { calls.push(`resume ${current}`); return current },
      baseline: async () => "assistant-before-revision",
      ensure: detachedSession,
    }
    ports.settings = async () => ({ streaming: false })
    ports.prompt = async (current: string, text: string) => { calls.push(`prompt ${current}: ${text}`) }
    const budget: ConversationBudgetReservations = ports.budgetReservations
    const budgetOptions = Reflect.get(budget, "options")
    budgetOptions.beforeDispatch = async () => { calls.push("renew lease") }
    budget.acquire = async () => {
      calls.push("reserve")
      const reservation = await store.ensureBudgetReservation(crypto.randomUUID())
      const date = "2026-11-23"
      await store.setBudgetReservationDate(reservation.reservationID, date)
      return { kind: "granted", reservation: { ...reservation, date } }
    }
    budget.release = async (reservation: BudgetReservation) => {
      calls.push("release")
      return store.clearBudgetReservation(reservation.reservationID, reservation.date ?? "")
    }

    instance.transport = () => ({ async fetch(input, init) {
      const request = input instanceof Request ? input : new Request(input, init)
      expect(new URL(request.url).pathname).toBe("/workspace/checks/head")
      expect(await request.json()).toEqual({ workspaceRepository: binding, ancestor: observed.expectedAncestor })
      calls.push("local head")
      return Response.json({ workspaceRepository: binding, commit, tree: observed.tree, mode: "committed_only", worktreeChanges: "unverified" })
    } })
    await Reflect.get(instance, "controlPlane").token()
    runtimeCache(instance).markVerified(instance.transport(4000), "test-generation", true)
    const github = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      expect(String(input)).toBe("https://github.com/example/revision.git/info/refs?service=git-upload-pack")
      calls.push("remote head")
      if (observed.failRemote) return Response.json({}, { status: 404 })
      const remote = calls.includes("reserve") ? observed.remoteAfterReserve ?? observed.remote : observed.remote
      const line = remote ? remote + " refs/heads/task/revision\n" : ""
      const refs = line ? (4 + line.length).toString(16).padStart(4, "0") + line : ""
      return new Response("001e# service=git-upload-pack\n0000" + refs + "0000", { headers: { "content-type": "application/x-git-upload-pack-advertisement" } })
    })
    // Dispatch marks through a fresh store created inside its transaction, so
    // the refusal must be installed on the class rather than one instance.
    const marker = observed.failDispatchMarker
      ? vi.spyOn(ConversationStore.prototype, "markBudgetReservationDispatched").mockResolvedValue(false)
      : undefined
    try { return { dispatched: await admissions.drainQueue(), calls, state: await store.get() } }
    finally { github.mockRestore(); marker?.mockRestore() }
  })
}

it("admits a revision once and dispatches it to the same session after verifying the remote ancestor and reviewed tree", async () => {
  const key = defaultConversationKey("revision:accepted")
  const { binding, input } = await fixture(key)
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((url, init) => SELF.fetch(url as string, init))
  let first: Submitted
  try {
    const cli = client({ baseUrl: origin, token: tenantToken })
    first = await cli.revise(key, input) as Submitted
    expect(first).toMatchObject({ turn: { state: "queued", revision: input.revision } })
    expect(await cli.revise(key, input)).toMatchObject({ replayed: true, turn: { id: first.turn.id } })
    await expect(cli.revise(key, { ...input, revision: { ...input.revision, tree: moved } })).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" })
  } finally { fetch.mockRestore() }

  const run = await runQueued(key, binding, { remote: prior, expectedAncestor: prior, tree })
  expect(run.dispatched).toBe(true)
  expect(run.calls).toEqual([`resume ${sessionID}`, "local head", "remote head", "reserve", "renew lease", "local head", "remote head", `prompt ${sessionID}: ${input.text}`])
  expect(run.state.turns).toMatchObject([{ id: first.turn.id, state: "running", sessionID, revision: input.revision }])
  expect(run.state.queue).toEqual([])
})

it.each([
  { reason: "REMOTE_CHANGED", remote: moved, tree },
  { reason: "REMOTE_UNVERIFIED", remote: null, tree, failRemote: true },
  { reason: "CHECKOUT_CHANGED", remote: prior, tree: moved },
])("blocks $reason durably before spending or dispatch, and leaves the next queued turn in place", async (observed) => {
  const key = defaultConversationKey(`revision:block:${observed.reason}`)
  const { binding, input } = await fixture(key)
  const first = await send(key, input)
  expect(first.status).toBe(202)
  const { turn } = await first.json<Submitted>()
  expect((await send(key, { text: "next" })).status).toBe(202)

  const run = await runQueued(key, binding, { ...observed, expectedAncestor: prior })
  expect(run.dispatched).toBe(false)
  expect(run.calls).not.toContain("reserve")
  expect(run.calls.every(call => !call.startsWith("prompt"))).toBe(true)
  expect(run.state.queue?.map(entry => entry.text)).toEqual(["next"])
  expect(run.state.budgetReservation).toBeUndefined()
  const status = await SELF.fetch(`${origin}/api/conversations/${key}/turns/${turn.id}`, { headers })
  expect(await status.json()).toMatchObject({ turn: { state: "failed", revision: { blocked: `WORKSPACE_REVISION_${observed.reason}` } } })
  expect(await (await send(key, input)).json()).toMatchObject({ replayed: true, turn: { id: turn.id, state: "failed" } })
})

it("rechecks the branch after budget acquisition and returns the hold if it moved", async () => {
  const key = defaultConversationKey("revision:remote-before-dispatch")
  const { binding, input } = await fixture(key)
  expect((await send(key, input)).status).toBe(202)
  const run = await runQueued(key, binding, { remote: prior, expectedAncestor: prior, tree, remoteAfterReserve: moved })
  expect(run.calls).toEqual([`resume ${sessionID}`, "local head", "remote head", "reserve", "renew lease", "local head", "remote head", "release"])
  expect(run.dispatched).toBe(false)
  expect(run.state.budgetReservation).toBeUndefined()
  expect(run.state.turns).toMatchObject([{ state: "failed", revision: { blocked: "WORKSPACE_REVISION_REMOTE_CHANGED" } }])
})

it("returns a retained undispatched hold when the next attempt discovers a stale revision", async () => {
  const key = defaultConversationKey("revision:retry-hold")
  const { binding, input } = await fixture(key)
  expect((await send(key, input)).status).toBe(202)
  const failedMarker = await runQueued(key, binding, { remote: prior, expectedAncestor: prior, tree, failDispatchMarker: true })
  expect(failedMarker.dispatched).toBe(false)
  expect(failedMarker.state.budgetReservation).toMatchObject({ dispatched: false })
  const run = await runQueued(key, binding, { remote: moved, expectedAncestor: prior, tree })
  expect(run.calls).toEqual([`resume ${sessionID}`, "local head", "remote head", "release"])
  expect(run.state.budgetReservation).toBeUndefined()
  expect(run.state.turns).toMatchObject([{ state: "failed", revision: { blocked: "WORKSPACE_REVISION_REMOTE_CHANGED" } }])
})

it("rejects a key owned by an unguarded follow-up and reports displaced revisions as cancelled", async () => {
  const key = defaultConversationKey("revision:replace")
  const { input } = await fixture(key)
  await runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, state) => {
    await new ConversationStore(state.storage).enqueue({ id: "interrupt-queue", enqueuedAt: Date.now(), source: "http",
      text: "ordinary interrupt follow-up", idempotencyKey: "interrupt-key", attempts: 0, nextAttemptAt: Date.now() + 60_000 })
  })
  expect((await lookup(key, { ...input, idempotencyKey: "interrupt-key" })).status).toBe(409)
  const conflict = await send(key, { ...input, idempotencyKey: "interrupt-key" })
  expect(conflict.status).toBe(409)
  expect(await conflict.json()).toEqual({ ok: false, error: "idempotency_conflict", code: "WORKSPACE_REVISION_KEY_CONFLICT" })
  const accepted = await send(key, input)
  expect(accepted.status).toBe(202)
  const { turn } = await accepted.json<Submitted>()
  expect((await send(key, { text: "replacement", replaceQueue: true })).status).toBe(202)
  expect(await (await send(key, input)).json()).toMatchObject({ replayed: true, turn: { id: turn.id, state: "cancelled" } })
})

it("requires authorization, one stable idempotency key, and an explicit remote expectation", async () => {
  const key = defaultConversationKey("revision:validation")
  const { input } = await fixture(key)
  expect((await send(key, input, "invalid")).status).toBe(401)
  expect((await send(key, { ...input, idempotencyKey: undefined })).status).toBe(400)
  expect((await send(key, { ...input, delivery: "steer" })).status).toBe(400)
  expect((await send(key, { ...input, revision: { ...input.revision, remoteHead: undefined } })).status).toBe(400)
  const accepted = await send(key, { ...input, revision: { ...input.revision, remoteHead: null } })
  expect(accepted.status).toBe(202)
  expect(await accepted.json()).toMatchObject({ turn: { revision: { remoteHead: null } } })
})

async function snapshot(key: string) {
  return runInDurableObject(env.CONVERSATION.getByName(key), async (_instance, { storage }) => ({
    rows: [...await storage.list()], alarm: await storage.getAlarm(),
  }))
}

async function expectRevisionReplay(response: Response, turn: object) {
  expect(response.status).toBe(200)
  const receipt = await response.json()
  expect(receipt).toMatchObject({ ok: true, replayed: true, duplicate: true, turn })
  expect(receipt).not.toHaveProperty("sessionID")
  expect(receipt).not.toHaveProperty("turn.revision.sessionID")
  return receipt
}

it("looks up the historical revision digest without admitting work, borrowing runtime or scheduling a wake", async () => {
  const key = defaultConversationKey("revision:identity")
  const { input, binding } = await fixture(key)
  const revision = { bindingID: binding.bindingID, base, commit, tree, remoteHead: null }
  const original = { ...input, user: "Reviewer", revision }
  const response = await send(key, original)
  expect(response.status).toBe(202)
  const first = await response.json<Submitted & { queue: { id: string } }>()
  const prompt = "Reviewer: " + input.text
  const digest = await turnDigest({ delivery: "revision", text: JSON.stringify([revision, prompt]) })
  const effects: string[] = []
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, { storage }) => {
    const store = new ConversationStore(storage)
    expect((await store.get()).queue).toMatchObject([{ id: first.queue.id, text: prompt }])
    expect(await store.getTurn(first.turn.id)).toMatchObject({ digest, revision: { ...revision, sessionID } })
    await store.patch({ sessionID: "ses_unrelated" })
    const fail = (what: string) => () => { effects.push(what); throw new Error("Unexpected " + what) }
    instance.transport = fail("runtime")
    Reflect.get(instance, "admissions").enqueue = fail("admission")
    Reflect.get(instance, "scheduler").schedule = fail("schedule")
  })
  const normalized = { ...original, text: "  " + input.text + "  ", replaceQueue: false, delivery: "queue",
    revision: { remoteHead: null, commit, tree, base, bindingID: binding.bindingID } }
  const before = await snapshot(key)
  const remote = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected remote call"))
  try {
    for (const request of [lookup, send]) {
      const replay = await expectRevisionReplay(await request(key, normalized), { id: first.turn.id, state: "queued", revision })
      expect(replay).toMatchObject({ queued: true, queue: { id: first.queue.id, position: 1, depth: 1 } })
      expect(JSON.stringify(replay)).not.toContain("ses_unrelated")
    }
    expect(remote).not.toHaveBeenCalled()
    expect(effects).toEqual([])
    expect(await snapshot(key)).toEqual(before)
  } finally { remote.mockRestore() }
})

it("replays an accepted revision before session and maintenance checks while refusing fresh submissions", async () => {
  const key = defaultConversationKey("revision:maintenance")
  const { input } = await fixture(key)
  const { turn } = await (await send(key, input)).json<Submitted>()
  const fresh = { ...input, idempotencyKey: "different-key" }
  let pending = true
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, { storage }) => {
    await new ConversationStore(storage).patch({ sessionID: undefined })
    Reflect.get(instance, "providerRepair").hasPending = async () => pending
  })
  for (const blocked of [true, false]) {
    pending = blocked
    for (const request of [send, lookup]) await expectRevisionReplay(await request(key, input), { id: turn.id, state: "queued" })
    const refused = await send(key, fresh)
    expect(refused.status).toBe(409)
    expect(await refused.json()).toMatchObject({ code: blocked ? "PROVIDER_REPAIR_PENDING" : "WORKSPACE_REVISION_SESSION_UNAVAILABLE" })
    const missing = await lookup(key, fresh)
    expect(missing.status).toBe(410)
    expect(await missing.json()).toMatchObject({ error: "submission_key_missing", disposition: "missing" })
  }
})

it("distinguishes revision changes and rejects invalid options on both public endpoints", async () => {
  const key = defaultConversationKey("revision:conflicts")
  const { input } = await fixture(key)
  const { revision } = input
  const { turn } = await (await send(key, input)).json<Submitted>()
  const changed = [{ bindingID: crypto.randomUUID() }, { base: moved }, { commit: moved }, { tree: moved }, { remoteHead: null }]
    .map(change => ({ ...input, revision: { ...revision, ...change } }))
  const invalid = [{ revision: { ...revision, remoteHead: undefined } }, { revision: { ...revision, extra: 1 } },
    { revision: { ...revision, tree: "short" } }, { revision: null }, { idempotencyKey: undefined }, { replaceQueue: true },
    { delivery: "interrupt" }, { delivery: "steer" }, { workOrder: { context: "extra" } }, { model: "foo/bar" }, { nativeCheckGrant: "synthetic" }]
  const before = await snapshot(key)
  for (const request of [lookup, send]) {
    for (const body of [...changed, { ...input, user: "Other" }, { ...input, text: "Other" }]) {
      const conflict = await request(key, body)
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict", turnID: turn.id })
    }
    for (const options of invalid) expect((await request(key, { ...input, ...options })).status).toBe(400)
  }
  expect(await snapshot(key)).toEqual(before)
})

it.each(["queue", "steer"])("keeps revision keys separate from %s keys in both directions", async delivery => {
  const key = defaultConversationKey("revision:alias-" + delivery)
  const { input } = await fixture(key)
  const { text, idempotencyKey } = input
  const other = { text, delivery, idempotencyKey: "ordinary" }
  await runInDurableObject(env.CONVERSATION.getByName(key), async (instance, { storage }) => {
    await new ConversationStore(storage).patch({ phase: "running", runStartedAt: Date.now(),
      budgetReservation: { reservationID: "synthetic-hold", date: "2026-12-13", dispatched: true } })
    Reflect.get(Reflect.get(instance, "deliveryControls"), "options").steer = async () => {}
  })
  expect((await send(key, other)).status).toBe(delivery === "queue" ? 202 : 200)
  expect((await send(key, input)).status).toBe(202)
  const before = await snapshot(key)
  for (const request of [lookup, send]) {
    for (const body of [{ ...input, idempotencyKey: other.idempotencyKey }, { ...other, idempotencyKey }]) {
      const conflict = await request(key, body)
      expect(conflict.status).toBe(409)
      expect(await conflict.json()).toMatchObject({ error: "idempotency_conflict" })
    }
  }
  expect(await snapshot(key)).toEqual(before)
})

it("recovers a blocked revision across restart and pruning until the seven-day boundary", async () => {
  const key = defaultConversationKey("revision:archive")
  const { input, binding } = await fixture(key)
  const start = Date.now()
  const clock = vi.spyOn(Date, "now").mockReturnValue(start)
  const stub = () => env.CONVERSATION.getByName(key)
  try {
    const { turn } = await (await send(key, input)).json<Submitted>()
    const run = await runQueued(key, binding, { remote: moved, expectedAncestor: prior, tree })
    expect(run.dispatched).toBe(false)
    await expect(runInDurableObject(stub(), (_instance, runtime) => runtime.abort())).rejects.toThrow(/called abort/i)
    const failed = { id: turn.id, state: "failed" }
    await expectRevisionReplay(await lookup(key, input), { ...failed, revision: { blocked: "WORKSPACE_REVISION_REMOTE_CHANGED" } })
    clock.mockReturnValue(start + TURN_RETENTION_MS + 1)
    await runInDurableObject(stub(), async (_instance, { storage }) => {
      const store = new ConversationStore(storage)
      for (let index = 0; index < TURN_RETENTION_COUNT; index++) {
        await store.beginTurn(newTurn({ state: "completed", delivery: "queue", digest: "other-" + index }))
      }
      expect(await store.getTurn(turn.id)).toBeUndefined()
      await store.patch({ sessionID: undefined })
    })
    clock.mockReturnValue(start + 7 * 86_400_000 - 1)
    const before = await snapshot(key)
    for (const request of [lookup, send]) {
      await expectRevisionReplay(await request(key, input), failed)
      expect((await request(key, { ...input, revision: { ...input.revision, commit: moved } })).status).toBe(409)
    }
    expect(await snapshot(key)).toEqual(before)
    clock.mockReturnValue(start + 7 * 86_400_000)
    expect((await lookup(key, input)).status).toBe(410)
  } finally { clock.mockRestore() }
})
