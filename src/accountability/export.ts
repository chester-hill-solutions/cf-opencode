import { bundleDigest, canonicalJson, compareCodeUnits, recordsByteLength, recordsDigest, utf8ByteLength } from "./canonical"
import { AccountabilityExportError } from "./errors"
import { isComplete, deriveUnknowns, expectedSourceStatus, isoFromMs } from "./redact"
import { permissionDecisionReceiptSchema } from "./permission-receipts"
import {
  projectCheck, projectObjectiveLinks, projectPermissionDecisions, projectPublication,
  projectRepositoryBinding, projectReviewEvidence, projectTurns,
  type ProjectionContext, type ProjectionResult,
} from "./project"
import { projectSettlement } from "./project-settlement"
import { projectPolicy } from "./project-policy"
import { projectSettings } from "./project-settings"
import {
  accountabilityEnvelopeSchema, accountabilityFiltersSchema, accountabilityRecordSchema, accountabilitySourceSchema,
  ACCOUNTABILITY_GENERATOR, ACCOUNTABILITY_MAX_BUNDLE_BYTES, ACCOUNTABILITY_MAX_RECORD_BYTES,
  ACCOUNTABILITY_MAX_RECORDS, ACCOUNTABILITY_MAX_RANGE_MS, ACCOUNTABILITY_REDACTION_RULES, validIsoTimestamp,
  type AccountabilityContentMode, type AccountabilityEnvelope, type AccountabilityGap,
  type AccountabilityManifest, type AccountabilityRecord, type AccountabilitySource,
} from "./schema"
import type { AccountabilityExportInput } from "./sources"

const SOURCE_RETENTION = {
  conversation: "turns:50/72h; events:200; checks:10; publication:8; decision_receipts:64/30d",
  settings: "usage:30d; usage_sources:30d; holds_retirements_cutover:retained_until_reconciled",
  objective: "objective_links:caller_supplied_summary_only",
} as const

export interface TimeRange {
  from: string | null
  to: string | null
}

function normalizeBound(value: string | null | undefined): string | null {
  if (value === undefined || value === null) return null
  if (!validIsoTimestamp(value)) throw new AccountabilityExportError("invalid_time_range")
  return value
}

function parseRange(input: Pick<AccountabilityExportInput["scope"], "from" | "to">): TimeRange {
  const from = normalizeBound(input.from)
  const to = normalizeBound(input.to)
  if ((from === null) !== (to === null)) throw new AccountabilityExportError("invalid_time_range")
  if (from && to) {
    const span = new Date(to).getTime() - new Date(from).getTime()
    if (span < 0) throw new AccountabilityExportError("invalid_time_range")
    if (span > ACCOUNTABILITY_MAX_RANGE_MS) throw new AccountabilityExportError("range_too_wide")
  }
  return { from, to }
}

function validateScope(input: AccountabilityExportInput): {
  scope: ProjectionContext["scope"]
  filters: AccountabilityEnvelope["bundle"]["filters"]
  contentMode: AccountabilityContentMode
} {
  const scope = {
    tenantID: input.scope.tenantID,
    agentID: input.scope.agentID,
    conversationKey: input.scope.conversationKey,
    accountingConversationID: input.scope.accountingConversationID,
  }
  const range = parseRange(input.scope)
  const parsed = accountabilityFiltersSchema.safeParse({
    ...scope, from: range.from, to: range.to, contentMode: input.scope.contentMode,
  })
  if (!parsed.success) throw new AccountabilityExportError("invalid_scope")
  return { scope, filters: parsed.data, contentMode: parsed.data.contentMode }
}

function generatedTime(input: AccountabilityExportInput): { generatedAt: string; now: number } {
  const now = typeof input.now === "number" && Number.isFinite(input.now) && input.now >= 0 ? input.now : Date.now()
  const generatedAt = input.generatedAt ?? new Date(now).toISOString()
  if (!validIsoTimestamp(generatedAt)) throw new AccountabilityExportError("invalid_time_range")
  return { generatedAt, now }
}

const EXPORT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function exportIDFor(input: AccountabilityExportInput): string {
  if (input.exportID === undefined) return crypto.randomUUID()
  if (!EXPORT_ID.test(input.exportID)) throw new AccountabilityExportError("invalid_scope")
  return input.exportID.toLowerCase()
}

function sourceRank(source: AccountabilityRecord["source"]["store"]): number {
  return source === "conversation" ? 0 : source === "settings" ? 1 : 2
}

