import { chunkText } from "../adapters/slack"
import { sha256Hex } from "../control-auth"
import type { ConversationEvent } from "../events"
import type { ConversationStore, ConversationState, SlackTarget } from "../state"
import { hasVerifiedStop, isTerminalTurn, turnByID, type TurnRecord } from "../turns"
import {
  MAX_SLACK_REPLY_BYTES, MAX_SLACK_REPLY_SEGMENT_BYTES, MAX_SLACK_REPLY_SEGMENT_CHARS, MAX_SLACK_REPLY_SEGMENTS,
  SLACK_REPLY_TOO_LARGE_FALLBACK,
  prepareSlackReplySegments,
} from "./slack-reply-segments"

const PREFIX = "finalReply:"
const BACKLOG_REFUSAL = "finalReplyBacklog"
const MAX_LEGACY_REPLY_BYTES = 96 * 1024
const MAX_PREPARED_REPLY_BYTES = MAX_SLACK_REPLY_BYTES
const MAX_PENDING_REPLIES = 20
interface FinalReplyBase {
  id: string; sessionID: string; runStartedAt: number | null; turnBaseline: string | null
  turnID?: string
  reservationID: string | null; reservationDate: string | null; target: SlackTarget; text: string
  status: "pending" | "delivered"; nextChunk: number; attempts: number; nextAttemptAt: number; createdAt: number
}
interface LegacyFinalReply extends FinalReplyBase {
  schemaVersion: 1
}
interface PreparedFinalReply extends FinalReplyBase {
  schemaVersion: 2; segments: string[]; sourceDigest: string
}
type FinalReply = LegacyFinalReply | PreparedFinalReply
interface Options {
  storage: DurableObjectStorage; store: ConversationStore; replyFormat?: string
  schedule(at: number): Promise<void>
  send(target: SlackTarget, text: string, format?: "markdown" | "text"): Promise<void>
  noteAutomationSettled?(turnID: string | undefined, text: string): Promise<void>
  reportBacklog(event: Extract<ConversationEvent, { type: "error" }>): Promise<void>
}
const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength

function legacyReplyText(text: string): string {
  return utf8Bytes(text) > MAX_LEGACY_REPLY_BYTES ? SLACK_REPLY_TOO_LARGE_FALLBACK : text
}

function preparePayload(text: string, sourceDigest: string, replyFormat: string | undefined, channel: string) {
  if (replyFormat === "markdown" || replyFormat === `markdown:${channel}`) {
    return { schemaVersion: 2 as const, ...prepareSlackReplySegments(text), sourceDigest }
  }
  return { schemaVersion: 1 as const, text: legacyReplyText(text) }
}
function validTarget(row: FinalReply): boolean {
  return Boolean(row.target && typeof row.target.channel === "string" && row.target.channel.length > 0 &&
    (row.target.replyTs === undefined || typeof row.target.replyTs === "string"))
}
function validOwnership(row: FinalReply): boolean {
  return /^[a-f0-9]{64}$/.test(row.id) && typeof row.sessionID === "string" && row.sessionID.length > 0 &&
    validTurnOwner(row) && validReservation(row)
}
function validTurnOwner(row: FinalReply): boolean {
  return (row.runStartedAt === null || Number.isFinite(row.runStartedAt)) &&
    (row.turnBaseline === null || typeof row.turnBaseline === "string")
}
function validReservation(row: FinalReply): boolean {
  return (row.reservationID === null || typeof row.reservationID === "string") &&
    (row.reservationDate === null || typeof row.reservationDate === "string")
}
function validDelivery(row: FinalReply): boolean {
  return typeof row.text === "string" && ["pending", "delivered"].includes(row.status) &&
    Number.isSafeInteger(row.attempts) && row.attempts >= 0 && Number.isSafeInteger(row.nextAttemptAt) &&
    Number.isSafeInteger(row.createdAt)
}
function parseLegacy(row: FinalReply): LegacyFinalReply {
  if (utf8Bytes(row.text) > MAX_LEGACY_REPLY_BYTES) throw new Error("Final reply state is unavailable")
  const chunkCount = chunkText(row.text).length
  if (!Number.isSafeInteger(row.nextChunk) || row.nextChunk < 0 || row.nextChunk > chunkCount ||
    (row.status === "pending" && row.nextChunk >= chunkCount)) throw new Error("Final reply state is unavailable")
  return row as LegacyFinalReply
}
function parsePrepared(row: FinalReply): PreparedFinalReply {
  const prepared = row as PreparedFinalReply
  if (utf8Bytes(row.text) > MAX_PREPARED_REPLY_BYTES || !validSegments(prepared.segments) ||
    !/^[a-f0-9]{64}$/.test(prepared.sourceDigest) || !validCursor(row, prepared.segments.length)) throw new Error("Final reply state is unavailable")
  return row as PreparedFinalReply
}
function validSegments(segments: unknown): segments is string[] {
  return Array.isArray(segments) && segments.length > 0 && segments.length <= MAX_SLACK_REPLY_SEGMENTS &&
    segments.every((segment: unknown) => typeof segment === "string" && segment.length > 0 && segment.length <= MAX_SLACK_REPLY_SEGMENT_CHARS) &&
    segments.reduce((total: number, segment: string) => total + utf8Bytes(segment), 0) <= MAX_SLACK_REPLY_SEGMENT_BYTES
}
function validCursor(row: FinalReply, segmentCount: number): boolean {
  return Number.isSafeInteger(row.nextChunk) && row.nextChunk >= 0 && row.nextChunk <= segmentCount &&
    (row.status !== "pending" || row.nextChunk < segmentCount)
}
function parse(value: unknown): FinalReply {
  const row = value as FinalReply
  if (!row || !validTarget(row) || !validOwnership(row) || !validDelivery(row)) throw new Error("Final reply state is unavailable")
  validateTurnID(row.turnID)
  if (row.schemaVersion === 1) return parseLegacy(row)
  if (row.schemaVersion === 2) return parsePrepared(row)
  throw new Error("Final reply state is unavailable")
}
function validateTurnID(value: unknown): void {
  if (value !== undefined && typeof value !== "string") throw new Error("Final reply turn identity is unavailable")
}
function sameOwner(state: ConversationState, row: Pick<FinalReply, "sessionID" | "runStartedAt" | "turnBaseline">): boolean {
  return state.sessionID === row.sessionID && (state.runStartedAt ?? null) === row.runStartedAt && (state.turnBaseline ?? null) === row.turnBaseline
}

