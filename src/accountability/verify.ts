import {
  bundleDigest, canonicalJson, canonicalRecordsText, recordsByteLength, recordsDigest, utf8ByteLength,
} from "./canonical"
import { containsForbiddenContent, deriveUnknowns, expectedSourceStatus } from "./redact"
import {
  compareAccountabilityRecords, isTimelessRecord, payloadDate, recordInRange, type TimeRange,
} from "./export"
import {
  accountabilityEnvelopeSchema, settlementStateValue, ACCOUNTABILITY_MAX_BUNDLE_BYTES, ACCOUNTABILITY_MAX_RECORD_BYTES,
  ACCOUNTABILITY_MAX_RECORDS, ACCOUNTABILITY_MAX_RANGE_MS, type AccountabilityEnvelope,
  type AccountabilityGap, type AccountabilityRecord, type AccountabilityUnknowns,
} from "./schema"

export interface VerificationError {
  code: string
  message: string
}

export interface VerificationSuccess {
  ok: true
  digest: string
  manifest: {
    schemaVersion: 1
    exportID: string
    generatedAt: string
    filters: AccountabilityEnvelope["bundle"]["filters"]
    complete: boolean
    recordCount: number
    sourceCount: number
    gaps: AccountabilityGap[]
    unknowns: AccountabilityUnknowns
  }
}

export interface VerificationFailure {
  ok: false
  digest?: string
  errors: VerificationError[]
}

export type VerificationResult = VerificationSuccess | VerificationFailure

export interface VerifyOptions {
  expected?: Partial<{
    tenantID: string
    agentID: string
    conversationKey: string
    accountingConversationID: string
  }>
  pinnedDigest?: string
  canaries?: readonly string[]
}

const SHA256 = /^[0-9a-f]{64}$/

function error(code: string, message: string): VerificationError {
  return { code, message }
}

function failure(errors: VerificationError[], digest?: string): VerificationFailure {
  return { ok: false, ...(digest ? { digest } : {}), errors }
}

function schemaErrors(value: unknown): { envelope?: AccountabilityEnvelope; errors: VerificationError[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { errors: [error("schema_invalid", "Bundle must be a JSON object")] }
  }
  const records = (value as { records?: unknown }).records
  if (Array.isArray(records) && records.length > ACCOUNTABILITY_MAX_RECORDS) {
    return { errors: [error("bounds_exceeded", "Record count exceeds the bundle limit")] }
  }
  const parsed = accountabilityEnvelopeSchema.safeParse(value)
  if (parsed.success) return { envelope: parsed.data, errors: [] }
  const errors = parsed.error.issues.slice(0, 8).map((issue) =>
    error("schema_invalid", "Invalid " + (issue.path.join(".") || "bundle") + ": " + issue.code))
  return { errors: errors.length ? errors : [error("schema_invalid", "Bundle schema is invalid")] }
}

function checkRange(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const { from, to } = envelope.bundle.filters
  if (from === null && to === null) return
  if (from === null || to === null) {
    errors.push(error("invalid_range", "Bundle time range must include both bounds or neither"))
    return
  }
  const span = new Date(to).getTime() - new Date(from).getTime()
  if (span < 0) errors.push(error("invalid_range", "Bundle time range is inverted"))
  else if (span > ACCOUNTABILITY_MAX_RANGE_MS) errors.push(error("range_too_wide", "Bundle time range exceeds the limit"))
}

function checkExpectedScope(
  envelope: AccountabilityEnvelope,
  expected: VerifyOptions["expected"],
  errors: VerificationError[],
): void {
  if (!expected) return
  const filters = envelope.bundle.filters
  for (const key of ["tenantID", "agentID", "conversationKey", "accountingConversationID"] as const) {
    const value = expected[key]
    if (value !== undefined && value !== filters[key]) errors.push(error("scope_mismatch", "Bundle " + key + " does not match the expected scope"))
  }
}

