import { openInternet } from "./internet-policy"
import type { AgentPolicy, AgentPolicyBounds } from "./agent-preferences"
import { DENY_COMMANDS } from "./permissions"
import { MAX_PERMISSION_PATTERNS, MAX_PATTERN_LENGTH, type HarnessSettings, type PermissionLists } from "./settings"

const fields = ["allow", "ask", "deny"] as const
type Field = typeof fields[number] | "dailyBudgetUSD" | "maxContainers"
type Invalid = { error: string; field?: Field }
const merge = (owner: string[], locked: string[]) => [...new Set([...owner, ...locked])]

/** Legacy agent records have no writer provenance. Preserve all existing limits
 * until the operator explicitly changes them. Fresh agents use editable defaults. */
export function withAgentBounds(settings: HarnessSettings, stored: boolean): HarnessSettings {
  const policyBounds = settings.policyBounds ?? {
    dailyBudgetUSD: settings.dailyBudgetUSD,
    maxContainers: stored ? settings.maxContainers : 10,
    permissions: stored ? settings.permissions : { allow: null, ask: [], deny: [] },
    mandatoryDeny: [...DENY_COMMANDS],
  }
  return { ...settings, internet: settings.internet === undefined ? openInternet() : settings.internet, internetBounds: settings.internetBounds === undefined ? openInternet() : settings.internetBounds,
    policyBounds: { ...policyBounds, mandatoryDeny: [...DENY_COMMANDS] } }
}

function constrain(list: PermissionLists, locks: AgentPolicyBounds["permissions"]) {
  return {
    allow: list.allow.filter(pattern => !locks.allow || locks.allow.includes(pattern)),
    ask: merge(list.ask, locks.ask),
    deny: merge(list.deny, locks.deny),
  }
}

function lowerBudget(owner: number, cap: number) {
  return owner && cap ? Math.min(owner, cap) : owner || cap
}

/** A change to the operator ceiling must never raise a tighter owner limit. */
export function withOperatorBounds(next: HarnessSettings, current: HarnessSettings, body: Record<string, unknown>): HarnessSettings {
  const previous = current.policyBounds
  if (!previous) return next
  const policyBounds = updateBounds(next, previous, body)
  const ownerPolicy = current.ownerPolicy
  return {
    ...next, policyBounds, ownerPolicy, internet: current.internet, internetBounds: current.internetBounds,
    dailyBudgetUSD: lowerBudget(ownerPolicy?.dailyBudgetUSD ?? next.dailyBudgetUSD, policyBounds.dailyBudgetUSD),
    maxContainers: Math.min(ownerPolicy?.maxContainers ?? next.maxContainers, policyBounds.maxContainers),
    permissions: constrain(ownerPolicy?.permissions ?? next.permissions, policyBounds.permissions),
  }
}

function updateBounds(next: HarnessSettings, previous: AgentPolicyBounds, body: Record<string, unknown>) {
  const permissions = { ...previous.permissions }
  if (body.permissions && typeof body.permissions === "object") {
    for (const key of fields) if (Object.hasOwn(body.permissions, key)) permissions[key] = next.permissions[key]
  }
  return {
    ...previous, permissions,
    dailyBudgetUSD: typeof body.dailyBudgetUSD === "number" ? next.dailyBudgetUSD : previous.dailyBudgetUSD,
    maxContainers: typeof body.maxContainers === "number" ? next.maxContainers : previous.maxContainers,
  }
}

function record(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)))
}

function patterns(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_PERMISSION_PATTERNS) return
  const list = new Set<string>()
  for (const item of value) {
    if (typeof item !== "string" || !item.trim() || item.length > MAX_PATTERN_LENGTH || /\p{Cc}/u.test(item)) return
    list.add(item.trim())
  }
  return [...list]
}

function parseRules(value: unknown, limits: AgentPolicyBounds["permissions"]): PermissionLists | Invalid {
  if (!record(value, fields)) return { error: "Send the Allow, Ask and Deny lists." }
  const lists: PermissionLists = { allow: [], ask: [], deny: [] }
  for (const field of fields) {
    const list = patterns(value[field])
    if (!list) return { field, error: "Enter up to 200 single-line patterns of 1–200 characters each." }
    lists[field] = list
  }
  if (limits.allow && lists.allow.some(rule => !limits.allow?.includes(rule))) {
    return { field: "allow", error: "Choose only commands on the operator’s Allow list." }
  }
  const effective = constrain(lists, limits)
  for (const field of fields) {
    if (effective[field].length > MAX_PERMISSION_PATTERNS) return { field, error: "Allow room for the required rules within 200 patterns." }
  }
  return effective
}

export function parseOwnerPolicy(value: unknown, bounds?: AgentPolicyBounds): AgentPolicy | Invalid {
  if (!bounds || !record(value, ["dailyBudgetUSD", "maxContainers", "permissions"])) return { error: "Send the complete policy." }
  const { dailyBudgetUSD, maxContainers } = value
  if (!validBudget(dailyBudgetUSD, bounds.dailyBudgetUSD)) return budgetError(bounds.dailyBudgetUSD)
  if (!validCount(maxContainers, bounds.maxContainers)) {
    return { field: "maxContainers", error: `Choose a whole number from 1 to ${bounds.maxContainers}.` }
  }
  const permissions = parseRules(value.permissions, bounds.permissions)
  return "error" in permissions ? permissions : { dailyBudgetUSD, maxContainers, permissions }
}

function validCount(count: unknown, limit: number): count is number {
  return typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= limit
}

function validBudget(budget: unknown, cap: number): budget is number {
  return typeof budget === "number" && Number.isFinite(budget) && budget >= 0 &&
    (cap === 0 || budget > 0) && budget <= (cap || 100_000)
}

function budgetError(limit: number): Invalid {
  const cap = limit || 100_000
  const minimum = limit > 0 ? "above 0" : "of 0 or more"
  return { field: "dailyBudgetUSD", error: `Enter a daily budget ${minimum}, up to ${cap} USD.` }
}

export function changedPolicy(next: AgentPolicy, current: AgentPolicy): Partial<AgentPolicy> {
  return {
    ...(current.dailyBudgetUSD !== next.dailyBudgetUSD && { dailyBudgetUSD: next.dailyBudgetUSD }),
    ...(current.maxContainers !== next.maxContainers && { maxContainers: next.maxContainers }),
    ...(JSON.stringify(current.permissions) !== JSON.stringify(next.permissions) && { permissions: next.permissions }),
  }
}
