import { sha256Hex } from "../control-auth"
import { canonicalJson } from "./canonical"
import { bounded, finiteAmount, isoFromMs, nonNegativeInt, redaction, type AccountabilityRedaction } from "./redact"
import type { AccountabilityRecord } from "./schema"
import type { HarnessSettings } from "../settings"
import { base, type ProjectionContext, type ProjectionResult } from "./project"

function strictBoundedList(value: unknown, maxLength: number, maxEach: number): string[] | null {
  if (!Array.isArray(value) || value.length > maxLength) return null
  const output: string[] = []
  for (const item of value) {
    const text = bounded(item, maxEach)
    if (!text) return null
    output.push(text)
  }
  return output
}

function policyPermissionLists(policy: HarnessSettings) {
  const raw = policy.permissions as unknown
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const allow = strictBoundedList(record.allow, 200, 200)
  const ask = strictBoundedList(record.ask, 200, 200)
  const deny = strictBoundedList(record.deny, 200, 200)
  return allow && ask && deny ? { allow, ask, deny } : null
}

interface ProjectedPolicy {
  version: number | null
  updatedAt: string | null
  model: string
  dailyBudgetUSD: number
  maxContainers: number
  pollSeconds: number
  streaming: boolean
  lists: { allow: string[]; ask: string[]; deny: string[] }
  internet: { mode: "on" | "off" | "filtered" | null; hostCount: number; hosts: string[] | null }
}

function policyMetadata(policy: HarnessSettings) {
  const version = policy.version === undefined ? null : nonNegativeInt(policy.version)
  if (policy.version !== undefined && version === null) return null
  const updatedAt = policy.updatedAt === undefined ? null : isoFromMs(policy.updatedAt)
  if (policy.updatedAt !== undefined && updatedAt === null) return null
  const model = bounded(policy.model, 200)
  return model ? { version, updatedAt, model } : null
}

function policyNumbers(policy: HarnessSettings) {
  const dailyBudgetUSD = finiteAmount(policy.dailyBudgetUSD)
  const maxContainers = nonNegativeInt(policy.maxContainers)
  const pollSeconds = nonNegativeInt(policy.pollSeconds)
  if (dailyBudgetUSD === null || maxContainers === null || maxContainers < 1 || pollSeconds === null || pollSeconds < 1) return null
  if (typeof policy.streaming !== "boolean") return null
  return { dailyBudgetUSD, maxContainers, pollSeconds, streaming: policy.streaming }
}

function policyInternetValue(policy: HarnessSettings): { ok: boolean; value: ProjectedPolicy["internet"] } {
  const internet = policy.internet as unknown
  if (internet === undefined) return { ok: true, value: { mode: null, hostCount: 0, hosts: null } }
  if (!internet || typeof internet !== "object" || Array.isArray(internet)) return { ok: false, value: { mode: null, hostCount: 0, hosts: null } }
  const raw = internet as Record<string, unknown>
  const mode = internetMode(raw.mode)
  const hosts = strictBoundedList(raw.hosts, 32, 200)
  if (mode === null || !hosts) return { ok: false, value: { mode: null, hostCount: 0, hosts: null } }
  return { ok: true, value: { mode, hostCount: hosts.length, hosts } }
}

function projectedPolicy(policy: HarnessSettings): ProjectedPolicy | null {
  const metadata = policyMetadata(policy)
  const numbers = policyNumbers(policy)
  const lists = policyPermissionLists(policy)
  const internet = policyInternetValue(policy)
  if (!metadata || !numbers || !lists || !internet.ok) return null
  return { ...metadata, ...numbers, lists, internet: internet.value }
}

async function policyDigest(fields: ProjectedPolicy): Promise<string> {
  const counts = { allow: fields.lists.allow.length, ask: fields.lists.ask.length, deny: fields.lists.deny.length }
  return sha256Hex(canonicalJson({
    settingsVersion: fields.version, model: fields.model, dailyBudgetUSD: fields.dailyBudgetUSD,
    maxContainers: fields.maxContainers, pollSeconds: fields.pollSeconds, streaming: fields.streaming,
    permissions: counts, internet: { mode: fields.internet.mode, hostCount: fields.internet.hostCount },
  }))
}

function internetMode(value: unknown): "on" | "off" | "filtered" | null {
  return value === "on" || value === "off" || value === "filtered" ? value : null
}

function policyInternet(fields: ProjectedPolicy, metadata: boolean) {
  const { mode, hosts } = fields.internet
  return {
    mode,
    hostCount: mode === null ? 0 : hosts?.length ?? 0,
    hosts: metadata || mode === null ? null : hosts,
  }
}

function policyRedactions(metadata: boolean, fields: ProjectedPolicy): AccountabilityRedaction[] {
  const redactions: AccountabilityRedaction[] = []
  if (metadata) redactions.push(redaction("payload.permissions.lists", "decision", "mode_metadata_omits_decision_fields"))
  if (metadata && fields.internet.mode !== null) {
    redactions.push(redaction("payload.internet.hosts", "decision", "omit_urls_in_metadata"))
  }
  return redactions
}

export async function projectPolicy(ctx: ProjectionContext, policy: HarnessSettings): Promise<ProjectionResult<AccountabilityRecord>> {
  const fields = projectedPolicy(policy)
  if (!fields) return { record: null, invalid: true }
  const counts = { allow: fields.lists.allow.length, ask: fields.lists.ask.length, deny: fields.lists.deny.length }
  const metadata = ctx.contentMode === "metadata"
  const record: AccountabilityRecord = {
    ...base(ctx, {
      recordID: `policy.snapshot:settings:${fields.version ?? "unversioned"}`,
      occurredAt: fields.updatedAt,
      recordedAt: fields.updatedAt,
      source: { store: "settings", pointer: "settings", schema: "HarnessSettings" },
      redactions: policyRedactions(metadata, fields),
    }),
    kind: "policy.snapshot",
    payload: {
      settingsVersion: fields.version,
      updatedAt: fields.updatedAt,
      policyDigest: await policyDigest(fields),
      model: fields.model,
      dailyBudgetUSD: fields.dailyBudgetUSD,
      maxContainers: fields.maxContainers,
      pollSeconds: fields.pollSeconds,
      streaming: fields.streaming,
      permissions: { counts, lists: metadata ? null : fields.lists },
      internet: policyInternet(fields, metadata),
    },
  }
  return { record, invalid: false }
}