function payloadConversationID(record: AccountabilityRecord): string | null {
  if (!("conversationID" in record.payload)) return null
  return typeof record.payload.conversationID === "string" ? record.payload.conversationID : null
}

function checkRecordScope(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const filters = envelope.bundle.filters
  const settings: AccountabilityRecord[] = []
  for (const record of envelope.records) {
    const matches = record.scope.tenantID === filters.tenantID && record.scope.agentID === filters.agentID &&
      record.scope.conversationKey === filters.conversationKey &&
      record.scope.accountingConversationID === filters.accountingConversationID
    const payloadID = payloadConversationID(record)
    if (!matches || (payloadID !== null && payloadID !== filters.accountingConversationID)) {
      errors.push(error("scope_mismatch", "Record scope or embedded conversation ID does not match bundle filters"))
    } else if (record.source.store === "settings") {
      settings.push(record)
    }
  }
  checkOperatorReceiptLinks(settings, errors)
}

function retainedOperatorReceipts(settings: readonly AccountabilityRecord[]) {
  const receipts = new Map<string, string | null>()
  function index(identity: string[], receiptID: string) {
    const key = JSON.stringify(identity)
    // Multiple retained matches are ambiguous regardless of record order.
    receipts.set(key, receipts.has(key) ? null : receiptID)
  }
  for (const record of settings) {
    if (record.kind !== "usage.reconciliation") continue
    const { conversationID, reservationID, sessionID, receiptID, kind } = record.payload
    index([conversationID, reservationID], receiptID)
    if (kind === "observed_actual") {
      index([conversationID, sessionID, `operator-reconciliation:${receiptID}`], receiptID)
    }
  }
  return receipts
}

function checkOperatorReceiptLinks(settings: readonly AccountabilityRecord[], errors: VerificationError[]): void {
  const receipts = retainedOperatorReceipts(settings)
  for (const record of settings) {
    let identity: string[]
    if (record.kind === "usage.retirement") {
      identity = [record.payload.conversationID, record.payload.reservationID]
    } else if (record.kind === "usage.model_call" && record.payload.sourceKind === "operator_observed") {
      identity = [record.payload.conversationID, record.payload.sessionID, record.payload.sourceID]
    } else continue
    const expected = receipts.get(JSON.stringify(identity))
    if (typeof expected === "string" && expected !== record.payload.operatorReceiptID) {
      errors.push(error("operator_receipt_mismatch", "Operator receipt link conflicts with retained reconciliation evidence"))
      return
    }
  }
}

function embeddedTimes(record: AccountabilityRecord): string[] {
  if (record.kind === "policy.snapshot") return record.payload.updatedAt ? [record.payload.updatedAt] : []
  if (record.kind !== "usage.settlement") return []
  const times: string[] = []
  const progress = record.payload.progress
  if (progress) {
    for (const value of [progress.pausedAt, progress.lastAttemptAt, progress.nextRetryAt]) {
      if (value) times.push(value)
    }
  }
  if (record.payload.closedTurn) times.push(record.payload.closedTurn.at)
  if (record.payload.operatorReconciliation) times.push(record.payload.operatorReconciliation.createdAt)
  return times
}

function firstTime(values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    if (typeof value === "string") return value
  }
  return null
}

/** Same occurrence precedence as the exporter, so range and consistency checks cannot drift. */
function expectedOccurredAt(record: AccountabilityRecord): string | null | undefined {
  if (record.kind === "policy.snapshot") return record.payload.updatedAt
  if (record.kind === "usage.settlement") {
    const progress = record.payload.progress
    return firstTime([
      progress?.pausedAt, progress?.lastAttemptAt, progress?.nextRetryAt,
      record.payload.closedTurn?.at, record.payload.operatorReconciliation?.createdAt,
    ])
  }
  return undefined
}

