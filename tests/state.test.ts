import { describe, expect, test } from "bun:test"
import { benignSlackControlCommand, isBenignSlackControlTombstones, canTransition, ConversationStore, hasBenignSlackControlHistory, type KeyValueStorage, type QueuedMessage } from "../src/state"
import { DEFAULT_QUEUE_CAPACITY, MAX_QUEUE_CAPACITY, queueCapacity } from "../src/queue"

function fakeStorage(): KeyValueStorage & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>()
  return {
    map,
    async get<T>(key: string): Promise<T | undefined> {
      return map.get(key) as T | undefined
    },
    async put(key: string, value: unknown): Promise<void> {
      map.set(key, value)
    },
    async delete(key: string): Promise<boolean> { return map.delete(key) },
  }
}

describe("ConversationStore", () => {
  test("starts empty", async () => {
    const store = new ConversationStore(fakeStorage())
    expect(await store.get()).toEqual({ queue: [], seen: [], pending: {}, permissionNotifications: {} })
  })

  test("control history uses UTF-16 identity, sparse every and exact enumerable fields", async () => {
    const store = new ConversationStore(fakeStorage())
    const id = "😀".repeat(127) + "x\ud800"
    await store.claimEvent(id, "checks")
    const state = await store.get()
    expect(hasBenignSlackControlHistory(state)).toBe(true)
    expect(benignSlackControlCommand("checks\ud800")).toBeUndefined()
    const row = { schemaVersion: 1, kind: "benign_slack_control", command: "help", at: 0 }
    expect(isBenignSlackControlTombstones({ [id]: row }, state)).toBe(true)
    expect(isBenignSlackControlTombstones({ [id + "x"]: row }, state)).toBe(false)
    expect(isBenignSlackControlTombstones({ [id]: { ...row, extra: undefined } }, state)).toBe(false)
    state.seen[0] = id.slice(0, -1) + "\ufffd"
    expect(hasBenignSlackControlHistory(state)).toBe(false)
    const events = state.slackControlHistory?.events
    if (!events) throw new Error("missing history")
    delete events[0]
    expect(hasBenignSlackControlHistory(state)).toBe(true)
    events[0] = { id: "wrong", get command(): "help" { throw new Error("late getter") } }
    expect(hasBenignSlackControlHistory(state)).toBe(false)
  })

  test("expiry is exclusive and benign marks retain unproven rows", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const now = Date.UTC(2026, 1, 1)
    const key = "tombstones:2026-02-01"
    const original = Date.now
    try {
      Date.now = () => now
      const cutoff = now - 86_400_000
      storage.map.set(key, { old: cutoff, live: cutoff + 1, future: now + 1 })
      expect(await store.claimEvent("live")).toBe(false)
      expect(await store.claimEvent("future")).toBe(true)
      expect(await store.claimEvent("old")).toBe(true)
      await store.markTombstone("old", "help")
      expect(storage.map.get(key)).toMatchObject({ old: cutoff })
      await store.markTombstone("other")
      expect(storage.map.get(key)).toEqual({ live: cutoff + 1, future: now + 1, other: now })
    } finally {
      Date.now = original
    }
  })

  test("typed harmless control tombstones retain dedupe beyond the bounded seen window", async () => {
    const store = new ConversationStore(fakeStorage())
    await store.claimEvent("old-help", "help")
    await store.markTombstone("old-help", "help")
    for (let index = 0; index < 205; index++) await store.claimEvent("help-" + index, "help")
    const current = await store.get()
    expect(current.seen).toHaveLength(200)
    expect(current.slackControlHistory?.events).toHaveLength(200)
    expect(hasBenignSlackControlHistory(current)).toBe(true)
    expect(await store.claimEvent("old-help", "help")).toBe(false)
    expect(await store.claimEvent("ordinary-work")).toBe(true)
    expect((await store.get()).slackControlHistory).toBeUndefined()
    await store.releaseEvent("ordinary-work")
    await store.claimEvent("later-help", "help")
    expect(hasBenignSlackControlHistory(await store.get())).toBe(false)
  })

  test("claims event ids and releases failed ones", async () => {
    const store = new ConversationStore(fakeStorage())
    expect(await store.claimEvent("evt_1")).toBe(true)
    expect(await store.claimEvent("evt_1")).toBe(false)
    expect(await store.claimEvent("evt_2")).toBe(true)
    await store.releaseEvent("evt_1")
    expect(await store.claimEvent("evt_1")).toBe(true)
  })

  test("patch merges into the latest state without clobbering other fields", async () => {
    const store = new ConversationStore(fakeStorage())
    await store.setSession("ses_1", "slack", { channel: "C1" })
    await store.rememberPermission("req_1", "ses_1")
    await store.patch({ lastReply: "hello" })
    const state = await store.get()
    expect(state.lastReply).toBe("hello")
    expect(state.pending).toEqual({ req_1: "ses_1" })
    expect(state.sessionID).toBe("ses_1")
  })

  test("guards lifecycle transitions", async () => {
    const store = new ConversationStore(fakeStorage())
    // A run cannot start before it is admitted.
    expect(await store.advance("running")).toBe(false)
    expect(await store.advance("admitting")).toBe(true)
    expect(await store.advance("running")).toBe(true)
    // A running turn cannot be demoted to the queue.
    expect(await store.advance("queued")).toBe(false)
    expect(await store.advance("settling")).toBe(true)
    expect(await store.advance("idle")).toBe(true)
  })

  test("transition table", () => {
    expect(canTransition("idle", "admitting")).toBe(true)
    expect(canTransition("admitting", "running")).toBe(true)
    expect(canTransition("running", "settling")).toBe(true)
    expect(canTransition("settling", "idle")).toBe(true)
    expect(canTransition("idle", "running")).toBe(false)
    expect(canTransition("running", "queued")).toBe(false)
    expect(canTransition("settling", "admitting")).toBe(false)
  })

  test("permission snapshots preserve native holes, duplicates and saved row identity", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const saved = { sessionID: "s", attempts: 3, delivered: true, nextAttemptAt: 8 }
    const original = { sessionID: "s", pending: { a: "s", b: "s" }, permissionNotifications: { a: saved, b: saved } }
    storage.map.set("state", original)
    await store.syncPermissions("s", ["a", "a"])
    await store.syncPermissions("s", new Array<string>(2))
    expect(storage.map.get("state")).toBe(original)
    await expect(store.syncPermissions("s", new Array<string>(1))).rejects.toThrow(TypeError)
    expect(storage.map.get("state")).toBe(original)
    await store.syncPermissions("s", ["a", "a", "__proto__"])
    const state = await store.get()
    expect(state.permissionNotifications?.a).toBe(saved)
    expect(Object.keys(state.pending)).toEqual(["a", "__proto__"])
    expect(state.permissionNotifications?.["__proto__"]).toEqual({ sessionID: "s", attempts: 0, delivered: false, nextAttemptAt: 0 })
    await store.rememberPermissions(new Array<string>(1), "s")
    expect(await store.peekPermission("undefined")).toBe("s")
  })

  test("permission completion captures the notice before owner checks and skips stale patches", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const reads: string[] = []
    const saved = { get sessionID() { reads.push("owner"); return "s" }, attempts: 1, delivered: false, nextAttemptAt: 0 }
    const original = {
      sessionID: "s",
      pending: { get a() { reads.push("pending"); return "s" } },
      permissionNotifications: { get a() { reads.push("notice"); return saved } },
    }
    storage.map.set("state", original)
    const patch = { get delivered() { reads.push("patch"); return true } }
    expect(await store.updatePermissionNotification("a", "old", patch)).toBe(false)
    await store.clearPermission("a", "old")
    expect(reads).toEqual(["notice", "pending"])
    expect(storage.map.get("state")).toBe(original)
    reads.length = 0
    expect(await store.updatePermissionNotification("a", "s", patch)).toBe(true)
    expect(reads).toEqual(["notice", "pending", "owner", "notice", "owner", "patch"])
    expect((await store.get()).permissionNotifications?.a).not.toBe(saved)
    reads.length = 0
    await store.clearPermission("a", "s")
    expect(reads).toEqual(["pending", "pending", "pending"])
    expect((await store.get()).permissionNotifications).toEqual({})
  })

  test("records a batch of pending permissions with one write", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    await store.rememberPermissions(["req_1", "req_2", "req_3"], "ses_1")
    expect(await store.get()).toMatchObject({
      pending: { req_1: "ses_1", req_2: "ses_1", req_3: "ses_1" },
    })
    await store.rememberPermissions([], "ses_1")
    expect(Object.keys((await store.get()).pending)).toHaveLength(3)
  })

  test("keeps the session, transport and Slack target", async () => {
    const store = new ConversationStore(fakeStorage())
    await store.setSession("ses_1", "slack", { channel: "C1", replyTs: "111.222" })
    const state = await store.get()
    expect(state.sessionID).toBe("ses_1")
    expect(state.transport).toBe("slack")
    expect(state.slack).toEqual({ channel: "C1", replyTs: "111.222" })
  })

  test("peeks a permission, then clears it after the reply", async () => {
    const store = new ConversationStore(fakeStorage())
    await store.rememberPermission("req_1", "ses_1")
    expect(await store.peekPermission("req_1")).toBe("ses_1")
    expect(await store.peekPermission("req_1")).toBe("ses_1")
    await store.clearPermission("req_1")
    expect(await store.peekPermission("req_1")).toBeUndefined()
  })

  test("sequences SSE events and replays after an id", async () => {
    const store = new ConversationStore(fakeStorage())
    const first = await store.appendEvent({ type: "assistant", text: "one" })
    const second = await store.appendEvent({ type: "settled" })

    expect([first, second]).toEqual([1, 2])
    expect((await store.eventsAfter(0)).map((entry) => entry.seq)).toEqual([1, 2])
    expect((await store.eventsAfter(1)).map((entry) => entry.seq)).toEqual([2])
    expect(await store.eventsAfter(2)).toEqual([])
  })

  test("serializes concurrent appends without duplicating ids or reordering", async () => {
    const store = new ConversationStore(fakeStorage())
    const seqs = await Promise.all([
      store.appendEvent({ type: "assistant", text: "one" }),
      store.appendEvent({ type: "settled" }),
      store.appendEvent({ type: "assistant", text: "two" }),
    ])

    expect(seqs).toEqual([1, 2, 3])
    const log = await store.eventsAfter(0)
    expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3])
    expect(log.map((entry) => entry.event.type)).toEqual(["assistant", "settled", "assistant"])
  })

  test("caps the event log", async () => {
    const store = new ConversationStore(fakeStorage())
    for (let i = 0; i < 250; i++) await store.appendEvent({ type: "settled" })
    const all = await store.eventsAfter(0)
    expect(all.length).toBe(200)
    expect(all.at(-1)?.seq).toBe(250)
  })

  test("caps the dedupe list", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    for (let i = 0; i < 250; i++) await store.claimEvent(`evt_${i}`)
    const state = await store.get()
    expect(state.seen.length).toBe(200)
    expect(state.seen[state.seen.length - 1]).toBe("evt_249")
  })

  test("serializes concurrent patches so no field is lost", async () => {
    const store = new ConversationStore(fakeStorage())
    await Promise.all([
      store.patch({ sessionID: "ses_1" }),
      store.patch({ lastReply: "one" }),
      store.patch({ lastSlackReply: "two" }),
      store.patch({ checkpointFingerprint: "fp" }),
      store.patch({ lastTurnError: "boom" }),
    ])
    expect(await store.get()).toMatchObject({
      sessionID: "ses_1",
      lastReply: "one",
      lastSlackReply: "two",
      checkpointFingerprint: "fp",
      lastTurnError: "boom",
    })
  })

  test("admits a concurrently delivered event exactly once", async () => {
    const store = new ConversationStore(fakeStorage())
    const results = await Promise.all([
      store.claimEvent("evt_dup"),
      store.claimEvent("evt_dup"),
      store.claimEvent("evt_dup"),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect((await store.get()).seen).toEqual(["evt_dup"])
  })

  test("keeps a tombstone across UTC midnight after the seen window evicts it", async () => {
    const originalNow = Date.now
    let now = Date.UTC(2026, 0, 1, 23, 59)
    Date.now = () => now
    try {
      const store = new ConversationStore(fakeStorage())
      await store.markTombstone("cmd_before_midnight")
      for (let i = 0; i < 250; i++) await store.claimEvent(`other_${i}`)
      expect((await store.get()).seen).not.toContain("cmd_before_midnight")

      now = Date.UTC(2026, 0, 2, 0, 1)
      expect(await store.claimEvent("cmd_before_midnight")).toBe(false)
    } finally {
      Date.now = originalNow
    }
  })

  test("expires tombstones at 24 hours", async () => {
    const originalNow = Date.now
    const markedAt = Date.UTC(2026, 0, 1, 23, 59)
    let now = markedAt
    Date.now = () => now
    try {
      const store = new ConversationStore(fakeStorage())
      await store.markTombstone("cmd_expiring")
      now = markedAt + 24 * 60 * 60 * 1000
      expect(await store.claimEvent("cmd_expiring")).toBe(true)
    } finally {
      Date.now = originalNow
    }
  })

  test("serializes concurrent tombstone updates without losing either id", async () => {
    const originalNow = Date.now
    Date.now = () => Date.UTC(2026, 4, 3, 10)
    try {
      const store = new ConversationStore(fakeStorage())
      await Promise.all([store.markTombstone("cmd_a"), store.markTombstone("cmd_b")])
      for (let i = 0; i < 250; i++) await store.claimEvent(`noise_${i}`)
      expect(await store.claimEvent("cmd_a")).toBe(false)
      expect(await store.claimEvent("cmd_b")).toBe(false)
    } finally {
      Date.now = originalNow
    }
  })

  test("keeps every pending permission recorded concurrently", async () => {
    const store = new ConversationStore(fakeStorage())
    await Promise.all([
      store.rememberPermission("req_1", "ses_1"),
      store.rememberPermission("req_2", "ses_1"),
      store.rememberPermission("req_3", "ses_1"),
    ])
    expect((await store.get()).pending).toEqual({
      req_1: "ses_1",
      req_2: "ses_1",
      req_3: "ses_1",
    })
  })

  test("appends FIFO up to capacity without losing entries", async () => {
    const store = new ConversationStore(fakeStorage())
    const entry = (id: string): QueuedMessage => ({ id, enqueuedAt: Number(id.slice(1)), source: "http", text: id, attempts: 0 })
    expect(await store.enqueue(entry("q1"), 2)).toMatchObject({ kind: "enqueued", position: 1, depth: 1 })
    expect(await store.enqueue(entry("q2"), 2)).toMatchObject({ kind: "enqueued", position: 2, depth: 2 })
    expect(await store.enqueue(entry("q3"), 2)).toMatchObject({ kind: "queue_full", depth: 2, limit: 2 })
    expect((await store.get()).queue?.map(({ id }) => id)).toEqual(["q1", "q2"])
    expect((await store.get()).budgetReservation).toBeUndefined()
  })

  test("supports explicit replacement but refuses replacement during admission", async () => {
    const store = new ConversationStore(fakeStorage())
    const entry: QueuedMessage = { id: "q1", enqueuedAt: 1, source: "http", text: "first", attempts: 0 }
    await store.enqueue(entry)
    await store.enqueue({ ...entry, id: "q2", text: "second" })
    expect(await store.enqueue({ ...entry, id: "q3" }, 10, true)).toMatchObject({ kind: "enqueued", depth: 1 })
    await store.patch({ phase: "admitting" })
    expect(await store.enqueue({ ...entry, id: "q4" }, 10, true)).toMatchObject({ kind: "admission_in_progress" })
    expect((await store.get()).queue?.map(({ id }) => id)).toEqual(["q3"])
  })

  test("normalizes legacy singleton deterministically and persists it on mutation", async () => {
    const storage = fakeStorage()
    storage.map.set("state", { queued: { text: "old", attempts: 2, slack: { channel: "C1" } }, seen: [], pending: {} })
    const store = new ConversationStore(storage)
    expect((await store.get()).queue).toEqual([{ id: "legacy-queued", enqueuedAt: 0, source: "slack", text: "old", attempts: 2, slack: { channel: "C1" } }])
    expect((await store.get()).queued).toBeUndefined()
    await store.patch({ lastReply: "mutation" })
    expect(storage.map.get("state")).toMatchObject({ queue: [{ id: "legacy-queued", enqueuedAt: 0, source: "slack" }], lastReply: "mutation" })
    expect(storage.map.get("state")).not.toHaveProperty("queued")
  })

  test("dispatch marker consumes only a matching queue head and preserves the tail", async () => {
    const store = new ConversationStore(fakeStorage())
    const entry = (id: string): QueuedMessage => ({ id, enqueuedAt: 1, source: "http", text: id, attempts: 0 })
    await store.enqueue(entry("head"))
    await store.enqueue(entry("tail"))
    const reservation = await store.ensureBudgetReservation("r1")
    await store.setBudgetReservationDate(reservation.reservationID, "2026-11-14")
    expect(await store.markBudgetReservationDispatched("r1", "2026-11-14", undefined, { queueID: "wrong" })).toBe(false)
    expect(await store.markBudgetReservationDispatched("r1", "2026-11-14", undefined, { queueID: "head" })).toBe(true)
    const state = await store.get()
    expect(state.queue?.map(({ id }) => id)).toEqual(["tail"])
    expect(state.budgetReservation).toMatchObject({ reservationID: "r1", dispatched: true })
  })

  test("head removal is ID-fenced and leaves every later FIFO item in order", async () => {
    const store = new ConversationStore(fakeStorage())
    const entry = (id: string): QueuedMessage => ({ id, enqueuedAt: Number(id.slice(1)), source: "http", text: id, attempts: 0 })
    await store.enqueue(entry("q1"))
    await store.enqueue(entry("q2"))
    await store.enqueue(entry("q3"))
    expect(await store.removeQueueHead("q2")).toBe(false)
    expect(await store.removeQueueHead("q1")).toBe(true)
    expect((await store.get()).queue?.map(({ id }) => id)).toEqual(["q2", "q3"])
  })

  test("preserves idempotency metadata when recreating a queue head", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    await store.enqueue({
      id: "same-queue-item",
      idempotencyKey: "request-1",
      enqueuedAt: 1,
      source: "http",
      text: "retry me",
      attempts: 0,
    })
    expect(await store.updateQueueHead("same-queue-item", { attempts: 1, lastError: "temporary" })).toBe(true)
    const restartedStore = new ConversationStore(storage)
    expect((await restartedStore.get()).queue?.[0]).toMatchObject({
      id: "same-queue-item",
      idempotencyKey: "request-1",
      attempts: 1,
      lastError: "temporary",
    })
  })

  test("queue capacity uses a documented bounded fallback", () => {
    expect(queueCapacity(undefined)).toBe(DEFAULT_QUEUE_CAPACITY)
    expect(queueCapacity("7")).toBe(7)
    expect(queueCapacity(0)).toBe(DEFAULT_QUEUE_CAPACITY)
    expect(queueCapacity(MAX_QUEUE_CAPACITY + 1)).toBe(DEFAULT_QUEUE_CAPACITY)
    expect(queueCapacity(2.5)).toBe(DEFAULT_QUEUE_CAPACITY)
  })

  test("increments a counter atomically", async () => {
    const store = new ConversationStore(fakeStorage())
    const values = await Promise.all([
      store.increment("containerStarts"),
      store.increment("containerStarts"),
      store.increment("containerStarts"),
    ])
    expect(values.sort((a, b) => a - b)).toEqual([1, 2, 3])
    expect((await store.get()).containerStarts).toBe(3)
  })

  test("preserves concurrent FIFO appends", async () => {
    const store = new ConversationStore(fakeStorage())
    const results = await Promise.all([
      store.enqueue({ id: "one", enqueuedAt: 1, source: "http", text: "one", attempts: 0 }),
      store.enqueue({ id: "two", enqueuedAt: 2, source: "http", text: "two", attempts: 0 }),
      store.enqueue({ id: "three", enqueuedAt: 3, source: "http", text: "three", attempts: 0 }),
    ])
    expect(results.every((result) => result.kind === "enqueued")).toBe(true)
    const state = await store.get()
    expect(state.phase).toBe("queued")
    expect(state.queue?.map(({ text }) => text)).toEqual(["one", "two", "three"])
  })

  test("fills missing fields from a record written by an older build", async () => {
    const storage = fakeStorage()
    storage.map.set("state", { phase: "idle", sessionID: "ses_old" })
    const store = new ConversationStore(storage)
    expect(await store.get()).toMatchObject({ phase: "idle", sessionID: "ses_old", seen: [], pending: {} })
    // A claim must not throw on the missing `seen` field.
    expect(await store.claimEvent("evt_1")).toBe(true)
    expect((await store.get()).seen).toEqual(["evt_1"])
  })
})

