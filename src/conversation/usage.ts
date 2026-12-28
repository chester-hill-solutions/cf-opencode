import { errorMessage } from "./error-message"
import { DurableLogUnreplayable, DurableLogValidator, durableExecutionTerminal, type DurableLogEvent, type DurableLogSummary } from "../durable-event-contract"
import { workBackend as backend } from "../blood/api-work"
import { isBrokerTurn } from "../provider-channel/broker-key"
import { ConversationStore, type ConversationState } from "../state"
import { durableUsageEvent } from "../usage"
import { toMillis, turnMessages, type MessageInfo } from "../messages"
import type { RecoveryHold, RecoveryRetirement } from "../recovery"

export { DurableLogUnreplayable }

type UnknownRecord = Record<string, unknown>
type OpenCodeClient = {
  experimental: {
    session: {
      log(input: { sessionID: string; after: number; follow: false }):
        AsyncIterable<unknown> | Promise<AsyncIterable<unknown>>
    }
  }
}

export interface UsageCutoverReceipt {
  cutoverID: string
  sessionID: string
  throughSeq: number
  expectedSnapshotID: string
  openingBalances: unknown
  createdAt: number
  historicalUsageUnreconciled: true
}

export interface UsageCutoverLedger {
  conversationID: string
  rows: UnknownRecord[]
  legacyRows: UnknownRecord[]
  holds: RecoveryHold[]
  blockers: unknown[]
  receipt?: UsageCutoverReceipt
  snapshotID: string
  retirement?: RecoveryRetirement & { operatorReceiptID?: string }
}

