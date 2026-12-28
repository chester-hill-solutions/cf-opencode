import { DurableLogValidator } from "../durable-event-contract"
import type { makeClient, ContainerPort } from "../opencode"
import { ConversationStore } from "../state"
import type { ConversationUsage, UsageCutoverLedger } from "./usage"
import type { ConversationRuntime } from "./runtime"
import { verifyAccountingPolicy } from "../accounting-policy"
import { accountingCutoverBackend as backend } from "../blood/api-accounting-cutover"
import { errorMessage } from "./error-message"
import type {
  AccountingCutoverInspectJson,
  AccountingCutoverLogStateJson,
} from "../blood/api-accounting-cutover"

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
    let ledger: UsageCutoverLedger | undefined
    let ledgerAvailable = true
    try {
      ledger = await this.options.usage.ledger()
    } catch {
      ledgerAvailable = false
    }

    let runtimeGeneration: string | undefined
    let inspect: Extract<AccountingCutoverInspectJson, { ok: true }> | null = null
    let inspectFailed = false
    const sessionID = state.sessionID
    if (sessionID) {
      try {
        inspect = await this.options.withClient(async (client) => {
          const control = await this.options.runtime.port(CONTROL_PORT)
          const proofResponse = await control.fetch("http://container/start", {
            method: "POST",
            signal: AbortSignal.timeout(120_000),
          })
          const responseOk = proofResponse.ok
          let proof: unknown = null
          if (responseOk) {
            try {
              proof = await proofResponse.json()
            } catch {
              proof = null
            }
          }
          const checked = backend.accountingCutoverProofCheck({ responseOk, proof })
          if (!checked.ok) throw new Error(checked.error)
          runtimeGeneration = checked.generation
          this.options.runtime.recordProof(checked.generation, checked.recordPersistence)

          await verifyAccountingPolicy(client)
          const [session, log] = await Promise.all([
            client.session.get({ sessionID }),
            client.experimental.session.log({ sessionID, after: 0, follow: false }),
          ])
          const validator = new DurableLogValidator(sessionID, { afterSeq: 0 })
          let logState: AccountingCutoverLogStateJson | null = null
          for await (const item of log) {
            validator.push(item)
            const row = backend.accountingCutoverLogRow({ sessionID, state: logState, row: item })
            if (!row.ok) throw new Error(row.error)
            logState = row.state
          }
          validator.finish()
          const finished = backend.accountingCutoverLogFinish({ state: logState })
          if (!finished.ok) throw new Error(finished.error)
          const decided = backend.accountingCutoverInspectDecide({
            sessionID,
            usageCursor: state.usageCursor ?? null,
            sessionTime: session.time,
            log: finished,
            runtimeGeneration: checked.generation,
          })
          if (!decided.ok) throw new Error(decided.error)
          return decided
        }, false)
      } catch {
        inspect = null
        inspectFailed = true
      }
    }

    const build = backend.accountingCutoverPreviewBuild({
      conversationID: this.options.conversationID,
      state,
      ledgerAvailable,
      ledger: ledger ?? null,
      runtimeGeneration: runtimeGeneration ?? null,
      inspect,
      inspectFailed,
    })
    const bytes = new TextEncoder().encode(build.snapshotJSON)
    const digest = await crypto.subtle.digest("SHA-256", bytes)
    const planID = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("")
    return backend.accountingCutoverPreviewPlan<UnknownRecord>({ planID, build })
  }

  async preview(): Promise<Response> {
    try {
      const plan = await this.previewData()
      const response = backend.accountingCutoverPreviewResponse({ ok: true, plan })
      return Response.json(response.body, { status: response.status })
    } catch (error) {
      const response = backend.accountingCutoverPreviewResponse({ ok: false, error: errorMessage(error) })
      return Response.json(response.body, { status: response.status })
    }
  }

  async apply(expectedPlanID: string): Promise<Response> {
    return this.options.withAdmissionLock(async () => this.options.usage.serialize(async () => {
      try {
        const ledger = await this.options.usage.ledger()
        const ledgerDecision = backend.accountingCutoverApplyLedger({ expectedPlanID, ledger })
        if (ledgerDecision.action === "respond") {
          return Response.json(ledgerDecision.body, { status: ledgerDecision.status })
        }
        const plan = await this.previewData()
        const planDecision = backend.accountingCutoverApplyPlan({
          expectedPlanID,
          plan,
          conversationID: this.options.conversationID,
          snapshotID: ledger.snapshotID,
        })
        if (planDecision.action === "respond") {
          return Response.json(planDecision.body, { status: planDecision.status })
        }
        const response = await this.options.dynamicSettings.fetch("https://settings/usage/cutover", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(planDecision.request),
        })
        let body: unknown = null
        let unreadable = false
        try {
          body = await response.json()
        } catch {
          unreadable = true
          body = {}
        }
        const decided = backend.accountingCutoverApplyResponse({
          status: response.status,
          unreadable,
          body,
        })
        return Response.json(decided.body, { status: decided.status })
      } catch (error) {
        const response = backend.accountingCutoverErrorResponse({ error: errorMessage(error) })
        return Response.json(response.body, { status: response.status })
      }
    }))
  }
}