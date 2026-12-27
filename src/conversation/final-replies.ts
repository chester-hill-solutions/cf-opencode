import { finalReplies as backend } from "../blood/api-final-replies"
import { sha256Hex } from "../control-auth"
import type { ConversationEvent } from "../events"
import type { ConversationStore, ConversationState, SlackTarget } from "../state"
import type { TurnRecord } from "../turns"

const PREFIX = "finalReply:"
const BACKLOG_REFUSAL = "finalReplyBacklog"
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
type FinalReplyOwner = Pick<FinalReplyBase, "sessionID" | "runStartedAt" | "turnBaseline">
type FinalReplyParse = { ok: true } | { ok: false; error: "state" | "turn" }
type FinalReplyPayload =
  | Pick<LegacyFinalReply, "schemaVersion" | "text">
  | Pick<PreparedFinalReply, "schemaVersion" | "segments" | "text" | "sourceDigest">
type FinalReplyRetryPlan = Pick<FinalReplyBase, "attempts" | "nextAttemptAt">
interface Options {
  storage: DurableObjectStorage; store: ConversationStore; replyFormat?: string
  schedule(at: number): Promise<void>
  send(target: SlackTarget, text: string, format?: "markdown" | "text"): Promise<void>
  noteAutomationSettled?(turnID: string | undefined, text: string): Promise<void>
  reportBacklog(event: Extract<ConversationEvent, { type: "error" }>): Promise<void>
}
function preparePayload(
  text: string,
  sourceDigest: string,
  replyFormat: string | undefined,
  channel: string,
): FinalReplyPayload {
  return backend.finalReplyPayload<FinalReplyPayload>({
    text, sourceDigest, replyFormat: replyFormat ?? null, channel,
  })
}

function parse(value: unknown): FinalReply {
  const result = backend.finalReplyParse<FinalReplyParse>({ value: value ?? null })
  if (!result.ok) {
    throw new Error(result.error === "turn"
      ? "Final reply turn identity is unavailable"
      : "Final reply state is unavailable")
  }
  return value as FinalReply
}

function sameOwner(state: ConversationState, row: FinalReplyOwner): boolean {
  return backend.finalReplySameOwner({
    state: {
      sessionID: state.sessionID ?? null,
      runStartedAt: state.runStartedAt ?? null,
      turnBaseline: state.turnBaseline ?? null,
    },
    row: {
      sessionID: row.sessionID,
      runStartedAt: row.runStartedAt,
      turnBaseline: row.turnBaseline,
    },
  })
}

function sourceMatches(row: FinalReply, sourceText: string, sourceDigest: string): boolean {
  return backend.finalReplySourceMatches({
    schemaVersion: row.schemaVersion,
    rowText: row.schemaVersion === 1 ? row.text : "",
    rowSourceDigest: row.schemaVersion === 2 ? row.sourceDigest : null,
    sourceText: row.schemaVersion === 1 ? sourceText : "",
    sourceDigest,
  })
}

function replyTurn(state: ConversationState, row: FinalReply): TurnRecord | undefined {
  if (row.turnID) return backend.finalReplyTurn<TurnRecord>(state, row.turnID) ?? undefined
  // Older outbox rows used the original reservation and session as their fence.
  if (!row.reservationID) return undefined
  return state.turns?.find(turn => turn.reservationID === row.reservationID && turn.sessionID === row.sessionID)
}

function atIndex(rows: FinalReply[], index: number): FinalReply {
  const row = rows[index]
  if (!row) throw new Error("Unknown final reply position")
  return row
}

function timing({ status, createdAt }: FinalReply) { return { status, createdAt } }

function allowance(state: ConversationState, turn: TurnRecord | undefined, row: FinalReply, sent: number): number {
  const hold = state.budgetReservation
  const matching = row.reservationID && hold?.reservationID === row.reservationID
    ? { holdDate: hold.date, reservationDate: row.reservationDate } : {}
  if (backend.finalReplyPlan("hold", matching) === "wait") return 0
  if (turn?.cancellation?.requested === true && backend.finalReplyPlan("cancel", { state: turn.state }) === "wait") return 0
  return backend.finalReplyPlan("due", { nextAttemptAt: row.nextAttemptAt, now: Date.now(), sent })
}

function segmentsFor(row: FinalReply): { segments: string[]; format: "markdown" | "text" } {
  return row.schemaVersion === 1
    ? { segments: backend.finalReplyPlan("segments", { text: row.text }), format: "text" }
    : { segments: row.segments, format: "markdown" }
}

/** Final public text only. Delivery owns no provider execution or accounting work. */
export class ConversationFinalReplies {
  constructor(private readonly options: Options) {}
  private async rows(): Promise<FinalReply[]> { return [...(await this.options.storage.list({ prefix: PREFIX })).values()].map(parse) }
  async hasPending(): Promise<boolean> {
    const rows = (await this.rows()).map(({ status }) => ({ status }))
    return backend.finalReplyPlan("pending", { rows })
  }
  async nextAt(): Promise<number | undefined> {
    const rows = (await this.rows()).map(row => {
      const status = row.status
      return { status, nextAttemptAt: status === "pending" ? row.nextAttemptAt : undefined }
    })
    return backend.finalReplyPlan("next", { rows }) ?? undefined
  }

