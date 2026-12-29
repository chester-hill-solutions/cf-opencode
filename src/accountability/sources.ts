import { parsePublicationReceipt, type PublicationReceipt } from "../workspace-publication-contract"
import { parseReviewEvidenceRecord, type ReviewEvidenceRecord } from "../workspace-review-evidence"
import { parseWorkspaceCheckIntent, type WorkspaceCheckIntent } from "../workspace-check"
import { parseWorkspaceCheckExecution, type WorkspaceCheckExecution } from "../workspace-check-dispatch"
import { parseWorkspaceRepositoryImportIdentity } from "../workspace-repository"
import type { ConversationState } from "../state"
import type { TurnRecord } from "../turns"
import { defaultSettings, normalizeSettings, type HarnessSettings } from "../settings"
import {
  SETTINGS_USAGE_RETENTION_DAYS, isStoredUsageDate, legacyUsageReservationOwner, type ReservationRetirement,
} from "../settings-reservations"
import {
  usageActualKey, usageCutoverReceiptKey, type UsageCutoverReceipt, type UsageRow, type UsageSource,
} from "../settings-usage-ledger"
import { parseOperatorReconciliationProposal, type OperatorReconciliationReceipt } from "../operator-reconciliation"
import {
  scanPermissionDecisionReceipts,
  type PermissionDecisionReceipt,
} from "./permission-receipts"
import { AccountabilityExportError } from "./errors"
import { bounded, finiteAmount, isoFromMs, nonNegativeInt } from "./redact"
import { validDate, validIsoTimestamp } from "./schema"

export interface AccountabilityExportScope {
  tenantID: string
  agentID: string
  conversationKey: string
  accountingConversationID: string
  from?: string | null
  to?: string | null
  contentMode: "metadata" | "decisions"
}

export interface AccountabilityObjectiveLink {
  objectiveID: string
  revision?: number | null
  verdict?: "accepted" | "rejected" | "pending" | "unknown" | null
}

export interface AccountabilityCheckSource {
  intent?: WorkspaceCheckIntent
  execution?: WorkspaceCheckExecution
}

type ExpiredDecisionTime = Pick<PermissionDecisionReceipt, "conversationID" | "decidedAt">

export interface AccountabilityConversationSnapshot {
  state: ConversationState
  decisionReceipts?: PermissionDecisionReceipt[]
  /** Observed at read time for later range checks. Never projected as records. */
  expiredDecisionTimes?: ExpiredDecisionTime[]
  checks?: AccountabilityCheckSource[]
  publications?: PublicationReceipt[]
  reviewEvidence?: ReviewEvidenceRecord[]
  objectiveLinks?: AccountabilityObjectiveLink[]
  readAt?: string
  unavailable?: Array<{ source: "conversation" | "objective"; reasonCode: string }>
  invalidRecords?: number
  truncated?: string[]
}

export interface AccountabilityUsageAggregateRow {
  date: string
  conversationID: string
  row: Partial<Omit<UsageRow, "legacyOpening">> & { legacyOpening?: unknown }
}

export interface AccountabilityUsageSourceRow {
  conversationID: string
  sessionID: string
  sourceID: string
  row: UsageSource
}

export interface AccountabilityUsageHold {
  conversationID: string
  reservationID: string
  date: string
  costUSD: number
}

export interface AccountabilitySettingsSnapshot {
  policy?: HarnessSettings | null
  usageRows?: AccountabilityUsageAggregateRow[]
  usageSources?: AccountabilityUsageSourceRow[]
  hold?: AccountabilityUsageHold | null
  retirements?: ReservationRetirement[]
  cutover?: (UsageCutoverReceipt & { conversationID?: string }) | null
  reconciliations?: OperatorReconciliationReceipt[]
  readAt?: string
  unavailable?: Array<{ reasonCode: string }>
  invalidRecords?: number
  truncated?: string[]
}

