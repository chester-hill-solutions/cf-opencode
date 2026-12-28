import { makeClient } from "../opencode"
import type { ConversationStore } from "../state"
import type { ConversationRuntime } from "./runtime"
import type { ConversationUsage } from "./usage"
import type { ConversationRecoveryActions } from "./recovery-actions"
import { recoverySnapshotID, type RecoveryAuthority } from "../recovery"
import { ACCOUNTING_POLICY_ID } from "../accounting-policy"
import { proveRuntimeQuiescence } from "../runtime-quiescence"
import {
  hashOperatorQuiescence,
  operatorReconciliationDigest,
  type OperatorReconciliationKind,
  type OperatorReconciliationProposal,
} from "../operator-reconciliation"
import { reconciliationBackend as backend } from "../blood/api-reconciliation"

type UnknownRecord = Record<string, unknown>

type PreviewResult =
  | { ok: true; receiptID: string; draftBaseJson: string; bodyText: string }
  | { ok: false; status: number; body: UnknownRecord }
type ReviewEvidenceResult =
  | { ok: true; state: Awaited<ReturnType<ConversationStore["get"]>>; authority: RecoveryAuthority }
  | { ok: false; status: number; body: UnknownRecord }

const CONTROL_PORT = 4001

export interface ReconciliationSettingsPort {
  fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>
}

export interface ConversationReconciliationOptions {
  storage: DurableObjectStorage
  store: ConversationStore
  usage: ConversationUsage
  recoveryActions: ConversationRecoveryActions
  runtime: ConversationRuntime
  conversationID: string
  settings(): ReconciliationSettingsPort
  withAdmissionLock<T>(task: () => Promise<T>): Promise<T>
  live(): { admitting: boolean; pumping: boolean }
  withClient<T>(fn: (client: ReturnType<typeof makeClient>) => Promise<T>, recoverOnRejection?: boolean): Promise<T>
  ensureReady(): Promise<unknown>
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("")
}

/** Operator-reviewed reconciliation preview and receipt application for one conversation. */
export class ConversationReconciliation {
  constructor(private readonly options: ConversationReconciliationOptions) {}

  async preview(kind: OperatorReconciliationKind): Promise<Response> {
    return this.options.withAdmissionLock(async () => {
      const blocked = this.liveGate()
      if (blocked) return blocked
      try {
        return await this.options.recoveryActions.runAction(() => this.options.usage.serialize(async () => {
          const result = await this.buildDraft(kind)
          if (!result.ok) return this.send(result)
          return Response.json(JSON.parse(result.bodyText) as Record<string, unknown>)
        }))
      } catch {
        return this.staticResponse("preview_failed")
      }
    })
  }

  private async buildDraft(kind: OperatorReconciliationKind): Promise<PreviewResult> {
    const conversationID = this.options.conversationID
    const state = await this.options.store.get()
    const build = backend.reconciliationBuildGate({
      state,
      live: this.options.live(),
      recoveryActive: this.options.recoveryActions.active,
    })
    if (!build.ok) return { ok: false, status: build.status, body: build.body }
    const { reservation, sessionID } = build
    let ledger: Awaited<ReturnType<ConversationUsage["ledger"]>>
    let central: UnknownRecord
    try {
      ledger = await this.options.usage.ledger(reservation.reservationID)
      central = await this.operatorReconciliationSnapshot(conversationID, sessionID, reservation.reservationID)
    } catch {
      return this.staticFailure("authority_unavailable")
    }
    const authority = backend.reconciliationAuthorityGate({
      conversationID,
      sessionID,
      reservation,
      kind,
      state,
      ledger,
      central,
    })
    if (!authority.ok) return { ok: false, status: authority.status, body: authority.body }
    const evidence = await this.proveQuiescence(sessionID)
    if (!evidence) return this.staticFailure("quiescence_unverified")
    const review = await this.reviewEvidence({
      conversationID,
      sessionID,
      reservation,
      originalLedgerSnapshotID: ledger.snapshotID,
      originalCentralSnapshotID: authority.snapshotID,
    })
    if (!review.ok) return { ok: false, status: review.status, body: review.body }
    const observed = backend.reconciliationObservedActual({
      kind,
      sessionID,
      reservationDate: reservation.date,
      state: review.state,
      messages: evidence.context,
    })
    if (!observed.ok) return { ok: false, status: observed.status, body: observed.body }
    const localSnapshotID = await recoverySnapshotID({
      conversationID,
      state: review.state,
      authority: review.authority,
      live: { admitting: false, pumping: false },
    })
    const draft = backend.reconciliationDraftBase({
      conversationID,
      sessionID,
      reservationID: reservation.reservationID,
      originDate: reservation.date,
      kind,
      observed,
      evidenceProof: evidence.proof,
      evidenceDigest: evidence.digest,
      centralSnapshotID: authority.snapshotID,
      localSnapshotID,
      centralHoldUSD: authority.holdUSD,
      projectedDayBasis: authority.projectedDayBasis,
      currentBudgetBasis: authority.currentBudgetBasis,
    })
    const receiptID = "operator-" + (await sha256Hex(draft.draftBaseJson)).slice(0, 40)
    const bodyText = backend.reconciliationDraftBody({
      kind,
      receiptID,
      draftBaseJson: draft.draftBaseJson,
      tailJson: draft.tailJson,
    })
    return { ok: true, receiptID, draftBaseJson: draft.draftBaseJson, bodyText }
  }

