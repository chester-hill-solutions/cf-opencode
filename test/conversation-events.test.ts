import { describe, expect, it } from "vitest"
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test"
import { defaultConversationKey, defaultTenantKey } from "./helpers/tenant-api-key"
import { ConversationStore } from "../src/state"
import type { Conversation } from "../src/conversation"
import type { ConversationEventStream } from "../src/conversation/event-stream"
import type { ConversationSlackAdapter } from "../src/conversation/slack-adapter"
import { input, localName, responseReader, sessionRequest } from "../tests/fixtures/fetch-session"
import type { ConversationEvent, StoredEvent } from "../src/events"

async function waitFor<T>(read: () => Promise<T>, ready: (value: T) => boolean): Promise<T> {
  let value = await read()
  for (let i = 0; i < 50 && !ready(value); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10))
    value = await read()
  }
  if (!ready(value)) throw new Error("timed out waiting for test state")
  return value
}

async function readText(reader: ReadableStreamDefaultReader<Uint8Array>, match: string): Promise<string> {
  let text = ""
  for (let i = 0; i < 8 && !text.includes(match); i++) {
    let timeout: ReturnType<typeof setTimeout> | undefined
    const result = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(`timed out waiting for ${match}`)), 2_000) }),
    ]).finally(() => { if (timeout) clearTimeout(timeout) })
    if (result.done) break
    text += new TextDecoder().decode(result.value)
  }
  return text
}

