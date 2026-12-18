import { sha256Hex } from "../control-auth"
import { canonicalJson } from "./canonical"
import {
  actionLabel,
  bounded,
  finiteAmount,
  isoFromMs,
  nonNegativeInt,
  redaction,
  unknownActor,
  type AccountabilityRedaction,
} from "./redact"
import type {
  AccountabilityActor,
  AccountabilityRecord,
} from "./schema"
import { permissionDecisionReceiptSchema, type PermissionDecisionReceipt } from "./permission-receipts"
import type { HarnessSettings } from "../settings"
import type { ConversationState } from "../state"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryImportIdentity } from "../workspace-repository"
import type { PublicationReceipt } from "../workspace-publication-contract"
import type { ReviewEvidenceRecord } from "../workspace-review-evidence"
import type { WorkspaceCheckIntent } from "../workspace-check"
import type { WorkspaceCheckExecution } from "../workspace-check-dispatch"
import {
  stateTurns,
  type AccountabilityCheckSource,
  type AccountabilityObjectiveLink,
} from "./sources"

export interface ProjectionContext {
  contentMode: "metadata" | "decisions"
  scope: {
    tenantID: string
    agentID: string
    conversationKey: string
    accountingConversationID: string
  }
}

interface RecordSourceFields {
  store: "conversation" | "settings" | "objective"
  pointer: string
  schema: string
}

interface RecordBaseInput {
  recordID: string
  occurredAt: string | null
  recordedAt: string | null
  source: RecordSourceFields
  actor?: AccountabilityActor
  redactions?: AccountabilityRedaction[]
}

interface RecordBaseFields {
  schemaVersion: 1
  recordID: string
  occurredAt: string | null
  recordedAt: string | null
  source: RecordSourceFields
  scope: ProjectionContext["scope"]
  actor: AccountabilityActor
  redactions?: AccountabilityRedaction[]
}

export interface ProjectionResult<T> {
  record: T | null
  invalid: boolean
}

const CONVERSATION = { store: "conversation", pointer: "", schema: "" } as const

function base(ctx: ProjectionContext, input: RecordBaseInput): RecordBaseFields {
  return {
    schemaVersion: 1,
    recordID: input.recordID,
    occurredAt: input.occurredAt,
    recordedAt: input.recordedAt,
    source: input.source,
    scope: ctx.scope,
    actor: input.actor ?? unknownActor(),
    ...(input.redactions?.length ? { redactions: input.redactions } : {}),
  }
}

function nullableIso(value: unknown): string | null {
  return isoFromMs(value)
}

function optionalBounded(value: unknown, max = 256): string | null {
  return bounded(value, max)
}

function listOfBounded(values: unknown, maxLength: number, maxEach: number): string[] {
  if (!Array.isArray(values)) return []
  return values.slice(0, maxLength).flatMap((item) => {
    const value = bounded(item, maxEach)
    return value ? [value] : []
  })
}

async function policyDigest(policy: HarnessSettings, counts: { allow: number; ask: number; deny: number }): Promise<string> {
  return sha256Hex(canonicalJson(policyDigestBody(policy, counts)))
}

function policyDigestBody(policy: HarnessSettings, counts: { allow: number; ask: number; deny: number }) {
  const internet = policy.internet
  return {
    settingsVersion: nonNegativeInt(policy.version),
    model: bounded(policy.model, 200) ?? "unknown",
    dailyBudgetUSD: finiteAmount(policy.dailyBudgetUSD),
    maxContainers: nonNegativeInt(policy.maxContainers),
    pollSeconds: nonNegativeInt(policy.pollSeconds),
    streaming: policy.streaming === true,
    permissions: counts,
    internet: { mode: internetMode(internet?.mode), hostCount: Array.isArray(internet?.hosts) ? internet.hosts.length : 0 },
  }
}

function internetMode(value: unknown): "on" | "off" | "filtered" | null {
  return value === "on" || value === "off" || value === "filtered" ? value : null
}

function policyPermissionLists(policy: HarnessSettings) {
  return {
    allow: listOfBounded(policy.permissions?.allow, 200, 200),
    ask: listOfBounded(policy.permissions?.ask, 200, 200),
    deny: listOfBounded(policy.permissions?.deny, 200, 200),
  }
}