export interface AccountabilityExportInput {
  scope: AccountabilityExportScope
  conversation: AccountabilityConversationSnapshot
  settings: AccountabilitySettingsSnapshot
  exportID?: string
  generatedAt?: string
  now?: number
}

export interface AccountabilityReadStorage {
  get<T = unknown>(key: string): Promise<T | undefined>
  list<T = unknown>(options?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
}

export type ConversationReadStorage = AccountabilityReadStorage
export type SettingsReadStorage = AccountabilityReadStorage

const SNAPSHOT_LIMIT = 1000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

async function safeList<T>(
  storage: ConversationReadStorage,
  prefix: string,
  limit: number,
): Promise<Map<string, T> | undefined> {
  try {
    return await storage.list<T>({ prefix, limit })
  } catch {
    return undefined
  }
}

function markTruncated(truncated: string[], reasonCode: string): void {
  if (!truncated.includes(reasonCode)) truncated.push(reasonCode)
}

async function readPermissionReceipts(input: {
  storage: ConversationReadStorage
  now: number
  unavailable: Array<{ source: "conversation" | "objective"; reasonCode: string }>
  invalid: { count: number }
  truncated: string[]
  expectedConversationID: string | undefined
}): Promise<Pick<AccountabilityConversationSnapshot, "decisionReceipts" | "expiredDecisionTimes">> {
  try {
    const expiredDecisionTimes: ExpiredDecisionTime[] = []
    const { expectedConversationID } = input
    const scan = await scanPermissionDecisionReceipts(input.storage, {
      now: input.now, limit: SNAPSHOT_LIMIT, maxScanRows: SNAPSHOT_LIMIT,
      onExpired(conversationID, decidedAt) {
        if (expectedConversationID === undefined || conversationID === expectedConversationID) {
          expiredDecisionTimes.push({ conversationID, decidedAt })
        }
      },
    })
    input.invalid.count += scan.invalid
    if (scan.truncated > 0) markTruncated(input.truncated, "permission_receipts_truncated")
    const decisionReceipts = expectedConversationID
      ? scan.receipts.filter(receipt => receipt.conversationID === expectedConversationID)
      : scan.receipts
    input.invalid.count += scan.receipts.length - decisionReceipts.length
    return { decisionReceipts, ...(expiredDecisionTimes.length ? { expiredDecisionTimes } : {}) }
  } catch {
    input.unavailable.push({ source: "conversation", reasonCode: "permission_receipts_unavailable" })
    return { decisionReceipts: [] }
  }
}

const CHECK_ROW_LIMIT = 10
const PUBLICATION_HISTORY_LIMIT = 8
const REVIEW_EVIDENCE_LIMIT = 8

interface ConversationReaderContext {
  storage: ConversationReadStorage
  unavailable: Array<{ source: "conversation" | "objective"; reasonCode: string }>
  invalid: { count: number }
  truncated: string[]
}

function boundedRows<T>(rows: Map<string, T>, limit: number, truncated: string[], reasonCode: string): Map<string, T> {
  if (rows.size <= limit) return rows
  markTruncated(truncated, reasonCode)
  return new Map([...rows.entries()].slice(0, limit))
}

function parseExecutions(rows: Map<string, unknown> | undefined, invalid: { count: number }): Map<string, WorkspaceCheckExecution> {
  const parsed = new Map<string, WorkspaceCheckExecution>()
  for (const value of rows?.values() ?? []) {
    try {
      const execution = parseWorkspaceCheckExecution(value)
      parsed.set(execution.requestID, execution)
    } catch {
      invalid.count++
    }
  }
  return parsed
}

function combineChecks(
  intents: Map<string, unknown>,
  executions: Map<string, WorkspaceCheckExecution>,
  invalid: { count: number },
): AccountabilityCheckSource[] {
  const checks: AccountabilityCheckSource[] = []
  for (const value of intents.values()) {
    try {
      const intent = parseWorkspaceCheckIntent(value)
      const execution = executions.get(intent.requestID)
      if (execution) executions.delete(intent.requestID)
      checks.push({ intent, ...(execution ? { execution } : {}) })
    } catch {
      invalid.count++
    }
  }
  for (const execution of executions.values()) checks.push({ execution })
  return checks
}

async function readCheckSources(context: ConversationReaderContext): Promise<AccountabilityCheckSource[]> {
  const intents = await safeList<unknown>(context.storage, "workspaceCheck:", CHECK_ROW_LIMIT + 1)
  if (!intents) {
    context.unavailable.push({ source: "conversation", reasonCode: "checks_unavailable" })
    return []
  }
  const executionRows = await safeList<unknown>(context.storage, "workspaceCheckExecution:", CHECK_ROW_LIMIT + 1)
  if (!executionRows) context.unavailable.push({ source: "conversation", reasonCode: "check_executions_unavailable" })
  const intentMap = boundedRows(intents, CHECK_ROW_LIMIT, context.truncated, "check_rows_truncated")
  const executionMap = executionRows
    ? boundedRows(executionRows, CHECK_ROW_LIMIT, context.truncated, "check_rows_truncated") : undefined
  const executions = parseExecutions(executionMap, context.invalid)
  return combineChecks(intentMap, executions, context.invalid)
}

function readPublicationJournal(value: unknown, invalid: { count: number }, truncated: string[]): PublicationReceipt[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    invalid.count++
    return []
  }
  let entries = value
  if (entries.length > PUBLICATION_HISTORY_LIMIT) {
    markTruncated(truncated, "publication_history_truncated")
    entries = entries.slice(0, PUBLICATION_HISTORY_LIMIT)
  }
  const receipts: PublicationReceipt[] = []
  for (const entry of entries) {
    if (!isRecord(entry)) {
      invalid.count++
      continue
    }
    if (entry.stage !== "completed") continue
    try {
      receipts.push(parsePublicationReceipt(entry.receipt))
    } catch {
      invalid.count++
    }
  }
  return receipts
}