export interface UsageSettingsPort {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface ConversationUsageOptions {
  conversationID: string
  key?(): string | undefined
  store: ConversationStore
  settings: UsageSettingsPort
  withClient<T>(fn: (client: OpenCodeClient) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function executionTerminal(
  type: unknown,
  reason: unknown,
): Pick<NonNullable<ConversationState["usageExecution"]>, "terminalOutcome"> | undefined {
  // A non-user interruption closes the execution without proving a user stop.
  if (type === "session.execution.interrupted") return durableExecutionTerminal(type, reason)
  return backend.usageExecutionTerminal<Pick<NonNullable<ConversationState["usageExecution"]>, "terminalOutcome">>({
    type: type === undefined ? null : type,
    reason: reason === undefined ? null : reason,
  }) ?? undefined
}

type UsageReplayPlan = {
  previousCursor: number
  receiptBaseline: number
  receiptThroughSeq: number
  reconstructing: boolean
  replayAfter: number
  requiredWatermark: number
  execution: NonNullable<ConversationState["usageExecution"]>
}

function unreplayable(message: string): never {
  throw new DurableLogUnreplayable(message)
}

function observeExecution(execution: UsageReplayPlan["execution"], event: DurableLogEvent) {
  const { type, seq, raw, data } = event
  if (type === "session.execution.started") execution.startedSeq = seq
  const terminal = executionTerminal(type, data.reason)
  if (terminal) Object.assign(execution, terminal, { terminalSeq: seq })
  if (type !== "session.step.ended" && type !== "session.step.failed") return
  const assistantMessageID = data.assistantMessageID
  if (typeof assistantMessageID !== "string" || !assistantMessageID) unreplayable("durable step has no assistant message id")
  Object.assign(execution, { latestStepSeq: seq, latestStepAt: toMillis(Number(raw.created)) })
  return { sessionID: execution.sessionID, assistantMessageID, seq }
}

function withinWindow(usage: NonNullable<ReturnType<typeof durableUsageEvent>>, terminalMessageID?: string) {
  const today = new Date().toISOString().slice(0, 10)
  const usageDate = Date.parse(`${usage.date}T00:00:00.000Z`)
  const todayStart = Date.parse(`${today}T00:00:00.000Z`)
  if (usageDate > todayStart) throw new Error("durable usage event is in the future")
  const expired = usageDate < todayStart - 30 * 24 * 60 * 60 * 1000
  if (expired && terminalMessageID !== undefined && usage.assistantMessageID === terminalMessageID) {
    throw new Error("terminal assistant usage is outside the accounting window")
  }
  return !expired
}

/** Serializes all durable log reads/reports/cursor updates for one conversation. */
export class ConversationUsage {
  private usageTail: Promise<void> = Promise.resolve()

  constructor(private readonly options: ConversationUsageOptions) {}

  serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.usageTail.then(task, task)
    this.usageTail = run.then(() => undefined, () => undefined)
    return run
  }

  async ledger(reservationID?: string): Promise<UsageCutoverLedger> {
    const query = new URLSearchParams({ conversationID: this.options.conversationID })
    if (reservationID) query.set("reservationID", reservationID)
    const response = await this.options.settings.fetch(`https://settings/usage/cutover?${query.toString()}`)
    if (!response.ok) throw new Error(`usage cutover status was rejected: ${response.status}`)
    const value: unknown = await response.json()
    if (!isRecord(value) || value.conversationID !== this.options.conversationID ||
      typeof value.snapshotID !== "string" || !/^[a-f0-9]{64}$/.test(value.snapshotID) || !Array.isArray(value.rows) ||
      !Array.isArray(value.legacyRows) || !Array.isArray(value.holds) || !Array.isArray(value.blockers) ||
      !value.rows.every(isRecord) || !value.legacyRows.every(isRecord)) {
      throw new Error("usage cutover status is unreadable")
    }
    const holds: RecoveryHold[] = value.holds.map((hold): RecoveryHold => {
      if (!isRecord(hold) || typeof hold.key !== "string" ||
        (hold.kind !== "reservation" && hold.kind !== "legacy-reservation") ||
        !(typeof hold.conversationID === "string" || hold.conversationID === null) ||
        !(typeof hold.reservationID === "string" || hold.reservationID === null) ||
        !(typeof hold.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(hold.date) || hold.date === null) ||
        !(typeof hold.costUSD === "number" && Number.isFinite(hold.costUSD) && hold.costUSD >= 0 || hold.costUSD === null) ||
        (hold.updatedAt !== undefined &&
          !(typeof hold.updatedAt === "number" && Number.isFinite(hold.updatedAt) || hold.updatedAt === null)) ||
        (hold.invalidFields !== undefined && (!Array.isArray(hold.invalidFields) ||
          !hold.invalidFields.every((field) => typeof field === "string"))) ||
        (hold.kind === "legacy-reservation" && typeof hold.reserved !== "boolean")) {
        throw new Error("usage cutover hold inventory is unreadable")
      }
      const invalidFields = Array.isArray(hold.invalidFields) ? [...hold.invalidFields as string[]] : []
      if (hold.kind === "reservation") {
        if (typeof hold.conversationID !== "string") invalidFields.push("conversationID")
        if (typeof hold.reservationID !== "string") invalidFields.push("reservationID")
        if (typeof hold.date !== "string") invalidFields.push("date")
        if (typeof hold.costUSD !== "number") invalidFields.push("costUSD")
      }
      return {
        kind: hold.kind,
        ...(typeof hold.conversationID === "string" ? { conversationID: hold.conversationID } : {}),
        ...(typeof hold.reservationID === "string" ? { reservationID: hold.reservationID } : {}),
        ...(typeof hold.date === "string" ? { date: hold.date } : {}),
        ...(typeof hold.costUSD === "number" ? { costUSD: hold.costUSD } : {}),
        ...(invalidFields.length ? { invalidFields } : {}),
      }
    })
    let retirement: (RecoveryRetirement & { operatorReceiptID?: string }) | undefined
    if (value.retirement !== undefined) {
      const raw = value.retirement
      if (!isRecord(raw) || typeof raw.conversationID !== "string" ||
        typeof raw.reservationID !== "string" ||
        (raw.date !== undefined && (typeof raw.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date))) ||
        (raw.reason !== "released" && raw.reason !== "cancelled_before_dispatch") ||
        typeof raw.retiredAt !== "number" || !Number.isFinite(raw.retiredAt) ||
        (raw.released !== undefined && typeof raw.released !== "boolean")) {
        throw new Error("usage reservation retirement is unreadable")
      }
      retirement = {
        conversationID: raw.conversationID,
        reservationID: raw.reservationID,
        ...(typeof raw.date === "string" ? { date: raw.date } : {}),
        reason: raw.reason,
        retiredAt: raw.retiredAt,
        ...(typeof raw.released === "boolean" ? { released: raw.released } : {}),
        ...(typeof raw.operatorReceiptID === "string" ? { operatorReceiptID: raw.operatorReceiptID } : {}),
      }
    }
    let receipt: UsageCutoverReceipt | undefined
    if (value.receipt !== undefined) {
      const raw = value.receipt
      if (!isRecord(raw) || typeof raw.cutoverID !== "string" || typeof raw.sessionID !== "string" ||
        !Number.isSafeInteger(raw.throughSeq) || (raw.throughSeq as number) < 0 ||
        typeof raw.expectedSnapshotID !== "string" || typeof raw.createdAt !== "number" ||
        raw.historicalUsageUnreconciled !== true) {
        throw new Error("usage cutover receipt is unreadable")
      }
      receipt = raw as unknown as UsageCutoverReceipt
    }
    return {
      conversationID: value.conversationID,
      rows: value.rows,
      legacyRows: value.legacyRows,
      holds,
      blockers: value.blockers,
      ...(receipt ? { receipt } : {}),
      snapshotID: value.snapshotID,
      ...(retirement ? { retirement } : {}),
    }
  }