function replyTurn(state: ConversationState, row: FinalReply): TurnRecord | undefined {
  if (row.turnID) return turnByID(state, row.turnID)
  // Older outbox rows used the original reservation and session as their fence.
  if (!row.reservationID) return undefined
  return state.turns?.find(turn => turn.reservationID === row.reservationID && turn.sessionID === row.sessionID)
}

function stopStillPending(turn: TurnRecord | undefined): boolean {
  return turn?.cancellation?.requested === true && !isTerminalTurn(turn.state)
}

function segmentsFor(row: FinalReply): { segments: string[]; format: "markdown" | "text" } {
  return row.schemaVersion === 1
    ? { segments: chunkText(row.text), format: "text" }
    : { segments: row.segments, format: "markdown" }
}

/** Final public text only. Delivery owns no provider execution or accounting work. */
export class ConversationFinalReplies {
  constructor(private readonly options: Options) {}
  private async rows(): Promise<FinalReply[]> { return [...(await this.options.storage.list({ prefix: PREFIX })).values()].map(parse) }
  async hasPending(): Promise<boolean> { return (await this.rows()).some(row => row.status === "pending") }
  async nextAt(): Promise<number | undefined> {
    const times = (await this.rows()).filter(row => row.status === "pending").map(row => row.nextAttemptAt)
    return times.length ? Math.min(...times) : undefined
  }

  private async resumePrepared(row: FinalReply, sourceText: string, target: SlackTarget, sourceDigest: string): Promise<void> {
    const textMatches = row.schemaVersion === 1
      ? row.text === legacyReplyText(sourceText)
      : row.sourceDigest === sourceDigest
    if (!textMatches || JSON.stringify(row.target) !== JSON.stringify(target)) {
      throw new Error("Final reply identity changed")
    }
    if (row.status === "pending") await this.options.schedule(row.nextAttemptAt)
  }

  private async acknowledge(row: FinalReply, index: number, segmentCount: number): Promise<FinalReply | undefined> {
    return this.options.storage.transaction(async txn => {
      const raw = await txn.get(PREFIX + row.id)
      if (!raw) return undefined // Never resurrect state after authorized cleanup.
      const current = parse(raw)
      if (current.status !== "pending" || current.nextChunk !== index) return current
      const next: FinalReply = { ...current, nextChunk: current.nextChunk + 1, attempts: 0, nextAttemptAt: Date.now(),
        status: current.nextChunk + 1 === segmentCount ? "delivered" : "pending" }
      await txn.put(PREFIX + next.id, next)
      if (next.status === "delivered" && sameOwner(await this.options.store.get(), next)) await this.options.store.patch({ lastSlackReply: next.text })
      return next
    })
  }