export function compareAccountabilityRecords(left: AccountabilityRecord, right: AccountabilityRecord): number {
  if (left.occurredAt !== null && right.occurredAt === null) return -1
  if (left.occurredAt === null && right.occurredAt !== null) return 1
  if (left.occurredAt !== null && right.occurredAt !== null && left.occurredAt !== right.occurredAt) {
    return left.occurredAt < right.occurredAt ? -1 : 1
  }
  const rank = sourceRank(left.source.store) - sourceRank(right.source.store)
  return rank !== 0 ? rank : compareCodeUnits(left.recordID, right.recordID)
}

const TIMELESS_RECORD_KINDS = new Set<AccountabilityRecord["kind"]>([
  "policy.snapshot", "repository.binding", "objective.link", "usage.settlement",
])

export function payloadDate(record: AccountabilityRecord): string | null {
  if (!("date" in record.payload)) return null
  const date = record.payload.date
  return typeof date === "string" ? date : null
}

function withinBounds(value: string, from: string | null, to: string | null): boolean {
  if (from !== null && value < from) return false
  if (to !== null && value > to) return false
  return true
}

export function isTimelessRecord(record: AccountabilityRecord): boolean {
  return record.occurredAt === null && payloadDate(record) === null && TIMELESS_RECORD_KINDS.has(record.kind)
}

export function recordInRange(record: AccountabilityRecord, range: TimeRange): boolean {
  if (range.from === null && range.to === null) return true
  if (record.occurredAt !== null) return withinBounds(record.occurredAt, range.from, range.to)
  const date = payloadDate(record)
  if (date !== null) return withinBounds(date, range.from?.slice(0, 10) ?? null, range.to?.slice(0, 10) ?? null)
  return TIMELESS_RECORD_KINDS.has(record.kind)
}

function pushGapList(input: {
  gaps: AccountabilityGap[]
  source: AccountabilityGap["source"]
  kind: AccountabilityGap["kind"]
  reasonCodes: readonly string[]
  range: TimeRange
}): void {
  for (const reasonCode of input.reasonCodes) {
    input.gaps.push({ source: input.source, kind: input.kind, reasonCode, from: input.range.from, to: input.range.to })
  }
}

function missingSettings(input: AccountabilityExportInput, range: TimeRange): AccountabilityGap[] {
  const gaps: AccountabilityGap[] = []
  for (const name of ["usageRows", "usageSources", "retirements", "reconciliations"] as const) {
    if (input.settings[name] === undefined) {
      gaps.push({ source: "settings", kind: "not_recorded", reasonCode: `settings_${name}_not_read`,
        from: range.from, to: range.to })
    }
  }
  return gaps
}

const expiredDecisionTime = permissionDecisionReceiptSchema.pick({ conversationID: true, decidedAt: true })

function observedExpiry(input: AccountabilityExportInput, range: TimeRange) {
  if (range.from === null || range.to === null) return { matched: false, invalid: false }
  const times = snapshotCollection(input.conversation.expiredDecisionTimes)
  let invalid = times.invalid
  let matched = false
  for (const time of times.items) {
    const parsed = expiredDecisionTime.safeParse(time)
    const at = parsed.success && isoFromMs(parsed.data.decidedAt)
    if (!parsed.success || !at) invalid = true
    else if (parsed.data.conversationID === input.scope.accountingConversationID && withinBounds(at, range.from, range.to)) {
      matched = true
    }
  }
  return { matched, invalid }
}

function buildGaps(
  input: AccountabilityExportInput,
  range: TimeRange,
  counts: InvalidCounts,
  records: readonly AccountabilityRecord[],
): AccountabilityGap[] {
  const gaps = missingSettings(input, range)
  gaps.push(...missingConversationEvidence(input, range))
  gaps.push(...filteredEvidence(records, range))
  const expiry = observedExpiry(input, range)
  if (expiry.matched) {
    gaps.push({ source: "conversation", kind: "not_recorded", reasonCode: "permission_receipts_expired", ...range })
  }
  const conversationUnavailable = Array.isArray(input.conversation.unavailable) ? input.conversation.unavailable : []
  const settingsUnavailable = Array.isArray(input.settings.unavailable) ? input.settings.unavailable : []
  const conversationTruncated = Array.isArray(input.conversation.truncated) ? input.conversation.truncated : []
  const settingsTruncated = Array.isArray(input.settings.truncated) ? input.settings.truncated : []
  for (const entry of conversationUnavailable) {
    gaps.push({ source: entry.source, kind: "source_unavailable", reasonCode: entry.reasonCode, from: range.from, to: range.to })
  }
  pushGapList({ gaps, source: "settings", kind: "source_unavailable", reasonCodes: settingsUnavailable.map((entry) => entry.reasonCode), range })
  pushGapList({ gaps, source: "conversation", kind: "truncated", reasonCodes: conversationTruncated, range })
  pushGapList({ gaps, source: "settings", kind: "truncated", reasonCodes: settingsTruncated, range })
  gaps.push(...invalidSourceGaps(counts, expiry.invalid, range))
  if (gaps.length > 64) throw new AccountabilityExportError("bounds_exceeded")
  return gaps
}