  private async proveQuiescence(
    sessionID: string,
  ): Promise<Awaited<ReturnType<typeof proveRuntimeQuiescence>> | undefined> {
    try {
      return await this.options.withClient((client) => proveRuntimeQuiescence({
        client,
        sessionID,
        getRuntimeGeneration: async (signal) => {
          const control = await this.options.runtime.port(CONTROL_PORT)
          const response = await control.fetch("http://container/start", { method: "POST", signal })
          if (!response.ok) throw new Error("runtime proof unavailable")
          const proof = await response.json() as UnknownRecord
          if (proof.ok !== true || proof.accountingPolicy !== ACCOUNTING_POLICY_ID ||
            typeof proof.opencodeGeneration !== "string" || !proof.opencodeGeneration) {
            throw new Error("runtime generation proof invalid")
          }
          const generation = proof.opencodeGeneration
          this.options.runtime.recordGeneration(generation)
          return generation
        },
      }), false)
    } catch {
      return undefined
    }
  }

  private async reviewEvidence(input: {
    conversationID: string
    sessionID: string
    reservation: { reservationID: string; date: string }
    originalLedgerSnapshotID: string
    originalCentralSnapshotID: string
  }): Promise<ReviewEvidenceResult> {
    const { conversationID, sessionID, reservation, originalLedgerSnapshotID, originalCentralSnapshotID } = input
    const review = {
      state: await this.options.store.get(),
      ledger: await this.options.usage.ledger(reservation.reservationID).catch(() => undefined),
      central: await this.operatorReconciliationSnapshot(conversationID, sessionID, reservation.reservationID).catch(() => undefined),
    }
    const gate = backend.reconciliationReviewGate({
      conversationID,
      sessionID,
      reservation,
      originalLedgerSnapshotID,
      originalCentralSnapshotID,
      reviewState: review.state,
      reviewLedger: review.ledger ?? null,
      reviewCentral: review.central ?? null,
    })
    if (!gate.ok) return { ok: false, status: gate.status, body: gate.body }
    return { ok: true, state: review.state, authority: gate.authority }
  }

  private async operatorReconciliationSnapshot(
    conversationID: string,
    sessionID: string,
    reservationID: string,
  ): Promise<UnknownRecord> {
    const query = new URLSearchParams({ conversationID, sessionID, reservationID })
    const response = await this.options.settings().fetch("https://settings/usage/reconciliation?" + query)
    if (!response.ok) throw new Error("operator reconciliation snapshot unavailable")
    const value: unknown = await response.json()
    if (!isRecord(value)) throw new Error("operator reconciliation snapshot malformed")
    return value
  }