async function readPublications(context: ConversationReaderContext): Promise<PublicationReceipt[]> {
  try {
    const latest = await context.storage.get("workspacePublication")
    const byID = new Map<string, PublicationReceipt>()
    if (latest !== undefined) {
      try {
        const receipt = parsePublicationReceipt(latest)
        byID.set(receipt.requestID, receipt)
      } catch {
        context.invalid.count++
      }
    }
    const journal = readPublicationJournal(await context.storage.get("workspacePublicationJournal"), context.invalid, context.truncated)
    for (const receipt of journal) {
      if (!byID.has(receipt.requestID)) byID.set(receipt.requestID, receipt)
    }
    const receipts = [...byID.values()]
    if (receipts.length > PUBLICATION_HISTORY_LIMIT) {
      markTruncated(context.truncated, "publication_history_truncated")
      return receipts.slice(0, PUBLICATION_HISTORY_LIMIT)
    }
    return receipts
  } catch {
    context.unavailable.push({ source: "conversation", reasonCode: "publication_unavailable" })
    return []
  }
}

async function readReviewEvidence(context: ConversationReaderContext): Promise<ReviewEvidenceRecord[]> {
  try {
    const raw = await context.storage.get("workspaceReviewEvidence")
    if (raw === undefined) return []
    if (!Array.isArray(raw)) {
      context.invalid.count++
      return []
    }
    let entries = raw
    if (entries.length > REVIEW_EVIDENCE_LIMIT) {
      markTruncated(context.truncated, "review_evidence_truncated")
      entries = entries.slice(0, REVIEW_EVIDENCE_LIMIT)
    }
    const records: ReviewEvidenceRecord[] = []
    for (const value of entries) {
      try {
        records.push(parseReviewEvidenceRecord(value))
      } catch {
        context.invalid.count++
      }
    }
    return records
  } catch {
    context.unavailable.push({ source: "conversation", reasonCode: "review_evidence_unavailable" })
    return []
  }
}

