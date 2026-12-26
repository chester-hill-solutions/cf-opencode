import assert from "node:assert/strict"
import type { ConversationEvent } from "../../src/events"
import { responseReader } from "./fetch-session"

export type EventReconnectHost = Readonly<{
  identity: Readonly<{ host: "worker" | "bun"; tenant: string; conversationID: string }>
  developerToken: string
  readerToken: string
  foreignToken: string
  submit(): Promise<Response>
  emit(events: readonly ConversationEvent[]): Promise<void>
  events(credential: string, cursor?: string): Promise<Response>
  restart(): Promise<void>
  inspect(): Promise<{ providerPrompts: number; accounting: string }>
}>

type SseFrame = { id?: number; name: string; data: ConversationEvent }
type ChunkReader = { read(): Promise<{ done: boolean; value?: Uint8Array }> }

const RESET_FRAME = 'event: reset\ndata: {"type":"reset"}\n\n'

function sseFrames(text: string): SseFrame[] {
  const frames: SseFrame[] = []
  for (const block of text.split("\n\n")) {
    const lines = block.split("\n")
    const eventLine = lines.find(line => line.startsWith("event: "))
    const dataLine = lines.find(line => line.startsWith("data: "))
    if (!eventLine || !dataLine) continue
    const idLine = lines.find(line => line.startsWith("id: "))
    frames.push({
      ...(idLine ? { id: Number(idLine.slice(4)) } : {}),
      name: eventLine.slice(7),
      data: JSON.parse(dataLine.slice(6)) as ConversationEvent,
    })
  }
  return frames
}

async function appendUntil(
  reader: ChunkReader,
  text: string,
  predicate: (value: string) => boolean,
): Promise<string> {
  const decoder = new TextDecoder()
  let current = text
  for (let chunks = 0; !predicate(current); chunks++) {
    if (chunks >= 4096) throw new Error("event stream exceeded the fixture read bound")
    const next = await reader.read()
    if (next.done) throw new Error("event stream ended before the expected frame")
    current += decoder.decode(next.value, { stream: true })
  }
  return current
}

function openStream(response: Response) {
  assert.equal(response.status, 200, "authorized event reconnect must succeed")
  assert.equal(response.headers.get("content-type"), "text/event-stream", "event reconnect must return SSE")
  return responseReader(response)
}