function policyInternet(policy: HarnessSettings, metadata: boolean) {
  const internet = policy.internet
  const mode = internetMode(internet?.mode)
  const hosts = listOfBounded(internet?.hosts, 32, 200)
  return {
    mode,
    hostCount: mode === null ? 0 : hosts.length,
    hosts: metadata || mode === null ? null : hosts,
  }
}

function policyRedactions(metadata: boolean, policy: HarnessSettings): AccountabilityRedaction[] {
  const redactions: AccountabilityRedaction[] = []
  if (metadata) redactions.push(redaction("payload.permissions.lists", "decision", "mode_metadata_omits_decision_fields"))
  if (metadata && internetMode(policy.internet?.mode) !== null) {
    redactions.push(redaction("payload.internet.hosts", "decision", "omit_urls_in_metadata"))
  }
  return redactions
}

function textOrUnknown(value: unknown): string {
  return bounded(value) ?? "unknown"
}

function nonNegativeOrZero(value: unknown): number {
  return nonNegativeInt(value) ?? 0
}

export async function projectPolicy(ctx: ProjectionContext, policy: HarnessSettings): Promise<ProjectionResult<AccountabilityRecord>> {
  const lists = policyPermissionLists(policy)
  const counts = { allow: lists.allow.length, ask: lists.ask.length, deny: lists.deny.length }
  const metadata = ctx.contentMode === "metadata"
  const updatedAt = isoFromMs(policy.updatedAt)
  const version = nonNegativeInt(policy.version)
  const record: AccountabilityRecord = {
    ...base(ctx, {
      recordID: `policy.snapshot:settings:${version ?? "unversioned"}`,
      occurredAt: updatedAt,
      recordedAt: updatedAt,
      source: { store: "settings", pointer: "settings", schema: "HarnessSettings" },
      redactions: policyRedactions(metadata, policy),
    }),
    kind: "policy.snapshot",
    payload: {
      settingsVersion: version,
      updatedAt,
      policyDigest: await policyDigest(policy, counts),
      model: textOrUnknown(policy.model),
      dailyBudgetUSD: finiteAmount(policy.dailyBudgetUSD) ?? 0,
      maxContainers: nonNegativeOrZero(policy.maxContainers) || 1,
      pollSeconds: nonNegativeOrZero(policy.pollSeconds) || 1,
      streaming: policy.streaming === true,
      permissions: { counts, lists: metadata ? null : lists },
      internet: policyInternet(policy, metadata),
    },
  }
  return { record, invalid: false }
}

export function projectRepositoryBinding(
  ctx: ProjectionContext,
  state: ConversationState,
): ProjectionResult<AccountabilityRecord> {
  if (state.workspaceRepository === undefined) return { record: null, invalid: false }
  try {
    const binding = parseWorkspaceRepositoryBinding(state.workspaceRepository)
    const imported = importedIdentity(state)
    const record: AccountabilityRecord = {
      ...base(ctx, {
        recordID: `repository.binding:conversation:${binding.bindingID}`,
        occurredAt: null,
        recordedAt: null,
        source: { store: "conversation", pointer: "state.workspaceRepository", schema: "WorkspaceRepositoryBinding" },
      }),
      kind: "repository.binding",
      payload: {
        bindingID: bounded(binding.bindingID) ?? "unknown",
        repository: bounded(binding.repository) ?? "unknown",
        baseBranch: bounded(binding.baseBranch) ?? "unknown",
        workingBranch: bounded(binding.workingBranch) ?? "unknown",
        status: binding.status,
        baseCommit: binding.baseCommit,
        imported,
      },
    }
    return { record, invalid: false }
  } catch {
    return { record: null, invalid: true }
  }
}

function importedIdentity(state: ConversationState): { revisionID: string; commit: string; tree: string; snapshotSHA256: string } | null {
  if (!state.workspaceRepositoryImport) return null
  try {
    const identity = parseWorkspaceRepositoryImportIdentity(state.workspaceRepositoryImport)
    return { revisionID: identity.revisionID, commit: identity.commit, tree: identity.tree, snapshotSHA256: identity.snapshotSHA256 }
  } catch {
    return null
  }
}

function objectiveVerdict(value: AccountabilityObjectiveLink["verdict"]): "accepted" | "rejected" | "pending" | "unknown" | null {
  return value === "accepted" || value === "rejected" || value === "pending" || value === "unknown" ? value : null
}