/** Passive read of the conversation-owned records for one accountability snapshot. */
export async function readConversationAccountabilitySource(
  storage: ConversationReadStorage,
  state: ConversationState,
  options: { now?: number; readAt?: string; accountingConversationID?: string } = {},
): Promise<AccountabilityConversationSnapshot> {
  const now = options.now ?? Date.now()
  const unavailable: Array<{ source: "conversation" | "objective"; reasonCode: string }> = []
  const invalid = { count: 0 }
  const truncated: string[] = []
  const context: ConversationReaderContext = { storage, unavailable, invalid, truncated }
  const [decisions, checks, publications, reviewEvidence] = await Promise.all([
    readPermissionReceipts({ storage, now, unavailable, invalid, truncated, expectedConversationID: options.accountingConversationID }),
    readCheckSources(context),
    readPublications(context),
    readReviewEvidence(context),
  ])
  return {
    state, ...decisions, checks, publications, reviewEvidence,
    ...(options.readAt !== undefined ? { readAt: options.readAt } : {}),
    ...(unavailable.length ? { unavailable } : {}),
    ...(invalid.count ? { invalidRecords: invalid.count } : {}),
    ...(truncated.length ? { truncated } : {}),
  }
}

function safeNormalizePolicy(raw: unknown): HarnessSettings | null {
  if (!isRecord(raw)) return null
  try {
    return normalizeSettings(raw as Partial<HarnessSettings>, defaultSettings({}))
  } catch {
    return null
  }
}

function retirementReason(value: unknown): ReservationRetirement["reason"] | null {
  return value === "released" || value === "cancelled_before_dispatch" ? value : null
}

function retirementDate(value: unknown): string | null {
  return typeof value === "string" && validDate(value) ? value : null
}

function optionalRetirementDate(value: unknown): { ok: boolean; date: string | null } {
  if (value === undefined) return { ok: true, date: null }
  const date = retirementDate(value)
  return date ? { ok: true, date } : { ok: false, date: null }
}

function optionalReceiptID(value: unknown): { ok: boolean; id: string | null } {
  if (value === undefined) return { ok: true, id: null }
  const id = bounded(value)
  return id ? { ok: true, id } : { ok: false, id: null }
}

function retirementBase(value: Record<string, unknown>) {
  const reason = retirementReason(value.reason)
  const retiredAt = nonNegativeInt(value.retiredAt)
  if (!reason || retiredAt === null || typeof value.released !== "boolean") return null
  return { reason, retiredAt, released: value.released }
}

function validRetirement(value: unknown, conversationID: string, reservationID: string): ReservationRetirement | null {
  if (!isRecord(value)) return null
  if (value.conversationID !== conversationID || value.reservationID !== reservationID) return null
  const base = retirementBase(value)
  const date = optionalRetirementDate(value.date)
  const receipt = optionalReceiptID(value.operatorReceiptID)
  if (!base || !date.ok || !receipt.ok) return null
  return {
    conversationID, reservationID, ...(date.date ? { date: date.date } : {}), ...base,
    ...(receipt.id ? { operatorReceiptID: receipt.id } : {}),
  }
}

function validOpeningBalances(value: unknown) {
  if (!Array.isArray(value) || value.length > 64) return null
  const opening = value.map((item) => validOpening(item))
  return opening.every((item) => item !== null) ? opening : null
}

function cutoverIdentity(value: Record<string, unknown>) {
  const cutoverID = bounded(value.cutoverID), sessionID = bounded(value.sessionID), expected = bounded(value.expectedSnapshotID)
  const throughSeq = nonNegativeInt(value.throughSeq), createdAt = nonNegativeInt(value.createdAt)
  if (!cutoverID || !sessionID || !expected || throughSeq === null || createdAt === null) return null
  return { cutoverID, sessionID, throughSeq, expectedSnapshotID: expected, createdAt }
}

