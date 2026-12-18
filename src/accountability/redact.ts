import { canonicalJson, hasControl } from "./canonical"
import {
  ACCOUNTABILITY_REDACTION_RULES,
  type AccountabilityActor,
  type AccountabilityGap,
  type AccountabilityRecord,
  type AccountabilitySource,
  type AccountabilityUnknowns,
} from "./schema"

export type AccountabilityRedaction = NonNullable<AccountabilityRecord["redactions"]>[number]
export type AccountabilityRedactionRule = (typeof ACCOUNTABILITY_REDACTION_RULES)[number]

export const ACTION_LABEL_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/

export function redaction(
  field: string,
  cls: AccountabilityRedaction["class"],
  rule: AccountabilityRedactionRule,
): AccountabilityRedaction {
  return { field, class: cls, rule, omitted: true }
}

/** Return the value only when it is a bounded, single-line string. */
export function bounded(value: unknown, max = 256): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= max && !hasControl(value) ? value : null
}

export function actionLabel(value: unknown): string | null {
  return typeof value === "string" && ACTION_LABEL_PATTERN.test(value) ? value : null
}

export function isoFromMs(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null
  const date = new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function finiteAmount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null
}

export function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function unknownActor(): AccountabilityActor {
  return { kind: "unknown", id: null }
}

export function expectedSourceStatus(
  gaps: readonly AccountabilityGap[],
  recordCount: number,
): AccountabilitySource["status"] {
  if (gaps.length === 0) return "ok"
  if (recordCount === 0 && gaps.some((gap) => gap.kind === "source_unavailable")) return "unavailable"
  return "partial"
}

export function isComplete(sources: readonly AccountabilitySource[], gaps: readonly AccountabilityGap[]): boolean {
  return gaps.length === 0 && sources.every((source) => source.status === "ok")
}

function unknownCosts(records: readonly AccountabilityRecord[]): number {
  return records.filter((record) =>
    (record.kind === "usage.model_call" || record.kind === "usage.aggregate") && record.payload.costUSD === null).length
}

function holdID(record: AccountabilityRecord): string | null {
  if (record.kind === "usage.hold") return record.payload.reservationID
  if (record.kind === "usage.settlement" && record.payload.holdActive) return record.payload.reservationID
  return null
}

function isUnreconciled(record: AccountabilityRecord): boolean {
  if (record.kind === "usage.cutover") return true
  if (record.kind === "usage.reconciliation") return record.payload.kind === "acknowledged_unknown"
  if (record.kind === "usage.settlement") return record.payload.state === "paused" || record.payload.repositoryUsageUnknown
  return false
}

export function deriveUnknowns(records: readonly AccountabilityRecord[]): AccountabilityUnknowns {
  const holds = new Set(records.map(holdID).filter((id): id is string => id !== null))
  return {
    unknownCostCount: unknownCosts(records),
    unresolvedHoldCount: holds.size,
    unreconciledFlag: records.some(isUnreconciled),
  }
}

const FORBIDDEN = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /Authorization:\s*Bearer\s+\S+/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}={0,2}/i,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bsk-(?:live|test|proj)-[A-Za-z0-9_-]{16,}/,
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bska_v1_[0-9a-f]{24}_[A-Za-z0-9_-]{43}\b/,
  /\bxox[a-z]-[A-Za-z0-9-]{10,}/,
  /\bxapp-[A-Za-z0-9-]{10,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
] as const

/** Detect marker-like credential text without returning matched content. */
export function containsForbiddenContent(text: string, canaries: readonly string[] = []): boolean {
  if (FORBIDDEN.some((pattern) => pattern.test(text))) return true
  return canaries.some((canary) => canary.length > 0 && text.includes(canary))
}

export function redactedCanonical(value: unknown): string {
  return canonicalJson(value)
}