describe("Lifecycle conversation event stream", () => {
  it("preserves replay frames and emits a reset before replay for an expired cursor", async () => {
    const stub = env.LIFECYCLE_PROBE.getByName("lc1b:replay-reset")
    const replay: StoredEvent[] = [
      { seq: 4, event: { type: "assistant", text: "four" } },
      { seq: 5, event: { type: "settled" } },
    ]
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put("seq", 5)
      await state.storage.put("events", replay)
    })

    const response = await stub.fetch("https://probe/events", { headers: { "last-event-id": "2" } })
    expect(response.headers.get("content-type")).toBe("text/event-stream")
    expect(response.headers.get("cache-control")).toBe("no-cache")
    const reader = response.body!.getReader()
    const output = await readText(reader, ": connected\n\n")
    expect(output).toContain('event: reset\ndata: {"type":"reset"}\n\n')
    expect(output.indexOf("event: reset")).toBeLessThan(output.indexOf("id: 4\nevent: assistant"))
    expect(output).toContain('id: 4\nevent: assistant\ndata: {"type":"assistant","text":"four"}\n\n')
    expect(output).toContain('id: 5\nevent: settled\ndata: {"type":"settled"}\n\n')
    await reader.cancel()
  })

  it("publishes monotonically numbered stored events to an open stream", async () => {
    const stub = env.LIFECYCLE_PROBE.getByName("lc1b:monotonic")
    await runInDurableObject(stub, async (_instance, state) => {
      await state.storage.put("seq", 2)
      await state.storage.put("events", [
        { seq: 1, event: { type: "assistant", text: "one" } },
        { seq: 2, event: { type: "settled" } },
      ] satisfies StoredEvent[])
    })
    const response = await stub.fetch("https://probe/events", { headers: { "last-event-id": "2" } })
    const reader = response.body!.getReader()
    expect(await readText(reader, ": connected\n\n")).toContain(": connected\n\n")
    const event: ConversationEvent = { type: "assistant", text: "three" }
    await stub.fetch("https://probe/emit", { method: "POST", body: JSON.stringify(event) })
    const frame = await readText(reader, "id: 3\n")
    expect(frame).toContain('id: 3\nevent: assistant\ndata: {"type":"assistant","text":"three"}\n\n')
    await reader.cancel()
  })

  it("sends heartbeat comments without durable append and cancels after the last disconnect", async () => {
    const stub = env.LIFECYCLE_PROBE.getByName("lc1b:heartbeat")
    const response = await stub.fetch("https://probe/events")
    const reader = response.body!.getReader()
    await readText(reader, ": connected\n\n")
    const queued = await waitFor(
      async () => (await (await stub.fetch("https://probe/snapshot")).json()) as { jobs: { id: string; capability: string; time: number }[]; seq: number },
      (snapshot) => snapshot.jobs.some((job) => job.id === "sse:heartbeat"),
    )
    expect(queued.jobs.find((job) => job.id === "sse:heartbeat")?.capability).toBe("event-stream")
    const originalSeq = queued.seq
    const wake = await (await stub.fetch("https://probe/heartbeat-now")).json() as { jobs: { id: string; time: number }[] }
    expect(wake.jobs.some((job) => job.id === "sse:heartbeat")).toBe(true)
    await runInDurableObject(stub, async (instance) => instance.alarm())
    expect(await readText(reader, ": heartbeat\n\n")).toContain(": heartbeat\n\n")
    const afterHeartbeat = await (await stub.fetch("https://probe/snapshot")).json() as { jobs: { id: string }[]; seq: number }
    expect(afterHeartbeat.seq).toBe(originalSeq)
    expect(afterHeartbeat.jobs.some((job) => job.id === "sse:heartbeat")).toBe(true)

    await reader.cancel()
    const afterDisconnect = await waitFor(
      async () => (await (await stub.fetch("https://probe/snapshot")).json()) as { jobs: { id: string }[] },
      (snapshot) => !snapshot.jobs.some((job) => job.id === "sse:heartbeat"),
    )
    expect(afterDisconnect.jobs.some((job) => job.id === "sse:heartbeat")).toBe(false)
  })

  it("drops an oversized local stream and cancels its heartbeat", async () => {
    const stub = env.LIFECYCLE_PROBE.getByName("lc1b:local-backpressure")
    const result = await (await stub.fetch("https://probe/local-backpressure")).json() as {
      connected: boolean
      deliveredBytes: number
      closed: boolean
      heartbeatRetained: boolean
    }
    expect(result.connected).toBe(true)
    expect(result.deliveredBytes).toBeGreaterThan(64 * 1024)
    expect(result.closed).toBe(true)
    expect(result.heartbeatRetained).toBe(false)
  })

  it("removes orphan heartbeat intent when a fresh instance starts after eviction", async () => {
    const stub = env.LIFECYCLE_PROBE.getByName("lc1b:evicted-heartbeat")
    const before = await (await stub.fetch("https://probe/orphan-heartbeat")).json() as { jobs: { id: string }[] }
    expect(before.jobs.some((job) => job.id === "sse:heartbeat")).toBe(true)

    await evictDurableObject(stub)
    const afterRestart = await (await stub.fetch("https://probe/snapshot")).json() as { jobs: { id: string }[]; starts: number }
    expect(afterRestart.starts).toBe(2)
    expect(afterRestart.jobs.some((job) => job.id === "sse:heartbeat")).toBe(false)
  })
})

it("uses the Worker Fetch boundary for lost acknowledgement, status and cursor after eviction", async () => {
  const key = defaultConversationKey(localName)
  const stub = env.CONVERSATION.getByName(key)
  const writer = await defaultTenantKey(env, ["conversations:read", "conversations:submit"])
  const reader = await defaultTenantKey(env, ["conversations:read"])
  const send = (action: string, body?: unknown, token = reader, headers?: Record<string, string>) =>
    SELF.fetch(sessionRequest("default", token, action, { body, headers }))
  await runInDurableObject(stub, async (_instance, state) => {
    const store = new ConversationStore(state.storage)
    await store.patch({ phase: "running", sessionID: "ses_busy",
      budgetReservation: { reservationID: "busy-hold", date: "2026-12-17", dispatched: true } })
    await store.appendEvent({ type: "assistant", text: "first" })
    await store.appendEvent({ type: "assistant", text: "second" })
  })
  const invalid = await send("messages", { text: "" }, writer)
  expect(invalid.status).toBe(400)
  expect(await invalid.json()).toEqual({ error: "empty message" })
  expect(invalid.headers.get("x-request-id")).toMatch(/^[a-f0-9-]{36}$/)
  expect((await send("messages", input)).status).toBe(403)
  const lost = await send("messages", input, writer)
  expect(lost.status).toBe(202)
  await lost.arrayBuffer()
  await evictDurableObject(stub)
  const recovered = await send("messages/replay", input)
  expect(recovered.status).toBe(200)
  expect(recovered.headers.get("x-request-id")).not.toBe(invalid.headers.get("x-request-id"))
  const { turn } = await recovered.json<{ turn: { id: string } }>()
  expect(turn.id).toMatch(/^turn_/)
  expect(await (await send("turns/" + turn.id)).json()).toMatchObject({ turn: { id: turn.id, state: "queued" } })
  expect(await (await send("messages", input, writer)).json()).toMatchObject({ replayed: true, turn: { id: turn.id } })
  const response = await send("events", undefined, reader, { "last-event-id": "1" })
  const stream = responseReader(response)
  try {
    const text = await readText(stream, ": connected")
    expect(text).toContain("id: 2\nevent: assistant")
    expect(text).not.toContain("first")
  } finally { await stream.cancel() }
  await runInDurableObject(stub, async (_instance, state) => {
    const saved = await new ConversationStore(state.storage).get()
    expect(saved.turns?.map(item => item.id)).toEqual([turn.id])
    expect(saved.queue?.map(item => item.turnID)).toEqual([turn.id])
  })
})