  async apply(proposal: OperatorReconciliationProposal): Promise<Response> {
    const entry = backend.reconciliationApplyEntry({
      conversationID: this.options.conversationID,
      proposalConversationID: proposal.conversationID,
    })
    if (!entry.ok) return this.send(entry)
    if (await hashOperatorQuiescence(proposal.quiescence) !== proposal.quiescenceDigest) {
      return this.staticResponse("digest_mismatch")
    }
    return this.options.withAdmissionLock(async () => {
      const blocked = this.liveGate()
      if (blocked) return blocked
      try {
        return await this.options.recoveryActions.runAction(() => this.options.usage.serialize(() => this.applyOwned(proposal)))
      } catch {
        return this.staticResponse("apply_failed")
      }
    })
  }

  private async applyOwned(proposal: OperatorReconciliationProposal): Promise<Response> {
    const { digest, central } = {
      digest: await operatorReconciliationDigest(proposal),
      central: await this.operatorReconciliationSnapshot(
        proposal.conversationID, proposal.sessionID, proposal.reservationID,
      ).catch(() => undefined),
    }
    if (!central) return this.staticResponse("authority_unavailable")
    const existing = backend.reconciliationApplyExistingGate({ proposal, central, digest })
    if (existing.action === "conflict") return this.staticResponse("conflicting_receipt")
    if (existing.action === "existing") {
      return this.applyExistingReceipt(proposal, existing.receipt)
    }
    const preview = await this.buildDraft(proposal.kind)
    if (!preview.ok) return this.send({ status: preview.status, body: preview.body })
    if (!backend.reconciliationSameReview({
      draftBaseJson: preview.draftBaseJson,
      receiptID: preview.receiptID,
      proposal,
    })) {
      return this.staticResponse("preview_changed")
    }
    const response = await this.options.settings().fetch("https://settings/usage/reconciliation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(proposal),
    })
    const result: unknown = await response.json().catch(() => undefined)
    const ack = backend.reconciliationApplyAckPlan({
      proposal,
      digest,
      httpOk: response.ok,
      httpStatus: response.status,
      result: result === undefined ? null : result,
    })
    if (ack.action === "response") return this.send(ack)
    return this.clearAcknowledgedOperatorReservation(proposal, ack.receipt, ack.retirement, ack.replayed)
  }

  private async applyExistingReceipt(
    proposal: OperatorReconciliationProposal,
    receipt: UnknownRecord,
  ): Promise<Response> {
    const ledger = await this.options.usage.ledger(proposal.reservationID).catch(() => undefined)
    const retirement = backend.reconciliationRetirementGate({ proposal, ledger: ledger ?? null })
    if (!retirement.ok) return this.staticResponse("retirement_unconfirmed")
    return this.clearAcknowledgedOperatorReservation(proposal, receipt, retirement.retirement, true)
  }

  private async clearAcknowledgedOperatorReservation(
    proposal: OperatorReconciliationProposal,
    receipt: UnknownRecord,
    retirement: UnknownRecord,
    replayed: boolean,
  ): Promise<Response> {
    const state = await this.options.store.get()
    const plan = backend.reconciliationClearPlan({ proposal, receipt, retirement, replayed, state })
    if (plan.action === "response") return this.send(plan)
    const cleared = await this.options.store.clearOperatorReconciledReservation(plan.plan)
    const reply = backend.reconciliationClearReply({ cleared, replayed, receipt, retirement })
    return this.send(reply)
  }

  private liveGate(): Response | undefined {
    const live = backend.reconciliationLiveGate({
      live: this.options.live(),
      recoveryActive: this.options.recoveryActions.active,
    })
    return live.ok ? undefined : this.send(live)
  }

  private send(plan: { status: number; body: unknown }): Response {
    return Response.json(plan.body, { status: plan.status })
  }

  private staticResponse(kind: string): Response {
    const plan = backend.reconciliationStaticResponse({ kind })
    return this.send(plan)
  }

  private staticFailure(kind: string): PreviewResult {
    const plan = backend.reconciliationStaticResponse({ kind })
    return { ok: false, status: plan.status, body: plan.body }
  }
}