function checkRecordTimes(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const range: TimeRange = { from: envelope.bundle.filters.from, to: envelope.bundle.filters.to }
  for (const record of envelope.records) {
    if (!recordInRange(record, range)) {
      errors.push(error("record_out_of_range", "Record timestamp or date is outside the bundle range"))
      continue
    }
    const embedded = embeddedTimes(record)
    const embeddedOutside = embedded.some((time) =>
      (range.from !== null && time < range.from) || (range.to !== null && time > range.to))
    if (embeddedOutside) {
      errors.push(error("record_out_of_range", "Embedded record timestamp is outside the bundle range"))
      continue
    }
    const expected = expectedOccurredAt(record)
    if (expected !== undefined) {
      if (record.occurredAt !== expected) {
        errors.push(error("record_timestamp_inconsistent", "Record occurredAt does not match the embedded source timestamp"))
      }
      continue
    }
    if (record.occurredAt === null && payloadDate(record) === null && !isTimelessRecord(record)) {
      errors.push(error("record_timestamp_missing", "Record has no source timestamp or date"))
    }
  }
}

function checkSettlement(record: Extract<AccountabilityRecord, { kind: "usage.settlement" }>, errors: VerificationError[]) {
  const { state, closedTurn, holdActive, reservationID, holdDispatched } = record.payload
  if (state !== settlementStateValue(hasRedaction(record, "settlement.reason"), closedTurn !== null, holdActive)) {
    errors.push(error("settlement_state_mismatch", "Settlement state contradicts retained evidence"))
  }
  if (holdActive !== (reservationID !== null) || holdActive !== (holdDispatched !== null)) {
    errors.push(error("settlement_hold_mismatch", "Settlement hold fields disagree"))
  }
}

function checkRecords(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const records = envelope.records
  const ids = new Set<string>()
  for (const record of records) {
    if (record.kind === "usage.settlement") checkSettlement(record, errors)
    if (ids.has(record.recordID)) errors.push(error("duplicate_record_id", "Record identifiers must be unique"))
    ids.add(record.recordID)
  }
  const sorted = [...records].sort(compareAccountabilityRecords)
  if (sorted.some((record, index) => record.recordID !== records[index]?.recordID)) {
    errors.push(error("record_order_invalid", "Records are not in canonical order"))
  }
  if (records.length !== envelope.bundle.records.count) errors.push(error("record_count_mismatch", "Record count does not match the manifest"))
  if (recordsByteLength(records) !== envelope.bundle.records.bytes) errors.push(error("record_bytes_mismatch", "Record bytes do not match the manifest"))
}

async function sourceDigestErrors(
  envelope: AccountabilityEnvelope,
  source: AccountabilityEnvelope["bundle"]["sources"][number],
  records: AccountabilityEnvelope["records"],
): Promise<VerificationError[]> {
  const errors: VerificationError[] = []
  const selected = records.filter((record) => record.source.store === source.source)
  if (selected.length !== source.recordCount) errors.push(error("source_count_mismatch", "Source record count does not match"))
  if (await recordsDigest(selected) !== source.digest) errors.push(error("source_digest_mismatch", "Source digest does not match"))
  if (source.source === "conversation" && source.scope !== envelope.bundle.filters.conversationKey) {
    errors.push(error("scope_mismatch", "Conversation source scope does not match the conversation key"))
  }
  if (source.source === "settings" && source.scope !== envelope.bundle.filters.accountingConversationID) {
    errors.push(error("scope_mismatch", "Settings source scope does not match the accounting conversation ID"))
  }
  if (source.source === "objective" && source.scope !== envelope.bundle.filters.tenantID) {
    errors.push(error("scope_mismatch", "Objective source scope does not match the tenant"))
  }
  return errors
}

