import {
  actionLabel,
  bounded,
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
import type { ConversationState } from "../state"
import { parseWorkspaceRepositoryBinding, parseWorkspaceRepositoryImportIdentity } from "../workspace-repository"
import { parsePublicationReceipt, type PublicationReceipt } from "../workspace-publication-contract"
import { parseReviewEvidenceRecord, type ReviewEvidenceRecord } from "../workspace-review-evidence"
import { parseWorkspaceCheckIntent, type WorkspaceCheckIntent, type WorkspaceCheckLog } from "../workspace-check"
import { parseWorkspaceCheckExecution, type WorkspaceCheckExecution } from "../workspace-check-dispatch"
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

export interface RecordSourceFields {
  store: "conversation" | "settings" | "objective"
  pointer: string
  schema: string
}

export interface RecordBaseInput {
  recordID: string
  occurredAt: string | null
  recordedAt: string | null
  source: RecordSourceFields
  actor?: AccountabilityActor
  redactions?: AccountabilityRedaction[]
}

export interface RecordBaseFields {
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

export function base(ctx: ProjectionContext, input: RecordBaseInput): RecordBaseFields {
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

function textOrUnknown(value: unknown): string {
  return bounded(value) ?? "unknown"
}

export function nullableIso(value: unknown): string | null {
  return isoFromMs(value)
}

export function optionalBounded(value: unknown, max = 256): string | null {
  return bounded(value, max)
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

export function strictStringList(value: unknown, maxLength: number, maxEach: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxLength) return null
  const output: string[] = []
  for (const item of value) {
    const text = bounded(item, maxEach)
    if (!text) return null
    output.push(text)
  }
  return output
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
  if (!isRecord(link)) return null
  const objectiveID = bounded(link.objectiveID)
  if (!objectiveID) return null
  if (link.revision !== undefined && link.revision !== null && nonNegativeInt(link.revision) === null) return null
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

export function validOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean"
}

export function validOptionalTime(value: unknown): boolean {
  return value === undefined || isoFromMs(value) !== null
}

function validOptionalStrings(record: Record<string, unknown>, keys: readonly string[], max = 256): boolean {
  return keys.every((key) => record[key] === undefined || bounded(record[key], max) !== null)
}

function validTurnConfiguration(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  const validVersion = value.settingsVersion === undefined || nonNegativeInt(value.settingsVersion) !== null
  return validVersion && validOptionalStrings(value, ["fingerprint"], 200)
}

function validTurnCancellation(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  const booleans = ["requested", "observedStop", "settled", "verified"].every((key) => validOptionalBoolean(value[key]))
  return booleans && validOptionalTime(value.requestedAt) && validOptionalTime(value.observedAt)
}

function validTurnRecovery(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  return validOptionalBoolean(value.available) && validOptionalBoolean(value.restored) &&
    validOptionalStrings(value, ["fromTurnID"]) && validOptionalTime(value.verifiedAt)
}

function validTurnInspection(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  if (!bounded(value.bindingID) || isoFromMs(value.expiresAt) === null || !Array.isArray(value.uses)) return false
  return value.uses.every((use) => isRecord(use) && typeof use.requestID === "string" &&
    validOptionalTime(use.acknowledgedAt) && validOptionalTime(use.authorizedAt))
}

function validTurnBlocked(value: unknown): boolean {
  if (value === undefined) return true
  if (!isRecord(value)) return false
  return value.code === "quota_exceeded" && validOptionalBoolean(value.unknown)
}

function validTurnCore(value: Record<string, unknown>): boolean {
  const delivery = value.delivery === "queue" || value.delivery === "steer" || value.delivery === "interrupt"
  return bounded(value.id) !== null && turnState(value.state) !== null && isoFromMs(value.acceptedAt) !== null &&
    delivery && typeof value.digest === "string"
}

function validTurnOptional(value: Record<string, unknown>): boolean {
  return validOptionalStrings(value, ["sessionID", "reservationID", "admissionFailure", "failureReason"]) &&
    validOptionalStrings(value, ["requestedModel", "appliedModel"], 200) && validOptionalTime(value.startedAt) &&
    validOptionalTime(value.finishedAt) && validOptionalBoolean(value.repositoryUsageUnknown) &&
    (value.observedOutcome === undefined || observedOutcome(value.observedOutcome) !== null)
}

function validTurnNested(value: Record<string, unknown>): boolean {
  return validTurnConfiguration(value.configuration) && validTurnCancellation(value.cancellation) &&
    validTurnRecovery(value.recovery) && validTurnInspection(value.repositoryInspection) && validTurnBlocked(value.blocked)
}

function validTurn(value: unknown): value is TurnEntry {
  return isRecord(value) && validTurnCore(value) && validTurnOptional(value) && validTurnNested(value)
}

function turnPayload(turn: TurnEntry, acceptedAt: string, id: string, state: TurnStateValue) {
  return {
    turnID: id,
    state,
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
  const collected = stateTurns(state)
  let invalid = collected.invalid ? 1 : 0
  for (const [index, turn] of collected.turns.entries()) {
    if (!validTurn(turn)) {
      invalid++
      continue
    }
    const acceptedAt = isoFromMs(turn.acceptedAt) as string
    const id = bounded(turn.id) as string
    const turnStateValue = turnState(turn.state) as TurnStateValue
    records.push({
      ...base(ctx, {
        recordID: `turn.lifecycle:conversation:${id}`,
        occurredAt: acceptedAt,
        recordedAt: isoFromMs(turn.finishedAt),
        source: { store: "conversation", pointer: `state.turns.${index}`, schema: "TurnRecord" },
      }),
      kind: "turn.lifecycle",
      payload: turnPayload(turn, acceptedAt, id, turnStateValue),
    })
  }
  return { records, invalid }
}

type TurnStateValue = "queued" | "accepted" | "dispatched" | "running" | "completed" | "failed" | "cancelled" | "unknown"

function turnState(value: unknown): TurnStateValue | null {
  const values: readonly TurnStateValue[] = ["queued", "accepted", "dispatched", "running", "completed", "failed", "cancelled", "unknown"]
  return typeof value === "string" && values.includes(value as TurnStateValue) ? value as TurnStateValue : null
}

function observedOutcome(value: unknown): "completed" | "failed" | "unknown" | null {
  return value === "completed" || value === "failed" || value === "unknown" ? value : null
}

export function projectPermissionDecisions(
  ctx: ProjectionContext,
  receipts: readonly PermissionDecisionReceipt[],
): { records: AccountabilityRecord[]; invalid: number } {
  if (!Array.isArray(receipts)) return { records: [], invalid: 1 }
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
    if (!occurredAt || receipt.conversationID !== ctx.scope.accountingConversationID) {
      invalid++
      continue
    }
    const metadata = ctx.contentMode === "metadata"
    const redactions = metadata
      ? [redaction("payload.action", "decision", "mode_metadata_omits_decision_fields")] : []
    records.push({
      ...base(ctx, {
        recordID: `decision.permission:conversation:${receipt.receiptID}`,
        occurredAt,
        recordedAt: occurredAt,
        source: { store: "conversation", pointer: `permissionDecision:${receipt.receiptID}`, schema: "PermissionDecisionReceipt" },
        actor: receipt.actor,
        redactions,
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
        action: metadata ? null : receipt.action,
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
  let parsed: PublicationReceipt
  try {
    parsed = parsePublicationReceipt(raw)
  } catch {
    return { record: null, invalid: true }
  }
  const fields = publicationFields(parsed)
  if (!fields) return { record: null, invalid: true }
  const metadata = ctx.contentMode === "metadata"
  const url = bounded(parsed.pullRequest.url, 256)
  if (!url || !bounded(parsed.repository) || !bounded(parsed.branch) || !bounded(parsed.baseBranch)) {
    return { record: null, invalid: true }
  }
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
        repository: parsed.repository,
        branch: parsed.branch,
        baseBranch: parsed.baseBranch,
        commit: fields.commit,
        pullRequest: { number: parsed.pullRequest.number, draft: parsed.pullRequest.draft, url: metadata ? null : url },
        publishedAt: fields.publishedAt,
      },
    },
  }
}

function checkArgv(ctx: ProjectionContext, sources: Array<string[] | undefined>): {
  argv: string[] | null
  redactions: AccountabilityRedaction[]
} | null {
  const present = sources.find((argv): argv is string[] => Array.isArray(argv))
  if (!present) return null
  const argv = strictStringList(present, 64, 2048)
  if (!argv) return null
  if (ctx.contentMode === "decisions") return { argv, redactions: [] }
  return {
    argv: null,
    redactions: [redaction("payload.argv", "decision", "mode_metadata_omits_decision_fields")],
  }
}

function checkLogDigest(log: WorkspaceCheckLog) {
  return { sha256: log.sha256, bytes: log.bytes, capturedBytes: log.capturedBytes, truncated: log.truncated }
}

function projectionCheckExecution(execution: WorkspaceCheckExecution, queuedAt: string) {
  const receipt = execution.receipt
  return {
    status: execution.status,
    queuedAt,
    claimedAt: nullableIso(execution.attempt?.claimedAt),
    completedAt: nullableIso(execution.completedAt),
    outcome: receipt ? receipt.outcome : null,
    exitCode: receipt ? receipt.exitCode : null,
    finishedAt: receipt ? nullableIso(receipt.finishedAt) : null,
    cleanupConfirmed: receipt ? receipt.cleanupConfirmed : null,
    freshness: receipt ? { before: receipt.freshness.before, after: receipt.freshness.after } : null,
    provenance: receipt ? receipt.provenance : null,
    logs: receipt ? {
      stdout: checkLogDigest(receipt.logs.stdout), stderr: checkLogDigest(receipt.logs.stderr),
    } : null,
    cleanupReconciledAt: nullableIso(execution.cleanupReconciledAt),
  }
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
  const created = nullableIso(intent?.createdAt)
  if (created) return created
  return nullableIso(execution?.queuedAt)
}

function checkExecutionPayload(execution: WorkspaceCheckExecution | undefined, queuedAt: string | null) {
  return execution && queuedAt ? projectionCheckExecution(execution, queuedAt) : null
}

function projectableCheck(
  intent?: WorkspaceCheckIntent,
  execution?: WorkspaceCheckExecution,
): { requestID: string; queuedAt: string | null } | null {
  const requestID = checkRequestID(intent, execution)
  const queuedAt = execution ? isoFromMs(execution.queuedAt) : null
  if (!requestID) return null
  if (intent && isoFromMs(intent.createdAt) === null) return null
  if (execution && !queuedAt) return null
  return { requestID, queuedAt }
}

function parseCheckSource(source: unknown): { intent?: WorkspaceCheckIntent; execution?: WorkspaceCheckExecution } | null {
  if (!isRecord(source)) return null
  try {
    return {
      ...(source.intent !== undefined ? { intent: parseWorkspaceCheckIntent(source.intent) } : {}),
      ...(source.execution !== undefined ? { execution: parseWorkspaceCheckExecution(source.execution) } : {}),
    }
  } catch {
    return null
  }
}

export function projectCheck(
  ctx: ProjectionContext,
  source: AccountabilityCheckSource,
  index: number,
): ProjectionResult<AccountabilityRecord> {
  const parsed = parseCheckSource(source)
  if (!parsed) return { record: null, invalid: true }
  const { intent, execution } = parsed
  const projectable = projectableCheck(intent, execution)
  if (!projectable) return { record: null, invalid: true }
  const { requestID, queuedAt } = projectable
  const argvResult = checkArgv(ctx, [intent?.argv, execution?.receipt?.request.argv])
  if (!argvResult) return { record: null, invalid: true }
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
      execution: checkExecutionPayload(execution, queuedAt),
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

function reviewRedactions(record: ReviewEvidenceRecord, metadata: boolean, url: string, commentURL: string | null): AccountabilityRedaction[] {
  if (!metadata) return []
  const redactions: AccountabilityRedaction[] = [
    redaction("payload.pullRequest.url", "decision", "omit_urls_in_metadata"),
  ]
  if (commentURL) redactions.push(redaction("payload.commentURL", "decision", "omit_urls_in_metadata"))
  if (record.checks.some((check) => check.argv.length > 0)) {
    redactions.push(redaction("payload.checks.argv", "decision", "mode_metadata_omits_decision_fields"))
  }
  return redactions
}

function reviewChecks(record: ReviewEvidenceRecord, metadata: boolean) {
  return record.checks.map((check) => ({
    requestID: check.requestID,
    argv: metadata ? null : check.argv,
    status: check.status,
    outcome: check.outcome,
    exitCode: check.exitCode,
    finishedAt: nullableIso(check.finishedAt),
    provenance: check.provenance,
    cleanup: check.cleanup,
  }))
}

function parseReviewSource(record: ReviewEvidenceRecord): ReviewEvidenceRecord | null {
  try {
    return parseReviewEvidenceRecord(record)
  } catch {
    return null
  }
}

function reviewCommentURL(parsed: ReviewEvidenceRecord): { ok: boolean; value: string | null } {
  if (parsed.commentURL === null) return { ok: true, value: null }
  const value = bounded(parsed.commentURL, 256)
  return value ? { ok: true, value } : { ok: false, value: null }
}

function reviewFields(parsed: ReviewEvidenceRecord) {
  const requestID = bounded(parsed.requestID)
  const updatedAt = isoFromMs(parsed.updatedAt)
  const publishedAt = isoFromMs(parsed.publishedAt)
  const url = bounded(parsed.pullRequest.url, 256)
  const comment = reviewCommentURL(parsed)
  if (!requestID || !updatedAt || !publishedAt || !url || !comment.ok) return null
  if (!bounded(parsed.repository) || !bounded(parsed.branch) || !bounded(parsed.baseBranch)) return null
  return { requestID, updatedAt, publishedAt, url, commentURL: comment.value }
}

export function projectReviewEvidence(
  ctx: ProjectionContext,
  record: ReviewEvidenceRecord,
  index: number,
): ProjectionResult<AccountabilityRecord> {
  const parsed = parseReviewSource(record)
  if (!parsed) return { record: null, invalid: true }
  const fields = reviewFields(parsed)
  if (!fields) return { record: null, invalid: true }
  const metadata = ctx.contentMode === "metadata"
  return {
    invalid: false,
    record: {
      ...base(ctx, {
        recordID: `evidence.review:conversation:${fields.requestID}:${parsed.commit}`,
        occurredAt: fields.updatedAt,
        recordedAt: fields.updatedAt,
        source: { store: "conversation", pointer: `reviewEvidence.${index}`, schema: "ReviewEvidenceRecord" },
        redactions: reviewRedactions(parsed, metadata, fields.url, fields.commentURL),
      }),
      kind: "evidence.review",
      payload: {
        requestID: fields.requestID,
        repository: parsed.repository,
        branch: parsed.branch,
        baseBranch: parsed.baseBranch,
        base: parsed.base,
        commit: parsed.commit,
        tree: parsed.tree,
        pullRequest: { number: parsed.pullRequest.number, draft: parsed.pullRequest.draft, url: metadata ? null : fields.url },
        publishedAt: fields.publishedAt,
        checksState: parsed.checksState,
        checks: reviewChecks(parsed, metadata),
        delivery: parsed.delivery,
        commentID: parsed.commentID,
        commentURL: metadata ? null : fields.commentURL,
        attempts: nonNegativeInt(parsed.attempts),
        updatedAt: fields.updatedAt,
      },
    },
  }
}

export { actionLabel }
