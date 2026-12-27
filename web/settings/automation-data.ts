import type { AutomationStatus } from "../../src/workspace-automation"
import { KEY_PATTERN } from "../../src/conversation-key-pattern"
import type { AgentRef } from "../../src/tenancy"
import { agentKeyPrefix } from "../shared/contracts/tenancy"
import { workTurnPath } from "../shared/contracts/work-turn-link"
import { readAutomation } from "../workspace/work-data"
import { conversationLink } from "../shared/work-link"
import { ApiError } from "../shared/api"
import { scopeKey } from "../shared/agent-scope"
import { sessionSnapshot } from "../shared/session"
import { agentApi } from "./agent-api"

export type Schedule = { conversation: string; status: AutomationStatus }
export type SchedulePage = { items: Schedule[]; nextCursor: string | null; unavailable: string[]; legacyDiscoveryLimited?: boolean }
export type ScheduleIndex = { items: Schedule[]; partial: boolean; legacy: boolean }

export function agentConversation(key: string, agent: AgentRef) {
  const prefix = agentKeyPrefix(agent)
  return typeof key === "string" && KEY_PATTERN.test(key) && key.startsWith(prefix) && key.length > prefix.length
}

export function sourceLink({ conversation, status }: Schedule) {
  const latest = status.runs[0]
  const turn = latest?.turnHistoryPath && latest.turnID ? workTurnPath(conversation, latest.turnID) : undefined
  return turn ?? conversationLink(conversation)
}

function validRule(rule: AutomationStatus["rule"]) {
  if (!rule || typeof rule.task !== "string" || typeof rule.localTime !== "string" || typeof rule.timeZone !== "string") return false
  if (typeof rule.ruleID !== "string" || !Number.isSafeInteger(rule.revision) || typeof rule.enabled !== "boolean") return false
  try { new Intl.DateTimeFormat("en", { timeZone: rule.timeZone }) } catch { return false }
  return true
}

export function validStatus(status: AutomationStatus) {
  if (!status || !Array.isArray(status.runs) || typeof status.slackDelivery !== "boolean") return false
  if (status.rule !== null && !validRule(status.rule)) return false
  if (status.nextRun && !Number.isFinite(new Date(status.nextRun.dueAt).getTime())) return false
  return status.scope === null || typeof status.scope?.profileID === "string"
}

export function accessDenied(cause: unknown) {
  return cause instanceof ApiError && (cause.status === 401 || cause.status === 403)
}

function requireScope(scope: string) {
  const current = sessionSnapshot()
  if (current.status !== "signed-in" || scopeKey(current.session) !== scope) throw new ApiError(403, "Agent changed.")
}

export async function completeSchedule(item: Schedule, scope: string) {
  requireScope(scope)
  const status = await readAutomation("", item.conversation, AbortSignal.timeout(15_000))
  requireScope(scope)
  if (!validStatus(status) || !status.rule || status.rule.ruleID !== item.status.rule?.ruleID ||
    status.rule.revision !== item.status.rule.revision) throw new ApiError(409, "Schedule changed.")
  return { ...item, status }
}

function fetchPage(scope: string, cursor: string | null) {
  requireScope(scope)
  return agentApi<SchedulePage>("/api/agent/automations" + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
    { signal: AbortSignal.timeout(15_000) })
}

function addPage(agent: AgentRef, rows: Map<string, Schedule>, page: SchedulePage) {
  if (!Array.isArray(page.items) || !Array.isArray(page.unavailable)) throw new Error("Invalid automation list.")
  let partial = page.unavailable.length > 0
  for (const row of page.items) {
    if (row && agentConversation(row.conversation, agent) && validStatus(row.status) && row.status.rule) {
      rows.set(row.conversation, row)
    } else partial = true
  }
  return partial
}

/** Empty pages are possible when a registry page contains only unscheduled sources. */
export async function loadSchedules(agent: AgentRef, scope: string, read = fetchPage): Promise<ScheduleIndex> {
  let partial = false
  let legacy = false
  const seen = new Set<string>()
  const rows = new Map<string, Schedule>()

  async function collect(cursor: string | null): Promise<void> {
    const page = await read(scope, cursor)
    partial = addPage(agent, rows, page) || partial
    legacy ||= !!page.legacyDiscoveryLimited
    const next = page.nextCursor
    if (next === null) return
    if (!next || typeof next !== "string" || seen.has(next)) throw new Error("Incomplete automation list.")
    seen.add(next)
    await collect(next)
  }

  try { await collect(null) } catch (cause) {
    if (!rows.size || accessDenied(cause)) throw cause
    partial = true
  }
  return { items: [...rows.values()], partial, legacy }
}