async function replayText(response: Response) {
  const reader = openStream(response)
  try {
    return await appendUntil(reader, "", text => text.includes(": connected\n\n"))
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function monotonicIDs(frames: readonly SseFrame[]) {
  const ids = frames.flatMap(frame => frame.id === undefined ? [] : [frame.id])
  for (let index = 1; index < ids.length; index++) {
    assert.ok((ids[index] ?? 0) > (ids[index - 1] ?? 0), "replayed sequence ids must increase monotonically")
  }
  return ids
}

function sequenceID(frame: SseFrame | undefined, label: string): number {
  if (!frame?.id) throw new Error(label)
  return frame.id
}

function assistantText(frame: SseFrame | undefined): string | undefined {
  return frame?.data.type === "assistant" ? frame.data.text : undefined
}

async function submitTurn(host: EventReconnectHost) {
  const submitted = await host.submit()
  assert.ok(submitted.status === 200 || submitted.status === 202, "original prompt must be accepted")
  const receipt = await submitted.json() as { turn?: { id?: string } }
  const turnID = receipt.turn?.id
  if (!turnID) throw new Error("submission must identify its original turn")
  return turnID
}

async function firstReplay(host: EventReconnectHost, turnID: string) {
  await host.emit([{ type: "assistant", text: "before-cursor" }])
  const frames = sseFrames(await replayText(await host.events(host.readerToken, "0")))
  monotonicIDs(frames)
  const first = frames.find(frame => assistantText(frame) === "before-cursor")
  const cursor = sequenceID(first, "original event must have a replayable sequence id")
  assert.equal(first?.data.turnID, turnID, "delivery must preserve the active turn identity")
  return cursor
}

async function liveFrame(host: EventReconnectHost, turnID: string, cursor: number) {
  const reader = openStream(await host.events(host.readerToken, String(cursor)))
  let text = await appendUntil(reader, "", value => value.includes(": connected\n\n"))
  await host.emit([{ type: "assistant", text: "live-frame" }])
  text = await appendUntil(reader, text, value => value.includes('"text":"live-frame"'))
  await reader.cancel().catch(() => {})
  const frames = sseFrames(text)
  const matches = frames.filter(frame => assistantText(frame) === "live-frame")
  assert.equal(matches.length, 1, "live subscriber must receive the frame exactly once")
  const live = matches[0]
  const id = sequenceID(live, "live frame must have a sequence id")
  assert.equal(id, cursor + 1, "live frame must follow the client cursor without a gap")
  assert.equal(live?.data.turnID, turnID, "live frame must preserve the turn identity")
  assert.deepEqual(monotonicIDs(frames), [cursor + 1])
  return id
}

async function replayFrame(host: EventReconnectHost, cursor: number, text: string, turnID: string) {
  const label = `expected replayed frame ${text}`
  const frames = sseFrames(await replayText(await host.events(host.readerToken, String(cursor))))
    .filter(frame => frame.name !== "reset")
  assert.equal(frames.length, 1, label)
  const frame = frames[0]
  const id = sequenceID(frame, label)
  assert.equal(id, cursor + 1, "nonzero Last-Event-ID reconnect must not duplicate or skip a sequence")
  assert.equal(assistantText(frame), text, label)
  assert.equal(frame?.data.turnID, turnID, "replayed frame must preserve the turn identity")
  return id
}

async function deniedReads(host: EventReconnectHost, cursor: number) {
  for (const credential of ["invalid-foreign-token", host.foreignToken]) {
    const denied = await host.events(credential, String(cursor))
    assert.ok([401, 403, 404].includes(denied.status), "invalid or foreign event reads must fail closed")
    const body = await denied.text()
    for (const privateText of ["before-cursor", "live-frame", "held-offline", "after-restart"]) {
      assert.ok(!body.includes(privateText), "denied event read must not disclose frames")
    }
  }
}

async function retentionReset(host: EventReconnectHost, turnID: string, cursor: number, latest: number) {
  const flood: ConversationEvent[] = Array.from({ length: 201 }, (_, index) => ({ type: "assistant", text: "frame-" + index }))
  await host.emit(flood)
  const oldest = latest + flood.length - 199
  const text = await replayText(await host.events(host.readerToken, String(cursor)))
  assert.ok(text.startsWith(RESET_FRAME), "expired cursor must reset before retained replay")
  const frames = sseFrames(text)
  assert.equal(frames[0]?.name, "reset")
  assert.equal(frames[0]?.id, undefined)
  const retained = frames.slice(1)
  assert.equal(retained.length, 200, "retention must replay the full 200-event window")
  assert.deepEqual(retained.map(frame => frame.id), Array.from({ length: 200 }, (_, index) => oldest + index))
  assert.ok(retained.every(frame => frame.data.turnID === turnID), "retained replay must preserve the turn identity")
  assert.equal(assistantText(retained.at(-1)), "frame-200")
  return retained.length
}

/** Shared Worker/private-Fetch contract for sequential SSE reconnect parity. */
export async function exerciseEventReconnect(host: EventReconnectHost) {
  const turnID = await submitTurn(host)
  const baseline = await host.inspect()
  assert.ok(baseline.providerPrompts >= 1, "fixture must dispatch the original prompt before reconnecting")

  const cursor = await firstReplay(host, turnID)
  const liveCursor = await liveFrame(host, turnID, cursor)

  await host.emit([{ type: "assistant", text: "held-offline" }])
  const heldCursor = await replayFrame(host, liveCursor, "held-offline", turnID)

  await host.restart()
  await host.emit([{ type: "assistant", text: "after-restart" }])
  const latest = await replayFrame(host, heldCursor, "after-restart", turnID)

  await deniedReads(host, latest)
  const retainedReplayCount = await retentionReset(host, turnID, cursor, latest)

  const after = await host.inspect()
  assert.deepEqual(after, baseline, "reconnect, retention replay and restart must not prompt or write accounting")

  return Object.freeze({
    version: 1,
    scenario: "sse-reconnect-parity-v1",
    identity: host.identity,
    replayExact: true,
    liveExactlyOnce: true,
    monotonicSeq: true,
    turnIDPreserved: true,
    expiredCursorReset: true,
    retainedReplayCount,
    invalidRejected: true,
    foreignRejected: true,
    noPromptOrAccountingEffect: true,
  })
}