function validCutover(value: unknown, conversationID: string): (UsageCutoverReceipt & { conversationID: string }) | null {
  if (!isRecord(value) || value.historicalUsageUnreconciled !== true) return null
  if (value.conversationID !== undefined && value.conversationID !== conversationID) return null
  const openingBalances = validOpeningBalances(value.openingBalances)
  const identity = cutoverIdentity(value)
  if (!openingBalances || !identity) return null
  return { ...identity, conversationID, openingBalances, historicalUsageUnreconciled: true }
}

function validOpening(value: unknown): { date: string; costUSD: number; input: number; output: number } | null {
  if (!isRecord(value) || typeof value.date !== "string" || !validDate(value.date)) return null
  const costUSD = finiteAmount(value.costUSD), input = finiteAmount(value.input), output = finiteAmount(value.output)
  return costUSD !== null && input !== null && output !== null ? { date: value.date, costUSD, input, output } : null
}

function validReconciliation(value: unknown, conversationID: string): OperatorReconciliationReceipt | null {
  if (!isRecord(value) || value.conversationID !== conversationID) return null
  const { requestDigest, createdAt, ...proposalFields } = value
  const parsed = parseOperatorReconciliationProposal(proposalFields)
  if (!parsed.ok || typeof requestDigest !== "string" || !/^[0-9a-f]{64}$/.test(requestDigest)) return null
  const created = nonNegativeInt(createdAt)
  if (created === null) return null
  return { ...parsed.value, requestDigest, createdAt: created }
}

function validHold(value: unknown, conversationID: string): AccountabilityUsageHold | null {
  if (!isRecord(value) || value.conversationID !== conversationID) return null
  const reservationID = bounded(value.reservationID)
  const date = typeof value.date === "string" && validDate(value.date) ? value.date : null
  const costUSD = finiteAmount(value.costUSD)
  return reservationID && date !== null && costUSD !== null ? { conversationID, reservationID, date, costUSD } : null
}

function usageDateInRetention(date: unknown, cutoff: string, today: string): date is string {
  return typeof date === "string" && isStoredUsageDate(date) && date >= cutoff && date <= today
}

async function boundedSettingsList<T>(
  transaction: SettingsReadStorage,
  prefix: string,
): Promise<Map<string, T>> {
  let rows: Map<string, T>
  try {
    rows = await transaction.list<T>({ prefix, limit: SNAPSHOT_LIMIT })
  } catch {
    throw new AccountabilityExportError("inventory_unavailable")
  }
  if (rows.size >= SNAPSHOT_LIMIT) throw new AccountabilityExportError("inventory_unavailable")
  return rows
}

interface UsageReadScope {
  conversationID: string
  cutoff: string
  today: string
  invalid: { count: number }
}

function readUsageRows(rows: Map<string, unknown>, scope: UsageReadScope): AccountabilityUsageAggregateRow[] {
  const output: AccountabilityUsageAggregateRow[] = []
  for (const [key, value] of rows) {
    const parsed = usageActualKey(key)
    if (!parsed || legacyUsageReservationOwner(key) !== undefined) continue
    if (parsed.conversationID !== scope.conversationID || !usageDateInRetention(parsed.date, scope.cutoff, scope.today)) continue
    if (!isRecord(value)) {
      scope.invalid.count++
      continue
    }
    output.push({ date: parsed.date, conversationID: scope.conversationID, row: usageAggregateValue(value) })
  }
  return output
}

function usageAggregateValue(value: Record<string, unknown>): AccountabilityUsageAggregateRow["row"] {
  const row: AccountabilityUsageAggregateRow["row"] = {}
  const costUSD = finiteAmount(value.costUSD), input = finiteAmount(value.input), output = finiteAmount(value.output)
  if (costUSD !== null) row.costUSD = costUSD
  if (input !== null) row.input = input
  if (output !== null) row.output = output
  if (typeof value.sourced === "boolean") row.sourced = value.sourced
  if (typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt)) row.updatedAt = value.updatedAt
  const cutoverID = bounded(value.cutoverID)
  if (cutoverID) row.cutoverID = cutoverID
  if (value.legacyOpening !== undefined && value.legacyOpening !== null) row.legacyOpening = value.legacyOpening
  return row
}

