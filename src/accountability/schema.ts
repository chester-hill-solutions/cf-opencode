import { z } from "zod"
import { hasControl } from "./canonical"
import { validCalendarDate as validDate } from "../calendar-date"

export { validDate }

/** Versioned, strict read-model contract for one conversation-scoped accountability bundle. */

export const ACCOUNTABILITY_SCHEMA_VERSION = 1 as const
export const ACCOUNTABILITY_GENERATOR = { name: "aboiteau-accountability", version: "1" } as const
export const ACCOUNTABILITY_MAX_RECORDS = 1000
export const ACCOUNTABILITY_MAX_RECORD_BYTES = 1_048_576
export const ACCOUNTABILITY_MAX_BUNDLE_BYTES = 2_097_152
export const ACCOUNTABILITY_MAX_RANGE_MS = 366 * 24 * 60 * 60 * 1000

export type AccountabilityContentMode = "metadata" | "decisions"

export const ACCOUNTABILITY_REDACTION_RULES = [
  "mode_metadata_omits_decision_fields",
  "omit_secrets_and_content",
  "omit_raw_logs",
  "omit_urls_in_metadata",
  "omit_freeform_reason",
  "omit_reference_text",
  "redact_unrecorded_fields",
] as const
const redactionRuleSchema = z.enum(ACCOUNTABILITY_REDACTION_RULES)

const boundedId = z.string().min(1).max(256).refine((value) => !hasControl(value), "must not contain control characters")
const pointer = z.string().min(1).max(512).regex(/^[A-Za-z0-9_.:-]+$/)
const recordID = z.string().min(3).max(512).regex(/^[A-Za-z0-9_.:-]+$/)
const sha256 = z.string().regex(/^[0-9a-f]{64}$/)
const commitOID = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
const isoTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  .refine((value) => validIsoTimestamp(value), "must be a canonical UTC timestamp")
const usageDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => validDate(value), "must be a UTC date")
const finiteNonnegative = z.number().refine((value) => Number.isFinite(value) && value >= 0, "must be finite and nonnegative")
const nonNegativeInt = z.int().nonnegative()
const positiveInt = z.int().positive()

export function validIsoTimestamp(value: string): boolean {
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value
}

export const accountabilityScopeSchema = z.strictObject({
  tenantID: boundedId,
  agentID: boundedId,
  conversationKey: boundedId,
  accountingConversationID: boundedId,
})

export const accountabilityFiltersSchema = z.strictObject({
  tenantID: boundedId,
  agentID: boundedId,
  conversationKey: boundedId,
  accountingConversationID: boundedId,
  from: isoTime.nullable(),
  to: isoTime.nullable(),
  contentMode: z.enum(["metadata", "decisions"]),
})

export const accountabilityRedactionPolicySchema = z.strictObject({
  version: z.literal("1"),
  contentMode: z.enum(["metadata", "decisions"]),
  classes: z.array(z.enum(["metadata", "decision"])).min(1).max(2),
  rules: z.array(redactionRuleSchema).min(1).max(16),
})

const sourceName = z.enum(["conversation", "settings", "objective"])

export const accountabilitySourceSchema = z.strictObject({
  source: sourceName,
  scope: boundedId,
  readAt: isoTime,
  watermark: z.string().min(1).max(512),
  recordCount: nonNegativeInt,
  digest: sha256,
  status: z.enum(["ok", "partial", "unavailable"]),
  retention: z.string().min(1).max(512),
  gapCodes: z.array(boundedId).max(32),
})

export const accountabilityGapSchema = z.strictObject({
  source: sourceName,
  kind: z.enum(["source_unavailable", "invalid_source_record", "truncated", "not_recorded"]),
  reasonCode: boundedId,
  from: isoTime.nullable(),
  to: isoTime.nullable(),
})

export type AccountabilityGap = z.infer<typeof accountabilityGapSchema>

export const accountabilityUnknownsSchema = z.strictObject({
  unknownCostCount: nonNegativeInt,
  unresolvedHoldCount: nonNegativeInt,
  unreconciledFlag: z.boolean(),
})

export const accountabilityManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  exportID: z.string().uuid(),
  generatedAt: isoTime,
  generator: z.strictObject({ name: z.literal("aboiteau-accountability"), version: z.literal("1") }),
  filters: accountabilityFiltersSchema,
  redactionPolicy: accountabilityRedactionPolicySchema,
  sources: z.array(accountabilitySourceSchema).min(1).max(16),
  records: z.strictObject({ count: nonNegativeInt, bytes: nonNegativeInt, sha256 }),
  complete: z.boolean(),
  gaps: z.array(accountabilityGapSchema).max(64),
  unknowns: accountabilityUnknownsSchema,
})