function invalidSourceGaps(counts: InvalidCounts, invalidExpiry: boolean, range: TimeRange): AccountabilityGap[] {
  const gaps: AccountabilityGap[] = []
  if (counts.conversation > 0 || invalidExpiry) {
    gaps.push({ source: "conversation", kind: "invalid_source_record", reasonCode: "conversation_source_record_invalid", from: range.from, to: range.to })
  }
  if (counts.settings > 0) {
    gaps.push({ source: "settings", kind: "invalid_source_record", reasonCode: "settings_source_record_invalid", from: range.from, to: range.to })
  }
  if (counts.objective > 0) {
    gaps.push({ source: "objective", kind: "invalid_source_record", reasonCode: "objective_source_record_invalid", from: range.from, to: range.to })
  }
  return gaps
}

const CONVERSATION_COLLECTIONS = [
  ["decisionReceipts", "permission_decisions_not_read"],
  ["checks", "conversation_checks_not_read"],
  ["publications", "conversation_publications_not_read"],
  ["reviewEvidence", "conversation_reviewEvidence_not_read"],
] as const

function missingConversationEvidence(input: AccountabilityExportInput, range: TimeRange): AccountabilityGap[] {
  const gaps: AccountabilityGap[] = []
  for (const [name, reasonCode] of CONVERSATION_COLLECTIONS) {
    if (input.conversation[name] === undefined) {
      gaps.push({ source: "conversation", kind: "not_recorded", reasonCode, ...range })
    }
  }
  return gaps
}

function filteredEvidence(records: readonly AccountabilityRecord[], range: TimeRange): AccountabilityGap[] {
  const gaps: AccountabilityGap[] = []
  for (const [kind, source, reasonCode] of [
    ["policy.snapshot", "settings", "policy_snapshot_outside_range"],
    ["decision.permission", "conversation", "permission_decisions_outside_range"],
  ] as const) {
    if (records.some(record => record.kind === kind && !recordInRange(record, range))) {
      gaps.push({ source, kind: "not_recorded", reasonCode, ...range })
    }
  }
  return gaps
}

interface InvalidCounts {
  conversation: number
  settings: number
  objective: number
}

function collectProjected(
  records: AccountabilityRecord[],
  results: Array<{
    record: AccountabilityRecord | null; invalid: boolean
  }>,
): number {
  let invalid = 0
  for (const result of results) {
    if (result.record) records.push(result.record)
    if (result.invalid) invalid++
  }
  return invalid
}

function safely(task: () => ProjectionResult<AccountabilityRecord>): ProjectionResult<AccountabilityRecord> {
  try {
    return task()
  } catch {
    return { record: null, invalid: true }
  }
}

async function collectPolicyRecords(
  input: AccountabilityExportInput,
  ctx: ProjectionContext,
  records: AccountabilityRecord[],
): Promise<number> {
  const policy = input.settings.policy
  if (!policy) throw new AccountabilityExportError("missing_part")
  try {
    const projected = await projectPolicy(ctx, policy)
    if (projected.record) records.push(projected.record)
    return projected.invalid ? 1 : 0
  } catch {
    return 1
  }
}

function snapshotCollection<T>(value: T[] | undefined): { items: T[]; invalid: boolean } {
  if (value === undefined) return { items: [], invalid: false }
  return Array.isArray(value) ? { items: value, invalid: false } : { items: [], invalid: true }
}