function validSourceAmounts(value: Record<string, unknown>) {
  const date = typeof value.date === "string" && validDate(value.date) ? value.date : null
  const costUSD = finiteAmount(value.costUSD), input = finiteAmount(value.input), output = finiteAmount(value.output)
  if (!date || costUSD === null || input === null || output === null) return null
  return { date, costUSD, input, output }
}

function sourceKindValue(value: unknown): "native" | "operator_observed" | undefined {
  return value === "native" || value === "operator_observed" ? value : undefined
}

function usageSourceValue(value: Record<string, unknown>): UsageSource | null {
  const amounts = validSourceAmounts(value)
  if (!amounts) return null
  const source: UsageSource = { ...amounts }
  const sourceKind = sourceKindValue(value.sourceKind)
  if (sourceKind) source.sourceKind = sourceKind
  const assistantMessageID = bounded(value.assistantMessageID)
  if (assistantMessageID) source.assistantMessageID = assistantMessageID
  const operatorReceiptID = bounded(value.operatorReceiptID)
  if (operatorReceiptID) source.operatorReceiptID = operatorReceiptID
  const cutoverID = bounded(value.cutoverID)
  if (cutoverID) source.cutoverID = cutoverID
  const seq = nonNegativeInt(value.seq)
  if (seq !== null) source.seq = seq
  const updatedAt = nonNegativeInt(value.updatedAt)
  if (updatedAt !== null) source.updatedAt = updatedAt
  return source
}

function readUsageSources(rows: Map<string, unknown>, scope: UsageReadScope): AccountabilityUsageSourceRow[] {
  const output: AccountabilityUsageSourceRow[] = []
  for (const [key, value] of rows) {
    const parts = parseSourceKey(key)
    if (!parts || parts.conversationID !== scope.conversationID) continue
    const row = isRecord(value) ? usageSourceValue(value) : null
    if (!row || !usageDateInRetention(row.date, scope.cutoff, scope.today)) {
      scope.invalid.count++
      continue
    }
    output.push({ ...parts, row })
  }
  return output
}

function parseSourceKey(key: string): { conversationID: string; sessionID: string; sourceID: string } | null {
  if (!key.startsWith("usage-source:")) return null
  try {
    const parsed: unknown = JSON.parse(key.slice("usage-source:".length))
    if (!Array.isArray(parsed) || parsed.length !== 3) return null
    const [conversationID, sessionID, sourceID] = parsed
    if (!bounded(conversationID) || !bounded(sessionID) || !bounded(sourceID)) return null
    return { conversationID, sessionID, sourceID }
  } catch {
    return null
  }
}

function readRetirements(
  rows: Map<string, unknown>,
  conversationID: string,
  invalid: { count: number },
): ReservationRetirement[] {
  const output: ReservationRetirement[] = []
  for (const [key, value] of rows) {
    const parsed = parseRetirementKey(key)
    if (!parsed || parsed.conversationID !== conversationID) continue
    const retirement = validRetirement(value, conversationID, parsed.reservationID)
    if (retirement) output.push(retirement)
    else invalid.count++
  }
  return output
}

function parseRetirementKey(key: string): { conversationID: string; reservationID: string } | null {
  if (!key.startsWith("reservation-retired:")) return null
  try {
    const parsed: unknown = JSON.parse(key.slice("reservation-retired:".length))
    if (!Array.isArray(parsed) || parsed.length !== 2) return null
    const [conversationID, reservationID] = parsed
    if (!bounded(conversationID) || !bounded(reservationID)) return null
    return { conversationID, reservationID }
  } catch {
    return null
  }
}