function objectiveRevision(value: AccountabilityObjectiveLink["revision"]): number | null {
  const revision = nonNegativeInt(value)
  return revision !== null && revision > 0 ? revision : null
}

function objectiveRecord(ctx: ProjectionContext, link: AccountabilityObjectiveLink, index: number): AccountabilityRecord | null {
  const objectiveID = bounded(link.objectiveID)
  if (!objectiveID) return null
  const revision = objectiveRevision(link.revision)
  return {
    ...base(ctx, {
      recordID: `objective.link:objective:${objectiveID}:${revision ?? "unversioned"}`,
      occurredAt: null,
      recordedAt: null,
      source: { store: "objective", pointer: `objective.links.${index}`, schema: "AccountabilityObjectiveLink" },
    }),
    kind: "objective.link",
    payload: { objectiveID, revision, verdict: objectiveVerdict(link.verdict) },
  }
}

export function projectObjectiveLinks(
  ctx: ProjectionContext,
  links: readonly AccountabilityObjectiveLink[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = Math.max(0, links.length - 32)
  for (const [index, link] of links.slice(0, 32).entries()) {
    const record = objectiveRecord(ctx, link, index)
    if (record) records.push(record)
    else invalid++
  }
  return { records, invalid }
}

function turnCancellation(turn: ConversationState["turns"] extends Array<infer T> | undefined ? T : never) {
  return {
    requested: turn.cancellation?.requested === true,
    observedStop: turn.cancellation?.observedStop === true,
    settled: turn.cancellation?.settled === true,
    verified: turn.cancellation?.verified === true,
    requestedAt: nullableIso(turn.cancellation?.requestedAt),
    observedAt: nullableIso(turn.cancellation?.observedAt),
  }
}

function turnRecovery(turn: ConversationState["turns"] extends Array<infer T> | undefined ? T : never) {
  return {
    available: turn.recovery?.available === true,
    fromTurnID: optionalBounded(turn.recovery?.fromTurnID),
    verifiedAt: nullableIso(turn.recovery?.verifiedAt),
    restored: turn.recovery?.restored === true,
  }
}

function turnInspection(inspection: NonNullable<NonNullable<ConversationState["turns"]>[number]["repositoryInspection"]>) {
  const expiresAt = isoFromMs(inspection.expiresAt)
  if (!expiresAt) return null
  const uses = Array.isArray(inspection.uses) ? inspection.uses : []
  return {
    bindingID: textOrUnknown(inspection.bindingID),
    expiresAt,
    authorizedReads: uses.length,
    acknowledgedReads: uses.filter((use) => use.acknowledgedAt !== undefined).length,
  }
}

function turnBlocked(blocked: NonNullable<ConversationState["turns"] extends Array<infer T> | undefined ? T : never>["blocked"] | undefined) {
  return blocked ? { code: textOrUnknown(blocked.code), unknown: blocked.unknown === true } : null
}

type TurnEntry = NonNullable<ConversationState["turns"]>[number]

function turnPayload(turn: TurnEntry, acceptedAt: string) {
  return {
    turnID: textOrUnknown(turn.id),
    state: turnState(turn.state),
    sessionID: optionalBounded(turn.sessionID),
    delivery: turn.delivery,
    acceptedAt,
    startedAt: nullableIso(turn.startedAt),
    finishedAt: nullableIso(turn.finishedAt),
    model: { requested: optionalBounded(turn.requestedModel, 200), applied: optionalBounded(turn.appliedModel, 200) },
    configuration: {
      settingsVersion: nonNegativeInt(turn.configuration?.settingsVersion),
      fingerprint: optionalBounded(turn.configuration?.fingerprint, 200),
    },
    reservationID: optionalBounded(turn.reservationID),
    admissionFailure: optionalBounded(turn.admissionFailure),
    failureReason: optionalBounded(turn.failureReason),
    observedOutcome: observedOutcome(turn.observedOutcome),
    cancellation: turnCancellation(turn),
    recovery: turnRecovery(turn),
    repositoryInspection: turn.repositoryInspection ? turnInspection(turn.repositoryInspection) : null,
    blocked: turnBlocked(turn.blocked),
    repositoryUsageUnknown: turn.repositoryUsageUnknown === true,
  }
}

export function projectTurns(ctx: ProjectionContext, state: ConversationState): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const [index, turn] of stateTurns(state).entries()) {
    const acceptedAt = isoFromMs(turn.acceptedAt)
    if (!acceptedAt) {
      invalid++
      continue
    }
    records.push({
      ...base(ctx, {
        recordID: `turn.lifecycle:conversation:${turn.id}`,
        occurredAt: acceptedAt,
        recordedAt: isoFromMs(turn.finishedAt),
        source: { store: "conversation", pointer: `state.turns.${index}`, schema: "TurnRecord" },
      }),
      kind: "turn.lifecycle",
      payload: turnPayload(turn, acceptedAt),
    })
  }
  return { records, invalid }
}

