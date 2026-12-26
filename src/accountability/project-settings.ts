import type { ReservationRetirement } from "../settings-reservations"
import type { UsageCutoverReceipt } from "../settings-usage-ledger"
import type { OperatorReconciliationReceipt } from "../operator-reconciliation"
import {
  bounded,
  finiteAmount,
  isoFromMs,
  nonNegativeInt,
  redaction,
  unknownActor,
} from "./redact"
import type { AccountabilityActor, AccountabilityRecord } from "./schema"
import type {
  AccountabilitySettingsSnapshot,
  AccountabilityUsageAggregateRow,
  AccountabilityUsageHold,
  AccountabilityUsageSourceRow,
} from "./sources"
import type { ProjectionContext, ProjectionResult } from "./project"
import { validDate } from "./schema"

interface BaseFields {
  schemaVersion: 1
  recordID: string
  occurredAt: string | null
  recordedAt: string | null
  source: {
    store: "conversation" | "settings" | "objective"
    pointer: string
    schema: string
  }
  scope: ProjectionContext["scope"]
  actor: AccountabilityActor
  redactions?: ReturnType<typeof redaction>[]
}

function settingsBase(
  ctx: ProjectionContext,
  input: { recordID: string; occurredAt: string | null; recordedAt: string | null; pointer: string; schema: string; redactions?: ReturnType<typeof redaction>[] },
): BaseFields {
  return {
    schemaVersion: 1,
    recordID: input.recordID,
    occurredAt: input.occurredAt,
    recordedAt: input.recordedAt,
    source: { store: "settings", pointer: input.pointer, schema: input.schema },
    scope: ctx.scope,
    actor: unknownActor(),
    ...(input.redactions?.length ? { redactions: input.redactions } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value))
}

function sourceKind(value: unknown): "native" | "operator_observed" | "unknown" {
  return value === "native" || value === "operator_observed" ? value : "unknown"
}

function dateField(value: unknown): string | null {
  return typeof value === "string" && validDate(value) ? value : null
}

function sourceIdentity(ctx: ProjectionContext, entry: AccountabilityUsageSourceRow) {
  if (!isRecord(entry) || !isRecord(entry.row)) return null
  const conversationID = bounded(entry.conversationID)
  const sessionID = bounded(entry.sessionID)
  const sourceID = bounded(entry.sourceID)
  const date = dateField(entry.row.date)
  if (!conversationID || conversationID !== ctx.scope.accountingConversationID || !sessionID || !sourceID || !date) return null
  return { conversationID, sessionID, sourceID, date }
}

function aggregateIdentity(ctx: ProjectionContext, entry: AccountabilityUsageAggregateRow) {
  if (!isRecord(entry) || !isRecord(entry.row)) return null
  const conversationID = bounded(entry.conversationID)
  const date = dateField(entry.date)
  if (!conversationID || conversationID !== ctx.scope.accountingConversationID || !date) return null
  return { conversationID, date }
}

function collectUsageRecords<T>(
  rows: readonly T[],
  project: (entry: T) => AccountabilityRecord | null,
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const entry of rows) {
    const record = project(entry)
    if (record) records.push(record)
    else invalid++
  }
  return { records, invalid }
}

function validOptionalAmount(value: unknown): boolean {
  return value === undefined || value === null || finiteAmount(value) !== null
}

function validOptionalTimestamp(value: unknown): boolean {
  return value === undefined || value === null || isoFromMs(value) !== null
}

function validOptionalText(value: unknown): boolean {
  return value === undefined || value === null || bounded(value) !== null
}

function validOptionalSourceTexts(row: AccountabilityUsageSourceRow["row"]): boolean {
  return ["assistantMessageID", "operatorReceiptID", "cutoverID"].every((key) =>
    validOptionalText(row[key as keyof typeof row]))
}

function validOptionalSeq(value: unknown): boolean {
  return value === undefined || value === null || nonNegativeInt(value) !== null
}

function validUsageSourceRow(row: AccountabilityUsageSourceRow["row"]): boolean {
  const amounts = validOptionalAmount(row.costUSD) && validOptionalAmount(row.input) && validOptionalAmount(row.output)
  const kind = row.sourceKind === undefined || row.sourceKind === "native" || row.sourceKind === "operator_observed"
  return amounts && kind && validOptionalSourceTexts(row) && validOptionalSeq(row.seq) && validOptionalTimestamp(row.updatedAt)
}