  recordContext(messages: MessageInfo[]): Promise<void> {
    return this.serialize(async () => {
      try {
        if (!Array.isArray(messages)) throw new Error("terminal usage context is unreadable")
        const state = await this.options.store.get()
        const terminal = turnMessages(messages, state.turnBaseline)
          .filter((message) => message.type === "assistant")
          .at(-1)
        if (!state.sessionID || !terminal?.id) throw new Error("terminal assistant id is unavailable")
        await this.replayLogLocked(state.sessionID, terminal.id)
      } catch (error) {
        await this.options.store.patch({ usageError: errorMessage(error) }).catch(() => {})
        throw error
      }
    })
  }

  /** Warm events and admission drains late auxiliary rows through the same cursor. */
  refresh(sessionID: string): Promise<void> {
    return this.serialize(async () => {
      try {
        const state = await this.options.store.get()
        if (state.sessionID !== sessionID) return
        await this.replayLogLocked(sessionID)
      } catch (error) {
        await this.options.store.patch({ usageError: errorMessage(error) }).catch(() => {})
        throw error
      }
    })
  }

  /** Call under usage serialization. ownedClient additionally requires caller-held runtime access. */
  async replayLogLocked(sessionID: string, terminalMessageID?: string, ownedClient?: OpenCodeClient): Promise<void> {
    const state = await this.options.store.get()
    const ledger = await this.ledger()
    const receipt = ledger.receipt
    const cutoverID = receipt?.cutoverID
    const plan = backend.usageReplayPlan<UsageReplayPlan>({ state, receipt: receipt ?? null, sessionID })
    const { previousCursor, receiptThroughSeq, reconstructing, replayAfter, requiredWatermark, execution } = plan
    let latestStepUsage: ConversationState["usageTerminal"]
    // Retain the runtime borrow through iterator consumption and final proof.
    // Invalid ledger evidence must not trigger transport recycling.
    const replay = async (client: OpenCodeClient): Promise<void> => {
      const validator = new DurableLogValidator(sessionID, {
        afterSeq: replayAfter,
        requiredWatermark,
        startedSeq: execution.startedSeq,
        terminalSeq: execution.terminalSeq,
      })
      const log = await client.experimental.session.log({ sessionID, after: replayAfter, follow: false })
      for await (const item of log) {
        const event = validator.push(item)
        if (!event) continue
        const { seq } = event
        const usage = durableUsageEvent(event.raw, sessionID)
        const step = observeExecution(execution, event)
        if (step) latestStepUsage = usage ? step : undefined
        if (usage && withinWindow(usage, terminalMessageID)) await this.report(usage, cutoverID)
        if (!reconstructing) {
          await this.options.store.patch({
            usageCursor: { sessionID, seq: Math.max(previousCursor, seq, receiptThroughSeq) },
            usageExecution: execution,
            ...(step ? { usageTerminal: latestStepUsage } : {}),
            usageError: undefined,
          })
        }
      }
      await this.commitCursor(plan, validator.finish(), latestStepUsage)
      if (terminalMessageID) await this.proveTerminal(sessionID, terminalMessageID)
    }
    if (ownedClient) await replay(ownedClient)
    else await this.options.withClient(replay, false)
  }

  private async commitCursor(plan: UsageReplayPlan, summary: DurableLogSummary, latestStepUsage: ConversationState["usageTerminal"]) {
    const { execution, previousCursor, receiptThroughSeq, reconstructing } = plan
    const { sessionID } = execution
    const { watermark: logWatermark, latestSeq } = summary
    const currentState = await this.options.store.get()
    const cursorDecision = backend.usageCursorDecision<{ cursor: number; patch: boolean }>({
      logWatermark, latestSeq, previousCursor, receiptThroughSeq, reconstructing, currentState, sessionID,
    })
    if (cursorDecision.patch) {
      await this.options.store.patch({
        usageCursor: { sessionID, seq: cursorDecision.cursor },
        usageExecution: execution,
        ...(reconstructing ? { usageTerminal: latestStepUsage } : {}),
        usageError: undefined,
      })
    }
  }

  private async proveTerminal(sessionID: string, terminalMessageID: string) {
    const latest = await this.options.store.get()
    if (!backend.usageTerminalProof({ latest, sessionID, terminalMessageID })) {
      throw new Error("terminal assistant usage is not acknowledged in the durable log")
    }
  }

  private async report(usage: NonNullable<ReturnType<typeof durableUsageEvent>>, cutoverID?: string): Promise<void> {
    // The broker records provider usage before returning the reply. Retain
    // normal durable proof and cursor checks without charging its tokens twice.
    if (isBrokerTurn(this.options.key?.())) return
    const response = await this.options.settings.fetch("https://settings/usage", {
      method: "POST",
      body: JSON.stringify({ conversationID: this.options.conversationID, ...usage, ...(cutoverID ? { cutoverID } : {}) }),
    })
    if (!response.ok) {
      const detail = await response.json().catch(() => undefined) as { error?: unknown } | undefined
      const reason = typeof detail?.error === "string" ? ` (${detail.error.slice(0, 160)})` : ""
      throw new Error(`usage report was rejected: ${response.status}${reason}`)
    }
  }
}
