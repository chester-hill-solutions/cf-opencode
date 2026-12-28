import assert from "node:assert/strict"
import { EventReplay } from "../src/conversation/event-replay"
import type { ConversationEvent } from "../src/events"
import { conversation, enqueue, settle } from "./blood-queue"
import { measureTurn, stats } from "./measure"

/** One new in-memory conversation on the existing Wasm instance. No network. */
export async function offlineTurn(frames: number) {
  assert(Number.isSafeInteger(frames) && frames > 0 && frames <= 128)
  const { store } = conversation("synthetic", 0)
  const replay = new EventReplay(store, async () => {})
  const turnID = "synthetic-turn"
  const now = Date.UTC(2026, 0, 1)
  async function emit(event: ConversationEvent) {
    await replay.publish(event, await store.appendEvent(event))
  }
  const marks = await measureTurn({
    url: "https://offline.invalid", headers: {}, now: () => performance.now(),
    async fetcher(url, init) {
      if (url.endsWith("/events")) return replay.open(new Request(url))
      assert.equal(init.method, "POST")
      await enqueue(store, turnID, now)
      for (let i = 0; i < frames; i++) {
        await emit({ type: "assistant", text: "x".repeat(64), turnID })
      }
      await settle(store, turnID, now + 1)
      await emit({ type: "settled", turnID })
      return Response.json({ turn: { id: turnID } })
    },
  })
  assert(!replay.active)
  assert.equal((await store.eventsAfter(0)).at(-1)?.seq, frames + 1)
  assert(!(await store.recoveryState()).budgetReservation)
  return marks
}

async function benchmark() {
  type Sample = Awaited<ReturnType<typeof offlineTurn>>
  const short: Sample[] = [], long: Sample[] = []
  for (let i = 0; i < 35; i++) {
    for (const frames of i % 2 ? [128, 1] : [1, 128]) {
      const marks = await offlineTurn(frames)
      if (i < 5) continue
      const samples = frames === 1 ? short : long
      samples.push(marks)
    }
  }
  for (const samples of [short, long]) {
    console.log(JSON.stringify({
      frames: samples === short ? 1 : 128,
      connectMs: stats(samples.map(x => x.connectMs)),
      firstTextMs: stats(samples.map(x => x.firstTextMs)),
      settledMs: stats(samples.map(x => x.settledMs)),
    }))
  }
}

if (import.meta.main) await benchmark()
