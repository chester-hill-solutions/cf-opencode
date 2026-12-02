import { describe, expect, it } from "vitest"
import { env, runInDurableObject } from "cloudflare:test"
import { ConversationAdmissions } from "../src/conversation/admissions"
import { ConversationRuntime } from "../src/conversation/runtime"
import { ConversationStore } from "../src/state"
import type { ConversationTelemetryEnvelope } from "../src/conversation/telemetry"
import type { SlackNoticeBlocks } from "../src/slack-notices"

describe("runtime and admission lifecycle telemetry", () => {
  /** Shared admission wiring; only the observable seams differ per test. */
  function makeAdmissions(
    runtime: { id: DurableObjectId; storage: DurableObjectStorage },
    hooks: {
      store: ConversationStore
      telemetry?(event: ConversationTelemetryEnvelope): void
      scheduled?(kind: string): void
      posted?(text: string, blocks?: SlackNoticeBlocks): void
    },
  ): ConversationAdmissions {
    return new ConversationAdmissions({
      conversationID: runtime.id.toString(),
      ...(hooks.telemetry ? { telemetry: hooks.telemetry } : {}),
      storage: runtime.storage,
      store: hooks.store,
      budgetReservations: {} as never,
      session: { ensure: async () => "ses-telemetry", resumeRevision: async (id) => id, baseline: async () => undefined },
      verifyRevision: async () => {},
      recovery: { active: () => false, pumping: () => false, pendingUpgrade: async () => false },
      jobs: () => ({ schedule: async (kind) => { hooks.scheduled?.(kind) } }),
      prompt: async () => {},
      settings: async () => ({ streaming: false }),
      delivery: {
        event: async () => {},
        postChunked: async (_channel, text, _threadTs, blocks) => { hooks.posted?.(text, blocks) },
        count: async () => {},
      },
      startStream: async () => {},
      waitUntil: () => {},
    })
  }

  it("emits native start and confirmed stop events with stable fields", async () => {
    const stub = env.CONVERSATION.getByName("C1:runtime-telemetry-start-stop")
    const events = await runInDurableObject(stub, async (_instance, runtime) => {
      const emitted: ConversationTelemetryEnvelope[] = []
      const counts: string[] = []
      const container = {
        running: false,
        start() { this.running = true },
        async destroy() { this.running = false },
        async setInactivityTimeout() {},
      }
      const owner = new ConversationRuntime({
        conversationID: runtime.id.toString(),
        telemetry: (event) => emitted.push(event),
        network: { transport: () => undefined, containerURL: () => undefined },
        binding: { get: () => container as never },
        startup: { start: async () => true, prepareImage: async () => {}, options: () => ({}) as never },
        snapshots: { snapshotHandle: async () => undefined, clearSnapshot: async () => true },
        authorization: { controlToken: async () => "" },
        observations: { snapshotStale: () => {}, count: (name) => counts.push(name) },
      })
      owner.recordGeneration("generation-1")
      await owner.startBoundContainer(container as never)
      const stopped = await owner.stop()
      return { emitted, counts, stopped }
    })

    expect(events.stopped).toBe(true)
    expect(events.emitted).toHaveLength(2)
    expect(events.emitted[0]).toMatchObject({
      event: "container.started",
      component: "runtime",
      conversationID: expect.any(String),
      runtimeGeneration: "generation-1",
      result: "succeeded",
      reasonCode: "image",
    })
    expect(events.emitted[0]?.durationMs).toEqual(expect.any(Number))
    expect(events.emitted[1]).toMatchObject({
      event: "container.stopped",
      component: "runtime",
      runtimeGeneration: "generation-1",
      result: "stopped",
    })
    expect(events.counts).toEqual(["container.started", "container.stopped"])
  })

  it("emits admission and turn events only at their persisted boundaries", async () => {
    const stub = env.CONVERSATION.getByName("C1:admission-telemetry-boundaries")
    const events = await runInDurableObject(stub, async (_instance, runtime) => {
      const emitted: ConversationTelemetryEnvelope[] = []
      const sequence: string[] = []
      const store = new ConversationStore(runtime.storage)
      const admissions = makeAdmissions(runtime, {
        store,
        telemetry: (event) => { emitted.push(event); sequence.push(`event:${event.event}`) },
        scheduled: (kind) => { sequence.push(`job:${kind}`) },
      })

      const claimed = await admissions.claim()
      await store.patch({
        sessionID: "ses-telemetry",
        budgetReservation: { reservationID: "reservation-telemetry", dispatched: true },
      })
      await admissions.recordAccepted(undefined, "acknowledged")
      await admissions.recordAccepted(undefined, "ambiguous")
      return { claimed, emitted, sequence, state: await store.get() }
    })

    expect(events.claimed).toBe(true)
    expect(events.emitted.map((event) => event.event)).toEqual([
      "admission.started",
      "turn.started",
      "admission.settled",
      "turn.started",
      "admission.settled",
    ])
    expect(events.emitted[1]).toMatchObject({
      conversationID: expect.any(String),
      sessionID: "ses-telemetry",
      turnID: "reservation-telemetry",
      result: "started",
    })
    expect(events.emitted[2]).toMatchObject({ result: "settled", reasonCode: "dispatch_acknowledged" })
    expect(events.emitted[4]).toMatchObject({ result: "settled", reasonCode: "dispatch_ambiguous" })
    expect(events.sequence.indexOf("job:turn:observe")).toBeLessThan(events.sequence.indexOf("event:turn.started"))
    expect(events.state.phase).toBe("running")
  })

  it("does not promise a retry while the previous turn is unsettled", async () => {
    const stub = env.CONVERSATION.getByName("C1:queue-notice-paused-settlement")
    const posted = await runInDurableObject(stub, async (_instance, runtime) => {
      const replies: { text: string; blocks?: SlackNoticeBlocks }[] = []
      const store = new ConversationStore(runtime.storage)
      const admissions = makeAdmissions(runtime, { store, posted: (text, blocks) => { replies.push({ text, blocks }) } })
      const slack = { channel: "C1", replyTs: "1.1" }
      await admissions.enqueue("first", slack)
      await store.patch({
        settlementError: "turn exceeded its time limit; dispatched reservation retained while context is checked",
        budgetReservation: { reservationID: "held-turn", date: "2026-11-14", dispatched: true },
      })
      await admissions.enqueue("second", slack)
      return replies
    })
    expect(posted[0]?.text).toContain("Position 1 when queued")
    expect(posted[1]).toMatchObject({
      text: expect.stringContaining("Waiting for the previous turn’s usage to settle"),
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: expect.stringContaining("*Queued*") } },
        { type: "context", elements: [{ type: "plain_text", text: "Position 2 when queued" }] },
      ],
    })
    expect(posted[1]?.text).toContain("Position 2 when queued")
  })

  it("names a capacity wait instead of a generic busy notice", async () => {
    const stub = env.CONVERSATION.getByName("C1:queue-notice-capacity")
    const posted = await runInDurableObject(stub, async (_instance, runtime) => {
      const replies: string[] = []
      const store = new ConversationStore(runtime.storage)
      const admissions = makeAdmissions(runtime, { store, posted: (text) => { replies.push(text) } })
      const slack = { channel: "C1", replyTs: "1.1" }
      await admissions.enqueue("first", slack)
      const head = (await store.get()).queue?.[0]
      if (!head) throw new Error("expected a queued entry")
      await store.updateQueueHead(head.id, { lastError: "container capacity reached" })
      await admissions.enqueue("second", slack)
      return replies
    })
    expect(posted[1]).toContain("Waiting for a free runtime slot")
    expect(posted[1]).toContain("check again in about 30 seconds")
    expect(posted[1]).not.toContain("Container busy")
  })

  it("does not report a failed native destroy as stopped", async () => {
    const stub = env.CONVERSATION.getByName("C1:runtime-telemetry-stop-failed")
    const events = await runInDurableObject(stub, async (_instance, runtime) => {
      const emitted: ConversationTelemetryEnvelope[] = []
      const owner = new ConversationRuntime({
        telemetry: (event) => emitted.push(event),
        network: { transport: () => undefined, containerURL: () => undefined },
        binding: { get: () => ({ running: true, async destroy() { throw new Error("private failure") } }) as never },
        startup: { start: async () => true, prepareImage: async () => {}, options: () => ({}) as never },
        snapshots: { snapshotHandle: async () => undefined, clearSnapshot: async () => true },
        authorization: { controlToken: async () => "" },
        observations: { snapshotStale: () => {}, count: () => {} },
      })
      const stopped = await owner.stop()
      return { emitted, stopped }
    })

    expect(events.stopped).toBe(false)
    expect(events.emitted.map((event) => event.event)).toEqual(["container.stop.failed"])
    expect(events.emitted[0]).toMatchObject({ result: "failed", reasonCode: "destroy_failed" })
  })
})