  private async resumePrepared(row: FinalReply, sourceText: string, target: SlackTarget, sourceDigest: string): Promise<void> {
    const source = sourceMatches(row, sourceText, sourceDigest)
    const targetMatches = source && JSON.stringify(row.target) === JSON.stringify(target)
    const action = backend.finalReplyPlan("resume", {
      source, target: targetMatches, status: targetMatches ? row.status : undefined,
    })
    if (action === "conflict") throw new Error("Final reply identity changed")
    if (action === "schedule") await this.options.schedule(row.nextAttemptAt)
  }

  private async acknowledge(row: FinalReply, index: number, segmentCount: number): Promise<FinalReply | undefined> {
    return this.options.storage.transaction(async txn => {
      const raw = await txn.get(PREFIX + row.id)
      if (!raw) return undefined // Never resurrect state after authorized cleanup.
      const current = parse(raw)
      const status = current.status
      const patch = backend.finalReplyPlan("ack", {
        status, nextChunk: status === "pending" ? current.nextChunk : undefined, index, segmentCount,
      })
      if (!patch) return current
      const next: FinalReply = { ...current, ...patch, nextAttemptAt: Date.now() }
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
      const plan = backend.finalReplyPlan("prepare", { rows: rows.map(timing) })
      if (plan.action === "refuse") {
        await this.options.reportBacklog({
          type: "error", turnID: state.turnID,
          message: plan.message,
        })
        await txn.put(BACKLOG_REFUSAL, id)
        return
      }
      // Keep bounded recent acknowledgements; never prune unacknowledged replies.
      for (const index of plan.remove) await txn.delete(PREFIX + atIndex(rows, index).id)
      const payload = preparePayload(text, sourceDigest, this.options.replyFormat, target.channel)
      const row: FinalReply = { ...payload, id, ...owner, turnID: state.turnID,
        reservationID: state.budgetReservation?.reservationID ?? null, reservationDate: state.budgetReservation?.date ?? null,
        target, ...plan.initial, createdAt: Date.now(), nextAttemptAt: Date.now() }
      await txn.put(PREFIX + id, row)
      // The wake is durable before releasing accounting ownership. It waits for
      // the matching hold to clear, including a crash immediately after release.
      await this.options.schedule(row.nextAttemptAt)
    })
  }
  private async sendChunk(row: FinalReply, segments: string[], format: "text" | "markdown") {
    const index = row.nextChunk
    try {
      await this.options.send(row.target, segments[index] as string, format)
      const updated = await this.acknowledge(row, index, segments.length)
      return { row: updated ?? row, stop: !updated }
    } catch {
      return { row: await this.retry(row), stop: true }
    }
  }

  async deliver(): Promise<{ rescheduleAt: number } | undefined> {
    const rows = await this.rows()
    let sent = 0
    let earliest: number | null = null
    for (const index of backend.finalReplyPlan("order", { rows: rows.map(timing) })) {
      let row = atIndex(rows, index)
      const state = await this.options.store.get()
      const turn = replyTurn(state, row)
      if (backend.finalReplyPlan("stop", { turn }) === "delete") {
        await this.options.storage.delete(PREFIX + row.id)
        continue
      }
      let remaining = allowance(state, turn, row, sent)
      const delivery = remaining ? segmentsFor(row) : undefined
      while (delivery && remaining > 0 && row.nextChunk < delivery.segments.length) {
        sent++
        const result = await this.sendChunk(row, delivery.segments, delivery.format)
        row = result.row
        remaining = result.stop ? 0 : remaining - 1
      }
      if (row.status === "pending") {
        earliest = backend.finalReplyPlan("wake", { earliest, now: Date.now(), nextAttemptAt: row.nextAttemptAt })
      }
    }
    return earliest === null ? undefined : { rescheduleAt: earliest }
  }

  /** Retry only an unacknowledged chunk; its durable position survives. */
  private async retry(previous: FinalReply): Promise<FinalReply> {
    const raw = await this.options.storage.get(PREFIX + previous.id)
    if (!raw) return previous
    const row = parse(raw)
    if (row.status !== "pending") return row
    const plan = backend.finalReplyRetryPlan<FinalReplyRetryPlan>({ attempts: row.attempts, now: Date.now() })
    const next = { ...row, ...plan }
    await this.options.storage.put(PREFIX + row.id, next)
    return next
  }
  async clear(): Promise<void> {
    await this.options.storage.delete(BACKLOG_REFUSAL)
    for (const key of (await this.options.storage.list({ prefix: PREFIX })).keys()) await this.options.storage.delete(key)
  }
}