function collectConversationRecords(
  input: AccountabilityExportInput,
  ctx: ProjectionContext,
  records: AccountabilityRecord[],
): number {
  const conversation = input.conversation
  const state = conversation.state
  const binding = safely(() => projectRepositoryBinding(ctx, state))
  const settlement = safely(() => projectSettlement(ctx, state))
  const turns = projectTurns(ctx, state)
  const receiptInput = snapshotCollection(conversation.decisionReceipts)
  const checkInput = snapshotCollection(conversation.checks)
  const publicationInput = snapshotCollection(conversation.publications)
  const reviewInput = snapshotCollection(conversation.reviewEvidence)
  const receipts = projectPermissionDecisions(ctx, receiptInput.items)
  const checks = checkInput.items.map((check, index) => safely(() => projectCheck(ctx, check, index)))
  const publications = publicationInput.items.map((item, index) => safely(() => projectPublication(ctx, item, index)))
  const reviews = reviewInput.items.map((item, index) => safely(() => projectReviewEvidence(ctx, item, index)))
  records.push(...turns.records, ...receipts.records)
  let invalid = turns.invalid + receipts.invalid +
    Number(receiptInput.invalid) + Number(checkInput.invalid) +
    Number(publicationInput.invalid) + Number(reviewInput.invalid)
  invalid += collectProjected(records, [binding, settlement])
  invalid += collectProjected(records, checks)
  invalid += collectProjected(records, publications)
  invalid += collectProjected(records, reviews)
  return invalid
}

function candidateSource(candidate: unknown): keyof InvalidCounts {
  if (!candidate || typeof candidate !== "object") return "conversation"
  const source = (candidate as { source?: { store?: unknown } }).source?.store
  return source === "settings" || source === "objective" ? source : "conversation"
}

function validateCandidates(candidates: readonly AccountabilityRecord[], invalid: InvalidCounts): AccountabilityRecord[] {
  const seen = new Set<string>()
  const records: AccountabilityRecord[] = []
  for (const candidate of candidates) {
    const parsed = accountabilityRecordSchema.safeParse(candidate)
    if (!parsed.success) {
      invalid[candidateSource(candidate)]++
      continue
    }
    if (seen.has(parsed.data.recordID)) {
      invalid[parsed.data.source.store]++
      continue
    }
    seen.add(parsed.data.recordID)
    records.push(parsed.data)
  }
  return records
}

async function collectRecords(input: AccountabilityExportInput, ctx: ProjectionContext): Promise<{
  records: AccountabilityRecord[]
  invalid: InvalidCounts
}> {
  const candidates: AccountabilityRecord[] = []
  const invalid: InvalidCounts = {
    conversation: input.conversation.invalidRecords ?? 0,
    settings: input.settings.invalidRecords ?? 0,
    objective: 0,
  }
  invalid.settings += await collectPolicyRecords(input, ctx, candidates)
  invalid.conversation += collectConversationRecords(input, ctx, candidates)
  if (input.conversation.objectiveLinks !== undefined) {
    if (Array.isArray(input.conversation.objectiveLinks)) {
      const links = projectObjectiveLinks(ctx, input.conversation.objectiveLinks)
      candidates.push(...links.records)
      invalid.objective += links.invalid
    } else {
      invalid.objective += 1
    }
  }
  try {
    const settings = projectSettings(ctx, input.settings)
    candidates.push(...settings.records)
    invalid.settings += settings.invalid
  } catch {
    invalid.settings += 1
  }
  return { records: validateCandidates(candidates, invalid), invalid }
}

function readAtFor(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback
  const parsed = accountabilitySourceSchema.shape.readAt.safeParse(value)
  if (!parsed.success) throw new AccountabilityExportError("invalid_time_range")
  return parsed.data
}

function listLength(values: readonly unknown[] | undefined): number {
  return Array.isArray(values) ? values.length : 0
}

function conversationWatermark(input: AccountabilityExportInput): string {
  const conversation = input.conversation
  const phase = conversation.state.phase
  const label = typeof phase === "string" && phase.length <= 32 ? phase : "unknown"
  return [
    "state:" + label, "turns:" + listLength(conversation.state.turns),
    ...CONVERSATION_COLLECTIONS.map(([name]) => {
      const values = conversation[name]
      return name + ":" + (values === undefined ? "unknown" : listLength(values))
    }),
  ].join(";")
}

function settingsWatermark(input: AccountabilityExportInput): string {
  const settings = input.settings
  const version = settings.policy?.version
  return [
    "settingsVersion:" + (version === undefined ? "none" : String(version)), "usageRows:" + listLength(settings.usageRows),
    "usageSources:" + listLength(settings.usageSources), "hold:" + (settings.hold ? 1 : 0),
    "retirements:" + listLength(settings.retirements), "reconciliations:" + listLength(settings.reconciliations),
    "cutover:" + (settings.cutover ? "present" : "none"),
  ].join(";")
}

function sourceRecords(records: readonly AccountabilityRecord[], source: AccountabilitySource["source"]): AccountabilityRecord[] {
  return records.filter((record) => record.source.store === source)
}