async function checkDigests(envelope: AccountabilityEnvelope, errors: VerificationError[]): Promise<void> {
  const records = envelope.records
  if (await recordsDigest(records) !== envelope.bundle.records.sha256) {
    errors.push(error("records_digest_mismatch", "Records digest does not match the manifest"))
  }
  const sources = envelope.bundle.sources
  const names = new Set(sources.map((source) => source.source))
  if (names.size !== sources.length) errors.push(error("duplicate_source", "Manifest source entries must be unique"))
  const results = await Promise.all(sources.map((source) => sourceDigestErrors(envelope, source, records)))
  for (const result of results) errors.push(...result)
  if (records.some((record) => !names.has(record.source.store))) {
    errors.push(error("missing_source", "Record references a source absent from the manifest"))
  }
}

function checkRedactionPolicy(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const { redactionPolicy, filters } = envelope.bundle
  if (redactionPolicy.contentMode !== filters.contentMode) {
    errors.push(error("redaction_mode_mismatch", "Redaction policy mode does not match filters"))
  }
  const hasMetadata = redactionPolicy.classes.includes("metadata")
  if (!hasMetadata || !redactionPolicy.rules.includes("omit_secrets_and_content")) {
    errors.push(error("redaction_policy_invalid", "Redaction policy lacks required declarations"))
  }
}

function checkSourceGaps(
  source: AccountabilityEnvelope["bundle"]["sources"][number],
  gaps: AccountabilityEnvelope["bundle"]["gaps"],
  errors: VerificationError[],
): void {
  const sourceGaps = gaps.filter((gap) => gap.source === source.source)
  const expectedCodes = sourceGaps.map((gap) => gap.reasonCode)
  if (JSON.stringify(source.gapCodes) !== JSON.stringify(expectedCodes)) {
    errors.push(error("gap_codes_mismatch", "Source gap codes do not match declared gaps"))
  }
  if (source.status !== expectedSourceStatus(sourceGaps, source.recordCount)) {
    errors.push(error("source_status_invalid", "Source status does not match its declared gaps"))
  }
  if (source.status === "unavailable" && source.recordCount > 0) {
    errors.push(error("source_status_conflict", "Unavailable source claims records"))
  }
}

function checkCompleteness(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const { sources, gaps, complete } = envelope.bundle
  checkRedactionPolicy(envelope, errors)
  const expectedComplete = gaps.length === 0 && sources.every((source) => source.status === "ok")
  if (complete !== expectedComplete) errors.push(error("completeness_mismatch", "Complete flag does not match declared sources and gaps"))
  for (const gap of gaps) {
    if (!sources.some((source) => source.source === gap.source)) {
      errors.push(error("gap_source_missing", "Gap references a source absent from the manifest"))
    }
  }
  for (const source of sources) checkSourceGaps(source, gaps, errors)
}

function checkUnknowns(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const expected = deriveUnknowns(envelope.records)
  const actual = envelope.bundle.unknowns
  if (actual.unknownCostCount !== expected.unknownCostCount ||
    actual.unresolvedHoldCount !== expected.unresolvedHoldCount ||
    actual.unreconciledFlag !== expected.unreconciledFlag) {
    errors.push(error("unknowns_mismatch", "Unknown counters do not match the records"))
  }
}

function hasEvidenceGap(
  envelope: AccountabilityEnvelope,
  source: AccountabilityGap["source"],
  reasonCodes: readonly string[],
): boolean {
  return envelope.bundle.gaps.some((gap) => gap.source === source && reasonCodes.includes(gap.reasonCode))
}

function checkPolicyEvidence(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const policy = envelope.records.find((record) => record.kind === "policy.snapshot")
  const rangeFiltered = envelope.bundle.filters.from !== null && envelope.bundle.filters.to !== null
  const explicitGap = hasEvidenceGap(envelope, "settings", ["policy_snapshot_not_recorded", "settings_source_record_invalid"])
  const filteredGap = rangeFiltered && hasEvidenceGap(envelope, "settings", ["policy_snapshot_outside_range"])
  if (!policy && !explicitGap && !filteredGap) {
    errors.push(error("required_evidence_missing", "Policy snapshot is missing without an explicit source gap"))
  }
}