function turnState(value: unknown): "queued" | "accepted" | "dispatched" | "running" | "completed" | "failed" | "cancelled" | "unknown" {
  return ["queued", "accepted", "dispatched", "running", "completed", "failed", "cancelled", "unknown"].includes(String(value))
    ? value as "queued" | "accepted" | "dispatched" | "running" | "completed" | "failed" | "cancelled" | "unknown"
    : "unknown"
}

function observedOutcome(value: unknown): "completed" | "failed" | "unknown" | null {
  return value === "completed" || value === "failed" || value === "unknown" ? value : null
}

function hasSettlement(state: ConversationState): boolean {
  return state.settlementError !== undefined || state.closedTurn !== undefined ||
    state.budgetReservation !== undefined || state.operatorReconciliation !== undefined || state.settlementProgress !== undefined
}

function settlementOccurredAt(state: ConversationState): string | null {
  const paused = isoFromMs(state.settlementProgress?.pausedAt)
  if (paused) return paused
  const closed = isoFromMs(state.closedTurn?.at)
  if (closed) return closed
  return isoFromMs(state.operatorReconciliation?.createdAt)
}

function settlementStateValue(state: ConversationState): "paused" | "closed" | "hold" | "reconciled" {
  if (state.settlementError !== undefined) return "paused"
  if (state.closedTurn !== undefined) return "closed"
  if (state.budgetReservation !== undefined) return "hold"
  return "reconciled"
}

function settlementProgress(progress: ConversationState["settlementProgress"]) {
  if (!progress) return null
  return {
    pausedAt: nullableIso(progress.pausedAt), lastAttemptAt: nullableIso(progress.lastAttemptAt),
    attempts: nonNegativeOrZero(progress.attempts), nextRetryAt: nullableIso(progress.nextRetryAt),
    exhausted: progress.exhausted === true,
  }
}

function settlementClosedTurn(closed: ConversationState["closedTurn"]) {
  if (!closed) return null
  const at = isoFromMs(closed.at)
  if (!at) return null
  return { at, reason: closed.reason, sessionID: optionalBounded(closed.sessionID) }
}

function settlementReconciliation(marker: ConversationState["operatorReconciliation"]) {
  if (!marker) return null
  const createdAt = isoFromMs(marker.createdAt)
  if (!createdAt) return null
  return {
    receiptID: textOrUnknown(marker.receiptID), reservationID: textOrUnknown(marker.reservationID),
    kind: marker.kind, createdAt, usageDate: marker.usageDate, actualCostUSD: finiteAmount(marker.actualCostUSD),
  }
}

function settlementRepositoryUsageUnknown(state: ConversationState): boolean {
  const active = state.turnID ? stateTurns(state).find((turn) => turn.id === state.turnID) : undefined
  return active?.repositoryUsageUnknown === true
}

export function projectSettlement(ctx: ProjectionContext, state: ConversationState): ProjectionResult<AccountabilityRecord> {
  if (!hasSettlement(state)) return { record: null, invalid: false }
  const reservation = state.budgetReservation
  const record: AccountabilityRecord = {
    ...base(ctx, {
      recordID: `usage.settlement:conversation:${bounded(state.turnID) ?? bounded(state.sessionID) ?? "current"}`,
      occurredAt: settlementOccurredAt(state),
      recordedAt: null,
      source: { store: "conversation", pointer: "state.settlement", schema: "ConversationState.settlement" },
      redactions: state.settlementError !== undefined
        ? [redaction("settlement.reason", "content", "omit_freeform_reason")] : [],
    }),
    kind: "usage.settlement",
    payload: {
      state: settlementStateValue(state),
      turnID: optionalBounded(state.turnID),
      sessionID: optionalBounded(state.sessionID),
      holdActive: Boolean(reservation),
      reservationID: optionalBounded(reservation?.reservationID),
      holdDispatched: reservation ? reservation.dispatched === true : null,
      progress: settlementProgress(state.settlementProgress),
      closedTurn: settlementClosedTurn(state.closedTurn),
      operatorReconciliation: settlementReconciliation(state.operatorReconciliation),
      repositoryUsageUnknown: settlementRepositoryUsageUnknown(state),
    },
  }
  return { record, invalid: false }
}