const actorSchema = z.strictObject({
  kind: z.enum(["human", "slack_user", "api_key", "operator", "session", "agent", "automation", "service", "unknown"]),
  id: boundedId.nullable(),
})

const redactionEntrySchema = z.strictObject({
  field: pointer,
  class: z.enum(["metadata", "decision", "secret", "content"]),
  rule: redactionRuleSchema,
  omitted: z.literal(true),
})

const recordScopeSchema = z.strictObject({
  tenantID: boundedId,
  agentID: boundedId,
  conversationKey: boundedId,
  accountingConversationID: boundedId,
})

const recordSourceSchema = z.strictObject({
  store: sourceName,
  pointer,
  schema: z.string().min(1).max(160),
})

const recordBase = {
  schemaVersion: z.literal(1),
  recordID,
  occurredAt: isoTime.nullable(),
  recordedAt: isoTime.nullable(),
  source: recordSourceSchema,
  scope: recordScopeSchema,
  actor: actorSchema,
  redactions: z.array(redactionEntrySchema).max(24).optional(),
}

const nullableBounded = boundedId.nullable()
const actionLabelSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/).nullable()
const nullableTime = isoTime.nullable()
const nullableSha = sha256.nullable()
const nullableNonNegative = finiteNonnegative.nullable()

const policySnapshotRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("policy.snapshot"),
  payload: z.strictObject({
    settingsVersion: nonNegativeInt.nullable(),
    updatedAt: isoTime.nullable(),
    policyDigest: sha256,
    model: boundedId,
    dailyBudgetUSD: finiteNonnegative,
    maxContainers: positiveInt,
    pollSeconds: positiveInt,
    streaming: z.boolean(),
    permissions: z.strictObject({
      counts: z.strictObject({ allow: nonNegativeInt, ask: nonNegativeInt, deny: nonNegativeInt }),
      lists: z.strictObject({
        allow: z.array(z.string().max(200)).max(200),
        ask: z.array(z.string().max(200)).max(200),
        deny: z.array(z.string().max(200)).max(200),
      }).nullable(),
    }),
    internet: z.strictObject({
      mode: z.enum(["on", "off", "filtered"]).nullable(),
      hostCount: nonNegativeInt,
      hosts: z.array(z.string().max(200)).max(32).nullable(),
    }),
  }),
})

const repositoryBindingRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("repository.binding"),
  payload: z.strictObject({
    bindingID: boundedId,
    repository: boundedId,
    baseBranch: boundedId,
    workingBranch: boundedId,
    status: z.enum(["pending", "bound"]),
    baseCommit: commitOID.nullable(),
    imported: z.strictObject({
      revisionID: boundedId, commit: commitOID, tree: commitOID, snapshotSHA256: sha256,
    }).nullable(),
  }),
})

const objectiveLinkRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("objective.link"),
  payload: z.strictObject({
    objectiveID: boundedId,
    revision: positiveInt.nullable(),
    verdict: z.enum(["accepted", "rejected", "pending", "unknown"]).nullable(),
  }),
})

const turnRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("turn.lifecycle"),
  payload: z.strictObject({
    turnID: boundedId,
    state: z.enum(["queued", "accepted", "dispatched", "running", "completed", "failed", "cancelled", "unknown"]),
    sessionID: nullableBounded,
    delivery: z.enum(["queue", "steer", "interrupt"]),
    acceptedAt: isoTime,
    startedAt: nullableTime,
    finishedAt: nullableTime,
    model: z.strictObject({ requested: nullableBounded, applied: nullableBounded }),
    configuration: z.strictObject({ settingsVersion: nonNegativeInt.nullable(), fingerprint: nullableBounded }),
    reservationID: nullableBounded,
    admissionFailure: nullableBounded,
    failureReason: nullableBounded,
    observedOutcome: z.enum(["completed", "failed", "unknown"]).nullable(),
    cancellation: z.strictObject({
      requested: z.boolean(), observedStop: z.boolean(), settled: z.boolean(), verified: z.boolean(),
      requestedAt: nullableTime, observedAt: nullableTime,
    }),
    recovery: z.strictObject({
      available: z.boolean(), fromTurnID: nullableBounded, verifiedAt: nullableTime, restored: z.boolean(),
    }),
    repositoryInspection: z.strictObject({
      bindingID: boundedId,
      expiresAt: isoTime,
      authorizedReads: nonNegativeInt,
      acknowledgedReads: nonNegativeInt,
    }).nullable(),
    blocked: z.strictObject({ code: boundedId, unknown: z.boolean() }).nullable(),
    repositoryUsageUnknown: z.boolean(),
  }),
})