type ConversationTestInternals = {
  store: ConversationStore
  eventStream: ConversationEventStream
  deliver: (event: ConversationEvent, options?: { slack?: boolean }) => Promise<void>
  routeRequest: (request: Request) => Promise<Response>
  slackAdapter: ConversationSlackAdapter
}

function conversationInternals(instance: Conversation): ConversationTestInternals {
  const store = Reflect.get(instance, "store") as ConversationStore
  const eventStream = Reflect.get(instance, "eventStream") as ConversationEventStream
  const deliver = Reflect.get(instance, "deliver") as ConversationTestInternals["deliver"]
  const routeRequest = Reflect.get(instance, "routeRequest") as ConversationTestInternals["routeRequest"]
  const slackAdapter = Reflect.get(instance, "slackAdapter") as ConversationSlackAdapter
  return { store, eventStream, deliver: deliver.bind(instance), routeRequest: routeRequest.bind(instance), slackAdapter }
}

function deferred() {
  let resolve: () => void = () => {}
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve: () => resolve() }
}

async function flushMicrotasks() {
  for (let index = 0; index < 20; index++) await Promise.resolve()
}

function frameIDs(text: string) {
  return [...text.matchAll(/^id: (\d+)$/gm)].map(match => Number(match[1]))
}

describe("Conversation SSE reconnect serialization", () => {
  it("keeps a committed frame on the replay side once for a nonzero cursor reconnect", async () => {
    const stub = env.CONVERSATION.getByName("C1:sse-serial-replay")
    await runInDurableObject(stub, async instance => {
      const { store, eventStream, deliver, routeRequest } = conversationInternals(instance)
      await store.patch({ phase: "idle", sessionID: "ses_sse_replay", turnID: "turn_replay" })
      await store.appendEvent({ type: "assistant", text: "before", turnID: "turn_replay" })
      const originalAppend = store.appendEvent.bind(store)
      const committed = deferred()
      const release = deferred()
      store.appendEvent = async (event: ConversationEvent) => {
        const seq = await originalAppend(event)
        if (event.type === "assistant" && event.text === "held-replay") {
          committed.resolve()
          await release.promise
        }
        return seq
      }
      const originalOpen = eventStream.open.bind(eventStream)
      let openEntered = false
      eventStream.open = request => { openEntered = true; return originalOpen(request) }
      const delivering = deliver({ type: "assistant", text: "held-replay" })
      await committed.promise
      const opening = routeRequest(new Request("https://conversation/events", { headers: { "last-event-id": "1" } }))
      await flushMicrotasks()
      expect(openEntered).toBe(false)
      release.resolve()
      await delivering
      const response = await opening
      expect(openEntered).toBe(true)
      expect(response.status).toBe(200)
      expect(response.headers.get("content-type")).toBe("text/event-stream")
      const reader = responseReader(response)
      let text = await readText(reader, ": connected\n\n")
      const extra = await Promise.race([
        reader.read().then(result => result.done ? undefined : new TextDecoder().decode(result.value)),
        new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 50)),
      ])
      if (extra) text += extra
      await reader.cancel()
      expect(frameIDs(text)).toEqual([2])
      expect(text).toContain('id: 2\nevent: assistant\ndata: {"type":"assistant","text":"held-replay","turnID":"turn_replay"}')
      const stored = await store.eventsAfter(0)
      expect(stored.map(entry => entry.seq)).toEqual([1, 2])
      expect(stored[1]?.event).toEqual({ type: "assistant", text: "held-replay", turnID: "turn_replay" })
    })
  })

  it("keeps a frame on the live side once when reconnect snapshots before commit", async () => {
    const stub = env.CONVERSATION.getByName("C1:sse-serial-live")
    await runInDurableObject(stub, async instance => {
      const { store, deliver, routeRequest } = conversationInternals(instance)
      await store.patch({ phase: "idle", sessionID: "ses_sse_live", turnID: "turn_live" })
      await store.appendEvent({ type: "assistant", text: "before", turnID: "turn_live" })
      const originalEventsAfter = store.eventsAfter.bind(store)
      const snapshot = deferred()
      const releaseSnapshot = deferred()
      let paused = false
      store.eventsAfter = async lastID => {
        const entries = await originalEventsAfter(lastID)
        if (!paused) {
          paused = true
          snapshot.resolve()
          await releaseSnapshot.promise
        }
        return entries
      }
      let appended = false
      const originalAppend = store.appendEvent.bind(store)
      store.appendEvent = async (event: ConversationEvent) => {
        const seq = await originalAppend(event)
        appended = true
        return seq
      }
      const opening = routeRequest(new Request("https://conversation/events", { headers: { "last-event-id": "1" } }))
      await snapshot.promise
      const delivering = deliver({ type: "assistant", text: "held-live" })
      await flushMicrotasks()
      expect(appended).toBe(false)
      releaseSnapshot.resolve()
      const [response] = await Promise.all([opening, delivering])
      expect(response.status).toBe(200)
      const reader = responseReader(response)
      const text = await readText(reader, "held-live")
      await reader.cancel()
      expect(text).toContain(": connected\n\n")
      expect(frameIDs(text)).toEqual([2])
      expect(text).toContain('id: 2\nevent: assistant\ndata: {"type":"assistant","text":"held-live","turnID":"turn_live"}')
      expect((await store.eventsAfter(0)).map(entry => entry.seq)).toEqual([1, 2])
    })
  })

  it("propagates publish errors without poisoning the next serialized delivery or Slack order", async () => {
    const stub = env.CONVERSATION.getByName("C1:sse-serial-errors")
    await runInDurableObject(stub, async instance => {
      const { store, eventStream, deliver, routeRequest, slackAdapter } = conversationInternals(instance)
      await store.patch({ phase: "idle", sessionID: "ses_sse_errors", turnID: "turn_errors" })
      const originalPublish = eventStream.publish.bind(eventStream)
      const published = deferred()
      const releasePublish = deferred()
      let fail = true
      eventStream.publish = async (event, seq) => {
        if (fail) throw new Error("synthetic publish failure")
        published.resolve()
        await releasePublish.promise
        await originalPublish(event, seq)
      }
      await expect(deliver({ type: "assistant", text: "failed-publish", turnID: "turn_errors" }, { slack: false }))
        .rejects.toThrow("synthetic publish failure")
      fail = false
      let slackSeen = false
      slackAdapter.deliverToSlack = async () => { slackSeen = true }
      const delivering = deliver({ type: "assistant", text: "slack-after", turnID: "turn_errors" })
      await published.promise
      expect(slackSeen).toBe(false)
      releasePublish.resolve()
      await delivering
      expect(slackSeen).toBe(true)
      const response = await routeRequest(new Request("https://conversation/events", { headers: { "last-event-id": "1" } }))
      const reader = responseReader(response)
      const text = await readText(reader, ": connected\n\n")
      await reader.cancel()
      expect(frameIDs(text)).toEqual([2])
      expect((await store.eventsAfter(0)).map(entry => entry.seq)).toEqual([1, 2])
    })
  })
})