export function projectPermissionDecisions(
  ctx: ProjectionContext,
  receipts: readonly PermissionDecisionReceipt[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const raw of receipts) {
    const parsed = permissionDecisionReceiptSchema.safeParse(raw)
    if (!parsed.success) {
      invalid++
      continue
    }
    const receipt = parsed.data
    const occurredAt = isoFromMs(receipt.decidedAt)
    if (!occurredAt) {
      invalid++
      continue
    }
    records.push({
      ...base(ctx, {
        recordID: `decision.permission:conversation:${receipt.receiptID}`,
        occurredAt,
        recordedAt: occurredAt,
        source: { store: "conversation", pointer: `permissionDecision:${receipt.receiptID}`, schema: "PermissionDecisionReceipt" },
        actor: receipt.actor,
      }),
      kind: "decision.permission",
      payload: {
        receiptID: receipt.receiptID,
        requestID: receipt.requestID,
        turnID: receipt.turnID,
        sessionID: receipt.sessionID,
        decision: receipt.decision,
        outcome: receipt.outcome,
        reasonCode: receipt.reasonCode,
        action: receipt.action,
        route: receipt.route,
        policyRevision: receipt.policyRevision,
      },
    })
  }
  return { records, invalid }
}

const COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

function publicationFields(raw: PublicationReceipt) {
  const commit = bounded(raw.commit, 64)
  const requestID = bounded(raw.requestID)
  const publishedAt = isoFromMs(raw.publishedAt)
  if (!commit || !COMMIT_OID.test(commit) || !requestID || !publishedAt) return null
  return { commit, requestID, publishedAt }
}

function metadataUrlRedaction(metadata: boolean, url: string | null): AccountabilityRedaction[] {
  if (!metadata || !url) return []
  return [redaction("payload.pullRequest.url", "decision", "omit_urls_in_metadata")]
}

export function projectPublication(
  ctx: ProjectionContext,
  raw: PublicationReceipt,
  index: number,
): ProjectionResult<AccountabilityRecord> {
  const fields = publicationFields(raw)
  if (!fields) return { record: null, invalid: true }
  const metadata = ctx.contentMode === "metadata"
  const url = bounded(raw.pullRequest.url, 256)
  return {
    invalid: false,
    record: {
      ...base(ctx, {
        recordID: `publication.receipt:conversation:${fields.requestID}`,
        occurredAt: fields.publishedAt,
        recordedAt: fields.publishedAt,
        source: { store: "conversation", pointer: `publications.${index}`, schema: "PublicationReceipt" },
        redactions: metadataUrlRedaction(metadata, url),
      }),
      kind: "publication.receipt",
      payload: {
        requestID: fields.requestID,
        repository: textOrUnknown(raw.repository),
        branch: textOrUnknown(raw.branch),
        baseBranch: textOrUnknown(raw.baseBranch),
        commit: fields.commit,
        pullRequest: { number: raw.pullRequest.number, draft: raw.pullRequest.draft === true, url: metadata ? null : url },
        publishedAt: fields.publishedAt,
      },
    },
  }
}

function checkArgv(ctx: ProjectionContext, sources: Array<string[] | null>): {
  argv: string[] | null
  redactions: AccountabilityRedaction[]
} {
  const present = sources.find((argv): argv is string[] => Array.isArray(argv) && argv.length > 0) ?? null
  if (!present) return { argv: [], redactions: [] }
  const argv = listOfBounded(present, 64, 2048)
  if (ctx.contentMode === "decisions") return { argv, redactions: [] }
  return {
    argv: null,
    redactions: [redaction("payload.argv", "decision", "mode_metadata_omits_decision_fields")],
  }
}