/** Declaration precedence shared by the projection and its offline consistency check. */
export function settlementStateValue(paused: boolean, closed: boolean, held: boolean) {
  if (paused) return "paused"
  if (closed) return "closed"
  return held ? "hold" : "reconciled"
}

const settlementRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.settlement"),
  payload: z.strictObject({
    state: z.enum(["paused", "closed", "hold", "reconciled"]),
    turnID: nullableBounded,
    sessionID: nullableBounded,
    holdActive: z.boolean(),
    reservationID: nullableBounded,
    holdDispatched: z.boolean().nullable(),
    progress: z.strictObject({
      pausedAt: nullableTime, lastAttemptAt: nullableTime, attempts: nonNegativeInt.nullable(), nextRetryAt: nullableTime, exhausted: z.boolean(),
    }).nullable(),
    closedTurn: z.strictObject({
      at: isoTime, reason: z.enum(["session_missing", "settlement_expired", "quota_stopped"]), sessionID: nullableBounded,
    }).nullable(),
    operatorReconciliation: z.strictObject({
      receiptID: boundedId, reservationID: boundedId,
      kind: z.enum(["observed_actual", "acknowledged_unknown"]),
      createdAt: isoTime, usageDate: usageDate.nullable(), actualCostUSD: nullableNonNegative,
    }).nullable(),
    repositoryUsageUnknown: z.boolean(),
  }),
})

const permissionDecisionRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("decision.permission"),
  payload: z.strictObject({
    receiptID: boundedId,
    requestID: boundedId,
    turnID: nullableBounded,
    sessionID: nullableBounded,
    decision: z.enum(["allow_once", "allow_always", "deny", "allow_repository_inspection", "use_repository_tools", "approval_required", "unknown"]),
    outcome: z.enum(["sent", "blocked", "unknown", "failed"]),
    reasonCode: boundedId,
    action: actionLabelSchema,
    route: z.enum(["slack", "http", "mcp", "browser", "api", "unknown"]),
    policyRevision: z.strictObject({ settingsVersion: nonNegativeInt.nullable(), policyDigest: nullableSha }),
  }),
})

const usageModelCallRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.model_call"),
  payload: z.strictObject({
    conversationID: boundedId,
    sourceID: boundedId,
    sessionID: boundedId,
    date: usageDate,
    costUSD: nullableNonNegative,
    input: nullableNonNegative,
    output: nullableNonNegative,
    sourceKind: z.enum(["native", "operator_observed", "unknown"]),
    assistantMessageID: nullableBounded,
    operatorReceiptID: nullableBounded,
    cutoverID: nullableBounded,
    seq: nonNegativeInt.nullable(),
    updatedAt: nullableTime,
  }),
})

const usageAggregateRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.aggregate"),
  payload: z.strictObject({
    conversationID: boundedId,
    date: usageDate,
    costUSD: nullableNonNegative,
    input: nullableNonNegative,
    output: nullableNonNegative,
    sourced: z.boolean(),
    legacyOpening: z.strictObject({ costUSD: finiteNonnegative, input: finiteNonnegative, output: finiteNonnegative }).nullable(),
    cutoverID: nullableBounded,
    updatedAt: nullableTime,
  }),
})

const usageHoldRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.hold"),
  payload: z.strictObject({
    conversationID: boundedId,
    reservationID: boundedId,
    date: usageDate,
    costUSD: finiteNonnegative,
    state: z.literal("held"),
  }),
})

const usageRetirementRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.retirement"),
  payload: z.strictObject({
    conversationID: boundedId,
    reservationID: boundedId,
    date: usageDate.nullable(),
    reason: z.enum(["released", "cancelled_before_dispatch"]),
    retiredAt: isoTime,
    released: z.boolean(),
    operatorReceiptID: nullableBounded,
  }),
})

const usageCutoverRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.cutover"),
  payload: z.strictObject({
    conversationID: boundedId,
    cutoverID: boundedId,
    sessionID: boundedId,
    throughSeq: nonNegativeInt,
    expectedSnapshotID: boundedId,
    openingBalances: z.array(z.strictObject({
      date: usageDate, costUSD: finiteNonnegative, input: finiteNonnegative, output: finiteNonnegative,
    })).max(64),
    createdAt: isoTime,
    historicalUsageUnreconciled: z.literal(true),
  }),
})

const usageReconciliationRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("usage.reconciliation"),
  payload: z.strictObject({
    conversationID: boundedId,
    receiptID: boundedId,
    sessionID: boundedId,
    reservationID: boundedId,
    originDate: usageDate,
    usageDate: usageDate.nullable(),
    kind: z.enum(["observed_actual", "acknowledged_unknown"]),
    actualCostUSD: nullableNonNegative,
    input: nullableNonNegative,
    output: nullableNonNegative,
    assistantMessageID: nullableBounded,
    evidenceSHA256: sha256,
    createdAt: isoTime,
  }),
})