function validLegacyOpening(value: unknown): boolean {
  return value === undefined || value === null || openingAmounts(value) !== null
}

function validUsageAggregateRow(row: AccountabilityUsageAggregateRow["row"]): boolean {
  const amounts = validOptionalAmount(row.costUSD) && validOptionalAmount(row.input) && validOptionalAmount(row.output)
  const sourced = row.sourced === undefined || typeof row.sourced === "boolean"
  return amounts && sourced && validOptionalTimestamp(row.updatedAt) && validLegacyOpening(row.legacyOpening)
}

function usageSourceRecord(ctx: ProjectionContext, entry: AccountabilityUsageSourceRow): AccountabilityRecord | null {
  const identity = sourceIdentity(ctx, entry)
  if (!identity || !validUsageSourceRow(entry.row)) return null
  const { conversationID, sessionID, sourceID, date } = identity
  return {
    ...settingsBase(ctx, {
      recordID: `usage.model_call:settings:${sessionID}:${sourceID}`,
      occurredAt: null,
      recordedAt: isoFromMs(entry.row.updatedAt),
      pointer: `usage-source:${sourceID}`,
      schema: "UsageSource",
    }),
    kind: "usage.model_call",
    payload: {
      conversationID,
      sourceID,
      sessionID,
      date,
      costUSD: finiteAmount(entry.row.costUSD),
      input: finiteAmount(entry.row.input),
      output: finiteAmount(entry.row.output),
      sourceKind: sourceKind(entry.row.sourceKind),
      assistantMessageID: bounded(entry.row.assistantMessageID),
      operatorReceiptID: bounded(entry.row.operatorReceiptID),
      cutoverID: bounded(entry.row.cutoverID),
      seq: nonNegativeInt(entry.row.seq),
      updatedAt: isoFromMs(entry.row.updatedAt),
    },
  }
}

export function projectUsageSources(
  ctx: ProjectionContext,
  rows: readonly AccountabilityUsageSourceRow[],
): { records: AccountabilityRecord[]; invalid: number } {
  return collectUsageRecords(rows, (entry) => usageSourceRecord(ctx, entry))
}

function openingAmounts(value: unknown): { costUSD: number; input: number; output: number } | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  const costUSD = finiteAmount(row.costUSD)
  const input = finiteAmount(row.input)
  const output = finiteAmount(row.output)
  return costUSD !== null && input !== null && output !== null ? { costUSD, input, output } : null
}

function usageAggregateRecord(ctx: ProjectionContext, entry: AccountabilityUsageAggregateRow): AccountabilityRecord | null {
  const identity = aggregateIdentity(ctx, entry)
  if (!identity || !validUsageAggregateRow(entry.row)) return null
  const { conversationID, date } = identity
  return {
    ...settingsBase(ctx, {
      recordID: `usage.aggregate:settings:${date}`,
      occurredAt: null,
      recordedAt: isoFromMs(entry.row.updatedAt),
      pointer: `usage:${date}`,
      schema: "UsageRow",
    }),
    kind: "usage.aggregate",
    payload: {
      conversationID,
      date,
      costUSD: finiteAmount(entry.row.costUSD),
      input: finiteAmount(entry.row.input),
      output: finiteAmount(entry.row.output),
      sourced: entry.row.sourced === true,
      legacyOpening: openingAmounts(entry.row.legacyOpening),
      cutoverID: bounded(entry.row.cutoverID),
      updatedAt: isoFromMs(entry.row.updatedAt),
    },
  }
}

export function projectUsageAggregates(
  ctx: ProjectionContext,
  rows: readonly AccountabilityUsageAggregateRow[],
): { records: AccountabilityRecord[]; invalid: number } {
  return collectUsageRecords(rows, (entry) => usageAggregateRecord(ctx, entry))
}

export function projectHold(ctx: ProjectionContext, hold: AccountabilityUsageHold | null | undefined): ProjectionResult<AccountabilityRecord> {
  if (hold === null || hold === undefined) return { record: null, invalid: false }
  if (!isRecord(hold)) return { record: null, invalid: true }
  const conversationID = bounded(hold.conversationID)
  const reservationID = bounded(hold.reservationID)
  const date = dateField(hold.date)
  const costUSD = finiteAmount(hold.costUSD)
  if (!conversationID || conversationID !== ctx.scope.accountingConversationID || !reservationID || !date || costUSD === null) {
    return { record: null, invalid: true }
  }
  return {
    invalid: false,
    record: {
      ...settingsBase(ctx, {
        recordID: `usage.hold:settings:${reservationID}`,
        occurredAt: null,
        recordedAt: null,
        pointer: `reservation:${reservationID}`,
        schema: "UsageHold",
      }),
      kind: "usage.hold",
      payload: { conversationID, reservationID, date, costUSD, state: "held" },
    },
  }
}