interface SourceBuildInput {
  records: readonly AccountabilityRecord[]
  ctx: ProjectionContext
  input: AccountabilityExportInput
  gaps: readonly AccountabilityGap[]
  generatedAt: string
}

async function buildSources(build: SourceBuildInput): Promise<AccountabilitySource[]> {
  const { records, ctx, input, gaps, generatedAt } = build
  const defs: Array<{ source: AccountabilitySource["source"]; scope: string; watermark: string; retention: string; readAt: string }> = [
    {
      source: "conversation",
      scope: ctx.scope.conversationKey,
      watermark: conversationWatermark(input),
      retention: SOURCE_RETENTION.conversation,
      readAt: readAtFor(input.conversation.readAt, generatedAt),
    },
    {
      source: "settings",
      scope: ctx.scope.accountingConversationID,
      watermark: settingsWatermark(input),
      retention: SOURCE_RETENTION.settings,
      readAt: readAtFor(input.settings.readAt, generatedAt),
    },
  ]
  if (input.conversation.objectiveLinks !== undefined || gaps.some((gap) => gap.source === "objective")) {
    defs.push({
      source: "objective",
      scope: ctx.scope.tenantID,
      watermark: `objectiveLinks:${input.conversation.objectiveLinks?.length ?? 0}`,
      retention: SOURCE_RETENTION.objective,
      readAt: readAtFor(input.conversation.readAt, generatedAt),
    })
  }
  return Promise.all(defs.map(async (def) => {
    const selected = sourceRecords(records, def.source)
    const sourceGaps = gaps.filter((gap) => gap.source === def.source)
    if (sourceGaps.length > 32) throw new AccountabilityExportError("bounds_exceeded")
    const gapCodes = sourceGaps.map((gap) => gap.reasonCode)
    return {
      ...def,
      recordCount: selected.length,
      digest: await recordsDigest(selected),
      status: expectedSourceStatus(sourceGaps, selected.length),
      gapCodes,
    }
  }))
}

function envelopeFor(
  manifest: AccountabilityManifest,
  records: AccountabilityRecord[],
): AccountabilityEnvelope {
  const parsed = accountabilityEnvelopeSchema.safeParse({ bundle: manifest, records })
  if (!parsed.success) throw new AccountabilityExportError("internal_invalid_bundle")
  return parsed.data
}

/** Pure redacted projection from already-read conversation/settings snapshots. */
export async function exportAccountabilityBundle(input: AccountabilityExportInput): Promise<AccountabilityEnvelope> {
  if (!input.conversation || typeof input.conversation !== "object" || !input.conversation.state ||
    typeof input.conversation.state !== "object" || !input.settings || typeof input.settings !== "object") {
    throw new AccountabilityExportError("missing_part")
  }
  const { scope, filters, contentMode } = validateScope(input)
  const { generatedAt } = generatedTime(input)
  const range = { from: filters.from, to: filters.to }
  const ctx: ProjectionContext = { contentMode, scope }
  const collected = await collectRecords(input, ctx)
  const gaps = buildGaps(input, range, collected.invalid, collected.records)
  const records = collected.records.filter((record) => recordInRange(record, range)).sort(compareAccountabilityRecords)
  if (records.length > ACCOUNTABILITY_MAX_RECORDS) throw new AccountabilityExportError("bounds_exceeded")
  const bytes = recordsByteLength(records)
  if (bytes > ACCOUNTABILITY_MAX_RECORD_BYTES) throw new AccountabilityExportError("bounds_exceeded")
  const sources = await buildSources({ records, ctx, input, gaps, generatedAt })
  const manifest: AccountabilityManifest = {
    schemaVersion: 1,
    exportID: exportIDFor(input),
    generatedAt,
    generator: ACCOUNTABILITY_GENERATOR,
    filters,
    redactionPolicy: {
      version: "1",
      contentMode,
      classes: ["metadata", "decision"],
      rules: [...ACCOUNTABILITY_REDACTION_RULES],
    },
    sources,
    records: { count: records.length, bytes, sha256: await recordsDigest(records) },
    complete: isComplete(sources, gaps),
    gaps,
    unknowns: deriveUnknowns(records),
  }
  const envelope = envelopeFor(manifest, records)
  if (utf8ByteLength(canonicalJson(envelope)) > ACCOUNTABILITY_MAX_BUNDLE_BYTES) throw new AccountabilityExportError("bounds_exceeded")
  return envelope
}

export async function verifyEnvelopeIntegrity(envelope: AccountabilityEnvelope): Promise<string> {
  return bundleDigest(envelope)
}