describe("budget hold transactions", () => {
  test("concurrent retries share the persisted proposal and repeated dates skip writes", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const [first, retry] = await Promise.all([store.ensureBudgetReservation("r\ud800"), store.ensureBudgetReservation("other")])
    expect(retry).toBe(first)
    expect(Object.hasOwn(first, "date")).toBe(false)
    expect(await store.setBudgetReservationDate("r\ufffd", "day")).toBe(false)
    expect(await store.setBudgetReservationDate(first.reservationID, "day")).toBe(true)
    const saved = storage.map.get("state")
    expect(await store.setBudgetReservationDate(first.reservationID, "day")).toBe(true)
    expect(storage.map.get("state")).toBe(saved)
    expect(await store.clearUndispatchedBudgetProposal(first)).toBe(false)
  })

  test("strict dispatch flags and failed ownership checks leave later getters untouched", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const late = new Error("late read")
    const hold = { reservationID: "r", dispatched: 0, get date(): string { throw late } }
    const before = { budgetReservation: hold }
    storage.map.set("state", before)
    expect(await store.setBudgetReservationDate("r", "day")).toBe(false)
    expect(await store.clearDeniedBudgetProposal("r")).toBe(false)
    expect(await store.markBudgetReservationDispatched("other", "day", undefined, {
      get queueID(): string { throw late },
    })).toBe(false)
    await expect(store.clearBudgetReservation("r", "day")).rejects.toBe(late)
    expect(storage.map.get("state")).toBe(before)
    expect(Object.is(await store.ensureBudgetReservation("retry"), hold)).toBe(true)
  })

  test("clears preserve absent phase and exact reconciliation marker", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const proposal = await store.ensureBudgetReservation("r")
    expect(await store.clearUndispatchedBudgetProposal(proposal)).toBe(true)
    expect(Object.hasOwn(await store.get(), "phase")).toBe(false)
    expect(Object.hasOwn(await store.get(), "budgetReservation")).toBe(true)
    const marker = { receiptID: "ack", reservationID: "r", kind: "observed_actual" as const,
      createdAt: Number.MAX_SAFE_INTEGER, usageDate: "day", actualCostUSD: Number.MIN_VALUE }
    const input = { reservationID: "r", date: "day", sessionID: "s", marker }
    for (const dispatched of [1, true]) {
      storage.map.set("state", { sessionID: "s", budgetReservation: { reservationID: "r", date: "day", dispatched } })
      expect(await store.clearOperatorReconciledReservation(input)).toBe(dispatched === true)
    }
    const state = await store.get()
    expect(state.operatorReconciliation).toBe(marker)
    expect(Object.hasOwn(state, "settlementError")).toBe(true)
  })
})