function retirementIdentity(ctx: ProjectionContext, value: unknown) {
  if (!isRecord(value)) return null
  const conversationID = bounded(value.conversationID)
  const reservationID = bounded(value.reservationID)
  if (!conversationID || conversationID !== ctx.scope.accountingConversationID || !reservationID) return null
  return { conversationID, reservationID }
}

function retirementDateField(value: unknown): { ok: boolean; date: string | null } {
  if (value === undefined) return { ok: true, date: null }
  const date = dateField(value)
  return date ? { ok: true, date } : { ok: false, date: null }
}

function retirementReceiptField(value: unknown): { ok: boolean; receiptID: string | null } {
  if (value === undefined) return { ok: true, receiptID: null }
  const receiptID = bounded(value)
  return receiptID ? { ok: true, receiptID } : { ok: false, receiptID: null }
}

function retirementReasonField(value: unknown): "released" | "cancelled_before_dispatch" | null {
  if (value === "released") return "released"
  return value === "cancelled_before_dispatch" ? "cancelled_before_dispatch" : null
}

function retirementState(value: Record<string, unknown>) {
  const retiredAt = isoFromMs(value.retiredAt)
  const reason = retirementReasonField(value.reason)
  const released = typeof value.released === "boolean" ? value.released : null
  if (!retiredAt || !reason || released === null) return null
  const date = retirementDateField(value.date)
  const receipt = retirementReceiptField(value.operatorReceiptID)
  if (!date.ok || !receipt.ok) return null
  return { retiredAt, date: date.date, reason, released, receiptID: receipt.receiptID }
}

export function projectRetirements(
  ctx: ProjectionContext,
  retirements: readonly ReservationRetirement[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const retirement of retirements) {
    const identity = retirementIdentity(ctx, retirement)
    const state = isRecord(retirement) ? retirementState(retirement) : null
    if (!identity || !state) {
      invalid++
      continue
    }
    records.push({
      ...settingsBase(ctx, {
        recordID: `usage.retirement:settings:${identity.reservationID}`,
        occurredAt: state.retiredAt,
        recordedAt: state.retiredAt,
        pointer: `reservation-retired:${identity.reservationID}`,
        schema: "ReservationRetirement",
      }),
      kind: "usage.retirement",
      payload: {
        conversationID: identity.conversationID,
        reservationID: identity.reservationID,
        date: state.date,
        reason: state.reason,
        retiredAt: state.retiredAt,
        released: state.released,
        operatorReceiptID: state.receiptID,
      },
    })
  }
  return { records, invalid }
}

function validOpeningBalance(value: unknown): { date: string; costUSD: number; input: number; output: number } | null {
  if (!isRecord(value)) return null
  const date = dateField(value.date)
  const costUSD = finiteAmount(value.costUSD)
  const input = finiteAmount(value.input)
  const output = finiteAmount(value.output)
  return date && costUSD !== null && input !== null && output !== null ? { date, costUSD, input, output } : null
}

function strictOpeningBalances(value: unknown): Array<{ date: string; costUSD: number; input: number; output: number }> | null {
  if (!Array.isArray(value) || value.length > 64) return null
  const output: Array<{ date: string; costUSD: number; input: number; output: number }> = []
  for (const item of value) {
    const parsed = validOpeningBalance(item)
    if (!parsed) return null
    output.push(parsed)
  }
  return output
}

function cutoverBinding(ctx: ProjectionContext, cutover: Record<string, unknown>): string | null {
  const conversationID = bounded(cutover.conversationID)
  return conversationID && conversationID === ctx.scope.accountingConversationID ? conversationID : null
}

function cutoverIdentity(cutover: Record<string, unknown>) {
  const cutoverID = bounded(cutover.cutoverID)
  const sessionID = bounded(cutover.sessionID)
  const expectedSnapshotID = bounded(cutover.expectedSnapshotID)
  const createdAt = isoFromMs(cutover.createdAt)
  const throughSeq = nonNegativeInt(cutover.throughSeq)
  if (cutover.historicalUsageUnreconciled !== true || !cutoverID || !sessionID || !expectedSnapshotID ||
    !createdAt || throughSeq === null) return null
  return { cutoverID, sessionID, expectedSnapshotID, createdAt, throughSeq }
}