function checkDecisionEvidence(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const conversationSource = envelope.bundle.sources.find((source) => source.source === "conversation")
  if (!conversationSource) {
    errors.push(error("missing_source", "Decision coverage requires a conversation source"))
    return
  }
  const declared = /(?:^|;)decisionReceipts:(\d+|unknown)(?:;|$)/.exec(conversationSource.watermark)
  if (!declared) {
    errors.push(error("source_evidence_unverifiable", "Conversation source does not declare decision-receipt coverage"))
    return
  }
  if (declared[1] === "unknown") {
    if (!hasEvidenceGap(envelope, "conversation", ["permission_decisions_not_read", "permission_receipts_unavailable"])) {
      errors.push(error("source_evidence_unverifiable", "Unknown decision-receipt coverage lacks an explicit source gap"))
    }
    return
  }
  const declaredCount = Number(declared[1])
  const actualCount = envelope.records.filter((record) => record.kind === "decision.permission").length
  if (!decisionCountsConsistent(envelope, actualCount, declaredCount)) {
    errors.push(error("source_evidence_mismatch", "Decision-receipt count does not match retained records"))
  }
}

function decisionCountsConsistent(envelope: AccountabilityEnvelope, actual: number, declared: number) {
  const filtered = hasEvidenceGap(envelope, "conversation", ["permission_decisions_outside_range"])
  if (filtered) return envelope.bundle.filters.from !== null && actual < declared
  if (actual === declared) return true
  return actual < declared && hasEvidenceGap(envelope, "conversation", ["conversation_source_record_invalid"])
}

function checkRequiredEvidence(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  checkPolicyEvidence(envelope, errors)
  checkDecisionEvidence(envelope, errors)
}

function resolveField(record: AccountabilityRecord, field: string): unknown {
  let current: unknown = record
  for (const part of field.split(".")) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  return current
}

function metadataPolicyLeak(record: Extract<AccountabilityRecord, { kind: "policy.snapshot" }>): string[] {
  const leaks: string[] = []
  if (record.payload.permissions.lists !== null) leaks.push("payload.permissions.lists")
  if (record.payload.internet.hosts !== null) leaks.push("payload.internet.hosts")
  return leaks
}

function metadataReviewLeak(record: Extract<AccountabilityRecord, { kind: "evidence.review" }>): string[] {
  const checksLeak = record.payload.checks.some((check) => check.argv !== null)
  if (record.payload.pullRequest.url === null && record.payload.commentURL === null && !checksLeak) return []
  return ["payload.decision_fields"]
}

function metadataDecisionLeaks(record: AccountabilityRecord): string[] {
  if (record.kind === "policy.snapshot") return metadataPolicyLeak(record)
  if (record.kind === "evidence.check" && record.payload.argv !== null) return ["payload.argv"]
  if (record.kind === "decision.permission" && record.payload.action !== null) return ["payload.action"]
  if (record.kind === "publication.receipt" && record.payload.pullRequest.url !== null) return ["payload.pullRequest.url"]
  if (record.kind === "evidence.review") return metadataReviewLeak(record)
  return []
}

function checkRedactions(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const metadata = envelope.bundle.filters.contentMode === "metadata"
  for (const record of envelope.records) {
    const redactions = record.redactions ?? []
    if (new Set(redactions.map((entry) => entry.field)).size !== redactions.length) {
      errors.push(error("redaction_duplicate", "Redaction declarations must be unique per field"))
    }
    for (const entry of redactions) {
      const value = resolveField(record, entry.field)
      if (value !== undefined && value !== null) errors.push(error("redaction_conflict", "Declared omitted field is still present"))
    }
    if (metadata && metadataDecisionLeaks(record).length > 0) {
      errors.push(error("metadata_leak", "Metadata bundle contains a decision-class field"))
    }
  }
}

