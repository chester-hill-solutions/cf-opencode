import type { AgentPreferences } from "../../src/agent-preferences"

const rules = ["allow", "ask", "deny"] as const
type Rule = typeof rules[number]
export type PolicyDraft = Record<Rule | "dailyBudgetUSD" | "maxContainers", string>
type Invalid = { field: keyof PolicyDraft; message: string }

function operatorRules(saved: AgentPreferences, key: Rule) {
  return key === "allow" ? [] : saved.policyBounds?.permissions[key] ?? []
}

/** The owner's editable list never includes mandatory operator patterns. */
export function policyDraft(saved: AgentPreferences): PolicyDraft {
  const editable = (key: Rule) => saved.permissions[key].filter(item => !operatorRules(saved, key).includes(item)).join("\n")
  return {
    dailyBudgetUSD: String(saved.dailyBudgetUSD),
    maxContainers: String(saved.maxContainers),
    allow: editable("allow"),
    ask: editable("ask"),
    deny: editable("deny"),
  }
}

function patterns(text: string) {
  return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
}

function validatePatterns(field: Rule, draft: PolicyDraft, saved: AgentPreferences): Invalid | undefined {
  const lines = patterns(draft[field])
  const all = new Set([...lines, ...operatorRules(saved, field)])
  if (all.size > 200) return { field, message: "Use at most 200 patterns per list, including required rules." }
  if (lines.some(line => line.length > 200)) return { field, message: "Keep each command pattern to 200 characters or fewer." }
  if (lines.some(line => Array.from(line).some(character => character.charCodeAt(0) < 32))) return { field, message: "Remove tabs and control characters from patterns." }
  if (new Set(lines).size !== lines.length) return { field, message: "Remove duplicate patterns from the same list." }
  const allowed = saved.policyBounds?.permissions.allow
  if (field === "allow" && allowed && lines.some(line => !allowed.includes(line))) {
    return { field, message: "Choose Allow patterns from the list permitted by your operator." }
  }
  return undefined
}

function validateBudget(draft: PolicyDraft, ceiling: number): Invalid | undefined {
  const budget = Number(draft.dailyBudgetUSD)
  if (!draft.dailyBudgetUSD.trim() || !Number.isFinite(budget) || budget < 0 || budget > 100_000) {
    return { field: "dailyBudgetUSD", message: "Enter a daily budget from 0 to 100,000 USD." }
  }
  if (ceiling && (!budget || budget > ceiling)) {
    return { field: "dailyBudgetUSD", message: "Enter a positive daily budget of at most $" + ceiling + "." }
  }
  return undefined
}

function validateLimits(draft: PolicyDraft, saved: AgentPreferences): Invalid | undefined {
  const max = saved.policyBounds?.maxContainers ?? 10
  const containers = Number(draft.maxContainers)
  if (!Number.isInteger(containers) || containers < 1 || containers > max) {
    return { field: "maxContainers", message: "Choose a whole number of containers from 1 to " + max + "." }
  }
  return validateBudget(draft, saved.policyBounds?.dailyBudgetUSD ?? 0)
}

export function invalidPolicy(draft: PolicyDraft, saved: AgentPreferences): Invalid | undefined {
  if (!policyPatch(draft, saved).policy) return
  const invalid = validateLimits(draft, saved)
  if (invalid) return invalid
  for (const field of rules) {
    const problem = validatePatterns(field, draft, saved)
    if (problem) return problem
  }
  return undefined
}

/** Saving model or workspace defaults must never implicitly rewrite policy. */
export function policyPatch(draft: PolicyDraft, saved: AgentPreferences) {
  const before = policyDraft(saved)
  const keys = Object.keys(before) as (keyof PolicyDraft)[]
  if (!saved.policyBounds || !keys.some(key => draft[key] !== before[key])) return {}
  const permissions = { ...saved.permissions }
  for (const key of rules) {
    if (draft[key] !== before[key]) permissions[key] = [...new Set([...patterns(draft[key]), ...operatorRules(saved, key)])]
  }
  return { policy: { dailyBudgetUSD: Number(draft.dailyBudgetUSD), maxContainers: Number(draft.maxContainers), permissions } }
}