test("legacy state normalization keeps native identities and patch refusal order", async () => {
  const storage = fakeStorage()
  const store = new ConversationStore(storage)
  const pending: string[] = []
  const queue: QueuedMessage[] = []
  const seen: string[] = []
  storage.map.set("state", { queued: { text: "old", attempts: 0 }, queue, seen, pending, permissionNotifications: false })
  const result = await store.get()
  expect(result.queue).toBe(queue)
  expect(result.seen).toBe(seen)
  expect(Object.is(result.pending, pending)).toBe(true)
  expect(result.permissionNotifications).toEqual({})
  expect(Object.hasOwn(result, "queued")).toBe(false)
  await expect(store.patch({ workspaceRepository: undefined, slackControlHistory: undefined }))
    .rejects.toThrow("Slack control provenance requires a claimed control event")
  await expect(store.patch({ workspaceRepositoryImport: undefined }))
    .rejects.toThrow("Workspace repository binding conflicts with existing workspace state.")
})

describe("state history decisions", () => {
  test("rollover retains only the last reply per surviving turn without inspecting skipped fields", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const id = "a"
    const text = "\ud800\0private"
    storage.map.set("state", { turns: [{ id }] })
    storage.map.set("events", [
      { event: { type: "reset", get turnID() { throw new Error("wrong kind") } } },
      { event: { type: "assistant", turnID: "", get text() { throw new Error("missing turn") } } },
      { event: { type: "assistant", turnID: "gone", text: "expired" } },
      { event: { type: "assistant", turnID: id, text: "old" } },
      { event: { type: "assistant", turnID: id, text } },
      ...Array.from({ length: 199 }, (_, i) => ({ seq: i + 1, event: { type: "reset" } })),
    ])
    storage.map.set("seq", 199)
    await store.appendEvent({ type: "settled" })
    expect(storage.map.has("turnReply:gone")).toBe(false)
    expect(await store.readTurnOutput(id)).toMatchObject({ cursor: 200, reply: text, hasOutput: true })
    await store.appendEvent({ type: "assistant", turnID: id, text: "" })
    await store.appendEvent({ type: "settled", turnID: id })
    expect(await store.readTurnOutput(id)).toMatchObject({ cursor: 202, reply: "", hasOutput: true })
  })

  test("reads live identity before kind and rechecks kind before touching text", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    storage.map.set("state", { turns: [{ id: "a" }, { id: "b" }] })
    let kinds = 0
    storage.map.set("events", [
      { seq: 1, event: { turnID: "a", get type() { return ++kinds === 1 ? "assistant" : "reset" },
        get text() { throw new Error("changed kind") } } },
      { seq: 2, event: { turnID: "other", get type() { throw new Error("wrong turn") } } },
    ])
    expect(await store.readTurnOutput("a")).toMatchObject({ hasOutput: true, reply: undefined })
    expect(kinds).toBe(2)
    expect(await store.readTurnOutput("b")).toMatchObject({ hasOutput: false })
  })

  test("equal phases and workspace retries leave storage intact; mismatches fail closed", async () => {
    const storage = fakeStorage()
    const store = new ConversationStore(storage)
    const state = { phase: "settling" }
    storage.map.set("state", state)
    expect(await store.advance("settling")).toBe(true)
    expect(storage.map.get("state")).toBe(state)
    expect(await store.claimEvent("E1", "workspace")).toBe(true)
    const key = [...storage.map.keys()].find(name => name !== "state")
    if (!key) throw new Error("missing workspace record")
    const prior = storage.map.get(key)
    expect(await store.claimEvent("E1", "workspace")).toBe(false)
    expect(storage.map.get(key)).toBe(prior)
    storage.map.set(key, { schemaVersion: 1, eventID: "E2", at: Date.now() })
    await expect(store.claimEvent("E1", "workspace")).rejects.toThrow("Invalid workspace event identity")
  })
})