function checkLogDigest(value: unknown) {
  if (!value || typeof value !== "object") return null
  const log = value as Record<string, unknown>
  const digest = shaField(log.sha256)
  const bytes = nonNegativeInt(log.bytes)
  const capturedBytes = nonNegativeInt(log.capturedBytes)
  if (!digest || bytes === null || capturedBytes === null || typeof log.truncated !== "boolean") return null
  return { sha256: digest, bytes, capturedBytes, truncated: log.truncated }
}

function checkExecutionLogs(receipt: WorkspaceCheckExecution["receipt"]) {
  if (!receipt) return null
  return { stdout: checkLogDigest(receipt.logs?.stdout), stderr: checkLogDigest(receipt.logs?.stderr) }
}

function checkExecutionFreshness(receipt: WorkspaceCheckExecution["receipt"]) {
  if (!receipt?.freshness) return null
  return { before: freshnessValue(receipt.freshness.before), after: freshnessValue(receipt.freshness.after) }
}

function cleanupConfirmed(receipt: WorkspaceCheckExecution["receipt"]): boolean | null {
  return typeof receipt?.cleanupConfirmed === "boolean" ? receipt.cleanupConfirmed : null
}

function projectionCheckExecution(execution: WorkspaceCheckExecution) {
  const receipt = execution.receipt
  return {
    status: execution.status,
    queuedAt: isoFromMs(execution.queuedAt) ?? new Date(0).toISOString(),
    claimedAt: nullableIso(execution.attempt?.claimedAt),
    completedAt: nullableIso(execution.completedAt),
    outcome: receiptOutcome(receipt?.outcome),
    exitCode: safeInt(receipt?.exitCode),
    finishedAt: nullableIso(receipt?.finishedAt),
    cleanupConfirmed: cleanupConfirmed(receipt),
    freshness: checkExecutionFreshness(receipt),
    provenance: optionalBounded(receipt?.provenance, 64),
    logs: checkExecutionLogs(receipt),
    cleanupReconciledAt: nullableIso(execution.cleanupReconciledAt),
  }
}

function receiptOutcome(value: unknown): "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown" | null {
  return ["passed", "failed", "timeout", "oom", "collector_error", "not_run", "cleanup_unknown"].includes(String(value))
    ? value as "passed" | "failed" | "timeout" | "oom" | "collector_error" | "not_run" | "cleanup_unknown" : null
}

function safeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null
}

function freshnessValue(value: unknown): "matched" | "stale" | "unknown" {
  return value === "matched" || value === "stale" ? value : "unknown"
}

function checkRequestID(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  if (intent) return bounded(intent.requestID)
  return bounded(execution?.requestID)
}

function checkCommit(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  if (intent) return commitField(intent.commitOID)
  return commitField(execution?.receipt?.request.commitOID)
}

function checkTree(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  if (execution?.receipt) return commitField(execution.receipt.treeOID)
  return commitField(intent?.source?.treeOID)
}

function checkSourceDigest(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  if (execution?.receipt) return shaField(execution.receipt.sourceSHA256)
  return shaField(intent?.source?.sourceSHA256)
}

function checkBindingID(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  if (intent) return optionalBounded(intent.expectedBindingID)
  return optionalBounded(execution?.receipt?.binding.bindingID)
}

function checkImageID(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  if (intent) return optionalBounded(intent.imageID)
  return optionalBounded(execution?.receipt?.request.imageID)
}

function checkTimeout(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): number | null {
  if (intent) return nonNegativeInt(intent.timeoutMs)
  return nonNegativeInt(execution?.receipt?.request.timeoutMs)
}

function checkStatus(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution):
  "requested" | "exported" | "queued" | "claimed" | "completed" {
  if (intent) return intent.status
  return execution ? execution.status : "completed"
}

function checkOccurredAt(intent?: WorkspaceCheckIntent, execution?: WorkspaceCheckExecution): string | null {
  const finished = nullableIso(execution?.receipt?.finishedAt)
  if (finished) return finished
  const completed = nullableIso(execution?.completedAt)
  if (completed) return completed
  return nullableIso(intent?.createdAt)
}