function requiredRedactionField(record: AccountabilityRecord): string | null {
  if (record.kind === "policy.snapshot") return "payload.permissions.lists"
  if (record.kind === "evidence.check" && record.payload.argv === null) return "payload.argv"
  if (record.kind === "decision.permission") return "payload.action"
  return null
}

function hasRedaction(record: AccountabilityRecord, field: string): boolean {
  return (record.redactions ?? []).some((entry) => entry.field === field)
}

function checkRequiredRedactions(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  if (envelope.bundle.filters.contentMode !== "metadata") return
  for (const record of envelope.records) {
    const field = requiredRedactionField(record)
    if (field && !hasRedaction(record, field)) {
      errors.push(error("redaction_missing", "Metadata record is missing a required redaction marker"))
    }
  }
}

function checkBounds(envelope: AccountabilityEnvelope, errors: VerificationError[]): void {
  const text = canonicalJson(envelope)
  if (utf8ByteLength(text) > ACCOUNTABILITY_MAX_BUNDLE_BYTES) errors.push(error("bounds_exceeded", "Canonical bundle exceeds the size limit"))
  if (envelope.bundle.records.bytes > ACCOUNTABILITY_MAX_RECORD_BYTES) errors.push(error("bounds_exceeded", "Records exceed the byte limit"))
  if (utf8ByteLength(canonicalRecordsText(envelope.records)) !== envelope.bundle.records.bytes) {
    errors.push(error("record_bytes_mismatch", "Record bytes do not match canonical NDJSON"))
  }
}

function checkPinned(envelope: AccountabilityEnvelope, digest: string, options: VerifyOptions, errors: VerificationError[]): void {
  if (options.pinnedDigest === undefined) return
  if (!SHA256.test(options.pinnedDigest)) {
    errors.push(error("pinned_digest_invalid", "Pinned digest must be a SHA-256 hex string"))
    return
  }
  if (options.pinnedDigest !== digest) errors.push(error("pinned_digest_mismatch", "Bundle digest does not match the pinned digest"))
}

function checkForbidden(envelope: AccountabilityEnvelope, options: VerifyOptions, errors: VerificationError[]): void {
  if (containsForbiddenContent(canonicalJson(envelope), options.canaries ?? [])) {
    errors.push(error("forbidden_content", "Bundle contains forbidden content"))
  }
}

/** Pure offline verifier. Returns typed refusals without echoing bundle content. */
export async function verifyAccountabilityBundle(value: unknown, options: VerifyOptions = {}): Promise<VerificationResult> {
  const parsed = schemaErrors(value)
  if (!parsed.envelope) return failure(parsed.errors)
  const envelope = parsed.envelope
  const errors: VerificationError[] = []
  checkBounds(envelope, errors)
  checkRange(envelope, errors)
  checkExpectedScope(envelope, options.expected, errors)
  checkRecordScope(envelope, errors)
  checkRecordTimes(envelope, errors)
  checkRecords(envelope, errors)
  await checkDigests(envelope, errors)
  checkCompleteness(envelope, errors)
  checkRequiredEvidence(envelope, errors)
  checkUnknowns(envelope, errors)
  checkRedactions(envelope, errors)
  checkRequiredRedactions(envelope, errors)
  checkForbidden(envelope, options, errors)
  const digest = await bundleDigest(envelope)
  checkPinned(envelope, digest, options, errors)
  if (errors.length) return failure(errors, digest)
  return {
    ok: true,
    digest,
    manifest: {
      schemaVersion: envelope.bundle.schemaVersion,
      exportID: envelope.bundle.exportID,
      generatedAt: envelope.bundle.generatedAt,
      filters: envelope.bundle.filters,
      complete: envelope.bundle.complete,
      recordCount: envelope.records.length,
      sourceCount: envelope.bundle.sources.length,
      gaps: envelope.bundle.gaps,
      unknowns: envelope.bundle.unknowns,
    },
  }
}