  async prepare(state: ConversationState, text: string, assistantID?: string): Promise<void> {
    await this.options.noteAutomationSettled?.(state.turnID, text)
    if (!text || !state.slack || !state.sessionID) return
    const target = { ...state.slack }
    const owner = { sessionID: state.sessionID, runStartedAt: state.runStartedAt ?? null, turnBaseline: state.turnBaseline ?? null }
    const [sourceDigest, id] = await Promise.all([
      sha256Hex(text), sha256Hex(JSON.stringify([owner, assistantID ?? null])),
    ])
    await this.options.storage.transaction(async txn => {
      if (!sameOwner(await this.options.store.get(), owner)) throw new Error("Final reply belongs to a stale turn")
      const prior = await txn.get(PREFIX + id)
      if (prior) {
        const row = parse(prior)
        return this.resumePrepared(row, text, target, sourceDigest)
      }
      // Only the active settlement can retry this refusal. Older outcomes remain in the event log.
      if (await txn.get<string>(BACKLOG_REFUSAL) === id) return
      const rows = await this.rows()
      if (rows.filter(row => row.status === "pending").length >= MAX_PENDING_REPLIES) {
        await this.options.reportBacklog({
          type: "error", turnID: state.turnID,
          message: "The Slack delivery backlog is full. Open this turn in Work to read the retained reply.",
        })
        await txn.put(BACKLOG_REFUSAL, id)
        return
      }
      // Keep bounded recent acknowledgements; never prune unacknowledged replies.
      for (const old of rows.filter(row => row.status === "delivered").sort((a, b) => b.createdAt - a.createdAt).slice(19)) await txn.delete(PREFIX + old.id)
      const payload = preparePayload(text, sourceDigest, this.options.replyFormat, target.channel)
      const row: FinalReply = { ...payload, id, ...owner, turnID: state.turnID,
        reservationID: state.budgetReservation?.reservationID ?? null, reservationDate: state.budgetReservation?.date ?? null,
        target, status: "pending", nextChunk: 0,
        attempts: 0, createdAt: Date.now(), nextAttemptAt: Date.now() }
      await txn.put(PREFIX + id, row)
      // The wake is durable before releasing accounting ownership. It waits for
      // the matching hold to clear, including a crash immediately after release.
      await this.options.schedule(row.nextAttemptAt)
    })
  }
  async deliver(): Promise<{ rescheduleAt: number } | undefined> {
    let earliest = Infinity, sent = 0
    for (let row of (await this.rows()).sort((a, b) => a.createdAt - b.createdAt)) {
      if (row.status !== "pending") continue
      const state = await this.options.store.get()
      const turn = replyTurn(state, row)
      if (hasVerifiedStop(turn)) {
        await this.options.storage.delete(PREFIX + row.id)
        continue
      }
      const hold = state.budgetReservation
      if ((row.reservationID && hold?.reservationID === row.reservationID && hold.date === row.reservationDate) ||
        stopStillPending(turn) || row.nextAttemptAt > Date.now() || sent >= 4) {
        earliest = Math.min(earliest, Math.max(Date.now() + 1000, row.nextAttemptAt)); continue
      }
      const { segments, format } = segmentsFor(row)
      try {
        while (row.nextChunk < segments.length && sent < 4) {
          const index = row.nextChunk
          sent++
          await this.options.send(row.target, segments[index]!, format)
          const updated = await this.acknowledge(row, index, segments.length)
          if (!updated) break
          row = updated
        }
      } catch {
        row = await this.retry(row)
      }
      if (row.status === "pending") earliest = Math.min(earliest, Math.max(Date.now() + 1000, row.nextAttemptAt))
    }
    return Number.isFinite(earliest) ? { rescheduleAt: earliest } : undefined
  }

  /** Retry only an unacknowledged chunk; its durable position survives. */
  private async retry(previous: FinalReply): Promise<FinalReply> {
    const raw = await this.options.storage.get(PREFIX + previous.id)
    if (!raw) return previous
    const row = parse(raw)
    if (row.status !== "pending") return row
    const next = { ...row, attempts: Math.min(32, row.attempts + 1), nextAttemptAt: Date.now() + Math.min(300000, 5000 * 2 ** Math.min(row.attempts, 6)) }
    await this.options.storage.put(PREFIX + row.id, next)
    return next
  }
  async clear(): Promise<void> {
    await this.options.storage.delete(BACKLOG_REFUSAL)
    for (const key of (await this.options.storage.list({ prefix: PREFIX })).keys()) await this.options.storage.delete(key)
  }
}
