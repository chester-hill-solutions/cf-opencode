import { WORK_REPLY_CURSOR_HEADER } from "../shared/contracts/events"
import type { SseMessage } from "../../src/sse"
import { createSseParser } from "../shared/contracts/sse"
import { apiResponse } from "../shared/api"
import { conversationPath } from "./work-data"

export interface WorkReplySource { token: string; conversation: string; turnID: string }

export interface WorkReply {
  available: boolean
  reply: string
  replay: "retained" | "expired" | "none"
}

interface ReplyStreamObserver {
  connected(): void
  sequence(id: number): void
  reply(text: string): void
}

type StreamEnd = "disconnect" | "reload" | "settled" | "poll"
const STREAM_IDLE_MS = 40_000

function sequence(value: string | null | undefined): number {
  const id = Number(value)
  return Number.isSafeInteger(id) && id > 0 ? id : 0
}

export async function readWorkReply(source: WorkReplySource, signal: AbortSignal): Promise<{ reply: WorkReply; cursor: number }> {
  const path = `${conversationPath(source.conversation)}/turns/${encodeURIComponent(source.turnID)}/reply`
  const response = await apiResponse(source.token, path, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) })
  return { reply: await response.json() as WorkReply, cursor: sequence(response.headers.get(WORK_REPLY_CURSOR_HEADER)) }
}

function selectedEvent(frame: SseMessage, turnID: string): { type: "assistant"; text: string } | { type: "settled" } | undefined {
  if (frame.event !== "assistant" && frame.event !== "settled") return undefined
  const value = JSON.parse(frame.data ?? "null") as { type?: string; turnID?: string; text?: string } | null
  if (value?.turnID !== turnID || value.type !== frame.event) return undefined
  if (value.type === "settled") return { type: "settled" }
  return typeof value.text === "string" ? { type: "assistant", text: value.text } : undefined
}

function replyFrames(turnID: string, cursor: number, observer: ReplyStreamObserver) {
  let end: StreamEnd | undefined
  const parse = createSseParser(frame => {
    if (end) return
    if (frame.event === "reset") { end = "reload"; return }
    const id = sequence(frame.id)
    if (id <= cursor) return
    if (cursor && id > cursor + 1) { end = "reload"; return }
    const event = selectedEvent(frame, turnID)
    cursor = id
    observer.sequence(id)
    if (event?.type === "assistant") observer.reply(event.text)
    if (event?.type === "settled") end = "settled"
  })
  return { parse, ended: () => end }
}

async function readReplyFrames(response: Response, frames: ReturnType<typeof replyFrames>, activity: () => void): Promise<StreamEnd> {
  if (!response.headers.get("content-type")?.startsWith("text/event-stream") || !response.body) {
    throw new Error("The server did not return a reply stream.")
  }
  const decoder = new TextDecoder()
  const ending = new AbortController()
  const consumer = new WritableStream<Uint8Array>({
    write(chunk) {
      activity()
      frames.parse(decoder.decode(chunk, { stream: true }))
      if (frames.ended()) ending.abort()
    },
    close() { frames.parse(decoder.decode()) },
  })
  try {
    await response.body.pipeTo(consumer, { signal: ending.signal })
  } catch (cause) {
    if (!ending.signal.aborted) throw cause
  }
  return frames.ended() ?? "disconnect"
}

export async function streamWorkReply(
  source: WorkReplySource, after: number, signal: AbortSignal, observer: ReplyStreamObserver,
): Promise<StreamEnd> {
  const idle = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const activity = () => {
    clearTimeout(timer)
    timer = setTimeout(() => idle.abort(), STREAM_IDLE_MS)
  }
  const headers = new Headers({ accept: "text/event-stream" })
  if (after) headers.set("last-event-id", String(after))
  activity()
  try {
    const response = await apiResponse(source.token, `${conversationPath(source.conversation)}/events`, {
      headers, signal: AbortSignal.any([signal, idle.signal]),
    })
    signal.throwIfAborted()
    if (response.status === 204) return "poll"
    observer.connected()
    return await readReplyFrames(response, replyFrames(source.turnID, after, observer), activity)
  } finally { clearTimeout(timer) }
}
