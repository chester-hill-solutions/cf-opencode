import { KEY_PATTERN } from "../../src/conversation-key-pattern"
import type { AgentRef } from "../../src/tenancy"
import { agentKeyPrefix } from "../shared/contracts/tenancy"
import type { BranchReference } from "../../src/workspace-repository"
import { branchReference } from "../shared/contracts/workspace-repository"
import { api, ApiError } from "../shared/api"

export type UsageExposure = {
  actualUSD: number
  reservedUSD: number
  worstCaseReservedUSD: number
  admittedUSD: number
  overshootUSD: number | null
  overshootCount: number | null
  holds: { total: number; priced: number; legacy: number } | null
  priceVersions: string[]
  exposureStatus: "live" | "unavailable"
  unknown: { acknowledgedCount: number; historicalUsageUnreconciled: boolean }
  guarantee: { level: string; label: string; providerSideCap: string }
  catalogVersion: string
}
export type Usage = {
  date: string
  costUSD: number
  reservedUSD: number
  admittedUSD: number
  budgetUSD: number
  historicalUsageUnreconciled?: boolean
  unknownReconciliationCount?: number
  exposure?: UsageExposure
}
export type Conversation = { key: string; lastSeenAt: number; branch?: BranchReference }
export type Resource<T> = { kind: "ready"; data: T } | { kind: "error"; message: string }
export type Overview = {
  accessDenied?: boolean
  usage: Resource<Usage>
  conversations: Resource<Conversation[]>
}

function usageAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function exposureError(): Error {
  return new Error("Usage exposure could not be read. Refresh to try again.")
}

function parseGuarantee(value: unknown): UsageExposure["guarantee"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  if (typeof data.level !== "string" || typeof data.label !== "string" || typeof data.providerSideCap !== "string") return undefined
  return { level: data.level, label: data.label, providerSideCap: data.providerSideCap }
}

function parseUnknown(value: unknown): UsageExposure["unknown"] | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  if (!usageAmount(data.acknowledgedCount) || typeof data.historicalUsageUnreconciled !== "boolean") return undefined
  return { acknowledgedCount: data.acknowledgedCount, historicalUsageUnreconciled: data.historicalUsageUnreconciled }
}

function parseExposureHolds(value: unknown): UsageExposure["holds"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const data = value as Record<string, unknown>
  if (![data.total, data.priced, data.legacy].every(usageAmount)) return null
  return { total: data.total as number, priced: data.priced as number, legacy: data.legacy as number }
}

function parseOptionalAmount(value: unknown): number | null | undefined {
  if (value === null) return null
  return usageAmount(value) ? value : undefined
}

function parseExposureCore(data: Record<string, unknown>): boolean {
  if (![data.actualUSD, data.reservedUSD, data.worstCaseReservedUSD, data.admittedUSD].every(usageAmount)) return false
  return typeof data.catalogVersion === "string" && Array.isArray(data.priceVersions) &&
    data.priceVersions.every(item => typeof item === "string")
}

function parseExposureAux(data: Record<string, unknown>) {
  const guarantee = parseGuarantee(data.guarantee)
  const unknown = parseUnknown(data.unknown)
  const overshootUSD = parseOptionalAmount(data.overshootUSD)
  const overshootCount = parseOptionalAmount(data.overshootCount)
  if (!guarantee || !unknown || overshootUSD === undefined || overshootCount === undefined) return undefined
  return { guarantee, unknown, overshootUSD, overshootCount }
}

function parseUsageExposure(value: unknown): UsageExposure | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== "object" || Array.isArray(value)) throw exposureError()
  const data = value as Record<string, unknown>
  const aux = parseExposureAux(data)
  if (!parseExposureCore(data) || !aux) throw exposureError()
  return {
    actualUSD: data.actualUSD as number, reservedUSD: data.reservedUSD as number,
    worstCaseReservedUSD: data.worstCaseReservedUSD as number, admittedUSD: data.admittedUSD as number,
    overshootUSD: aux.overshootUSD, overshootCount: aux.overshootCount,
    holds: parseExposureHolds(data.holds),
    priceVersions: (data.priceVersions as unknown[]).filter((item): item is string => typeof item === "string"),
    exposureStatus: data.exposureStatus === "live" ? "live" : "unavailable",
    unknown: aux.unknown, guarantee: aux.guarantee, catalogVersion: data.catalogVersion as string,
  }
}

export function parseUsage(value: unknown): Usage {
  const data = value as Usage | null
  if (
    !data ||
    typeof data.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(data.date) ||
    ![data.costUSD, data.reservedUSD, data.admittedUSD, data.budgetUSD].every(usageAmount)
  ) {
    throw new Error("Usage totals could not be read. Refresh to try again.")
  }
  const exposure = parseUsageExposure(data.exposure)
  return exposure ? { ...data, exposure } : data
}

export function parseConversations(value: unknown, agent?: AgentRef): Conversation[] {
  const data = value as { conversations?: Conversation[] } | null
  if (
    !data ||
    !Array.isArray(data.conversations) ||
    !data.conversations.every(
      (item) =>
        item &&
        typeof item.key === "string" &&
        item.key.length > 0 &&
        Number.isFinite(item.lastSeenAt)
    )
  ) {
    throw new Error("The conversation list could not be read. Refresh to try again.")
  }
  const prefix = agent && agentKeyPrefix(agent)
  const rows = prefix ? data.conversations.filter(({ key }) =>
    KEY_PATTERN.test(key) && key.startsWith(prefix) && key.length > prefix.length) : data.conversations
  return rows.map(({ key, lastSeenAt, branch }) => ({ key, lastSeenAt,
    ...(branch !== undefined && { branch: branchReference(branch) }),
  })).sort((a, b) => b.lastSeenAt - a.lastSeenAt)
}

function resource<T>(result: PromiseSettledResult<T>): Resource<T> {
  return result.status === "fulfilled"
    ? { kind: "ready", data: result.value }
    : {
        kind: "error",
        message:
          result.reason instanceof Error
            ? result.reason.message
            : "Unavailable. Refresh to try again.",
      }
}

export async function loadOverview(token: string, signal: AbortSignal, agent?: AgentRef): Promise<Overview> {
  const [usage, conversations] = await Promise.allSettled([
    api<unknown>(token, "/api/usage", { signal }).then(parseUsage),
    api<unknown>(token, "/api/conversations", { signal }).then(value => parseConversations(value, agent)),
  ])
  // One scoped read may have succeeded before access changed. Discard both.
  if (agent && [usage, conversations].some(result => result.status === "rejected" &&
    result.reason instanceof ApiError && [401, 403, 409].includes(result.reason.status))) {
    const denied = { kind: "error" as const, message: "Workspace access changed. Refresh to check your access." }
    return { accessDenied: true, usage: denied, conversations: denied }
  }
  return { usage: resource(usage), conversations: resource(conversations) }
}