export function projectCutover(
  ctx: ProjectionContext,
  cutover: (UsageCutoverReceipt & { conversationID?: string }) | null | undefined,
): ProjectionResult<AccountabilityRecord> {
  if (cutover === null || cutover === undefined) return { record: null, invalid: false }
  if (!isRecord(cutover)) return { record: null, invalid: true }
  const conversationID = cutoverBinding(ctx, cutover)
  const identity = cutoverIdentity(cutover)
  const openingBalances = strictOpeningBalances(cutover.openingBalances)
  if (!conversationID || !identity || !openingBalances) return { record: null, invalid: true }
  return {
    invalid: false,
    record: {
      ...settingsBase(ctx, {
        recordID: `usage.cutover:settings:${identity.cutoverID}`,
        occurredAt: identity.createdAt,
        recordedAt: identity.createdAt,
        pointer: "usage-cutover",
        schema: "UsageCutoverReceipt",
      }),
      kind: "usage.cutover",
      payload: {
        conversationID, cutoverID: identity.cutoverID, sessionID: identity.sessionID, throughSeq: identity.throughSeq,
        expectedSnapshotID: identity.expectedSnapshotID, openingBalances, createdAt: identity.createdAt,
        historicalUsageUnreconciled: true,
      },
    },
  }
}

export function projectReconciliations(
  ctx: ProjectionContext,
  receipts: readonly OperatorReconciliationReceipt[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const receipt of receipts) {
    if (!isRecord(receipt)) {
      invalid++
      continue
    }
    const conversationID = bounded(receipt.conversationID)
    const receiptID = bounded(receipt.receiptID)
    const sessionID = bounded(receipt.sessionID)
    const reservationID = bounded(receipt.reservationID)
    const createdAt = isoFromMs(receipt.createdAt)
    if (!conversationID || conversationID !== ctx.scope.accountingConversationID || !receiptID || !sessionID || !reservationID || !createdAt) {
      invalid++
      continue
    }
    records.push({
      ...settingsBase(ctx, {
        recordID: `usage.reconciliation:settings:${receiptID}`,
        occurredAt: createdAt,
        recordedAt: createdAt,
        pointer: `operator-reconciliation:receipt:${receiptID}`,
        schema: "OperatorReconciliationReceipt",
        redactions: [
          redaction("evidenceReference", "content", "omit_reference_text"),
          redaction("approvalReference", "content", "omit_reference_text"),
          redaction("operator", "content", "omit_reference_text"),
          redaction("quiescence", "metadata", "redact_unrecorded_fields"),
        ],
      }),
      kind: "usage.reconciliation",
      payload: {
        conversationID,
        receiptID,
        sessionID,
        reservationID,
        originDate: receipt.originDate,
        usageDate: receipt.usageDate,
        kind: receipt.kind,
        actualCostUSD: finiteAmount(receipt.actualCostUSD),
        input: finiteAmount(receipt.input),
        output: finiteAmount(receipt.output),
        assistantMessageID: bounded(receipt.assistantMessageID),
        evidenceSHA256: receipt.evidenceSHA256,
        createdAt,
      },
    })
  }
  return { records, invalid }
}

export function projectSettings(ctx: ProjectionContext, snapshot: AccountabilitySettingsSnapshot): {
  records: AccountabilityRecord[]
  invalid: number
} {
  const sources = projectUsageSources(ctx, snapshot.usageSources ?? [])
  const aggregates = projectUsageAggregates(ctx, snapshot.usageRows ?? [])
  const retirements = projectRetirements(ctx, snapshot.retirements ?? [])
  const reconciliations = projectReconciliations(ctx, snapshot.reconciliations ?? [])
  const hold = projectHold(ctx, snapshot.hold)
  const cutover = projectCutover(ctx, snapshot.cutover)
  return {
    records: [
      ...sources.records, ...aggregates.records, ...retirements.records, ...reconciliations.records,
      ...(hold.record ? [hold.record] : []), ...(cutover.record ? [cutover.record] : []),
    ],
    invalid: sources.invalid + aggregates.invalid + retirements.invalid + reconciliations.invalid +
      (hold.invalid ? 1 : 0) + (cutover.invalid ? 1 : 0),
  }
}
