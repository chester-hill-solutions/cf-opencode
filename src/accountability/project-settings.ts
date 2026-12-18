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

function sourceKind(value: unknown): "native" | "operator_observed" | "unknown" {
  return value === "native" || value === "operator_observed" ? value : "unknown"
}

export function projectUsageSources(
  ctx: ProjectionContext,
  rows: readonly AccountabilityUsageSourceRow[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const entry of rows) {
    const conversationID = bounded(entry.conversationID)
    const sessionID = bounded(entry.sessionID)
    const sourceID = bounded(entry.sourceID)
    const date = typeof entry.row.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.row.date) ? entry.row.date : null
    if (!conversationID || !sessionID || !sourceID || !date) {
      invalid++
      continue
    }
    records.push({
      ...settingsBase(ctx, {
        recordID: `usage.model_call:settings:${sessionID}:${sourceID}`,
        occurredAt: null,
        recordedAt: isoFromMs(entry.row.updatedAt),
        pointer: `usage-source:${sourceID}`,
        schema: "UsageSource",
      }),
      kind: "usage.model_call",
      payload: {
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
    })
  }
  return { records, invalid }
}

function openingAmounts(value: unknown): { costUSD: number; input: number; output: number } | null {
  if (!value || typeof value !== "object") return null
  const row = value as Record<string, unknown>
  const costUSD = finiteAmount(row.costUSD)
  const input = finiteAmount(row.input)
  const output = finiteAmount(row.output)
  return costUSD !== null && input !== null && output !== null ? { costUSD, input, output } : null
}

export function projectUsageAggregates(
  ctx: ProjectionContext,
  rows: readonly AccountabilityUsageAggregateRow[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const entry of rows) {
    const date = typeof entry.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(entry.date) ? entry.date : null
    if (!date) {
      invalid++
      continue
    }
    records.push({
      ...settingsBase(ctx, {
        recordID: `usage.aggregate:settings:${date}`,
        occurredAt: null,
        recordedAt: isoFromMs(entry.row.updatedAt),
        pointer: `usage:${date}`,
        schema: "UsageRow",
      }),
      kind: "usage.aggregate",
      payload: {
        date,
        costUSD: finiteAmount(entry.row.costUSD),
        input: finiteAmount(entry.row.input),
        output: finiteAmount(entry.row.output),
        sourced: entry.row.sourced === true,
        legacyOpening: openingAmounts(entry.row.legacyOpening),
        cutoverID: bounded(entry.row.cutoverID),
        updatedAt: isoFromMs(entry.row.updatedAt),
      },
    })
  }
  return { records, invalid }
}

export function projectHold(ctx: ProjectionContext, hold: AccountabilityUsageHold | null | undefined): ProjectionResult<AccountabilityRecord> {
  if (!hold) return { record: null, invalid: false }
  const conversationID = bounded(hold.conversationID)
  const reservationID = bounded(hold.reservationID)
  const date = typeof hold.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(hold.date) ? hold.date : null
  const costUSD = finiteAmount(hold.costUSD)
  if (!conversationID || !reservationID || !date || costUSD === null) return { record: null, invalid: true }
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

export function projectRetirements(
  ctx: ProjectionContext,
  retirements: readonly ReservationRetirement[],
): { records: AccountabilityRecord[]; invalid: number } {
  const records: AccountabilityRecord[] = []
  let invalid = 0
  for (const retirement of retirements) {
    const conversationID = bounded(retirement.conversationID)
    const reservationID = bounded(retirement.reservationID)
    const retiredAt = isoFromMs(retirement.retiredAt)
    const date = retirement.date && /^\d{4}-\d{2}-\d{2}$/.test(retirement.date) ? retirement.date : null
    if (!conversationID || !reservationID || !retiredAt) {
      invalid++
      continue
    }
    records.push({
      ...settingsBase(ctx, {
        recordID: `usage.retirement:settings:${reservationID}`,
        occurredAt: retiredAt,
        recordedAt: retiredAt,
        pointer: `reservation-retired:${reservationID}`,
        schema: "ReservationRetirement",
      }),
      kind: "usage.retirement",
      payload: {
        conversationID,
        reservationID,
        date,
        reason: retirement.reason,
        retiredAt,
        released: retirement.released === true,
        operatorReceiptID: bounded(retirement.operatorReceiptID),
      },
    })
  }
  return { records, invalid }
}

export function projectCutover(
  ctx: ProjectionContext,
  cutover: UsageCutoverReceipt | null | undefined,
): ProjectionResult<AccountabilityRecord> {
  if (!cutover) return { record: null, invalid: false }
  const cutoverID = bounded(cutover.cutoverID)
  const sessionID = bounded(cutover.sessionID)
  const expectedSnapshotID = bounded(cutover.expectedSnapshotID)
  const createdAt = isoFromMs(cutover.createdAt)
  const throughSeq = nonNegativeInt(cutover.throughSeq)
  if (!cutoverID || !sessionID || !expectedSnapshotID || !createdAt || throughSeq === null) {
    return { record: null, invalid: true }
  }
  const openingBalances = cutover.openingBalances.slice(0, 64).flatMap((item) => {
    const amounts = openingAmounts(item)
    const date = typeof item.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(item.date) ? item.date : null
    return amounts && date ? [{ date, ...amounts }] : []
  })
  return {
    invalid: false,
    record: {
      ...settingsBase(ctx, {
        recordID: `usage.cutover:settings:${cutoverID}`,
        occurredAt: createdAt,
        recordedAt: createdAt,
        pointer: "usage-cutover",
        schema: "UsageCutoverReceipt",
      }),
      kind: "usage.cutover",
      payload: {
        cutoverID, sessionID, throughSeq, expectedSnapshotID, openingBalances, createdAt,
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
    const receiptID = bounded(receipt.receiptID)
    const sessionID = bounded(receipt.sessionID)
    const reservationID = bounded(receipt.reservationID)
    const createdAt = isoFromMs(receipt.createdAt)
    if (!receiptID || !sessionID || !reservationID || !createdAt) {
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
