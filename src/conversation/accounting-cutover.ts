import type { makeClient, ContainerPort } from "../opencode"
import { ConversationStore } from "../state"
import type { ConversationUsage, UsageCutoverLedger } from "./usage"
import type { ConversationRuntime } from "./runtime"
import { ACCOUNTING_POLICY_ID, verifyAccountingPolicy } from "../accounting-policy"
import { DurableLogValidator } from "../durable-event-contract"
import { recoveryQueueSummary } from "../recovery"

type UnknownRecord = Record<string, unknown>

export interface AccountingCutoverSettingsPort {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface ConversationAccountingCutoverOptions {
  storage: DurableObjectStorage
  store: ConversationStore
  usage: ConversationUsage
  runtime: Pick<ConversationRuntime, "port" | "recordProof">
  conversationID: string
  dynamicSettings: AccountingCutoverSettingsPort
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  withClient<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  ensureReady(): Promise<ContainerPort>
}

const CONTROL_PORT = 4001

/** Read-only plan and explicit apply for the legacy ledger cutover. */
export class ConversationAccountingCutover {
  constructor(private readonly options: ConversationAccountingCutoverOptions) {}

  async previewData(): Promise<UnknownRecord> {
    const state = await this.options.store.get()
    const blockers: string[] = []
    const sessionID = state.sessionID
    if (!sessionID) blockers.push("current_session_missing")
    if ((state.phase ?? "idle") !== "idle") blockers.push("conversation_not_idle")
    if ((state.queue?.length ?? 0) > 0) blockers.push("queued_message_present")
    if (state.budgetReservation) blockers.push("budget_reservation_present")

    let ledger: UsageCutoverLedger | undefined
    try {
      ledger = await this.options.usage.ledger()
    } catch {
      blockers.push("settings_ledger_unavailable")
    }
    if (ledger?.holds.length) blockers.push("budget_holds_present")
    if (ledger?.blockers.length) blockers.push("settings_ledger_invalid")
    if (ledger?.receipt) blockers.push("cutover_already_applied")

    let runtimeGeneration: string | undefined
    let watermark: number | undefined
    let runtimeStatus: UnknownRecord | undefined
    let logState: UnknownRecord | undefined
    if (sessionID) {
      try {
        const inspected = await this.options.withClient(async (client) => {
          const control = await this.options.runtime.port(CONTROL_PORT)
          const proofResponse = await control.fetch("http://container/start", {
            method: "POST",
            signal: AbortSignal.timeout(120_000),
          })
          if (!proofResponse.ok) throw new Error("runtime proof could not be refreshed")
          const proof = await proofResponse.json().catch(() => undefined) as {
            ok?: unknown
            accountingPolicy?: unknown
            opencodeGeneration?: unknown
            eventPersistence?: unknown
          } | undefined
          if (proof?.ok !== true || proof.accountingPolicy !== ACCOUNTING_POLICY_ID ||
            typeof proof.opencodeGeneration !== "string" || !proof.opencodeGeneration) {
            throw new Error("runtime generation proof is unavailable")
          }
          runtimeGeneration = proof.opencodeGeneration
          this.options.runtime.recordProof(runtimeGeneration, proof.eventPersistence === true)

          await verifyAccountingPolicy(client)
          const [session, log] = await Promise.all([
            client.session.get({ sessionID }),
            client.experimental.session.log({ sessionID, after: 0, follow: false }),
          ])
          const validator = new DurableLogValidator(sessionID, { afterSeq: 0 })
          let latestStepSeq = 0
          for await (const item of log) {
            const event = validator.push(item)
            if (!event) continue
            if (event.type === "session.step.ended" || event.type === "session.step.failed") latestStepSeq = event.seq
          }
          const summary = validator.finish()
          const latestStartedSeq = summary.startedSeq
          const latestExecutionTerminalSeq = summary.terminalSeq
          const busyTime = session.time.busy
          const idleTime = session.time.idle
          const timingBusy = busyTime !== undefined &&
            (typeof idleTime !== "number" || busyTime > idleTime)
          const executionBusy = latestStartedSeq > latestExecutionTerminalSeq
          const missingStepTerminal = latestStepSeq > latestExecutionTerminalSeq
          return {
            sessionExists: true,
            timingBusy,
            executionBusy,
            missingStepTerminal,
            throughSeq: summary.watermark,
            latestStartedSeq,
            latestExecutionTerminalSeq,
            latestStepSeq,
          }
        }, false)
        runtimeStatus = {
          accountingPolicy: ACCOUNTING_POLICY_ID,
          generation: runtimeGeneration,
          sessionExists: inspected.sessionExists,
          timeBusy: inspected.timingBusy,
        }
        logState = {
          latestStartedSeq: inspected.latestStartedSeq,
          latestExecutionTerminalSeq: inspected.latestExecutionTerminalSeq,
          latestStepSeq: inspected.latestStepSeq,
        }
        watermark = inspected.throughSeq
        if (state.usageCursor?.sessionID === sessionID && state.usageCursor.seq > inspected.throughSeq) {
          blockers.push("provider_log_behind_local_cursor")
        }
        if (inspected.timingBusy || inspected.executionBusy) blockers.push("provider_session_busy")
        if (inspected.missingStepTerminal) blockers.push("terminal_execution_missing_after_last_step")
      } catch {
        blockers.push("foreground_runtime_or_log_unavailable")
      }
    }

    const sortRows = (rows: UnknownRecord[] | undefined) => (rows ?? [])
      .map((row) => ({
        date: row.date,
        costUSD: row.costUSD,
        input: row.input,
        output: row.output,
        sourced: row.sourced,
        legacyOpening: row.legacyOpening,
        cutoverID: row.cutoverID,
      }))
      .sort((left, right) => String(left.date).localeCompare(String(right.date)))
    const snapshot: UnknownRecord = {
      conversationID: this.options.conversationID,
      local: {
        sessionID: sessionID ?? null,
        phase: state.phase ?? "idle",
        queue: recoveryQueueSummary(state),
        reservation: state.budgetReservation
          ? { reservationID: state.budgetReservation.reservationID, date: state.budgetReservation.date, dispatched: state.budgetReservation.dispatched }
          : null,
        usageCursor: state.usageCursor ?? null,
        usageTerminal: state.usageTerminal ?? null,
        usageExecution: state.usageExecution ?? null,
      },
      runtime: { policy: ACCOUNTING_POLICY_ID, generation: runtimeGeneration ?? null, status: runtimeStatus ?? null },
      log: { throughSeq: watermark ?? null, execution: logState ?? null },
      ledger: ledger ? {
        snapshotID: ledger.snapshotID,
        rows: sortRows(ledger.rows),
        legacyRows: sortRows(ledger.legacyRows),
        holds: ledger.holds,
        receipt: ledger.receipt ?? null,
      } : null,
    }
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot))
    const digest = await crypto.subtle.digest("SHA-256", bytes)
    const planID = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    return {
      planID,
      canApply: blockers.length === 0,
      blockers: [...new Set(blockers)],
      conversationID: this.options.conversationID,
      sessionID: sessionID ?? null,
      accountingPolicy: ACCOUNTING_POLICY_ID,
      opencodeGeneration: runtimeGeneration ?? null,
      throughSeq: watermark ?? null,
      ledger: ledger ?? null,
      historicalUsageUnreconciled: true,
      snapshot,
    }
  }

  async preview(): Promise<Response> {
    try {
      return Response.json(await this.previewData())
    } catch (error) {
      return Response.json({ error: errorMessage(error) }, { status: 503 })
    }
  }

  async apply(expectedPlanID: string): Promise<Response> {
    return this.options.withAdmissionLock(async () => this.options.usage.serialize(async () => {
      try {
        const ledger = await this.options.usage.ledger()
        if (ledger.receipt?.cutoverID === expectedPlanID) {
          return Response.json({ ok: true, recovered: true, receipt: ledger.receipt })
        }
        if (ledger.receipt) {
          return Response.json({ error: "a different usage cutover has already been applied", receipt: ledger.receipt }, { status: 409 })
        }
        const plan = await this.previewData()
        if (plan.canApply !== true) return Response.json({ error: "usage cutover is blocked", plan }, { status: 409 })
        if (plan.planID !== expectedPlanID) return Response.json({ error: "usage cutover plan changed", plan }, { status: 409 })
        const response = await this.options.dynamicSettings.fetch("https://settings/usage/cutover", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            conversationID: this.options.conversationID,
            cutoverID: expectedPlanID,
            expectedSnapshotID: ledger.snapshotID,
            sessionID: plan.sessionID,
            throughSeq: plan.throughSeq,
          }),
        })
        const body = await response.json().catch(() => ({})) as UnknownRecord
        return Response.json(body, { status: response.status })
      } catch (error) {
        return Response.json({ error: errorMessage(error) }, { status: 503 })
      }
    }))
  }
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try {
    return JSON.stringify(error)
  } catch {
    return String(error)
  }
}