const checkLogDigest = z.strictObject({
  sha256, bytes: nonNegativeInt, capturedBytes: nonNegativeInt, truncated: z.boolean(),
}).nullable()

const checkExecution = z.strictObject({
  status: z.enum(["queued", "claimed", "completed"]),
  queuedAt: isoTime,
  claimedAt: nullableTime,
  completedAt: nullableTime,
  outcome: z.enum(["passed", "failed", "timeout", "oom", "collector_error", "not_run", "cleanup_unknown"]).nullable(),
  exitCode: z.int().nullable(),
  finishedAt: nullableTime,
  cleanupConfirmed: z.boolean().nullable(),
  freshness: z.strictObject({ before: z.enum(["matched", "stale", "unknown"]), after: z.enum(["matched", "stale", "unknown"]) }).nullable(),
  provenance: nullableBounded,
  logs: z.strictObject({ stdout: checkLogDigest, stderr: checkLogDigest }).nullable(),
  cleanupReconciledAt: nullableTime,
})

const checkRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("evidence.check"),
  payload: z.strictObject({
    requestID: boundedId,
    status: z.enum(["requested", "exported", "queued", "claimed", "completed"]),
    createdAt: nullableTime,
    commit: commitOID.nullable(),
    tree: commitOID.nullable(),
    sourceSHA256: nullableSha,
    bindingID: boundedId.nullable(),
    imageID: nullableBounded,
    timeoutMs: nonNegativeInt.nullable(),
    argv: z.array(z.string().max(2048)).max(64).nullable(),
    execution: checkExecution.nullable(),
  }),
})

const publicationRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("publication.receipt"),
  payload: z.strictObject({
    requestID: boundedId,
    repository: boundedId,
    branch: boundedId,
    baseBranch: boundedId,
    commit: commitOID,
    pullRequest: z.strictObject({ number: positiveInt, draft: z.boolean(), url: nullableBounded }),
    publishedAt: isoTime,
  }),
})

const reviewEvidenceRecord = z.strictObject({
  ...recordBase,
  kind: z.literal("evidence.review"),
  payload: z.strictObject({
    requestID: boundedId,
    repository: boundedId,
    branch: boundedId,
    baseBranch: boundedId,
    base: commitOID,
    commit: commitOID,
    tree: commitOID,
    pullRequest: z.strictObject({ number: positiveInt, draft: z.boolean(), url: nullableBounded }),
    publishedAt: isoTime,
    checksState: z.enum(["available", "unavailable"]),
    checks: z.array(z.strictObject({
      requestID: boundedId,
      argv: z.array(z.string().max(2048)).max(64).nullable(),
      status: z.enum(["requested", "exported", "queued", "claimed", "completed"]),
      outcome: z.enum(["passed", "failed", "timeout", "oom", "collector_error", "not_run", "cleanup_unknown"]).nullable(),
      exitCode: z.int().nullable(),
      finishedAt: nullableTime,
      provenance: nullableBounded,
      cleanup: z.enum(["confirmed", "reconciled", "unconfirmed"]).nullable(),
    })).max(64),
    delivery: z.enum(["pending", "delivered", "failed"]),
    commentID: z.int().positive().nullable(),
    commentURL: nullableBounded,
    attempts: nonNegativeInt.nullable(),
    updatedAt: isoTime,
  }),
})

export const accountabilityRecordSchema = z.discriminatedUnion("kind", [
  policySnapshotRecord, repositoryBindingRecord, objectiveLinkRecord, turnRecord, settlementRecord,
  permissionDecisionRecord, usageModelCallRecord, usageAggregateRecord, usageHoldRecord,
  usageRetirementRecord, usageCutoverRecord, usageReconciliationRecord, checkRecord,
  publicationRecord, reviewEvidenceRecord,
])

export type AccountabilityRecord = z.infer<typeof accountabilityRecordSchema>
export type AccountabilityRecordKind = AccountabilityRecord["kind"]
export type AccountabilityActor = z.infer<typeof actorSchema>

export const accountabilityEnvelopeSchema = z.strictObject({
  bundle: accountabilityManifestSchema,
  records: z.array(accountabilityRecordSchema).max(ACCOUNTABILITY_MAX_RECORDS),
})

export type AccountabilityUnknowns = z.infer<typeof accountabilityUnknownsSchema>
export type AccountabilityEnvelope = z.infer<typeof accountabilityEnvelopeSchema>
export type AccountabilityManifest = z.infer<typeof accountabilityManifestSchema>
export type AccountabilitySource = z.infer<typeof accountabilitySourceSchema>