function readReconciliations(
  rows: Map<string, unknown>,
  conversationID: string,
  invalid: { count: number },
): OperatorReconciliationReceipt[] {
  const output: OperatorReconciliationReceipt[] = []
  for (const value of rows.values()) {
    if (isRecord(value) && value.conversationID !== conversationID) continue
    const receipt = validReconciliation(value, conversationID)
    if (receipt) output.push(receipt)
    else invalid.count++
  }
  return output
}

function policyFrom(settingsRaw: unknown, invalid: { count: number }): HarnessSettings | null {
  const policy = safeNormalizePolicy(settingsRaw)
  if (settingsRaw !== undefined && !policy) invalid.count++
  return policy
}

function holdFrom(holdRaw: unknown, conversationID: string, invalid: { count: number }): AccountabilityUsageHold | null {
  if (holdRaw === undefined) return null
  const hold = validHold(holdRaw, conversationID)
  if (!hold) invalid.count++
  return hold
}

function cutoverFrom(
  cutoverRaw: unknown,
  conversationID: string,
  invalid: { count: number },
): (UsageCutoverReceipt & { conversationID: string }) | null {
  if (cutoverRaw === undefined) return null
  const cutover = validCutover(cutoverRaw, conversationID)
  if (!cutover) invalid.count++
  return cutover
}

/** Passive bounded read of the agent Settings records relevant to one conversation. */
export async function readSettingsAccountabilitySource(
  transaction: SettingsReadStorage,
  input: { conversationID: string; now?: number; readAt?: string },
): Promise<AccountabilitySettingsSnapshot> {
  const now = input.now ?? Date.now()
  const today = new Date(now).toISOString().slice(0, 10)
  const cutoff = new Date(now - SETTINGS_USAGE_RETENTION_DAYS * 86_400_000).toISOString().slice(0, 10)
  const conversationID = input.conversationID
  const invalid = { count: 0 }
  const read = await Promise.all([
    transaction.get("settings"),
    boundedSettingsList<unknown>(transaction, "usage:"),
    boundedSettingsList<unknown>(transaction, "usage-source:"),
    boundedSettingsList<unknown>(transaction, "reservation-retired:"),
    boundedSettingsList<unknown>(transaction, "operator-reconciliation:receipt:"),
    transaction.get(`reservation:${conversationID}`),
    transaction.get(usageCutoverReceiptKey(conversationID)),
  ])
  const [settingsRaw, usage, sources, retirements, reconciliations, holdRaw, cutoverRaw] = read
  const scope: UsageReadScope = { conversationID, cutoff, today, invalid }
  return {
    policy: policyFrom(settingsRaw, invalid),
    usageRows: readUsageRows(usage, scope),
    usageSources: readUsageSources(sources, scope),
    hold: holdFrom(holdRaw, conversationID, invalid),
    retirements: readRetirements(retirements, conversationID, invalid),
    cutover: cutoverFrom(cutoverRaw, conversationID, invalid),
    reconciliations: readReconciliations(reconciliations, conversationID, invalid),
    ...(input.readAt !== undefined ? { readAt: input.readAt } : {}),
    ...(invalid.count ? { invalidRecords: invalid.count } : {}),
  }
}

export function isoNow(now: number): string {
  return isoFromMs(now) ?? new Date(0).toISOString()
}

export function validTimestamp(value: string): boolean {
  return validIsoTimestamp(value)
}

export function importedRepositoryIdentity(state: ConversationState) {
  if (!state.workspaceRepositoryImport) return null
  try {
    return parseWorkspaceRepositoryImportIdentity(state.workspaceRepositoryImport)
  } catch {
    return null
  }
}

export function stateTurns(state: ConversationState): { turns: TurnRecord[]; invalid: boolean } {
  if (state.turns === undefined) return { turns: [], invalid: false }
  return Array.isArray(state.turns) ? { turns: state.turns, invalid: false } : { turns: [], invalid: true }
}