export function projectCheck(
  ctx: ProjectionContext,
  source: AccountabilityCheckSource,
  index: number,
): ProjectionResult<AccountabilityRecord> {
  const intent: WorkspaceCheckIntent | undefined = source.intent
  const execution: WorkspaceCheckExecution | undefined = source.execution
  const requestID = checkRequestID(intent, execution)
  if (!requestID) return { record: null, invalid: true }
  const argvResult = checkArgv(ctx, [intent?.argv ?? null, execution?.receipt?.request.argv ?? null])
  const record: AccountabilityRecord = {
    ...base(ctx, {
      recordID: `evidence.check:conversation:${requestID}`,
      occurredAt: checkOccurredAt(intent, execution),
      recordedAt: nullableIso(execution?.completedAt),
      source: { store: "conversation", pointer: `checks.${index}`, schema: "WorkspaceCheckIntent+WorkspaceCheckExecution" },
      redactions: argvResult.redactions,
    }),
    kind: "evidence.check",
    payload: {
      requestID,
      status: checkStatus(intent, execution),
      createdAt: nullableIso(intent?.createdAt),
      commit: checkCommit(intent, execution),
      tree: checkTree(intent, execution),
      sourceSHA256: checkSourceDigest(intent, execution),
      bindingID: checkBindingID(intent, execution),
      imageID: checkImageID(intent, execution),
      timeoutMs: checkTimeout(intent, execution),
      argv: argvResult.argv,
      execution: execution ? projectionCheckExecution(execution) : null,
    },
  }
  return { record, invalid: false }
}

function commitField(value: unknown): string | null {
  return typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value) ? value : null
}

function shaField(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null
}

function reviewRedactions(record: ReviewEvidenceRecord, metadata: boolean, url: string | null, commentURL: string | null): AccountabilityRedaction[] {
  if (!metadata) return []
  const redactions: AccountabilityRedaction[] = []
  if (url) redactions.push(redaction("payload.pullRequest.url", "decision", "omit_urls_in_metadata"))
  if (commentURL) redactions.push(redaction("payload.commentURL", "decision", "omit_urls_in_metadata"))
  if (record.checks.some((check) => check.argv.length > 0)) {
    redactions.push(redaction("payload.checks.argv", "decision", "mode_metadata_omits_decision_fields"))
  }
  return redactions
}

function reviewChecks(record: ReviewEvidenceRecord, metadata: boolean) {
  return record.checks.slice(0, 64).map((check) => ({
    requestID: textOrUnknown(check.requestID),
    argv: metadata ? null : listOfBounded(check.argv, 64, 2048),
    status: check.status,
    outcome: check.outcome,
    exitCode: safeInt(check.exitCode),
    finishedAt: nullableIso(check.finishedAt),
    provenance: optionalBounded(check.provenance, 64),
    cleanup: check.cleanup,
  }))
}

function reviewUpdatedAt(record: ReviewEvidenceRecord): string | null {
  return isoFromMs(record.updatedAt)
}

export function projectReviewEvidence(
  ctx: ProjectionContext,
  record: ReviewEvidenceRecord,
  index: number,
): ProjectionResult<AccountabilityRecord> {
  const requestID = bounded(record.requestID)
  const updatedAt = reviewUpdatedAt(record)
  if (!requestID || !updatedAt) return { record: null, invalid: true }
  const metadata = ctx.contentMode === "metadata"
  const url = bounded(record.pullRequest.url, 256)
  const commentURL = bounded(record.commentURL, 256)
  return {
    invalid: false,
    record: {
      ...base(ctx, {
        recordID: `evidence.review:conversation:${requestID}:${record.commit}`,
        occurredAt: updatedAt,
        recordedAt: updatedAt,
        source: { store: "conversation", pointer: `reviewEvidence.${index}`, schema: "ReviewEvidenceRecord" },
        redactions: reviewRedactions(record, metadata, url, commentURL),
      }),
      kind: "evidence.review",
      payload: {
        requestID,
        repository: textOrUnknown(record.repository),
        branch: textOrUnknown(record.branch),
        baseBranch: textOrUnknown(record.baseBranch),
        base: record.base,
        commit: record.commit,
        tree: record.tree,
        pullRequest: { number: record.pullRequest.number, draft: record.pullRequest.draft === true, url: metadata ? null : url },
        publishedAt: isoFromMs(record.publishedAt) ?? updatedAt,
        checksState: record.checksState,
        checks: reviewChecks(record, metadata),
        delivery: record.delivery,
        commentID: record.commentID,
        commentURL: metadata ? null : commentURL,
        attempts: nonNegativeOrZero(record.attempts),
        updatedAt,
      },
    },
  }
}

export { actionLabel, CONVERSATION }
